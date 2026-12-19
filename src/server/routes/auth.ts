import { Hono } from "hono";
import type {
  AppPasswordScope,
  AuthStatusResponse,
  CreateAppPasswordResponse,
} from "../../shared/types.js";
import type { ServerConfig } from "../config.js";
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from "../crypto.js";
import type { VaultDb } from "../db.js";
import { toUserPublic } from "../db.js";
import type { DiscordClient } from "../discord.js";
import { validateWebhookUrl } from "../discord.js";
import {
  type AuthVariables,
  clearSessionCookie,
  getClientIp,
  requireAuth,
  resolveSessionUser,
  setSessionCookie,
} from "../middleware/auth.js";

const USERNAME_REGEX = /^[a-zA-Z0-9._-]{3,32}$/;

export function createAuthRoutes(
  db: VaultDb,
  discord: DiscordClient,
  config: ServerConfig
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();

  const issueSession = (c: Parameters<typeof setSessionCookie>[0], userId: string): void => {
    const token = generateOpaqueToken(32);
    const expiresAt = new Date(Date.now() + config.sessionTtlDays * 86400_000).toISOString();
    db.createSession({
      userId,
      tokenHash: sha256Hex(token),
      expiresAt,
      userAgent: c.req.header("user-agent") ?? null,
    });
    setSessionCookie(c, token, config);
  };

  router.get("/api/auth/status", (c) => {
    const needsSetup = db.countUsers() === 0;
    const settings = db.getSettings();
    const resolved = resolveSessionUser(c, db);
    const payload: AuthStatusResponse = {
      needsSetup,
      allowPublicSignup: settings.allowPublicSignup,
      allowUserByoWebhook: settings.allowUserByoWebhook,
      user: resolved ? toUserPublic(resolved.user) : null,
    };
    return c.json(payload);
  });

  router.post("/api/auth/setup", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      username?: unknown;
      password?: unknown;
    } | null;
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (!USERNAME_REGEX.test(username)) {
      return c.json(
        { error: "Username must be 3-32 characters (letters, numbers, ., _, -)" },
        400
      );
    }
    if (password.length < 8 || password.length > 128) {
      return c.json({ error: "Password must be between 8 and 128 characters" }, 400);
    }

    const passwordHash = hashPassword(password);
    let admin;
    try {
      admin = db.transaction(() => {
        if (db.countUsers() > 0) {
          throw new Error("SETUP_ALREADY_COMPLETE");
        }
        const settings = db.getSettings();
        return db.createUser({
          username,
          passwordHash,
          role: "admin",
          quotaBytes: settings.defaultQuotaBytes,
        });
      });
    } catch (err) {
      if (err instanceof Error && err.message === "SETUP_ALREADY_COMPLETE") {
        return c.json({ error: "Initial admin account has already been configured" }, 409);
      }
      throw err;
    }

    issueSession(c, admin.id);
    db.addAuditLog({
      userId: admin.id,
      username: admin.username,
      action: "auth.setup",
      targetType: "user",
      targetId: admin.id,
      detail: "Initial admin account created",
      ip: getClientIp(c),
    });
    return c.json({ user: toUserPublic(admin) }, 201);
  });

  router.post("/api/auth/register", async (c) => {
    if (db.countUsers() === 0) {
      return c.json({ error: "System requires initial admin setup first" }, 400);
    }
    const settings = db.getSettings();
    if (!settings.allowPublicSignup) {
      return c.json({ error: "Public registration is disabled by administrator" }, 403);
    }

    const body = (await c.req.json().catch(() => null)) as {
      username?: unknown;
      password?: unknown;
    } | null;
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";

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
      return c.json({ error: "Username is already taken" }, 409);
    }

    const user = db.createUser({
      username,
      passwordHash: hashPassword(password),
      role: "member",
      quotaBytes: settings.defaultQuotaBytes,
    });
    issueSession(c, user.id);
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "auth.register",
      targetType: "user",
      targetId: user.id,
      ip: getClientIp(c),
    });
    return c.json({ user: toUserPublic(user) }, 201);
  });

  router.post("/api/auth/login", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      username?: unknown;
      password?: unknown;
    } | null;
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";

    const user = username ? db.getUserByUsername(username) : null;
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return c.json({ error: "Invalid username or password" }, 401);
    }
    if (user.disabled) {
      return c.json({ error: "Account is disabled" }, 403);
    }

    issueSession(c, user.id);
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "auth.login",
      ip: getClientIp(c),
    });
    return c.json({ user: toUserPublic(user) });
  });

  router.post("/api/auth/logout", (c) => {
    const resolved = resolveSessionUser(c, db);
    if (resolved) {
      db.deleteSessionByTokenHash(resolved.session.tokenHash);
      db.addAuditLog({
        userId: resolved.user.id,
        username: resolved.user.username,
        action: "auth.logout",
        ip: getClientIp(c),
      });
    }
    clearSessionCookie(c, config);
    return c.json({ ok: true });
  });

  // Authenticated account endpoints
  const authGuard = requireAuth(db);

  router.post("/api/auth/password", authGuard, async (c) => {
    const user = c.get("user");
    const session = c.get("session");
    const body = (await c.req.json().catch(() => null)) as {
      currentPassword?: unknown;
      newPassword?: unknown;
    } | null;
    const currentPassword = typeof body?.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body?.newPassword === "string" ? body.newPassword : "";

    if (!verifyPassword(currentPassword, user.passwordHash)) {
      return c.json({ error: "Current password is incorrect" }, 400);
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return c.json({ error: "New password must be between 8 and 128 characters" }, 400);
    }

    db.updateUser(user.id, { passwordHash: hashPassword(newPassword) });
    db.deleteUserSessions(user.id, session.id);
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "auth.password_change",
      ip: getClientIp(c),
    });
    return c.json({ ok: true });
  });

  router.get("/api/users/directory", authGuard, (c) => {
    const me = c.get("user");
    const users = db
      .listUsers()
      .filter((u) => !u.disabled && u.id !== me.id)
      .map((u) => ({ id: u.id, username: u.username, role: u.role }));
    return c.json({ users });
  });

  // WebDAV App Passwords
  router.get("/api/account/webdav-passwords", authGuard, (c) => {
    const user = c.get("user");
    return c.json({ appPasswords: db.listAppPasswords(user.id) });
  });

  router.post("/api/account/webdav-passwords", authGuard, async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => null)) as {
      label?: unknown;
      scope?: unknown;
    } | null;
    const label = typeof body?.label === "string" ? body.label.trim() : "";
    const scope: AppPasswordScope = body?.scope === "read" ? "read" : "write";

    if (!label || label.length > 64) {
      return c.json({ error: "Label must be 1-64 characters" }, 400);
    }

    const secret = `dv_${generateOpaqueToken(24)}`;
    const prefix = secret.slice(0, 10);
    const created = db.createAppPassword({
      userId: user.id,
      label,
      prefix,
      secretHash: sha256Hex(secret),
      scope,
    });

    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "webdav.token_create",
      targetType: "app_password",
      targetId: created.id,
      detail: `label=${label}, scope=${scope}`,
      ip: getClientIp(c),
    });

    const resp: CreateAppPasswordResponse = {
      appPassword: created,
      secret,
    };
    return c.json(resp, 201);
  });

  router.delete("/api/account/webdav-passwords/:id", authGuard, (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const deleted = db.deleteAppPassword(user.id, id);
    if (!deleted) {
      return c.json({ error: "App password not found" }, 404);
    }
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "webdav.token_revoke",
      targetType: "app_password",
      targetId: id,
      ip: getClientIp(c),
    });
    return c.json({ ok: true });
  });

  // User BYO Discord Webhook
  router.put("/api/account/byo-webhook", authGuard, async (c) => {
    const settings = db.getSettings();
    if (!settings.allowUserByoWebhook) {
      return c.json({ error: "BYO Discord webhook is disabled by administrator" }, 403);
    }
    const user = c.get("user");
    const body = (await c.req.json().catch(() => null)) as { webhookUrl?: unknown } | null;
    const webhookUrl = typeof body?.webhookUrl === "string" ? body.webhookUrl.trim() : "";
    if (!validateWebhookUrl(webhookUrl)) {
      return c.json({ error: "Invalid Discord webhook URL" }, 400);
    }
    const updated = db.setUserByoWebhook(user.id, webhookUrl)!;
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "account.byo_webhook_set",
      ip: getClientIp(c),
    });
    return c.json({ user: toUserPublic(updated) });
  });

  router.delete("/api/account/byo-webhook", authGuard, (c) => {
    const user = c.get("user");
    const updated = db.setUserByoWebhook(user.id, null)!;
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "account.byo_webhook_clear",
      ip: getClientIp(c),
    });
    return c.json({ user: toUserPublic(updated) });
  });

  router.post("/api/account/byo-webhook/test", authGuard, async (c) => {
    const user = c.get("user");
    const url = db.getUserByoWebhookDecrypted(user.id);
    if (!url) {
      return c.json({ error: "No BYO webhook configured" }, 404);
    }
    const result = await discord.testWebhook(url);
    return c.json(result);
  });

  return router;
}
