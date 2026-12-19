import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  GCM_TAG_BYTES,
  MASTER_KEY_BYTES,
  NONCE_BYTES,
  NONCE_PREFIX_BYTES,
  buildChunkOffsets,
  computeTotalChunks,
  decodeBase64Url,
  encodeBase64Url,
  planChunksForVariableByteRange,
  planFixedChunks,
  planRandomChunks,
} from "../src/shared/crypto.js";
import {
  buildChunkAad,
  buildChunkNonce,
  decryptChunkBuffer,
  decryptSecret,
  deriveFileKey,
  encryptChunkBuffer,
  encryptSecret,
  generateNoncePrefix,
  hashPassword,
  parseMasterKey,
  verifyPassword,
} from "../src/server/crypto.js";

function deterministicBytes(length: number, seed = 17): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x & 0xff;
  }
  return out;
}

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("parseMasterKey", () => {
  it("parses valid 64-char hex keys (lower/upper/whitespace)", () => {
    const raw = crypto.randomBytes(MASTER_KEY_BYTES);
    const hexLower = raw.toString("hex");
    const hexUpper = `  ${hexLower.toUpperCase()}  `;

    expect(parseMasterKey(hexLower).equals(raw)).toBe(true);
    expect(parseMasterKey(hexUpper).equals(raw)).toBe(true);
  });

  it("parses valid 32-byte base64url keys", () => {
    const raw = crypto.randomBytes(MASTER_KEY_BYTES);
    const b64u = encodeBase64Url(raw);
    expect(b64u.length).toBe(43);

    const parsed = parseMasterKey(b64u);
    expect(parsed.byteLength).toBe(MASTER_KEY_BYTES);
    expect(parsed.equals(raw)).toBe(true);
  });

  it("rejects empty, wrong-length, or invalid master keys", () => {
    expect(() => parseMasterKey("")).toThrow(/VAULT_MASTER_KEY/);
    expect(() => parseMasterKey("abcd1234")).toThrow(/VAULT_MASTER_KEY/);
    expect(() => parseMasterKey("a".repeat(62))).toThrow(/VAULT_MASTER_KEY/);
    expect(() => parseMasterKey("a".repeat(66))).toThrow(/VAULT_MASTER_KEY/);
    expect(() => parseMasterKey("z".repeat(64))).toThrow(/VAULT_MASTER_KEY/);
    expect(() => parseMasterKey(encodeBase64Url(crypto.randomBytes(16)))).toThrow(/VAULT_MASTER_KEY/);
    expect(() => parseMasterKey(encodeBase64Url(crypto.randomBytes(48)))).toThrow(/VAULT_MASTER_KEY/);
    expect(() => parseMasterKey("not-valid-base64!!!@@@###")).toThrow(/VAULT_MASTER_KEY/);
  });
});

