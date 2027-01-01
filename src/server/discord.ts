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
const CANCEL_BODY_MAX_MS = 500;
export const MAX_PARSED_RATE_LIMIT_DELAY_MS = 10 * 60 * 1000;

export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || (status >= 500 && status <= 599 && status !== 501 && status !== 505);
}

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
  isIpBan?: boolean;
  rateLimit?: DiscordRateLimitInfo;
}

export class DiscordRateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterMs: number | null;
  readonly contextLabel: string;
  readonly isGlobal: boolean;
  readonly isIpBan: boolean;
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
    const isIpBan = Boolean(resolvedOptions?.isIpBan);
    const isGlobal =
      isIpBan || (resolvedOptions?.isGlobal ?? resolvedOptions?.rateLimit?.isGlobal ?? false);
    super(
      customMessage ??
        `Discord API rate limited (429${isIpBan ? " edge/IP ban" : isGlobal ? " global" : ""}) during ${contextLabel}${retryAfterMs !== null ? ` (retryAfterMs=${retryAfterMs})` : ""}`
    );
    this.name = "DiscordRateLimitError";
    this.retryAfterMs = retryAfterMs;
    this.contextLabel = contextLabel;
    this.isGlobal = isGlobal;
    this.isIpBan = isIpBan;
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

export interface UploadChunkAttemptOptions {
  onRateLimitHeaders?: (
    info: DiscordRateLimitInfo,
    retryAfterHeaderMs: number | null,
    isRateLimitResponse: boolean
  ) => void;
  onLateUploadedMessage?: (uploaded: UploadedChunkResult) => void;
}

const LATE_CLEANUP_TIMEOUT_MS = 5_000;
const HTTP_DATE_MONTHS = new Map<string, number>([
  ["Jan", 0],
  ["Feb", 1],
  ["Mar", 2],
  ["Apr", 3],
  ["May", 4],
  ["Jun", 5],
  ["Jul", 6],
  ["Aug", 7],
  ["Sep", 8],
  ["Oct", 9],
  ["Nov", 10],
  ["Dec", 11],
]);
const IMF_FIXDATE_REGEX =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_REGEX =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_REGEX =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

export interface DiscordClientOptions {
  fetchImpl?: typeof globalThis.fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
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

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (
    reason instanceof Error &&
    reason.name === "AbortError" &&
    !(reason instanceof DiscordTransientError) &&
    !(reason instanceof DiscordRateLimitError)
  ) {
    return reason;
  }
  const message =
    reason instanceof Error
      ? redactWebhookSecrets(reason.message)
      : typeof reason === "string" && reason.trim() !== ""
        ? redactWebhookSecrets(reason)
        : "The operation was aborted";
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, safeMs);
    signal?.addEventListener("abort", onAbort, { once: true });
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

export function parseSecondsHeaderMs(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return null;
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  const ms = Math.ceil(seconds * 1000);
  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }
  return Math.min(MAX_PARSED_RATE_LIMIT_DELAY_MS, ms);
}

