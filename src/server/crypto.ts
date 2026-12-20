import crypto from "node:crypto";
import {
  GCM_TAG_BYTES,
  MASTER_KEY_BYTES,
  MAX_CHUNKS,
  NONCE_BYTES,
  NONCE_PREFIX_BYTES,
  decodeBase64Url,
  encodeBase64Url,
} from "../shared/crypto.js";

const FILE_KEY_HKDF_INFO = Buffer.from("discord-vault-aes256gcm-v3", "utf8");
const SECRET_KEY_HKDF_PREFIX = "discord-vault-secret-v1:";
const AAD_MAGIC = Buffer.from("DV3", "ascii"); // Streaming-compatible AEAD v3

export interface ServerChunkCryptoParams {
  fileId: string;
  noncePrefix: Uint8Array;
  chunkIndex: number;
  isFinal: boolean;
  chunkByteOffset: number;
  plaintextSize: number;
}

export function parseMasterKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  try {
    const decoded = decodeBase64Url(trimmed);
    if (decoded.byteLength === MASTER_KEY_BYTES) {
      return Buffer.from(decoded);
    }
  } catch {
    // Fall through to error
  }
  throw new Error(
    "VAULT_MASTER_KEY must be a 32-byte key encoded as 64 hex characters or base64url"
  );
}

export function generateNoncePrefix(): Buffer {
  return crypto.randomBytes(NONCE_PREFIX_BYTES);
}

export function deriveFileKey(masterKey: Buffer, fileId: string): Buffer {
  if (masterKey.byteLength !== MASTER_KEY_BYTES) {
    throw new Error(`Invalid master key length: expected ${MASTER_KEY_BYTES}`);
  }
  const derived = crypto.hkdfSync(
    "sha256",
    masterKey,
    Buffer.from(fileId, "utf8"),
    FILE_KEY_HKDF_INFO,
    32
  );
  return Buffer.from(derived);
}

export function buildChunkNonce(noncePrefix: Uint8Array, chunkIndex: number): Buffer {
  if (noncePrefix.byteLength !== NONCE_PREFIX_BYTES) {
    throw new Error(`Invalid nonce prefix length: expected ${NONCE_PREFIX_BYTES}`);
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > MAX_CHUNKS) {
    throw new Error(`Invalid chunkIndex: ${chunkIndex}`);
  }
  const nonce = Buffer.allocUnsafe(NONCE_BYTES);
  nonce.set(noncePrefix, 0);
  nonce.writeUInt32BE(chunkIndex, NONCE_PREFIX_BYTES);
  return nonce;
}

/**
 * DV3 AAD binds: "DV3"(3) + fileId + 0x00(1) + chunkIndex(4) + isFinal(1) + chunkByteOffset(8) + plaintextSize(4).
 * Compatible with unknown-length streaming uploads (e.g. chunked WebDAV PUT) while preventing
 * cross-file swapping, chunk reordering, middle-chunk deletion, truncation, extension, and offset/size spoofing.
 */
export function buildChunkAad(params: ServerChunkCryptoParams): Buffer {
  if (!Number.isInteger(params.chunkIndex) || params.chunkIndex < 0 || params.chunkIndex > MAX_CHUNKS) {
    throw new Error(`Invalid chunkIndex: ${params.chunkIndex}`);
  }
  if (!Number.isSafeInteger(params.chunkByteOffset) || params.chunkByteOffset < 0) {
    throw new Error(`Invalid chunkByteOffset: ${params.chunkByteOffset}`);
  }
  if (!Number.isInteger(params.plaintextSize) || params.plaintextSize < 0 || params.plaintextSize > MAX_CHUNKS) {
    throw new Error(`Invalid plaintextSize: ${params.plaintextSize}`);
  }
  const fileIdBuf = Buffer.from(params.fileId, "utf8");
  const aad = Buffer.allocUnsafe(AAD_MAGIC.length + fileIdBuf.length + 1 + 4 + 1 + 8 + 4);
  let offset = 0;
  AAD_MAGIC.copy(aad, offset);
  offset += AAD_MAGIC.length;
  fileIdBuf.copy(aad, offset);
  offset += fileIdBuf.length;
  aad[offset++] = 0x00;
  aad.writeUInt32BE(params.chunkIndex, offset);
  offset += 4;
  aad[offset++] = params.isFinal ? 1 : 0;
  aad.writeBigUInt64BE(BigInt(params.chunkByteOffset), offset);
  offset += 8;
  aad.writeUInt32BE(params.plaintextSize, offset);
  return aad;
}

const ENCRYPT_SLICE_BYTES = 64 * 1024;

/**
 * Encrypts plaintext stored at `slotBuffer[0..params.plaintextSize)` in-place in 64 KiB slices
 * and appends the 16-byte AES-GCM authentication tag at `slotBuffer[params.plaintextSize..+16)`.
 * Eliminates multi-MiB transient Buffer allocations during high-concurrency uploads.
 */