describe("DV3 server-side chunk AEAD (encryptChunkBuffer / decryptChunkBuffer)", () => {
  const masterKey = parseMasterKey("0123456789abcdef".repeat(4));

  it("round-trips a multi-chunk variable-size file and produces distinct ciphertext", () => {
    const fileId = "file-dv3-multi-001";
    const fileKey = deriveFileKey(masterKey, fileId);
    const noncePrefix = generateNoncePrefix();
    expect(noncePrefix.byteLength).toBe(NONCE_PREFIX_BYTES);

    const plaintext = deterministicBytes(50_000, 99);
    const plan = planRandomChunks(plaintext.byteLength, 3_000, 11_000, createSeededRandom(42));
    expect(plan.length).toBeGreaterThan(4);

    const encryptedChunks: Buffer[] = [];
    for (let i = 0; i < plan.length; i++) {
      const p = plan[i]!;
      const slice = plaintext.subarray(p.offset, p.offset + p.plaintextSize);
      const isFinal = i === plan.length - 1;
      const cipher = encryptChunkBuffer(fileKey, slice, {
        fileId,
        noncePrefix,
        chunkIndex: p.chunkIndex,
        isFinal,
        chunkByteOffset: p.offset,
        plaintextSize: p.plaintextSize,
      });
      expect(cipher.byteLength).toBe(p.plaintextSize + GCM_TAG_BYTES);
      expect(Buffer.compare(cipher.subarray(0, p.plaintextSize), Buffer.from(slice))).not.toBe(0);
      encryptedChunks.push(cipher);
    }

    const reassembled = Buffer.concat(
      encryptedChunks.map((cipher, i) => {
        const p = plan[i]!;
        return decryptChunkBuffer(fileKey, cipher, {
          fileId,
          noncePrefix,
          chunkIndex: p.chunkIndex,
          isFinal: i === plan.length - 1,
          chunkByteOffset: p.offset,
          plaintextSize: p.plaintextSize,
        });
      })
    );

    expect(reassembled.equals(Buffer.from(plaintext))).toBe(true);
  });

  it("round-trips a 0-byte chunk with authentication tag", () => {
    const fileId = "file-empty-000";
    const fileKey = deriveFileKey(masterKey, fileId);
    const noncePrefix = generateNoncePrefix();
    const params = {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: 0,
    };

    const cipher = encryptChunkBuffer(fileKey, new Uint8Array(0), params);
    expect(cipher.byteLength).toBe(GCM_TAG_BYTES);

    const plain = decryptChunkBuffer(fileKey, cipher, params);
    expect(plain.byteLength).toBe(0);

    // Flipping a bit in the 0-byte chunk's auth tag must still fail
    const tampered = Buffer.from(cipher);
    tampered[0]! ^= 0x01;
    expect(() => decryptChunkBuffer(fileKey, tampered, params)).toThrow();
  });

  it("rejects ciphertext body and auth tag bit-flip tampering", () => {
    const fileId = "file-tamper-001";
    const fileKey = deriveFileKey(masterKey, fileId);
    const noncePrefix = generateNoncePrefix();
    const plaintext = deterministicBytes(2048, 7);
    const params = {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: plaintext.byteLength,
    };

    const cipher = encryptChunkBuffer(fileKey, plaintext, params);

    const bodyFlipped = Buffer.from(cipher);
    bodyFlipped[100]! ^= 0x80;
    expect(() => decryptChunkBuffer(fileKey, bodyFlipped, params)).toThrow();

    const tagFlipped = Buffer.from(cipher);
    tagFlipped[tagFlipped.byteLength - 1]! ^= 0x01;
    expect(() => decryptChunkBuffer(fileKey, tagFlipped, params)).toThrow();

    // Too-short ciphertext
    expect(() => decryptChunkBuffer(fileKey, cipher.subarray(0, GCM_TAG_BYTES - 1), params)).toThrow(
      /shorter than AES-GCM/
    );
  });

  it("rejects chunk reordering", () => {
    const fileId = "file-reorder-001";
    const fileKey = deriveFileKey(masterKey, fileId);
    const noncePrefix = generateNoncePrefix();
    const chunk0Plain = deterministicBytes(1024, 1);
    const chunk1Plain = deterministicBytes(1024, 2);

    const cipher0 = encryptChunkBuffer(fileKey, chunk0Plain, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      isFinal: false,
      chunkByteOffset: 0,
      plaintextSize: 1024,
    });
    const cipher1 = encryptChunkBuffer(fileKey, chunk1Plain, {
      fileId,
      noncePrefix,
      chunkIndex: 1,
      isFinal: true,
      chunkByteOffset: 1024,
      plaintextSize: 1024,
    });

    // Attempt to decrypt chunk1 as chunk0 or chunk0 as chunk1
    expect(() =>
      decryptChunkBuffer(fileKey, cipher1, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        isFinal: false,
        chunkByteOffset: 0,
        plaintextSize: 1024,
      })
    ).toThrow();

    expect(() =>
      decryptChunkBuffer(fileKey, cipher0, {
        fileId,
        noncePrefix,
        chunkIndex: 1,
        isFinal: true,
        chunkByteOffset: 1024,
        plaintextSize: 1024,
      })
    ).toThrow();
  });

  it("rejects cross-file key and AAD swaps", () => {
    const fileIdA = "file-alpha";
    const fileIdB = "file-beta";
    const keyA = deriveFileKey(masterKey, fileIdA);
    const keyB = deriveFileKey(masterKey, fileIdB);
    expect(keyA.equals(keyB)).toBe(false);

    const noncePrefix = generateNoncePrefix();
    const plaintext = deterministicBytes(512, 33);

    const cipherA = encryptChunkBuffer(keyA, plaintext, {
      fileId: fileIdA,
      noncePrefix,
      chunkIndex: 0,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: plaintext.byteLength,
    });

    // Wrong derived file key + fileId B
    expect(() =>
      decryptChunkBuffer(keyB, cipherA, {
        fileId: fileIdB,
        noncePrefix,
        chunkIndex: 0,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: plaintext.byteLength,
      })
    ).toThrow();

    // Same fileKey A but spoofed fileId B in AAD
    expect(() =>
      decryptChunkBuffer(keyA, cipherA, {
        fileId: fileIdB,
        noncePrefix,
        chunkIndex: 0,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: plaintext.byteLength,
      })
    ).toThrow();
  });

  it("rejects truncation / isFinal spoofing", () => {
    const fileId = "file-truncation";
    const fileKey = deriveFileKey(masterKey, fileId);
    const noncePrefix = generateNoncePrefix();
    const plaintext = deterministicBytes(1024, 55);

    const middleChunkCipher = encryptChunkBuffer(fileKey, plaintext, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      isFinal: false,
      chunkByteOffset: 0,
      plaintextSize: 1024,
    });

    // Attacker tries to truncate file at chunk 0 by marking it isFinal: true
    expect(() =>
      decryptChunkBuffer(fileKey, middleChunkCipher, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: 1024,
      })
    ).toThrow();

    const finalChunkCipher = encryptChunkBuffer(fileKey, plaintext, {
      fileId,
      noncePrefix,
      chunkIndex: 1,
      isFinal: true,
      chunkByteOffset: 1024,
      plaintextSize: 1024,
    });

    // Attacker tries to append chunks after final chunk by flipping isFinal: false
    expect(() =>
      decryptChunkBuffer(fileKey, finalChunkCipher, {
        fileId,
        noncePrefix,
        chunkIndex: 1,
        isFinal: false,
        chunkByteOffset: 1024,
        plaintextSize: 1024,
      })
    ).toThrow();
  });

  it("rejects chunkByteOffset and plaintextSize spoofing", () => {
    const fileId = "file-offset-spoof";
    const fileKey = deriveFileKey(masterKey, fileId);
    const noncePrefix = generateNoncePrefix();
    const plaintext = deterministicBytes(2000, 77);

    const cipher = encryptChunkBuffer(fileKey, plaintext, {
      fileId,
      noncePrefix,
      chunkIndex: 2,
      isFinal: false,
      chunkByteOffset: 5000,
      plaintextSize: 2000,
    });

    // Spoofed byte offset
    expect(() =>
      decryptChunkBuffer(fileKey, cipher, {
        fileId,
        noncePrefix,
        chunkIndex: 2,
        isFinal: false,
        chunkByteOffset: 5001,
        plaintextSize: 2000,
      })
    ).toThrow();

    // Spoofed plaintextSize
    expect(() =>
      decryptChunkBuffer(fileKey, cipher, {
        fileId,
        noncePrefix,
        chunkIndex: 2,
        isFinal: false,
        chunkByteOffset: 5000,
        plaintextSize: 1999,
      })
    ).toThrow();

    // Encrypt rejects plaintext length mismatch upfront
    expect(() =>
      encryptChunkBuffer(fileKey, plaintext, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: 1999,
      })
    ).toThrow(/Plaintext length mismatch/);
  });

  it("constructs deterministic 12-byte nonces and DV3 AAD headers", () => {
    const prefix = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const nonce = buildChunkNonce(prefix, 0x01020304);
    expect(nonce.byteLength).toBe(NONCE_BYTES);
    expect([...nonce]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4]);

    const aad = buildChunkAad({
      fileId: "abc",
      noncePrefix: prefix,
      chunkIndex: 3,
      isFinal: true,
      chunkByteOffset: 9999,
      plaintextSize: 123,
    });
    expect(aad.subarray(0, 3).toString("ascii")).toBe("DV3");
  });
});

