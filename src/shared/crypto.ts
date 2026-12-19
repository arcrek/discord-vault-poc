export const MASTER_KEY_BYTES = 32;
export const NONCE_PREFIX_BYTES = 8;
export const NONCE_BYTES = 12;
export const GCM_TAG_BYTES = 16;
export const MAX_CHUNKS = 0xffffffff;

// Safe ceiling for standard (unboosted) Discord servers (10 MiB attachment cap minus ~512 KiB
// headroom for 16-byte AES-GCM tag + multipart/form-data headers & payload_json).
export const DISCORD_STANDARD_MAX_CHUNK_BYTES = 9_961_472; // 9.5 MiB
export const DEFAULT_RANDOM_MIN_CHUNK_BYTES = 2_097_152; // 2 MiB

const HKDF_INFO = new TextEncoder().encode("discord-vault-poc-aes256gcm-v1");
const AAD_MAGIC = new Uint8Array([0x44, 0x56, 0x32]); // "DV2"

export interface ChunkCryptoParams {
  fileId: string;
  noncePrefix: Uint8Array;
  chunkIndex: number;
  totalChunks: number;
  isFinal: boolean;
  chunkByteOffset: number;
  plaintextSize: number;
}

export interface PlannedChunk {
  chunkIndex: number;
  offset: number;
  plaintextSize: number;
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

export function generateMasterKey(): Uint8Array {
  const key = new Uint8Array(MASTER_KEY_BYTES);
  globalThis.crypto.getRandomValues(key);
  return key;
}

export function generateNoncePrefix(): Uint8Array {
  const prefix = new Uint8Array(NONCE_PREFIX_BYTES);
  globalThis.crypto.getRandomValues(prefix);
  return prefix;
}

export async function deriveFileKey(masterKey: Uint8Array, fileId: string): Promise<CryptoKey> {
  if (masterKey.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(`Invalid master key length: expected ${MASTER_KEY_BYTES} bytes, got ${masterKey.byteLength}`);
  }
  const ikm = await globalThis.crypto.subtle.importKey(
    "raw",
    masterKey.buffer.slice(masterKey.byteOffset, masterKey.byteOffset + masterKey.byteLength) as ArrayBuffer,
    "HKDF",
    false,
    ["deriveKey"]
  );
  const salt = new TextEncoder().encode(fileId);
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: HKDF_INFO,
    },
    ikm,
    {
      name: "AES-GCM",
      length: 256,
    },
    false,
    ["encrypt", "decrypt"]
  );
}

export function buildChunkNonce(noncePrefix: Uint8Array, chunkIndex: number): Uint8Array {
  if (noncePrefix.byteLength !== NONCE_PREFIX_BYTES) {
    throw new Error(`Invalid nonce prefix length: expected ${NONCE_PREFIX_BYTES}, got ${noncePrefix.byteLength}`);
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > MAX_CHUNKS) {
    throw new Error(`Invalid chunkIndex: ${chunkIndex}`);
  }
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce.set(noncePrefix, 0);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  view.setUint32(NONCE_PREFIX_BYTES, chunkIndex, false);
  return nonce;
}

export function buildChunkAad(
  fileId: string,
  chunkIndex: number,
  totalChunks: number,
  isFinal: boolean,
  chunkByteOffset: number,
  plaintextSize: number
): Uint8Array {
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > MAX_CHUNKS) {
    throw new Error(`Invalid chunkIndex: ${chunkIndex}`);
  }
  if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS) {
    throw new Error(`Invalid totalChunks: ${totalChunks}`);
  }
  if (!Number.isSafeInteger(chunkByteOffset) || chunkByteOffset < 0) {
    throw new Error(`Invalid chunkByteOffset: ${chunkByteOffset}`);
  }
  if (!Number.isInteger(plaintextSize) || plaintextSize < 0 || plaintextSize > MAX_CHUNKS) {
    throw new Error(`Invalid plaintextSize: ${plaintextSize}`);
  }
  const fileIdBytes = new TextEncoder().encode(fileId);
  // "DV2"(3) + fileId + 0x00(1) + chunkIndex(4) + totalChunks(4) + isFinal(1) + chunkByteOffset(8) + plaintextSize(4)
  const aad = new Uint8Array(AAD_MAGIC.length + fileIdBytes.length + 1 + 4 + 4 + 1 + 8 + 4);
  let offset = 0;
  aad.set(AAD_MAGIC, offset);
  offset += AAD_MAGIC.length;
  aad.set(fileIdBytes, offset);
  offset += fileIdBytes.length;
  aad[offset++] = 0x00;
  const view = new DataView(aad.buffer, aad.byteOffset, aad.byteLength);
  view.setUint32(offset, chunkIndex, false);
  offset += 4;
  view.setUint32(offset, totalChunks, false);
  offset += 4;
  aad[offset++] = isFinal ? 1 : 0;
  view.setBigUint64(offset, BigInt(chunkByteOffset), false);
  offset += 8;
  view.setUint32(offset, plaintextSize, false);
  return aad;
}

