import { describe, expect, it } from "vitest";
import {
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
  sha256Hex,
} from "../src/shared/crypto.js";

describe("Chunked AES-256-GCM crypto engine", () => {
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
      });
      expect(cipher.byteLength).toBe(plain.byteLength + GCM_TAG_BYTES);
      // Ciphertext must not equal plaintext
      expect(Buffer.compare(cipher.subarray(0, plain.byteLength), plain)).not.toBe(0);
      encryptedChunks.push(cipher);
    }

    // Reassemble all chunks
    const decrypted = new Uint8Array(totalSize);
    for (let i = 0; i < totalChunks; i++) {
      const plain = await decryptChunk(fileKey, encryptedChunks[i]!, {
        fileId,
        noncePrefix,
        chunkIndex: i,
        totalChunks,
        isFinal: i === totalChunks - 1,
      });
      decrypted.set(plain, i * chunkSize);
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
      })
    ).rejects.toThrow();
  });

  it("fails authentication when chunks are reordered", async () => {
    const fileId = "file-reorder-001";
    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();

    const c0 = await encryptChunk(fileKey, new TextEncoder().encode("chunk-0"), {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 2,
      isFinal: false,
    });
    const c1 = await encryptChunk(fileKey, new TextEncoder().encode("chunk-1"), {
      fileId,
      noncePrefix,
      chunkIndex: 1,
      totalChunks: 2,
      isFinal: true,
    });

    // Supplying c1 in slot 0 must fail
    await expect(
      decryptChunk(fileKey, c1, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 2,
        isFinal: false,
      })
    ).rejects.toThrow();

    // Supplying c0 in slot 1 must fail
    await expect(
      decryptChunk(fileKey, c0, {
        fileId,
        noncePrefix,
        chunkIndex: 1,
        totalChunks: 2,
        isFinal: true,
      })
    ).rejects.toThrow();
  });

  it("fails authentication when the final chunk is truncated (attacker drops last chunk and lowers totalChunks)", async () => {
    const fileId = "file-truncate-001";
    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();

    const c0 = await encryptChunk(fileKey, new TextEncoder().encode("chunk-0"), {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 2,
      isFinal: false,
    });

    // Attacker claims totalChunks=1 and isFinal=true to silently drop chunk 1
    await expect(
      decryptChunk(fileKey, c0, {
        fileId,
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 1,
        isFinal: true,
      })
    ).rejects.toThrow();
  });

  it("fails authentication with wrong key or swapped fileId", async () => {
    const masterKey = generateMasterKey();
    const otherKey = generateMasterKey();
    const noncePrefix = generateNoncePrefix();

    const keyA = await deriveFileKey(masterKey, "file-A");
    const keyB = await deriveFileKey(masterKey, "file-B");
    const wrongKey = await deriveFileKey(otherKey, "file-A");

    const cipher = await encryptChunk(keyA, new TextEncoder().encode("hello"), {
      fileId: "file-A",
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 1,
      isFinal: true,
    });

    await expect(
      decryptChunk(wrongKey, cipher, {
        fileId: "file-A",
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 1,
        isFinal: true,
      })
    ).rejects.toThrow();

    await expect(
      decryptChunk(keyB, cipher, {
        fileId: "file-B",
        noncePrefix,
        chunkIndex: 0,
        totalChunks: 1,
        isFinal: true,
      })
    ).rejects.toThrow();
  });

  it("handles 0-byte empty file cleanly", async () => {
    const fileId = "file-empty-001";
    const fileKey = await deriveFileKey(generateMasterKey(), fileId);
    const noncePrefix = generateNoncePrefix();

    expect(computeTotalChunks(0, 1024)).toBe(1);
    const cipher = await encryptChunk(fileKey, new Uint8Array(0), {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 1,
      isFinal: true,
    });
    expect(cipher.byteLength).toBe(GCM_TAG_BYTES);
    const plain = await decryptChunk(fileKey, cipher, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      totalChunks: 1,
      isFinal: true,
    });
    expect(plain.byteLength).toBe(0);
  });
});
