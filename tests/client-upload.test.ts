import { describe, expect, it } from "vitest";
import {
  ApiError,
  type ChunkedUploadProgress,
  uploadFileChunked,
} from "../src/client/api.js";
import { formatEta, formatSpeed } from "../src/client/utils/format.js";
import type {
  CompleteUploadSessionResponse,
  InitUploadSessionResponse,
  NodeDto,
  UploadChunkPlanItem,
} from "../src/shared/types.js";

function makeNode(overrides: Partial<NodeDto> = {}): NodeDto {
  return {
    id: "node-1",
    ownerId: "user-1",
    parentId: null,
    name: "sample.bin",
    type: "file",
    mimeType: "application/octet-stream",
    size: 0,
    totalChunks: 1,
    status: "ready",
    trashedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeFile(
  bytes: Uint8Array<ArrayBuffer>,
  name = "test.bin",
  type = "application/octet-stream"
): File {
  return new File([bytes], name, { type });
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeChunkPlan(totalSize: number, chunkSize: number): UploadChunkPlanItem[] {
  if (totalSize === 0) {
    return [{ chunkIndex: 0, offset: 0, size: 0 }];
  }
  const chunks: UploadChunkPlanItem[] = [];
  let offset = 0;
  let chunkIndex = 0;
  while (offset < totalSize) {
    const size = Math.min(chunkSize, totalSize - offset);
    chunks.push({ chunkIndex, offset, size });
    offset += size;
    chunkIndex += 1;
  }
  return chunks;
}

describe("formatSpeed & formatEta", () => {
  it("formats speed values accurately across units and edge cases", () => {
    expect(formatSpeed(0)).toBe("0 B/s");
    expect(formatSpeed(-100)).toBe("0 B/s");
    expect(formatSpeed(Number.NaN)).toBe("0 B/s");
    expect(formatSpeed(Number.POSITIVE_INFINITY)).toBe("0 B/s");
    expect(formatSpeed(0.2)).toBe("0 B/s");
    expect(formatSpeed(512)).toBe("512 B/s");
    expect(formatSpeed(15.5 * 1024)).toBe("15.5 KB/s");
    expect(formatSpeed(840 * 1024)).toBe("840 KB/s");
    expect(formatSpeed(12.4 * 1024 * 1024)).toBe("12.4 MB/s");
    expect(formatSpeed(125 * 1024 * 1024)).toBe("125 MB/s");
    expect(formatSpeed(1.5 * 1024 * 1024 * 1024)).toBe("1.5 GB/s");
  });

  it("formats ETA values accurately in Vietnamese and handles invalid inputs", () => {
    expect(formatEta(null)).toBe("");
    expect(formatEta(-5)).toBe("");
    expect(formatEta(Number.NaN)).toBe("");
    expect(formatEta(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatEta(0)).toBe("~0s");
    expect(formatEta(0.4)).toBe("~1s");
    expect(formatEta(36)).toBe("~36s");
    expect(formatEta(60)).toBe("~1p");
    expect(formatEta(120)).toBe("~2p");
    expect(formatEta(135)).toBe("~2p 15s");
    expect(formatEta(3600)).toBe("~1g");
    expect(formatEta(3900)).toBe("~1g 5p");
  });
});

describe("uploadFileChunked", () => {
  it("runs parallel chunk uploads respecting recommendedConcurrency and verifies exact bytes & progress", async () => {
    // 8 chunks of 1024 bytes = 8192 bytes
    const totalSize = 8 * 1024;
    const payload = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i++) {
      payload[i] = (i * 31 + 7) & 0xff;
    }
    const file = makeFile(payload, "video.mp4", "video/mp4");
    const plan = makeChunkPlan(totalSize, 1024);

    let inFlight = 0;
    let peakInFlight = 0;
    let completeStarted = false;
    let completeResolved = false;
    let initBody: unknown = null;
    const receivedChunks = new Map<number, Uint8Array>();

    // Controlled clock: advance 250ms per chunk confirmation
    let fakeNow = 10_000;

    // Gate first 4 chunks so we deterministically observe peakInFlight === 4
    const gates: Array<() => void> = [];
    const releaseBatch = () => {
      while (gates.length > 0) {
        const fn = gates.shift()!;
        fn();
      }
    };

    const progressEvents: Array<ChunkedUploadProgress & { afterComplete: boolean }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        expect(init?.credentials).toBe("include");
        initBody = JSON.parse(String(init?.body));
        const resBody: InitUploadSessionResponse = {
          uploadId: "up-parallel-1",
          chunks: plan,
          recommendedConcurrency: 4,
        };
        return jsonResponse(resBody, 201);
      }

      const chunkMatch = url.match(/^\/api\/uploads\/up-parallel-1\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        const chunkIndex = Number(chunkMatch[1]);
        expect(init?.credentials).toBe("include");
        expect((init?.headers as Record<string, string>)["Content-Type"]).toBe(
          "application/octet-stream"
        );

        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);

        // Hold until 4 chunks are simultaneously in flight (for the first wave)
        if (receivedChunks.size === 0 && inFlight < 4) {
          await new Promise<void>((resolve) => {
            gates.push(resolve);
          });
        } else if (gates.length > 0) {
          releaseBatch();
        }

        const blob = init?.body as Blob;
        const buf = new Uint8Array(await blob.arrayBuffer());
        receivedChunks.set(chunkIndex, buf);

        fakeNow += 250;
        inFlight -= 1;

        return jsonResponse({
          chunkIndex,
          uploadedBytes: buf.byteLength,
        });
      }

      if (method === "POST" && url === "/api/uploads/up-parallel-1/complete") {
        completeStarted = true;
        // All chunks must be finished before /complete
        expect(receivedChunks.size).toBe(8);
        // Progress must not have reached 100% yet
        expect(progressEvents.every((e) => e.percent < 100)).toBe(true);
        const body: CompleteUploadSessionResponse = {
          node: makeNode({ id: "node-video", name: "video.mp4", size: totalSize, totalChunks: 8 }),
          overwritten: true,
        };
        completeResolved = true;
        return jsonResponse(body, 201);
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const result = await uploadFileChunked(file, {
      parentId: "folder-42",
      overwrite: true,
      fetchImpl,
      sleepImpl: async () => {},
      nowImpl: () => fakeNow,
      onProgress: (p) => {
        progressEvents.push({ ...p, afterComplete: completeResolved });
      },
    });

    expect(initBody).toEqual({
      parentId: "folder-42",
      name: "video.mp4",
      size: totalSize,
      mimeType: "video/mp4",
      overwrite: true,
    });
    expect(peakInFlight).toBe(4);
    expect(completeStarted).toBe(true);
    expect(result.node.id).toBe("node-video");
    expect(result.overwritten).toBe(true);

    // Verify exact chunk byte slices
    expect(receivedChunks.size).toBe(8);
    for (const item of plan) {
      const actual = receivedChunks.get(item.chunkIndex)!;
      const expected = payload.slice(item.offset, item.offset + item.size);
      expect(actual).toEqual(expected);
    }

    // Verify progress invariants
    const beforeComplete = progressEvents.filter((e) => !e.afterComplete);
    const afterComplete = progressEvents.filter((e) => e.afterComplete);
    expect(beforeComplete.length).toBeGreaterThanOrEqual(8);
    expect(beforeComplete.every((e) => e.percent <= 99)).toBe(true);
    expect(beforeComplete[beforeComplete.length - 1]!.percent).toBe(99);
    expect(beforeComplete[beforeComplete.length - 1]!.completedChunks).toBe(8);
    expect(beforeComplete[beforeComplete.length - 1]!.confirmedBytes).toBe(totalSize);

    // Speed is positive during upload and never negative
    expect(progressEvents.every((e) => e.speedBytesPerSec >= 0)).toBe(true);
    expect(progressEvents.some((e) => e.speedBytesPerSec > 0)).toBe(true);
    expect(progressEvents.some((e) => e.etaSeconds !== null && e.etaSeconds > 0)).toBe(true);

    // Final progress event after /complete hits 100%
    expect(afterComplete).toHaveLength(1);
    expect(afterComplete[0]!.percent).toBe(100);
    expect(afterComplete[0]!.etaSeconds).toBeNull();
  });

  it("retries transient HTTP 503 and network errors per chunk, reports retryingChunk, and completes", async () => {
    const payload = new Uint8Array(4 * 512).fill(0xab);
    const file = makeFile(payload, "flaky.bin");
    const plan = makeChunkPlan(payload.byteLength, 512);

    const attempts = new Map<number, number>();
    const sleepCalls: number[] = [];
    const progressEvents: ChunkedUploadProgress[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-retry-1",
            chunks: plan,
            recommendedConcurrency: 2,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/up-retry-1\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        const idx = Number(chunkMatch[1]);
        const count = (attempts.get(idx) ?? 0) + 1;
        attempts.set(idx, count);

        // Chunk 1 fails twice with HTTP 503 before succeeding on attempt 3
        if (idx === 1 && count <= 2) {
          return jsonResponse({ error: "Discord upstream 503" }, 503);
        }
        // Chunk 2 fails once with network TypeError before succeeding on attempt 2
        if (idx === 2 && count === 1) {
          throw new TypeError("Failed to fetch");
        }

        const blob = init?.body as Blob;
        return jsonResponse({ chunkIndex: idx, uploadedBytes: blob.size });
      }

      if (method === "POST" && url === "/api/uploads/up-retry-1/complete") {
        return jsonResponse(
          {
            node: makeNode({ id: "node-flaky", name: "flaky.bin", size: payload.byteLength, totalChunks: 4 }),
            overwritten: false,
          } satisfies CompleteUploadSessionResponse,
          201
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const res = await uploadFileChunked(file, {
      parentId: null,
      maxChunkRetries: 3,
      retryBaseDelayMs: 100,
      fetchImpl,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
      onProgress: (p) => progressEvents.push(p),
    });

    expect(res.node.id).toBe("node-flaky");
    expect(attempts.get(0)).toBe(1);
    expect(attempts.get(1)).toBe(3);
    expect(attempts.get(2)).toBe(2);
    expect(attempts.get(3)).toBe(1);
    expect(sleepCalls.length).toBe(3);

    // Retrying progress events emitted for chunks 1 and 2
    const retryEvents = progressEvents.filter((e) => e.retryingChunk != null);
    expect(retryEvents.some((e) => e.retryingChunk?.chunkIndex === 1 && e.retryingChunk.attempt === 1 && e.retryingChunk.maxAttempts === 3)).toBe(true);
    expect(retryEvents.some((e) => e.retryingChunk?.chunkIndex === 1 && e.retryingChunk.attempt === 2 && e.retryingChunk.maxAttempts === 3)).toBe(true);
    expect(retryEvents.some((e) => e.retryingChunk?.chunkIndex === 2 && e.retryingChunk.attempt === 1 && e.retryingChunk.maxAttempts === 3)).toBe(true);

    // Cleared at completion
    expect(progressEvents[progressEvents.length - 1]!.retryingChunk).toBeNull();
    expect(progressEvents[progressEvents.length - 1]!.percent).toBe(100);
  });

  it("aborts sibling chunks and calls DELETE when a chunk hits non-retryable 409 or 507", async () => {
    for (const statusCode of [409, 507]) {
      const payload = new Uint8Array(6 * 256).fill(0x11);
      const file = makeFile(payload, `fail-${statusCode}.bin`);
      const plan = makeChunkPlan(payload.byteLength, 256);

      let failingChunkAttempts = 0;
      let siblingAborted = false;
      let deleteCalls = 0;
      let deleteSignal: AbortSignal | null | undefined;
      let completeCalled = false;

      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();

        if (method === "POST" && url === "/api/uploads/init") {
          return jsonResponse(
            {
              uploadId: `up-err-${statusCode}`,
              chunks: plan,
              recommendedConcurrency: 3,
            } satisfies InitUploadSessionResponse,
            201
          );
        }

        const chunkMatch = url.match(new RegExp(`^/api/uploads/up-err-${statusCode}/chunks/(\\d+)$`));
        if (method === "PUT" && chunkMatch) {
          const idx = Number(chunkMatch[1]);
          if (idx === 0) {
            failingChunkAttempts += 1;
            return jsonResponse({ error: `Fatal ${statusCode}` }, statusCode);
          }
          // Sibling chunk stays pending until aborted
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                siblingAborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true }
            );
          });
        }

        if (method === "DELETE" && url === `/api/uploads/up-err-${statusCode}`) {
          deleteCalls += 1;
          deleteSignal = init?.signal;
          return new Response(null, { status: 204 });
        }

        if (method === "POST" && url.endsWith("/complete")) {
          completeCalled = true;
          return jsonResponse({}, 201);
        }

        throw new Error(`Unexpected request: ${method} ${url}`);
      };

      await expect(
        uploadFileChunked(file, {
          parentId: null,
          maxChunkRetries: 3,
          fetchImpl,
          sleepImpl: async () => {},
        })
      ).rejects.toSatisfy((err: unknown) => {
        return err instanceof ApiError && err.status === statusCode && err.message === `Fatal ${statusCode}`;
      });

      // Must fail immediately without retrying non-retryable 409/507
      expect(failingChunkAttempts).toBe(1);
      expect(siblingAborted).toBe(true);
      expect(deleteCalls).toBe(1);
      expect(deleteSignal).toBeUndefined();
      expect(completeCalled).toBe(false);
    }
  });

  it("aborts sibling chunks and calls DELETE after exhausting transient retries", async () => {
    const payload = new Uint8Array(4 * 256).fill(0x22);
    const file = makeFile(payload, "exhausted.bin");
    const plan = makeChunkPlan(payload.byteLength, 256);

    let chunk0Attempts = 0;
    let deleteCalls = 0;
    let siblingAborted = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-exhaust-1",
            chunks: plan,
            recommendedConcurrency: 2,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/up-exhaust-1\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        const idx = Number(chunkMatch[1]);
        if (idx === 0) {
          chunk0Attempts += 1;
          return jsonResponse({ error: "Bad Gateway" }, 502);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              siblingAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        });
      }

      if (method === "DELETE" && url === "/api/uploads/up-exhaust-1") {
        deleteCalls += 1;
        return new Response(null, { status: 204 });
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    await expect(
      uploadFileChunked(file, {
        parentId: null,
        maxChunkRetries: 3,
        fetchImpl,
        sleepImpl: async () => {},
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof ApiError && err.status === 502);

    // 1 initial attempt + 3 retries = 4 total attempts
    expect(chunk0Attempts).toBe(4);
    expect(siblingAborted).toBe(true);
    expect(deleteCalls).toBe(1);
  });

  it("cancels in-flight chunk requests and calls DELETE when user aborts via AbortController", async () => {
    const payload = new Uint8Array(4 * 512).fill(0x33);
    const file = makeFile(payload, "cancel-me.bin");
    const plan = makeChunkPlan(payload.byteLength, 512);

    const controller = new AbortController();
    let abortedChunks = 0;
    let startedChunks = 0;
    let deleteCalls = 0;
    let deleteKeepalive: boolean | undefined;
    let deleteSignal: AbortSignal | null | undefined;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-cancel-1",
            chunks: plan,
            recommendedConcurrency: 3,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/up-cancel-1\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        startedChunks += 1;
        if (startedChunks === 2) {
          // Abort once 2 requests are in flight
          queueMicrotask(() => controller.abort());
        }
        return new Promise<Response>((_resolve, reject) => {
          if (init?.signal?.aborted) {
            abortedChunks += 1;
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          init?.signal?.addEventListener(
            "abort",
            () => {
              abortedChunks += 1;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        });
      }

      if (method === "DELETE" && url === "/api/uploads/up-cancel-1") {
        deleteCalls += 1;
        deleteKeepalive = init?.keepalive;
        deleteSignal = init?.signal;
        return new Response(null, { status: 204 });
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    await expect(
      uploadFileChunked(file, {
        parentId: null,
        signal: controller.signal,
        fetchImpl,
        sleepImpl: async () => {},
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 0 &&
        err.aborted === true &&
        err.message === "Đã hủy tải tệp lên"
    );

    expect(abortedChunks).toBeGreaterThanOrEqual(2);
    expect(deleteCalls).toBe(1);
    expect(deleteKeepalive).toBe(true);
    expect(deleteSignal).toBeUndefined();
  });

  it("handles 0-byte files with a single 0-byte chunk cleanly", async () => {
    const file = makeFile(new Uint8Array(0), "empty.txt", "text/plain");
    const progressEvents: ChunkedUploadProgress[] = [];
    let uploadedChunkSize = -1;
    let completeCalled = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        const body = JSON.parse(String(init?.body)) as { size: number; name: string };
        expect(body.size).toBe(0);
        expect(body.name).toBe("empty.txt");
        return jsonResponse(
          {
            uploadId: "up-empty-1",
            chunks: [{ chunkIndex: 0, offset: 0, size: 0 }],
            recommendedConcurrency: 4,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      if (method === "PUT" && url === "/api/uploads/up-empty-1/chunks/0") {
        const blob = init?.body as Blob;
        uploadedChunkSize = blob.size;
        return jsonResponse({ chunkIndex: 0, uploadedBytes: 0 });
      }

      if (method === "POST" && url === "/api/uploads/up-empty-1/complete") {
        completeCalled = true;
        expect(progressEvents.every((e) => e.percent < 100)).toBe(true);
        return jsonResponse(
          {
            node: makeNode({ id: "node-empty", name: "empty.txt", size: 0, totalChunks: 1 }),
            overwritten: false,
          } satisfies CompleteUploadSessionResponse,
          201
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const res = await uploadFileChunked(file, {
      parentId: null,
      fetchImpl,
      sleepImpl: async () => {},
      onProgress: (p) => progressEvents.push(p),
    });

    expect(uploadedChunkSize).toBe(0);
    expect(completeCalled).toBe(true);
    expect(res.node.id).toBe("node-empty");
    expect(res.node.size).toBe(0);
    expect(progressEvents[0]!.percent).toBe(0);
    expect(progressEvents[1]!.percent).toBe(99);
    expect(progressEvents[progressEvents.length - 1]!.percent).toBe(100);
    expect(progressEvents[progressEvents.length - 1]!.completedChunks).toBe(1);
    expect(progressEvents[progressEvents.length - 1]!.totalChunks).toBe(1);
  });

  it("rejects immediately without calling /init if AbortSignal is already aborted", async () => {
    const file = makeFile(new Uint8Array(128), "pre-aborted.bin");
    const controller = new AbortController();
    controller.abort();

    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1;
      return jsonResponse({}, 200);
    };

    await expect(
      uploadFileChunked(file, {
        parentId: null,
        signal: controller.signal,
        fetchImpl,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 0 && err.aborted === true
    );
    expect(fetchCalls).toBe(0);
  });

  it("caps worker concurrency at options.maxConcurrency even if recommendedConcurrency is higher", async () => {
    const payload = new Uint8Array(6 * 256).fill(0x55);
    const file = makeFile(payload, "capped.bin");
    const plan = makeChunkPlan(payload.byteLength, 256);

    let inFlight = 0;
    let peakInFlight = 0;
    let completeAttempts = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-cap-1",
            chunks: plan,
            recommendedConcurrency: 10,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/up-cap-1\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return jsonResponse({ chunkIndex: Number(chunkMatch[1]), uploadedBytes: 256 });
      }

      if (method === "POST" && url === "/api/uploads/up-cap-1/complete") {
        completeAttempts += 1;
        if (completeAttempts === 1) {
          return jsonResponse({ error: "Temporary 503" }, 503);
        }
        return jsonResponse(
          {
            node: makeNode({ id: "node-cap", name: "capped.bin", size: payload.byteLength, totalChunks: 6 }),
            overwritten: false,
          } satisfies CompleteUploadSessionResponse,
          201
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const res = await uploadFileChunked(file, {
      parentId: null,
      maxConcurrency: 2,
      fetchImpl,
      sleepImpl: async () => {},
    });

    expect(peakInFlight).toBe(2);
    expect(completeAttempts).toBe(2);
    expect(res.node.id).toBe("node-cap");
  });
});
