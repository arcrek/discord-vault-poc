import {
  buildChunkOffsets,
  decodeBase64Url,
  decryptChunk,
  deriveFileKey,
} from "../shared/crypto";
import type {
  FileMetadata,
  StreamChunkEvent,
  StreamRegistrationPayload,
} from "../shared/types";

interface LocalRegistration {
  file: FileMetadata;
  chunkSizes: number[];
  keyBase64Url: string;
}

const localRegistrations = new Map<string, LocalRegistration>();
const chunkListeners = new Set<(ev: StreamChunkEvent) => void>();
let swMessageListenerBound = false;
let swInitPromise: Promise<ServiceWorker> | null = null;

function bindSwMessageListener(): void {
  if (swMessageListenerBound || !("serviceWorker" in navigator)) {
    return;
  }
  swMessageListenerBound = true;

  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as
      | StreamChunkEvent
      | { type?: string; fileId?: string }
      | null
      | undefined;

    if (!data || typeof data !== "object") {
      return;
    }

    if (data.type === "CHUNK_FETCHED") {
      const chunkEvent = data as StreamChunkEvent;
      for (const listener of chunkListeners) {
        try {
          listener(chunkEvent);
        } catch {
          // Keep other listeners running
        }
      }
      return;
    }

    if (data.type === "REQUEST_FILE_KEY" && typeof data.fileId === "string") {
      const replyPort = event.ports[0];
      if (!replyPort) {
        return;
      }
      const entry = localRegistrations.get(data.fileId);
      if (entry) {
        replyPort.postMessage({
          ok: true,
          file: entry.file,
          chunkSizes: entry.chunkSizes,
          keyBase64Url: entry.keyBase64Url,
        });
      } else {
        replyPort.postMessage({ ok: false });
      }
    }
  });
}

async function waitForController(registration: ServiceWorkerRegistration): Promise<ServiceWorker> {
  if (navigator.serviceWorker.controller) {
    return navigator.serviceWorker.controller;
  }

  return new Promise<ServiceWorker>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      const fallback = navigator.serviceWorker.controller ?? registration.active;
      if (fallback) {
        resolve(fallback);
      } else {
        reject(new Error("Service Worker failed to take control of page"));
      }
    }, 5000);

    const onControllerChange = () => {
      if (navigator.serviceWorker.controller) {
        window.clearTimeout(timeout);
        navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
        resolve(navigator.serviceWorker.controller);
      }
    };

    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    // Re-check immediately in case clients.claim() raced right before listener attachment
    if (navigator.serviceWorker.controller) {
      window.clearTimeout(timeout);
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      resolve(navigator.serviceWorker.controller);
    }
  });
}

export async function ensureServiceWorkerReady(): Promise<ServiceWorker> {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Trình duyệt không hỗ trợ Service Worker (cần HTTPS hoặc localhost).");
  }

  bindSwMessageListener();

  if (navigator.serviceWorker.controller) {
    return navigator.serviceWorker.controller;
  }

  if (!swInitPromise) {
    swInitPromise = (async () => {
      const registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
      });
      await navigator.serviceWorker.ready;
      return waitForController(registration);
    })().catch((err) => {
      swInitPromise = null;
      throw err;
    });
  }

  return swInitPromise;
}

function sendSwMessageWithAck<T>(
  worker: ServiceWorker,
  payload: unknown,
  timeoutMs = 5000
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const channel = new MessageChannel();
    const timeout = window.setTimeout(() => {
      reject(new Error("Service Worker message timed out"));
    }, timeoutMs);

    channel.port1.onmessage = (event: MessageEvent) => {
      window.clearTimeout(timeout);
      resolve(event.data as T);
    };

    worker.postMessage(payload, [channel.port2]);
  });
}

export async function registerFileForStreaming(
  file: FileMetadata,
  chunkSizes: number[],
  keyBase64Url: string
): Promise<void> {
  localRegistrations.set(file.id, { file, chunkSizes, keyBase64Url });

  const worker = await ensureServiceWorkerReady();
  const payload: StreamRegistrationPayload = {
    type: "REGISTER_FILE",
    fileId: file.id,
    keyBase64Url,
    file,
    chunkSizes,
  };

  const resp = await sendSwMessageWithAck<{ ok: boolean; error?: string }>(worker, payload);
  if (!resp.ok) {
    throw new Error(resp.error ?? "Không thể đăng ký khóa giải mã với Service Worker");
  }
}

export async function unregisterFileForStreaming(fileId: string): Promise<void> {
  localRegistrations.delete(fileId);
  if (!("serviceWorker" in navigator)) {
    return;
  }
  const worker = navigator.serviceWorker.controller;
  if (!worker) {
    return;
  }
  await sendSwMessageWithAck<{ ok: boolean }>(worker, {
    type: "UNREGISTER_FILE",
    fileId,
  }).catch(() => undefined);
}

export function onChunkFetched(cb: (ev: StreamChunkEvent) => void): () => void {
  bindSwMessageListener();
  chunkListeners.add(cb);
  return () => {
    chunkListeners.delete(cb);
  };
}

export function getStreamUrl(fileId: string, options?: { download?: boolean }): string {
  const base = `/sw-stream/${encodeURIComponent(fileId)}`;
  return options?.download ? `${base}?download=1` : base;
}

export async function downloadDecryptedFile(
  file: FileMetadata,
  chunkSizes: number[],
  keyBase64Url: string,
  onProgress?: (done: number, total: number) => void,
  onChunkEvent?: (ev: StreamChunkEvent) => void
): Promise<Blob> {
  const masterKey = decodeBase64Url(keyBase64Url);
  const fileKey = await deriveFileKey(masterKey, file.id);
  const noncePrefix = decodeBase64Url(file.noncePrefix);
  const { offsets } = buildChunkOffsets(chunkSizes);

  const decryptedParts: BlobPart[] = [];

  for (let chunkIndex = 0; chunkIndex < file.totalChunks; chunkIndex++) {
    const res = await fetch(
      `/api/files/${encodeURIComponent(file.id)}/chunks/${chunkIndex}`,
      {
        method: "GET",
        cache: "no-store",
      }
    );

    if (!res.ok) {
      throw new Error(`Tải chunk #${chunkIndex} thất bại (HTTP ${res.status})`);
    }

    const resigned = res.headers.get("X-Resigned") === "true";
    const cacheStatus = res.headers.get("X-Cache-Status") ?? "unknown";

    onChunkEvent?.({
      type: "CHUNK_FETCHED",
      fileId: file.id,
      chunkIndex,
      resigned,
      cacheStatus,
    });

    const ciphertext = new Uint8Array(await res.arrayBuffer());
    const plaintext = await decryptChunk(fileKey, ciphertext, {
      fileId: file.id,
      noncePrefix,
      chunkIndex,
      totalChunks: file.totalChunks,
      isFinal: chunkIndex === file.totalChunks - 1,
      chunkByteOffset: offsets[chunkIndex]!,
      plaintextSize: chunkSizes[chunkIndex]!,
    });

    decryptedParts.push(plaintext as Uint8Array<ArrayBuffer>);
    onProgress?.(chunkIndex + 1, file.totalChunks);
  }

  return new Blob(decryptedParts, {
    type: file.mimeType || "application/octet-stream",
  });
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 5000);
}
