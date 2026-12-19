import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

declare global {
  interface CryptoKey extends crypto.webcrypto.CryptoKey {}
}
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import {
  GCM_TAG_BYTES,
  MAX_CHUNKS,
  NONCE_PREFIX_BYTES,
  computeTotalChunks,
  decodeBase64Url,
} from "../shared/crypto.js";
import type {
  ChunkMode,
  ChunkUploadResponse,
  DeleteFileResponse,
  FileDetailResponse,
  FileInitRequest,
  FileInitResponse,
  PublicConfigResponse,
  WebhookMode,
} from "../shared/types.js";
import type { ServerConfig } from "./config.js";
import type { VaultDb } from "./db.js";
import {
  DiscordClient,
  WebhookPool,
  redactWebhookSecrets,
  validateWebhookUrl,
} from "./discord.js";

const CDN_EXPIRY_BUFFER_MS = 60_000;
const MAX_FILENAME_LENGTH = 512;
const MAX_MIME_TYPE_LENGTH = 128;
const MAX_INIT_BODY_BYTES = 64 * 1024;
const MIME_TYPE_REGEX = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Payload exceeds maximum allowed size (${maxBytes} bytes)`);
    this.name = "PayloadTooLargeError";
  }
}

async function readBoundedBytes(req: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsedLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  const stream = req.body;
  if (!stream) {
    return new Uint8Array(0);
  }

  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new PayloadTooLargeError(maxBytes);
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export interface CreateAppOptions {
  config: ServerConfig;
  db: VaultDb;
  pool: WebhookPool;
  discord: DiscordClient;
  staticDir?: string;
}

function parseNonNegativeIntParam(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function isValidNoncePrefix(noncePrefix: unknown): noncePrefix is string {
  if (typeof noncePrefix !== "string" || noncePrefix.trim() === "") {
    return false;
  }
  try {
    const decoded = decodeBase64Url(noncePrefix);
    return decoded.byteLength === NONCE_PREFIX_BYTES;
  } catch {
    return false;
  }
}

export function createApp(options: CreateAppOptions): Hono {
  const { config, db, pool, discord, staticDir } = options;
  const app = new Hono();

  app.onError((err, c) => {
    const safeMessage = redactWebhookSecrets(err instanceof Error ? err.message : "Internal server error");
    return c.json({ error: safeMessage }, 500);
  });

  app.get("/api/health", (c) => {
    return c.json({ ok: true });
  });

  app.get("/api/config", (c) => {
    const payload: PublicConfigResponse = {
      poolSize: pool.size,
      defaultChunkSizeBytes: config.chunkSizeBytes,
      defaultMinChunkSizeBytes: config.minChunkSizeBytes,
      maxChunkSizeBytes: config.maxChunkSizeBytes,
      defaultRandomizeChunks: true,
    };
    return c.json(payload);
  });

  app.get("/api/files", (c) => {
    return c.json({ files: db.listFiles() });
  });

  app.post("/api/files/init", async (c) => {
    let rawInitBytes: Uint8Array;
    try {
      rawInitBytes = await readBoundedBytes(c.req.raw, MAX_INIT_BODY_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      throw err;
    }

    let body: Partial<FileInitRequest>;
    try {
      body = JSON.parse(new TextDecoder().decode(rawInitBytes)) as Partial<FileInitRequest>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (typeof body.name !== "string" || body.name.trim().length === 0 || body.name.length > MAX_FILENAME_LENGTH) {
      return c.json({ error: "Invalid file name" }, 400);
    }

    let mimeType = "application/octet-stream";
    if (body.mimeType !== undefined) {
      if (typeof body.mimeType !== "string") {
        return c.json({ error: "Invalid mimeType" }, 400);
      }
      const trimmedMime = body.mimeType.trim();
      if (trimmedMime.length > 0) {
        if (trimmedMime.length > MAX_MIME_TYPE_LENGTH || !MIME_TYPE_REGEX.test(trimmedMime)) {
          return c.json({ error: "Invalid mimeType format" }, 400);
        }
        mimeType = trimmedMime.toLowerCase();
      }
    }

    if (typeof body.size !== "number" || !Number.isInteger(body.size) || body.size < 0) {
      return c.json({ error: "Invalid file size" }, 400);
    }

    if (
      typeof body.chunkSize !== "number" ||
      !Number.isInteger(body.chunkSize) ||
      body.chunkSize <= 0 ||
      body.chunkSize > config.maxChunkSizeBytes
    ) {
      return c.json({ error: `Invalid chunkSize (must be 1..${config.maxChunkSizeBytes})` }, 400);
    }

    const chunkMode: ChunkMode = body.chunkMode === undefined ? "fixed" : body.chunkMode;
    if (chunkMode !== "fixed" && chunkMode !== "random") {
      return c.json({ error: "Invalid chunkMode (expected 'random' or 'fixed')" }, 400);
    }

    const minExpectedTotalChunks = computeTotalChunks(body.size, body.chunkSize);
    if (minExpectedTotalChunks > MAX_CHUNKS) {
      return c.json({ error: `File requires too many chunks (max ${MAX_CHUNKS})` }, 400);
    }

    if (
      typeof body.totalChunks !== "number" ||
      !Number.isInteger(body.totalChunks) ||
      body.totalChunks < 1 ||
      body.totalChunks > MAX_CHUNKS
    ) {
      return c.json({ error: "Invalid totalChunks" }, 400);
    }

    if (chunkMode === "fixed") {
      if (body.totalChunks !== minExpectedTotalChunks) {
        return c.json({ error: `Invalid totalChunks (expected ${minExpectedTotalChunks})` }, 400);
      }
    } else {
      const maxAllowedChunks = body.size === 0 ? 1 : Math.min(MAX_CHUNKS, body.size);
      if (body.totalChunks < minExpectedTotalChunks || body.totalChunks > maxAllowedChunks) {
        return c.json(
          {
            error: `Invalid totalChunks for random chunk mode (expected ${minExpectedTotalChunks}..${maxAllowedChunks})`,
          },
          400
        );
      }
    }

    if (!isValidNoncePrefix(body.noncePrefix)) {
      return c.json({ error: "Invalid noncePrefix (expected base64url-encoded 8-byte value)" }, 400);
    }

    const webhookMode = body.webhookMode as WebhookMode | undefined;
    if (webhookMode !== "pool" && webhookMode !== "byo") {
      return c.json({ error: "Invalid webhookMode (expected 'pool' or 'byo')" }, 400);
    }

    let byoWebhookUrl: string | null = null;
    let poolSizeUsed = 0;

    if (webhookMode === "byo") {
      if (typeof body.webhookUrl !== "string" || !validateWebhookUrl(body.webhookUrl.trim())) {
        return c.json({ error: "Invalid BYO Discord webhook URL" }, 400);
      }
      byoWebhookUrl = body.webhookUrl.trim();
      poolSizeUsed = 1;
    } else {
      if (pool.isEmpty) {
        return c.json({ error: "Server webhook pool is empty; configure DISCORD_WEBHOOK_URLS or use BYO mode" }, 400);
      }
      poolSizeUsed = pool.size;
    }

    const fileId = crypto.randomUUID();
    db.createFile({
      id: fileId,
      name: body.name.trim(),
      mimeType,
      size: body.size,
      chunkSize: body.chunkSize,
      totalChunks: body.totalChunks,
      noncePrefix: body.noncePrefix,
      webhookMode,
      byoWebhookUrl,
      status: "uploading",
    });

    const response: FileInitResponse = {
      fileId,
      webhookMode,
      poolSizeUsed,
    };
    return c.json(response, 201);
  });

  app.post("/api/files/:fileId/chunks/:chunkIndex", async (c) => {
    const fileId = c.req.param("fileId");
    const chunkIndex = parseNonNegativeIntParam(c.req.param("chunkIndex"));
    if (chunkIndex === null) {
      return c.json({ error: "Invalid chunkIndex" }, 400);
    }

    const file = db.getFile(fileId);
    if (!file) {
      return c.json({ error: "File not found" }, 404);
    }

    if (file.status !== "uploading") {
      return c.json({ error: "File upload is already finalized" }, 409);
    }

    if (chunkIndex >= file.totalChunks) {
      return c.json({ error: `chunkIndex ${chunkIndex} out of bounds (totalChunks=${file.totalChunks})` }, 400);
    }

    const maxCiphertextSize = file.chunkSize + GCM_TAG_BYTES;
    let chunkBytes: Uint8Array;
    try {
      chunkBytes = await readBoundedBytes(c.req.raw, maxCiphertextSize);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: `Chunk exceeds max ciphertext size (${maxCiphertextSize} bytes)` }, 413);
      }
      throw err;
    }

    if (chunkBytes.byteLength < GCM_TAG_BYTES) {
      return c.json({ error: `Chunk payload too short (minimum ${GCM_TAG_BYTES} bytes for AES-GCM tag)` }, 400);
    }

    let webhookIndex: number;
    let webhookUrl: string;

    if (file.webhookMode === "byo") {
      const byoUrl = db.getFileByoWebhookUrl(fileId);
      if (!byoUrl || !validateWebhookUrl(byoUrl)) {
        return c.json({ error: "Missing or invalid BYO webhook for file" }, 500);
      }
      webhookIndex = 0;
      webhookUrl = byoUrl;
    } else {
      if (pool.isEmpty) {
        return c.json({ error: "Server webhook pool is empty" }, 503);
      }
      const selected = pool.next();
      webhookIndex = selected.index;
      webhookUrl = selected.url;
    }

    const attachmentName = `${fileId}.chunk.${chunkIndex}.enc`;
    const uploaded = await discord.uploadChunk(webhookUrl, chunkBytes, attachmentName);

    const plaintextSize =
      chunkBytes.byteLength >= GCM_TAG_BYTES ? chunkBytes.byteLength - GCM_TAG_BYTES : chunkBytes.byteLength;

    db.upsertChunk({
      fileId,
      chunkIndex,
      messageId: uploaded.messageId,
      webhookIndex,
      webhookUrl,
      plaintextSize,
      ciphertextSize: chunkBytes.byteLength,
      cdnUrl: uploaded.cdnUrl,
      cdnExpiresAt: uploaded.expiresAt,
    });

    const response: ChunkUploadResponse = {
      fileId,
      chunkIndex,
      messageId: uploaded.messageId,
      webhookIndex,
      ciphertextSize: chunkBytes.byteLength,
    };
    return c.json(response, 201);
  });

  app.post("/api/files/:fileId/complete", (c) => {
    const fileId = c.req.param("fileId");
    const file = db.getFile(fileId);
    if (!file) {
      return c.json({ error: "File not found" }, 404);
    }

    const chunks = db.listChunks(fileId);
    if (chunks.length !== file.totalChunks) {
      return c.json(
        {
          error: "Not all chunks have been uploaded",
          uploadedChunks: chunks.length,
          totalChunks: file.totalChunks,
        },
        400
      );
    }

    let summedPlaintextSize = 0;
    for (let i = 0; i < file.totalChunks; i++) {
      const chunk = chunks[i];
      if (!chunk || chunk.chunkIndex !== i) {
        return c.json(
          {
            error: `Missing chunk index ${i}`,
            uploadedChunks: chunks.length,
            totalChunks: file.totalChunks,
          },
          400
        );
      }
      summedPlaintextSize += chunk.plaintextSize;
    }

    if (summedPlaintextSize !== file.size) {
      return c.json(
        {
          error: `Uploaded plaintext size mismatch (expected ${file.size} bytes, got ${summedPlaintextSize} bytes)`,
        },
        400
      );
    }

    const updated = db.markFileReady(fileId);
    return c.json({ file: updated }, 200);
  });

  app.get("/api/files/:fileId", (c) => {
    const fileId = c.req.param("fileId");
    const file = db.getFile(fileId);
    if (!file) {
      return c.json({ error: "File not found" }, 404);
    }

    const chunks = db.listChunks(fileId);
    const response: FileDetailResponse = {
      file,
      chunks: chunks.map((chunk) => ({
        chunkIndex: chunk.chunkIndex,
        plaintextSize: chunk.plaintextSize,
        ciphertextSize: chunk.ciphertextSize,
        webhookIndex: chunk.webhookIndex,
        hasCachedUrl: Boolean(chunk.cdnUrl),
      })),
    };
    return c.json(response, 200);
  });

  app.get("/api/files/:fileId/chunks/:chunkIndex", async (c) => {
    const fileId = c.req.param("fileId");
    const chunkIndex = parseNonNegativeIntParam(c.req.param("chunkIndex"));
    if (chunkIndex === null) {
      return c.json({ error: "Invalid chunkIndex" }, 400);
    }

    const chunk = db.getChunk(fileId, chunkIndex);
    if (!chunk) {
      return c.json({ error: "Chunk not found" }, 404);
    }

    const now = Date.now();
    const isCacheFresh =
      Boolean(chunk.cdnUrl) &&
      chunk.cdnExpiresAt !== null &&
      chunk.cdnExpiresAt > now + CDN_EXPIRY_BUFFER_MS;

    let cdnUrl: string;
    let resigned = false;
    let cacheStatus: "hit" | "refreshed" = "hit";

    if (isCacheFresh) {
      cdnUrl = chunk.cdnUrl!;
    } else {
      const fresh = await discord.resignMessageAttachment(chunk.webhookUrl, chunk.messageId);
      db.updateChunkCdnUrl(fileId, chunkIndex, fresh.cdnUrl, fresh.expiresAt);
      cdnUrl = fresh.cdnUrl;
      resigned = true;
      cacheStatus = "refreshed";
    }

    let upstream = await discord.fetchCdnStream(cdnUrl);

    if (
      !resigned &&
      (upstream.status === 403 || upstream.status === 404 || upstream.status === 410)
    ) {
      await upstream.body?.cancel().catch(() => {});
      const fresh = await discord.resignMessageAttachment(chunk.webhookUrl, chunk.messageId);
      db.updateChunkCdnUrl(fileId, chunkIndex, fresh.cdnUrl, fresh.expiresAt);
      resigned = true;
      cacheStatus = "refreshed";
      upstream = await discord.fetchCdnStream(fresh.cdnUrl);
    }

    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      return c.json({ error: `Upstream Discord CDN error (HTTP ${upstream.status})` }, 502);
    }

    const contentLength = upstream.headers.get("content-length") ?? String(chunk.ciphertextSize);
    const headers = new Headers({
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Chunk-Index": String(chunkIndex),
      "X-Resigned": resigned ? "true" : "false",
      "X-Cache-Status": cacheStatus,
      "X-Content-Length": contentLength,
      "Access-Control-Expose-Headers": "X-Chunk-Index, X-Resigned, X-Cache-Status, X-Content-Length",
    });

    return new Response(upstream.body, {
      status: 200,
      headers,
    });
  });

  app.post("/api/files/:fileId/invalidate-cache", (c) => {
    const fileId = c.req.param("fileId");
    const file = db.getFile(fileId);
    if (!file) {
      return c.json({ error: "File not found" }, 404);
    }

    const cleared = db.invalidateFileCache(fileId);
    return c.json({ fileId, cleared }, 200);
  });

  app.delete("/api/files/:fileId", async (c) => {
    const fileId = c.req.param("fileId");
    const file = db.getFile(fileId);
    if (!file) {
      return c.json({ error: "File not found" }, 404);
    }

    const chunks = db.listChunks(fileId);
    let deletedMessages = 0;
    let failedMessages = 0;

    for (const chunk of chunks) {
      try {
        await discord.deleteMessage(chunk.webhookUrl, chunk.messageId);
        deletedMessages++;
      } catch {
        failedMessages++;
      }
    }

    db.deleteFile(fileId);

    const response: DeleteFileResponse = {
      fileId,
      deletedMessages,
      failedMessages,
    };
    return c.json(response, 200);
  });

  app.get("/sw-stream/*", (c) => {
    return c.json({ error: "Service Worker required for decrypted streaming" }, 404);
  });

  app.all("/api/*", (c) => {
    return c.json({ error: "Not found" }, 404);
  });

  if (staticDir && fs.existsSync(staticDir)) {
    const relativeRoot = path.relative(process.cwd(), path.resolve(staticDir)) || ".";
    const indexPath = path.join(path.resolve(staticDir), "index.html");

    app.use("/sw.js", async (c, next) => {
      c.header("Service-Worker-Allowed", "/");
      c.header("Cache-Control", "no-cache");
      await next();
    });

    app.use("/*", serveStatic({ root: relativeRoot }));

    if (fs.existsSync(indexPath)) {
      app.get("/*", serveStatic({ root: relativeRoot, path: "index.html" }));
    }
  }

  return app;
}
