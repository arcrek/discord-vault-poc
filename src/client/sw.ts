import {
  buildChunkOffsets,
  decodeBase64Url,
  decryptChunk,
  deriveFileKey,
  planChunksForVariableByteRange,
} from "../shared/crypto";
import type {
  FileMetadata,
  StreamChunkEvent,
  StreamRegistrationPayload,
} from "../shared/types";

const swSelf = self as unknown as ServiceWorkerGlobalScope;

interface RegisteredFileEntry {
  file: FileMetadata;
  fileKey: CryptoKey;
  noncePrefix: Uint8Array;
  chunkSizes: number[];
  chunkOffsets: number[];
}

interface UnregisterFilePayload {
  type: "UNREGISTER_FILE";
  fileId: string;
}

type SwIncomingMessage = StreamRegistrationPayload | UnregisterFilePayload;

const registry = new Map<string, RegisteredFileEntry>();

swSelf.addEventListener("install", () => {
  void swSelf.skipWaiting();
});

swSelf.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(swSelf.clients.claim());
});

async function registerEntry(payload: StreamRegistrationPayload): Promise<RegisteredFileEntry> {
  const masterKey = decodeBase64Url(payload.keyBase64Url);
  const fileKey = await deriveFileKey(masterKey, payload.fileId);
  const noncePrefix = decodeBase64Url(payload.file.noncePrefix);
  const { offsets } = buildChunkOffsets(payload.chunkSizes);
  const entry: RegisteredFileEntry = {
    file: payload.file,
    fileKey,
    noncePrefix,
    chunkSizes: payload.chunkSizes,
    chunkOffsets: offsets,
  };
  registry.set(payload.fileId, entry);
  return entry;
}

swSelf.addEventListener("message", (event: ExtendableMessageEvent) => {
  const data = event.data as SwIncomingMessage | null | undefined;
  if (!data || typeof data !== "object" || typeof data.type !== "string") {
    return;
  }

  const replyPort = event.ports[0];

  if (data.type === "REGISTER_FILE") {
    event.waitUntil(
      (async () => {
        try {
          await registerEntry(data);
          replyPort?.postMessage({ ok: true });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          replyPort?.postMessage({ ok: false, error: message });
        }
      })()
    );
    return;
  }

  if (data.type === "UNREGISTER_FILE") {
    registry.delete(data.fileId);
    replyPort?.postMessage({ ok: true });
  }
});

async function broadcastChunkEvent(ev: StreamChunkEvent): Promise<void> {
  const clients = await swSelf.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const client of clients) {
    client.postMessage(ev);
  }
}

async function requestKeyFromClients(fileId: string): Promise<RegisteredFileEntry | null> {
  const clients = await swSelf.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  for (const client of clients) {
    const entry = await new Promise<RegisteredFileEntry | null>((resolve) => {
      const channel = new MessageChannel();
      const timeout = setTimeout(() => resolve(null), 1500);

      channel.port1.onmessage = async (msgEvent: MessageEvent) => {
        clearTimeout(timeout);
        const resp = msgEvent.data as
          | { ok?: boolean; file?: FileMetadata; chunkSizes?: number[]; keyBase64Url?: string }
          | null
          | undefined;
        if (resp?.ok && resp.file && resp.chunkSizes && resp.keyBase64Url) {
          try {
            const registered = await registerEntry({
              type: "REGISTER_FILE",
              fileId,
              file: resp.file,
              chunkSizes: resp.chunkSizes,
              keyBase64Url: resp.keyBase64Url,
            });
            resolve(registered);
            return;
          } catch {
            resolve(null);
            return;
          }
        }
        resolve(null);
      };

      client.postMessage({ type: "REQUEST_FILE_KEY", fileId }, [channel.port2]);
    });

    if (entry) {
      return entry;
    }
  }

  return null;
}

