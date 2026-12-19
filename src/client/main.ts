import {
  DEFAULT_RANDOM_MIN_CHUNK_BYTES,
  DISCORD_STANDARD_MAX_CHUNK_BYTES,
  computeTotalChunks,
  decodeBase64Url,
  deriveFileKey,
  encodeBase64Url,
  encryptChunk,
  generateMasterKey,
  generateNoncePrefix,
  MASTER_KEY_BYTES,
  planFixedChunks,
  planRandomChunks,
} from "../shared/crypto";
import type {
  ChunkMode,
  ChunkUploadResponse,
  DeleteFileResponse,
  FileDetailResponse,
  FileInitRequest,
  FileInitResponse,
  FileMetadata,
  PublicConfigResponse,
  StreamChunkEvent,
  WebhookMode,
} from "../shared/types";
import {
  downloadDecryptedFile,
  ensureServiceWorkerReady,
  getStreamUrl,
  onChunkFetched,
  registerFileForStreaming,
  triggerBlobDownload,
  unregisterFileForStreaming,
} from "./stream-bridge";

const KEYS_STORAGE_NAME = "dv_poc_keys_v1";

// --- Local key vault (never transmitted to backend) ---

function loadStoredKeys(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(KEYS_STORAGE_NAME);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveStoredKey(fileId: string, keyBase64Url: string): void {
  try {
    const keys = loadStoredKeys();
    keys[fileId] = keyBase64Url;
    window.localStorage.setItem(KEYS_STORAGE_NAME, JSON.stringify(keys));
  } catch {
    // Storage quota or privacy mode; non-fatal
  }
}

function getStoredKey(fileId: string): string | null {
  const keys = loadStoredKeys();
  return keys[fileId] ?? null;
}

function removeStoredKey(fileId: string): void {
  try {
    const keys = loadStoredKeys();
    if (fileId in keys) {
      delete keys[fileId];
      window.localStorage.setItem(KEYS_STORAGE_NAME, JSON.stringify(keys));
    }
  } catch {
    // Non-fatal
  }
}

function buildShareLink(fileId: string, keyBase64Url: string): string {
  return `${window.location.origin}/view/${encodeURIComponent(fileId)}#k=${keyBase64Url}`;
}

function extractKeyFromInputOrHash(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Support pasting a full URL like https://host/view/id#k=...
  const hashIndex = trimmed.indexOf("#");
  if (hashIndex !== -1) {
    const fragment = trimmed.slice(hashIndex + 1);
    const params = new URLSearchParams(fragment);
    const fromParam = params.get("k")?.trim();
    if (fromParam) return fromParam;
    if (fragment.startsWith("k=")) {
      const val = fragment.slice(2).trim();
      return val || null;
    }
  }

  if (trimmed.startsWith("k=")) {
    const val = trimmed.slice(2).trim();
    return val || null;
  }

  return trimmed;
}

function isValidKeyBase64Url(candidate: string): boolean {
  try {
    const decoded = decodeBase64Url(candidate);
    return decoded.byteLength === MASTER_KEY_BYTES;
  } catch {
    return false;
  }
}

// --- Formatting & MIME helpers ---

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, idx);
  return `${idx === 0 ? value : value.toFixed(2)} ${units[idx]}`;
}

function inferMimeType(file: File): string {
  if (file.type && file.type.trim() !== "") {
    return file.type;
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".ogv")) return "video/ogg";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain";
  return "application/octet-stream";
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("vi-VN");
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    textarea.remove();
    return ok;
  }
}

async function parseErrorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string; message?: string };
    if (typeof data.error === "string" && data.error) return data.error;
    if (typeof data.message === "string" && data.message) return data.message;
  } catch {
    // Fallback to HTTP status
  }
  return `HTTP ${res.status} ${res.statusText}`;
}

// --- DOM references ---

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element: #${id}`);
  }
  return el as T;
}

