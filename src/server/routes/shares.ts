import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { PublicLinkInfoResponse, SharePermission } from "../../shared/types.js";
import type { ServerConfig } from "../config.js";
import {
  generateOpaqueToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from "../crypto.js";
import type { PublicLinkRecord, VaultDb } from "../db.js";
import {
  type AuthVariables,
  PUBLIC_LINK_COOKIE_PREFIX,
  getClientIp,
  requireAuth,
  shouldUseSecureCookie,
} from "../middleware/auth.js";
import { FsError, FsService } from "../services/fs.js";
import { RangeNotSatisfiableError, StorageService } from "../services/storage.js";

function computeUnlockCookieValue(link: PublicLinkRecord, masterKey: Buffer): string {
  return sha256Hex(
    Buffer.concat([
      masterKey,
      Buffer.from(`:publink:${link.id}:${link.passwordHash ?? ""}`, "utf8"),
    ])
  );
}

export function createShareRoutes(
  db: VaultDb,
  fsService: FsService,
  storage: StorageService,
  config: ServerConfig
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  const authGuard = requireAuth(db);

  // --- Authenticated sharing management ---
  router.get("/api/shares/with-me", authGuard, (c) => {
    const user = c.get("user");
    return c.json({ shares: db.listSharesWithUser(user.id) });
  });

  router.get("/api/shares/mine", authGuard, (c) => {
    const user = c.get("user");
    const nodeId = c.req.query("nodeId") || undefined;
    return c.json({
      internalShares: db.listSharesByOwner(user.id, nodeId),
      publicLinks: db.listPublicLinksByOwner(user.id, nodeId),
    });
  });

  router.post("/api/shares/internal", authGuard, async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => null)) as {
      nodeId?: unknown;
      username?: unknown;
      permission?: unknown;
    } | null;

    const nodeId = typeof body?.nodeId === "string" ? body.nodeId.trim() : "";
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const permission: SharePermission = body?.permission === "write" ? "write" : "read";

    if (!nodeId || !username) {
      return c.json({ error: "nodeId and username are required" }, 400);
    }

    try {
      const node = fsService.assertOwner(user.id, nodeId);
      const targetUser = db.getUserByUsername(username);
      if (!targetUser || targetUser.disabled) {
        return c.json({ error: "Target user not found" }, 404);
      }
      if (targetUser.id === user.id) {
        return c.json({ error: "Cannot share an item with yourself" }, 400);
      }

      const share = db.upsertShare({
        nodeId: node.id,
        ownerId: user.id,
        targetUserId: targetUser.id,
        permission,
      });

      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "share.internal_upsert",
        targetType: node.type,
        targetId: node.id,
        detail: `to=${targetUser.username}, permission=${permission}`,
        ip: getClientIp(c),
      });

      return c.json({ share }, 201);
    } catch (err) {
      if (err instanceof FsError) {
        return c.json({ error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  router.delete("/api/shares/internal/:id", authGuard, (c) => {
    const user = c.get("user");
    const share = db.getShareById(c.req.param("id"));
    if (!share) {
      return c.json({ error: "Share not found" }, 404);
    }
    if (share.ownerId !== user.id && share.targetUserId !== user.id) {
      return c.json({ error: "Not authorized to revoke this share" }, 403);
    }
    db.deleteShare(share.id);
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "share.internal_revoke",
      targetType: "share",
      targetId: share.id,
      ip: getClientIp(c),
    });
    return c.json({ ok: true });
  });

  router.post("/api/shares/public", authGuard, async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => null)) as {
      nodeId?: unknown;
      password?: unknown;
      expiresAt?: unknown;
    } | null;

    const nodeId = typeof body?.nodeId === "string" ? body.nodeId.trim() : "";
    const password =
      typeof body?.password === "string" && body.password.trim() !== ""
        ? body.password.trim()
        : null;
    let expiresAt: string | null = null;
    if (typeof body?.expiresAt === "string" && body.expiresAt.trim() !== "") {
      const parsed = Date.parse(body.expiresAt);
      if (!Number.isFinite(parsed) || parsed <= Date.now()) {
        return c.json({ error: "expiresAt must be a valid future ISO timestamp" }, 400);
      }
      expiresAt = new Date(parsed).toISOString();
    }

    if (!nodeId) {
      return c.json({ error: "nodeId is required" }, 400);
    }

    try {
      const node = fsService.assertOwner(user.id, nodeId);
      const token = generateOpaqueToken(18);
      const created = db.createPublicLink({
        token,
        nodeId: node.id,
        ownerId: user.id,
        passwordHash: password ? hashPassword(password) : null,
        expiresAt,
      });

      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "share.public_create",
        targetType: node.type,
        targetId: node.id,
        detail: `token=${token.slice(0, 8)}..., hasPassword=${Boolean(password)}, expiresAt=${expiresAt ?? "never"}`,
        ip: getClientIp(c),
      });

      return c.json(
        {
          link: {
            id: created.id,
            token: created.token,
            nodeId: created.nodeId,
            nodeName: node.name,
            nodeType: node.type,
            hasPassword: Boolean(created.passwordHash),
            expiresAt: created.expiresAt,
            downloadCount: created.downloadCount,
            createdAt: created.createdAt,
          },
        },
        201
      );
    } catch (err) {
      if (err instanceof FsError) {
        return c.json({ error: err.message }, err.status as 400);
      }
      throw err;
    }
  });

  router.delete("/api/shares/public/:id", authGuard, (c) => {
    const user = c.get("user");
    const link = db.getPublicLinkById(c.req.param("id"));
    if (!link) {
      return c.json({ error: "Public link not found" }, 404);
    }
    if (link.ownerId !== user.id && user.role !== "admin") {
      return c.json({ error: "Not authorized" }, 403);
    }
    db.deletePublicLink(link.id);
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "share.public_revoke",
      targetType: "public_link",
      targetId: link.id,
      ip: getClientIp(c),
    });
    return c.json({ ok: true });
  });

  // --- Unauthenticated Public Link access ---
  const resolvePublicLink = (token: string) => {
    const link = db.getPublicLinkByToken(token);
    if (!link) return { error: "Share link not found", status: 404 as const };
    if (link.expiresAt && Date.parse(link.expiresAt) <= Date.now()) {
      return { error: "Share link has expired", status: 410 as const };
    }
    const rootNode = db.getNode(link.nodeId);
    if (!rootNode || rootNode.trashedAt !== null || rootNode.status !== "ready") {
      return { error: "Shared item is no longer available", status: 404 as const };
    }
    return { link, rootNode };
  };

  const isLinkUnlocked = (c: Parameters<typeof getCookie>[0], link: PublicLinkRecord): boolean => {
    if (!link.passwordHash) return true;
    const cookieVal = getCookie(c, `${PUBLIC_LINK_COOKIE_PREFIX}${link.token}`);
    if (!cookieVal) return false;
    return cookieVal === computeUnlockCookieValue(link, config.masterKey);
  };

  router.get("/api/public/:token", (c) => {
    const resolved = resolvePublicLink(c.req.param("token") ?? "");
    if ("error" in resolved) {
      return c.json({ error: resolved.error }, resolved.status);
    }
    const { link, rootNode } = resolved;
    const unlocked = isLinkUnlocked(c, link);

    let targetNode = rootNode;
    const folderId = c.req.query("folderId");
    if (unlocked && folderId && rootNode.type === "folder" && folderId !== rootNode.id) {
      const candidate = db.getNode(folderId);
      if (
        !candidate ||
        candidate.trashedAt !== null ||
        candidate.status !== "ready" ||
        candidate.type !== "folder"
      ) {
        return c.json({ error: "Folder not found" }, 404);
      }
      const ancestors = db.getAncestors(candidate.id);
      if (!ancestors.some((a) => a.id === rootNode.id)) {
        return c.json({ error: "Folder outside shared scope" }, 403);
      }
      targetNode = candidate;
    }

    const children =
      unlocked && targetNode.type === "folder"
        ? db.listChildren(targetNode.ownerId, targetNode.id).map((child) => ({
            id: child.id,
            name: child.name,
            type: child.type,
            mimeType: child.mimeType,
            size: child.size,
            updatedAt: child.updatedAt,
          }))
        : undefined;

    const payload: PublicLinkInfoResponse = {
      token: link.token,
      nodeId: targetNode.id,
      nodeName: targetNode.name,
      nodeType: targetNode.type,
      mimeType: targetNode.mimeType,
      size: targetNode.size,
      requiresPassword: Boolean(link.passwordHash),
      unlocked,
      expiresAt: link.expiresAt,
      children,
    };
    return c.json(payload);
  });

  router.post("/api/public/:token/unlock", async (c) => {
    const resolved = resolvePublicLink(c.req.param("token") ?? "");
    if ("error" in resolved) {
      return c.json({ error: resolved.error }, resolved.status);
    }
    const { link } = resolved;
    if (!link.passwordHash) {
      return c.json({ unlocked: true });
    }
    const body = (await c.req.json().catch(() => null)) as { password?: unknown } | null;
    const password = typeof body?.password === "string" ? body.password : "";
    if (!verifyPassword(password, link.passwordHash)) {
      return c.json({ error: "Incorrect password" }, 401);
    }

    setCookie(c, `${PUBLIC_LINK_COOKIE_PREFIX}${link.token}`, computeUnlockCookieValue(link, config.masterKey), {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: shouldUseSecureCookie(c, config),
      maxAge: 86400,
    });
    return c.json({ unlocked: true });
  });

  const handlePublicContent = (headOnly: boolean) => (c: Context<{ Variables: AuthVariables }>) => {
    const resolved = resolvePublicLink(c.req.param("token") ?? "");
    if ("error" in resolved) {
      return c.json({ error: resolved.error }, resolved.status);
    }
    const { link, rootNode } = resolved;
    if (!isLinkUnlocked(c, link)) {
      return c.json({ error: "Password required" }, 401);
    }

    let fileNode = rootNode;
    const childId = c.req.query("nodeId");
    if (childId && childId !== rootNode.id) {
      const candidate = db.getNode(childId);
      if (!candidate || candidate.trashedAt !== null || candidate.status !== "ready") {
        return c.json({ error: "File not found" }, 404);
      }
      const ancestors = db.getAncestors(candidate.id);
      if (!ancestors.some((a) => a.id === rootNode.id)) {
        return c.json({ error: "Item outside shared scope" }, 403);
      }
      fileNode = candidate;
    }

    if (fileNode.type !== "file") {
      return c.json({ error: "Target is a folder, select a file to download" }, 400);
    }

    const download = c.req.query("download") === "1" || c.req.query("download") === "true";
    const rawTextPreview = c.req.query("preview") === "text";
    if (!headOnly && !c.req.header("range")) {
      db.incrementPublicLinkDownloads(link.id);
    }

    try {
      const streamed = storage.streamFileContent(fileNode, {
        rangeHeader: c.req.header("range"),
        headOnly,
        download,
        rawTextPreview,
      });
      return new Response(streamed.body, {
        status: streamed.status,
        headers: streamed.headers,
      });
    } catch (err) {
      if (err instanceof RangeNotSatisfiableError) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${err.totalSize}` },
        });
      }
      throw err;
    }
  };

  router.get("/api/public/:token/content", handlePublicContent(false));
  router.on("HEAD", "/api/public/:token/content", handlePublicContent(true));

  return router;
}
