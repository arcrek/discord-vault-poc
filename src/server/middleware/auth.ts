import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppPasswordScope } from "../../shared/types.js";
import type { ServerConfig } from "../config.js";
import { hashPassword, sha256Hex } from "../crypto.js";
import type { AppPasswordRecord, SessionRecord, UserRecord, VaultDb } from "../db.js";

export const SESSION_COOKIE_NAME = "dv_session";
export const PUBLIC_LINK_COOKIE_PREFIX = "dv_pub_";

export interface AuthVariables {
  user: UserRecord;
  session: SessionRecord;
}

export function getClientIp(c: Context): string | null {
  const fwd = c.req.header("x-forwarded-for");
  if (fwd) {
    return fwd.split(",")[0]?.trim() || null;
  }
  return c.req.header("x-real-ip") ?? null;
}

export function shouldUseSecureCookie(c: Context, config: ServerConfig): boolean {
  if (config.cookieSecure === "true") return true;
  if (config.cookieSecure === "false") return false;
  const proto = c.req.header("x-forwarded-proto");
  if (proto) {
    return proto.split(",")[0]?.trim().toLowerCase() === "https";
  }
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function setSessionCookie(c: Context, token: string, config: ServerConfig): void {
  setCookie(c, SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: shouldUseSecureCookie(c, config),
    maxAge: config.sessionTtlDays * 86400,
  });
}

export function clearSessionCookie(c: Context, config: ServerConfig): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: shouldUseSecureCookie(c, config),
  });
}

export function resolveSessionUser(
  c: Context,
  db: VaultDb
): { user: UserRecord; session: SessionRecord } | null {
  const token = getCookie(c, SESSION_COOKIE_NAME);
  if (!token) return null;
  const session = db.getSessionByTokenHash(sha256Hex(token));
  if (!session) return null;
  if (Date.parse(session.expiresAt) <= Date.now()) {
    db.deleteSessionByTokenHash(session.tokenHash);
    return null;
  }
  const user = db.getUserById(session.userId);
  if (!user || user.disabled) {
    return null;
  }
  db.touchSession(session.id);
  return { user, session };
}

export function requireSameOriginForCookieMutations(): MiddlewareHandler {
  const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method.toUpperCase())) {
      await next();
      return;
    }
    // Check cross-site requests when cookies are present (protects against untrusted sibling-origin CSRF)
    const hasCookie = Boolean(c.req.header("cookie"));
    if (hasCookie) {
      const origin = c.req.header("origin");
      const secFetchSite = c.req.header("sec-fetch-site")?.toLowerCase();
      if (secFetchSite === "cross-site") {
        return c.json({ error: "Cross-site state-changing request blocked" }, 403);
      }
      if (origin && origin !== "null") {
        try {
          const reqHost = (c.req.header("x-forwarded-host") || c.req.header("host") || new URL(c.req.url).host).toLowerCase();
          const originHost = new URL(origin).host.toLowerCase();
          if (reqHost && originHost !== reqHost) {
            return c.json({ error: "Origin mismatch on state-changing request" }, 403);
          }
        } catch {
          return c.json({ error: "Invalid Origin header" }, 403);
        }
      }
    }
    await next();
  };
}

export function requireAuth(db: VaultDb): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const resolved = resolveSessionUser(c, db);
    if (!resolved) {
      return c.json({ error: "Authentication required" }, 401);
    }
    c.set("user", resolved.user);
    c.set("session", resolved.session);
    await next();
  };
}

export function requireAdmin(): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user || user.role !== "admin") {
      return c.json({ error: "Admin privileges required" }, 403);
    }
    await next();
  };
}

export interface WebDavAuthResult {
  user: UserRecord;
  appPassword: AppPasswordRecord;
  scope: AppPasswordScope;
}

export function authenticateWebDavBasic(
  authHeader: string | undefined,
  db: VaultDb
): WebDavAuthResult | null {
  if (!authHeader || !authHeader.startsWith("Basic ")) {
    return null;
  }
  const b64 = authHeader.slice(6).trim();
  let decoded: string;
  try {
    decoded = Buffer.from(b64, "base64").toString("utf8");
  } catch {
    return null;
  }
  const colonIdx = decoded.indexOf(":");
  if (colonIdx <= 0) {
    return null;
  }
  const username = decoded.slice(0, colonIdx).trim();
  const secret = decoded.slice(colonIdx + 1);
  if (!username || !secret) {
    return null;
  }

  const user = db.getUserByUsername(username);
  if (!user || user.disabled) {
    return null;
  }

  const appPassword = db.findAppPasswordBySecretHash(user.id, sha256Hex(secret));
  if (!appPassword) {
    return null;
  }

  db.touchAppPassword(appPassword.id);
  return {
    user,
    appPassword,
    scope: appPassword.scope,
  };
}

export function bootstrapInitialData(db: VaultDb, config: ServerConfig): void {
  // Seed Discord webhooks from env on fresh DB
  if (db.countWebhooks() === 0 && config.webhookUrls.length > 0) {
    config.webhookUrls.forEach((url, index) => {
      db.addWebhook(`Env Webhook #${index + 1}`, url, true);
    });
  }

  // Optional headless admin bootstrap from env (for Docker / CI)
  if (db.countUsers() === 0 && config.adminUsername && config.adminPassword) {
    if (config.adminPassword.length >= 8) {
      db.createUser({
        username: config.adminUsername,
        passwordHash: hashPassword(config.adminPassword),
        role: "admin",
        quotaBytes: config.defaultQuotaBytes,
      });
    }
  }
}
