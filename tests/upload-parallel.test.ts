import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import {
  DEFAULT_MIN_CHUNK_SIZE_BYTES,
  DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS,
  MAX_UPLOAD_MAX_CONCURRENT_CHUNKS,
  loadConfig,
  type ServerConfig,
} from "../src/server/config.js";
import {
  decryptChunkBuffer,
  deriveFileKey,
  encryptChunkBuffer,
  encryptChunkInPlace,
  generateNoncePrefix,
  parseMasterKey,
} from "../src/server/crypto.js";
import { VaultDb } from "../src/server/db.js";
import { DiscordClient } from "../src/server/discord.js";
import { AsyncSemaphore, WebhookScheduler } from "../src/server/services/uploadScheduler.js";
import { parseStreamingMultipartFile } from "../src/server/utils/multipart.js";
import type {
  CompleteUploadSessionResponse,
  InitUploadSessionResponse,
  UploadChunkResponse,
  WebhookDto,
  WebhookPoolRoutingInfo,
} from "../src/shared/types.js";

const TEST_MASTER_KEY_HEX = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
const WEBHOOK_1 = "https://discord.com/api/webhooks/700000000000000001/TOKEN_ONE_SECRET_AAA";
const WEBHOOK_2 = "https://discord.com/api/webhooks/700000000000000002/TOKEN_TWO_SECRET_BBB";
const WEBHOOK_3 = "https://discord.com/api/webhooks/700000000000000003/TOKEN_THREE_SECRET_CCC";
const BYO_WEBHOOK = "https://discord.com/api/webhooks/700000000000000099/TOKEN_BYO_SECRET_ZZZ";

interface MockMessage {
  id: string;
  webhookUrl: string;
  filename: string;
  bytes: Buffer;
  cdnUrl: string;
  deleted: boolean;
}

class ParallelMockDiscord {
  private seq = 1;
  readonly messages = new Map<string, MockMessage>();
  readonly cdnMap = new Map<string, string>();
  readonly uploadWebhookUrls: string[] = [];
  readonly deletedMessageIds: string[] = [];
  readonly rateLimitUrls = new Map<string, { remaining: number; retryAfterSec: number }>();

  uploadDelayMs = 0;
  currentInFlight = 0;
  peakInFlight = 0;
  failOnUploadCallNumber: number | null = null;
  totalUploadCalls = 0;

  private makeCdnUrl(messageId: string, filename: string): string {
    const exHex = Math.floor(Date.now() / 1000 + 86_400).toString(16);
    const url = `https://cdn.discordapp.com/attachments/777/${messageId}/${encodeURIComponent(filename)}?ex=${exHex}`;
    this.cdnMap.set(url, messageId);
    return url;
  }