const els = {
  brandHomeLink: requireEl<HTMLAnchorElement>("brand-home-link"),
  swStatusPill: requireEl<HTMLSpanElement>("sw-status-pill"),
  poolStatusPill: requireEl<HTMLSpanElement>("pool-status-pill"),

  homeSection: requireEl<HTMLElement>("home-section"),
  viewerSection: requireEl<HTMLElement>("viewer-section"),

  webhookPoolRadio: document.querySelector<HTMLInputElement>(
    '[data-testid="webhook-mode-pool"]'
  )!,
  webhookByoRadio: document.querySelector<HTMLInputElement>(
    '[data-testid="webhook-mode-byo"]'
  )!,
  byoWebhookRow: requireEl<HTMLDivElement>("byo-webhook-row"),
  byoWebhookInput: requireEl<HTMLInputElement>("byo-webhook-input"),
  chunkSizeSelect: requireEl<HTMLSelectElement>("chunk-size-select"),
  uploadDropzone: requireEl<HTMLDivElement>("upload-dropzone"),
  fileInput: requireEl<HTMLInputElement>("file-input"),
  selectedFileInfo: requireEl<HTMLDivElement>("selected-file-info"),
  uploadBtn: requireEl<HTMLButtonElement>("upload-btn"),
  uploadError: requireEl<HTMLSpanElement>("upload-error"),
  uploadProgress: requireEl<HTMLDivElement>("upload-progress"),
  uploadProgressLabel: requireEl<HTMLSpanElement>("upload-progress-label"),
  uploadProgressPct: requireEl<HTMLSpanElement>("upload-progress-pct"),
  uploadProgressBar: requireEl<HTMLDivElement>("upload-progress-bar"),
  uploadProgressDetail: requireEl<HTMLDivElement>("upload-progress-detail"),
  shareResultBox: requireEl<HTMLDivElement>("share-result-box"),
  shareLinkInput: requireEl<HTMLInputElement>("share-link-input"),
  copyShareLinkBtn: requireEl<HTMLButtonElement>("copy-share-link-btn"),
  openViewBtn: requireEl<HTMLButtonElement>("open-view-btn"),

  refreshFilesBtn: requireEl<HTMLButtonElement>("refresh-files-btn"),
  fileList: requireEl<HTMLDivElement>("file-list"),

  backHomeBtn: requireEl<HTMLButtonElement>("back-home-btn"),
  viewerCopyLinkBtn: requireEl<HTMLButtonElement>("viewer-copy-link-btn"),
  downloadBtn: requireEl<HTMLButtonElement>("download-btn"),
  viewerFilename: requireEl<HTMLHeadingElement>("viewer-filename"),
  viewerMeta: requireEl<HTMLDivElement>("viewer-meta"),
  viewerModeBadge: requireEl<HTMLSpanElement>("viewer-mode-badge"),
  viewerStatus: requireEl<HTMLDivElement>("viewer-status"),
  manualKeyBox: requireEl<HTMLDivElement>("manual-key-box"),
  manualKeyInput: requireEl<HTMLInputElement>("manual-key-input"),
  unlockBtn: requireEl<HTMLButtonElement>("unlock-btn"),
  mediaStage: requireEl<HTMLDivElement>("media-stage"),
  downloadProgress: requireEl<HTMLDivElement>("download-progress"),
  downloadProgressLabel: requireEl<HTMLSpanElement>("download-progress-label"),
  downloadProgressPct: requireEl<HTMLSpanElement>("download-progress-pct"),
  downloadProgressBar: requireEl<HTMLDivElement>("download-progress-bar"),

  clearTelemetryBtn: requireEl<HTMLButtonElement>("clear-telemetry-btn"),
  chunksFetchedCount: requireEl<HTMLSpanElement>("chunks-fetched-count"),
  resignedCount: requireEl<HTMLSpanElement>("resigned-count"),
  totalChunksCount: requireEl<HTMLSpanElement>("total-chunks-count"),
  chunkLog: requireEl<HTMLDivElement>("chunk-log"),
};

// --- App state ---

interface ViewerState {
  fileId: string;
  file: FileMetadata | null;
  chunkSizes: number[];
  keyBase64Url: string | null;
  chunksFetched: number;
  resignedCount: number;
  unsubscribeChunkEvents: (() => void) | null;
}

interface ParsedChunkPreset {
  mode: ChunkMode;
  minBytes: number;
  maxBytes: number;
}

function parseChunkPreset(raw: string): ParsedChunkPreset | null {
  const randomMatch = /^random:(\d+)-(\d+)$/.exec(raw);
  if (randomMatch) {
    const minBytes = Number.parseInt(randomMatch[1]!, 10);
    const maxBytes = Number.parseInt(randomMatch[2]!, 10);
    if (Number.isInteger(minBytes) && Number.isInteger(maxBytes) && minBytes > 0 && maxBytes >= minBytes) {
      return { mode: "random", minBytes, maxBytes };
    }
    return null;
  }
  const fixedMatch = /^fixed:(\d+)$/.exec(raw);
  if (fixedMatch) {
    const size = Number.parseInt(fixedMatch[1]!, 10);
    if (Number.isInteger(size) && size > 0) {
      return { mode: "fixed", minBytes: size, maxBytes: size };
    }
    return null;
  }
  if (/^\d+$/.test(raw)) {
    const size = Number.parseInt(raw, 10);
    if (Number.isInteger(size) && size > 0) {
      return { mode: "fixed", minBytes: size, maxBytes: size };
    }
  }
  return null;
}

let appConfig: PublicConfigResponse = {
  poolSize: 0,
  defaultChunkSizeBytes: DISCORD_STANDARD_MAX_CHUNK_BYTES,
  defaultMinChunkSizeBytes: DEFAULT_RANDOM_MIN_CHUNK_BYTES,
  maxChunkSizeBytes: DISCORD_STANDARD_MAX_CHUNK_BYTES,
  defaultRandomizeChunks: true,
};

let lastUploadedTarget: { fileId: string; keyBase64Url: string } | null = null;
let isUploading = false;
let currentViewer: ViewerState | null = null;

// --- Telemetry UI helpers ---

