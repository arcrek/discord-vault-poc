import { Hono } from "hono";
import type { UserRole, WebhookPoolRoutingInfo } from "../../shared/types.js";
import { hashPassword } from "../crypto.js";
import type { VaultDb } from "../db.js";
import { toUserPublic } from "../db.js";
import type { DiscordClient } from "../discord.js";
import { validateWebhookUrl } from "../discord.js";
import {
  type AuthVariables,
  getClientIp,
  requireAdmin,
  requireAuth,
} from "../middleware/auth.js";
import type { CleanupService } from "../services/cleanup.js";
import type { FsService } from "../services/fs.js";
import type { StorageService } from "../services/storage.js";

const USERNAME_REGEX = /^[a-zA-Z0-9._-]{3,32}$/;

export function createAdminRoutes(
  db: VaultDb,
  discord: DiscordClient,
  fsService: FsService,
  cleanup: CleanupService,
  storage?: StorageService
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  router.use("/api/admin/*", requireAuth(db), requireAdmin());

  router.get("/api/admin/stats", (c) => {
    return c.json(db.getAdminStats());
  });

  router.get("/api/admin/settings", (c) => {
    return c.json({ settings: db.getSettings() });
  });

  router.patch("/api/admin/settings", async (c) => {
    const admin = c.get("user");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const patch: Parameters<VaultDb["updateSettings"]>[0] = {};
    if (typeof body.allowPublicSignup === "boolean") {
      patch.allowPublicSignup = body.allowPublicSignup;
    }
    if (typeof body.allowUserByoWebhook === "boolean") {
      patch.allowUserByoWebhook = body.allowUserByoWebhook;
    }
    if (typeof body.defaultQuotaBytes === "number" && Number.isFinite(body.defaultQuotaBytes) && body.defaultQuotaBytes >= 0) {
      patch.defaultQuotaBytes = Math.floor(body.defaultQuotaBytes);
    }
    if (typeof body.trashRetentionDays === "number" && Number.isFinite(body.trashRetentionDays) && body.trashRetentionDays >= 1) {
      patch.trashRetentionDays = Math.floor(body.trashRetentionDays);
    }
    if (typeof body.orphanUploadHours === "number" && Number.isFinite(body.orphanUploadHours) && body.orphanUploadHours >= 1) {
      patch.orphanUploadHours = Math.floor(body.orphanUploadHours);
    }

    const updated = db.updateSettings(patch);
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.settings_update",
      detail: JSON.stringify(patch),
      ip: getClientIp(c),
    });
    return c.json({ settings: updated });
  });

  // --- Users ---
  router.get("/api/admin/users", (c) => {
    return c.json({ users: db.listUsers().map(toUserPublic) });
  });

  router.post("/api/admin/users", async (c) => {
    const admin = c.get("user");
    const body = (await c.req.json().catch(() => null)) as {
      username?: unknown;
      password?: unknown;
      role?: unknown;
      quotaBytes?: unknown;
    } | null;

    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const role: UserRole = body?.role === "admin" ? "admin" : "member";
    const settings = db.getSettings();
    const quotaBytes =
      typeof body?.quotaBytes === "number" && Number.isFinite(body.quotaBytes) && body.quotaBytes >= 0
        ? Math.floor(body.quotaBytes)
        : settings.defaultQuotaBytes;

    if (!USERNAME_REGEX.test(username)) {
      return c.json(
        { error: "Username must be 3-32 characters (letters, numbers, ., _, -)" },
        400
      );
    }
    if (password.length < 8 || password.length > 128) {
      return c.json({ error: "Password must be between 8 and 128 characters" }, 400);
    }
    if (db.getUserByUsername(username)) {
      return c.json({ error: "Username already exists" }, 409);
    }

    const created = db.createUser({
      username,
      passwordHash: hashPassword(password),
      role,
      quotaBytes,
    });
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.user_create",
      targetType: "user",
      targetId: created.id,
      detail: `username=${created.username}, role=${created.role}, quota=${created.quotaBytes}`,
      ip: getClientIp(c),
    });
    return c.json({ user: toUserPublic(created) }, 201);
  });

  router.patch("/api/admin/users/:id", async (c) => {
    const admin = c.get("user");
    const targetId = c.req.param("id");
    const target = db.getUserById(targetId);
    if (!target) {
      return c.json({ error: "User not found" }, 404);
    }

    const body = (await c.req.json().catch(() => null)) as {
      role?: unknown;
      quotaBytes?: unknown;
      disabled?: unknown;
      password?: unknown;
    } | null;

    if (target.id === admin.id && (body?.disabled === true || body?.role === "member")) {
      return c.json({ error: "Cannot demote or disable your own admin account" }, 400);
    }

    const patch: Parameters<VaultDb["updateUser"]>[1] = {};
    if (body?.role === "admin" || body?.role === "member") {
      patch.role = body.role;
    }
    if (typeof body?.quotaBytes === "number" && Number.isFinite(body.quotaBytes) && body.quotaBytes >= 0) {
      patch.quotaBytes = Math.floor(body.quotaBytes);
    }
    if (typeof body?.disabled === "boolean") {
      patch.disabled = body.disabled;
    }
    if (typeof body?.password === "string" && body.password.length > 0) {
      if (body.password.length < 8 || body.password.length > 128) {
        return c.json({ error: "Password must be between 8 and 128 characters" }, 400);
      }
      patch.passwordHash = hashPassword(body.password);
    }

    const updated = db.updateUser(targetId, patch)!;
    if (patch.disabled) {
      db.deleteUserSessions(targetId);
    }

    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.user_update",
      targetType: "user",
      targetId: updated.id,
      detail: `username=${updated.username}, role=${updated.role}, quota=${updated.quotaBytes}, disabled=${updated.disabled}`,
      ip: getClientIp(c),
    });
    return c.json({ user: toUserPublic(updated) });
  });

  router.delete("/api/admin/users/:id", async (c) => {
    const admin = c.get("user");
    const targetId = c.req.param("id");
    if (targetId === admin.id) {
      return c.json({ error: "Cannot delete your own admin account" }, 400);
    }
    const target = db.getUserById(targetId);
    if (!target) {
      return c.json({ error: "User not found" }, 404);
    }

    // Delete all user's Discord chunks before removing the user row
    const rootActive = db.listChildren(targetId, null);
    const rootTrashed = db.listTrashedRoots(targetId);
    let deletedMessages = 0;
    let failedMessages = 0;
    for (const root of [...rootActive, ...rootTrashed]) {
      const res = await fsService.permanentlyDeleteNodeInternal(root);
      deletedMessages += res.deletedMessages;
      failedMessages += res.failedMessages;
    }

    db.deleteUser(targetId);
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.user_delete",
      targetType: "user",
      targetId,
      detail: `username=${target.username}, discordDeleted=${deletedMessages}, discordFailed=${failedMessages}`,
      ip: getClientIp(c),
    });
    return c.json({ ok: true, deletedMessages, failedMessages });
  });

  // --- Webhook Pool ---
  const buildWebhookRoutingInfo = (userId: string): WebhookPoolRoutingInfo | undefined => {
    if (!storage) {
      return undefined;
    }
    const settings = db.getSettings();
    const byoOverrideActive =
      settings.allowUserByoWebhook && Boolean(db.getUserByoWebhookDecrypted(userId));
    const enabledPoolCount = db.countEnabledWebhooks();
    const mode: WebhookPoolRoutingInfo["mode"] = byoOverrideActive
      ? "byo"
      : enabledPoolCount > 0
        ? "pool"
        : "none";

    return {
      mode,
      enabledPoolCount,
      maxConcurrentChunks: storage.maxConcurrentChunks,
      effectiveConcurrency: byoOverrideActive
        ? 1
        : enabledPoolCount <= 0
          ? 1
          : Math.max(1, Math.min(storage.maxConcurrentChunks, enabledPoolCount)),
      minChunkSizeBytes: storage.minChunkSizeBytes,
      chunkSizeBytes: storage.chunkSizeBytes,
      byoOverrideActive,
    };
  };

  router.get("/api/admin/webhooks", (c) => {
    const admin = c.get("user");
    const routing = buildWebhookRoutingInfo(admin.id);
    return c.json({
      webhooks: db.listWebhooks(),
      ...(routing ? { routing } : {}),
    });
  });

  router.post("/api/admin/webhooks", async (c) => {
    const admin = c.get("user");
    const body = (await c.req.json().catch(() => null)) as {
      label?: unknown;
      url?: unknown;
      enabled?: unknown;
    } | null;
    const label = typeof body?.label === "string" ? body.label.trim() : "";
    const url = typeof body?.url === "string" ? body.url.trim() : "";
    const enabled = body?.enabled === false ? false : true;

    if (!label || label.length > 64) {
      return c.json({ error: "Label must be 1-64 characters" }, 400);
    }
    if (!validateWebhookUrl(url)) {
      return c.json({ error: "Invalid Discord webhook URL" }, 400);
    }

    const existing = db.findWebhookByUrlOrDiscordId(url);
    if (existing) {
      return c.json(
        { error: `Discord webhook already exists in pool as "${existing.label}"` },
        409
      );
    }

    const created = db.addWebhook(label, url, enabled);
    storage?.invalidateWebhookCache();
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.webhook_add",
      targetType: "webhook",
      targetId: created.id,
      detail: `${created.label} (${created.maskedUrl})`,
      ip: getClientIp(c),
    });
    return c.json({ webhook: created }, 201);
  });

  router.patch("/api/admin/webhooks/:id", async (c) => {
    const admin = c.get("user");
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as {
      label?: unknown;
      enabled?: unknown;
    } | null;

    const ok = db.updateWebhook(id, {
      label: typeof body?.label === "string" ? body.label : undefined,
      enabled: typeof body?.enabled === "boolean" ? body.enabled : undefined,
    });
    if (!ok) {
      return c.json({ error: "Webhook not found" }, 404);
    }
    storage?.invalidateWebhookCache();
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.webhook_update",
      targetType: "webhook",
      targetId: id,
      ip: getClientIp(c),
    });
    const routing = buildWebhookRoutingInfo(admin.id);
    return c.json({
      webhooks: db.listWebhooks(),
      ...(routing ? { routing } : {}),
    });
  });

  router.post("/api/admin/webhooks/:id/test", async (c) => {
    const id = c.req.param("id");
    const wh = db.getWebhookDecrypted(id);
    if (!wh) {
      return c.json({ error: "Webhook not found" }, 404);
    }
    const result = await discord.testWebhook(wh.url);
    db.updateWebhook(id, {
      lastStatus: result.status,
      lastCheckedAt: new Date().toISOString(),
    });
    return c.json(result);
  });

  router.delete("/api/admin/webhooks/:id", (c) => {
    const admin = c.get("user");
    const id = c.req.param("id");
    const deleted = db.deleteWebhook(id);
    if (!deleted) {
      return c.json({ error: "Webhook not found" }, 404);
    }
    storage?.invalidateWebhookCache();
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.webhook_delete",
      targetType: "webhook",
      targetId: id,
      ip: getClientIp(c),
    });
    return c.json({ ok: true });
  });

  // --- Audit Logs & Manual Cleanup ---
  router.get("/api/admin/audit", (c) => {
    const limitRaw = c.req.query("limit");
    const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number.parseInt(limitRaw, 10) : 200;
    const action = c.req.query("action") || undefined;
    return c.json({ logs: db.listAuditLogs(limit, action) });
  });

  router.post("/api/admin/cleanup", async (c) => {
    const admin = c.get("user");
    const result = await cleanup.runCleanupPass();
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "admin.cleanup_manual",
      detail: JSON.stringify(result),
      ip: getClientIp(c),
    });
    return c.json(result);
  });

  return router;
}