function parseStrictUtcHttpDateMs(trimmed: string, nowMs: number): number | null {
  let year: number;
  let monthName: string;
  let day: number;
  let hour: number;
  let minute: number;
  let second: number;

  const imf = IMF_FIXDATE_REGEX.exec(trimmed);
  if (imf) {
    day = Number.parseInt(imf[1]!, 10);
    monthName = imf[2]!;
    year = Number.parseInt(imf[3]!, 10);
    hour = Number.parseInt(imf[4]!, 10);
    minute = Number.parseInt(imf[5]!, 10);
    second = Number.parseInt(imf[6]!, 10);
  } else {
    const rfc850 = RFC850_DATE_REGEX.exec(trimmed);
    if (rfc850) {
      day = Number.parseInt(rfc850[1]!, 10);
      monthName = rfc850[2]!;
      const yy = Number.parseInt(rfc850[3]!, 10);
      const currentYear = new Date(nowMs).getUTCFullYear();
      year = Math.floor(currentYear / 100) * 100 + yy;
      if (year > currentYear + 50) {
        year -= 100;
      } else if (year <= currentYear - 50) {
        year += 100;
      }
      hour = Number.parseInt(rfc850[4]!, 10);
      minute = Number.parseInt(rfc850[5]!, 10);
      second = Number.parseInt(rfc850[6]!, 10);
    } else {
      const asctime = ASCTIME_DATE_REGEX.exec(trimmed);
      if (!asctime) {
        return null;
      }
      monthName = asctime[1]!;
      day = Number.parseInt(asctime[2]!.trim(), 10);
      hour = Number.parseInt(asctime[3]!, 10);
      minute = Number.parseInt(asctime[4]!, 10);
      second = Number.parseInt(asctime[5]!, 10);
      year = Number.parseInt(asctime[6]!, 10);
    }
  }

  const month = HTTP_DATE_MONTHS.get(monthName);
  if (
    month === undefined ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  const ts = date.getTime();
  if (
    !Number.isFinite(ts) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  return ts;
}

export function parseRetryAfterHeaderMs(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed === "") {
    return null;
  }
  const secondsMs = parseSecondsHeaderMs(trimmed);
  if (secondsMs !== null) {
    return secondsMs;
  }
  const nowMs = Date.now();
  const dateMs = parseStrictUtcHttpDateMs(trimmed, nowMs);
  if (dateMs === null) {
    return null;
  }
  const delta = Math.ceil(dateMs - nowMs);
  return Math.min(MAX_PARSED_RATE_LIMIT_DELAY_MS, Math.max(0, delta));
}

function parseJsonRetryAfterMs(rawValue: unknown): number | null {
  if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue < 0) {
    return null;
  }
  const ms = Math.ceil(rawValue * 1000);
  if (!Number.isFinite(ms) || ms < 0) {
    return null;
  }
  return Math.min(MAX_PARSED_RATE_LIMIT_DELAY_MS, ms);
}

function parseRateLimitHeaders(headers: Headers): DiscordRateLimitInfo {
  const limit = parseOptionalNonNegativeInt(headers.get("x-ratelimit-limit"));
  const remaining = parseOptionalNonNegativeInt(headers.get("x-ratelimit-remaining"));
  const resetAfterMs = parseSecondsHeaderMs(headers.get("x-ratelimit-reset-after"));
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
  isIpBan: boolean;
  rateLimit: DiscordRateLimitInfo;
}> {
  const headerInfo = parseRateLimitHeaders(response.headers);
  const retryAfterHeaderMs = parseRetryAfterHeaderMs(response.headers.get("retry-after"));
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const headerIsHtml = contentType.includes("text/html");
  const hasBucketHeader = Boolean(headerInfo.bucket);

  if (headerIsHtml && !hasBucketHeader) {
    await response.body?.cancel().catch(() => {});
    const delayMs = retryAfterHeaderMs ?? headerInfo.resetAfterMs;
    const rateLimit: DiscordRateLimitInfo = {
      ...headerInfo,
      resetAfterMs: headerInfo.resetAfterMs ?? delayMs,
      isGlobal: true,
    };
    return { delayMs, isGlobal: true, isIpBan: true, rateLimit };
  }

  let jsonRetryAfterMs: number | null = null;
  let jsonGlobal = false;
  let bodyLooksLikeHtml = false;

  try {
    const rawText = await response.text();
    try {
      const body = JSON.parse(rawText) as DiscordMessagePayload;
      jsonRetryAfterMs = parseJsonRetryAfterMs(body?.retry_after);
      if (body?.global === true) {
        jsonGlobal = true;
      }
    } catch {
      if (!hasBucketHeader && /^\s*</.test(rawText)) {
        bodyLooksLikeHtml = true;
      }
    }
  } catch {
    await response.body?.cancel().catch(() => {});
  }

  const candidateDelays = [retryAfterHeaderMs, headerInfo.resetAfterMs, jsonRetryAfterMs].filter(
    (v): v is number => v !== null
  );
  const delayMs = candidateDelays.length > 0 ? Math.max(...candidateDelays) : null;
  const isIpBan = bodyLooksLikeHtml;
  const isGlobal = isIpBan || headerInfo.isGlobal || jsonGlobal;
  const rateLimit: DiscordRateLimitInfo = {
    ...headerInfo,
    resetAfterMs: headerInfo.resetAfterMs ?? delayMs,
    isGlobal,
  };

  return { delayMs, isGlobal, isIpBan, rateLimit };
}