  readonly fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.startsWith("https://cdn.discordapp.com/")) {
      const msgId = this.cdnMap.get(url);
      const msg = msgId ? this.messages.get(msgId) : undefined;
      if (!msg || msg.deleted) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(new Uint8Array(msg.bytes), { status: 200 });
    }

    const msgMatch = /^(https:\/\/discord\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+)\/messages\/([^/?]+)$/.exec(
      url
    );
    if (msgMatch) {
      const msgId = decodeURIComponent(msgMatch[2]!);
      const msg = this.messages.get(msgId);
      if (method === "DELETE") {
        this.deletedMessageIds.push(msgId);
        if (msg) msg.deleted = true;
        return new Response(null, { status: 204 });
      }
      if (method === "GET") {
        if (!msg || msg.deleted) return new Response("Not Found", { status: 404 });
        const freshUrl = this.makeCdnUrl(msgId, msg.filename);
        msg.cdnUrl = freshUrl;
        return new Response(JSON.stringify({ id: msgId, attachments: [{ url: freshUrl }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    const whMatch = /^(https:\/\/discord\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+)(\?.*)?$/.exec(url);
    if (whMatch && method === "POST") {
      const baseWebhook = whMatch[1]!;
      this.totalUploadCalls += 1;
      const callNum = this.totalUploadCalls;

      this.currentInFlight += 1;
      if (this.currentInFlight > this.peakInFlight) {
        this.peakInFlight = this.currentInFlight;
      }

      try {
        if (this.uploadDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.uploadDelayMs));
        }

        if (this.failOnUploadCallNumber !== null && callNum === this.failOnUploadCallNumber) {
          return new Response("Internal Server Error", { status: 500 });
        }

        const rl = this.rateLimitUrls.get(baseWebhook);
        if (rl && rl.remaining > 0) {
          rl.remaining -= 1;
          return new Response(
            JSON.stringify({ message: "You are being rate limited.", retry_after: rl.retryAfterSec }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": String(rl.retryAfterSec),
              },
            }
          );
        }

        const form = init?.body as FormData;
        const entry = form.get("files[0]");
        if (!(entry instanceof Blob)) {
          return new Response("Missing file", { status: 400 });
        }
        const bytes = Buffer.from(await entry.arrayBuffer());
        const filename = entry instanceof File ? entry.name : "chunk.enc";
        const id = `pmsg_${this.seq++}`;
        const cdnUrl = this.makeCdnUrl(id, filename);

        this.uploadWebhookUrls.push(baseWebhook);
        this.messages.set(id, {
          id,
          webhookUrl: baseWebhook,
          filename,
          bytes,
          cdnUrl,
          deleted: false,
        });

        return new Response(JSON.stringify({ id, attachments: [{ url: cdnUrl }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } finally {
        this.currentInFlight -= 1;
      }
    }

    throw new Error(`Unexpected fetch URL in parallel upload test: ${method} ${url}`);
  };
}

class CookieJar {
  private cookies = new Map<string, string>();

  capture(res: Response): void {
    const rawHeaders =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];
    for (const raw of rawHeaders) {
      const firstPart = raw.split(";")[0] ?? "";
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      if (val === "" || /max-age=0/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  header(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

interface Harness {
  config: ServerConfig;
  db: VaultDb;
  mockDiscord: ParallelMockDiscord;
  sleeps: number[];
  discord: DiscordClient;
  app: ReturnType<typeof createApp>["app"];
  cleanup: ReturnType<typeof createApp>["cleanup"];
  fsService: ReturnType<typeof createApp>["fsService"];
  storage: ReturnType<typeof createApp>["storage"];
  req: (
    jar: CookieJar | null,
    method: string,
    urlPath: string,
    opts?: { json?: unknown; body?: BodyInit | null; headers?: Record<string, string> }
  ) => Promise<Response>;
  close: () => void;
}

const activeHarnesses: Harness[] = [];

function createHarness(overrides: Partial<ServerConfig> = {}): Harness {
  const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
  const config: ServerConfig = {
    port: 0,
    host: "127.0.0.1",
    chunkSizeBytes: 8_192,
    minChunkSizeBytes: 4_096,
    maxChunkSizeBytes: 9_961_472,
    uploadMaxConcurrentChunks: 4,
    dbPath: ":memory:",
    masterKey,
    webhookUrls: [WEBHOOK_1, WEBHOOK_2, WEBHOOK_3],
    defaultQuotaBytes: 2 * 1024 * 1024,
    sessionTtlDays: 7,
    trashRetentionDays: 30,
    orphanUploadHours: 6,
    cleanupIntervalMs: 0,
    cookieSecure: "false",
    adminUsername: null,
    adminPassword: null,
    ...overrides,
  };

  const db = new VaultDb(":memory:", masterKey, {
    defaultQuotaBytes: config.defaultQuotaBytes,
    trashRetentionDays: config.trashRetentionDays,
    orphanUploadHours: config.orphanUploadHours,
  });

  const mockDiscord = new ParallelMockDiscord();
  const sleeps: number[] = [];
  const discord = new DiscordClient({
    fetchImpl: mockDiscord.fetchImpl,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
  });

  const { app, cleanup, fsService, storage } = createApp({ config, db, discord });

  const req: Harness["req"] = async (jar, method, urlPath, opts = {}) => {
    const headers = new Headers(opts.headers);
    const cookieHeader = jar?.header();
    if (cookieHeader) {
      headers.set("Cookie", cookieHeader);
    }
    let body: BodyInit | null | undefined = opts.body;
    if (opts.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(opts.json);
    }
    const init: RequestInit & { duplex?: "half" } = { method, headers };
    if (body !== undefined && body !== null) {
      init.body = body;
      if (body instanceof ReadableStream) {
        init.duplex = "half";
      }
    }
    const res = await app.fetch(new Request(`http://127.0.0.1${urlPath}`, init));
    jar?.capture(res);
    return res;
  };

  const harness: Harness = {
    config,
    db,
    mockDiscord,
    sleeps,
    discord,
    app,
    cleanup,
    fsService,
    storage,
    req,
    close: () => {
      cleanup.stop();
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

afterEach(() => {
  while (activeHarnesses.length > 0) {
    activeHarnesses.pop()!.close();
  }
});

async function setupAdmin(h: Harness, username = "admin", password = "AdminPassword123!") {
  const jar = new CookieJar();
  const res = await h.req(jar, "POST", "/api/auth/setup", { json: { username, password } });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { user: { id: string; username: string } };
  return { jar, user: body.user };
}

async function createMember(
  h: Harness,
  adminJar: CookieJar,
  username: string,
  quotaBytes?: number
) {
  const password = "MemberPassword123!";
  const createRes = await h.req(adminJar, "POST", "/api/admin/users", {
    json: { username, password, role: "member", quotaBytes },
  });
  expect(createRes.status).toBe(201);
  const { user } = (await createRes.json()) as { user: { id: string; username: string } };
  const jar = new CookieJar();
  const loginRes = await h.req(jar, "POST", "/api/auth/login", { json: { username, password } });
  expect(loginRes.status).toBe(200);
  return { jar, user };
}

describe("Config: 8 MiB min chunk default & UPLOAD_MAX_CONCURRENT_CHUNKS", () => {
  it("defaults minChunkSizeBytes to 8 MiB and uploadMaxConcurrentChunks to 4, validates bounds", () => {
    expect(DEFAULT_MIN_CHUNK_SIZE_BYTES).toBe(8 * 1024 * 1024);
    expect(DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS).toBe(4);

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-cfg-par-"));
    try {
      const defaults = loadConfig({
        cwd: emptyDir,
        env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX },
      });
      expect(defaults.minChunkSizeBytes).toBe(8 * 1024 * 1024);
      expect(defaults.uploadMaxConcurrentChunks).toBe(4);

      const custom = loadConfig({
        cwd: emptyDir,
        env: {
          VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
          UPLOAD_MAX_CONCURRENT_CHUNKS: "12",
        },
      });
      expect(custom.uploadMaxConcurrentChunks).toBe(12);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            UPLOAD_MAX_CONCURRENT_CHUNKS: "0",
          },
        })
      ).toThrow(/UPLOAD_MAX_CONCURRENT_CHUNKS/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            UPLOAD_MAX_CONCURRENT_CHUNKS: String(MAX_UPLOAD_MAX_CONCURRENT_CHUNKS + 1),
          },
        })
      ).toThrow(/UPLOAD_MAX_CONCURRENT_CHUNKS/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            UPLOAD_MAX_CONCURRENT_CHUNKS: "abc",
          },
        })
      ).toThrow(/Invalid integer for UPLOAD_MAX_CONCURRENT_CHUNKS/);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe("AsyncSemaphore (Global Upload Semaphore)", () => {
  it("enforces hard concurrency cap and handles AbortSignal without leaking slots", async () => {
    const sem = new AsyncSemaphore(2);
    let active = 0;
    let peak = 0;

    const runTask = async (delayMs: number) => {
      await sem.acquire();
      try {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, delayMs));
      } finally {
        active -= 1;
        sem.release();
      }
    };

    await Promise.all([runTask(15), runTask(15), runTask(15), runTask(15), runTask(15)]);
    expect(peak).toBe(2);
    expect(sem.activeCount).toBe(0);
    expect(sem.waitingCount).toBe(0);

    // Abort while queued does not leak capacity
    await sem.acquire();
    await sem.acquire();
    const ac = new AbortController();
    const queued = sem.acquire(ac.signal);
    expect(sem.waitingCount).toBe(1);
    ac.abort(new Error("cancelled"));
    await expect(queued).rejects.toThrow("cancelled");
    expect(sem.waitingCount).toBe(0);

    sem.release();
    sem.release();
    expect(sem.activeCount).toBe(0);

    // Still has full capacity of 2
    await sem.acquire();
    await sem.acquire();
    expect(sem.activeCount).toBe(2);
    sem.release();
    sem.release();
  });
});

describe("WebhookScheduler: caching, invalidation, least-in-flight, 429 failover, and BYO", () => {
  it("caches decrypted webhooks, invalidates on admin CRUD, distributes least-in-flight, and handles BYO", async () => {
    const h = createHarness({ webhookUrls: [WEBHOOK_1, WEBHOOK_2] });
    const { jar: adminJar, user: admin } = await setupAdmin(h);
    const { jar: bobJar, user: bob } = await createMember(h, adminJar, "bob");

    const decryptSpy = vi.spyOn(h.db, "listEnabledWebhooksDecrypted");

    // Repeated acquisitions hit cache (only 1 DB decrypt call)
    const l1 = h.storage.webhookScheduler.acquireWebhook(admin.id);
    const l2 = h.storage.webhookScheduler.acquireWebhook(admin.id);
    const l3 = h.storage.webhookScheduler.acquireWebhook(admin.id);
    expect(decryptSpy).toHaveBeenCalledTimes(1);

    // Least-in-flight distributes across WEBHOOK_1 and WEBHOOK_2
    expect(new Set([l1.url, l2.url])).toEqual(new Set([WEBHOOK_1, WEBHOOK_2]));
    h.storage.webhookScheduler.releaseWebhook(l1);
    h.storage.webhookScheduler.releaseWebhook(l2);
    h.storage.webhookScheduler.releaseWebhook(l3);

    // Hold WEBHOOK_1 in-flight -> next acquisitions prefer idle WEBHOOK_2
    const held1 = h.storage.webhookScheduler.acquireWebhook(admin.id);
    const nextIdle = h.storage.webhookScheduler.acquireWebhook(admin.id);
    expect(nextIdle.url).not.toBe(held1.url);
    h.storage.webhookScheduler.releaseWebhook(held1);
    h.storage.webhookScheduler.releaseWebhook(nextIdle);

    // Admin adds webhook #3 -> cache invalidated -> recommendedConcurrency increases to 3
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(2);
    const addRes = await h.req(adminJar, "POST", "/api/admin/webhooks", {
      json: { label: "Hook 3", url: WEBHOOK_3, enabled: true },
    });
    expect(addRes.status).toBe(201);
    const addedId = ((await addRes.json()) as { webhook: { id: string } }).webhook.id;
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(3);
    expect(decryptSpy).toHaveBeenCalledTimes(2);

    // Admin disables webhook #3 -> cache invalidated -> drops back to 2
    expect(
      (await h.req(adminJar, "PATCH", `/api/admin/webhooks/${addedId}`, { json: { enabled: false } }))
        .status
    ).toBe(200);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(2);
    expect(decryptSpy).toHaveBeenCalledTimes(3);

    // Admin deletes webhook #3 -> cache invalidated
    expect((await h.req(adminJar, "DELETE", `/api/admin/webhooks/${addedId}`)).status).toBe(200);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(2);
    expect(decryptSpy).toHaveBeenCalledTimes(4);

    // Direct DB add also auto-invalidates cache via webhookPoolVersion
    h.db.addWebhook("Direct DB Hook", WEBHOOK_3, true);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(3);
    expect(decryptSpy).toHaveBeenCalledTimes(5);

    // User BYO webhook -> recommendedConcurrency = 1 and routes exclusively to BYO
    expect(
      (await h.req(bobJar, "PUT", "/api/account/byo-webhook", { json: { webhookUrl: BYO_WEBHOOK } }))
        .status
    ).toBe(200);
    expect(h.storage.getRecommendedConcurrency(bob.id)).toBe(1);
    const byoLease = h.storage.webhookScheduler.acquireWebhook(bob.id);
    expect(byoLease.isByo).toBe(true);
    expect(byoLease.url).toBe(BYO_WEBHOOK);
    h.storage.webhookScheduler.releaseWebhook(byoLease);
  });

  it("immediately fails over to healthy webhook #2 on HTTP 429 without sleeping for webhook #1 cooldown", async () => {
    const h = createHarness({ webhookUrls: [WEBHOOK_1, WEBHOOK_2] });
    const { jar: adminJar } = await setupAdmin(h);

    // Webhook 1 returns 429 with long 25s Retry-After
    h.mockDiscord.rateLimitUrls.set(WEBHOOK_1, { remaining: 5, retryAfterSec: 25 });

    const payload = crypto.randomBytes(20_000);
    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "failover.bin", size: payload.byteLength },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.chunks.length).toBeGreaterThanOrEqual(3);

    await Promise.all(
      session.chunks.map(async (c) => {
        const slice = payload.subarray(c.offset, c.offset + c.size);
        const putRes = await h.req(
          adminJar,
          "PUT",
          `/api/uploads/${session.uploadId}/chunks/${c.chunkIndex}`,
          { body: slice }
        );
        expect(putRes.status).toBe(200);
      })
    );

    const completeRes = await h.req(
      adminJar,
      "POST",
      `/api/uploads/${session.uploadId}/complete`
    );
    expect(completeRes.status).toBe(201);

    // Zero sleeps! Every 429 on WEBHOOK_1 failed over immediately to WEBHOOK_2
    expect(h.sleeps).toEqual([]);
    expect(h.mockDiscord.uploadWebhookUrls.every((u) => u === WEBHOOK_2)).toBe(true);
    expect(h.storage.webhookScheduler.getCooldownRemainingMs(WEBHOOK_1)).toBeGreaterThan(0);
  });

  it("returns earliest cooldown waitMs when all webhooks are rate limited", () => {
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
    const db = new VaultDb(":memory:", masterKey);
    try {
      db.addWebhook("W1", WEBHOOK_1, true);
      db.addWebhook("W2", WEBHOOK_2, true);
      let fakeNow = 10_000;
      const scheduler = new WebhookScheduler(db, {
        maxConcurrentChunks: 4,
        nowImpl: () => fakeNow,
      });

      scheduler.reportRateLimit(WEBHOOK_1, 15_000); // cools until 25_000
      scheduler.reportRateLimit(WEBHOOK_2, 4_000); // cools until 14_000

      const lease = scheduler.acquireWebhook("u1");
      expect(lease.url).toBe(WEBHOOK_2);
      expect(lease.waitMs).toBe(4_000);
      scheduler.releaseWebhook(lease);

      // Advance clock past W2 cooldown -> W2 now healthy (waitMs = 0)
      fakeNow = 14_500;
      const lease2 = scheduler.acquireWebhook("u1");
      expect(lease2.url).toBe(WEBHOOK_2);
      expect(lease2.waitMs).toBe(0);
      scheduler.releaseWebhook(lease2);
    } finally {
      db.close();
    }
  });
});

describe("/api/uploads/* Parallel Chunked Upload Lifecycle", () => {
  it("supports init, parallel out-of-order chunks, global semaphore cap, complete, full download, and HTTP 206 ranges", async () => {
    const h = createHarness({
      uploadMaxConcurrentChunks: 2,
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
      webhookUrls: [WEBHOOK_1, WEBHOOK_2, WEBHOOK_3],
    });
    const { jar: adminJar } = await setupAdmin(h);
    h.mockDiscord.uploadDelayMs = 20;

    const payload = crypto.randomBytes(28_000); // ~8-12 chunks
    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: {
        parentId: null,
        name: "parallel-video.mp4",
        size: payload.byteLength,
        mimeType: "video/mp4",
      },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.recommendedConcurrency).toBe(2); // min(global=2, webhooks=3)
    expect(session.chunks.length).toBeGreaterThanOrEqual(6);

    // Upload all chunks concurrently in REVERSE (out-of-order) order!
    const reversed = [...session.chunks].reverse();
    const putResults = await Promise.all(
      reversed.map(async (chunk) => {
        const slice = payload.subarray(chunk.offset, chunk.offset + chunk.size);
        const res = await h.req(
          adminJar,
          "PUT",
          `/api/uploads/${session.uploadId}/chunks/${chunk.chunkIndex}`,
          { body: slice }
        );
        expect(res.status).toBe(200);
        return (await res.json()) as UploadChunkResponse;
      })
    );

    expect(putResults.every((r) => r.alreadyUploaded === false)).toBe(true);
    // Global semaphore cap strictly enforced: peak simultaneous uploads == 2 (<= 2 and > 1)
    expect(h.mockDiscord.peakInFlight).toBe(2);
    expect(h.storage.chunkSemaphore.activeCount).toBe(0);

    // Duplicate retry of chunk 0 is idempotent and does NOT call Discord again
    const callsBeforeRetry = h.mockDiscord.totalUploadCalls;
    const chunk0 = session.chunks[0]!;
    const retryRes = await h.req(
      adminJar,
      "PUT",
      `/api/uploads/${session.uploadId}/chunks/0`,
      { body: payload.subarray(chunk0.offset, chunk0.offset + chunk0.size) }
    );
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toEqual({
      chunkIndex: 0,
      uploadedBytes: chunk0.size,
      alreadyUploaded: true,
    });
    expect(h.mockDiscord.totalUploadCalls).toBe(callsBeforeRetry);

    // Complete upload
    const completeRes = await h.req(
      adminJar,
      "POST",
      `/api/uploads/${session.uploadId}/complete`
    );
    expect(completeRes.status).toBe(201);
    const completed = (await completeRes.json()) as CompleteUploadSessionResponse;
    expect(completed.overwritten).toBe(false);
    expect(completed.node.name).toBe("parallel-video.mp4");
    expect(completed.node.size).toBe(payload.byteLength);
    expect(completed.node.status).toBe("ready");
    expect(completed.node.totalChunks).toBe(session.chunks.length);

    // Upload session row cleaned up
    expect(h.db.getUploadSession(session.uploadId)).toBeNull();

    // Audit log recorded file.upload
    const logs = h.db.listAuditLogs(20, "file.upload");
    expect(logs.some((l) => l.targetId === completed.node.id)).toBe(true);

    // Full download byte-for-byte identical
    const fullRes = await h.req(adminJar, "GET", `/api/nodes/${completed.node.id}/content`);
    expect(fullRes.status).toBe(200);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    expect(fullBuf.equals(payload)).toBe(true);

    // HTTP 206 Partial Content across chunk boundaries
    const rangeStart = 3_111;
    const rangeEnd = 19_777;
    const rangeRes = await h.req(adminJar, "GET", `/api/nodes/${completed.node.id}/content`, {
      headers: { Range: `bytes=${rangeStart}-${rangeEnd}` },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(
      `bytes ${rangeStart}-${rangeEnd}/${payload.byteLength}`
    );
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBuf.equals(payload.subarray(rangeStart, rangeEnd + 1))).toBe(true);
  });

  it("supports 0-byte file upload via /api/uploads/*", async () => {
    const h = createHarness();
    const { jar: adminJar } = await setupAdmin(h);

    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "empty.txt", size: 0 },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.chunks).toEqual([{ chunkIndex: 0, offset: 0, size: 0 }]);

    const putRes = await h.req(
      adminJar,
      "PUT",
      `/api/uploads/${session.uploadId}/chunks/0`,
      { body: new Uint8Array(0) }
    );
    expect(putRes.status).toBe(200);
    expect(await putRes.json()).toEqual({
      chunkIndex: 0,
      uploadedBytes: 0,
      alreadyUploaded: false,
    });

    const completeRes = await h.req(adminJar, "POST", `/api/uploads/${session.uploadId}/complete`);
    expect(completeRes.status).toBe(201);
    const completed = (await completeRes.json()) as CompleteUploadSessionResponse;
    expect(completed.node.size).toBe(0);
    expect(completed.node.totalChunks).toBe(1);

    const dlRes = await h.req(adminJar, "GET", `/api/nodes/${completed.node.id}/content`);
    expect(dlRes.status).toBe(200);
    expect((await dlRes.arrayBuffer()).byteLength).toBe(0);
  });

  it("overwrites existing file preserving node ID, shares, public links, and cleans up old generation Discord messages", async () => {
    const h = createHarness();
    const { jar: adminJar } = await setupAdmin(h);
    const { jar: bobJar, user: bob } = await createMember(h, adminJar, "bob");

    // Upload v1 via chunked API
    const v1 = crypto.randomBytes(12_000);
    const init1 = (await (
      await h.req(adminJar, "POST", "/api/uploads/init", {
        json: { parentId: null, name: "report.bin", size: v1.byteLength },
      })
    ).json()) as InitUploadSessionResponse;
    for (const c of init1.chunks) {
      expect(
        (
          await h.req(adminJar, "PUT", `/api/uploads/${init1.uploadId}/chunks/${c.chunkIndex}`, {
            body: v1.subarray(c.offset, c.offset + c.size),
          })
        ).status
      ).toBe(200);
    }
    const comp1 = (await (
      await h.req(adminJar, "POST", `/api/uploads/${init1.uploadId}/complete`)
    ).json()) as CompleteUploadSessionResponse;
    const originalNodeId = comp1.node.id;
    const oldMessageIds = h.db.listChunks(originalNodeId, 1).map((c) => c.messageId);
    expect(oldMessageIds.length).toBe(init1.chunks.length);

    // Create internal share for Bob + public link on originalNodeId
    const shareRes = await h.req(adminJar, "POST", "/api/shares/internal", {
      json: { nodeId: originalNodeId, username: bob.username, permission: "read" },
    });
    expect(shareRes.status).toBe(201);
    const pubRes = await h.req(adminJar, "POST", "/api/shares/public", {
      json: { nodeId: originalNodeId },
    });
    expect(pubRes.status).toBe(201);
    const pubToken = ((await pubRes.json()) as { link: { token: string } }).link.token;

    // Without overwrite: true -> 409 conflict
    const conflictRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "report.bin", size: 5_000, overwrite: false },
    });
    expect(conflictRes.status).toBe(409);

    // Upload v2 with overwrite: true
    const v2 = crypto.randomBytes(18_500);
    const init2Res = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "report.bin", size: v2.byteLength, overwrite: true },
    });
    expect(init2Res.status).toBe(201);
    const init2 = (await init2Res.json()) as InitUploadSessionResponse;
    await Promise.all(
      init2.chunks.map(async (c) => {
        const res = await h.req(
          adminJar,
          "PUT",
          `/api/uploads/${init2.uploadId}/chunks/${c.chunkIndex}`,
          { body: v2.subarray(c.offset, c.offset + c.size) }
        );
        expect(res.status).toBe(200);
      })
    );
    const comp2Res = await h.req(adminJar, "POST", `/api/uploads/${init2.uploadId}/complete`);
    expect(comp2Res.status).toBe(201);
    const comp2 = (await comp2Res.json()) as CompleteUploadSessionResponse;
    expect(comp2.overwritten).toBe(true);
    expect(comp2.node.id).toBe(originalNodeId);
    expect(comp2.node.size).toBe(v2.byteLength);

    // Old generation Discord messages deleted!
    for (const oldMsgId of oldMessageIds) {
      expect(h.mockDiscord.deletedMessageIds).toContain(oldMsgId);
    }

    // Bob's share still reads v2 seamlessly
    const bobDl = await h.req(bobJar, "GET", `/api/nodes/${originalNodeId}/content`);
    expect(bobDl.status).toBe(200);
    expect(Buffer.from(await bobDl.arrayBuffer()).equals(v2)).toBe(true);

    // Public link still downloads v2 seamlessly (including 206 range)
    const pubDl = await h.req(null, "GET", `/api/public/${pubToken}/content`, {
      headers: { Range: "bytes=1000-9999" },
    });
    expect(pubDl.status).toBe(206);
    expect(Buffer.from(await pubDl.arrayBuffer()).equals(v2.subarray(1000, 10000))).toBe(true);
  });

  it("aborts upload session deleting staging node and draining uploaded Discord messages", async () => {
    const h = createHarness();
    const { jar: adminJar } = await setupAdmin(h);

    const payload = crypto.randomBytes(16_000);
    const init = (await (
      await h.req(adminJar, "POST", "/api/uploads/init", {
        json: { parentId: null, name: "abort-me.bin", size: payload.byteLength },
      })
    ).json()) as InitUploadSessionResponse;
    expect(init.chunks.length).toBeGreaterThanOrEqual(2);

    // Upload only first 2 chunks
    for (const c of init.chunks.slice(0, 2)) {
      expect(
        (
          await h.req(adminJar, "PUT", `/api/uploads/${init.uploadId}/chunks/${c.chunkIndex}`, {
            body: payload.subarray(c.offset, c.offset + c.size),
          })
        ).status
      ).toBe(200);
    }

    const sessionRow = h.db.getUploadSession(init.uploadId)!;
    expect(sessionRow).not.toBeNull();
    const uploadedMsgs = h.db.listChunks(sessionRow.stagingNodeId, 1).map((c) => c.messageId);
    expect(uploadedMsgs.length).toBe(2);

    const abortRes = await h.req(adminJar, "DELETE", `/api/uploads/${init.uploadId}`);
    expect(abortRes.status).toBe(200);
    const abortBody = (await abortRes.json()) as {
      ok: boolean;
      deletedMessages: number;
      failedMessages: number;
    };
    expect(abortBody).toEqual({ ok: true, deletedMessages: 2, failedMessages: 0 });

    expect(h.db.getUploadSession(init.uploadId)).toBeNull();
    expect(h.db.getNode(sessionRow.stagingNodeId)).toBeNull();
    for (const msgId of uploadedMsgs) {
      expect(h.mockDiscord.deletedMessageIds).toContain(msgId);
    }
  });

  it("purges abandoned upload sessions, staging nodes, and Discord messages in CleanupService.runCleanupPass()", async () => {
    const h = createHarness({ orphanUploadHours: 1 });
    const { jar: adminJar } = await setupAdmin(h);

    const payload = crypto.randomBytes(14_000);
    const init = (await (
      await h.req(adminJar, "POST", "/api/uploads/init", {
        json: { parentId: null, name: "abandoned.bin", size: payload.byteLength },
      })
    ).json()) as InitUploadSessionResponse;

    const c0 = init.chunks[0]!;
    expect(
      (
        await h.req(adminJar, "PUT", `/api/uploads/${init.uploadId}/chunks/0`, {
          body: payload.subarray(c0.offset, c0.offset + c0.size),
        })
      ).status
    ).toBe(200);

    const sessionRow = h.db.getUploadSession(init.uploadId)!;
    const msgIds = h.db.listChunks(sessionRow.stagingNodeId, 1).map((c) => c.messageId);
    expect(msgIds.length).toBe(1);

    // Run cleanup 2 hours in the future (> orphanUploadHours = 1)
    const result = await h.cleanup.runCleanupPass(Date.now() + 2 * 3600_000);
    expect(result.purgedOrphans).toBe(1);
    expect(result.deletedDiscordMessages).toBe(1);
    expect(h.db.getUploadSession(init.uploadId)).toBeNull();
    expect(h.db.getNode(sessionRow.stagingNodeId)).toBeNull();
    expect(h.mockDiscord.deletedMessageIds).toContain(msgIds[0]);
  });

  it("enforces validation, auth, quota, incomplete complete, and no-webhook errors", async () => {
    const h = createHarness({ defaultQuotaBytes: 10_000 });
    const { jar: adminJar } = await setupAdmin(h);
    const { jar: bobJar } = await createMember(h, adminJar, "bob", 10_000);

    // Unauthenticated rejected
    expect((await h.req(null, "POST", "/api/uploads/init", { json: { parentId: null, name: "a.txt", size: 10 } })).status).toBe(401);

    // Quota exceeded at init -> 507
    expect(
      (
        await h.req(bobJar, "POST", "/api/uploads/init", {
          json: { parentId: null, name: "huge.bin", size: 20_000 },
        })
      ).status
    ).toBe(507);

    // Valid init for Bob
    const payload = crypto.randomBytes(9_000);
    const initRes = await h.req(bobJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "valid.bin", size: payload.byteLength },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.chunks.length).toBeGreaterThanOrEqual(2);

    // Admin (not session actor) cannot upload chunk, complete, or abort Bob's session -> 403
    const c0 = session.chunks[0]!;
    expect(
      (
        await h.req(adminJar, "PUT", `/api/uploads/${session.uploadId}/chunks/0`, {
          body: payload.subarray(c0.offset, c0.offset + c0.size),
        })
      ).status
    ).toBe(403);
    expect(
      (await h.req(adminJar, "POST", `/api/uploads/${session.uploadId}/complete`)).status
    ).toBe(403);
    expect(
      (await h.req(adminJar, "DELETE", `/api/uploads/${session.uploadId}`)).status
    ).toBe(403);

    // Out-of-range & non-numeric chunk index -> 400
    expect(
      (await h.req(bobJar, "PUT", `/api/uploads/${session.uploadId}/chunks/999`, { body: Buffer.alloc(10) })).status
    ).toBe(400);
    expect(
      (await h.req(bobJar, "PUT", `/api/uploads/${session.uploadId}/chunks/abc`, { body: Buffer.alloc(10) })).status
    ).toBe(400);

    // Wrong chunk size (too short & too long) -> 400
    expect(
      (await h.req(bobJar, "PUT", `/api/uploads/${session.uploadId}/chunks/0`, { body: Buffer.alloc(c0.size - 1) })).status
    ).toBe(400);
    expect(
      (await h.req(bobJar, "PUT", `/api/uploads/${session.uploadId}/chunks/0`, { body: Buffer.alloc(c0.size + 5) })).status
    ).toBe(400);

    // Streaming oversized body without Content-Length -> rejected immediately with 400
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.alloc(c0.size));
        controller.enqueue(Buffer.alloc(1024));
        controller.close();
      },
    });
    expect(
      (await h.req(bobJar, "PUT", `/api/uploads/${session.uploadId}/chunks/0`, { body: oversizedStream })).status
    ).toBe(400);

    // Upload chunk 0 only, then call complete -> 400 incomplete (session stays intact)
    expect(
      (
        await h.req(bobJar, "PUT", `/api/uploads/${session.uploadId}/chunks/0`, {
          body: payload.subarray(c0.offset, c0.offset + c0.size),
        })
      ).status
    ).toBe(200);
    expect(
      (await h.req(bobJar, "POST", `/api/uploads/${session.uploadId}/complete`)).status
    ).toBe(400);

    // Upload remaining chunks and complete succeeds!
    for (const c of session.chunks.slice(1)) {
      expect(
        (
          await h.req(bobJar, "PUT", `/api/uploads/${session.uploadId}/chunks/${c.chunkIndex}`, {
            body: payload.subarray(c.offset, c.offset + c.size),
          })
        ).status
      ).toBe(200);
    }
    expect(
      (await h.req(bobJar, "POST", `/api/uploads/${session.uploadId}/complete`)).status
    ).toBe(201);

    // No enabled webhook -> 503 at init
    const hNoWh = createHarness({ webhookUrls: [] });
    const { jar: noWhAdmin } = await setupAdmin(hNoWh);
    expect(
      (
        await hNoWh.req(noWhAdmin, "POST", "/api/uploads/init", {
          json: { parentId: null, name: "nowh.txt", size: 100 },
        })
      ).status
    ).toBe(503);
  });
});

