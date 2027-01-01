import { describe, expect, it } from "vitest";
import {
  ApiError,
  type ChunkedUploadProgress,
  ClientConcurrencyPool,
  ClientUploadQueue,
  DEFAULT_CLIENT_MAX_CONCURRENCY,
  type UploadFileChunkedOptions,
  normalizeUploadDestinationKey,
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

  it("allows recommendedConcurrency up to 16 by default and fires onSessionInitialized", async () => {
    const chunkCount = 14;
    const chunkSize = 256;
    const payload = new Uint8Array(chunkCount * chunkSize).fill(0x66);
    const file = makeFile(payload, "fast-12.bin");
    const plan = makeChunkPlan(payload.byteLength, chunkSize);

    let inFlight = 0;
    let peakInFlight = 0;
    let initializedSession: InitUploadSessionResponse | null = null;
    const waveGates: Array<() => void> = [];
    let releasedWave = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-12-1",
            chunks: plan,
            recommendedConcurrency: 12,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/up-12-1\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);

        if (!releasedWave) {
          if (inFlight < 12) {
            await new Promise<void>((resolve) => {
              waveGates.push(resolve);
            });
          } else {
            releasedWave = true;
            while (waveGates.length > 0) {
              waveGates.shift()!();
            }
          }
        }

        inFlight -= 1;
        return jsonResponse({ chunkIndex: Number(chunkMatch[1]), uploadedBytes: chunkSize });
      }

      if (method === "POST" && url === "/api/uploads/up-12-1/complete") {
        return jsonResponse(
          {
            node: makeNode({
              id: "node-fast-12",
              name: "fast-12.bin",
              size: payload.byteLength,
              totalChunks: chunkCount,
            }),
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
      onSessionInitialized: (session) => {
        initializedSession = session;
      },
    });

    expect(res.node.id).toBe("node-fast-12");
    expect(initializedSession).toEqual({
      uploadId: "up-12-1",
      chunks: plan,
      recommendedConcurrency: 12,
    });
    expect(peakInFlight).toBe(12);
  });

  it("runs 8 single-chunk files in parallel up to shared ClientConcurrencyPool limit of 4", async () => {
    const pool = new ClientConcurrencyPool(4);
    let inFlight = 0;
    let peakInFlight = 0;
    let releasedWave = false;
    const waveGates: Array<() => void> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        const body = JSON.parse(String(init?.body)) as { name: string; size: number };
        return jsonResponse(
          {
            uploadId: `up-${body.name}`,
            chunks: [{ chunkIndex: 0, offset: 0, size: body.size }],
            recommendedConcurrency: 12,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/(up-[^/]+)\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);

        if (!releasedWave) {
          if (inFlight < 4) {
            await new Promise<void>((resolve) => {
              waveGates.push(resolve);
            });
          } else {
            releasedWave = true;
            while (waveGates.length > 0) {
              waveGates.shift()!();
            }
          }
        }

        const blob = init?.body as Blob;
        inFlight -= 1;
        return jsonResponse({ chunkIndex: Number(chunkMatch[2]), uploadedBytes: blob.size });
      }

      const completeMatch = url.match(/^\/api\/uploads\/(up-[^/]+)\/complete$/);
      if (method === "POST" && completeMatch) {
        const id = completeMatch[1]!;
        return jsonResponse(
          {
            node: makeNode({ id: `node-${id}`, name: id, size: 128, totalChunks: 1 }),
            overwritten: false,
          } satisfies CompleteUploadSessionResponse,
          201
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const files = Array.from({ length: 8 }, (_, i) =>
      makeFile(new Uint8Array(128).fill(i), `tiny-${i}.bin`)
    );

    const results = await Promise.all(
      files.map((file) =>
        uploadFileChunked(file, {
          parentId: null,
          concurrencyPool: pool,
          fetchImpl,
          sleepImpl: async () => {},
        })
      )
    );

    expect(results).toHaveLength(8);
    expect(peakInFlight).toBe(4);
    expect(pool.activeCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
  });

  it("caps 3 multi-chunk files at shared pool limit 5 and isolates single-file cancellation", async () => {
    const pool = new ClientConcurrencyPool(5);
    let inFlight = 0;
    let peakInFlight = 0;
    const cancelController = new AbortController();
    const deletedSessions: string[] = [];
    let observedPoolFull = false;
    const releaseWaiters: Array<() => void> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        const body = JSON.parse(String(init?.body)) as { name: string; size: number };
        return jsonResponse(
          {
            uploadId: `up-${body.name}`,
            chunks: makeChunkPlan(body.size, 256),
            recommendedConcurrency: 6,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/(up-[^/]+)\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        const chunkIndex = Number(chunkMatch[2]);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);

        try {
          if (!observedPoolFull) {
            if (inFlight < 5) {
              await new Promise<void>((resolve, reject) => {
                const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
                if (init?.signal?.aborted) {
                  onAbort();
                  return;
                }
                init?.signal?.addEventListener("abort", onAbort, { once: true });
                releaseWaiters.push(() => {
                  init?.signal?.removeEventListener("abort", onAbort);
                  resolve();
                });
              });
            } else {
              observedPoolFull = true;
              // Cancel file 1 while all 5 pool slots are busy
              cancelController.abort();
              while (releaseWaiters.length > 0) {
                releaseWaiters.shift()!();
              }
            }
          }

          if (init?.signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }

          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              clearTimeout(t);
              reject(new DOMException("Aborted", "AbortError"));
            };
            const t = setTimeout(() => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolve();
            }, 2);
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          });

          return jsonResponse({ chunkIndex, uploadedBytes: 256 });
        } finally {
          inFlight -= 1;
        }
      }

      const deleteMatch = url.match(/^\/api\/uploads\/(up-[^/]+)$/);
      if (method === "DELETE" && deleteMatch) {
        deletedSessions.push(deleteMatch[1]!);
        return new Response(null, { status: 204 });
      }

      const completeMatch = url.match(/^\/api\/uploads\/(up-[^/]+)\/complete$/);
      if (method === "POST" && completeMatch) {
        const uploadId = completeMatch[1]!;
        return jsonResponse(
          {
            node: makeNode({ id: `node-${uploadId}`, name: uploadId, size: 1024, totalChunks: 4 }),
            overwritten: false,
          } satisfies CompleteUploadSessionResponse,
          201
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const fileA = makeFile(new Uint8Array(4 * 256).fill(1), "multi-a.bin");
    const fileB = makeFile(new Uint8Array(4 * 256).fill(2), "multi-b.bin");
    const fileC = makeFile(new Uint8Array(4 * 256).fill(3), "multi-c.bin");

    const [resA, resB, resC] = await Promise.allSettled([
      uploadFileChunked(fileA, {
        parentId: null,
        concurrencyPool: pool,
        fetchImpl,
        sleepImpl: async () => {},
      }),
      uploadFileChunked(fileB, {
        parentId: null,
        signal: cancelController.signal,
        concurrencyPool: pool,
        fetchImpl,
        sleepImpl: async () => {},
      }),
      uploadFileChunked(fileC, {
        parentId: null,
        concurrencyPool: pool,
        fetchImpl,
        sleepImpl: async () => {},
      }),
    ]);

    expect(peakInFlight).toBeLessThanOrEqual(5);
    expect(peakInFlight).toBe(5);
    expect(resA.status).toBe("fulfilled");
    expect(resC.status).toBe("fulfilled");
    expect(resB.status).toBe("rejected");
    if (resB.status === "rejected") {
      expect(resB.reason).toBeInstanceOf(ApiError);
      expect((resB.reason as ApiError).aborted).toBe(true);
    }
    expect(deletedSessions).toEqual(["up-multi-b.bin"]);
    expect(pool.activeCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
  });

  it("releases ClientConcurrencyPool slot before sleeping during chunk retry backoff", async () => {
    const pool = new ClientConcurrencyPool(1);
    let fileAChunkAttempts = 0;
    let fileBCompletedWhileASleeping = false;
    let activeCountDuringASleep = -1;
    let releaseASleep!: () => void;
    let aEnteredSleep!: () => void;
    const aEnteredSleepPromise = new Promise<void>((resolve) => {
      aEnteredSleep = resolve;
    });
    const aSleepGate = new Promise<void>((resolve) => {
      releaseASleep = resolve;
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        const body = JSON.parse(String(init?.body)) as { name: string; size: number };
        return jsonResponse(
          {
            uploadId: `up-${body.name}`,
            chunks: [{ chunkIndex: 0, offset: 0, size: body.size }],
            recommendedConcurrency: 1,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      if (method === "PUT" && url === "/api/uploads/up-retry-a.bin/chunks/0") {
        fileAChunkAttempts += 1;
        if (fileAChunkAttempts === 1) {
          return jsonResponse({ error: "Temporary 503" }, 503);
        }
        return jsonResponse({ chunkIndex: 0, uploadedBytes: 128 });
      }

      if (method === "PUT" && url === "/api/uploads/up-other-b.bin/chunks/0") {
        return jsonResponse({ chunkIndex: 0, uploadedBytes: 128 });
      }

      const completeMatch = url.match(/^\/api\/uploads\/(up-[^/]+)\/complete$/);
      if (method === "POST" && completeMatch) {
        return jsonResponse(
          {
            node: makeNode({ id: `node-${completeMatch[1]}`, size: 128, totalChunks: 1 }),
            overwritten: false,
          } satisfies CompleteUploadSessionResponse,
          201
        );
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const fileA = makeFile(new Uint8Array(128).fill(0xaa), "retry-a.bin");
    const fileB = makeFile(new Uint8Array(128).fill(0xbb), "other-b.bin");

    const uploadAPromise = uploadFileChunked(fileA, {
      parentId: null,
      concurrencyPool: pool,
      maxChunkRetries: 2,
      fetchImpl,
      sleepImpl: async () => {
        activeCountDuringASleep = pool.activeCount;
        aEnteredSleep();
        await aSleepGate;
      },
    });

    await aEnteredSleepPromise;
    expect(activeCountDuringASleep).toBe(0);

    // While file A is sleeping in retry backoff, file B must be able to acquire the sole pool slot and finish
    const resultB = await uploadFileChunked(fileB, {
      parentId: null,
      concurrencyPool: pool,
      fetchImpl,
      sleepImpl: async () => {},
    });
    expect(resultB.node.id).toBe("node-up-other-b.bin");
    fileBCompletedWhileASleeping = true;

    releaseASleep();
    const resultA = await uploadAPromise;
    expect(fileBCompletedWhileASleeping).toBe(true);
    expect(fileAChunkAttempts).toBe(2);
    expect(resultA.node.id).toBe("node-up-retry-a.bin");
    expect(pool.activeCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
  });

  it("streams smooth XHR byte-level progress, throttles intermediate ticks, and resets cleanly on retry", async () => {
    class FakeXhr {
      method = "";
      url = "";
      withCredentials = false;
      headers: Record<string, string> = {};
      status = 0;
      responseText = "";
      responseHeaders: Record<string, string> = {};
      aborted = false;
      sentBody: Blob | null = null;
      upload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }

      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }

      getResponseHeader(name: string): string | null {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(this.responseHeaders)) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      }

      send(body: Blob) {
        this.sentBody = body;
        onXhrSend(this);
      }

      abort() {
        this.aborted = true;
        this.onabort?.();
      }

      emitUploadProgress(loaded: number, total: number) {
        this.upload.onprogress?.({
          loaded,
          total,
          lengthComputable: true,
        } as ProgressEvent);
      }

      respond(status: number, body: unknown, headers: Record<string, string> = {}) {
        this.status = status;
        this.responseText = typeof body === "string" ? body : JSON.stringify(body);
        this.responseHeaders = headers;
        this.onload?.();
      }

      failNetwork() {
        this.onerror?.();
      }
    }

    const totalSize = 2000;
    const payload = new Uint8Array(totalSize).fill(0x77);
    const file = makeFile(payload, "xhr-smooth.bin");
    const plan = makeChunkPlan(totalSize, 1000);

    let fakeNow = 50_000;
    const sleepCalls: number[] = [];
    const progressEvents: ChunkedUploadProgress[] = [];
    const chunkAttempts = new Map<number, number>();
    const activeXhrs: FakeXhr[] = [];

    const onXhrSend = (xhr: FakeXhr) => {
      activeXhrs.push(xhr);
      const match = xhr.url.match(/\/chunks\/(\d+)$/);
      const chunkIdx = Number(match![1]);
      const attempt = (chunkAttempts.get(chunkIdx) ?? 0) + 1;
      chunkAttempts.set(chunkIdx, attempt);

      queueMicrotask(() => {
        if (chunkIdx === 0) {
          // Tick 1 at t+100ms: 250/1000 -> emits immediately
          fakeNow += 100;
          xhr.emitUploadProgress(250, 1000);
          // Tick 2 at t+120ms (+20ms, inside 80ms throttle window): 500/1000 -> throttled
          fakeNow += 20;
          xhr.emitUploadProgress(500, 1000);
          // Tick 3 at t+200ms (+100ms from tick 1): 750/1000 -> emits
          fakeNow += 80;
          xhr.emitUploadProgress(750, 1000);
          // Confirm HTTP 200
          fakeNow += 100;
          xhr.respond(200, { chunkIndex: 0, uploadedBytes: 1000 });
        } else if (chunkIdx === 1 && attempt === 1) {
          // Partially upload 600 bytes, then hit HTTP 503 with Retry-After: 2
          fakeNow += 100;
          xhr.emitUploadProgress(600, 1000);
          fakeNow += 50;
          xhr.respond(503, { error: "Upstream 503" }, { "Retry-After": "2" });
        } else if (chunkIdx === 1 && attempt === 2) {
          // Partially upload 400 bytes, then hit network error
          fakeNow += 100;
          xhr.emitUploadProgress(400, 1000);
          fakeNow += 50;
          xhr.failNetwork();
        } else {
          // Attempt 3 succeeds
          fakeNow += 100;
          xhr.emitUploadProgress(500, 1000);
          fakeNow += 100;
          xhr.respond(200, { chunkIndex: 1, uploadedBytes: 1000 });
        }
      });
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-xhr-1",
            chunks: plan,
            recommendedConcurrency: 1,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      if (method === "POST" && url === "/api/uploads/up-xhr-1/complete") {
        return jsonResponse(
          {
            node: makeNode({ id: "node-xhr-1", name: "xhr-smooth.bin", size: totalSize, totalChunks: 2 }),
            overwritten: false,
          } satisfies CompleteUploadSessionResponse,
          201
        );
      }

      throw new Error(`Unexpected fetch request (chunks must use XHR): ${method} ${url}`);
    };

    const result = await uploadFileChunked(file, {
      parentId: null,
      maxChunkRetries: 3,
      retryBaseDelayMs: 100,
      fetchImpl,
      xhrFactory: () => new FakeXhr() as unknown as XMLHttpRequest,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
      nowImpl: () => fakeNow,
      onProgress: (p) => progressEvents.push(p),
    });

    expect(result.node.id).toBe("node-xhr-1");
    expect(activeXhrs).toHaveLength(4);
    expect(activeXhrs[0]!.withCredentials).toBe(true);
    expect(activeXhrs[0]!.headers["Content-Type"]).toBe("application/octet-stream");

    // Intermediate onprogress events for chunk 0: confirmedBytes stayed 0 while loadedBytes grew smoothly
    const chunk0Intermediate = progressEvents.filter(
      (e) => e.confirmedBytes === 0 && (e.loadedBytes ?? 0) > 0
    );
    expect(chunk0Intermediate.map((e) => e.loadedBytes)).toEqual([250, 750]); // 500 was throttled!
    expect(chunk0Intermediate[0]!.percent).toBe(13); // Math.round(250/2000 * 100)
    expect(chunk0Intermediate[1]!.percent).toBe(38); // Math.round(750/2000 * 100)
    expect(chunk0Intermediate[0]!.speedBytesPerSec).toBeGreaterThan(0);
    expect(chunk0Intermediate[0]!.etaSeconds).not.toBeNull();

    // Retry-After: 2 honored (>= 2000ms)
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(2000);

    // On chunk 1 retries, loadedBytes dropped cleanly back to confirmedBytes (1000) before growing smoothly on the next attempt
    const retryEvents = progressEvents.filter((e) => e.retryingChunk?.chunkIndex === 1);
    expect(retryEvents).toHaveLength(4);
    expect(retryEvents[0]!.retryingChunk?.attempt).toBe(1);
    expect(retryEvents[0]!.loadedBytes).toBe(1000);
    expect(retryEvents[0]!.confirmedBytes).toBe(1000);
    expect(retryEvents[0]!.percent).toBe(50);
    // Attempt 2 in-flight progress (400 bytes on top of 1000 confirmed)
    expect(retryEvents[1]!.loadedBytes).toBe(1400);
    expect(retryEvents[1]!.confirmedBytes).toBe(1000);
    // Attempt 2 network failure resets loadedBytes back to 1000
    expect(retryEvents[2]!.retryingChunk?.attempt).toBe(2);
    expect(retryEvents[2]!.loadedBytes).toBe(1000);
    expect(retryEvents[2]!.confirmedBytes).toBe(1000);
    // Attempt 3 in-flight progress (500 bytes on top of 1000 confirmed)
    expect(retryEvents[3]!.loadedBytes).toBe(1500);
    expect(retryEvents[3]!.confirmedBytes).toBe(1000);

    // Final event hits 100% with full loadedBytes & confirmedBytes
    const last = progressEvents[progressEvents.length - 1]!;
    expect(last.percent).toBe(100);
    expect(last.confirmedBytes).toBe(totalSize);
    expect(last.loadedBytes).toBe(totalSize);
    expect(last.retryingChunk).toBeNull();
  });

  it("calls xhr.abort() and cleans up session when aborted during XHR chunk upload", async () => {
    let xhrAborted = false;
    let deleteCalls = 0;
    const controller = new AbortController();

    class AbortableFakeXhr {
      withCredentials = false;
      status = 0;
      responseText = "";
      upload: { onprogress: ((ev: ProgressEvent) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader() {}
      getResponseHeader() {
        return null;
      }

      send() {
        queueMicrotask(() => {
          this.upload.onprogress?.({ loaded: 128, total: 512, lengthComputable: true } as ProgressEvent);
          controller.abort();
        });
      }

      abort() {
        xhrAborted = true;
        this.onabort?.();
      }
    }

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-xhr-abort",
            chunks: [{ chunkIndex: 0, offset: 0, size: 512 }],
            recommendedConcurrency: 1,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      if (method === "DELETE" && url === "/api/uploads/up-xhr-abort") {
        deleteCalls += 1;
        return new Response(null, { status: 204 });
      }

      throw new Error(`Unexpected fetch request: ${method} ${url}`);
    };

    const file = makeFile(new Uint8Array(512).fill(0x99), "abort-xhr.bin");

    await expect(
      uploadFileChunked(file, {
        parentId: null,
        signal: controller.signal,
        fetchImpl,
        xhrFactory: () => new AbortableFakeXhr() as unknown as XMLHttpRequest,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.status === 0 && err.aborted === true
    );

    expect(xhrAborted).toBe(true);
    expect(deleteCalls).toBe(1);
  });
});

describe("ClientConcurrencyPool", () => {
  it("clamps initial and updated limits and tracks activeCount / waitingCount accurately", async () => {
    const clampedZero = new ClientConcurrencyPool(0);
    expect(clampedZero.limit).toBe(1);
    const clampedNeg = new ClientConcurrencyPool(-5);
    expect(clampedNeg.limit).toBe(1);
    const clampedFloat = new ClientConcurrencyPool(3.9);
    expect(clampedFloat.limit).toBe(3);

    const pool = new ClientConcurrencyPool(2);
    expect(pool.limit).toBe(2);
    expect(pool.activeCount).toBe(0);
    expect(pool.waitingCount).toBe(0);

    await pool.acquire();
    await pool.acquire();
    expect(pool.activeCount).toBe(2);
    expect(pool.waitingCount).toBe(0);

    const order: string[] = [];
    const p1 = pool.acquire().then(() => order.push("w1"));
    const p2 = pool.acquire().then(() => order.push("w2"));
    expect(pool.waitingCount).toBe(2);

    // Increasing limit immediately wakes queued waiters in FIFO order
    pool.setLimit(4);
    await Promise.all([p1, p2]);
    expect(order).toEqual(["w1", "w2"]);
    expect(pool.limit).toBe(4);
    expect(pool.activeCount).toBe(4);
    expect(pool.waitingCount).toBe(0);

    pool.release();
    pool.release();
    pool.release();
    pool.release();
    expect(pool.activeCount).toBe(0);
  });

  it("does not over-admit queued waiters when setLimit lowers capacity below activeCount", async () => {
    const pool = new ClientConcurrencyPool(4);
    await pool.acquire();
    await pool.acquire();
    await pool.acquire();
    await pool.acquire();
    expect(pool.activeCount).toBe(4);

    let w1Resolved = false;
    let w2Resolved = false;
    const w1 = pool.acquire().then(() => {
      w1Resolved = true;
    });
    const w2 = pool.acquire().then(() => {
      w2Resolved = true;
    });
    expect(pool.waitingCount).toBe(2);

    // Shrink limit from 4 -> 2 while 4 slots are active
    pool.setLimit(2);
    expect(pool.limit).toBe(2);
    expect(pool.activeCount).toBe(4);

    // First release: active 4 -> 3 (still > 2), no waiter woken
    pool.release();
    await Promise.resolve();
    expect(pool.activeCount).toBe(3);
    expect(w1Resolved).toBe(false);
    expect(pool.waitingCount).toBe(2);

    // Second release: active 3 -> 2 (still == 2), no waiter woken
    pool.release();
    await Promise.resolve();
    expect(pool.activeCount).toBe(2);
    expect(w1Resolved).toBe(false);
    expect(pool.waitingCount).toBe(2);

    // Third release: active 2 -> 1 (< 2), wakes w1 only -> active becomes 2
    pool.release();
    await w1;
    expect(w1Resolved).toBe(true);
    expect(w2Resolved).toBe(false);
    expect(pool.activeCount).toBe(2);
    expect(pool.waitingCount).toBe(1);

    // Fourth release: wakes w2 -> active stays 2
    pool.release();
    await w2;
    expect(w2Resolved).toBe(true);
    expect(pool.activeCount).toBe(2);
    expect(pool.waitingCount).toBe(0);

    pool.release();
    pool.release();
    expect(pool.activeCount).toBe(0);
  });

  it("handles pre-aborted and queued-aborted AbortSignals without leaking slots", async () => {
    const pool = new ClientConcurrencyPool(1);

    // Already-aborted signal rejects immediately without touching activeCount
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(pool.acquire(preAborted.signal)).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.aborted === true
    );
    expect(pool.activeCount).toBe(0);
    expect(pool.waitingCount).toBe(0);

    // Hold the sole slot
    await pool.acquire();
    expect(pool.activeCount).toBe(1);

    const c1 = new AbortController();
    const w1 = pool.acquire(c1.signal);
    let w2Acquired = false;
    const w2 = pool.acquire().then(() => {
      w2Acquired = true;
    });
    expect(pool.waitingCount).toBe(2);

    // Abort w1 while queued
    c1.abort();
    await expect(w1).rejects.toSatisfy(
      (err: unknown) => err instanceof ApiError && err.aborted === true
    );
    expect(pool.activeCount).toBe(1);
    expect(pool.waitingCount).toBe(1);
    expect(w2Acquired).toBe(false);

    // Releasing sole slot must wake w2 cleanly
    pool.release();
    await w2;
    expect(w2Acquired).toBe(true);
    expect(pool.activeCount).toBe(1);
    expect(pool.waitingCount).toBe(0);

    pool.release();
    expect(pool.activeCount).toBe(0);
  });

  it("defaults to DEFAULT_CLIENT_MAX_CONCURRENCY (16) for default and non-finite initial limits", () => {
    expect(DEFAULT_CLIENT_MAX_CONCURRENCY).toBe(16);

    const defaultPool = new ClientConcurrencyPool();
    expect(defaultPool.limit).toBe(DEFAULT_CLIENT_MAX_CONCURRENCY);

    const nanPool = new ClientConcurrencyPool(Number.NaN);
    expect(nanPool.limit).toBe(DEFAULT_CLIENT_MAX_CONCURRENCY);

    const infPool = new ClientConcurrencyPool(Number.POSITIVE_INFINITY);
    expect(infPool.limit).toBe(DEFAULT_CLIENT_MAX_CONCURRENCY);
  });

  it("caps uploadFileChunked default concurrency at DEFAULT_CLIENT_MAX_CONCURRENCY (16)", async () => {
    const chunkCount = 20;
    const chunkSize = 64;
    const payload = new Uint8Array(chunkCount * chunkSize).fill(0x42);
    const file = makeFile(payload, "default-cap-16.bin");
    const plan = makeChunkPlan(payload.byteLength, chunkSize);

    let inFlight = 0;
    let peakInFlight = 0;
    let releasedWave = false;
    const waveGates: Array<() => void> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        return jsonResponse(
          {
            uploadId: "up-cap-default-16",
            chunks: plan,
            recommendedConcurrency: 24,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/up-cap-default-16\/chunks\/(\d+)$/);
      if (method === "PUT" && chunkMatch) {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);

        if (!releasedWave) {
          if (inFlight < DEFAULT_CLIENT_MAX_CONCURRENCY) {
            await new Promise<void>((resolve) => {
              waveGates.push(resolve);
            });
          } else {
            releasedWave = true;
            while (waveGates.length > 0) {
              waveGates.shift()!();
            }
          }
        }

        inFlight -= 1;
        return jsonResponse({ chunkIndex: Number(chunkMatch[1]), uploadedBytes: chunkSize });
      }

      if (method === "POST" && url === "/api/uploads/up-cap-default-16/complete") {
        return jsonResponse(
          {
            node: makeNode({
              id: "node-cap-default-16",
              name: "default-cap-16.bin",
              size: payload.byteLength,
              totalChunks: chunkCount,
            }),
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
    });

    expect(res.node.id).toBe("node-cap-default-16");
    expect(peakInFlight).toBe(DEFAULT_CLIENT_MAX_CONCURRENCY);
  });
});

describe("ClientUploadQueue", () => {
  it("normalizes destination keys with root fallback and trimmed filenames", () => {
    expect(normalizeUploadDestinationKey(null, "same.bin")).toBe("__root__::same.bin");
    expect(normalizeUploadDestinationKey(null, "  same.bin  ")).toBe("__root__::same.bin");
    expect(normalizeUploadDestinationKey("folder-1", "same.bin")).toBe("folder-1::same.bin");
    expect(normalizeUploadDestinationKey("folder-1", " same.bin\t")).toBe("folder-1::same.bin");
  });

  it("serializes same-destination uploads so newer upload commits last while distinct destinations run in parallel", async () => {
    const events: string[] = [];
    let releaseFirstSame!: () => void;
    let firstSameStarted!: () => void;
    let otherStarted!: () => void;
    let otherFolderSameStarted!: () => void;

    const firstSameStartedPromise = new Promise<void>((r) => {
      firstSameStarted = r;
    });
    const otherStartedPromise = new Promise<void>((r) => {
      otherStarted = r;
    });
    const otherFolderSameStartedPromise = new Promise<void>((r) => {
      otherFolderSameStarted = r;
    });
    const firstSameGate = new Promise<void>((r) => {
      releaseFirstSame = r;
    });

    let sameStartCount = 0;

    const queue = new ClientUploadQueue({
      uploadImpl: async (file, opts) => {
        const key = normalizeUploadDestinationKey(opts.parentId, file.name);
        if (key === "folder-1::same.bin") {
          sameStartCount += 1;
          const seq = sameStartCount;
          events.push(`start:same#${seq}`);
          if (seq === 1) {
            firstSameStarted();
            // Slow first upload
            await firstSameGate;
          }
          // Second upload is fast (no gate)
          events.push(`finish:same#${seq}`);
          return {
            node: makeNode({ id: `node-same-${seq}`, parentId: opts.parentId, name: file.name.trim() }),
            overwritten: seq > 1,
          };
        }

        if (key === "folder-1::other.bin") {
          events.push("start:other");
          otherStarted();
          events.push("finish:other");
          return {
            node: makeNode({ id: "node-other", parentId: opts.parentId, name: file.name }),
            overwritten: false,
          };
        }

        if (key === "folder-2::same.bin") {
          events.push("start:folder2-same");
          otherFolderSameStarted();
          events.push("finish:folder2-same");
          return {
            node: makeNode({ id: "node-folder2-same", parentId: opts.parentId, name: file.name }),
            overwritten: false,
          };
        }

        throw new Error(`Unexpected destination key: ${key}`);
      },
    });

    const slowSame = makeFile(new Uint8Array(64).fill(1), "same.bin");
    const fastSameTrimmed = makeFile(new Uint8Array(64).fill(2), "  same.bin  ");
    const otherFile = makeFile(new Uint8Array(64).fill(3), "other.bin");
    const otherFolderSame = makeFile(new Uint8Array(64).fill(4), "same.bin");

    // Overlapping batches: batch 1 starts slow same.bin; batch 2 enqueues fast same.bin + distinct destinations
    const batch1Promise = queue.enqueue([{ id: "b1-same", file: slowSame, parentId: "folder-1" }]);
    await firstSameStartedPromise;

    const batch2Promise = queue.enqueue([
      { id: "b2-same", file: fastSameTrimmed, parentId: "folder-1" },
      { id: "b2-other", file: otherFile, parentId: "folder-1" },
      { id: "b2-f2-same", file: otherFolderSame, parentId: "folder-2" },
    ]);

    // Distinct destinations ("other.bin" in same folder and "same.bin" in another folder) run in parallel with first same.bin
    await Promise.all([otherStartedPromise, otherFolderSameStartedPromise]);
    await Promise.resolve();

    // Second same.bin MUST NOT have started while first same.bin is still active
    expect(sameStartCount).toBe(1);
    expect(events).not.toContain("start:same#2");
    expect(queue.activeDestinations.has("folder-1::same.bin")).toBe(true);
    expect(queue.pendingCount).toBe(1);

    // Release slow first upload -> second upload now starts and commits last
    releaseFirstSame();
    const [summary1, summary2] = await Promise.all([batch1Promise, batch2Promise]);

    expect(summary1).toMatchObject({ total: 1, succeeded: 1, failed: 0, cancelled: 0, disposed: false });
    expect(summary2).toMatchObject({ total: 3, succeeded: 3, failed: 0, cancelled: 0, disposed: false });
    expect(events.indexOf("finish:same#1")).toBeLessThan(events.indexOf("start:same#2"));
    expect(events.indexOf("start:other")).toBeLessThan(events.indexOf("finish:same#1"));
    expect(events.indexOf("start:folder2-same")).toBeLessThan(events.indexOf("finish:same#1"));
    expect(events[events.length - 1]).toBe("finish:same#2");
    expect(queue.activeCount).toBe(0);
    expect(queue.pendingCount).toBe(0);
    expect(queue.activeDestinations.size).toBe(0);
  });

  it("releases destination lock immediately when active upload is cancelled or fails, and re-pumps when a queued task is cancelled", async () => {
    // Part A: cancelling active upload unlocks second upload for same destination
    let startedFirst!: () => void;
    const startedFirstPromise = new Promise<void>((r) => {
      startedFirst = r;
    });
    const cancelledIds: string[] = [];
    const completedIds: string[] = [];
    let attempt = 0;

    const cancelQueue = new ClientUploadQueue({
      onItemCancelled: (item) => cancelledIds.push(item.id),
      onItemComplete: (item) => completedIds.push(item.id),
      uploadImpl: async (file, opts) => {
        attempt += 1;
        if (attempt === 1) {
          startedFirst();
          return await new Promise<CompleteUploadSessionResponse>((_resolve, reject) => {
            opts.signal?.addEventListener(
              "abort",
              () => reject(new ApiError("Đã hủy tải tệp lên", 0, true)),
              { once: true }
            );
          });
        }
        return {
          node: makeNode({ id: `node-${attempt}`, name: file.name }),
          overwritten: true,
        };
      },
    });

    const f1 = makeFile(new Uint8Array(32).fill(1), "dup.bin");
    const f2 = makeFile(new Uint8Array(32).fill(2), "dup.bin");
    const f3 = makeFile(new Uint8Array(32).fill(3), "dup.bin");

    const cancelBatchPromise = cancelQueue.enqueue([
      { id: "item-1", file: f1, parentId: null },
      { id: "item-2", file: f2, parentId: null },
      { id: "item-3", file: f3, parentId: null },
    ]);

    await startedFirstPromise;
    expect(cancelQueue.pendingCount).toBe(2);

    // Cancel queued item-2 first: removed immediately without waiting for item-1
    expect(cancelQueue.cancel("item-2")).toBe(true);
    expect(cancelledIds).toEqual(["item-2"]);
    expect(cancelQueue.pendingCount).toBe(1);

    // Cancel active item-1: releases destination lock so item-3 runs and completes
    expect(cancelQueue.cancel("item-1")).toBe(true);
    const cancelSummary = await cancelBatchPromise;

    expect(cancelSummary).toMatchObject({
      total: 3,
      succeeded: 1,
      failed: 0,
      cancelled: 2,
      disposed: false,
    });
    expect(cancelledIds).toEqual(["item-2", "item-1"]);
    expect(completedIds).toEqual(["item-3"]);
    expect(cancelQueue.activeDestinations.size).toBe(0);

    // Part B: failing active upload unlocks queued upload for same destination
    const failedIds: string[] = [];
    const recoveredIds: string[] = [];
    let failAttempt = 0;

    const failQueue = new ClientUploadQueue({
      onItemError: (item) => failedIds.push(item.id),
      onItemComplete: (item) => recoveredIds.push(item.id),
      uploadImpl: async (file) => {
        failAttempt += 1;
        if (failAttempt === 1) {
          throw new ApiError("Server failure", 500);
        }
        return {
          node: makeNode({ id: "node-recovered", name: file.name }),
          overwritten: true,
        };
      },
    });

    const failSummary = await failQueue.enqueue([
      { id: "fail-1", file: f1, parentId: "folder-x" },
      { id: "ok-2", file: f2, parentId: "folder-x" },
    ]);

    expect(failSummary).toMatchObject({
      total: 2,
      succeeded: 1,
      failed: 1,
      cancelled: 0,
      disposed: false,
    });
    expect(failedIds).toEqual(["fail-1"]);
    expect(recoveredIds).toEqual(["ok-2"]);
    expect(failQueue.activeDestinations.size).toBe(0);
  });

  it("disposes cleanly on unmount: aborts active uploads, drains pending without starting, resolves batches, suppresses callbacks, and ignores post-dispose enqueues", async () => {
    const startedIds: string[] = [];
    const deletedSessions: string[] = [];
    const callbackEvents: string[] = [];
    const activeAbortObserved: string[] = [];
    let activeStartedCount = 0;
    let bothActiveStarted!: () => void;
    const bothActiveStartedPromise = new Promise<void>((r) => {
      bothActiveStarted = r;
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (method === "POST" && url === "/api/uploads/init") {
        const body = JSON.parse(String(init?.body)) as { name: string; size: number };
        startedIds.push(body.name);
        return jsonResponse(
          {
            uploadId: `up-${body.name}`,
            chunks: [{ chunkIndex: 0, offset: 0, size: body.size }],
            recommendedConcurrency: 2,
          } satisfies InitUploadSessionResponse,
          201
        );
      }

      const chunkMatch = url.match(/^\/api\/uploads\/(up-[^/]+)\/chunks\/0$/);
      if (method === "PUT" && chunkMatch) {
        activeStartedCount += 1;
        if (activeStartedCount === 2) {
          bothActiveStarted();
        }
        return new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            activeAbortObserved.push(chunkMatch[1]!);
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      }

      const deleteMatch = url.match(/^\/api\/uploads\/(up-[^/]+)$/);
      if (method === "DELETE" && deleteMatch) {
        deletedSessions.push(deleteMatch[1]!);
        return new Response(null, { status: 204 });
      }

      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const queue = new ClientUploadQueue({
      maxConcurrency: 2,
      uploadOptions: {
        fetchImpl,
        sleepImpl: async () => {},
      },
      onSessionInitialized: (item) => callbackEvents.push(`init:${item.id}`),
      onProgress: (itemId) => callbackEvents.push(`progress:${itemId}`),
      onItemComplete: (item) => callbackEvents.push(`complete:${item.id}`),
      onItemError: (item) => callbackEvents.push(`error:${item.id}`),
      onItemCancelled: (item) => callbackEvents.push(`cancel:${item.id}`),
      onBatchComplete: () => callbackEvents.push("batchComplete"),
    });

    const files = Array.from({ length: 4 }, (_, i) =>
      makeFile(new Uint8Array(64).fill(i), `dispose-${i}.bin`)
    );

    const batchPromise = queue.enqueue(
      files.map((file, i) => ({
        id: `d-${i}`,
        file,
        parentId: "folder-dispose",
      }))
    );

    await bothActiveStartedPromise;
    expect(startedIds).toEqual(["dispose-0.bin", "dispose-1.bin"]);
    expect(queue.activeCount).toBe(2);
    expect(queue.pendingCount).toBe(2);

    // Clear pre-dispose init/progress events so we can assert zero post-dispose callbacks
    callbackEvents.length = 0;

    // Simulate DriveView unmount
    queue.dispose();
    // Second dispose call is a safe idempotent no-op
    queue.dispose();

    expect(queue.isDisposed).toBe(true);
    expect(queue.activeCount).toBe(0);
    expect(queue.pendingCount).toBe(0);
    expect(queue.activeDestinations.size).toBe(0);

    // Pending batch promise resolves cleanly with disposed: true
    const summary = await batchPromise;
    expect(summary).toMatchObject({
      total: 4,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      disposed: true,
    });

    // Wait a tick for aborted uploadFileChunked cleanup (DELETE /api/uploads/:id) to flush
    await new Promise((r) => setTimeout(r, 10));

    // Active uploads were aborted & cleaned up; pending tasks 2 and 3 NEVER called /api/uploads/init
    expect(activeAbortObserved.sort()).toEqual(["up-dispose-0.bin", "up-dispose-1.bin"]);
    expect(deletedSessions.sort()).toEqual(["up-dispose-0.bin", "up-dispose-1.bin"]);
    expect(startedIds).toEqual(["dispose-0.bin", "dispose-1.bin"]);

    // Zero notifications/callbacks emitted after dispose
    expect(callbackEvents).toEqual([]);

    // Post-dispose enqueue and cancel are complete no-ops
    const postDisposeSummary = await queue.enqueue([
      {
        id: "after-dispose",
        file: makeFile(new Uint8Array(32), "after.bin"),
        parentId: null,
      },
    ]);
    expect(postDisposeSummary).toMatchObject({
      total: 1,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      disposed: true,
    });
    expect(queue.cancel("d-0")).toBe(false);
    expect(startedIds).toEqual(["dispose-0.bin", "dispose-1.bin"]);
    expect(callbackEvents).toEqual([]);
  });

  it("suppresses late callbacks if an in-flight upload resolves or invokes callbacks after dispose()", async () => {
    let captureOpts!: UploadFileChunkedOptions;
    let resolveUpload!: (res: CompleteUploadSessionResponse) => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((r) => {
      started = r;
    });

    const lateCallbacks: string[] = [];
    const queue = new ClientUploadQueue({
      onSessionInitialized: () => lateCallbacks.push("init"),
      onProgress: () => lateCallbacks.push("progress"),
      onItemComplete: () => lateCallbacks.push("complete"),
      onItemError: () => lateCallbacks.push("error"),
      onItemCancelled: () => lateCallbacks.push("cancel"),
      onBatchComplete: () => lateCallbacks.push("batch"),
      uploadImpl: (_file, opts) => {
        captureOpts = opts;
        started();
        return new Promise<CompleteUploadSessionResponse>((resolve) => {
          resolveUpload = resolve;
        });
      },
    });

    const batchPromise = queue.enqueue([
      { id: "late-1", file: makeFile(new Uint8Array(16), "late.bin"), parentId: null },
      { id: "late-2", file: makeFile(new Uint8Array(16), "late.bin"), parentId: null },
    ]);

    await startedPromise;
    queue.dispose();
    const summary = await batchPromise;
    expect(summary.disposed).toBe(true);

    // Even if a stubborn transport ignores abort and fires callbacks + resolves late, nothing leaks
    captureOpts.onSessionInitialized?.({
      uploadId: "up-late",
      chunks: [{ chunkIndex: 0, offset: 0, size: 16 }],
      recommendedConcurrency: 8,
    });
    captureOpts.onProgress?.({
      percent: 50,
      confirmedBytes: 8,
      totalBytes: 16,
      completedChunks: 0,
      totalChunks: 1,
      speedBytesPerSec: 100,
      etaSeconds: 1,
    });
    resolveUpload({
      node: makeNode({ id: "node-late", name: "late.bin" }),
      overwritten: false,
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(lateCallbacks).toEqual([]);
    expect(queue.activeCount).toBe(0);
    expect(queue.pendingCount).toBe(0);
  });
});