interface ParsedRange {
  start: number;
  end: number;
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
  chunkSizes: number[]
): ParsedRange | null {
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    return null;
  }

  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) {
    return null;
  }

  const dashIdx = spec.indexOf("-");
  if (dashIdx === -1) {
    return null;
  }

  const startPart = spec.slice(0, dashIdx).trim();
  const endPart = spec.slice(dashIdx + 1).trim();

  if (totalSize === 0) {
    return null;
  }

  // Suffix range: bytes=-<suffixLength>
  if (startPart === "") {
    if (!/^\d+$/.test(endPart)) {
      return null;
    }
    const suffixLength = Number.parseInt(endPart, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startPart)) {
    return null;
  }
  const start = Number.parseInt(startPart, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return null;
  }

  // Open-ended range: bytes=<start>-
  // Cap the 206 window to the end of the variable-size chunk containing `start` so video/audio
  // initial loads and seeks fetch ONLY the single chunk needed instead of eagerly
  // streaming all remaining chunks.
  if (endPart === "") {
    const startPlan = planChunksForVariableByteRange(chunkSizes, start, start)[0]!;
    const chunkEnd = startPlan.chunkStartOffset + startPlan.chunkPlaintextSize - 1;
    const end = Math.min(totalSize - 1, chunkEnd);
    return { start, end };
  }

  if (!/^\d+$/.test(endPart)) {
    return null;
  }
  const requestedEnd = Number.parseInt(endPart, 10);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return null;
  }
  const end = Math.min(totalSize - 1, requestedEnd);
  return { start, end };
}

class ChunkFetchError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ChunkFetchError";
    this.status = status;
  }
}

class ChunkDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChunkDecryptError";
  }
}