export function encryptChunkInPlace(
  fileKey: Buffer,
  slotBuffer: Buffer,
  params: ServerChunkCryptoParams
): Buffer {
  const requiredLen = params.plaintextSize + GCM_TAG_BYTES;
  if (slotBuffer.byteLength < requiredLen) {
    throw new Error(
      `Target buffer too small: has ${slotBuffer.byteLength} bytes, need ${requiredLen}`
    );
  }
  const nonce = buildChunkNonce(params.noncePrefix, params.chunkIndex);
  const aad = buildChunkAad(params);
  const cipher = crypto.createCipheriv("aes-256-gcm", fileKey, nonce, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(aad);

  let writeOffset = 0;
  for (let pos = 0; pos < params.plaintextSize; pos += ENCRYPT_SLICE_BYTES) {
    const end = Math.min(params.plaintextSize, pos + ENCRYPT_SLICE_BYTES);
    const enc = cipher.update(slotBuffer.subarray(pos, end));
    if (enc.byteLength > 0) {
      enc.copy(slotBuffer, writeOffset);
      writeOffset += enc.byteLength;
    }
  }
  const finalEnc = cipher.final();
  if (finalEnc.byteLength > 0) {
    finalEnc.copy(slotBuffer, writeOffset);
    writeOffset += finalEnc.byteLength;
  }
  const tag = cipher.getAuthTag();
  tag.copy(slotBuffer, writeOffset);
  return slotBuffer.subarray(0, writeOffset + tag.byteLength);
}

export function encryptChunkBuffer(
  fileKey: Buffer,
  plaintext: Uint8Array,
  params: ServerChunkCryptoParams
): Buffer {
  if (plaintext.byteLength !== params.plaintextSize) {
    throw new Error(
      `Plaintext length mismatch: buffer has ${plaintext.byteLength} bytes, expected ${params.plaintextSize}`
    );
  }
  const nonce = buildChunkNonce(params.noncePrefix, params.chunkIndex);
  const aad = buildChunkAad(params);
  const cipher = crypto.createCipheriv("aes-256-gcm", fileKey, nonce, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(aad);

  const out = Buffer.allocUnsafe(params.plaintextSize + GCM_TAG_BYTES);
  let writeOffset = 0;
  for (let pos = 0; pos < params.plaintextSize; pos += ENCRYPT_SLICE_BYTES) {
    const end = Math.min(params.plaintextSize, pos + ENCRYPT_SLICE_BYTES);
    const enc = cipher.update(plaintext.subarray(pos, end));
    if (enc.byteLength > 0) {
      enc.copy(out, writeOffset);
      writeOffset += enc.byteLength;
    }
  }
  const finalEnc = cipher.final();
  if (finalEnc.byteLength > 0) {
    finalEnc.copy(out, writeOffset);
    writeOffset += finalEnc.byteLength;
  }
  const tag = cipher.getAuthTag();
  tag.copy(out, writeOffset);
  return out;
}

export function decryptChunkBuffer(
  fileKey: Buffer,
  ciphertext: Uint8Array,
  params: ServerChunkCryptoParams
): Buffer {
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new Error("Ciphertext shorter than AES-GCM authentication tag");
  }
  const nonce = buildChunkNonce(params.noncePrefix, params.chunkIndex);
  const aad = buildChunkAad(params);
  const tagStart = ciphertext.byteLength - GCM_TAG_BYTES;
  const body = ciphertext.subarray(0, tagStart);
  const tag = ciphertext.subarray(tagStart);

  const decipher = crypto.createDecipheriv("aes-256-gcm", fileKey, nonce, {
    authTagLength: GCM_TAG_BYTES,
  });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const dec1 = decipher.update(body);
  const dec2 = decipher.final();
  const plain = dec2.byteLength === 0 ? dec1 : Buffer.concat([dec1, dec2]);
  if (plain.byteLength !== params.plaintextSize) {
    throw new Error(
      `Decrypted length mismatch: expected ${params.plaintextSize} bytes, got ${plain.byteLength}`
    );
  }
  return plain;
}

function deriveSecretKey(masterKey: Buffer, context: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      masterKey,
      Buffer.from("discord-vault-secret-salt", "utf8"),
      Buffer.from(`${SECRET_KEY_HKDF_PREFIX}${context}`, "utf8"),
      32
    )
  );
}

export function encryptSecret(masterKey: Buffer, plaintext: string, context: string): string {
  const key = deriveSecretKey(masterKey, context);
  const iv = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(context, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${encodeBase64Url(iv)}.${encodeBase64Url(tag)}.${encodeBase64Url(encrypted)}`;
}

export function decryptSecret(masterKey: Buffer, encoded: string, context: string): string {
  const parts = encoded.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted secret format");
  }
  const iv = decodeBase64Url(parts[1]!);
  const tag = decodeBase64Url(parts[2]!);
  const ciphertext = decodeBase64Url(parts[3]!);
  if (iv.byteLength !== NONCE_BYTES || tag.byteLength !== GCM_TAG_BYTES) {
    throw new Error("Invalid encrypted secret parameters");
  }
  const key = deriveSecretKey(masterKey, context);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${encodeBase64Url(salt)}$${encodeBase64Url(derived)}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }
  const n = Number.parseInt(parts[1]!, 10);
  const r = Number.parseInt(parts[2]!, 10);
  const p = Number.parseInt(parts[3]!, 10);
  if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p)) {
    return false;
  }
  try {
    const salt = decodeBase64Url(parts[4]!);
    const expected = decodeBase64Url(parts[5]!);
    const actual = crypto.scryptSync(password, salt, expected.byteLength, { N: n, r, p });
    return expected.byteLength === actual.byteLength && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function generateOpaqueToken(bytes = 32): string {
  return encodeBase64Url(crypto.randomBytes(bytes));
}

export function sha256Hex(input: string | Uint8Array): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}
