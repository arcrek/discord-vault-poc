import crypto from "node:crypto";

export const DISCORD_WEBHOOK_URL_REGEX =
  /^https:\/\/(canary\.|ptb\.)?discord(app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/;

const ALLOWED_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const WEBHOOK_SECRET_REPLACE_REGEX = /(\/api\/webhooks\/\d+\/)[A-Za-z0-9._-]+/g;
const MESSAGE_ID_REGEX = /^[0-9A-Za-z_-]+$/;

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;
const MAX_CDN_REDIRECTS = 2;
const TRANSIENT_HTTP_STATUSES = new Set([408, 500, 502, 503, 504]);

export function validateWebhookUrl(url: string): boolean {
  return typeof url === "string" && DISCORD_WEBHOOK_URL_REGEX.test(url);
}

export function extractWebhookId(url: string): string | null {
  const match = /\/api\/webhooks\/(\d+)\//.exec(url.trim());
  return match ? match[1]! : null;
}

export function redactWebhookSecrets(input: string): string {
  return input.replace(WEBHOOK_SECRET_REPLACE_REGEX, "$1[REDACTED]");
}

export function parseDiscordCdnExpiry(url: string): number | null {
  try {
    const parsed = new URL(url);
    const ex = parsed.searchParams.get("ex");
    if (!ex || !/^[0-9a-fA-F]+$/.test(ex)) {
      return null;
    }
    const seconds = Number.parseInt(ex, 16);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      return null;
    }
    const ms = seconds * 1000;
    if (!Number.isSafeInteger(ms)) {
      return null;
    }
    return ms;
  } catch {
    return null;
  }
}

export function isAllowedDiscordCdnHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    if (parsed.port !== "" && parsed.port !== "443") {
      return false;
    }
    return ALLOWED_CDN_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface PoolSelection {
  index: number;
  url: string;
}

export class WebhookPool {
  private readonly urls: readonly string[];
  private cursor = 0;

  constructor(urls: readonly string[]) {
    const validated: string[] = [];
    for (const raw of urls) {
      const trimmed = raw.trim();
      if (!validateWebhookUrl(trimmed)) {
        throw new Error(`Invalid Discord webhook URL in pool: ${redactWebhookSecrets(trimmed)}`);
      }
      validated.push(trimmed);
    }
    this.urls = validated;
  }

  get size(): number {
    return this.urls.length;
  }

  get isEmpty(): boolean {
    return this.urls.length === 0;
  }

  next(): PoolSelection {
    if (this.urls.length === 0) {
      throw new Error("Webhook pool is empty");
    }
    const index = this.cursor % this.urls.length;
    this.cursor = (this.cursor + 1) % this.urls.length;
    return {
      index,
      url: this.urls[index]!,
    };
  }
}

export interface DiscordRateLimitInfo {
  limit: number | null;
  remaining: number | null;
  resetAfterMs: number | null;
  bucket: string | null;
  isGlobal: boolean;
}

export interface UploadedChunkResult {
  messageId: string;
  cdnUrl: string;
  expiresAt: number | null;
  /**
   * True when the caller's `chunkBytes` backing buffer is guaranteed no longer referenced by
   * the HTTP transport (either copied into a Blob or the streaming multipart body fully drained).
   */
  bufferSafeToReuse?: boolean;
  rateLimit?: DiscordRateLimitInfo;
}

export interface ResignedAttachmentResult {
  cdnUrl: string;
  expiresAt: number | null;
}

export interface DiscordRateLimitErrorOptions {
  message?: string;
  isGlobal?: boolean;
  rateLimit?: DiscordRateLimitInfo;
}

export class DiscordRateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterMs: number | null;
  readonly contextLabel: string;
  readonly isGlobal: boolean;
  readonly rateLimit?: DiscordRateLimitInfo;

  constructor(
    retryAfterMs: number | null,
    contextLabel: string,
    messageOrOptions?: string | DiscordRateLimitErrorOptions,
    options?: Omit<DiscordRateLimitErrorOptions, "message">
  ) {
    const resolvedOptions: DiscordRateLimitErrorOptions | undefined =
      typeof messageOrOptions === "string" ? options : messageOrOptions;
    const customMessage =
      typeof messageOrOptions === "string" ? messageOrOptions : messageOrOptions?.message;
    const isGlobal = resolvedOptions?.isGlobal ?? resolvedOptions?.rateLimit?.isGlobal ?? false;
    super(
      customMessage ??
        `Discord API rate limited (429${isGlobal ? " global" : ""}) during ${contextLabel}${retryAfterMs !== null ? ` (retryAfterMs=${retryAfterMs})` : ""}`
    );
    this.name = "DiscordRateLimitError";
    this.retryAfterMs = retryAfterMs;
    this.contextLabel = contextLabel;
    this.isGlobal = isGlobal;
    this.rateLimit = resolvedOptions?.rateLimit;
  }
}

