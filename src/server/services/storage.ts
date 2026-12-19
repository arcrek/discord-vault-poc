import {
  GCM_TAG_BYTES,
  decodeBase64Url,
  randomIntInclusive,
} from "../../shared/crypto.js";
import type { ServerConfig } from "../config.js";
import { decryptChunkBuffer, deriveFileKey, encryptChunkBuffer } from "../crypto.js";
import type { ChunkRecord, NodeRecord, VaultDb } from "../db.js";
import type { DiscordClient, ResignedAttachmentResult } from "../discord.js";

const CDN_EXPIRY_BUFFER_MS = 60_000;

/**
 * Strict allowlist of MIME types safe to render inline on the application origin with
 * restrictive CSP + nosniff. Active/scriptable formats (HTML, SVG, XML, JS, etc.)
 * are NEVER served inline and are always forced to download as application/octet-stream.
 */
export const SAFE_INLINE_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "audio/mp4",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "application/pdf",
  "text/plain",
]);

export function buildContentDisposition(filename: string, disposition: "attachment" | "inline"): string {
  // Produce a genuine printable ASCII-only fallback for ByteString header safety
  const asciiFallback =
    filename
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7E]/g, "_")
      .replace(/["\\;\r\n]/g, "_")
      .trim() || "download";
  const encodedUtf8 = encodeURIComponent(filename);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

export class QuotaExceededError extends Error {
  readonly status = 507;
  constructor(message = "Storage quota exceeded") {
    super(message);
    this.name = "QuotaExceededError";
  }
}

export class NoWebhookConfiguredError extends Error {
  readonly status = 503;
  constructor(message = "No enabled Discord webhook configured") {
    super(message);
    this.name = "NoWebhookConfiguredError";
  }
}

export class RangeNotSatisfiableError extends Error {
  readonly status = 416;
  readonly totalSize: number;
  constructor(totalSize: number) {
    super(`Requested range not satisfiable for size ${totalSize}`);
    this.name = "RangeNotSatisfiableError";
    this.totalSize = totalSize;
  }
}

export interface ParsedByteRange {
  start: number;
  end: number; // inclusive
}

export function parseSingleByteRange(header: string, totalSize: number): ParsedByteRange | null {
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    return null;
  }
  const spec = trimmed.slice(6).trim();
  if (spec.includes(",") || spec === "") {
    return null;
  }
  const dashIdx = spec.indexOf("-");
  if (dashIdx === -1) {
    return null;
  }
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (totalSize === 0) {
    throw new RangeNotSatisfiableError(0);
  }

  let start: number;
  let end: number;

  if (startStr === "") {
    if (!/^\d+$/.test(endStr)) {
      throw new RangeNotSatisfiableError(totalSize);
    }
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      throw new RangeNotSatisfiableError(totalSize);
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    if (!/^\d+$/.test(startStr)) {
      throw new RangeNotSatisfiableError(totalSize);
    }
    start = Number.parseInt(startStr, 10);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
      throw new RangeNotSatisfiableError(totalSize);
    }
    if (endStr === "") {
      end = totalSize - 1;
    } else {
      if (!/^\d+$/.test(endStr)) {
        throw new RangeNotSatisfiableError(totalSize);
      }
      end = Number.parseInt(endStr, 10);
      if (!Number.isSafeInteger(end) || end < start) {
        throw new RangeNotSatisfiableError(totalSize);
      }
      end = Math.min(end, totalSize - 1);
    }
  }

  return { start, end };
}

export interface StreamUploadResult {
  totalSize: number;
  totalChunks: number;
  chunkSizeCeiling: number;
}

export interface StreamFileResult {
  status: 200 | 206;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

export class StorageService {
  private readonly db: VaultDb;
  private readonly discord: DiscordClient;
  private readonly config: ServerConfig;
  private webhookCursor = 0;
  private readonly inflightResigns = new Map<string, Promise<ResignedAttachmentResult>>();

  constructor(db: VaultDb, discord: DiscordClient, config: ServerConfig) {
    this.db = db;
    this.discord = discord;
    this.config = config;
  }

  pickWebhookForUser(ownerId: string): { id: string | null; url: string } {
    const settings = this.db.getSettings();
    if (settings.allowUserByoWebhook) {
      const byoUrl = this.db.getUserByoWebhookDecrypted(ownerId);
      if (byoUrl) {
        return { id: null, url: byoUrl };
      }
    }
    const enabled = this.db.listEnabledWebhooksDecrypted();
    if (enabled.length === 0) {
      throw new NoWebhookConfiguredError();
    }
    const selected = enabled[this.webhookCursor % enabled.length]!;
    this.webhookCursor = (this.webhookCursor + 1) % enabled.length;
    return { id: selected.id, url: selected.url };
  }