export class DiscordClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly useStreamingMultipart: boolean;

  constructor(options: DiscordClientOptions = {}) {
    const normalizeNonNegativeOption = (value: number | undefined, fallback: number): number => {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return value === 0 ? 0 : Math.max(1, Math.floor(value));
      }
      return fallback;
    };

    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.maxRetries = normalizeNonNegativeOption(options.maxRetries, DEFAULT_MAX_RETRIES);
    this.maxRetryDelayMs = normalizeNonNegativeOption(
      options.maxRetryDelayMs,
      DEFAULT_MAX_RETRY_DELAY_MS
    );
    this.uploadTimeoutMs = normalizeNonNegativeOption(
      options.uploadTimeoutMs,
      DEFAULT_UPLOAD_TIMEOUT_MS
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

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (!signal) {
      return this.sleepImpl(ms);
    }
    let onAbort: (() => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(createAbortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    abortPromise.catch(() => {});
    try {
      const sleepPromise = this.sleepImpl(ms, signal);
      sleepPromise.catch(() => {});
      await Promise.race([sleepPromise, abortPromise]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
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

      const details = await extract429RateLimitDetails(response);
      if (details.isIpBan) {
        throw new DiscordRateLimitError(details.delayMs, contextLabel, {
          isGlobal: true,
          isIpBan: true,
          rateLimit: details.rateLimit,
        });
      }

      if (attempt >= this.maxRetries) {
        throw new DiscordRateLimitError(details.delayMs, contextLabel, {
          message: `Discord API rate limited (429) during ${contextLabel} after ${this.maxRetries} retries`,
          isGlobal: details.isGlobal,
          rateLimit: details.rateLimit,
        });
      }

      const fallbackDelayMs = 500 * Math.pow(2, attempt);
      const boundedDelayMs = Math.min(
        this.maxRetryDelayMs,
        Math.max(0, details.delayMs ?? fallbackDelayMs)
      );
      await this.sleepImpl(boundedDelayMs);
    }

    throw new Error(`Discord API rate limited (429) during ${contextLabel}`);
  }

  async uploadChunkSingleAttempt(
    webhookUrl: string,
    chunkBytes: Uint8Array,
    filename: string,
    signal?: AbortSignal,
    options?: UploadChunkAttemptOptions
  ): Promise<UploadedChunkResult> {
    if (!validateWebhookUrl(webhookUrl)) {
      throw new Error("Invalid Discord webhook URL");
    }
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const endpoint = `${webhookUrl}?wait=true`;
    const controller = new AbortController();
    let timedOut = false;
    let callerAborted = false;
    let responseHeadersReceived = false;
    let responseOk = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onCallerAbort: (() => void) | null = null;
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

    let abortPromise: Promise<never> | null = null;
    if (signal) {
      abortPromise = new Promise<never>((_resolve, reject) => {
        onCallerAbort = () => {
          callerAborted = true;
          const abortErr = createAbortError(signal);
          // If a 2xx response already arrived and caller requested late-orphan recovery,
          // let the bounded cleanup continuation read the tiny JSON body for messageId.
          if (!(responseHeadersReceived && responseOk && options?.onLateUploadedMessage)) {
            controller.abort(abortErr);
          }
          reject(abortErr);
        };
        if (signal.aborted) {
          onCallerAbort();
        } else {
          signal.addEventListener("abort", onCallerAbort, { once: true });
        }
      });
      abortPromise.catch(() => {});
    }

    const raceWithDeadline = <T>(work: Promise<T>): Promise<T> => {
      work.catch(() => {});
      return abortPromise
        ? Promise.race([work, timeoutPromise, abortPromise])
        : Promise.race([work, timeoutPromise]);
    };

    const scheduleLateSuccessCleanup = (
      responsePromise: Promise<Response>,
      existingTextPromise?: Promise<string>,
      existingRateLimit?: DiscordRateLimitInfo
    ): void => {
      const onLate = options?.onLateUploadedMessage;
      if (!onLate) {
        return;
      }
      const cleanupTimeoutMs = Math.min(this.uploadTimeoutMs, LATE_CLEANUP_TIMEOUT_MS);
      let cleanupTimer: ReturnType<typeof setTimeout> | null = null;
      let resolvedResponse: Response | null = null;
      const cleanupDeadline = new Promise<never>((_resolve, reject) => {
        cleanupTimer = setTimeout(() => {
          const err = new Error("Late upload cleanup timed out");
          controller.abort(err);
          resolvedResponse?.body?.cancel().catch(() => {});
          reject(err);
        }, cleanupTimeoutMs);
      });
      cleanupDeadline.catch(() => {});

      void (async () => {
        try {
          const res = await Promise.race([responsePromise, cleanupDeadline]);
          resolvedResponse = res;
          if (!res.ok) {
            if (res.status === 429) {
              const late429Info = parseRateLimitHeaders(res.headers);
              const late429RetryAfter = parseRetryAfterHeaderMs(res.headers.get("retry-after"));
              options?.onRateLimitHeaders?.(late429Info, late429RetryAfter, true);
            }
            res.body?.cancel().catch(() => {});
            return;
          }
          const rl = existingRateLimit ?? parseRateLimitHeaders(res.headers);
          if (!existingRateLimit) {
            options?.onRateLimitHeaders?.(rl, null, false);
          }
          const rawText = await Promise.race([existingTextPromise ?? res.text(), cleanupDeadline]);
          const payload = JSON.parse(rawText) as DiscordMessagePayload;
          const messageId = typeof payload?.id === "string" ? payload.id : "";
          const cdnUrl =
            Array.isArray(payload?.attachments) && typeof payload.attachments[0]?.url === "string"
              ? payload.attachments[0].url
              : "";
          if (MESSAGE_ID_REGEX.test(messageId)) {
            onLate({
              messageId,
              cdnUrl,
              expiresAt: cdnUrl ? parseDiscordCdnExpiry(cdnUrl) : null,
              rateLimit: rl,
              bufferSafeToReuse: false,
            });
          }
        } catch {
          // Request aborted cleanly or failed before creating a message
        } finally {
          if (cleanupTimer !== null) {
            clearTimeout(cleanupTimer);
          }
        }
      })();
    };

    const cancelBodyBounded = async (response: Response): Promise<void> => {
      if (!response.body) {
        return;
      }
      let cancelTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        const cancelPromise = response.body.cancel().catch(() => {});
        const capPromise = new Promise<void>((resolve) => {
          cancelTimer = setTimeout(resolve, CANCEL_BODY_MAX_MS);
        });
        const racers: Promise<unknown>[] = [cancelPromise, capPromise, timeoutPromise];
        if (abortPromise) {
          racers.push(abortPromise);
        }
        await Promise.race(racers);
      } finally {
        if (cancelTimer !== null) {
          clearTimeout(cancelTimer);
        }
      }
    };

    try {
      const fetchPromise = this.fetchImpl(endpoint, built.init);
      fetchPromise.catch(() => {});

      let response: Response;
      try {
        response = await raceWithDeadline(fetchPromise);
      } catch (err) {
        if (callerAborted || signal?.aborted) {
          scheduleLateSuccessCleanup(fetchPromise);
          throw createAbortError(signal);
        }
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

      responseHeadersReceived = true;
      responseOk = response.ok;

      if (response.status === 429) {
        const headerInfo = parseRateLimitHeaders(response.headers);
        const retryAfterHeaderMs = parseRetryAfterHeaderMs(response.headers.get("retry-after"));
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        const headerIsHtml = contentType.includes("text/html");
        const hasBucketHeader = Boolean(headerInfo.bucket);

        if (headerIsHtml && !hasBucketHeader) {
          const delayMs = retryAfterHeaderMs ?? headerInfo.resetAfterMs;
          const ipBanRateLimit: DiscordRateLimitInfo = {
            ...headerInfo,
            resetAfterMs: delayMs ?? headerInfo.resetAfterMs,
            isGlobal: true,
          };
          options?.onRateLimitHeaders?.(ipBanRateLimit, retryAfterHeaderMs, true);
          await cancelBodyBounded(response).catch(() => {});
          throw new DiscordRateLimitError(delayMs, "uploadChunk", {
            isGlobal: true,
            isIpBan: true,
            rateLimit: ipBanRateLimit,
          });
        }

        // Publish header-derived rate-limit deadlines immediately before reading body
        options?.onRateLimitHeaders?.(headerInfo, retryAfterHeaderMs, true);

        let jsonRetryAfterMs: number | null = null;
        let jsonGlobal = false;
        let bodyLooksLikeHtml = false;
        let bodyReadTimedOut = false;

        try {
          const rawText = await raceWithDeadline(response.text());
          try {
            const body = JSON.parse(rawText) as DiscordMessagePayload;
            jsonRetryAfterMs = parseJsonRetryAfterMs(body?.retry_after);
            if (body?.global === true) {
              jsonGlobal = true;
            }
          } catch {
            // Malformed or HTML 429 body: detect Cloudflare HTML page vs empty/malformed JSON
            if (!hasBucketHeader && /^\s*</.test(rawText)) {
              bodyLooksLikeHtml = true;
            }
          }
        } catch (err) {
          if (callerAborted || signal?.aborted) {
            throw createAbortError(signal);
          }
          if (timedOut || (err instanceof DiscordTransientError && err.isTimeout)) {
            bodyReadTimedOut = true;
            response.body?.cancel().catch(() => {});
          } else {
            await cancelBodyBounded(response).catch(() => {});
          }
        }

        const hasHeaderRateLimit =
          headerInfo.isGlobal || retryAfterHeaderMs !== null || headerInfo.resetAfterMs !== null;

        if (bodyReadTimedOut && !hasHeaderRateLimit) {
          throw new DiscordTransientError(
            `Discord uploadChunk timed out after ${this.uploadTimeoutMs}ms`,
            { status: null, isTimeout: true }
          );
        }

        const candidateDelays = [
          retryAfterHeaderMs,
          headerInfo.resetAfterMs,
          jsonRetryAfterMs,
        ].filter((v): v is number => v !== null);
        const delayMs = candidateDelays.length > 0 ? Math.max(...candidateDelays) : null;
        const isIpBan = bodyLooksLikeHtml;
        const isGlobal = isIpBan || headerInfo.isGlobal || jsonGlobal;
        const rateLimit: DiscordRateLimitInfo = {
          ...headerInfo,
          resetAfterMs: delayMs ?? headerInfo.resetAfterMs,
          isGlobal,
        };
        throw new DiscordRateLimitError(delayMs, "uploadChunk", {
          isGlobal,
          isIpBan,
          rateLimit,
        });
      }

      if (!response.ok) {
        await cancelBodyBounded(response);
        if (callerAborted || signal?.aborted) {
          throw createAbortError(signal);
        }
        if (isTransientHttpStatus(response.status)) {
          throw new DiscordTransientError(
            `Discord uploadChunk failed with HTTP ${response.status}`,
            { status: response.status, isTimeout: response.status === 408 }
          );
        }
        throw new Error(`Discord uploadChunk failed with HTTP ${response.status}`);
      }

      const rateLimit = parseRateLimitHeaders(response.headers);
      // Publish proactive 2xx rate-limit headers immediately before awaiting response body
      options?.onRateLimitHeaders?.(rateLimit, null, false);

      const textPromise = response.text();
      textPromise.catch(() => {});

      let rawText: string;
      try {
        rawText = await raceWithDeadline(textPromise);
      } catch (err) {
        if (callerAborted || signal?.aborted) {
          scheduleLateSuccessCleanup(Promise.resolve(response), textPromise, rateLimit);
          throw createAbortError(signal);
        }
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
          `Discord response read failed during uploadChunk: ${message}`,
          { status: null, isTimeout: false }
        );
      }

      let payload: DiscordMessagePayload;
      try {
        payload = JSON.parse(rawText) as DiscordMessagePayload;
      } catch {
        throw new Error("Discord uploadChunk response contained invalid JSON");
      }

      const messageId = typeof payload?.id === "string" ? payload.id : "";
      const cdnUrl =
        Array.isArray(payload?.attachments) && typeof payload.attachments[0]?.url === "string"
          ? payload.attachments[0].url
          : "";

      if (!MESSAGE_ID_REGEX.test(messageId) || !cdnUrl) {
        if (MESSAGE_ID_REGEX.test(messageId) && !cdnUrl && options?.onLateUploadedMessage) {
          try {
            options.onLateUploadedMessage({
              messageId,
              cdnUrl: "",
              expiresAt: null,
              rateLimit,
              bufferSafeToReuse: false,
            });
          } catch {
            // Never mask the primary payload validation error
          }
        }
        throw new Error("Discord uploadChunk response missing message id or attachment URL");
      }

      return {
        messageId,
        cdnUrl,
        expiresAt: parseDiscordCdnExpiry(cdnUrl),
        rateLimit,
        bufferSafeToReuse: built.isBufferSafeToReuse(),
      };
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (signal && onCallerAbort) {
        signal.removeEventListener("abort", onCallerAbort);
      }
      built.cleanup();
    }
  }

  async uploadChunk(
    webhookUrl: string,
    chunkBytes: Uint8Array,
    filename: string,
    signal?: AbortSignal
  ): Promise<UploadedChunkResult> {
    if (!validateWebhookUrl(webhookUrl)) {
      throw new Error("Invalid Discord webhook URL");
    }

    let allSafe = true;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      try {
        const uploaded = await this.uploadChunkSingleAttempt(
          webhookUrl,
          chunkBytes,
          filename,
          signal
        );
        if (uploaded.bufferSafeToReuse === false) {
          allSafe = false;
        }
        return {
          ...uploaded,
          bufferSafeToReuse: allSafe,
        };
      } catch (err) {
        allSafe = false;
        if (signal?.aborted || isAbortError(err)) {
          throw signal?.aborted ? createAbortError(signal) : err;
        }
        if (err instanceof DiscordRateLimitError) {
          if (err.isIpBan) {
            throw err;
          }
          if (attempt >= this.maxRetries) {
            throw new Error(
              `Discord API rate limited (429) during uploadChunk after ${this.maxRetries} retries`
            );
          }
          if (this.maxRetryDelayMs === 0) {
            if (signal?.aborted) {
              throw createAbortError(signal);
            }
            await this.sleep(0, signal);
            continue;
          }
          const fallbackDelayMs = Math.min(this.maxRetryDelayMs, 500 * Math.pow(2, attempt));
          const totalDelayMs =
            err.retryAfterMs !== null &&
            Number.isFinite(err.retryAfterMs) &&
            err.retryAfterMs >= 0
              ? Math.min(MAX_PARSED_RATE_LIMIT_DELAY_MS, Math.ceil(err.retryAfterMs))
              : fallbackDelayMs;
          let remainingMs = totalDelayMs;
          while (remainingMs > 0) {
            if (signal?.aborted) {
              throw createAbortError(signal);
            }
            const chunkMs = Math.min(remainingMs, this.maxRetryDelayMs);
            await this.sleep(chunkMs, signal);
            remainingMs -= chunkMs;
          }
          continue;
        }
        throw err;
      }
    }

    throw new Error("Discord API rate limited (429) during uploadChunk");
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