describe("planRandomChunks & planChunksForVariableByteRange", () => {
  it("plans variable randomized chunks that exactly cover totalSize within bounds", () => {
    const rng = createSeededRandom(2026);
    const totalSize = 100_000;
    const minSize = 4_000;
    const maxSize = 12_000;

    const chunks = planRandomChunks(totalSize, minSize, maxSize, rng);
    expect(chunks.length).toBeGreaterThanOrEqual(Math.ceil(totalSize / maxSize));

    let runningOffset = 0;
    const uniqueSizes = new Set<number>();
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]!;
      expect(c.chunkIndex).toBe(i);
      expect(c.offset).toBe(runningOffset);
      expect(c.plaintextSize).toBeGreaterThanOrEqual(minSize);
      expect(c.plaintextSize).toBeLessThanOrEqual(maxSize);
      uniqueSizes.add(c.plaintextSize);
      runningOffset += c.plaintextSize;
    }
    expect(runningOffset).toBe(totalSize);
    expect(uniqueSizes.size).toBeGreaterThan(2);
  });

  it("handles 0-byte and small files in planRandomChunks & planFixedChunks", () => {
    expect(planRandomChunks(0, 1024, 4096)).toEqual([{ chunkIndex: 0, offset: 0, plaintextSize: 0 }]);
    expect(planRandomChunks(500, 1024, 4096)).toEqual([
      { chunkIndex: 0, offset: 0, plaintextSize: 500 },
    ]);
    expect(computeTotalChunks(0, 1024)).toBe(1);
    expect(planFixedChunks(2500, 1000)).toEqual([
      { chunkIndex: 0, offset: 0, plaintextSize: 1000 },
      { chunkIndex: 1, offset: 1000, plaintextSize: 1000 },
      { chunkIndex: 2, offset: 2000, plaintextSize: 500 },
    ]);
  });

  it("binary-searches arbitrary byte ranges accurately across uneven variable chunks", () => {
    const chunkSizes = [3_117, 9_500, 2_048, 7_777, 4_096, 1_234, 8_888, 512];
    const { offsets, totalSize } = buildChunkOffsets(chunkSizes);
    const fullBuffer = deterministicBytes(totalSize, 12345);

    // Split fullBuffer into chunks matching chunkSizes
    const rawChunks = chunkSizes.map((size, idx) =>
      fullBuffer.subarray(offsets[idx]!, offsets[idx]! + size)
    );

    const testRanges: Array<[number, number]> = [
      [0, 0], // first single byte
      [totalSize - 1, totalSize - 1], // last single byte
      [0, totalSize - 1], // full file
      [0, chunkSizes[0]! - 1], // exact chunk 0
      [chunkSizes[0]!, chunkSizes[0]! + chunkSizes[1]! - 1], // exact chunk 1
      [chunkSizes[0]! - 1, chunkSizes[0]!], // 2 bytes straddling chunk 0 -> 1 boundary
      [100, 15_000], // spans multiple chunks starting mid-chunk 0
      [offsets[3]! + 123, offsets[6]! + 456], // mid chunk 3 to mid chunk 6
      [totalSize - 900, totalSize - 1], // suffix across last 2 chunks
    ];

    for (const [start, end] of testRanges) {
      const plans = planChunksForVariableByteRange(chunkSizes, start, end);
      expect(plans.length).toBeGreaterThan(0);

      const assembled = Buffer.concat(
        plans.map((p) => {
          expect(p.chunkStartOffset).toBe(offsets[p.chunkIndex]);
          expect(p.chunkPlaintextSize).toBe(chunkSizes[p.chunkIndex]);
          return Buffer.from(rawChunks[p.chunkIndex]!.subarray(p.sliceStartInChunk, p.sliceEndInChunk));
        })
      );

      const expected = Buffer.from(fullBuffer.subarray(start, end + 1));
      expect(assembled.equals(expected)).toBe(true);
    }

    // Empty file yields empty plan
    expect(planChunksForVariableByteRange([0], 0, 0)).toEqual([]);

    // Out of bounds ranges throw
    expect(() => planChunksForVariableByteRange(chunkSizes, -1, 10)).toThrow(/Range out of bounds/);
    expect(() => planChunksForVariableByteRange(chunkSizes, 10, 5)).toThrow(/Range out of bounds/);
    expect(() => planChunksForVariableByteRange(chunkSizes, 0, totalSize)).toThrow(
      /Range out of bounds/
    );
  });
});