  private pickRandomChunkTarget(): number {
    return randomIntInclusive(this.config.minChunkSizeBytes, this.config.chunkSizeBytes);
  }

  /**
   * Streams an incoming byte stream into randomized encrypted chunks (2-9.5 MiB) directly to Discord,
   * maintaining O(1) RAM (~1 chunk per stream), persisting indexed byte_offset per chunk, and
   * storing rollback state in SQLite (no unbounded in-memory chunk tracking array).
   */
  async uploadStreamToNode(params: {
    nodeId: string;
    cryptoFileId?: string;
    generation: number;
    ownerId: string;
    noncePrefix: Uint8Array;
    stream: ReadableStream<Uint8Array> | null;
    availableQuotaBytes: number;
  }): Promise<StreamUploadResult> {
    const { nodeId, generation, ownerId, noncePrefix, stream, availableQuotaBytes } = params;
    const effectiveCryptoId = params.cryptoFileId ?? nodeId;
    const fileKey = deriveFileKey(this.config.masterKey, effectiveCryptoId);

    let chunkIndex = 0;
    let totalBytesWritten = 0;
    let targetSize = this.pickRandomChunkTarget();

    const pendingBuffers: Uint8Array[] = [];
    let pendingLength = 0;

    const takeBytes = (count: number): Uint8Array => {
      const out = Buffer.allocUnsafe(count);
      let written = 0;
      while (written < count) {
        const head = pendingBuffers[0]!;
        const needed = count - written;
        if (head.byteLength <= needed) {
          out.set(head, written);
          written += head.byteLength;
          pendingBuffers.shift();
        } else {
          out.set(head.subarray(0, needed), written);
          pendingBuffers[0] = head.subarray(needed);
          written += needed;
        }
      }
      pendingLength -= count;
      return out;
    };

    const flushChunk = async (plaintext: Uint8Array, isFinal: boolean): Promise<void> => {
      const chunkByteOffset = totalBytesWritten;
      const plaintextSize = plaintext.byteLength;
      const ciphertext = encryptChunkBuffer(fileKey, plaintext, {
        fileId: effectiveCryptoId,
        noncePrefix,
        chunkIndex,
        isFinal,
        chunkByteOffset,
        plaintextSize,
      });

      const webhook = this.pickWebhookForUser(ownerId);
      const attachmentName = `${effectiveCryptoId}.g${generation}.chunk.${chunkIndex}.enc`;
      const uploaded = await this.discord.uploadChunk(webhook.url, ciphertext, attachmentName);

      try {
        this.db.upsertChunk({
          nodeId,
          generation,
          chunkIndex,
          byteOffset: chunkByteOffset,
          messageId: uploaded.messageId,
          webhookId: webhook.id,
          webhookUrl: webhook.url,
          plaintextSize,
          ciphertextSize: ciphertext.byteLength,
          cdnUrl: uploaded.cdnUrl,
          cdnExpiresAt: uploaded.expiresAt,
        });
      } catch (dbErr) {
        // Persist remote message reference into durable retry queue (no FK to nodes) so it is never leaked!
        this.db.enqueuePendingDiscordDeleteRaw(uploaded.messageId, webhook.url);
        await this.drainPendingDiscordDeletes();
        throw dbErr;
      }

      totalBytesWritten += plaintextSize;
      chunkIndex += 1;
      targetSize = this.pickRandomChunkTarget();
    };

    const rollbackGeneration = async (): Promise<void> => {
      const queued = this.db.transaction(() =>
        this.db.enqueueAndDeleteChunksForGeneration(nodeId, generation)
      );
      if (queued > 0) {
        await this.drainPendingDiscordDeletes();
      }
    };

    const reader = stream?.getReader() ?? null;
    try {
      let totalSeenBytes = 0;

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          totalSeenBytes += value.byteLength;
          if (totalSeenBytes > availableQuotaBytes) {
            await reader.cancel().catch(() => {});
            throw new QuotaExceededError();
          }

          pendingBuffers.push(value);
          pendingLength += value.byteLength;

          // Flush full chunks ONLY when pendingLength > targetSize (guarantees >= 1 byte lookahead => isFinal === false)
          while (pendingLength > targetSize) {
            const plain = takeBytes(targetSize);
            await flushChunk(plain, false);
          }
        }
      }

