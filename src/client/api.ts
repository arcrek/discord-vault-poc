import type {
  AdminStatsResponse,
  AppPasswordDto,
  AppPasswordScope,
  AppSettings,
  AuditLogDto,
  AuthStatusResponse,
  CleanupResult,
  CompleteUploadSessionResponse,
  CreateAppPasswordResponse,
  CreateS3AccessKeyResponse,
  FolderTreeItem,
  InitUploadSessionRequest,
  InitUploadSessionResponse,
  InternalShareDto,
  ListNodesResponse,
  NodeDto,
  PublicLinkDto,
  PublicLinkInfoResponse,
  S3AccessKeyDto,
  S3AccessKeyScope,
  S3ConfigInfo,
  SharePermission,
  UploadChunkPlanItem,
  UploadChunkResponse,
  UserPublic,
  UserRole,
  WebhookDto,
  WebhookPoolRoutingInfo,
} from "../shared/types.js";

export class ApiError extends Error {
  readonly status: number;
  readonly aborted: boolean;

  constructor(message: string, status: number, aborted = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.aborted = aborted;
  }
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(url, {
    ...init,
    credentials: "include",
    headers,
  });

  if (!res.ok) {
    let msg = `Yêu cầu thất bại (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch {
      // ignore non-JSON body
    }
    throw new ApiError(msg, res.status);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

// --- Auth & Account ---
export function getAuthStatus(): Promise<AuthStatusResponse> {
  return requestJson("/api/auth/status");
}

export function setupAdmin(username: string, password: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/auth/setup", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function login(username: string, password: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function register(username: string, password: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  });
}

export function logout(): Promise<{ ok: true }> {
  return requestJson("/api/auth/logout", { method: "POST" });
}

export function changePassword(
  currentPassword: string,
  newPassword: string
): Promise<{ ok: true }> {
  return requestJson("/api/auth/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

export interface DirectoryUser {
  id: string;
  username: string;
  role: UserRole;
}

export function getUserDirectory(): Promise<{ users: DirectoryUser[] }> {
  return requestJson("/api/users/directory");
}

// --- WebDAV App Passwords ---
export function listWebDavPasswords(): Promise<{ appPasswords: AppPasswordDto[] }> {
  return requestJson("/api/account/webdav-passwords");
}

export function createWebDavPassword(
  label: string,
  scope: AppPasswordScope
): Promise<CreateAppPasswordResponse> {
  return requestJson("/api/account/webdav-passwords", {
    method: "POST",
    body: JSON.stringify({ label, scope }),
  });
}

export function revokeWebDavPassword(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/account/webdav-passwords/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// --- S3 Access Keys ---
export function getS3ConfigInfo(): Promise<S3ConfigInfo> {
  return requestJson("/api/account/s3-config");
}

export function listS3AccessKeys(): Promise<{ accessKeys: S3AccessKeyDto[] }> {
  return requestJson("/api/account/s3-keys");
}

export function createS3AccessKey(payload: {
  label: string;
  scope: S3AccessKeyScope;
  allowedBuckets: string[] | null;
}): Promise<CreateS3AccessKeyResponse> {
  return requestJson("/api/account/s3-keys", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateS3AccessKey(
  id: string,
  patch: {
    label?: string;
    scope?: S3AccessKeyScope;
    allowedBuckets?: string[] | null;
  }
): Promise<{ accessKey: S3AccessKeyDto }> {
  return requestJson(`/api/account/s3-keys/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function revokeS3AccessKey(id: string): Promise<{ ok: boolean }> {
  return requestJson(`/api/account/s3-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// --- BYO Webhook ---
export function setByoWebhook(webhookUrl: string): Promise<{ user: UserPublic }> {
  return requestJson("/api/account/byo-webhook", {
    method: "PUT",
    body: JSON.stringify({ webhookUrl }),
  });
}

export function clearByoWebhook(): Promise<{ user: UserPublic }> {
  return requestJson("/api/account/byo-webhook", {
    method: "DELETE",
  });
}

export function testByoWebhook(): Promise<{ ok: boolean; status: number }> {
  return requestJson("/api/account/byo-webhook/test", {
    method: "POST",
  });
}

// --- Nodes (Drive) ---
export function listNodes(parentId: string | null): Promise<ListNodesResponse> {
  const params = new URLSearchParams();
  if (parentId) params.set("parentId", parentId);
  const qs = params.toString();
  return requestJson(`/api/nodes${qs ? `?${qs}` : ""}`);
}

export function searchNodes(query: string, mime?: string): Promise<ListNodesResponse> {
  const params = new URLSearchParams({ q: query });
  if (mime) params.set("mime", mime);
  return requestJson(`/api/nodes?${params.toString()}`);
}

export function getFolderTree(): Promise<{ folders: FolderTreeItem[] }> {
  return requestJson("/api/nodes/tree");
}

export function listTrash(): Promise<{ nodes: NodeDto[] }> {
  return requestJson("/api/nodes/trash");
}

export function emptyTrash(): Promise<{
  deletedNodes: number;
  deletedMessages: number;
  failedMessages: number;
}> {
  return requestJson("/api/nodes/trash/empty", { method: "POST" });
}

export function createFolder(parentId: string | null, name: string): Promise<{ node: NodeDto }> {
  return requestJson("/api/nodes/folder", {
    method: "POST",
    body: JSON.stringify({ parentId, name }),
  });
}

export function getNode(id: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`);
}

export function nodeContentUrl(id: string, download = false): string {
  const base = `/api/nodes/${encodeURIComponent(id)}/content`;
  return download ? `${base}?download=1` : base;
}

export function uploadFileWithProgress(
  file: File,
  options: {
    parentId: string | null;
    overwrite?: boolean;
    onProgress?: (percent: number, loaded: number, total: number) => void;
    signal?: AbortSignal;
  }
): Promise<{ node: NodeDto; overwritten: boolean }> {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams();
    params.set("name", file.name);
    if (options.parentId) params.set("parentId", options.parentId);
    if (file.type) params.set("mimeType", file.type);
    if (options.overwrite) params.set("overwrite", "true");

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/nodes/upload?${params.toString()}`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    if (file.type) {
      xhr.setRequestHeader("X-File-Mime", file.type);
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
        options.onProgress?.(pct, ev.loaded, ev.total);
      }
    };

    xhr.onload = () => {
      let data: { node?: NodeDto; overwritten?: boolean; error?: string } | null = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.node) {
        options.onProgress?.(100, file.size, file.size);
        resolve({ node: data.node, overwritten: Boolean(data.overwritten) });
      } else {
        reject(new ApiError(data?.error || `Tải lên thất bại (${xhr.status})`, xhr.status));
      }
    };

    xhr.onerror = () => {
      reject(new ApiError("Lỗi kết nối mạng khi tải tệp lên", 0));
    };

    xhr.onabort = () => {
      reject(new ApiError("Đã hủy tải tệp lên", 0, true));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        xhr.abort();
        return;
      }
      options.signal.addEventListener("abort", () => xhr.abort(), { once: true });
    }

    xhr.send(file);
  });
}

export const DEFAULT_CLIENT_MAX_CONCURRENCY = 16;

function clampPoolLimit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

interface PoolWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
}

export class ClientConcurrencyPool {
  private capacity: number;
  private inUse = 0;
  private readonly waiters: PoolWaiter[] = [];

  constructor(initialLimit = DEFAULT_CLIENT_MAX_CONCURRENCY) {
    this.capacity = clampPoolLimit(initialLimit, DEFAULT_CLIENT_MAX_CONCURRENCY);
  }

  get limit(): number {
    return this.capacity;
  }

  get activeCount(): number {
    return this.inUse;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  setLimit(newLimit: number): void {
    this.capacity = clampPoolLimit(newLimit, 1);
    this.drain();
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new ApiError("Đã hủy tải tệp lên", 0, true));
    }

    if (this.inUse < this.capacity && this.waiters.length === 0) {
      this.inUse += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const entry: PoolWaiter = {
        resolve,
        reject,
        signal,
        settled: false,
      };

      if (signal) {
        const onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          const idx = this.waiters.indexOf(entry);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
          }
          reject(new ApiError("Đã hủy tải tệp lên", 0, true));
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.waiters.push(entry);
    });
  }

  release(): void {
    if (this.inUse > 0) {
      this.inUse -= 1;
    }
    this.drain();
  }

  private drain(): void {
    while (this.inUse < this.capacity && this.waiters.length > 0) {
      const entry = this.waiters.shift()!;
      if (entry.settled) {
        continue;
      }
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      if (entry.signal?.aborted) {
        entry.settled = true;
        entry.reject(new ApiError("Đã hủy tải tệp lên", 0, true));
        continue;
      }
      entry.settled = true;
      this.inUse += 1;
      entry.resolve();
    }
  }
}

export interface ChunkedUploadRetryInfo {
  chunkIndex: number;
  attempt: number;
  maxAttempts: number;
}

export interface ChunkedUploadProgress {
  percent: number;
  confirmedBytes: number;
  loadedBytes?: number;
  totalBytes: number;
  completedChunks: number;
  totalChunks: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  retryingChunk?: ChunkedUploadRetryInfo | null;
}

export interface UploadFileChunkedOptions {
  parentId: string | null;
  overwrite?: boolean;
  maxConcurrency?: number;
  maxChunkRetries?: number;
  retryBaseDelayMs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: ChunkedUploadProgress) => void;
  onSessionInitialized?: (session: InitUploadSessionResponse) => void;
  concurrencyPool?: ClientConcurrencyPool;
  xhrFactory?: () => XMLHttpRequest;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowImpl?: () => number;
}

const RETRYABLE_UPLOAD_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const SPEED_WINDOW_MS = 4000;
const PROGRESS_THROTTLE_MS = 80;

function isRetryableUploadError(err: unknown): boolean {
  if (err instanceof ApiError) {
    if (err.aborted) return false;
    if (err.status === 0) return true;
    return RETRYABLE_UPLOAD_STATUSES.has(err.status);
  }
  if (err instanceof Error && err.name === "AbortError") {
    return false;
  }
  return true;
}

function normalizeUploadError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof Error && err.name === "AbortError") {
    return new ApiError("Đã hủy tải tệp lên", 0, true);
  }
  return new ApiError("Lỗi kết nối mạng khi tải tệp lên", 0);
}

function computeBackoffMs(
  retryAttempt: number,
  baseDelayMs: number,
  retryAfterHeader?: string | null
): number {
  const expDelay = Math.min(10_000, baseDelayMs * Math.pow(2, retryAttempt - 1));
  const jitterCap = Math.max(1, Math.min(250, Math.floor(expDelay * 0.5)));
  const jitter = Math.floor(Math.random() * jitterCap);
  let delay = expDelay + jitter;
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs > 0) {
      delay = Math.min(15_000, Math.max(delay, Math.round(secs * 1000)));
    }
  }
  return delay;
}

function defaultUploadSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new ApiError("Đã hủy tải tệp lên", 0, true));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ApiError("Đã hủy tải tệp lên", 0, true));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithAbort(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal
): Promise<Response> {
  if (signal.aborted) {
    throw new ApiError("Đã hủy tải tệp lên", 0, true);
  }
  return new Promise<Response>((resolve, reject) => {
    const onAbort = () => {
      reject(new ApiError("Đã hủy tải tệp lên", 0, true));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    fetchImpl(url, { ...init, signal }).then(
      (res) => {
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

async function extractUploadError(res: Response, fallbackPrefix: string): Promise<ApiError> {
  let msg = `${fallbackPrefix} (${res.status})`;
  try {
    const data = (await res.json()) as { error?: string };
    if (data?.error) msg = data.error;
  } catch {
    // ignore non-JSON body
  }
  return new ApiError(msg, res.status);
}

function uploadChunkViaXhr(
  xhrFactory: () => XMLHttpRequest,
  url: string,
  blob: Blob,
  signal: AbortSignal,
  onUploadProgress: (loaded: number) => void,
  onRetryAfter: (header: string | null) => void
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new ApiError("Đã hủy tải tệp lên", 0, true));
  }

  return new Promise<void>((resolve, reject) => {
    const xhr = xhrFactory();
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbortSignal);
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishReject = (err: ApiError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbortSignal = () => {
      if (settled) return;
      try {
        xhr.abort();
      } finally {
        finishReject(new ApiError("Đã hủy tải tệp lên", 0, true));
      }
    };

    signal.addEventListener("abort", onAbortSignal, { once: true });

    xhr.open("PUT", url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");

    if (xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (settled || signal.aborted) return;
        const loaded = Number.isFinite(ev.loaded) && ev.loaded >= 0 ? ev.loaded : 0;
        onUploadProgress(loaded);
      };
    }

    xhr.onload = () => {
      if (settled) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          if (xhr.responseText) {
            JSON.parse(xhr.responseText) as UploadChunkResponse;
          }
        } catch {
          // tolerate empty or non-JSON body
        }
        finishResolve();
        return;
      }

      const retryAfter =
        typeof xhr.getResponseHeader === "function"
          ? xhr.getResponseHeader("Retry-After")
          : null;
      onRetryAfter(retryAfter);

      let msg = `Tải phần tệp thất bại (${xhr.status})`;
      try {
        const data = JSON.parse(xhr.responseText) as { error?: string };
        if (data?.error) msg = data.error;
      } catch {
        // ignore non-JSON body
      }
      finishReject(new ApiError(msg, xhr.status));
    };

    xhr.onerror = () => {
      finishReject(new ApiError("Lỗi kết nối mạng khi tải tệp lên", 0));
    };

    xhr.onabort = () => {
      finishReject(new ApiError("Đã hủy tải tệp lên", 0, true));
    };

    if (signal.aborted) {
      onAbortSignal();
      return;
    }

    try {
      xhr.send(blob);
    } catch (err) {
      finishReject(normalizeUploadError(err));
    }
  });
}

export async function uploadFileChunked(
  file: File,
  options: UploadFileChunkedOptions
): Promise<CompleteUploadSessionResponse> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const sleepImpl = options.sleepImpl ?? defaultUploadSleep;
  const nowImpl = options.nowImpl ?? (() => Date.now());
  const maxChunkRetries = Math.max(0, options.maxChunkRetries ?? 3);
  const retryBaseDelayMs = Math.max(1, options.retryBaseDelayMs ?? 500);
  const externalSignal = options.signal;
  const concurrencyPool = options.concurrencyPool;
  const useXhrForChunks = Boolean(
    options.xhrFactory || (!options.fetchImpl && typeof XMLHttpRequest !== "undefined")
  );
  const createXhr = options.xhrFactory ?? (() => new XMLHttpRequest());

  if (externalSignal?.aborted) {
    throw new ApiError("Đã hủy tải tệp lên", 0, true);
  }

  const internalController = new AbortController();
  const onExternalAbort = () => {
    internalController.abort();
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  let uploadId: string | null = null;
  let cleanupSent = false;

  const abortSessionBestEffort = async () => {
    if (!uploadId || cleanupSent) return;
    cleanupSent = true;
    try {
      await fetchImpl(`/api/uploads/${encodeURIComponent(uploadId)}`, {
        method: "DELETE",
        credentials: "include",
        keepalive: true,
      });
    } catch {
      // Best-effort cleanup
    }
  };

  try {
    // 1. Initialize upload session
    const initPayload: InitUploadSessionRequest = {
      parentId: options.parentId,
      name: file.name,
      size: file.size,
      ...(file.type ? { mimeType: file.type } : {}),
      ...(options.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
    };

    let initRes: Response;
    try {
      initRes = await fetchWithAbort(
        fetchImpl,
        "/api/uploads/init",
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(initPayload),
        },
        internalController.signal
      );
    } catch (err) {
      if (externalSignal?.aborted) {
        throw new ApiError("Đã hủy tải tệp lên", 0, true);
      }
      throw normalizeUploadError(err);
    }

    if (!initRes.ok) {
      throw await extractUploadError(initRes, "Không thể khởi tạo phiên tải lên");
    }

    const session = (await initRes.json()) as InitUploadSessionResponse;
    uploadId = session.uploadId;

    if (externalSignal?.aborted) {
      await abortSessionBestEffort();
      throw new ApiError("Đã hủy tải tệp lên", 0, true);
    }

    options.onSessionInitialized?.(session);

    const chunks: UploadChunkPlanItem[] = session.chunks;
    const totalChunks = chunks.length;
    const totalBytes = file.size;

    const confirmedIndices = new Set<number>();
    const inFlightBytesByChunk = new Map<number, number>();
    const activeRetries = new Map<number, ChunkedUploadRetryInfo>();
    let confirmedBytes = 0;
    let completedChunks = 0;
    let lastSpeedBytesPerSec = 0;
    let lastEtaSeconds: number | null = null;
    let lastThrottledEmitAt: number | null = null;

    const samples: Array<{ time: number; bytes: number }> = [
      { time: nowImpl(), bytes: 0 },
    ];

    const computeLoadedBytes = (): number => {
      let inFlightSum = 0;
      for (const bytes of inFlightBytesByChunk.values()) {
        inFlightSum += bytes;
      }
      return Math.min(totalBytes, confirmedBytes + inFlightSum);
    };

    const getActiveRetry = (): ChunkedUploadRetryInfo | null => {
      const first = activeRetries.values().next();
      return first.done ? null : first.value;
    };

    const computePercentBeforeComplete = (loadedBytes: number): number => {
      if (totalBytes === 0) {
        return completedChunks > 0 ? 99 : 0;
      }
      return Math.min(99, Math.round((loadedBytes / totalBytes) * 100));
    };

    const updateSpeedAndEta = (loadedBytes: number, now: number) => {
      samples.push({ time: now, bytes: loadedBytes });
      const cutoff = now - SPEED_WINDOW_MS;
      while (samples.length > 2 && samples[1]!.time <= cutoff) {
        samples.shift();
      }
      const oldest = samples[0]!;
      const elapsedMs = now - oldest.time;
      const deltaBytes = loadedBytes - oldest.bytes;
      lastSpeedBytesPerSec =
        elapsedMs > 0 && deltaBytes > 0 ? (deltaBytes * 1000) / elapsedMs : 0;
      const remainingBytes = Math.max(0, totalBytes - loadedBytes);
      lastEtaSeconds =
        lastSpeedBytesPerSec > 0 && remainingBytes > 0
          ? remainingBytes / lastSpeedBytesPerSec
          : null;
    };

    const clampSamplesToLoadedBytes = (loadedBytes: number, now: number) => {
      for (const sample of samples) {
        if (sample.bytes > loadedBytes) {
          sample.bytes = loadedBytes;
        }
      }
      samples.push({ time: now, bytes: loadedBytes });
    };

    const emitProgress = (
      overridePercent?: number,
      overrideEta?: number | null,
      overrideRetry?: ChunkedUploadRetryInfo | null,
      overrideLoadedBytes?: number
    ) => {
      const loadedBytes = overrideLoadedBytes ?? computeLoadedBytes();
      options.onProgress?.({
        percent: overridePercent ?? computePercentBeforeComplete(loadedBytes),
        confirmedBytes,
        loadedBytes,
        totalBytes,
        completedChunks,
        totalChunks,
        speedBytesPerSec: lastSpeedBytesPerSec,
        etaSeconds: overrideEta !== undefined ? overrideEta : lastEtaSeconds,
        retryingChunk: overrideRetry !== undefined ? overrideRetry : getActiveRetry(),
      });
    };

    const recordInFlightProgress = (chunk: UploadChunkPlanItem, loaded: number) => {
      if (confirmedIndices.has(chunk.chunkIndex) || internalController.signal.aborted) {
        return;
      }
      const clamped = Math.max(0, Math.min(chunk.size, loaded));
      const prevLoaded = inFlightBytesByChunk.get(chunk.chunkIndex) ?? 0;
      inFlightBytesByChunk.set(chunk.chunkIndex, clamped);

      const now = nowImpl();
      const reachedChunkEnd = chunk.size > 0 && clamped >= chunk.size && prevLoaded < chunk.size;
      if (
        lastThrottledEmitAt === null ||
        now - lastThrottledEmitAt >= PROGRESS_THROTTLE_MS ||
        reachedChunkEnd
      ) {
        lastThrottledEmitAt = now;
        const loadedBytes = computeLoadedBytes();
        updateSpeedAndEta(loadedBytes, now);
        emitProgress(undefined, undefined, undefined, loadedBytes);
      }
    };

    const recordChunkConfirmed = (chunk: UploadChunkPlanItem) => {
      inFlightBytesByChunk.delete(chunk.chunkIndex);
      if (!confirmedIndices.has(chunk.chunkIndex)) {
        confirmedIndices.add(chunk.chunkIndex);
        completedChunks += 1;
        confirmedBytes = Math.min(totalBytes, confirmedBytes + chunk.size);
      }
      activeRetries.delete(chunk.chunkIndex);

      const now = nowImpl();
      const loadedBytes = computeLoadedBytes();
      updateSpeedAndEta(loadedBytes, now);
      emitProgress(undefined, undefined, undefined, loadedBytes);
    };

    emitProgress(0, null, null, 0);

    // 2. Upload chunks with bounded worker pool and per-chunk retry
    const sendChunkAttempt = async (
      chunk: UploadChunkPlanItem,
      chunkUrl: string,
      blob: Blob,
      onRetryAfter: (header: string | null) => void
    ): Promise<void> => {
      if (useXhrForChunks) {
        await uploadChunkViaXhr(
          createXhr,
          chunkUrl,
          blob,
          internalController.signal,
          (loaded) => recordInFlightProgress(chunk, loaded),
          onRetryAfter
        );
        return;
      }

      const res = await fetchWithAbort(
        fetchImpl,
        chunkUrl,
        {
          method: "PUT",
          credentials: "include",
          headers: { "Content-Type": "application/octet-stream" },
          body: blob,
        },
        internalController.signal
      );

      if (!res.ok) {
        onRetryAfter(res.headers?.get?.("Retry-After") ?? null);
        throw await extractUploadError(res, "Tải phần tệp thất bại");
      }

      // Consume JSON response if present
      try {
        (await res.json()) as UploadChunkResponse;
      } catch {
        // tolerate empty JSON body
      }
    };

    const uploadSingleChunk = async (chunk: UploadChunkPlanItem): Promise<void> => {
      const chunkUrl = `/api/uploads/${encodeURIComponent(uploadId!)}/chunks/${chunk.chunkIndex}`;

      for (let retryAttempt = 0; retryAttempt <= maxChunkRetries; retryAttempt++) {
        if (internalController.signal.aborted) {
          inFlightBytesByChunk.delete(chunk.chunkIndex);
          return;
        }

        let retryAfterHeader: string | null = null;
        try {
          if (concurrencyPool) {
            await concurrencyPool.acquire(internalController.signal);
          }

          try {
            if (internalController.signal.aborted) {
              inFlightBytesByChunk.delete(chunk.chunkIndex);
              return;
            }

            const blob = file.slice(chunk.offset, chunk.offset + chunk.size);
            await sendChunkAttempt(chunk, chunkUrl, blob, (hdr) => {
              retryAfterHeader = hdr;
            });
          } finally {
            if (concurrencyPool) {
              concurrencyPool.release();
            }
          }

          if (internalController.signal.aborted) {
            inFlightBytesByChunk.delete(chunk.chunkIndex);
            return;
          }

          recordChunkConfirmed(chunk);
          return;
        } catch (err) {
          const hadInFlightBytes = inFlightBytesByChunk.delete(chunk.chunkIndex);
          if (internalController.signal.aborted) {
            return;
          }

          const canRetry = retryAttempt < maxChunkRetries && isRetryableUploadError(err);
          if (!canRetry) {
            activeRetries.delete(chunk.chunkIndex);
            throw normalizeUploadError(err);
          }

          if (hadInFlightBytes) {
            clampSamplesToLoadedBytes(computeLoadedBytes(), nowImpl());
            lastThrottledEmitAt = null;
          }

          const nextRetry = retryAttempt + 1;
          const retryInfo: ChunkedUploadRetryInfo = {
            chunkIndex: chunk.chunkIndex,
            attempt: nextRetry,
            maxAttempts: maxChunkRetries,
          };
          activeRetries.set(chunk.chunkIndex, retryInfo);
          emitProgress(undefined, undefined, retryInfo);

          const delayMs = computeBackoffMs(nextRetry, retryBaseDelayMs, retryAfterHeader);
          try {
            await sleepImpl(delayMs, internalController.signal);
          } catch {
            if (internalController.signal.aborted) {
              return;
            }
          }
        }
      }
    };

    let fatalError: ApiError | null = null;
    if (totalChunks > 0) {
      const concurrency = Math.max(
        1,
        Math.min(
          options.maxConcurrency ?? DEFAULT_CLIENT_MAX_CONCURRENCY,
          session.recommendedConcurrency || 1,
          totalChunks
        )
      );

      let nextCursor = 0;
      const runWorker = async () => {
        while (!internalController.signal.aborted) {
          const idx = nextCursor;
          if (idx >= totalChunks) break;
          nextCursor += 1;
          const chunk = chunks[idx]!;
          try {
            await uploadSingleChunk(chunk);
          } catch (err) {
            if (!fatalError) {
              fatalError = normalizeUploadError(err);
            }
            internalController.abort();
            return;
          }
        }
      };

      const workers: Array<Promise<void>> = [];
      for (let w = 0; w < concurrency; w++) {
        workers.push(runWorker());
      }
      await Promise.all(workers);
    }

    if (externalSignal?.aborted) {
      await abortSessionBestEffort();
      throw new ApiError("Đã hủy tải tệp lên", 0, true);
    }

    if (fatalError) {
      await abortSessionBestEffort();
      throw fatalError;
    }

    // 3. Finalize upload session (1 retry on transient network/5xx)
    const completeUrl = `/api/uploads/${encodeURIComponent(uploadId)}/complete`;
    let completeData: CompleteUploadSessionResponse | null = null;
    let completeError: ApiError | null = null;

    for (let attempt = 0; attempt <= 1; attempt++) {
      if (externalSignal?.aborted) {
        await abortSessionBestEffort();
        throw new ApiError("Đã hủy tải tệp lên", 0, true);
      }

      try {
        const res = await fetchWithAbort(
          fetchImpl,
          completeUrl,
          {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          },
          internalController.signal
        );

        if (!res.ok) {
          throw await extractUploadError(res, "Không thể hoàn tất tải tệp lên");
        }

        completeData = (await res.json()) as CompleteUploadSessionResponse;
        completeError = null;
        break;
      } catch (err) {
        if (externalSignal?.aborted) {
          await abortSessionBestEffort();
          throw new ApiError("Đã hủy tải tệp lên", 0, true);
        }
        const normalized = normalizeUploadError(err);
        if (attempt === 0 && isRetryableUploadError(normalized)) {
          const delayMs = computeBackoffMs(1, retryBaseDelayMs);
          try {
            await sleepImpl(delayMs, internalController.signal);
          } catch {
            // handled on next loop check
          }
          continue;
        }
        completeError = normalized;
        break;
      }
    }

    if (completeError || !completeData?.node) {
      await abortSessionBestEffort();
      throw completeError ?? new ApiError("Không thể hoàn tất tải tệp lên", 500);
    }

    inFlightBytesByChunk.clear();
    activeRetries.clear();
    emitProgress(100, null, null, totalBytes);
    return {
      node: completeData.node,
      overwritten: Boolean(completeData.overwritten),
    };
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export function normalizeUploadDestinationKey(
  parentId: string | null,
  fileName: string
): string {
  return `${parentId ?? "__root__"}::${fileName.trim()}`;
}

export interface ClientUploadQueueItem {
  id: string;
  file: File;
  parentId: string | null;
}

export interface ClientUploadBatchSummary {
  total: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  firstFileName: string;
  disposed: boolean;
}

export interface ClientUploadQueueCallbacks {
  onProgress?: (itemId: string, progress: ChunkedUploadProgress) => void;
  onItemComplete?: (
    item: ClientUploadQueueItem,
    result: CompleteUploadSessionResponse
  ) => void;
  onItemError?: (item: ClientUploadQueueItem, error: Error) => void;
  onItemCancelled?: (item: ClientUploadQueueItem) => void;
  onBatchComplete?: (summary: ClientUploadBatchSummary) => void;
  onSessionInitialized?: (
    item: ClientUploadQueueItem,
    session: InitUploadSessionResponse
  ) => void;
}

export interface ClientUploadQueueOptions extends ClientUploadQueueCallbacks {
  pool?: ClientConcurrencyPool;
  maxConcurrency?: number;
  overwrite?: boolean;
  uploadImpl?: (
    file: File,
    options: UploadFileChunkedOptions
  ) => Promise<CompleteUploadSessionResponse>;
  uploadOptions?: Omit<
    UploadFileChunkedOptions,
    | "parentId"
    | "overwrite"
    | "maxConcurrency"
    | "signal"
    | "concurrencyPool"
    | "onProgress"
    | "onSessionInitialized"
  >;
}

interface InternalUploadBatch {
  total: number;
  remaining: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  firstFileName: string;
  settled: boolean;
  resolveDone: (summary: ClientUploadBatchSummary) => void;
}

interface InternalUploadTask {
  item: ClientUploadQueueItem;
  destinationKey: string;
  controller: AbortController;
  batch: InternalUploadBatch;
}

export class ClientUploadQueue {
  readonly pool: ClientConcurrencyPool;
  private readonly maxConcurrency: number;
  private readonly overwrite: boolean;
  private readonly uploadImpl: (
    file: File,
    options: UploadFileChunkedOptions
  ) => Promise<CompleteUploadSessionResponse>;
  private readonly uploadOptions: ClientUploadQueueOptions["uploadOptions"];
  private readonly callbacks: ClientUploadQueueCallbacks;

  private readonly pending: InternalUploadTask[] = [];
  private readonly activeDestinationKeys = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly activeBatches = new Set<InternalUploadBatch>();
  private activeFiles = 0;
  private disposed = false;

  constructor(options: ClientUploadQueueOptions = {}) {
    this.maxConcurrency = clampPoolLimit(
      options.maxConcurrency ?? DEFAULT_CLIENT_MAX_CONCURRENCY,
      DEFAULT_CLIENT_MAX_CONCURRENCY
    );
    this.pool = options.pool ?? new ClientConcurrencyPool(this.maxConcurrency);
    this.overwrite = options.overwrite ?? true;
    this.uploadImpl = options.uploadImpl ?? uploadFileChunked;
    this.uploadOptions = options.uploadOptions;
    this.callbacks = {
      onProgress: options.onProgress,
      onItemComplete: options.onItemComplete,
      onItemError: options.onItemError,
      onItemCancelled: options.onItemCancelled,
      onBatchComplete: options.onBatchComplete,
      onSessionInitialized: options.onSessionInitialized,
    };
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get activeCount(): number {
    return this.activeFiles;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  get activeDestinations(): ReadonlySet<string> {
    return this.activeDestinationKeys;
  }

  getMaxActiveFiles(): number {
    return Math.min(this.maxConcurrency, Math.max(4, this.pool.limit));
  }

  enqueue(items: ClientUploadQueueItem[]): Promise<ClientUploadBatchSummary> {
    if (this.disposed || items.length === 0) {
      return Promise.resolve({
        total: items.length,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        firstFileName: items[0]?.file.name ?? "",
        disposed: this.disposed,
      });
    }

    let resolveDone!: (summary: ClientUploadBatchSummary) => void;
    const donePromise = new Promise<ClientUploadBatchSummary>((resolve) => {
      resolveDone = resolve;
    });

    const batch: InternalUploadBatch = {
      total: items.length,
      remaining: items.length,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      firstFileName: items[0]!.file.name,
      settled: false,
      resolveDone,
    };
    this.activeBatches.add(batch);

    for (const item of items) {
      const controller = new AbortController();
      this.controllers.set(item.id, controller);
      this.pending.push({
        item,
        destinationKey: normalizeUploadDestinationKey(item.parentId, item.file.name),
        controller,
        batch,
      });
    }

    this.pump();
    return donePromise;
  }

  cancel(itemId: string): boolean {
    if (this.disposed) {
      return false;
    }

    const controller = this.controllers.get(itemId);
    if (controller) {
      controller.abort();
    }

    const queuedIdx = this.pending.findIndex((task) => task.item.id === itemId);
    if (queuedIdx !== -1) {
      const [removedTask] = this.pending.splice(queuedIdx, 1);
      this.controllers.delete(itemId);
      if (removedTask) {
        this.callbacks.onItemCancelled?.(removedTask.item);
        this.finalizeTaskInBatch(removedTask.batch, "cancelled");
      }
      this.pump();
      return true;
    }

    return Boolean(controller);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    const drainedPending = this.pending.splice(0, this.pending.length);
    const allControllers = new Set<AbortController>(this.controllers.values());
    for (const task of drainedPending) {
      allControllers.add(task.controller);
    }

    this.controllers.clear();
    this.activeDestinationKeys.clear();
    this.activeFiles = 0;

    const batchesToResolve = Array.from(this.activeBatches);
    this.activeBatches.clear();

    for (const controller of allControllers) {
      controller.abort();
    }

    for (const batch of batchesToResolve) {
      if (!batch.settled) {
        batch.settled = true;
        batch.remaining = 0;
        batch.resolveDone({
          total: batch.total,
          succeeded: batch.succeeded,
          failed: batch.failed,
          cancelled: batch.cancelled,
          firstFileName: batch.firstFileName,
          disposed: true,
        });
      }
    }
  }

  private finalizeTaskInBatch(
    batch: InternalUploadBatch,
    outcome: "succeeded" | "failed" | "cancelled"
  ): void {
    if (this.disposed || batch.settled) {
      return;
    }

    if (outcome === "succeeded") {
      batch.succeeded += 1;
    } else if (outcome === "failed") {
      batch.failed += 1;
    } else {
      batch.cancelled += 1;
    }

    batch.remaining -= 1;
    if (batch.remaining <= 0) {
      batch.settled = true;
      this.activeBatches.delete(batch);
      const summary: ClientUploadBatchSummary = {
        total: batch.total,
        succeeded: batch.succeeded,
        failed: batch.failed,
        cancelled: batch.cancelled,
        firstFileName: batch.firstFileName,
        disposed: false,
      };
      this.callbacks.onBatchComplete?.(summary);
      batch.resolveDone(summary);
    }
  }

  private pump(): void {
    if (this.disposed) {
      return;
    }

    while (
      !this.disposed &&
      this.activeFiles < this.getMaxActiveFiles() &&
      this.pending.length > 0
    ) {
      let nextIdx = -1;
      for (let i = 0; i < this.pending.length; i++) {
        const candidate = this.pending[i]!;
        if (candidate.controller.signal.aborted) {
          nextIdx = i;
          break;
        }
        if (!this.activeDestinationKeys.has(candidate.destinationKey)) {
          nextIdx = i;
          break;
        }
      }

      if (nextIdx === -1) {
        break;
      }

      const [task] = this.pending.splice(nextIdx, 1);
      if (!task) {
        break;
      }

      if (task.controller.signal.aborted) {
        this.controllers.delete(task.item.id);
        this.finalizeTaskInBatch(task.batch, "cancelled");
        continue;
      }

      this.activeFiles += 1;
      this.activeDestinationKeys.add(task.destinationKey);
      void this.runTask(task);
    }
  }

  private async runTask(task: InternalUploadTask): Promise<void> {
    let outcome: "succeeded" | "failed" | "cancelled" = "failed";

    try {
      const result = await this.uploadImpl(task.item.file, {
        ...this.uploadOptions,
        parentId: task.item.parentId,
        overwrite: this.overwrite,
        maxConcurrency: this.maxConcurrency,
        signal: task.controller.signal,
        concurrencyPool: this.pool,
        onSessionInitialized: (session) => {
          if (this.disposed) return;
          const targetLimit = Math.max(
            1,
            Math.min(this.maxConcurrency, session.recommendedConcurrency || 1)
          );
          this.pool.setLimit(targetLimit);
          this.callbacks.onSessionInitialized?.(task.item, session);
          this.pump();
        },
        onProgress: (progress) => {
          if (this.disposed) return;
          this.callbacks.onProgress?.(task.item.id, progress);
        },
      });

      if (this.disposed) {
        return;
      }

      outcome = "succeeded";
      this.callbacks.onItemComplete?.(task.item, result);
    } catch (err) {
      if (this.disposed) {
        return;
      }

      const isCancelled =
        task.controller.signal.aborted || (err instanceof ApiError && err.aborted);
      if (isCancelled) {
        outcome = "cancelled";
        this.callbacks.onItemCancelled?.(task.item);
      } else {
        outcome = "failed";
        const error = err instanceof Error ? err : new Error("Tải lên thất bại");
        this.callbacks.onItemError?.(task.item, error);
      }
    } finally {
      if (!this.disposed) {
        this.controllers.delete(task.item.id);
        this.activeDestinationKeys.delete(task.destinationKey);
        this.activeFiles = Math.max(0, this.activeFiles - 1);
        this.finalizeTaskInBatch(task.batch, outcome);
        this.pump();
      }
    }
  }
}

export function renameNode(id: string, name: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export function moveNode(
  id: string,
  parentId: string | null,
  options?: { name?: string; overwrite?: boolean }
): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({
      parentId,
      ...(options?.name ? { name: options.name } : {}),
      ...(options?.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
    }),
  });
}

export function copyNode(
  id: string,
  targetParentId: string | null,
  options?: { newName?: string; overwrite?: boolean }
): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}/copy`, {
    method: "POST",
    body: JSON.stringify({
      targetParentId,
      ...(options?.newName ? { newName: options.newName } : {}),
      ...(options?.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
    }),
  });
}

export function restoreNode(id: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}/restore`, {
    method: "POST",
  });
}

export function trashNode(id: string): Promise<{ node: NodeDto }> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function permanentlyDeleteNode(id: string): Promise<{
  ok: true;
  deletedMessages: number;
  failedMessages: number;
}> {
  return requestJson(`/api/nodes/${encodeURIComponent(id)}?permanent=1`, {
    method: "DELETE",
  });
}

// --- Shares ---
export function listSharedWithMe(): Promise<{ shares: InternalShareDto[] }> {
  return requestJson("/api/shares/with-me");
}

export function listMyShares(nodeId?: string): Promise<{
  internalShares: InternalShareDto[];
  publicLinks: PublicLinkDto[];
}> {
  const qs = nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : "";
  return requestJson(`/api/shares/mine${qs}`);
}

export function upsertInternalShare(
  nodeId: string,
  username: string,
  permission: SharePermission
): Promise<{ share: InternalShareDto }> {
  return requestJson("/api/shares/internal", {
    method: "POST",
    body: JSON.stringify({ nodeId, username, permission }),
  });
}

export function revokeInternalShare(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/shares/internal/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function createPublicLink(payload: {
  nodeId: string;
  password?: string;
  expiresAt?: string;
}): Promise<{ link: PublicLinkDto }> {
  return requestJson("/api/shares/public", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function revokePublicLink(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/shares/public/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

// --- Public Share Access ---
export function getPublicLinkInfo(
  token: string,
  folderId?: string
): Promise<PublicLinkInfoResponse> {
  const qs = folderId ? `?folderId=${encodeURIComponent(folderId)}` : "";
  return requestJson(`/api/public/${encodeURIComponent(token)}${qs}`);
}

export function unlockPublicLink(token: string, password: string): Promise<{ unlocked: boolean }> {
  return requestJson(`/api/public/${encodeURIComponent(token)}/unlock`, {
    method: "POST",
    body: JSON.stringify({ password }),
  });
}

export function publicLinkContentUrl(
  token: string,
  options?: { nodeId?: string; download?: boolean }
): string {
  const params = new URLSearchParams();
  if (options?.nodeId) params.set("nodeId", options.nodeId);
  if (options?.download) params.set("download", "1");
  const qs = params.toString();
  return `/api/public/${encodeURIComponent(token)}/content${qs ? `?${qs}` : ""}`;
}

// --- Admin ---
export function getAdminStats(): Promise<AdminStatsResponse> {
  return requestJson("/api/admin/stats");
}

export function getAdminSettings(): Promise<{ settings: AppSettings }> {
  return requestJson("/api/admin/settings");
}

export function updateAdminSettings(
  patch: Partial<AppSettings>
): Promise<{ settings: AppSettings }> {
  return requestJson("/api/admin/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function listAdminUsers(): Promise<{ users: UserPublic[] }> {
  return requestJson("/api/admin/users");
}

export function createAdminUser(payload: {
  username: string;
  password: string;
  role: UserRole;
  quotaBytes: number;
}): Promise<{ user: UserPublic }> {
  return requestJson("/api/admin/users", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateAdminUser(
  id: string,
  patch: {
    role?: UserRole;
    quotaBytes?: number;
    disabled?: boolean;
    password?: string;
  }
): Promise<{ user: UserPublic }> {
  return requestJson(`/api/admin/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteAdminUser(id: string): Promise<{
  ok: true;
  deletedMessages: number;
  failedMessages: number;
}> {
  return requestJson(`/api/admin/users/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function listWebhooks(): Promise<{
  webhooks: WebhookDto[];
  routing?: WebhookPoolRoutingInfo;
}> {
  return requestJson("/api/admin/webhooks");
}

export function addWebhook(payload: {
  label: string;
  url: string;
  enabled?: boolean;
}): Promise<{ webhook: WebhookDto }> {
  return requestJson("/api/admin/webhooks", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateWebhook(
  id: string,
  patch: { label?: string; enabled?: boolean }
): Promise<{ webhooks: WebhookDto[]; routing?: WebhookPoolRoutingInfo }> {
  return requestJson(`/api/admin/webhooks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function testWebhook(id: string): Promise<{ ok: boolean; status: number }> {
  return requestJson(`/api/admin/webhooks/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}

export function deleteWebhook(id: string): Promise<{ ok: true }> {
  return requestJson(`/api/admin/webhooks/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function listAuditLogs(options?: {
  limit?: number;
  action?: string;
}): Promise<{ logs: AuditLogDto[] }> {
  const params = new URLSearchParams();
  if (options?.limit) params.set("limit", String(options.limit));
  if (options?.action) params.set("action", options.action);
  const qs = params.toString();
  return requestJson(`/api/admin/audit${qs ? `?${qs}` : ""}`);
}

export function runManualCleanup(): Promise<CleanupResult> {
  return requestJson("/api/admin/cleanup", { method: "POST" });
}