function resetTelemetry(totalChunks: number): void {
  if (currentViewer) {
    currentViewer.chunksFetched = 0;
    currentViewer.resignedCount = 0;
  }
  els.chunksFetchedCount.textContent = "0";
  els.resignedCount.textContent = "0";
  els.totalChunksCount.textContent = String(totalChunks);
  els.chunkLog.textContent = "";
  const empty = document.createElement("div");
  empty.className = "chunk-log-empty";
  empty.textContent = "Chưa có sự kiện tải chunk nào.";
  els.chunkLog.appendChild(empty);
}

function recordChunkTelemetry(ev: StreamChunkEvent): void {
  if (!currentViewer || ev.fileId !== currentViewer.fileId) {
    return;
  }

  currentViewer.chunksFetched += 1;
  if (ev.resigned) {
    currentViewer.resignedCount += 1;
  }

  els.chunksFetchedCount.textContent = String(currentViewer.chunksFetched);
  els.resignedCount.textContent = String(currentViewer.resignedCount);

  const empty = els.chunkLog.querySelector(".chunk-log-empty");
  if (empty) {
    empty.remove();
  }

  const row = document.createElement("div");
  row.className = ev.resigned ? "chunk-log-entry resigned" : "chunk-log-entry";

  const left = document.createElement("span");
  left.textContent = `chunk #${ev.chunkIndex} · cache=${ev.cacheStatus} · resigned=${String(ev.resigned)}`;

  const right = document.createElement("span");
  right.className = "chunk-log-time";
  right.textContent = new Date().toLocaleTimeString("vi-VN", { hour12: false });

  row.append(left, right);
  els.chunkLog.appendChild(row);
  els.chunkLog.scrollTop = els.chunkLog.scrollHeight;
}

// --- Status helpers ---

function setUploadError(message: string, kind: "error" | "success" | "info" = "error"): void {
  els.uploadError.textContent = message;
  els.uploadError.className = message ? `inline-status ${kind}` : "inline-status";
}

function setViewerStatus(message: string, kind: "error" | "success" | "info" = "info"): void {
  els.viewerStatus.textContent = message;
  els.viewerStatus.className = message ? `inline-status ${kind}` : "inline-status";
}

// --- Config & Service Worker bootstrap ---

async function initServiceWorker(): Promise<void> {
  try {
    await ensureServiceWorkerReady();
    els.swStatusPill.textContent = "SW: Active";
    els.swStatusPill.className = "status-pill ok";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    els.swStatusPill.textContent = "SW: Lỗi";
    els.swStatusPill.title = msg;
    els.swStatusPill.className = "status-pill warn";
  }
}

async function loadPublicConfig(): Promise<void> {
  try {
    const res = await fetch("/api/config", { cache: "no-store" });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res));
    }
    appConfig = (await res.json()) as PublicConfigResponse;

    els.poolStatusPill.textContent = `Pool: ${appConfig.poolSize} webhook${appConfig.poolSize === 1 ? "" : "s"}`;
    els.poolStatusPill.className = appConfig.poolSize > 0 ? "status-pill ok" : "status-pill warn";

    // Disable presets exceeding server maxChunkSizeBytes and select server default preset
    const defaultValue = appConfig.defaultRandomizeChunks
      ? `random:${appConfig.defaultMinChunkSizeBytes}-${appConfig.defaultChunkSizeBytes}`
      : `fixed:${appConfig.defaultChunkSizeBytes}`;
    let matched = false;
    for (const opt of Array.from(els.chunkSizeSelect.options)) {
      const parsed = parseChunkPreset(opt.value);
      opt.disabled = !parsed || parsed.maxBytes > appConfig.maxChunkSizeBytes;
      if (opt.value === defaultValue && !opt.disabled) {
        matched = true;
      }
    }
    if (matched) {
      els.chunkSizeSelect.value = defaultValue;
    } else if (
      appConfig.defaultChunkSizeBytes > 0 &&
      appConfig.defaultChunkSizeBytes <= appConfig.maxChunkSizeBytes
    ) {
      const customOpt = document.createElement("option");
      customOpt.value = defaultValue;
      customOpt.textContent = appConfig.defaultRandomizeChunks
        ? `Random ${formatBytes(appConfig.defaultMinChunkSizeBytes)} – ${formatBytes(appConfig.defaultChunkSizeBytes)} (mặc định)`
        : `Cố định ${formatBytes(appConfig.defaultChunkSizeBytes)} (mặc định)`;
      els.chunkSizeSelect.appendChild(customOpt);
      els.chunkSizeSelect.value = defaultValue;
    }
  } catch {
    els.poolStatusPill.textContent = "Pool: offline";
    els.poolStatusPill.className = "status-pill warn";
  }
}

// --- Upload Flow ---

function getSelectedWebhookMode(): WebhookMode {
  return els.webhookByoRadio.checked ? "byo" : "pool";
}

function syncWebhookModeUI(): void {
  const mode = getSelectedWebhookMode();
  els.byoWebhookRow.classList.toggle("hidden", mode !== "byo");
}