      if (pendingLength === 0 && chunkIndex === 0) {
        await flushChunk(new Uint8Array(0), true);
      } else {
        while (pendingLength > this.config.chunkSizeBytes) {
          const plain = takeBytes(this.config.chunkSizeBytes);
          await flushChunk(plain, false);
        }
        if (pendingLength > 0) {
          const plain = takeBytes(pendingLength);
          await flushChunk(plain, true);
        }
      }

      return {
        totalSize: totalBytesWritten,
        totalChunks: chunkIndex,
        chunkSizeCeiling: this.config.chunkSizeBytes,
      };
    } catch (err) {
      await rollbackGeneration();
      throw err;
    } finally {
      reader?.releaseLock();
    }
  }

  private async resignChunkDeduped(chunk: ChunkRecord): Promise<ResignedAttachmentResult> {
    const key = `${chunk.nodeId}:${chunk.generation}:${chunk.chunkIndex}`;
    const existing = this.inflightResigns.get(key);
    if (existing) {
      return existing;
    }
    const webhookUrl = this.db.decryptChunkWebhookUrl(chunk);
    const promise = this.discord
      .resignMessageAttachment(webhookUrl, chunk.messageId)
      .then((fresh) => {
        this.db.updateChunkCdnUrl(
          chunk.nodeId,
          chunk.generation,
          chunk.chunkIndex,
          fresh.cdnUrl,
          fresh.expiresAt
        );
        return fresh;
      })
      .finally(() => {
        this.inflightResigns.delete(key);
      });
    this.inflightResigns.set(key, promise);
    return promise;
  }

  private async fetchEncryptedChunkBytes(chunk: ChunkRecord): Promise<Buffer> {
    const now = Date.now();
    const isFresh =
      Boolean(chunk.cdnUrl) &&
      chunk.cdnExpiresAt !== null &&
      chunk.cdnExpiresAt > now + CDN_EXPIRY_BUFFER_MS;

    let cdnUrl: string;
    let resigned = false;
    if (isFresh) {
      cdnUrl = chunk.cdnUrl!;
    } else {
      const fresh = await this.resignChunkDeduped(chunk);
      cdnUrl = fresh.cdnUrl;
      resigned = true;
    }

    let upstream = await this.discord.fetchCdnStream(cdnUrl);
    if (
      !resigned &&
      (upstream.status === 403 || upstream.status === 404 || upstream.status === 410)
    ) {
      await upstream.body?.cancel().catch(() => {});
      const fresh = await this.resignChunkDeduped(chunk);
      upstream = await this.discord.fetchCdnStream(fresh.cdnUrl);
    }

    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      throw new Error(`Upstream Discord CDN error (HTTP ${upstream.status})`);
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    if (buf.byteLength < GCM_TAG_BYTES) {
      throw new Error("Corrupted ciphertext chunk from upstream CDN");
    }
    return buf;
  }

  async decryptSingleChunk(
    node: NodeRecord,
    chunk: ChunkRecord,
    isFinal: boolean
  ): Promise<Buffer> {
    if (!node.noncePrefix) {
      throw new Error(`Node ${node.id} missing noncePrefix`);
    }
    const effectiveCryptoId = node.cryptoFileId ?? node.id;
    const fileKey = deriveFileKey(this.config.masterKey, effectiveCryptoId);
    const noncePrefix = decodeBase64Url(node.noncePrefix);
    const ciphertext = await this.fetchEncryptedChunkBytes(chunk);
    return decryptChunkBuffer(fileKey, ciphertext, {
      fileId: effectiveCryptoId,
      noncePrefix,
      chunkIndex: chunk.chunkIndex,
      isFinal,
      chunkByteOffset: chunk.byteOffset,
      plaintextSize: chunk.plaintextSize,
    });
  }

  streamFileContent(
    node: NodeRecord,
    options: {
      rangeHeader?: string | null;
      headOnly?: boolean;
      download?: boolean;
      rawTextPreview?: boolean;
      forWebDav?: boolean;
    } = {}
  ): StreamFileResult {
    const totalSize = node.size;
    const etag = `"${node.id}-g${node.activeGeneration}-${node.size}-${Date.parse(node.updatedAt) || 0}"`;
    const lastModified = new Date(node.updatedAt).toUTCString();

    const normalizedMime = (node.mimeType || "application/octet-stream").trim().toLowerCase();
    const isSafeInline = SAFE_INLINE_MIME_TYPES.has(normalizedMime);

    const headers = new Headers({
      "Accept-Ranges": "bytes",
      ETag: etag,
      "Last-Modified": lastModified,
      "Cache-Control": "private, max-age=0, must-revalidate",
      "X-Content-Type-Options": "nosniff",
    });

    if (options.forWebDav) {
      // WebDAV clients expect the original stored MIME type without Content-Disposition attachment forced
      headers.set("Content-Type", normalizedMime);
      headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    } else if (options.rawTextPreview) {
      // Safe plain-text fetch for client-side <pre> rendering (never executed as HTML/SVG/JS)
      headers.set("Content-Type", "text/plain; charset=utf-8");
      headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
      headers.set("Content-Disposition", buildContentDisposition(node.name, "inline"));
    } else if (options.download || !isSafeInline) {
      // Force download for explicit downloads AND all active/untrusted MIME types (HTML, SVG, XML, JS, etc.)
      headers.set("Content-Type", options.download && isSafeInline ? normalizedMime : "application/octet-stream");
      headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
      headers.set("Content-Disposition", buildContentDisposition(node.name, "attachment"));
    } else {
      // Safe inline media/image/PDF/plain-text preview with restrictive CSP
      headers.set("Content-Type", normalizedMime === "text/plain" ? "text/plain; charset=utf-8" : normalizedMime);
      if (normalizedMime === "application/pdf") {
        headers.set("Content-Security-Policy", "default-src 'none'; script-src 'none'; base-uri 'none'");
      } else {
        headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
      }
      headers.set("Content-Disposition", buildContentDisposition(node.name, "inline"));
    }

    let status: 200 | 206 = 200;
    let rangeStart = 0;
    let rangeEnd = totalSize - 1;

    if (options.rangeHeader) {
      const parsed = parseSingleByteRange(options.rangeHeader, totalSize);
      if (parsed) {
        status = 206;
        rangeStart = parsed.start;
        rangeEnd = parsed.end;
        headers.set("Content-Range", `bytes ${rangeStart}-${rangeEnd}/${totalSize}`);
      }
    }

    const contentLength = totalSize === 0 ? 0 : rangeEnd - rangeStart + 1;
    headers.set("Content-Length", String(contentLength));

    if (options.headOnly) {
      return { status, headers, body: null };
    }

    if (totalSize === 0) {
      return {
        status: 200,
        headers,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
      };
    }

    // Indexed O(log N) lookup returning ONLY chunks overlapping [rangeStart, rangeEnd]
    const matchingChunks = this.db.listChunksInByteRange(
      node.id,
      node.activeGeneration,
      rangeStart,
      rangeEnd
    );
    const totalChunks = node.totalChunks;
    let cursor = 0;

    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (cursor >= matchingChunks.length) {
          controller.close();
          return;
        }
        const chunkRecord = matchingChunks[cursor++]!;
        try {
          const plaintext = await this.decryptSingleChunk(
            node,
            chunkRecord,
            chunkRecord.chunkIndex === totalChunks - 1
          );
          const sliceStart = Math.max(0, rangeStart - chunkRecord.byteOffset);
          const sliceEnd = Math.min(
            chunkRecord.plaintextSize,
            rangeEnd - chunkRecord.byteOffset + 1
          );
          const slice = plaintext.subarray(sliceStart, sliceEnd);
          controller.enqueue(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
          if (cursor >= matchingChunks.length) {
            controller.close();
          }
        } catch (err) {
          controller.error(err);
        }
      },
    });

    return { status, headers, body };
  }

  async copyFileContent(params: {
    sourceNode: NodeRecord;
    targetNodeId: string;
    targetGeneration: number;
    targetOwnerId: string;
    targetNoncePrefix: Uint8Array;
    availableQuotaBytes: number;
  }): Promise<StreamUploadResult> {
    const streamed = this.streamFileContent(params.sourceNode, { forWebDav: true });
    return this.uploadStreamToNode({
      nodeId: params.targetNodeId,
      generation: params.targetGeneration,
      ownerId: params.targetOwnerId,
      noncePrefix: params.targetNoncePrefix,
      stream: streamed.body,
      availableQuotaBytes: params.availableQuotaBytes,
    });
  }

  /**
   * Attempts to delete all queued Discord messages in pending_discord_deletes.
   * Failed deletions remain queued for retry on subsequent passes / CleanupService runs.
   */
  async drainPendingDiscordDeletes(limit = 200): Promise<{ deleted: number; failed: number }> {
    const pending = this.db.listPendingDiscordDeletes(limit);
    let deleted = 0;
    let failed = 0;
    for (const item of pending) {
      try {
        const webhookUrl = this.db.decryptPendingDeleteWebhookUrl(item);
        await this.discord.deleteMessage(webhookUrl, item.messageId);
        this.db.removePendingDiscordDelete(item.id);
        deleted++;
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : "Delete failed";
        this.db.markPendingDiscordDeleteAttemptFailed(item.id, msg);
      }
    }
    return { deleted, failed };
  }
}
