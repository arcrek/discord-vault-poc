import type { CleanupResult } from "../../shared/types.js";
import type { VaultDb } from "../db.js";
import type { FsService } from "./fs.js";

export class CleanupService {
  private readonly db: VaultDb;
  private readonly fs: FsService;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(db: VaultDb, fs: FsService) {
    this.db = db;
    this.fs = fs;
  }

  async runCleanupPass(nowMs = Date.now()): Promise<CleanupResult> {
    if (this.running) {
      return {
        purgedOrphans: 0,
        purgedTrashed: 0,
        deletedDiscordMessages: 0,
        failedDiscordMessages: 0,
      };
    }

    this.running = true;
    try {
      this.db.purgeExpiredSessions();
      const settings = this.db.getSettings();
      const orphanCutoff = new Date(nowMs - settings.orphanUploadHours * 3600_000).toISOString();
      const trashCutoff = new Date(nowMs - settings.trashRetentionDays * 86400_000).toISOString();

      const orphans = this.db.listOrphanUploadingNodes(orphanCutoff);
      const expiredTrashed = this.db.listExpiredTrashedRoots(trashCutoff);

      let deletedDiscordMessages = 0;
      let failedDiscordMessages = 0;

      for (const orphan of orphans) {
        const res = await this.fs.permanentlyDeleteNodeInternal(orphan);
        deletedDiscordMessages += res.deletedMessages;
        failedDiscordMessages += res.failedMessages;
      }

      for (const trashed of expiredTrashed) {
        const res = await this.fs.permanentlyDeleteNodeInternal(trashed);
        deletedDiscordMessages += res.deletedMessages;
        failedDiscordMessages += res.failedMessages;
      }

      if (orphans.length > 0 || expiredTrashed.length > 0) {
        this.db.addAuditLog({
          action: "system.cleanup",
          detail: `purgedOrphans=${orphans.length}, purgedTrashed=${expiredTrashed.length}, deletedDiscord=${deletedDiscordMessages}, failedDiscord=${failedDiscordMessages}`,
        });
      }

      return {
        purgedOrphans: orphans.length,
        purgedTrashed: expiredTrashed.length,
        deletedDiscordMessages,
        failedDiscordMessages,
      };
    } finally {
      this.running = false;
    }
  }

  start(intervalMs: number): void {
    if (this.timer || intervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.runCleanupPass().catch(() => {
        // Non-fatal background error
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
