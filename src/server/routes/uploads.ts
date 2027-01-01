import { Hono } from "hono";
import type { VaultDb } from "../db.js";
import { type AuthVariables, getClientIp, requireAuth } from "../middleware/auth.js";
import { FsError, type FsService } from "../services/fs.js";
import {
  NoWebhookConfiguredError,
  QuotaExceededError,
  UpstreamRateLimitedError,
} from "../services/storage.js";

function handleUploadError(
  c: {
    json: (body: unknown, status?: number) => Response;
    header: (name: string, value: string) => void;
  },
  err: unknown
): Response {
  if (err instanceof FsError) {
    return c.json({ error: err.message }, err.status as 400);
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
  throw err;
}

export function createUploadRoutes(
  db: VaultDb,
  fsService: FsService
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  router.use("/api/uploads/*", requireAuth(db));

  router.post("/api/uploads/init", async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => null)) as {
      parentId?: unknown;
      name?: unknown;
      size?: unknown;
      mimeType?: unknown;
      overwrite?: unknown;
    } | null;

    if (!body || typeof body !== "object") {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (typeof body.name !== "string") {
      return c.json({ error: "Missing or invalid file name" }, 400);
    }
    if (typeof body.size !== "number" || !Number.isSafeInteger(body.size) || body.size < 0) {
      return c.json({ error: "Invalid file size" }, 400);
    }
    if (body.parentId !== undefined && body.parentId !== null && typeof body.parentId !== "string") {
      return c.json({ error: "Invalid parentId" }, 400);
    }

    const parentId =
      typeof body.parentId === "string" && body.parentId.trim() !== ""
        ? body.parentId.trim()
        : null;
    const mimeType = typeof body.mimeType === "string" ? body.mimeType : undefined;
    const overwrite = Boolean(body.overwrite);

    try {
      const session = fsService.initChunkedUpload(user.id, {
        parentId,
        name: body.name,
        size: body.size,
        mimeType,
        overwrite,
      });
      return c.json(session, 201);
    } catch (err) {
      return handleUploadError(c as never, err);
    }
  });

  router.put("/api/uploads/:id/chunks/:index", async (c) => {
    const user = c.get("user");
    const uploadId = c.req.param("id");
    const rawIndex = c.req.param("index");
    if (!/^\d+$/.test(rawIndex)) {
      await c.req.raw.body?.cancel().catch(() => {});
      return c.json({ error: "Invalid chunk index" }, 400);
    }
    const chunkIndex = Number.parseInt(rawIndex, 10);

    try {
      const result = await fsService.uploadSessionChunk(
        user.id,
        uploadId,
        chunkIndex,
        c.req.raw.body,
        c.req.header("content-length") ?? null,
        c.req.raw.signal
      );
      return c.json(result, 200);
    } catch (err) {
      return handleUploadError(c as never, err);
    }
  });

  router.post("/api/uploads/:id/complete", async (c) => {
    const user = c.get("user");
    const uploadId = c.req.param("id");
    try {
      const completed = await fsService.completeChunkedUpload(user.id, uploadId);
      db.addAuditLog({
        userId: user.id,
        username: user.username,
        action: "file.upload",
        targetType: "file",
        targetId: completed.node.id,
        detail: `${completed.node.name} (${completed.node.size} B)`,
        ip: getClientIp(c),
      });
      return c.json(completed, 201);
    } catch (err) {
      return handleUploadError(c as never, err);
    }
  });

  router.delete("/api/uploads/:id", async (c) => {
    const user = c.get("user");
    const uploadId = c.req.param("id");
    try {
      const result = await fsService.abortChunkedUpload(user.id, uploadId);
      return c.json(result, 200);
    } catch (err) {
      return handleUploadError(c as never, err);
    }
  });

  return router;
}