describe("Concurrent StorageService.uploadStreamToNode (legacy /api/nodes/upload & WebDAV PUT)", () => {
  it("uploads multiple stream chunks concurrently across webhooks bounded by global semaphore", async () => {
    const h = createHarness({
      uploadMaxConcurrentChunks: 3,
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
      webhookUrls: [WEBHOOK_1, WEBHOOK_2, WEBHOOK_3],
    });
    const { jar: adminJar } = await setupAdmin(h);
    h.mockDiscord.uploadDelayMs = 25;

    const payload = crypto.randomBytes(32_000);
    const res = await h.req(adminJar, "POST", "/api/nodes/upload?name=streamed.bin", {
      body: payload,
    });
    expect(res.status).toBe(201);
    const { node } = (await res.json()) as { node: { id: string; size: number } };
    expect(node.size).toBe(payload.byteLength);

    // Verified true parallel fan-out > 1 and <= global cap (3)
    expect(h.mockDiscord.peakInFlight).toBeGreaterThan(1);
    expect(h.mockDiscord.peakInFlight).toBeLessThanOrEqual(3);
    expect(new Set(h.mockDiscord.uploadWebhookUrls).size).toBeGreaterThan(1);
    expect(h.storage.chunkSemaphore.activeCount).toBe(0);

    // Verify full download & range integrity
    const dlRes = await h.req(adminJar, "GET", `/api/nodes/${node.id}/content`);
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer()).equals(payload)).toBe(true);
  });

  it("rolls back all already-uploaded chunks cleanly on mid-stream Discord error", async () => {
    const h = createHarness({
      uploadMaxConcurrentChunks: 3,
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
      webhookUrls: [WEBHOOK_1, WEBHOOK_2, WEBHOOK_3],
    });
    const { jar: adminJar } = await setupAdmin(h);
    h.mockDiscord.uploadDelayMs = 15;
    h.mockDiscord.failOnUploadCallNumber = 3;

    const payload = crypto.randomBytes(32_000);
    const res = await h.req(adminJar, "POST", "/api/nodes/upload?name=will-fail.bin", {
      body: payload,
    });
    expect(res.status).toBe(500);

    // Every single message that succeeded before/during abort was cleaned up!
    const remainingActiveMsgs = Array.from(h.mockDiscord.messages.values()).filter((m) => !m.deleted);
    expect(remainingActiveMsgs).toHaveLength(0);
    expect(h.mockDiscord.messages.size).toBeGreaterThan(0);
    expect(h.storage.chunkSemaphore.activeCount).toBe(0);
  });
});

