import {
  GCM_TAG_BYTES,
  decodeBase64Url,
  planChunksForVariableByteRange,
  randomIntInclusive,
} from "../../shared/crypto.js";
import type { ServerConfig } from "../config.js";
import { decryptChunkBuffer, deriveFileKey, encryptChunkBuffer } from "../crypto.js";
import type { ChunkRecord, NodeRecord, VaultDb } from "../db.js";
import type { DiscordClient, ResignedAttachmentResult } from "../discord.js";

const CDN_EXPIRY_BUFFER_MS = 60_000;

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
  // Support single range (multiple ranges fall back to 200 or first range check)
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
    // Suffix range: bytes=-500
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
   * maintaining O(1) RAM (~1 chunk per stream) and enforcing user quota on the fly.
   * Uses lookahead buffering so isFinal is authenticated accurately even when Content-Length is unknown.
   */
  async uploadStreamToNode(params: {
    nodeId: string;
    ownerId: string;
    noncePrefix: Uint8Array;
    stream: ReadableStream<Uint8Array> | null;
    availableQuotaBytes: number;
  }): Promise<StreamUploadResult> {
    const { nodeId, ownerId, noncePrefix, stream, availableQuotaBytes } = params;
    const fileKey = deriveFileKey(this.config.masterKey, nodeId);

    const uploadedChunks: Array<{ webhookUrl: string; messageId: string }> = [];
    let chunkIndex = 0;
    let totalBytesWritten = 0;
    let targetSize = this.pickRandomChunkTarget();

    // Maintain a small queue of unread buffers so we always know if more bytes follow (lookahead)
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
        fileId: nodeId,
        noncePrefix,
        chunkIndex,
        isFinal,
        chunkByteOffset,
        plaintextSize,
      });

      const webhook = this.pickWebhookForUser(ownerId);
      const attachmentName = `${nodeId}.chunk.${chunkIndex}.enc`;
      const uploaded = await this.discord.uploadChunk(webhook.url, ciphertext, attachmentName);
      uploadedChunks.push({ webhookUrl: webhook.url, messageId: uploaded.messageId });

      this.db.upsertChunk({
        nodeId,
        chunkIndex,
        messageId: uploaded.messageId,
        webhookId: webhook.id,
        webhookUrl: webhook.url,
        plaintextSize,
        ciphertextSize: ciphertext.byteLength,
        cdnUrl: uploaded.cdnUrl,
        cdnExpiresAt: uploaded.expiresAt,
      });

      totalBytesWritten += plaintextSize;
      chunkIndex += 1;
      targetSize = this.pickRandomChunkTarget();
    };

    const rollbackUploaded = async (): Promise<void> => {
      for (const item of uploadedChunks) {
        try {
          await this.discord.deleteMessage(item.webhookUrl, item.messageId);
        } catch {
          // Best-effort cleanup of failed upload chunks
        }
      }
      this.db.deleteChunksForNode(nodeId);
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

          // Flush full chunks ONLY when pendingLength > targetSize (guarantees >= 1 byte lookahead, so isFinal === false!)
          while (pendingLength > targetSize) {
            const plain = takeBytes(targetSize);
            await flushChunk(plain, false);
          }
        }
      }

      // Stream reached EOF: flush remaining bytes (could be > maxChunkSize if last read was huge, or 0 bytes)
      if (pendingLength === 0 && chunkIndex === 0) {
        // 0-byte file: store 1 authenticated empty chunk so Range/GET logic is completely uniform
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
      await rollbackUploaded();
      throw err;
    } finally {
      reader?.releaseLock();
    }
  }

  private async resignChunkDeduped(chunk: ChunkRecord): Promise<ResignedAttachmentResult> {
    const key = `${chunk.nodeId}:${chunk.chunkIndex}`;
    const existing = this.inflightResigns.get(key);
    if (existing) {
      return existing;
    }
    const webhookUrl = this.db.decryptChunkWebhookUrl(chunk);
    const promise = this.discord
      .resignMessageAttachment(webhookUrl, chunk.messageId)
      .then((fresh) => {
        this.db.updateChunkCdnUrl(chunk.nodeId, chunk.chunkIndex, fresh.cdnUrl, fresh.expiresAt);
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
    chunkByteOffset: number,
    isFinal: boolean
  ): Promise<Buffer> {
    if (!node.noncePrefix) {
      throw new Error(`Node ${node.id} missing noncePrefix`);
    }
    const fileKey = deriveFileKey(this.config.masterKey, node.id);
    const noncePrefix = decodeBase64Url(node.noncePrefix);
    const ciphertext = await this.fetchEncryptedChunkBytes(chunk);
    return decryptChunkBuffer(fileKey, ciphertext, {
      fileId: node.id,
      noncePrefix,
      chunkIndex: chunk.chunkIndex,
      isFinal,
      chunkByteOffset,
      plaintextSize: chunk.plaintextSize,
    });
  }

  streamFileContent(
    node: NodeRecord,
    options: { rangeHeader?: string | null; headOnly?: boolean; download?: boolean } = {}
  ): StreamFileResult {
    const chunks = this.db.listChunks(node.id);
    const chunkSizes = chunks.map((c) => c.plaintextSize);
    const totalSize = node.size;
    const etag = `"${node.id}-${node.size}-${Date.parse(node.updatedAt) || 0}"`;
    const lastModified = new Date(node.updatedAt).toUTCString();

    const headers = new Headers({
      "Content-Type": node.mimeType || "application/octet-stream",
      "Accept-Ranges": "bytes",
      ETag: etag,
      "Last-Modified": lastModified,
      "Cache-Control": "private, max-age=0, must-revalidate",
    });

    if (options.download) {
      const safeAscii = node.name.replace(/["\\\r\n]/g, "_");
      const encoded = encodeURIComponent(node.name);
      headers.set("Content-Disposition", `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`);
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

    const slicePlans = planChunksForVariableByteRange(chunkSizes, rangeStart, rangeEnd);
    const totalChunks = chunks.length;
    let planIdx = 0;

    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (planIdx >= slicePlans.length) {
          controller.close();
          return;
        }
        const plan = slicePlans[planIdx++]!;
        const chunkRecord = chunks[plan.chunkIndex];
        if (!chunkRecord) {
          controller.error(new Error(`Missing chunk #${plan.chunkIndex} for node ${node.id}`));
          return;
        }
        try {
          const plaintext = await this.decryptSingleChunk(
            node,
            chunkRecord,
            plan.chunkStartOffset,
            plan.chunkIndex === totalChunks - 1
          );
          const slice = plaintext.subarray(plan.sliceStartInChunk, plan.sliceEndInChunk);
          controller.enqueue(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
          if (planIdx >= slicePlans.length) {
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
    targetOwnerId: string;
    targetNoncePrefix: Uint8Array;
    availableQuotaBytes: number;
  }): Promise<StreamUploadResult> {
    const streamed = this.streamFileContent(params.sourceNode);
    return this.uploadStreamToNode({
      nodeId: params.targetNodeId,
      ownerId: params.targetOwnerId,
      noncePrefix: params.targetNoncePrefix,
      stream: streamed.body,
      availableQuotaBytes: params.availableQuotaBytes,
    });
  }

  async deleteChunksOnDiscord(chunks: ChunkRecord[]): Promise<{ deleted: number; failed: number }> {
    let deleted = 0;
    let failed = 0;
    for (const chunk of chunks) {
      try {
        const webhookUrl = this.db.decryptChunkWebhookUrl(chunk);
        await this.discord.deleteMessage(webhookUrl, chunk.messageId);
        deleted++;
      } catch {
        failed++;
      }
    }
    return { deleted, failed };
  }
}