describe("encryptSecret / decryptSecret", () => {
  const keyA = parseMasterKey("aa".repeat(32));
  const keyB = parseMasterKey("bb".repeat(32));

  it("round-trips secrets with fresh random IVs and authenticates context + key", () => {
    const secret = "https://discord.com/api/webhooks/123456789012345678/SecretToken_XYZ";
    const enc1 = encryptSecret(keyA, secret, "webhook_url");
    const enc2 = encryptSecret(keyA, secret, "webhook_url");

    expect(enc1).not.toBe(enc2);
    expect(enc1.includes("SecretToken_XYZ")).toBe(false);
    expect(decryptSecret(keyA, enc1, "webhook_url")).toBe(secret);
    expect(decryptSecret(keyA, enc2, "webhook_url")).toBe(secret);

    // Rejects wrong context
    expect(() => decryptSecret(keyA, enc1, "user_byo_webhook")).toThrow();

    // Rejects wrong master key
    expect(() => decryptSecret(keyB, enc1, "webhook_url")).toThrow();

    // Rejects tampered auth tag
    const parts = enc1.split(".");
    const tagBytes = decodeBase64Url(parts[2]!);
    tagBytes[0]! ^= 0xff;
    parts[2] = encodeBase64Url(tagBytes);
    expect(() => decryptSecret(keyA, parts.join("."), "webhook_url")).toThrow();

    // Rejects malformed format
    expect(() => decryptSecret(keyA, "v2.bad.format", "webhook_url")).toThrow(
      /Invalid encrypted secret/
    );
  });
});

describe("hashPassword / verifyPassword", () => {
  it("hashes with scrypt, uses unique salts, and verifies timing-safely", () => {
    const h1 = hashPassword("CorrectHorseBatteryStaple!");
    const h2 = hashPassword("CorrectHorseBatteryStaple!");

    expect(h1.startsWith("scrypt$16384$8$1$")).toBe(true);
    expect(h1).not.toBe(h2);

    expect(verifyPassword("CorrectHorseBatteryStaple!", h1)).toBe(true);
    expect(verifyPassword("CorrectHorseBatteryStaple!", h2)).toBe(true);
    expect(verifyPassword("WrongPassword!", h1)).toBe(false);
    expect(verifyPassword("", h1)).toBe(false);
  });

  it("rejects malformed stored password hashes", () => {
    expect(verifyPassword("password123", "")).toBe(false);
    expect(verifyPassword("password123", "bcrypt$10$abcdef")).toBe(false);
    expect(verifyPassword("password123", "scrypt$notanumber$8$1$aa$bb")).toBe(false);
    expect(verifyPassword("password123", "scrypt$16384$8$1$onlyfive")).toBe(false);
  });
});