describe("Backward compatibility with smaller variable chunks", () => {
  it("decrypts and serves HTTP 206 byte ranges for files previously stored with smaller variable chunks", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-compat-"));
    const dbPath = path.join(tempDir, "vault.sqlite");
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
    const mockDiscord = new ParallelMockDiscord();
    const discord = new DiscordClient({ fetchImpl: mockDiscord.fetchImpl, sleepImpl: async () => {} });

    const payload = crypto.randomBytes(24_576);
    let nodeId = "";
    let adminId = "";

    // Phase 1: Upload with legacy smaller variable chunk bounds (1 KiB - 2 KiB)
    {
      const db1 = new VaultDb(dbPath, masterKey);
      const cfg1: ServerConfig = {
        port: 0,
        host: "127.0.0.1",
        chunkSizeBytes: 2_048,
        minChunkSizeBytes: 1_024,
        maxChunkSizeBytes: 9_961_472,
        uploadMaxConcurrentChunks: 2,
        dbPath,
        masterKey,
        webhookUrls: [WEBHOOK_1, WEBHOOK_2],
        defaultQuotaBytes: 10 * 1024 * 1024,
        sessionTtlDays: 7,
        trashRetentionDays: 30,
        orphanUploadHours: 6,
        cleanupIntervalMs: 0,
        cookieSecure: "false",
        adminUsername: "admin",
        adminPassword: "AdminPassword123!",
      };
      const { fsService } = createApp({ config: cfg1, db: db1, discord });
      adminId = db1.getUserByUsername("admin")!.id;
      const uploaded = await fsService.uploadFileStream(adminId, {
        parentId: null,
        name: "legacy-small-chunks.bin",
        stream: new ReadableStream({
          start(c) {
            c.enqueue(payload);
            c.close();
          },
        }),
      });
      nodeId = uploaded.node.id;
      expect(uploaded.node.totalChunks).toBeGreaterThanOrEqual(12);
      db1.close();
    }

    // Phase 2: Re-open DB with new default 8 MiB - 9.5 MiB config and verify full + 206 range reads
    const db2 = new VaultDb(dbPath, masterKey);
    try {
      const cfg2: ServerConfig = {
        port: 0,
        host: "127.0.0.1",
        chunkSizeBytes: 9_961_472,
        minChunkSizeBytes: DEFAULT_MIN_CHUNK_SIZE_BYTES, // 8 MiB
        maxChunkSizeBytes: 9_961_472,
        uploadMaxConcurrentChunks: DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS,
        dbPath,
        masterKey,
        webhookUrls: [WEBHOOK_1, WEBHOOK_2],
        defaultQuotaBytes: 10 * 1024 * 1024,
        sessionTtlDays: 7,
        trashRetentionDays: 30,
        orphanUploadHours: 6,
        cleanupIntervalMs: 0,
        cookieSecure: "false",
        adminUsername: null,
        adminPassword: null,
      };
      const { storage } = createApp({ config: cfg2, db: db2, discord });
      const node = db2.getNode(nodeId)!;

      // Full stream
      const full = storage.streamFileContent(node);
      expect(full.status).toBe(200);
      const fullBuf = Buffer.from(await new Response(full.body).arrayBuffer());
      expect(fullBuf.equals(payload)).toBe(true);

      // Mid-file HTTP 206 byte range spanning multiple legacy variable chunks
      const range = storage.streamFileContent(node, { rangeHeader: "bytes=2500-17899" });
      expect(range.status).toBe(206);
      const rangeBuf = Buffer.from(await new Response(range.body).arrayBuffer());
      expect(rangeBuf.equals(payload.subarray(2500, 17900))).toBe(true);
    } finally {
      db2.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("encryptChunkInPlace produces identical DV3 ciphertext to encryptChunkBuffer across multi-64KiB slices", () => {
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
    const fileKey = deriveFileKey(masterKey, "file-inplace-test");
    const noncePrefix = generateNoncePrefix();
    const plaintext = crypto.randomBytes(200_000); // spans > 3x 64 KiB slices
    const params = {
      fileId: "file-inplace-test",
      noncePrefix,
      chunkIndex: 7,
      isFinal: false,
      chunkByteOffset: 1_000_000,
      plaintextSize: plaintext.byteLength,
    };

    const expected = encryptChunkBuffer(fileKey, plaintext, params);
    const slotBuf = Buffer.allocUnsafe(plaintext.byteLength + 16 + 1024);
    plaintext.copy(slotBuf, 0);
    const actual = encryptChunkInPlace(fileKey, slotBuf, params);

    expect(actual.equals(expected)).toBe(true);
    const decrypted = decryptChunkBuffer(fileKey, actual, params);
    expect(decrypted.equals(plaintext)).toBe(true);
  });

  it("DiscordClient useStreamingMultipart sends valid RFC 7578 multipart/form-data with exact bytes", async () => {
    let receivedFilename = "";
    let receivedPayloadJson = "";
    let receivedBytes = Buffer.alloc(0);

    const server = http.createServer(async (req, res) => {
      try {
        const contentType = req.headers["content-type"] ?? "";
        let done = false;
        const webStream = new ReadableStream<Uint8Array>({
          start(controller) {
            req.on("data", (chunk: Buffer) => {
              if (!done) controller.enqueue(new Uint8Array(chunk));
            });
            req.on("end", () => {
              if (!done) {
                done = true;
                controller.close();
              }
            });
            req.on("error", (err) => {
              if (!done) {
                done = true;
                controller.error(err);
              }
            });
          },
          cancel() {
            done = true;
            req.resume();
          },
        });
        const parsed = await parseStreamingMultipartFile(webStream, contentType);
        receivedFilename = parsed.filename;
        receivedBytes = Buffer.from(await new Response(parsed.stream).arrayBuffer());
        const allFields = await parsed.trailingFieldsReady;
        receivedPayloadJson = allFields.payload_json ?? parsed.fields.payload_json ?? "";
        const exHex = Math.floor(Date.now() / 1000 + 3600).toString(16);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "stream_msg_1",
            attachments: [
              {
                url: `https://cdn.discordapp.com/attachments/1/stream_msg_1/${encodeURIComponent(receivedFilename)}?ex=${exHex}`,
              },
            ],
          })
        );
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const payload = crypto.randomBytes(150_000);
      const discord = new DiscordClient({
        useStreamingMultipart: true,
        fetchImpl: (input, init) => {
          const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const localUrl = rawUrl.replace(/^https:\/\/discord\.com/, `http://127.0.0.1:${port}`);
          return globalThis.fetch(localUrl, init);
        },
      });

      const uploaded = await discord.uploadChunkSingleAttempt(
        WEBHOOK_1,
        payload,
        "node-1.g1.chunk.0.enc"
      );
      expect(uploaded.messageId).toBe("stream_msg_1");
      expect(uploaded.bufferSafeToReuse).toBe(true);
      expect(receivedFilename).toBe("node-1.g1.chunk.0.enc");
      expect(JSON.parse(receivedPayloadJson)).toEqual({ content: "vault:node-1.g1.chunk.0.enc" });
      expect(receivedBytes.equals(payload)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("DiscordClient marks bufferSafeToReuse=false when streaming body is not fully drained before response", async () => {
    const payload = crypto.randomBytes(200_000);
    const discord = new DiscordClient({
      useStreamingMultipart: true,
      fetchImpl: async (_input, init) => {
        // Simulate early upstream response without draining the ReadableStream body
        const body = init?.body as ReadableStream<Uint8Array> | undefined;
        await body?.cancel().catch(() => {});
        const exHex = Math.floor(Date.now() / 1000 + 3600).toString(16);
        return new Response(
          JSON.stringify({
            id: "early_msg_1",
            attachments: [{ url: `https://cdn.discordapp.com/attachments/1/early_msg_1/c.enc?ex=${exHex}` }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    const uploaded = await discord.uploadChunkSingleAttempt(WEBHOOK_1, payload, "early.enc");
    expect(uploaded.messageId).toBe("early_msg_1");
    expect(uploaded.bufferSafeToReuse).toBe(false);
  });
});

describe("5-Webhook Pool Distribution, Duplicate Guard & Routing Telemetry", () => {
  const WEBHOOK_4 = "https://discord.com/api/webhooks/700000000000000004/TOKEN_FOUR_SECRET_DDD";
  const WEBHOOK_5 = "https://discord.com/api/webhooks/700000000000000005/TOKEN_FIVE_SECRET_EEE";

  it("distributes chunks across all 5 admin webhooks, reports per-webhook chunk counts, rejects duplicate URLs/IDs, and exposes BYO override telemetry", async () => {
    const h = createHarness({
      webhookUrls: [WEBHOOK_1],
      uploadMaxConcurrentChunks: 4,
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
    });
    const { jar: adminJar } = await setupAdmin(h);

    // Add 4 more distinct webhooks via Admin API -> total 5 enabled webhooks
    for (const [idx, url] of [WEBHOOK_2, WEBHOOK_3, WEBHOOK_4, WEBHOOK_5].entries()) {
      const addRes = await h.req(adminJar, "POST", "/api/admin/webhooks", {
        json: { label: `Pool Hook #${idx + 2}`, url, enabled: true },
      });
      expect(addRes.status).toBe(201);
    }

    // Duplicate exact URL rejected with 409
    const dupExact = await h.req(adminJar, "POST", "/api/admin/webhooks", {
      json: { label: "Dup Exact", url: WEBHOOK_2, enabled: true },
    });
    expect(dupExact.status).toBe(409);

    // Duplicate Discord webhook ID (even with different token/host) rejected with 409
    const dupId = await h.req(adminJar, "POST", "/api/admin/webhooks", {
      json: {
        label: "Dup Same ID",
        url: "https://canary.discord.com/api/webhooks/700000000000000003/DIFFERENT_TOKEN_XYZ",
        enabled: true,
      },
    });
    expect(dupId.status).toBe(409);

    // Inspect routing telemetry before upload -> pool mode with 5 webhooks, effectiveConcurrency = min(4, 5) = 4
    const listBeforeRes = await h.req(adminJar, "GET", "/api/admin/webhooks");
    expect(listBeforeRes.status).toBe(200);
    const listBefore = (await listBeforeRes.json()) as {
      webhooks: WebhookDto[];
      routing: WebhookPoolRoutingInfo;
    };
    expect(listBefore.webhooks).toHaveLength(5);
    expect(listBefore.routing).toMatchObject({
      mode: "pool",
      enabledPoolCount: 5,
      maxConcurrentChunks: 4,
      effectiveConcurrency: 4,
      byoOverrideActive: false,
    });

    // Upload a 10+ chunk file (~40 KiB) via parallel chunked upload API
    const payload = crypto.randomBytes(40_000);
    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "five-webhooks.bin", size: payload.byteLength },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.recommendedConcurrency).toBe(4);
    expect(session.chunks.length).toBeGreaterThanOrEqual(10);

    await Promise.all(
      session.chunks.map(async (c) => {
        const putRes = await h.req(
          adminJar,
          "PUT",
          `/api/uploads/${session.uploadId}/chunks/${c.chunkIndex}`,
          { body: payload.subarray(c.offset, c.offset + c.size) }
        );
        expect(putRes.status).toBe(200);
      })
    );

    const completeRes = await h.req(adminJar, "POST", `/api/uploads/${session.uploadId}/complete`);
    expect(completeRes.status).toBe(201);

    // All 5 webhooks received chunks on Discord!
    const usedUrls = new Set(h.mockDiscord.uploadWebhookUrls);
    expect(usedUrls).toEqual(new Set([WEBHOOK_1, WEBHOOK_2, WEBHOOK_3, WEBHOOK_4, WEBHOOK_5]));

    // GET /api/admin/webhooks reflects per-webhook chunkCount & totalBytes across all 5 webhooks
    const listAfterRes = await h.req(adminJar, "GET", "/api/admin/webhooks");
    expect(listAfterRes.status).toBe(200);
    const listAfter = (await listAfterRes.json()) as {
      webhooks: WebhookDto[];
      routing: WebhookPoolRoutingInfo;
    };
    expect(listAfter.webhooks.every((w) => (w.chunkCount ?? 0) >= 1)).toBe(true);
    const totalCountedChunks = listAfter.webhooks.reduce((sum, w) => sum + (w.chunkCount ?? 0), 0);
    const totalCountedBytes = listAfter.webhooks.reduce((sum, w) => sum + (w.totalBytes ?? 0), 0);
    expect(totalCountedChunks).toBe(session.chunks.length);
    expect(totalCountedBytes).toBe(payload.byteLength);

    // Configure BYO webhook on admin -> routing immediately reports byoOverrideActive=true & mode="byo"
    expect(
      (await h.req(adminJar, "PUT", "/api/account/byo-webhook", { json: { webhookUrl: BYO_WEBHOOK } }))
        .status
    ).toBe(200);
    const listByoRes = await h.req(adminJar, "GET", "/api/admin/webhooks");
    const listByo = (await listByoRes.json()) as {
      webhooks: WebhookDto[];
      routing: WebhookPoolRoutingInfo;
    };
    expect(listByo.routing).toMatchObject({
      mode: "byo",
      enabledPoolCount: 5,
      effectiveConcurrency: 1,
      byoOverrideActive: true,
    });

    // Clear BYO webhook -> routing returns to pool mode
    expect((await h.req(adminJar, "DELETE", "/api/account/byo-webhook")).status).toBe(200);
    const listClearedRes = await h.req(adminJar, "GET", "/api/admin/webhooks");
    const listCleared = (await listClearedRes.json()) as {
      webhooks: WebhookDto[];
      routing: WebhookPoolRoutingInfo;
    };
    expect(listCleared.routing.byoOverrideActive).toBe(false);
    expect(listCleared.routing.mode).toBe("pool");
    expect(listCleared.routing.effectiveConcurrency).toBe(4);
  });
});
