import { Hono, type Context } from "hono";
import type { VaultDb } from "../db.js";
import { toNodeDto } from "../db.js";
import { type AuthVariables, getClientIp, requireAuth } from "../middleware/auth.js";
import { FsError, FsService } from "../services/fs.js";
import {
  NoWebhookConfiguredError,
  QuotaExceededError,
  RangeNotSatisfiableError,
  StorageService,
  UpstreamRateLimitedError,
} from "../services/storage.js";
import { MultipartError, parseStreamingMultipartFile } from "../utils/multipart.js";

function handleFsError(
  c: {
    json: (body: unknown, status?: number) => Response;
    header: (name: string, value: string) => void;
  },
  err: unknown
): Response {
  if (err instanceof FsError) {
    return c.json({ error: err.message }, err.status as 400);
  }
  if (err instanceof MultipartError) {
    return c.json({ error: err.message }, 400);
  }
  if (err instanceof QuotaExceededError) {
    return c.json({ error: err.message }, 507);
  }
  if (err instanceof UpstreamRateLimitedError) {
    c.header("Retry-After", String(err.retryAfterSeconds));
    return c.json(
      { error: err.message, retryAfterSeconds: err.retryAfterSeconds },
      503
    );
  }
  if (err instanceof NoWebhookConfiguredError) {
    return c.json({ error: err.message }, 503);
  }
  if (err instanceof RangeNotSatisfiableError) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${err.totalSize}` },
    });
  }
  throw err;
}

export function createNodeRoutes(
  db: VaultDb,
  fsService: FsService,
  storage: StorageService
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  const authGuard = requireAuth(db);

  router.use("/api/nodes/*", authGuard);
  router.use("/api/nodes", authGuard);

  router.get("/api/nodes", (c) => {
    const user = c.get("user");
    const q = c.req.query("q");
    const mime = c.req.query("mime");
    if (q && q.trim() !== "") {
      const nodes = fsService.search(user.id, q, mime);
      return c.json({
        folder: null,
        breadcrumbs: [{ id: null, name: `Tìm kiếm: "${q.trim()}"` }],
        nodes,
      });
    }
    const parentIdRaw = c.req.query("parentId");
    const parentId = parentIdRaw && parentIdRaw.trim() !== "" ? parentIdRaw.trim() : null;
    try {
      const result = fsService.listFolder(user.id, parentId);
      return c.json(result);
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  router.get("/api/nodes/tree", (c) => {
    const user = c.get("user");
    return c.json({ folders: fsService.getFolderTree(user.id) });
  });

  router.get("/api/nodes/trash", (c) => {
    const user = c.get("user");
    const items = db.listTrashedRoots(user.id).map((n) => toNodeDto(n, { permission: "owner" }));
    return c.json({ nodes: items });
  });

  router.post("/api/nodes/trash/empty", async (c) => {
    const user = c.get("user");
    const result = await fsService.emptyTrash(user.id);
    db.addAuditLog({
      userId: user.id,
      username: user.username,
      action: "trash.empty",
      detail: `nodes=${result.deletedNodes}, discordDeleted=${result.deletedMessages}, discordFailed=${result.failedMessages}`,
      ip: getClientIp(c),
    });
    return c.json(result);
  });

  router.post("/api/nodes/folder", async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => null)) as {
      parentId?: unknown;
      name?: unknown;
    } | null;
    const parentId =
      typeof body?.parentId === "string" && body.parentId.trim() !== ""
        ? body.parentId.trim()
        : null;
    const name = typeof body?.name === "string" ? body.name : "";

    try {
      const folder = fsService.createFolder(user.id, parentId, name);
      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "folder.create",
        targetType: "folder",
        targetId: folder.id,
        detail: folder.name,
        ip: getClientIp(c),
      });
      return c.json({ node: folder }, 201);
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  router.post("/api/nodes/upload", async (c) => {
    const user = c.get("user");
    const contentType = c.req.header("content-type") ?? "";
    const parentIdRaw = c.req.query("parentId");
    const parentId = parentIdRaw && parentIdRaw.trim() !== "" ? parentIdRaw.trim() : null;
    const overwrite = c.req.query("overwrite") === "true" || c.req.query("overwrite") === "1";

    try {
      if (contentType.toLowerCase().startsWith("multipart/form-data")) {
        let parsed;
        try {
          parsed = await parseStreamingMultipartFile(c.req.raw.body, contentType);
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : "Invalid multipart upload" }, 400);
        }
        const initialParent =
          parsed.fields.parentId && parsed.fields.parentId.trim() !== ""
            ? parsed.fields.parentId.trim()
            : parentId;
        const uploaded = await fsService.uploadFileStream(user.id, {
          parentId: initialParent,
          name: parsed.filename,
          mimeType: parsed.contentType || undefined,
          contentLength: null,
          stream: parsed.stream,
          overwrite,
          signal: c.req.raw.signal,
          resolveTrailingParentId:
            initialParent !== null
              ? undefined
              : async () => {
                  const allFields = await parsed.trailingFieldsReady;
                  if (allFields.parentId && allFields.parentId.trim() !== "") {
                    return allFields.parentId.trim();
                  }
                  return null;
                },
        });
        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "file.upload",
          targetType: "file",
          targetId: uploaded.node.id,
          detail: `${uploaded.node.name} (${uploaded.node.size} B)`,
          ip: getClientIp(c),
        });
        return c.json({ node: uploaded.node, overwritten: uploaded.overwritten }, 201);
      }

      // Raw binary streaming upload (preferred by Web UI for O(1) RAM streaming)
      const rawName =
        c.req.query("name") ??
        (c.req.header("x-file-name") ? decodeURIComponent(c.req.header("x-file-name")!) : "");
      if (!rawName) {
        return c.json({ error: "Missing file name (query 'name' or 'X-File-Name' header)" }, 400);
      }
      const mimeType = c.req.query("mimeType") ?? c.req.header("x-file-mime") ?? undefined;
      const clHeader = c.req.header("content-length");
      const contentLength = clHeader && /^\d+$/.test(clHeader) ? Number.parseInt(clHeader, 10) : null;

      const uploaded = await fsService.uploadFileStream(user.id, {
        parentId,
        name: rawName,
        mimeType,
        contentLength,
        stream: c.req.raw.body,
        overwrite,
        signal: c.req.raw.signal,
      });

      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "file.upload",
        targetType: "file",
        targetId: uploaded.node.id,
        detail: `${uploaded.node.name} (${uploaded.node.size} B)`,
        ip: getClientIp(c),
      });
      return c.json({ node: uploaded.node, overwritten: uploaded.overwritten }, 201);
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  router.get("/api/nodes/:id", (c) => {
    const user = c.get("user");
    try {
      const { node, permission } = fsService.assertRead(user.id, c.req.param("id"));
      const owner = db.getUserById(node.ownerId);
      return c.json({
        node: toNodeDto(node, { permission, ownerUsername: owner?.username }),
      });
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  const handleContent = (headOnly: boolean) => (c: Context<{ Variables: AuthVariables }>) => {
    const user = c.get("user");
    try {
      const { node } = fsService.assertRead(user.id, c.req.param("id") ?? "");
      if (node.type !== "file" || node.trashedAt !== null) {
        return c.json({ error: "Node is not an active file" }, 400);
      }
      const download = c.req.query("download") === "1" || c.req.query("download") === "true";
      const rawTextPreview = c.req.query("preview") === "text";
      const streamed = storage.streamFileContent(node, {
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
      return handleFsError(c as never, err);
    }
  };

  router.get("/api/nodes/:id/content", handleContent(false));
  router.on("HEAD", "/api/nodes/:id/content", handleContent(true));

  router.patch("/api/nodes/:id", async (c) => {
    const user = c.get("user");
    const nodeId = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as {
      name?: unknown;
      parentId?: unknown;
      overwrite?: unknown;
    } | null;

    try {
      let updated;
      if (body && "parentId" in body) {
        const targetParentId =
          typeof body.parentId === "string" && body.parentId.trim() !== ""
            ? body.parentId.trim()
            : null;
        const moved = await fsService.moveNode(user.id, nodeId, targetParentId, {
          newName: typeof body.name === "string" ? body.name : undefined,
          overwrite: Boolean(body.overwrite),
        });
        updated = moved.node;
      } else if (typeof body?.name === "string") {
        updated = fsService.renameNode(user.id, nodeId, body.name);
      } else {
        return c.json({ error: "Nothing to update" }, 400);
      }

      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "node.update",
        targetType: updated.type,
        targetId: updated.id,
        detail: updated.name,
        ip: getClientIp(c),
      });
      return c.json({ node: updated });
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  router.post("/api/nodes/:id/copy", async (c) => {
    const user = c.get("user");
    const nodeId = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as {
      targetParentId?: unknown;
      newName?: unknown;
      overwrite?: unknown;
    } | null;

    const targetParentId =
      typeof body?.targetParentId === "string" && body.targetParentId.trim() !== ""
        ? body.targetParentId.trim()
        : null;

    try {
      const copied = await fsService.copyNode(user.id, nodeId, targetParentId, {
        newName: typeof body?.newName === "string" ? body.newName : undefined,
        overwrite: Boolean(body?.overwrite),
      });
      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "node.copy",
        targetType: copied.node.type,
        targetId: copied.node.id,
        detail: copied.node.name,
        ip: getClientIp(c),
      });
      return c.json({ node: copied.node }, 201);
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  router.post("/api/nodes/:id/restore", (c) => {
    const user = c.get("user");
    try {
      const restored = fsService.restoreNode(user.id, c.req.param("id"));
      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "node.restore",
        targetType: restored.type,
        targetId: restored.id,
        detail: restored.name,
        ip: getClientIp(c),
      });
      return c.json({ node: restored });
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  router.delete("/api/nodes/:id", async (c) => {
    const user = c.get("user");
    const nodeId = c.req.param("id");
    const permanent = c.req.query("permanent") === "1" || c.req.query("permanent") === "true";

    try {
      if (permanent) {
        const result = await fsService.permanentlyDeleteNode(user.id, nodeId);
        db.addAuditLog({
          userId: user.id,
          username: user.username,
          action: "node.delete_permanent",
          targetType: "node",
          targetId: nodeId,
          detail: `discordDeleted=${result.deletedMessages}, discordFailed=${result.failedMessages}`,
          ip: getClientIp(c),
        });
        return c.json({ ok: true, ...result });
      }

      const trashed = fsService.trashNode(user.id, nodeId);
      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "node.trash",
        targetType: trashed.type,
        targetId: trashed.id,
        detail: trashed.name,
        ip: getClientIp(c),
      });
      return c.json({ node: trashed });
    } catch (err) {
      return handleFsError(c as never, err);
    }
  });

  return router;
}