export async function encryptChunk(
  fileKey: CryptoKey,
  plaintext: Uint8Array,
  params: ChunkCryptoParams
): Promise<Uint8Array> {
  if (plaintext.byteLength !== params.plaintextSize) {
    throw new Error(
      `Plaintext length mismatch: buffer has ${plaintext.byteLength} bytes, params.plaintextSize is ${params.plaintextSize}`
    );
  }
  const nonce = buildChunkNonce(params.noncePrefix, params.chunkIndex);
  const aad = buildChunkAad(
    params.fileId,
    params.chunkIndex,
    params.totalChunks,
    params.isFinal,
    params.chunkByteOffset,
    params.plaintextSize
  );
  const plainBuf = plaintext.buffer.slice(plaintext.byteOffset, plaintext.byteOffset + plaintext.byteLength) as ArrayBuffer;
  const encrypted = await globalThis.crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce as Uint8Array<ArrayBuffer>,
      additionalData: aad as Uint8Array<ArrayBuffer>,
      tagLength: GCM_TAG_BYTES * 8,
    },
    fileKey,
    plainBuf
  );
  return new Uint8Array(encrypted);
}

export async function decryptChunk(
  fileKey: CryptoKey,
  ciphertext: Uint8Array,
  params: ChunkCryptoParams
): Promise<Uint8Array> {
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new Error("Ciphertext shorter than AES-GCM authentication tag");
  }
  const nonce = buildChunkNonce(params.noncePrefix, params.chunkIndex);
  const aad = buildChunkAad(
    params.fileId,
    params.chunkIndex,
    params.totalChunks,
    params.isFinal,
    params.chunkByteOffset,
    params.plaintextSize
  );
  const cipherBuf = ciphertext.buffer.slice(ciphertext.byteOffset, ciphertext.byteOffset + ciphertext.byteLength) as ArrayBuffer;
  const decrypted = await globalThis.crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: nonce as Uint8Array<ArrayBuffer>,
      additionalData: aad as Uint8Array<ArrayBuffer>,
      tagLength: GCM_TAG_BYTES * 8,
    },
    fileKey,
    cipherBuf
  );
  const plain = new Uint8Array(decrypted);
  if (plain.byteLength !== params.plaintextSize) {
    throw new Error(
      `Decrypted length mismatch: expected ${params.plaintextSize} bytes, got ${plain.byteLength}`
    );
  }
  return plain;
}

export interface ChunkSlicePlan {
  chunkIndex: number;
  chunkStartOffset: number;
  chunkPlaintextSize: number;
  sliceStartInChunk: number;
  sliceEndInChunk: number; // exclusive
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

function randomIntInclusive(min: number, max: number, randomFloat: () => number): number {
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
      // Split the final two chunks so both remain within [minChunkSize, maxChunkSize]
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

export function planChunksForByteRange(
  totalSize: number,
  chunkSize: number,
  rangeStart: number,
  rangeEndInclusive: number
): ChunkSlicePlan[] {
  if (totalSize === 0) {
    return [];
  }
  const fixed = planFixedChunks(totalSize, chunkSize);
  return planChunksForVariableByteRange(
    fixed.map((c) => c.plaintextSize),
    rangeStart,
    rangeEndInclusive
  );
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
