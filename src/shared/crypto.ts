export const MASTER_KEY_BYTES = 32;
export const NONCE_PREFIX_BYTES = 8;
export const NONCE_BYTES = 12;
export const GCM_TAG_BYTES = 16;
export const MAX_CHUNKS = 0xffffffff;

// Safe ceiling for standard (unboosted) Discord servers (10 MiB attachment cap minus ~512 KiB
// headroom for 16-byte AES-GCM tag + multipart/form-data headers & payload_json).
export const DISCORD_STANDARD_MAX_CHUNK_BYTES = 9_961_472; // 9.5 MiB
export const DEFAULT_RANDOM_MIN_CHUNK_BYTES = 8_388_608; // 8 MiB
export const DEFAULT_USER_QUOTA_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

export interface PlannedChunk {
  chunkIndex: number;
  offset: number;
  plaintextSize: number;
}

export interface ChunkSlicePlan {
  chunkIndex: number;
  chunkStartOffset: number;
  chunkPlaintextSize: number;
  sliceStartInChunk: number;
  sliceEndInChunk: number; // exclusive
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function computeTotalChunks(totalSize: number, chunkSize: number): number {
  if (!Number.isInteger(totalSize) || totalSize < 0) {
    throw new Error(`Invalid totalSize: ${totalSize}`);
  }
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`Invalid chunkSize: ${chunkSize}`);
  }
  return totalSize === 0 ? 1 : Math.ceil(totalSize / chunkSize);
}

export function planFixedChunks(totalSize: number, chunkSize: number): PlannedChunk[] {
  const totalChunks = computeTotalChunks(totalSize, chunkSize);
  if (totalSize === 0) {
    return [{ chunkIndex: 0, offset: 0, plaintextSize: 0 }];
  }
  const chunks: PlannedChunk[] = [];
  for (let i = 0; i < totalChunks; i++) {
    const offset = i * chunkSize;
    const plaintextSize = Math.min(chunkSize, totalSize - offset);
    chunks.push({ chunkIndex: i, offset, plaintextSize });
  }
  return chunks;
}

function defaultCryptoRandomFloat(): number {
  const arr = new Uint32Array(1);
  globalThis.crypto.getRandomValues(arr);
  return arr[0]! / 0x100000000;
}

export function randomIntInclusive(
  min: number,
  max: number,
  randomFloat: () => number = defaultCryptoRandomFloat
): number {
  if (min >= max) return min;
  const r = Math.min(0.999999999999, Math.max(0, randomFloat()));
  return min + Math.floor(r * (max - min + 1));
}

export function planRandomChunks(
  totalSize: number,
  minChunkSize: number,
  maxChunkSize: number,
  randomFloat: () => number = defaultCryptoRandomFloat
): PlannedChunk[] {
  if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
    throw new Error(`Invalid totalSize: ${totalSize}`);
  }
  if (!Number.isInteger(minChunkSize) || minChunkSize <= 0) {
    throw new Error(`Invalid minChunkSize: ${minChunkSize}`);
  }
  if (!Number.isInteger(maxChunkSize) || maxChunkSize < minChunkSize) {
    throw new Error(`Invalid maxChunkSize: ${maxChunkSize} (must be >= ${minChunkSize})`);
  }
  if (totalSize === 0) {
    return [{ chunkIndex: 0, offset: 0, plaintextSize: 0 }];
  }

  const chunks: PlannedChunk[] = [];
  let offset = 0;
  let chunkIndex = 0;

  while (offset < totalSize) {
    const remaining = totalSize - offset;
    let size: number;

    if (remaining <= maxChunkSize) {
      size = remaining;
    } else if (remaining >= 2 * minChunkSize && remaining < maxChunkSize + minChunkSize) {
      const upper = Math.min(maxChunkSize, remaining - minChunkSize);
      const lower = Math.max(minChunkSize, remaining - maxChunkSize);
      size = randomIntInclusive(lower, upper, randomFloat);
    } else {
      size = randomIntInclusive(minChunkSize, maxChunkSize, randomFloat);
    }

    chunks.push({ chunkIndex, offset, plaintextSize: size });
    offset += size;
    chunkIndex++;
  }

  return chunks;
}

export function buildChunkOffsets(chunkSizes: number[]): { offsets: number[]; totalSize: number } {
  const offsets: number[] = new Array(chunkSizes.length);
  let running = 0;
  for (let i = 0; i < chunkSizes.length; i++) {
    const sz = chunkSizes[i]!;
    if (!Number.isInteger(sz) || sz < 0) {
      throw new Error(`Invalid chunk size at index ${i}: ${sz}`);
    }
    offsets[i] = running;
    running += sz;
  }
  return { offsets, totalSize: running };
}

function findChunkIndexForOffset(offsets: number[], chunkSizes: number[], byteOffset: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = offsets[mid]!;
    const endExclusive = start + chunkSizes[mid]!;
    if (byteOffset < start) {
      hi = mid - 1;
    } else if (byteOffset >= endExclusive) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  throw new Error(`Byte offset ${byteOffset} not covered by chunk map`);
}

export function planChunksForVariableByteRange(
  chunkSizes: number[],
  rangeStart: number,
  rangeEndInclusive: number
): ChunkSlicePlan[] {
  const { offsets, totalSize } = buildChunkOffsets(chunkSizes);
  if (totalSize === 0) {
    return [];
  }
  if (rangeStart < 0 || rangeEndInclusive >= totalSize || rangeStart > rangeEndInclusive) {
    throw new Error(`Range out of bounds: ${rangeStart}-${rangeEndInclusive} for size ${totalSize}`);
  }
  const firstChunk = findChunkIndexForOffset(offsets, chunkSizes, rangeStart);
  const lastChunk = findChunkIndexForOffset(offsets, chunkSizes, rangeEndInclusive);
  const plans: ChunkSlicePlan[] = [];
  for (let i = firstChunk; i <= lastChunk; i++) {
    const chunkStartOffset = offsets[i]!;
    const chunkPlaintextSize = chunkSizes[i]!;
    const sliceStartInChunk = Math.max(0, rangeStart - chunkStartOffset);
    const sliceEndInChunk = Math.min(chunkPlaintextSize, rangeEndInclusive - chunkStartOffset + 1);
    plans.push({
      chunkIndex: i,
      chunkStartOffset,
      chunkPlaintextSize,
      sliceStartInChunk,
      sliceEndInChunk,
    });
  }
  return plans;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, idx);
  return `${idx === 0 ? value : value.toFixed(2)} ${units[idx]}`;
}

export function inferMimeTypeFromName(filename: string, fallback = "application/octet-stream"): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".mkv")) return "video/x-matroska";
  if (lower.endsWith(".ogv")) return "video/ogg";
  if (lower.endsWith(".mov")) return "video/quicktime";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".xml")) return "application/xml";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".css")) return "text/css";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "text/typescript";
  if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".log") || lower.endsWith(".csv")) {
    return "text/plain";
  }
  if (lower.endsWith(".zip")) return "application/zip";
  return fallback;
}