function updateSelectedFileLabel(): void {
  const file = els.fileInput.files?.[0];
  if (!file) {
    els.selectedFileInfo.textContent =
      "Chưa chọn tệp nào — chọn tệp từ máy hoặc kéo thả vào đây.";
    return;
  }
  const preset = parseChunkPreset(els.chunkSizeSelect.value) ?? {
    mode: "random" as ChunkMode,
    minBytes: appConfig.defaultMinChunkSizeBytes,
    maxBytes: appConfig.defaultChunkSizeBytes,
  };
  const mime = inferMimeType(file);
  if (preset.mode === "random") {
    const minChunks = computeTotalChunks(file.size, preset.maxBytes);
    const maxChunks = computeTotalChunks(file.size, preset.minBytes);
    const chunkRange = minChunks === maxChunks ? `${minChunks}` : `${minChunks}–${maxChunks}`;
    els.selectedFileInfo.textContent =
      `${file.name} · ${formatBytes(file.size)} · ${mime} · Random ${formatBytes(preset.minBytes)}–${formatBytes(preset.maxBytes)} (~${chunkRange} chunks)`;
  } else {
    const totalChunks = computeTotalChunks(file.size, preset.maxBytes);
    els.selectedFileInfo.textContent = `${file.name} · ${formatBytes(file.size)} · ${mime} · ${totalChunks} chunk${totalChunks > 1 ? "s" : ""}`;
  }
}

async function handleUpload(): Promise<void> {
  if (isUploading) return;

  const file = els.fileInput.files?.[0];
  if (!file) {
    setUploadError("Vui lòng chọn tệp trước khi tải lên.");
    return;
  }

  const webhookMode = getSelectedWebhookMode();
  const byoUrl = els.byoWebhookInput.value.trim();
  if (webhookMode === "byo") {
    if (!byoUrl) {
      setUploadError("Vui lòng nhập Discord Webhook URL cho chế độ BYO.");
      return;
    }
    try {
      const parsed = new URL(byoUrl);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Invalid protocol");
      }
    } catch {
      setUploadError("Webhook URL không hợp lệ.");
      return;
    }
  }

  const preset = parseChunkPreset(els.chunkSizeSelect.value);
  if (!preset || preset.maxBytes > appConfig.maxChunkSizeBytes) {
    setUploadError(`Kích thước chunk vượt quá giới hạn (${formatBytes(appConfig.maxChunkSizeBytes)}).`);
    return;
  }

  isUploading = true;
  els.uploadBtn.disabled = true;
  setUploadError("");
  els.shareResultBox.classList.add("hidden");
  els.uploadProgress.classList.remove("hidden");
  els.uploadProgressBar.style.width = "0%";
  els.uploadProgressPct.textContent = "0%";
  els.uploadProgressLabel.textContent = "Sinh khóa AES-256-GCM cục bộ & lập lịch chunk…";
  els.uploadProgressDetail.textContent = "";

  try {
    const plannedChunks =
      preset.mode === "random"
        ? planRandomChunks(file.size, preset.minBytes, preset.maxBytes)
        : planFixedChunks(file.size, preset.maxBytes);
    const totalChunks = plannedChunks.length;
    const mimeType = inferMimeType(file);

    // Zero-knowledge: masterKey stays STRICTLY in browser memory / #k= fragment / localStorage
    const masterKey = generateMasterKey();
    const keyBase64Url = encodeBase64Url(masterKey);
    const noncePrefix = generateNoncePrefix();
    const noncePrefixBase64Url = encodeBase64Url(noncePrefix);

    const initBody: FileInitRequest = {
      name: file.name,
      mimeType,
      size: file.size,
      chunkSize: preset.maxBytes,
      totalChunks,
      noncePrefix: noncePrefixBase64Url,
      webhookMode,
      chunkMode: preset.mode,
      ...(webhookMode === "byo" ? { webhookUrl: byoUrl } : {}),
    };

    const initRes = await fetch("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(initBody),
    });

    if (!initRes.ok) {
      throw new Error(`Khởi tạo upload thất bại: ${await parseErrorMessage(initRes)}`);
    }

    const initData = (await initRes.json()) as FileInitResponse;
    const { fileId } = initData;
    const fileKey = await deriveFileKey(masterKey, fileId);

    for (const planned of plannedChunks) {
      const { chunkIndex, offset: start, plaintextSize } = planned;
      const end = start + plaintextSize;

      els.uploadProgressLabel.textContent =
        `Đang mã hóa & tải chunk ${chunkIndex + 1}/${totalChunks} (${formatBytes(plaintextSize)})…`;

      const sliceBuffer = await file.slice(start, end).arrayBuffer();
      const plaintext = new Uint8Array(sliceBuffer);
      const ciphertext = await encryptChunk(fileKey, plaintext, {
        fileId,
        noncePrefix,
        chunkIndex,
        totalChunks,
        isFinal: chunkIndex === totalChunks - 1,
        chunkByteOffset: start,
        plaintextSize,
      });

      const chunkRes = await fetch(
        `/api/files/${encodeURIComponent(fileId)}/chunks/${chunkIndex}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Plaintext-Size": String(plaintext.byteLength),
          },
          body: ciphertext as Uint8Array<ArrayBuffer>,
        }
      );

      if (!chunkRes.ok) {
        throw new Error(
          `Upload chunk #${chunkIndex} thất bại: ${await parseErrorMessage(chunkRes)}`
        );
      }

      const chunkMeta = (await chunkRes.json()) as ChunkUploadResponse;
      const pct = Math.round(((chunkIndex + 1) / totalChunks) * 100);
      els.uploadProgressBar.style.width = `${pct}%`;
      els.uploadProgressPct.textContent = `${pct}%`;
      els.uploadProgressDetail.textContent =
        `chunk #${chunkMeta.chunkIndex} → webhook[${chunkMeta.webhookIndex}] · ` +
        `msg ${chunkMeta.messageId} · cipher ${formatBytes(chunkMeta.ciphertextSize)}`;
    }

    els.uploadProgressLabel.textContent = "Đang xác nhận hoàn tất tệp…";
    const completeRes = await fetch(`/api/files/${encodeURIComponent(fileId)}/complete`, {
      method: "POST",
    });

    if (!completeRes.ok) {
      throw new Error(`Hoàn tất tệp thất bại: ${await parseErrorMessage(completeRes)}`);
    }

    // Store key locally for this browser so File List actions work seamlessly
    saveStoredKey(fileId, keyBase64Url);
    lastUploadedTarget = { fileId, keyBase64Url };

    const shareUrl = buildShareLink(fileId, keyBase64Url);
    els.shareLinkInput.value = shareUrl;
    els.shareResultBox.classList.remove("hidden");
    els.uploadProgressLabel.textContent = `Hoàn tất ${totalChunks}/${totalChunks} chunks!`;
    els.uploadProgressPct.textContent = "100%";
    els.uploadProgressBar.style.width = "100%";

    await loadFileList();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setUploadError(message, "error");
    els.uploadProgressLabel.textContent = "Tải lên thất bại";
  } finally {
    isUploading = false;
    els.uploadBtn.disabled = false;
  }
}

