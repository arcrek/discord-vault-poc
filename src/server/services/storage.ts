import crypto from "node:crypto";
import {
  GCM_TAG_BYTES,
  decodeBase64Url,
  randomIntInclusive,
} from "../../shared/crypto.js";
import {
  DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS,
  DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK,
  type ServerConfig,
} from "../config.js";
import {
  type ServerChunkCryptoParams,
  decryptChunkBuffer,
  deriveFileKey,
  encryptChunkBuffer,
  encryptChunkInPlace,
} from "../crypto.js";
import type { ChunkRecord, NodeRecord, VaultDb } from "../db.js";
import {
  type DiscordClient,
  DiscordRateLimitError,
  DiscordTransientError,
  type ResignedAttachmentResult,
  type UploadedChunkResult,
  createAbortError,
  isAbortError,
} from "../discord.js";
import {
  AsyncSemaphore,
  NoWebhookConfiguredError,
  UpstreamRateLimitedError,
  WebhookScheduler,
} from "./uploadScheduler.js";

export { NoWebhookConfiguredError, UpstreamRateLimitedError };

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
  md5Hex: string;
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
  readonly chunkSemaphore: AsyncSemaphore;
  readonly webhookScheduler: WebhookScheduler;
  private readonly chunkBufferPool: Buffer[] = [];
  private readonly inflightResigns = new Map<string, Promise<ResignedAttachmentResult>>();

  constructor(
    db: VaultDb,
    discord: DiscordClient,
    config: ServerConfig,
    options?: { nowImpl?: () => number }
  ) {
    this.db = db;
    this.discord = discord;
    this.config = config;
    const maxConcurrent = Math.max(
      1,
      config.uploadMaxConcurrentChunks ?? DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS
    );
    const maxPerWebhook = Math.max(
      1,
      config.uploadMaxConcurrentPerWebhook ?? DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK
    );
    this.chunkSemaphore = new AsyncSemaphore(maxConcurrent);
    this.webhookScheduler = new WebhookScheduler(db, {
      maxConcurrentChunks: maxConcurrent,
      maxConcurrentPerWebhook: maxPerWebhook,
      nowImpl: options?.nowImpl,
    });
  }

  get minChunkSizeBytes(): number {
    return this.config.minChunkSizeBytes;
  }

  get chunkSizeBytes(): number {
    return this.config.chunkSizeBytes;
  }

  get maxConcurrentChunks(): number {
    return this.chunkSemaphore.maxConcurrency;
  }

  get maxConcurrentPerWebhook(): number {
    return this.webhookScheduler.maxPerWebhook;
  }

  invalidateWebhookCache(): void {
    this.webhookScheduler.invalidateCache();
  }

  assertWebhookAvailable(ownerId: string): void {
    this.webhookScheduler.assertWebhookAvailable(ownerId);
  }

  assertNotIpBanned(): void {
    const remainingMs = this.webhookScheduler.getIpBanRemainingMs();
    if (remainingMs > 0) {
      throw new UpstreamRateLimitedError(remainingMs);
    }
  }

  getRecommendedConcurrency(ownerId: string): number {
    return this.webhookScheduler.getRecommendedConcurrency(ownerId);
  }

  pickWebhookForUser(ownerId: string): { id: string | null; url: string } {
    const lease = this.webhookScheduler.acquireWebhook(ownerId);
    this.webhookScheduler.releaseWebhook(lease);
    return { id: lease.id, url: lease.url };
  }

  encryptNodeChunk(plaintext: Uint8Array, params: ServerChunkCryptoParams): Buffer {
    const fileKey = deriveFileKey(this.config.masterKey, params.fileId);
    return encryptChunkBuffer(fileKey, plaintext, params);
  }

  encryptNodeChunkInPlace(slotBuffer: Buffer, params: ServerChunkCryptoParams): Buffer {
    const fileKey = deriveFileKey(this.config.masterKey, params.fileId);
    return encryptChunkInPlace(fileKey, slotBuffer, params);
  }

  acquireChunkBuffer(requiredBytes = this.config.chunkSizeBytes + GCM_TAG_BYTES): Buffer {
    const minLen = Math.max(this.config.chunkSizeBytes + GCM_TAG_BYTES, requiredBytes);
    while (this.chunkBufferPool.length > 0) {
      const candidate = this.chunkBufferPool.pop()!;
      if (candidate.byteLength >= minLen) {
        return candidate;
      }
    }
    return Buffer.allocUnsafe(minLen);
  }

  releaseChunkBuffer(buf: Buffer): void {
    const maxSlotBytes = this.config.chunkSizeBytes + GCM_TAG_BYTES;
    if (
      buf.byteLength === maxSlotBytes &&
      this.chunkBufferPool.length < this.chunkSemaphore.maxConcurrency
    ) {
      this.chunkBufferPool.push(buf);
    }
  }

  async uploadCiphertextWithFailover(
    ownerId: string,
    ciphertext: Uint8Array,
    attachmentName: string,
    signal?: AbortSignal
  ): Promise<{
    uploaded: UploadedChunkResult;
    webhookId: string | null;
    webhookUrl: string;
    bufferSafeToReuse: boolean;
  }> {
    const maxRetries = this.discord.getMaxRetries();
    const maxRetryDelayMs = this.discord.getMaxRetryDelayMs();
    const excludeUrls = new Set<string>();
    let allAttemptsSafe = true;

    this.assertNotIpBanned();

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const lease = await this.webhookScheduler.acquireWebhookAsync(ownerId, {
        excludeUrls,
        signal,
        sleepImpl: (ms, sig) => this.discord.sleep(ms, sig),
        maxWaitChunkMs: maxRetryDelayMs > 0 ? maxRetryDelayMs : undefined,
      });
      let rateLimitHeadersPublished = false;
      let published429DelayMs: number | null = null;
      let published429IsGlobal = false;
      try {
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        const uploaded = await this.discord.uploadChunkSingleAttempt(
          lease.url,
          ciphertext,
          attachmentName,
          signal,
          {
            onRateLimitHeaders: (info, retryAfterHeaderMs, isRateLimitResponse) => {
              rateLimitHeadersPublished = true;
              this.webhookScheduler.reportResponseRateLimit(lease.url, info);
              const headerDelayMs = Math.max(retryAfterHeaderMs ?? 0, info.resetAfterMs ?? 0);
              if (
                headerDelayMs > 0 &&
                (isRateLimitResponse || retryAfterHeaderMs !== null || info.isGlobal)
              ) {
                this.webhookScheduler.reportRateLimit(lease.url, headerDelayMs, info.isGlobal);
                if (isRateLimitResponse) {
                  published429DelayMs = Math.max(published429DelayMs ?? 0, headerDelayMs);
                  published429IsGlobal = published429IsGlobal || info.isGlobal;
                }
              }
            },
            onLateUploadedMessage: (lateUploaded) => {
              try {
                this.db.enqueuePendingDiscordDeleteRaw(lateUploaded.messageId, lease.url);
              } catch {
                // Ignore if database was already closed during shutdown
              }
            },
          }
        );
        if (!rateLimitHeadersPublished && uploaded.rateLimit) {
          this.webhookScheduler.reportResponseRateLimit(lease.url, uploaded.rateLimit);
        }
        if (uploaded.bufferSafeToReuse === false) {
          allAttemptsSafe = false;
        }
        return {
          uploaded,
          webhookId: lease.id,
          webhookUrl: lease.url,
          bufferSafeToReuse: allAttemptsSafe,
        };
      } catch (err) {
        allAttemptsSafe = false;
        if (signal?.aborted || isAbortError(err)) {
          throw signal?.aborted ? createAbortError(signal) : err;
        }
        if (err instanceof DiscordRateLimitError) {
          const fallbackDelayMs = Math.min(maxRetryDelayMs, 500 * Math.pow(2, attempt));
          const retryMs =
            err.retryAfterMs !== null &&
            Number.isFinite(err.retryAfterMs) &&
            err.retryAfterMs >= 0
              ? err.retryAfterMs
              : fallbackDelayMs;
          if (err.isIpBan) {
            const banMs =
              err.retryAfterMs !== null &&
              Number.isFinite(err.retryAfterMs) &&
              err.retryAfterMs > 0
                ? err.retryAfterMs
                : Math.max(60_000, maxRetryDelayMs);
            this.webhookScheduler.reportIpBan(banMs);
            throw new UpstreamRateLimitedError(banMs);
          }
          const needsReport =
            published429DelayMs === null ||
            retryMs > published429DelayMs ||
            (err.isGlobal && !published429IsGlobal);
          if (needsReport) {
            this.webhookScheduler.reportRateLimit(lease.url, retryMs, err.isGlobal);
          }
          if (!err.isGlobal) {
            excludeUrls.add(lease.url);
          }
          if (attempt >= maxRetries) {
            throw new Error(
              `Discord API rate limited (429) during uploadChunk after ${maxRetries} retries`
            );
          }
          continue;
        }
        if (err instanceof DiscordTransientError) {
          const cooldownMs = Math.min(5_000, 1_000 * Math.pow(2, attempt));
          this.webhookScheduler.reportTransientFailure(lease.url, cooldownMs);
          excludeUrls.add(lease.url);
          if (attempt >= maxRetries) {
            throw err;
          }
          continue;
        }
        throw err;
      } finally {
        this.webhookScheduler.releaseWebhook(lease);
      }
    }

    throw new Error("Discord API rate limited (429) during uploadChunk");
  }

  private pickRandomChunkTarget(): number {
    return randomIntInclusive(this.config.minChunkSizeBytes, this.config.chunkSizeBytes);
  }

  /**
   * Streams an incoming byte stream into randomized encrypted chunks (default 8-9.5 MiB) directly
   * to Discord with bounded parallel fan-out across healthy webhooks, enforcing the server-wide
   * global chunk semaphore and persisting indexed byte_offset per chunk with atomic SQLite rollback.
   */
  async uploadStreamToNode(params: {
    nodeId: string;
    cryptoFileId?: string;
    generation: number;
    ownerId: string;
    noncePrefix: Uint8Array;
    stream: ReadableStream<Uint8Array> | null;
    availableQuotaBytes: number;
    signal?: AbortSignal;
  }): Promise<StreamUploadResult> {
    const { nodeId, generation, ownerId, noncePrefix, stream, availableQuotaBytes, signal } =
      params;
    this.assertWebhookAvailable(ownerId);
    this.assertNotIpBanned();
    if (signal?.aborted) {
      await stream?.cancel().catch(() => {});
      throw createAbortError(signal);
    }

    const effectiveCryptoId = params.cryptoFileId ?? nodeId;
    const fileKey = deriveFileKey(this.config.masterKey, effectiveCryptoId);
    const streamLimit = this.getRecommendedConcurrency(ownerId);
    const md5 = crypto.createHash("md5");

    let chunkIndex = 0;
    let totalBytesWritten = 0;
    let targetSize = this.pickRandomChunkTarget();

    const pendingBuffers: Uint8Array[] = [];
    let pendingLength = 0;

    const inFlight = new Set<Promise<void>>();
    let firstError: unknown = null;
    let aborted = false;
    const streamAbortController = new AbortController();
    const markAborted = (reason?: unknown): void => {
      aborted = true;
      if (!streamAbortController.signal.aborted) {
        streamAbortController.abort(reason);
      }
    };

    const takeBytesInto = (dest: Buffer, count: number): void => {
      let written = 0;
      while (written < count) {
        const head = pendingBuffers[0]!;
        const needed = count - written;
        if (head.byteLength <= needed) {
          dest.set(head, written);
          written += head.byteLength;
          pendingBuffers.shift();
        } else {
          dest.set(head.subarray(0, needed), written);
          pendingBuffers[0] = head.subarray(needed);
          written += needed;
        }
      }
      pendingLength -= count;
    };

    const waitForSlotAndAcquire = async (): Promise<void> => {
      while (inFlight.size >= streamLimit && !aborted) {
        await Promise.race(inFlight);
      }
      if (firstError !== null) {
        throw firstError;
      }
      try {
        await this.chunkSemaphore.acquire(streamAbortController.signal);
      } catch (acqErr) {
        if (firstError !== null) {
          throw firstError;
        }
        throw acqErr;
      }
      if (firstError !== null) {
        this.chunkSemaphore.release();
        throw firstError;
      }
    };

    const dispatchAcquiredChunk = (plaintextSize: number, isFinal: boolean): void => {
      const myChunkIndex = chunkIndex;
      const myByteOffset = totalBytesWritten;

      let slotBuf: Buffer | null = null;
      let ciphertext: Buffer;
      try {
        slotBuf = this.acquireChunkBuffer(plaintextSize + GCM_TAG_BYTES);
        if (plaintextSize > 0) {
          takeBytesInto(slotBuf, plaintextSize);
        }
        ciphertext = encryptChunkInPlace(fileKey, slotBuf, {
          fileId: effectiveCryptoId,
          noncePrefix,
          chunkIndex: myChunkIndex,
          isFinal,
          chunkByteOffset: myByteOffset,
          plaintextSize,
        });
      } catch (encErr) {
        if (slotBuf) {
          this.releaseChunkBuffer(slotBuf);
        }
        this.chunkSemaphore.release();
        throw encErr;
      }

      totalBytesWritten += plaintextSize;
      chunkIndex += 1;
      targetSize = this.pickRandomChunkTarget();

      if (aborted) {
        this.releaseChunkBuffer(slotBuf);
        this.chunkSemaphore.release();
        return;
      }

      const leasedBuf = slotBuf;
      const attachmentName = `${effectiveCryptoId}.g${generation}.chunk.${myChunkIndex}.enc`;
      const tracked: Promise<void> = (async () => {
        let bufferSafeToReuse = false;
        try {
          const {
            uploaded,
            webhookId,
            webhookUrl,
            bufferSafeToReuse: uploadSafe,
          } = await this.uploadCiphertextWithFailover(
            ownerId,
            ciphertext,
            attachmentName,
            streamAbortController.signal
          );
          bufferSafeToReuse = uploadSafe;
          if (aborted) {
            this.db.enqueuePendingDiscordDeleteRaw(uploaded.messageId, webhookUrl);
            return;
          }
          try {
            this.db.upsertChunk({
              nodeId,
              generation,
              chunkIndex: myChunkIndex,
              byteOffset: myByteOffset,
              messageId: uploaded.messageId,
              webhookId,
              webhookUrl,
              plaintextSize,
              ciphertextSize: ciphertext.byteLength,
              cdnUrl: uploaded.cdnUrl,
              cdnExpiresAt: uploaded.expiresAt,
            });
          } catch (dbErr) {
            // Persist remote message reference into durable retry queue (no FK to nodes) so it is never leaked!
            this.db.enqueuePendingDiscordDeleteRaw(uploaded.messageId, webhookUrl);
            throw dbErr;
          }
        } catch (err) {
          if (firstError === null) {
            firstError = err;
          }
          markAborted(err);
        } finally {
          if (bufferSafeToReuse) {
            this.releaseChunkBuffer(leasedBuf);
          }
          this.chunkSemaphore.release();
        }
      })().finally(() => {
        inFlight.delete(tracked);
      });
      inFlight.add(tracked);
    };

    const rollbackGeneration = async (): Promise<void> => {
      this.db.transaction(() =>
        this.db.enqueueAndDeleteChunksForGeneration(nodeId, generation)
      );
      await this.drainPendingDiscordDeletes();
    };

    const reader = stream?.getReader() ?? null;
    let onExternalAbort: (() => void) | null = null;
    if (signal) {
      onExternalAbort = () => {
        const abortErr = createAbortError(signal);
        if (firstError === null) {
          firstError = abortErr;
        }
        markAborted(abortErr);
        void reader?.cancel().catch(() => {});
      };
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    try {
      let totalSeenBytes = 0;

      if (reader) {
        while (true) {
          if (firstError !== null) {
            await reader.cancel().catch(() => {});
            throw firstError;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          totalSeenBytes += value.byteLength;
          if (totalSeenBytes > availableQuotaBytes) {
            const quotaErr = new QuotaExceededError();
            markAborted(quotaErr);
            await reader.cancel().catch(() => {});
            throw quotaErr;
          }

          md5.update(value);
          pendingBuffers.push(value);
          pendingLength += value.byteLength;

          // Flush full chunks ONLY when pendingLength > targetSize (guarantees >= 1 byte lookahead => isFinal === false)
          while (pendingLength > targetSize) {
            await waitForSlotAndAcquire();
            dispatchAcquiredChunk(targetSize, false);
          }
        }
      }

      if (firstError !== null) {
        throw firstError;
      }

      if (pendingLength === 0 && chunkIndex === 0) {
        await waitForSlotAndAcquire();
        dispatchAcquiredChunk(0, true);
      } else {
        while (pendingLength > this.config.chunkSizeBytes) {
          await waitForSlotAndAcquire();
          dispatchAcquiredChunk(this.config.chunkSizeBytes, false);
        }
        if (pendingLength > 0) {
          await waitForSlotAndAcquire();
          dispatchAcquiredChunk(pendingLength, true);
        }
      }

      if (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight));
      }
      if (firstError !== null) {
        throw firstError;
      }

      return {
        totalSize: totalBytesWritten,
        totalChunks: chunkIndex,
        chunkSizeCeiling: this.config.chunkSizeBytes,
        md5Hex: md5.digest("hex"),
      };
    } catch (err) {
      markAborted(err);
      if (reader) {
        await reader.cancel().catch(() => {});
      }
      if (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight));
      }
      await rollbackGeneration();
      throw err;
    } finally {
      if (signal && onExternalAbort) {
        signal.removeEventListener("abort", onExternalAbort);
      }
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
    const effectiveNoncePrefix = chunk.noncePrefix ?? node.noncePrefix;
    if (!effectiveNoncePrefix) {
      throw new Error(`Node ${node.id} missing noncePrefix`);
    }
    const effectiveCryptoId = chunk.cryptoFileId ?? node.cryptoFileId ?? node.id;
    const effectiveChunkIndex = chunk.cryptoChunkIndex ?? chunk.chunkIndex;
    const effectiveByteOffset = chunk.cryptoByteOffset ?? chunk.byteOffset;
    const effectiveIsFinal = chunk.cryptoIsFinal ?? isFinal;

    const fileKey = deriveFileKey(this.config.masterKey, effectiveCryptoId);
    const noncePrefix = decodeBase64Url(effectiveNoncePrefix);
    const ciphertext = await this.fetchEncryptedChunkBytes(chunk);
    return decryptChunkBuffer(fileKey, ciphertext, {
      fileId: effectiveCryptoId,
      noncePrefix,
      chunkIndex: effectiveChunkIndex,
      isFinal: effectiveIsFinal,
      chunkByteOffset: effectiveByteOffset,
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
    const etag = node.etag
      ? `"${node.etag}"`
      : `"${node.id}-g${node.activeGeneration}-${node.size}-${Date.parse(node.updatedAt) || 0}"`;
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
        try {
          while (cursor < matchingChunks.length) {
            const chunkRecord = matchingChunks[cursor++]!;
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
            if (sliceEnd > sliceStart) {
              const slice = plaintext.subarray(sliceStart, sliceEnd);
              controller.enqueue(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
              if (cursor >= matchingChunks.length) {
                controller.close();
              }
              return;
            }
          }
          controller.close();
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
    if (this.webhookScheduler.getIpBanRemainingMs() > 0) {
      return { deleted: 0, failed: 0 };
    }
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
        if (err instanceof DiscordRateLimitError) {
          if (err.isIpBan) {
            const banMs =
              err.retryAfterMs !== null &&
              Number.isFinite(err.retryAfterMs) &&
              err.retryAfterMs > 0
                ? err.retryAfterMs
                : Math.max(60_000, this.discord.getMaxRetryDelayMs());
            this.webhookScheduler.reportIpBan(banMs);
          }
          // Stop draining immediately on 429 so we do not amplify rate limits across hundreds of rows
          break;
        }
      }
    }
    return { deleted, failed };
  }
}
