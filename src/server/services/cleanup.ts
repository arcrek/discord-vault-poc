import type { CleanupResult } from "../../shared/types.js";
import type { VaultDb } from "../db.js";
import type { FsService } from "./fs.js";
import { S3MultipartService } from "./s3Multipart.js";
import type { StorageService } from "./storage.js";

export class CleanupService {
  private readonly db: VaultDb;
  private readonly fs: FsService;
  private readonly storage: StorageService;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(db: VaultDb, fs: FsService, storage: StorageService) {
    this.db = db;
    this.fs = fs;
    this.storage = storage;
  }

  async runCleanupPass(nowMs = Date.now()): Promise<CleanupResult> {
    if (this.running) {
      return {
        purgedOrphans: 0,
        purgedTrashed: 0,
        purgedS3MultipartUploads: 0,
        deletedDiscordMessages: 0,
        failedDiscordMessages: 0,
      };
    }

    this.running = true;
    try {
      this.db.purgeExpiredSessions();
      this.db.purgeExpiredWebDavLocks(nowMs);
      const settings = this.db.getSettings();
      const orphanCutoff = new Date(nowMs - settings.orphanUploadHours * 3600_000).toISOString();
      const trashCutoff = new Date(nowMs - settings.trashRetentionDays * 86400_000).toISOString();

      const orphans = this.db.listOrphanUploadingNodes(orphanCutoff);
      const expiredTrashed = this.db.listExpiredTrashedRoots(trashCutoff);

      let deletedDiscordMessages = 0;
      let failedDiscordMessages = 0;

      for (const orphan of orphans) {
        const fresh = this.db.getNode(orphan.id);
        if (!fresh) continue;
        const res = await this.fs.permanentlyDeleteNodeInternal(fresh);
        deletedDiscordMessages += res.deletedMessages;
        failedDiscordMessages += res.failedMessages;
      }

      for (const trashed of expiredTrashed) {
        const fresh = this.db.getNode(trashed.id);
        if (!fresh) continue;
        const res = await this.fs.permanentlyDeleteNodeInternal(fresh);
        deletedDiscordMessages += res.deletedMessages;
        failedDiscordMessages += res.failedMessages;
      }

      const s3Multipart = new S3MultipartService(this.db, this.fs, this.storage);
      const s3Purge = await s3Multipart.purgeExpiredUploads(orphanCutoff);
      deletedDiscordMessages += s3Purge.deletedMessages;
      failedDiscordMessages += s3Purge.failedMessages;

      // Retry any previously failed remote Discord deletions persisted in pending_discord_deletes
      const retried = await this.storage.drainPendingDiscordDeletes();
      deletedDiscordMessages += retried.deleted;
      failedDiscordMessages += retried.failed;

      if (
        orphans.length > 0 ||
        expiredTrashed.length > 0 ||
        s3Purge.purgedUploads > 0 ||
        retried.deleted > 0
      ) {
        this.db.addAuditLog({
          action: "system.cleanup",
          detail: `purgedOrphans=${orphans.length}, purgedTrashed=${expiredTrashed.length}, purgedS3MultipartUploads=${s3Purge.purgedUploads}, deletedDiscord=${deletedDiscordMessages}, failedDiscord=${failedDiscordMessages}`,
        });
      }

      return {
        purgedOrphans: orphans.length,
        purgedTrashed: expiredTrashed.length,
        purgedS3MultipartUploads: s3Purge.purgedUploads,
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