export class DiscordTransientError extends Error {
  readonly retryable = true;
  readonly status: number | null;
  readonly isTimeout: boolean;

  constructor(
    message: string,
    options: { status?: number | null; isTimeout?: boolean } = {}
  ) {
    super(message);
    this.name = "DiscordTransientError";
    this.status = options.status ?? null;
    this.isTimeout = options.isTimeout ?? false;
  }
}

export interface DiscordClientOptions {
  fetchImpl?: typeof globalThis.fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  uploadTimeoutMs?: number;
  /**
   * Streams RFC 7578 multipart/form-data directly from the caller's Uint8Array view without
   * allocating a Web Blob copy (~9.5 MiB saved per chunk). Defaults to `true` when using the
   * real `globalThis.fetch` and `false` when a custom `fetchImpl` mock is supplied.
   */
  useStreamingMultipart?: boolean;
}

interface DiscordMessagePayload {
  id?: unknown;
  attachments?: Array<{ url?: unknown }>;
  retry_after?: unknown;
  global?: unknown;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseOptionalNonNegativeInt(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed === "") {
    return null;
  }
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null;
  }
  return Math.floor(numeric);
}

function parseRetryAfterHeaderMs(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed === "") {
    return null;
  }
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.ceil(numeric * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function parseRateLimitHeaders(headers: Headers): DiscordRateLimitInfo {
  const limit = parseOptionalNonNegativeInt(headers.get("x-ratelimit-limit"));
  const remaining = parseOptionalNonNegativeInt(headers.get("x-ratelimit-remaining"));
  const resetAfterMs = parseRetryAfterHeaderMs(headers.get("x-ratelimit-reset-after"));
  const rawBucket = headers.get("x-ratelimit-bucket")?.trim() ?? "";
  const bucket = rawBucket !== "" ? rawBucket : null;
  const rawGlobal = headers.get("x-ratelimit-global")?.trim().toLowerCase() ?? "";
  const isGlobal = rawGlobal === "true" || rawGlobal === "1";

  return {
    limit,
    remaining,
    resetAfterMs,
    bucket,
    isGlobal,
  };
}

async function extract429RateLimitDetails(response: Response): Promise<{
  delayMs: number | null;
  isGlobal: boolean;
  rateLimit: DiscordRateLimitInfo;
}> {
  const headerInfo = parseRateLimitHeaders(response.headers);
  const retryAfterHeaderMs = parseRetryAfterHeaderMs(response.headers.get("retry-after"));

  let jsonRetryAfterMs: number | null = null;
  let jsonGlobal = false;

  try {
    const body = (await response.json()) as DiscordMessagePayload;
    if (
      typeof body?.retry_after === "number" &&
      Number.isFinite(body.retry_after) &&
      body.retry_after >= 0
    ) {
      jsonRetryAfterMs = Math.ceil(body.retry_after * 1000);
    }
    if (body?.global === true) {
      jsonGlobal = true;
    }
  } catch {
    await response.body?.cancel().catch(() => {});
  }

  const delayMs = retryAfterHeaderMs ?? headerInfo.resetAfterMs ?? jsonRetryAfterMs;
  const isGlobal = headerInfo.isGlobal || jsonGlobal;
  const rateLimit: DiscordRateLimitInfo = {
    ...headerInfo,
    resetAfterMs: headerInfo.resetAfterMs ?? delayMs,
    isGlobal,
  };

  return { delayMs, isGlobal, rateLimit };
}

async function extractRetryAfterMs(response: Response): Promise<number | null> {
  const details = await extract429RateLimitDetails(response);
  return details.delayMs;
}

export class DiscordClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly useStreamingMultipart: boolean;

  constructor(options: DiscordClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.uploadTimeoutMs = Math.max(
      1,
      Math.floor(options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS)
    );
    this.useStreamingMultipart = options.useStreamingMultipart ?? options.fetchImpl === undefined;
  }

  private buildUploadRequestInit(
    chunkBytes: Uint8Array,
    filename: string,
    signal?: AbortSignal
  ): { init: RequestInit; isBufferSafeToReuse: () => boolean; cleanup: () => void } {
    if (this.useStreamingMultipart) {
      const STREAM_SLICE_BYTES = 256 * 1024;
      const boundary = `----DiscordVault${crypto.randomBytes(12).toString("hex")}`;
      const safeFilename = filename.replace(/[^\x20-\x7E]|["\\;\r\n]/g, "_");
      const headerBuf = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="payload_json"\r\n` +
          `Content-Type: application/json\r\n\r\n` +
          `${JSON.stringify({ content: `vault:${filename}` })}\r\n` +
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="files[0]"; filename="${safeFilename}"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`,
        "utf8"
      );
      const footerBuf = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
      const contentLength = headerBuf.byteLength + chunkBytes.byteLength + footerBuf.byteLength;

      let stage: "header" | "body" | "footer" | "done" = "header";
      let offset = 0;
      let cancelled = signal?.aborted ?? false;
      let bodyFullyDrained = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

      const onAbort = () => {
        cancelled = true;
        stage = "done";
        if (!bodyFullyDrained && streamController) {
          try {
            streamController.error(signal?.reason ?? new Error("Aborted"));
          } catch {
            // Ignore if stream is already closed/errored
          }
        }
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          if (signal?.aborted) {
            cancelled = true;
            stage = "done";
            try {
              controller.error(signal.reason ?? new Error("Aborted"));
            } catch {
              // Ignore if stream is already errored
            }
          }
        },
        pull(controller) {
          if (signal?.aborted) {
            cancelled = true;
            stage = "done";
            try {
              controller.error(signal.reason ?? new Error("Aborted"));
            } catch {
              // Ignore if stream is already closed/errored
            }
            return;
          }
          if (cancelled || stage === "done") {
            return;
          }
          if (stage === "header") {
            controller.enqueue(headerBuf);
            stage = chunkBytes.byteLength > 0 ? "body" : "footer";
            return;
          }
          if (stage === "body") {
            const end = Math.min(chunkBytes.byteLength, offset + STREAM_SLICE_BYTES);
            // Copy each 256 KiB slice so Undici/libuv never retains a pointer into caller's pooled slotBuf
            const sliceCopy = Buffer.allocUnsafe(end - offset);
            sliceCopy.set(chunkBytes.subarray(offset, end), 0);
            offset = end;
            controller.enqueue(sliceCopy);
            if (offset >= chunkBytes.byteLength) {
              stage = "footer";
            }
            return;
          }
          if (stage === "footer") {
            stage = "done";
            controller.enqueue(footerBuf);
            controller.close();
            bodyFullyDrained = true;
          }
        },
        cancel() {
          cancelled = true;
          stage = "done";
        },
      });

      return {
        init: {
          method: "POST",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": String(contentLength),
          },
          body,
          ...(signal ? { signal } : {}),
          // Node/Undici requires duplex: "half" for ReadableStream request bodies
          ...({ duplex: "half" } as Record<string, unknown>),
        },
        isBufferSafeToReuse: () => bodyFullyDrained && !cancelled && !signal?.aborted,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
    }

    const form = new FormData();
    const blob = new Blob([chunkBytes as Uint8Array<ArrayBuffer>], {
      type: "application/octet-stream",
    });
    form.append("files[0]", blob, filename);
    form.append("payload_json", JSON.stringify({ content: `vault:${filename}` }));
    return {
      init: {
        method: "POST",
        body: form,
        ...(signal ? { signal } : {}),
      },
      isBufferSafeToReuse: () => !signal?.aborted,
      cleanup: () => {},
    };
  }

  getMaxRetries(): number {
    return this.maxRetries;
  }

  getMaxRetryDelayMs(): number {
    return this.maxRetryDelayMs;
  }

  sleep(ms: number): Promise<void> {
    return this.sleepImpl(ms);
  }

  private async fetchWithRateLimitRetry(makeRequest: () => Promise<Response>, contextLabel: string): Promise<Response> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let response: Response;
      try {
        response = await makeRequest();
      } catch (err) {
        const message = err instanceof Error ? redactWebhookSecrets(err.message) : "Network error";
        throw new Error(`Discord request failed during ${contextLabel}: ${message}`);
      }

      if (response.status !== 429) {
        return response;
      }

      const delayMs = await extractRetryAfterMs(response);

      if (attempt >= this.maxRetries) {
        throw new Error(`Discord API rate limited (429) during ${contextLabel} after ${this.maxRetries} retries`);
      }

      const fallbackDelayMs = 500 * Math.pow(2, attempt);
      const boundedDelayMs = Math.min(this.maxRetryDelayMs, Math.max(0, delayMs ?? fallbackDelayMs));
      await this.sleepImpl(boundedDelayMs);
    }

    throw new Error(`Discord API rate limited (429) during ${contextLabel}`);
  }

  private async parseUploadResponse(response: Response): Promise<UploadedChunkResult> {
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Discord uploadChunk failed with HTTP ${response.status}`);
    }

    const rateLimit = parseRateLimitHeaders(response.headers);
    const payload = (await response.json()) as DiscordMessagePayload;
    const messageId = typeof payload?.id === "string" ? payload.id : "";
    const cdnUrl =
      Array.isArray(payload?.attachments) && typeof payload.attachments[0]?.url === "string"
        ? payload.attachments[0].url
        : "";

    if (!messageId || !cdnUrl) {
      throw new Error("Discord uploadChunk response missing message id or attachment URL");
    }

    return {
      messageId,
      cdnUrl,
      expiresAt: parseDiscordCdnExpiry(cdnUrl),
      rateLimit,
    };
  }

  async uploadChunkSingleAttempt(
    webhookUrl: string,
    chunkBytes: Uint8Array,
    filename: string
  ): Promise<UploadedChunkResult> {
    if (!validateWebhookUrl(webhookUrl)) {
      throw new Error("Invalid Discord webhook URL");
    }

    const endpoint = `${webhookUrl}?wait=true`;
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const built = this.buildUploadRequestInit(chunkBytes, filename, controller.signal);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new DiscordTransientError(
          `Discord uploadChunk timed out after ${this.uploadTimeoutMs}ms`,
          { status: null, isTimeout: true }
        );
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, this.uploadTimeoutMs);
    });
    timeoutPromise.catch(() => {});

    try {
      let response: Response;
      const fetchPromise = this.fetchImpl(endpoint, built.init);
      fetchPromise.catch(() => {});
      try {
        response = await Promise.race([fetchPromise, timeoutPromise]);
      } catch (err) {
        if (timedOut || err instanceof DiscordTransientError) {
          throw err instanceof DiscordTransientError
            ? err
            : new DiscordTransientError(
                `Discord uploadChunk timed out after ${this.uploadTimeoutMs}ms`,
                { status: null, isTimeout: true }
              );
        }
        const message = err instanceof Error ? redactWebhookSecrets(err.message) : "Network error";
        throw new DiscordTransientError(
          `Discord request failed during uploadChunk: ${message}`,
          { status: null, isTimeout: false }
        );
      }

      if (response.status === 429) {
        const detailsPromise = extract429RateLimitDetails(response);
        detailsPromise.catch(() => {});
        const details = await Promise.race([detailsPromise, timeoutPromise]);
        throw new DiscordRateLimitError(details.delayMs, "uploadChunk", {
          isGlobal: details.isGlobal,
          rateLimit: details.rateLimit,
        });
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (TRANSIENT_HTTP_STATUSES.has(response.status)) {
          throw new DiscordTransientError(
            `Discord uploadChunk failed with HTTP ${response.status}`,
            { status: response.status, isTimeout: response.status === 408 }
          );
        }
        throw new Error(`Discord uploadChunk failed with HTTP ${response.status}`);
      }

      const parsePromise = this.parseUploadResponse(response);
      parsePromise.catch(() => {});
      const parsed = await Promise.race([parsePromise, timeoutPromise]);
      return {
        ...parsed,
        bufferSafeToReuse: built.isBufferSafeToReuse(),
      };
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      built.cleanup();
    }
  }

  async uploadChunk(webhookUrl: string, chunkBytes: Uint8Array, filename: string): Promise<UploadedChunkResult> {
    if (!validateWebhookUrl(webhookUrl)) {
      throw new Error("Invalid Discord webhook URL");
    }

    const endpoint = `${webhookUrl}?wait=true`;
    let allSafe = true;

    const response = await this.fetchWithRateLimitRetry(() => {
      const built = this.buildUploadRequestInit(chunkBytes, filename);
      return this.fetchImpl(endpoint, built.init).then(
        (res) => {
          if (!built.isBufferSafeToReuse()) {
            allSafe = false;
          }
          built.cleanup();
          return res;
        },
        (err) => {
          allSafe = false;
          built.cleanup();
          throw err;
        }
      );
    }, "uploadChunk");

    const parsed = await this.parseUploadResponse(response);
    return {
      ...parsed,
      bufferSafeToReuse: allSafe,
    };
  }

  async resignMessageAttachment(webhookUrl: string, messageId: string): Promise<ResignedAttachmentResult> {
    if (!validateWebhookUrl(webhookUrl)) {
      throw new Error("Invalid Discord webhook URL");
    }
    if (!MESSAGE_ID_REGEX.test(messageId)) {
      throw new Error("Invalid Discord message ID");
    }

    const endpoint = `${webhookUrl}/messages/${encodeURIComponent(messageId)}`;
    const response = await this.fetchWithRateLimitRetry(
      () => this.fetchImpl(endpoint, { method: "GET" }),
      "resignMessageAttachment"
    );

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Discord resignMessageAttachment failed with HTTP ${response.status}`);
    }

    const payload = (await response.json()) as DiscordMessagePayload;
    const cdnUrl =
      Array.isArray(payload?.attachments) && typeof payload.attachments[0]?.url === "string"
        ? payload.attachments[0].url
        : "";

    if (!cdnUrl) {
      throw new Error("Discord resignMessageAttachment response missing attachment URL");
    }

    return {
      cdnUrl,
      expiresAt: parseDiscordCdnExpiry(cdnUrl),
    };
  }

  async testWebhook(webhookUrl: string): Promise<{ ok: boolean; status: number }> {
    if (!validateWebhookUrl(webhookUrl)) {
      throw new Error("Invalid Discord webhook URL");
    }
    const response = await this.fetchWithRateLimitRetry(
      () => this.fetchImpl(webhookUrl, { method: "GET" }),
      "testWebhook"
    );
    await response.body?.cancel().catch(() => {});
    return { ok: response.ok, status: response.status };
  }

  async deleteMessage(webhookUrl: string, messageId: string): Promise<"deleted"> {
    if (!validateWebhookUrl(webhookUrl)) {
      throw new Error("Invalid Discord webhook URL");
    }
    if (!MESSAGE_ID_REGEX.test(messageId)) {
      throw new Error("Invalid Discord message ID");
    }

    const endpoint = `${webhookUrl}/messages/${encodeURIComponent(messageId)}`;
    const response = await this.fetchWithRateLimitRetry(
      () => this.fetchImpl(endpoint, { method: "DELETE" }),
      "deleteMessage"
    );

    await response.body?.cancel().catch(() => {});
    if (response.status === 200 || response.status === 204 || response.status === 404) {
      return "deleted";
    }

    throw new Error(`Discord deleteMessage failed with HTTP ${response.status}`);
  }

  async fetchCdnStream(cdnUrl: string): Promise<Response> {
    let currentUrl = cdnUrl;

    for (let redirects = 0; redirects <= MAX_CDN_REDIRECTS; redirects++) {
      if (!isAllowedDiscordCdnHost(currentUrl)) {
        throw new Error("Disallowed Discord CDN host");
      }

      const response = await this.fetchWithRateLimitRetry(
        () =>
          this.fetchImpl(currentUrl, {
            method: "GET",
            redirect: "manual",
          }),
        "fetchCdnStream"
      );

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error(`Discord CDN redirect (${response.status}) missing Location header`);
        }
        const resolved = new URL(location, currentUrl).toString();
        if (!isAllowedDiscordCdnHost(resolved)) {
          throw new Error("Disallowed Discord CDN redirect host");
        }
        currentUrl = resolved;
        continue;
      }

      return response;
    }

    throw new Error("Too many Discord CDN redirects");
  }
}