async function fetchAndDecryptChunk(
  entry: RegisteredFileEntry,
  chunkIndex: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  const url = `/api/files/${encodeURIComponent(entry.file.id)}/chunks/${chunkIndex}`;
  const res = await fetch(url, {
    method: "GET",
    cache: "no-store",
    signal,
  });

  if (!res.ok) {
    throw new ChunkFetchError(
      `Failed to fetch chunk ${chunkIndex} (HTTP ${res.status})`,
      res.status
    );
  }

  const resigned = res.headers.get("X-Resigned") === "true";
  const cacheStatus = res.headers.get("X-Cache-Status") ?? "unknown";
  const ciphertext = new Uint8Array(await res.arrayBuffer());

  void broadcastChunkEvent({
    type: "CHUNK_FETCHED",
    fileId: entry.file.id,
    chunkIndex,
    resigned,
    cacheStatus,
  });

  try {
    return await decryptChunk(entry.fileKey, ciphertext, {
      fileId: entry.file.id,
      noncePrefix: entry.noncePrefix,
      chunkIndex,
      totalChunks: entry.file.totalChunks,
      isFinal: chunkIndex === entry.file.totalChunks - 1,
      chunkByteOffset: entry.chunkOffsets[chunkIndex]!,
      plaintextSize: entry.chunkSizes[chunkIndex]!,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ChunkDecryptError(
      `Decryption failed for chunk ${chunkIndex}: ${detail}`
    );
  }
}

function buildContentDisposition(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encodedUtf8 = encodeURIComponent(filename);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

const SAFE_INLINE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);
const SAFE_MEDIA_SYNTAX = /^(video|audio)\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

function resolveSafeContentType(rawMime: string, isDownload: boolean): { contentType: string; forceAttachment: boolean } {
  if (isDownload) {
    return { contentType: "application/octet-stream", forceAttachment: true };
  }
  const normalized = (rawMime || "").trim().toLowerCase();
  if (SAFE_INLINE_IMAGE_MIMES.has(normalized) || SAFE_MEDIA_SYNTAX.test(normalized)) {
    return { contentType: normalized, forceAttachment: false };
  }
  return { contentType: "application/octet-stream", forceAttachment: true };
}

function buildBaseHeaders(file: FileMetadata, isDownload: boolean): Headers {
  const { contentType, forceAttachment } = resolveSafeContentType(file.mimeType, isDownload);
  const headers = new Headers({
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  });
  if (forceAttachment) {
    headers.set("Content-Disposition", buildContentDisposition(file.name));
  }
  return headers;
}

async function handleStreamRequest(request: Request, fileId: string, isDownload: boolean): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", Allow: "GET, HEAD" },
    });
  }

  let entry = registry.get(fileId);
  if (!entry) {
    entry = (await requestKeyFromClients(fileId)) ?? undefined;
  }

  if (!entry) {
    return new Response(
      JSON.stringify({ error: "Encryption key is not registered in Service Worker" }),
      {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      }
    );
  }

  const { file } = entry;
  const rangeHeader = request.headers.get("Range");

  if (request.method === "HEAD") {
    const headers = buildBaseHeaders(file, isDownload);
    headers.set("Content-Length", String(file.size));
    return new Response(null, { status: 200, headers });
  }

  // HTTP 206 Partial Content flow
  if (rangeHeader !== null) {
    const parsed = parseSingleByteRange(rangeHeader, file.size, entry.chunkSizes);
    if (!parsed) {
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${file.size}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
        },
      });
    }

    const plans = planChunksForVariableByteRange(entry.chunkSizes, parsed.start, parsed.end);
    const contentLength = parsed.end - parsed.start + 1;
    const abortController = new AbortController();

    // Fetch & decrypt the first planned chunk eagerly so auth/key errors return a
    // clean HTTP status (403/502) instead of truncating a 206 response mid-stream.
    let firstSlice: Uint8Array;
    try {
      const firstPlan = plans[0]!;
      const plain = await fetchAndDecryptChunk(entry, firstPlan.chunkIndex, abortController.signal);
      firstSlice = plain.subarray(firstPlan.sliceStartInChunk, firstPlan.sliceEndInChunk);
    } catch (err) {
      if (err instanceof ChunkDecryptError) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 403,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      const status = err instanceof ChunkFetchError ? err.status : 502;
      const message = err instanceof Error ? err.message : String(err);
      return new Response(JSON.stringify({ error: message }), {
        status,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    const activeEntry = entry;
    let planIdx = 0;

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (planIdx >= plans.length) {
          controller.close();
          return;
        }
        try {
          if (planIdx === 0) {
            planIdx++;
            controller.enqueue(firstSlice);
            if (planIdx >= plans.length) {
              controller.close();
            }
            return;
          }
          const plan = plans[planIdx++]!;
          const plain = await fetchAndDecryptChunk(
            activeEntry,
            plan.chunkIndex,
            abortController.signal
          );
          controller.enqueue(plain.subarray(plan.sliceStartInChunk, plan.sliceEndInChunk));
          if (planIdx >= plans.length) {
            controller.close();
          }
        } catch (err) {
          controller.error(err);
        }
      },
      cancel() {
        abortController.abort();
      },
    });

    const headers = buildBaseHeaders(file, isDownload);
    headers.set("Content-Length", String(contentLength));
    headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${file.size}`);
    return new Response(stream, { status: 206, headers });
  }

  // HTTP 200 OK full streaming flow (pull-based, one chunk at a time)
  const abortController = new AbortController();
  let firstChunkPlain: Uint8Array;
  try {
    firstChunkPlain = await fetchAndDecryptChunk(entry, 0, abortController.signal);
  } catch (err) {
    if (err instanceof ChunkDecryptError) {
      return new Response(JSON.stringify({ error: err.message }), {
        status: 403,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    const status = err instanceof ChunkFetchError ? err.status : 502;
    const message = err instanceof Error ? err.message : String(err);
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  const activeEntry = entry;
  let nextChunk = 0;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (nextChunk >= activeEntry.file.totalChunks) {
        controller.close();
        return;
      }
      try {
        if (nextChunk === 0) {
          nextChunk++;
          if (firstChunkPlain.byteLength > 0) {
            controller.enqueue(firstChunkPlain);
          }
          if (nextChunk >= activeEntry.file.totalChunks) {
            controller.close();
          }
          return;
        }
        const chunkIndex = nextChunk++;
        const plain = await fetchAndDecryptChunk(activeEntry, chunkIndex, abortController.signal);
        if (plain.byteLength > 0) {
          controller.enqueue(plain);
        }
        if (nextChunk >= activeEntry.file.totalChunks) {
          controller.close();
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      abortController.abort();
    },
  });

  const headers = buildBaseHeaders(file, isDownload);
  headers.set("Content-Length", String(file.size));
  return new Response(stream, { status: 200, headers });
}

swSelf.addEventListener("fetch", (event: FetchEvent) => {
  const url = new URL(event.request.url);
  if (url.origin !== swSelf.location.origin) {
    return;
  }

  const match = /^\/sw-stream\/([^/]+)$/.exec(url.pathname);
  if (!match) {
    return;
  }

  let fileId: string;
  try {
    fileId = decodeURIComponent(match[1]!);
  } catch {
    event.respondWith(
      new Response(JSON.stringify({ error: "Invalid file identifier encoding" }), {
        status: 400,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      })
    );
    return;
  }
  const isDownload = url.searchParams.get("download") === "1";
  event.respondWith(handleStreamRequest(event.request, fileId, isDownload));
});
