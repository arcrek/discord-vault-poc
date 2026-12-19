import { describe, expect, it } from "vitest";
import {
  DEFAULT_RANDOM_MIN_CHUNK_BYTES,
  DISCORD_STANDARD_MAX_CHUNK_BYTES,
  GCM_TAG_BYTES,
  computeTotalChunks,
  decodeBase64Url,
  decryptChunk,
  deriveFileKey,
  encodeBase64Url,
  encryptChunk,
  generateMasterKey,
  generateNoncePrefix,
  planChunksForByteRange,
  planChunksForVariableByteRange,
  planRandomChunks,
  sha256Hex,
} from "../src/shared/crypto.js";

describe("Chunked AES-256-GCM crypto engine", () => {
  it("exports safe defaults for standard unboosted Discord servers (2 MiB .. 9.5 MiB)", () => {
    expect(DISCORD_STANDARD_MAX_CHUNK_BYTES).toBe(9_961_472);
    expect(DEFAULT_RANDOM_MIN_CHUNK_BYTES).toBe(2_097_152);
    expect(DISCORD_STANDARD_MAX_CHUNK_BYTES + GCM_TAG_BYTES).toBeLessThan(10 * 1024 * 1024);
  });

  it("round-trips a multi-chunk payload with identical SHA-256 and supports random-access decryption", async () => {
    const fileId = "file-roundtrip-001";
    const chunkSize = 64 * 1024; // 64 KiB
    const totalSize = chunkSize * 3 + 12345; // 4 chunks
    const original = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i++) {
      original[i] = (i * 31 + 17) & 0xff;
    }

    const masterKey = generateMasterKey();
    const encodedKey = encodeBase64Url(masterKey);
    const decodedKey = decodeBase64Url(encodedKey);
    expect(decodedKey).toEqual(masterKey);

    const noncePrefix = generateNoncePrefix();
    const fileKey = await deriveFileKey(decodedKey, fileId);
    const totalChunks = computeTotalChunks(totalSize, chunkSize);
    expect(totalChunks).toBe(4);

    const encryptedChunks: Uint8Array[] = [];
    for (let i = 0; i < totalChunks; i++) {
      const start = i * chunkSize;
      const end = Math.min(totalSize, start + chunkSize);
      const plain = original.subarray(start, end);
      const cipher = await encryptChunk(fileKey, plain, {
        fileId,
        noncePrefix,
        chunkIndex: i,
        totalChunks,
        isFinal: i === totalChunks - 1,
        chunkByteOffset: start,
        plaintextSize: plain.byteLength,
      });
      expect(cipher.byteLength).toBe(plain.byteLength + GCM_TAG_BYTES);
      expect(Buffer.compare(cipher.subarray(0, plain.byteLength), plain)).not.toBe(0);
      encryptedChunks.push(cipher);
    }

    const decrypted = new Uint8Array(totalSize);
    for (let i = 0; i < totalChunks; i++) {
      const start = i * chunkSize;
      const plainSize = Math.min(chunkSize, totalSize - start);
      const plain = await decryptChunk(fileKey, encryptedChunks[i]!, {
        fileId,
        noncePrefix,
        chunkIndex: i,
        totalChunks,
        isFinal: i === totalChunks - 1,
        chunkByteOffset: start,
        plaintextSize: plainSize,
      });
      decrypted.set(plain, start);
    }

    expect(await sha256Hex(decrypted)).toBe(await sha256Hex(original));

    // Random-access byte range spanning chunk 1..2 only
    const rangeStart = chunkSize + 500;
    const rangeEnd = chunkSize * 2 + 1200;
    const plans = planChunksForByteRange(totalSize, chunkSize, rangeStart, rangeEnd);
    expect(plans.map((p) => p.chunkIndex)).toEqual([1, 2]);

    const rangeChunks: Uint8Array[] = [];
    for (const plan of plans) {
      const plain = await decryptChunk(fileKey, encryptedChunks[plan.chunkIndex]!, {
        fileId,
        noncePrefix,
        chunkIndex: plan.chunkIndex,
        totalChunks,
        isFinal: plan.chunkIndex === totalChunks - 1,
        chunkByteOffset: plan.chunkStartOffset,
        plaintextSize: plan.chunkPlaintextSize,
      });
      rangeChunks.push(plain.subarray(plan.sliceStartInChunk, plan.sliceEndInChunk));
    }
    const sliced = new Uint8Array(rangeEnd - rangeStart + 1);
    let offset = 0;
    for (const part of rangeChunks) {
      sliced.set(part, offset);
      offset += part.byteLength;
    }
    expect(sliced).toEqual(original.subarray(rangeStart, rangeEnd + 1));
  });

  it("plans variable randomized chunks, round-trips SHA-256, and binary-searches byte ranges accurately", async () => {
    const fileId = "file-random-chunks-001";
    const totalSize = 350_000;
    const minChunk = 30_000;
    const maxChunk = 90_000;
    const original = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i++) {
      original[i] = (i * 19 + 7) & 0xff;
    }

    // Deterministic PRNG for reproducible varied sizes
    let seed = 42;
    const rng = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const plan = planRandomChunks(totalSize, minChunk, maxChunk, rng);
    expect(plan.length).toBeGreaterThanOrEqual(4);
    expect(new Set(plan.map((p) => p.plaintextSize)).size).toBeGreaterThanOrEqual(3);

    // Every chunk within [minChunk, maxChunk], contiguous offsets, exact sum
    let expectedOffset = 0;
    for (const p of plan) {
      expect(p.offset).toBe(expectedOffset);
      expect(p.plaintextSize).toBeGreaterThanOrEqual(minChunk);
      expect(p.plaintextSize).toBeLessThanOrEqual(maxChunk);
      expectedOffset += p.plaintextSize;
    }
    expect(expectedOffset).toBe(totalSize);

    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();
    const cipherChunks: Uint8Array[] = [];

    for (const p of plan) {
      const plain = original.subarray(p.offset, p.offset + p.plaintextSize);
      const cipher = await encryptChunk(fileKey, plain, {
        fileId,
        noncePrefix,
        chunkIndex: p.chunkIndex,
        totalChunks: plan.length,
        isFinal: p.chunkIndex === plan.length - 1,
        chunkByteOffset: p.offset,
        plaintextSize: p.plaintextSize,
      });
      cipherChunks.push(cipher);
    }

    // Binary-search arbitrary mid-file range spanning multiple uneven chunks
    const chunkSizes = plan.map((p) => p.plaintextSize);
    const rangeStart = plan[1]!.offset + 1234;
    const rangeEnd = plan[plan.length - 2]!.offset + 4321;
    const slicePlans = planChunksForVariableByteRange(chunkSizes, rangeStart, rangeEnd);
    expect(slicePlans.length).toBeGreaterThanOrEqual(2);

    const out = new Uint8Array(rangeEnd - rangeStart + 1);
    let cursor = 0;
    for (const sp of slicePlans) {
      const plain = await decryptChunk(fileKey, cipherChunks[sp.chunkIndex]!, {
        fileId,
        noncePrefix,
        chunkIndex: sp.chunkIndex,
        totalChunks: plan.length,
        isFinal: sp.chunkIndex === plan.length - 1,
        chunkByteOffset: sp.chunkStartOffset,
        plaintextSize: sp.chunkPlaintextSize,
      });
      const sub = plain.subarray(sp.sliceStartInChunk, sp.sliceEndInChunk);
      out.set(sub, cursor);
      cursor += sub.byteLength;
    }
    expect(out).toEqual(original.subarray(rangeStart, rangeEnd + 1));

    // Tampering chunkByteOffset or plaintextSize in AAD must fail authentication
    await expect(
      decryptChunk(fileKey, cipherChunks[1]!, {
        fileId,
        noncePrefix,
        chunkIndex: 1,
        totalChunks: plan.length,
        isFinal: false,
        chunkByteOffset: plan[1]!.offset + 1,
        plaintextSize: plan[1]!.plaintextSize,
      })
    ).rejects.toThrow();
  });

  it("fails authentication when a single byte of ciphertext is tampered", async () => {
    const fileId = "file-tamper-001";
    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();
    const plaintext = new TextEncoder().encode("sensitive payload chunk 0");

    const ciphertext = await encryptChunk(fileKey, plaintext, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 1,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: plaintext.byteLength,
    });

    const tampered = new Uint8Array(ciphertext);
    tampered[5] = tampered[5]! ^ 0x01;

    await expect(
      decryptChunk(fileKey, tampered, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 1,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: plaintext.byteLength,
      })
    ).rejects.toThrow();
  });

  it("fails authentication when chunks are reordered", async () => {
    const fileId = "file-reorder-001";
    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();
    const p0 = new TextEncoder().encode("chunk-0");
    const p1 = new TextEncoder().encode("chunk-1");

    const c0 = await encryptChunk(fileKey, p0, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 2,
      isFinal: false,
      chunkByteOffset: 0,
      plaintextSize: p0.byteLength,
    });
    const c1 = await encryptChunk(fileKey, p1, {
      fileId,
      noncePrefix,
      chunkIndex: 1,
      totalChunks: 2,
      isFinal: true,
      chunkByteOffset: p0.byteLength,
      plaintextSize: p1.byteLength,
    });

    await expect(
      decryptChunk(fileKey, c1, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 2,
        isFinal: false,
        chunkByteOffset: 0,
        plaintextSize: p0.byteLength,
      })
    ).rejects.toThrow();

    await expect(
      decryptChunk(fileKey, c0, {
        fileId,
        noncePrefix,
        chunkIndex: 1,
        totalChunks: 2,
        isFinal: true,
        chunkByteOffset: p0.byteLength,
        plaintextSize: p1.byteLength,
      })
    ).rejects.toThrow();
  });

  it("fails authentication when the final chunk is truncated (attacker drops last chunk and lowers totalChunks)", async () => {
    const fileId = "file-truncate-001";
    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();
    const p0 = new TextEncoder().encode("chunk-0");

    const c0 = await encryptChunk(fileKey, p0, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 2,
      isFinal: false,
      chunkByteOffset: 0,
      plaintextSize: p0.byteLength,
    });

    await expect(
      decryptChunk(fileKey, c0, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 1,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: p0.byteLength,
      })
    ).rejects.toThrow();
  });

  it("fails authentication with wrong key or swapped fileId", async () => {
    const masterKey = generateMasterKey();
    const otherKey = generateMasterKey();
    const noncePrefix = generateNoncePrefix();
    const plain = new TextEncoder().encode("hello");

    const keyA = await deriveFileKey(masterKey, "file-A");
    const keyB = await deriveFileKey(masterKey, "file-B");
    const wrongKey = await deriveFileKey(otherKey, "file-A");

    const cipher = await encryptChunk(keyA, plain, {
      fileId: "file-A",
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 1,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: plain.byteLength,
    });

    await expect(
      decryptChunk(wrongKey, cipher, {
        fileId: "file-A",
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 1,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: plain.byteLength,
      })
    ).rejects.toThrow();

    await expect(
      decryptChunk(keyB, cipher, {
        fileId: "file-B",
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 1,
        isFinal: true,
        chunkByteOffset: 0,
        plaintextSize: plain.byteLength,
      })
    ).rejects.toThrow();
  });

  it("handles 0-byte empty file cleanly", async () => {
    const fileId = "file-empty-001";
    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();

    expect(computeTotalChunks(0, 1024)).toBe(1);
    expect(planRandomChunks(0, 512, 1024)).toEqual([{ chunkIndex: 0, offset: 0, plaintextSize: 0 }]);
    const cipher = await encryptChunk(fileKey, new Uint8Array(0), {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 1,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: 0,
    });
    expect(cipher.byteLength).toBe(GCM_TAG_BYTES);
    const plain = await decryptChunk(fileKey, cipher, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 1,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: 0,
    });
    expect(plain.byteLength).toBe(0);
  });
});