// --- File List ---

async function loadFileList(): Promise<void> {
  try {
    const res = await fetch("/api/files", { cache: "no-store" });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res));
    }
    const data = (await res.json()) as { files: FileMetadata[] };
    renderFileList(data.files);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    els.fileList.textContent = "";
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = `Không thể tải danh sách tệp: ${msg}`;
    els.fileList.appendChild(empty);
  }
}

function renderFileList(files: FileMetadata[]): void {
  els.fileList.textContent = "";
  const storedKeys = loadStoredKeys();

  if (files.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Chưa có tệp nào. Tải lên một tệp ở trên để bắt đầu thử nghiệm.";
    els.fileList.appendChild(empty);
    return;
  }

  for (const file of files) {
    const localKey = storedKeys[file.id] ?? null;

    const row = document.createElement("div");
    row.className = "file-row";
    row.dataset.testid = `file-row-${file.id}`;

    const main = document.createElement("div");
    main.className = "file-row-main";

    const nameRow = document.createElement("div");
    nameRow.className = "file-row-name";

    const nameSpan = document.createElement("span");
    nameSpan.textContent = file.name;
    nameRow.appendChild(nameSpan);

    const statusBadge = document.createElement("span");
    statusBadge.className = file.status === "ready" ? "badge badge-success" : "badge badge-warn";
    statusBadge.textContent = file.status;
    nameRow.appendChild(statusBadge);

    const modeBadge = document.createElement("span");
    modeBadge.className = "badge";
    modeBadge.textContent = file.webhookMode.toUpperCase();
    nameRow.appendChild(modeBadge);

    if (localKey) {
      const keyBadge = document.createElement("span");
      keyBadge.className = "badge badge-info";
      keyBadge.textContent = "Có key cục bộ";
      nameRow.appendChild(keyBadge);
    }

    const meta = document.createElement("div");
    meta.className = "file-row-meta";
    meta.textContent =
      `${formatBytes(file.size)} · ${file.totalChunks} chunk${file.totalChunks > 1 ? "s" : ""} ` +
      `(${formatBytes(file.chunkSize)}/chunk) · ${file.mimeType} · ${formatDateTime(file.createdAt)}`;

    main.append(nameRow, meta);

    const actions = document.createElement("div");
    actions.className = "file-row-actions";

    const viewBtn = document.createElement("button");
    viewBtn.type = "button";
    viewBtn.className = "btn btn-primary btn-sm";
    viewBtn.textContent = "Xem / Stream";
    viewBtn.dataset.testid = `view-file-${file.id}`;
    viewBtn.disabled = file.status !== "ready";
    viewBtn.addEventListener("click", () => {
      navigateToView(file.id, localKey);
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-secondary btn-sm";
    copyBtn.textContent = "Copy link";
    copyBtn.dataset.testid = `copy-link-${file.id}`;
    copyBtn.addEventListener("click", async () => {
      const link = localKey
        ? buildShareLink(file.id, localKey)
        : `${window.location.origin}/view/${encodeURIComponent(file.id)}`;
      const ok = await copyTextToClipboard(link);
      const original = copyBtn.textContent;
      copyBtn.textContent = ok ? "Đã copy!" : "Copy lỗi";
      window.setTimeout(() => {
        copyBtn.textContent = original;
      }, 1500);
    });

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "btn btn-danger btn-sm";
    deleteBtn.textContent = "Xóa";
    deleteBtn.dataset.testid = `delete-file-${file.id}`;
    deleteBtn.addEventListener("click", async () => {
      deleteBtn.disabled = true;
      deleteBtn.textContent = "Đang xóa…";
      try {
        const res = await fetch(`/api/files/${encodeURIComponent(file.id)}`, {
          method: "DELETE",
        });
        if (!res.ok) {
          throw new Error(await parseErrorMessage(res));
        }
        const deleted = (await res.json()) as DeleteFileResponse;
        removeStoredKey(file.id);
        await unregisterFileForStreaming(file.id);
        if (deleted.failedMessages > 0) {
          setUploadError(
            `Đã xóa tệp cục bộ (${deleted.deletedMessages} tin nhắn Discord đã xóa, ${deleted.failedMessages} lỗi).`,
            "info"
          );
        }
        await loadFileList();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setUploadError(`Xóa tệp thất bại: ${msg}`, "error");
        deleteBtn.disabled = false;
        deleteBtn.textContent = "Xóa";
      }
    });

    actions.append(viewBtn, copyBtn, deleteBtn);
    row.append(main, actions);
    els.fileList.appendChild(row);
  }
}

// --- Viewer & Streaming ---

function teardownViewer(): void {
  if (!currentViewer) return;

  if (currentViewer.unsubscribeChunkEvents) {
    currentViewer.unsubscribeChunkEvents();
    currentViewer.unsubscribeChunkEvents = null;
  }

  // Stop active media elements cleanly to abort open HTTP 206 streams
  const activeVideo = els.mediaStage.querySelector("video");
  if (activeVideo) {
    activeVideo.pause();
    activeVideo.removeAttribute("src");
    activeVideo.load();
  }
  const activeAudio = els.mediaStage.querySelector("audio");
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.removeAttribute("src");
    activeAudio.load();
  }

  els.mediaStage.textContent = "";
  els.manualKeyBox.classList.add("hidden");
  els.downloadProgress.classList.add("hidden");
  setViewerStatus("");
  currentViewer = null;
}

function renderMediaPreview(file: FileMetadata): void {
  els.mediaStage.textContent = "";
  const streamUrl = getStreamUrl(file.id);
  const mime = (file.mimeType || "").toLowerCase();

  if (mime.startsWith("video/")) {
    const video = document.createElement("video");
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.dataset.testid = "viewer-video";
    video.src = streamUrl;
    video.addEventListener("error", () => {
      setViewerStatus(
        "Không thể phát video — kiểm tra lại khóa giải mã hoặc định dạng codec.",
        "error"
      );
    });
    els.mediaStage.appendChild(video);
    return;
  }

  if (mime.startsWith("audio/")) {
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.preload = "metadata";
    audio.dataset.testid = "viewer-audio";
    audio.src = streamUrl;
    audio.addEventListener("error", () => {
      setViewerStatus(
        "Không thể phát âm thanh — kiểm tra lại khóa giải mã.",
        "error"
      );
    });
    els.mediaStage.appendChild(audio);
    return;
  }

  const safeInlineImages = new Set([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/avif",
  ]);
  if (safeInlineImages.has(mime)) {
    const img = document.createElement("img");
    img.alt = file.name;
    img.dataset.testid = "viewer-image";
    img.src = streamUrl;
    img.addEventListener("error", () => {
      setViewerStatus(
        "Không thể giải mã hình ảnh — khóa không đúng hoặc dữ liệu đã bị thay đổi.",
        "error"
      );
    });
    els.mediaStage.appendChild(img);
    return;
  }

  const card = document.createElement("div");
  card.className = "media-generic-card";

  const title = document.createElement("strong");
  title.textContent = `Tệp ${file.mimeType || "application/octet-stream"} đã sẵn sàng giải mã`;

  const desc = document.createElement("p");
  desc.textContent =
    "Định dạng này không phát trực tiếp trên trình duyệt. Nhấn \"Tải xuống (Giải mã)\" để tải và xác thực toàn bộ các chunk AES-256-GCM.";

  card.append(title, desc);
  els.mediaStage.appendChild(card);
}

async function activateViewerKey(
  file: FileMetadata,
  chunkSizes: number[],
  keyBase64Url: string
): Promise<void> {
  if (!isValidKeyBase64Url(keyBase64Url)) {
    setViewerStatus("Khóa giải mã không hợp lệ (cần đúng 32 byte Base64URL).", "error");
    els.manualKeyBox.classList.remove("hidden");
    return;
  }

  if (!currentViewer || currentViewer.fileId !== file.id) {
    return;
  }

  currentViewer.keyBase64Url = keyBase64Url;
  els.manualKeyBox.classList.add("hidden");
  els.downloadBtn.disabled = false;
  els.viewerCopyLinkBtn.disabled = false;
  setViewerStatus("Đang nạp khóa vào Service Worker…", "info");

  try {
    await registerFileForStreaming(file, chunkSizes, keyBase64Url);
    els.swStatusPill.textContent = "SW: Active";
    els.swStatusPill.className = "status-pill ok";

    // Guard against navigation away while awaiting SW ack
    if (!currentViewer || currentViewer.fileId !== file.id) {
      return;
    }

    setViewerStatus(
      "Service Worker đã sẵn sàng giải mã on-the-fly qua HTTP 206 Range.",
      "success"
    );
    renderMediaPreview(file);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setViewerStatus(`Lỗi khởi tạo Service Worker streaming: ${msg}`, "error");
  }
}

async function openViewerPage(fileId: string): Promise<void> {
  teardownViewer();

  els.homeSection.classList.add("hidden");
  els.viewerSection.classList.remove("hidden");
  els.viewerFilename.textContent = "Đang tải metadata…";
  els.viewerMeta.textContent = `fileId: ${fileId}`;
  els.downloadBtn.disabled = true;
  els.viewerCopyLinkBtn.disabled = true;
  els.manualKeyInput.value = "";

  const state: ViewerState = {
    fileId,
    file: null,
    chunkSizes: [],
    keyBase64Url: null,
    chunksFetched: 0,
    resignedCount: 0,
    unsubscribeChunkEvents: null,
  };
  currentViewer = state;
  resetTelemetry(0);

  state.unsubscribeChunkEvents = onChunkFetched((ev) => {
    recordChunkTelemetry(ev);
  });

  try {
    const res = await fetch(`/api/files/${encodeURIComponent(fileId)}`, {
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error(await parseErrorMessage(res));
    }

    const detail = (await res.json()) as FileDetailResponse;
    if (!currentViewer || currentViewer.fileId !== fileId) {
      return;
    }

    const { file, chunks } = detail;
    const sortedChunks = [...chunks].sort((a, b) => a.chunkIndex - b.chunkIndex);
    const chunkSizes = sortedChunks.map((ch) => ch.plaintextSize);
    state.file = file;
    state.chunkSizes = chunkSizes;
    const minChunk = chunkSizes.length > 0 ? Math.min(...chunkSizes) : file.chunkSize;
    const maxChunk = chunkSizes.length > 0 ? Math.max(...chunkSizes) : file.chunkSize;
    const chunkDesc =
      minChunk === maxChunk
        ? `${file.totalChunks} chunks × ${formatBytes(maxChunk)}`
        : `${file.totalChunks} chunks (${formatBytes(minChunk)}–${formatBytes(maxChunk)})`;
    els.viewerFilename.textContent = file.name;
    els.viewerMeta.textContent =
      `id: ${file.id} · ${formatBytes(file.size)} · ${file.mimeType} · ` +
      `${chunkDesc} · ${file.webhookMode.toUpperCase()}`;
    els.viewerModeBadge.textContent = `AES-256-GCM · ${file.status.toUpperCase()}`;
    els.totalChunksCount.textContent = String(file.totalChunks);

    if (file.status !== "ready") {
      setViewerStatus("Tệp chưa hoàn tất quá trình tải lên.", "error");
      return;
    }

    const keyFromHash = extractKeyFromInputOrHash(window.location.hash);
    const keyFromStorage = getStoredKey(fileId);
    const resolvedKey = keyFromHash ?? keyFromStorage;

    if (!resolvedKey) {
      setViewerStatus("Cần khóa giải mã để stream hoặc tải tệp.", "info");
      els.manualKeyBox.classList.remove("hidden");
      return;
    }

    await activateViewerKey(file, chunkSizes, resolvedKey);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    els.viewerFilename.textContent = "Không tìm thấy tệp";
    setViewerStatus(`Lỗi tải thông tin tệp: ${msg}`, "error");
  }
}

async function handleDownloadDecrypted(): Promise<void> {
  if (!currentViewer?.file || !currentViewer.keyBase64Url) {
    setViewerStatus("Chưa có khóa giải mã hợp lệ.", "error");
    return;
  }

  const { file, chunkSizes, keyBase64Url } = currentViewer;
  els.downloadBtn.disabled = true;
  els.downloadProgress.classList.remove("hidden");
  els.downloadProgressBar.style.width = "0%";
  els.downloadProgressPct.textContent = "0%";
  els.downloadProgressLabel.textContent = `Đang tải & giải mã 0/${file.totalChunks} chunks…`;

  try {
    const blob = await downloadDecryptedFile(
      file,
      chunkSizes,
      keyBase64Url,
      (done, total) => {
        const pct = Math.round((done / total) * 100);
        els.downloadProgressBar.style.width = `${pct}%`;
        els.downloadProgressPct.textContent = `${pct}%`;
        els.downloadProgressLabel.textContent = `Đang tải & giải mã ${done}/${total} chunks…`;
      },
      (ev) => {
        recordChunkTelemetry(ev);
      }
    );

    triggerBlobDownload(blob, file.name);
    els.downloadProgressLabel.textContent = `Đã giải mã & tải xuống ${file.name} (${formatBytes(blob.size)})`;
    setViewerStatus("Giải mã toàn vẹn AES-256-GCM thành công.", "success");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setViewerStatus(`Giải mã / tải xuống thất bại: ${msg}`, "error");
  } finally {
    els.downloadBtn.disabled = false;
  }
}

// --- Client-side SPA Router ---

function parseRoute(pathname: string): { page: "home" } | { page: "view"; fileId: string } {
  const match = /^\/view\/([^/]+)\/?$/.exec(pathname);
  if (match) {
    return { page: "view", fileId: decodeURIComponent(match[1]!) };
  }
  return { page: "home" };
}

function showHomePage(): void {
  teardownViewer();
  els.viewerSection.classList.add("hidden");
  els.homeSection.classList.remove("hidden");
  void loadFileList();
}

function navigateToHome(): void {
  if (window.location.pathname !== "/" || window.location.hash !== "") {
    window.history.pushState({}, "", "/");
  }
  showHomePage();
}

function navigateToView(fileId: string, keyBase64Url: string | null): void {
  const target = keyBase64Url
    ? `/view/${encodeURIComponent(fileId)}#k=${keyBase64Url}`
    : `/view/${encodeURIComponent(fileId)}`;
  window.history.pushState({}, "", target);
  void openViewerPage(fileId);
}

function syncRouteFromLocation(): void {
  const route = parseRoute(window.location.pathname);
  if (route.page === "view") {
    void openViewerPage(route.fileId);
  } else {
    showHomePage();
  }
}

// --- Event wiring ---

function bindEvents(): void {
  els.brandHomeLink.addEventListener("click", (e) => {
    e.preventDefault();
    navigateToHome();
  });

  els.webhookPoolRadio.addEventListener("change", syncWebhookModeUI);
  els.webhookByoRadio.addEventListener("change", syncWebhookModeUI);

  els.chunkSizeSelect.addEventListener("change", updateSelectedFileLabel);
  els.fileInput.addEventListener("change", () => {
    setUploadError("");
    updateSelectedFileLabel();
  });

  // Drag & drop support on dropzone
  els.uploadDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    els.uploadDropzone.classList.add("drag-over");
  });
  els.uploadDropzone.addEventListener("dragleave", () => {
    els.uploadDropzone.classList.remove("drag-over");
  });
  els.uploadDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    els.uploadDropzone.classList.remove("drag-over");
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      els.fileInput.files = files;
      setUploadError("");
      updateSelectedFileLabel();
    }
  });

  els.uploadBtn.addEventListener("click", () => {
    void handleUpload();
  });

  els.copyShareLinkBtn.addEventListener("click", async () => {
    const val = els.shareLinkInput.value;
    if (!val) return;
    const ok = await copyTextToClipboard(val);
    const orig = els.copyShareLinkBtn.textContent;
    els.copyShareLinkBtn.textContent = ok ? "Đã copy!" : "Copy lỗi";
    window.setTimeout(() => {
      els.copyShareLinkBtn.textContent = orig;
    }, 1500);
  });

  els.openViewBtn.addEventListener("click", () => {
    if (lastUploadedTarget) {
      navigateToView(lastUploadedTarget.fileId, lastUploadedTarget.keyBase64Url);
    }
  });

  els.refreshFilesBtn.addEventListener("click", () => {
    void loadFileList();
  });

  els.backHomeBtn.addEventListener("click", () => {
    navigateToHome();
  });

  els.viewerCopyLinkBtn.addEventListener("click", async () => {
    if (!currentViewer?.file || !currentViewer.keyBase64Url) return;
    const url = buildShareLink(currentViewer.file.id, currentViewer.keyBase64Url);
    const ok = await copyTextToClipboard(url);
    const orig = els.viewerCopyLinkBtn.textContent;
    els.viewerCopyLinkBtn.textContent = ok ? "Đã copy!" : "Copy lỗi";
    window.setTimeout(() => {
      els.viewerCopyLinkBtn.textContent = orig;
    }, 1500);
  });

  els.downloadBtn.addEventListener("click", () => {
    void handleDownloadDecrypted();
  });

  els.unlockBtn.addEventListener("click", () => {
    if (!currentViewer?.file) return;
    const extracted = extractKeyFromInputOrHash(els.manualKeyInput.value);
    if (!extracted) {
      setViewerStatus("Vui lòng dán khóa giải mã.", "error");
      return;
    }
    void activateViewerKey(currentViewer.file, currentViewer.chunkSizes, extracted);
  });

  els.manualKeyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      els.unlockBtn.click();
    }
  });

  els.clearTelemetryBtn.addEventListener("click", () => {
    resetTelemetry(currentViewer?.file?.totalChunks ?? 0);
  });

  window.addEventListener("popstate", () => {
    syncRouteFromLocation();
  });
}

// --- Boot ---

bindEvents();
syncWebhookModeUI();
void initServiceWorker();
void loadPublicConfig();
syncRouteFromLocation();
