import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app.js";
import {
  DEFAULT_DISCORD_UPLOAD_TIMEOUT_MS,
  DEFAULT_MIN_CHUNK_SIZE_BYTES,
  DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS,
  DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK,
  MAX_DISCORD_UPLOAD_TIMEOUT_MS,
  MAX_UPLOAD_MAX_CONCURRENT_CHUNKS,
  MAX_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK,
  MIN_DISCORD_UPLOAD_TIMEOUT_MS,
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
import {
  DiscordClient,
  DiscordRateLimitError,
  DiscordTransientError,
  MAX_PARSED_RATE_LIMIT_DELAY_MS,
  parseRetryAfterHeaderMs,
  parseSecondsHeaderMs,
} from "../src/server/discord.js";
import { StorageService, UpstreamRateLimitedError } from "../src/server/services/storage.js";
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
  readonly attemptedWebhookUrls: string[] = [];
  readonly currentInFlightByUrl = new Map<string, number>();
  readonly peakInFlightByUrl = new Map<string, number>();
  readonly deletedMessageIds: string[] = [];
  readonly rateLimitUrls = new Map<
    string,
    { remaining: number; retryAfterSec: number; isGlobal?: boolean; headerGlobal?: boolean }
  >();
  readonly scriptedErrorsByUrl = new Map<
    string,
    Array<
      | { kind: "http"; status: number }
      | { kind: "network"; message?: string }
      | { kind: "hang" }
    >
  >();
  readonly responseHeadersByUrl = new Map<string, Array<Record<string, string>>>();
  rateLimitHits = 0;

  uploadDelayMs = 0;
  currentInFlight = 0;
  peakInFlight = 0;
  failOnUploadCallNumber: number | null = null;
  failOnUploadStatus = 500;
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
      this.attemptedWebhookUrls.push(baseWebhook);

      this.currentInFlight += 1;
      if (this.currentInFlight > this.peakInFlight) {
        this.peakInFlight = this.currentInFlight;
      }
      const nextUrlInFlight = (this.currentInFlightByUrl.get(baseWebhook) ?? 0) + 1;
      this.currentInFlightByUrl.set(baseWebhook, nextUrlInFlight);
      const prevUrlPeak = this.peakInFlightByUrl.get(baseWebhook) ?? 0;
      if (nextUrlInFlight > prevUrlPeak) {
        this.peakInFlightByUrl.set(baseWebhook, nextUrlInFlight);
      }

      try {
        if (this.uploadDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.uploadDelayMs));
        }

        if (this.failOnUploadCallNumber !== null && callNum === this.failOnUploadCallNumber) {
          return new Response("Forced Upload Error", { status: this.failOnUploadStatus });
        }

        const scriptedQueue = this.scriptedErrorsByUrl.get(baseWebhook);
        if (scriptedQueue && scriptedQueue.length > 0) {
          const scripted = scriptedQueue.shift()!;
          if (scripted.kind === "http") {
            return new Response(`HTTP ${scripted.status}`, { status: scripted.status });
          }
          if (scripted.kind === "network") {
            throw new TypeError(scripted.message ?? "fetch failed: ECONNRESET");
          }
          if (scripted.kind === "hang") {
            await new Promise<void>((_resolve, reject) => {
              const signal = init?.signal;
              if (signal?.aborted) {
                reject(signal.reason ?? new Error("Aborted"));
                return;
              }
              signal?.addEventListener(
                "abort",
                () => reject(signal.reason ?? new Error("Aborted")),
                { once: true }
              );
            });
          }
        }

        const rl = this.rateLimitUrls.get(baseWebhook);
        if (rl && rl.remaining > 0) {
          rl.remaining -= 1;
          this.rateLimitHits += 1;
          const headers: Record<string, string> = {
            "Content-Type": "application/json",
            "Retry-After": String(rl.retryAfterSec),
          };
          if (rl.headerGlobal) {
            headers["X-RateLimit-Global"] = "true";
          }
          return new Response(
            JSON.stringify({
              message: "You are being rate limited.",
              retry_after: rl.retryAfterSec,
              ...(rl.isGlobal ? { global: true } : {}),
            }),
            {
              status: 429,
              headers,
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

        const extraHeaders = this.responseHeadersByUrl.get(baseWebhook)?.shift() ?? {};
        return new Response(JSON.stringify({ id, attachments: [{ url: cdnUrl }] }), {
          status: 200,
          headers: { "Content-Type": "application/json", ...extraHeaders },
        });
      } finally {
        this.currentInFlight -= 1;
        const curUrlInFlight = this.currentInFlightByUrl.get(baseWebhook) ?? 1;
        if (curUrlInFlight <= 1) {
          this.currentInFlightByUrl.delete(baseWebhook);
        } else {
          this.currentInFlightByUrl.set(baseWebhook, curUrlInFlight - 1);
        }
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
    uploadMaxConcurrentChunks: DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS,
    uploadMaxConcurrentPerWebhook: DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK,
    discordUploadTimeoutMs: DEFAULT_DISCORD_UPLOAD_TIMEOUT_MS,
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
    sleepImpl: async (ms, signal) => {
      sleeps.push(ms);
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, Math.max(0, ms));
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    uploadTimeoutMs: config.discordUploadTimeoutMs,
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

describe("Config: 8 MiB min chunk default, upload concurrency, per-webhook pipelining & timeout", () => {
  it("defaults minChunkSizeBytes to 8 MiB, uploadMaxConcurrentChunks to 12, perWebhook to 2, timeout to 60s, and validates bounds", () => {
    expect(DEFAULT_MIN_CHUNK_SIZE_BYTES).toBe(8 * 1024 * 1024);
    expect(DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS).toBe(12);
    expect(MAX_UPLOAD_MAX_CONCURRENT_CHUNKS).toBe(64);
    expect(DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK).toBe(2);
    expect(MAX_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK).toBe(4);
    expect(DEFAULT_DISCORD_UPLOAD_TIMEOUT_MS).toBe(60_000);
    expect(MIN_DISCORD_UPLOAD_TIMEOUT_MS).toBe(5_000);
    expect(MAX_DISCORD_UPLOAD_TIMEOUT_MS).toBe(600_000);

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-cfg-par-"));
    try {
      const defaults = loadConfig({
        cwd: emptyDir,
        env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX },
      });
      expect(defaults.minChunkSizeBytes).toBe(8 * 1024 * 1024);
      expect(defaults.uploadMaxConcurrentChunks).toBe(12);
      expect(defaults.uploadMaxConcurrentPerWebhook).toBe(2);
      expect(defaults.discordUploadTimeoutMs).toBe(60_000);

      const custom = loadConfig({
        cwd: emptyDir,
        env: {
          VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
          UPLOAD_MAX_CONCURRENT_CHUNKS: "64",
          UPLOAD_MAX_CONCURRENT_PER_WEBHOOK: "4",
          DISCORD_UPLOAD_TIMEOUT_MS: "120000",
        },
      });
      expect(custom.uploadMaxConcurrentChunks).toBe(64);
      expect(custom.uploadMaxConcurrentPerWebhook).toBe(4);
      expect(custom.discordUploadTimeoutMs).toBe(120_000);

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

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            UPLOAD_MAX_CONCURRENT_PER_WEBHOOK: "0",
          },
        })
      ).toThrow(/UPLOAD_MAX_CONCURRENT_PER_WEBHOOK/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            UPLOAD_MAX_CONCURRENT_PER_WEBHOOK: String(MAX_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK + 1),
          },
        })
      ).toThrow(/UPLOAD_MAX_CONCURRENT_PER_WEBHOOK/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            UPLOAD_MAX_CONCURRENT_PER_WEBHOOK: "two",
          },
        })
      ).toThrow(/Invalid integer for UPLOAD_MAX_CONCURRENT_PER_WEBHOOK/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            DISCORD_UPLOAD_TIMEOUT_MS: String(MIN_DISCORD_UPLOAD_TIMEOUT_MS - 1),
          },
        })
      ).toThrow(/DISCORD_UPLOAD_TIMEOUT_MS/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            DISCORD_UPLOAD_TIMEOUT_MS: String(MAX_DISCORD_UPLOAD_TIMEOUT_MS + 1),
          },
        })
      ).toThrow(/DISCORD_UPLOAD_TIMEOUT_MS/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            DISCORD_UPLOAD_TIMEOUT_MS: "fast",
          },
        })
      ).toThrow(/Invalid integer for DISCORD_UPLOAD_TIMEOUT_MS/);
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

    // Admin adds webhook #3 -> cache invalidated -> recommendedConcurrency increases from 4 (2*2) to 6 (3*2)
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(4);
    const addRes = await h.req(adminJar, "POST", "/api/admin/webhooks", {
      json: { label: "Hook 3", url: WEBHOOK_3, enabled: true },
    });
    expect(addRes.status).toBe(201);
    const addedId = ((await addRes.json()) as { webhook: { id: string } }).webhook.id;
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(6);
    expect(decryptSpy).toHaveBeenCalledTimes(2);

    // Admin disables webhook #3 -> cache invalidated -> drops back to 4
    expect(
      (await h.req(adminJar, "PATCH", `/api/admin/webhooks/${addedId}`, { json: { enabled: false } }))
        .status
    ).toBe(200);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(4);
    expect(decryptSpy).toHaveBeenCalledTimes(3);

    // Admin deletes webhook #3 -> cache invalidated
    expect((await h.req(adminJar, "DELETE", `/api/admin/webhooks/${addedId}`)).status).toBe(200);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(4);
    expect(decryptSpy).toHaveBeenCalledTimes(4);

    // Direct DB add also auto-invalidates cache via webhookPoolVersion
    h.db.addWebhook("Direct DB Hook", WEBHOOK_3, true);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(6);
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
    h.mockDiscord.failOnUploadStatus = 403;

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
      uploadMaxConcurrentChunks: DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS,
      uploadMaxConcurrentPerWebhook: DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK,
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

    // Inspect routing telemetry before upload -> pool mode with 5 webhooks, effectiveConcurrency = min(12, 5*2) = 10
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
      maxConcurrentChunks: 12,
      effectiveConcurrency: 10,
      byoOverrideActive: false,
    });

    // Upload a 10+ chunk file (~40 KiB) via parallel chunked upload API
    const payload = crypto.randomBytes(40_000);
    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "five-webhooks.bin", size: payload.byteLength },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.recommendedConcurrency).toBe(10);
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
    expect(listCleared.routing.effectiveConcurrency).toBe(10);
  });
});

describe("Proactive Rate-Limit Tracking, Global Cooldown, Per-Webhook Pipelining & Transient Failover", () => {
  const WEBHOOK_4 = "https://discord.com/api/webhooks/700000000000000004/TOKEN_FOUR_SECRET_DDD";
  const WEBHOOK_5 = "https://discord.com/api/webhooks/700000000000000005/TOKEN_FIVE_SECRET_EEE";
  const WEBHOOK_6 = "https://discord.com/api/webhooks/700000000000000006/TOKEN_SIX_SECRET_FFF";
  const WEBHOOK_7 = "https://discord.com/api/webhooks/700000000000000007/TOKEN_SEVEN_SECRET_GGG";

  it("proactively switches away from webhook #1 on 200 OK with X-RateLimit-Remaining: 0 (0 HTTP 429s)", async () => {
    const h = createHarness({
      webhookUrls: [WEBHOOK_1, WEBHOOK_2],
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
    });
    const { jar: adminJar } = await setupAdmin(h);

    // First 200 OK from WEBHOOK_1 reports remaining=0 with a 10s reset window
    h.mockDiscord.responseHeadersByUrl.set(WEBHOOK_1, [
      {
        "X-RateLimit-Limit": "5",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset-After": "10",
        "X-RateLimit-Bucket": "bucket-hook-1",
      },
    ]);
    // WEBHOOK_2 always reports healthy remaining quota
    h.mockDiscord.responseHeadersByUrl.set(WEBHOOK_2, [
      { "X-RateLimit-Limit": "5", "X-RateLimit-Remaining": "4", "X-RateLimit-Reset-After": "2" },
      { "X-RateLimit-Limit": "5", "X-RateLimit-Remaining": "3", "X-RateLimit-Reset-After": "2" },
      { "X-RateLimit-Limit": "5", "X-RateLimit-Remaining": "2", "X-RateLimit-Reset-After": "2" },
      { "X-RateLimit-Limit": "5", "X-RateLimit-Remaining": "1", "X-RateLimit-Reset-After": "2" },
    ]);

    const payload = crypto.randomBytes(16_000);
    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "proactive-rl.bin", size: payload.byteLength },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.chunks.length).toBeGreaterThanOrEqual(4);

    // Upload sequentially so WEBHOOK_1's proactive remaining=0 header is observed before chunks 1..N
    for (const c of session.chunks) {
      const putRes = await h.req(
        adminJar,
        "PUT",
        `/api/uploads/${session.uploadId}/chunks/${c.chunkIndex}`,
        { body: payload.subarray(c.offset, c.offset + c.size) }
      );
      expect(putRes.status).toBe(200);
    }

    const completeRes = await h.req(adminJar, "POST", `/api/uploads/${session.uploadId}/complete`);
    expect(completeRes.status).toBe(201);
    const completed = (await completeRes.json()) as CompleteUploadSessionResponse;

    // Zero HTTP 429s and zero sleeps!
    expect(h.mockDiscord.rateLimitHits).toBe(0);
    expect(h.sleeps).toEqual([]);
    // WEBHOOK_1 handled only the initial chunk before proactively switching all remaining chunks to WEBHOOK_2
    expect(h.mockDiscord.uploadWebhookUrls[0]).toBe(WEBHOOK_1);
    expect(h.mockDiscord.uploadWebhookUrls.slice(1).every((u) => u === WEBHOOK_2)).toBe(true);
    expect(h.storage.webhookScheduler.getCooldownRemainingMs(WEBHOOK_1)).toBeGreaterThan(0);

    // Decrypted download matches byte-for-byte
    const dlRes = await h.req(adminJar, "GET", `/api/nodes/${completed.node.id}/content`);
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer()).equals(payload)).toBe(true);
  });

  it("applies X-RateLimit-Global across all webhooks on 200 OK headers and 429 global responses", async () => {
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
    const db = new VaultDb(":memory:", masterKey);
    try {
      db.addWebhook("W1", WEBHOOK_1, true);
      db.addWebhook("W2", WEBHOOK_2, true);
      let fakeNow = 50_000;
      const scheduler = new WebhookScheduler(db, {
        maxConcurrentChunks: 12,
        maxConcurrentPerWebhook: 2,
        nowImpl: () => fakeNow,
      });

      // Global rate-limit header reported via 200 OK response
      scheduler.reportResponseRateLimit(WEBHOOK_1, {
        limit: 50,
        remaining: 0,
        resetAfterMs: 3_500,
        bucket: null,
        isGlobal: true,
      });

      // Both W1 and W2 observe the global cooldown waitMs
      const l1 = scheduler.acquireWebhook("u1");
      expect(l1.waitMs).toBe(3_500);
      const l2 = scheduler.acquireWebhook("u1");
      expect(l2.waitMs).toBe(3_500);
      expect(scheduler.getCooldownRemainingMs(WEBHOOK_2)).toBe(3_500);
      scheduler.releaseWebhook(l1);
      scheduler.releaseWebhook(l2);

      // Advance past expiry -> global cooldown clears
      fakeNow = 54_000;
      const l3 = scheduler.acquireWebhook("u1");
      expect(l3.waitMs).toBe(0);
      scheduler.releaseWebhook(l3);

      // Global 429 via reportRateLimit(..., true) also applies to all webhooks
      scheduler.reportRateLimit(WEBHOOK_1, 6_000, true);
      const l4 = scheduler.acquireWebhook("u1", new Set([WEBHOOK_1]));
      expect(l4.url).toBe(WEBHOOK_2);
      expect(l4.waitMs).toBe(6_000);
      scheduler.releaseWebhook(l4);
    } finally {
      db.close();
    }

    // Integration check: DiscordClient parses 429 JSON global:true and X-RateLimit-Global header,
    // and StorageService sleeps for the global cooldown and succeeds on retry
    const h = createHarness({ webhookUrls: [WEBHOOK_1, WEBHOOK_2] });
    const { user: admin } = await setupAdmin(h);
    h.mockDiscord.rateLimitUrls.set(WEBHOOK_1, {
      remaining: 1,
      retryAfterSec: 0.05,
      isGlobal: true,
      headerGlobal: true,
    });

    const singleErrClient = new DiscordClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ retry_after: 1.2, global: true }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "1.2",
            "X-RateLimit-Global": "true",
            "X-RateLimit-Limit": "50",
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset-After": "1.2",
            "X-RateLimit-Bucket": "global-bkt",
          },
        }),
    });
    let caught: unknown;
    try {
      await singleErrClient.uploadChunkSingleAttempt(WEBHOOK_1, Buffer.from("abc"), "c.enc");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DiscordRateLimitError);
    const rlErr = caught as DiscordRateLimitError;
    expect(rlErr.isGlobal).toBe(true);
    expect(rlErr.retryAfterMs).toBe(1_200);
    expect(rlErr.rateLimit).toEqual({
      limit: 50,
      remaining: 0,
      resetAfterMs: 1_200,
      bucket: "global-bkt",
      isGlobal: true,
    });

    // Failover path on global 429 waits for global cooldown rather than zero-wait hammering another webhook
    const result = await h.storage.uploadCiphertextWithFailover(
      admin.id,
      Buffer.from("global-rl-payload"),
      "global.enc"
    );
    expect(result.uploaded.messageId).toBeTruthy();
    expect(h.sleeps.length).toBeGreaterThanOrEqual(1);
    expect(h.sleeps[0]).toBeGreaterThan(0);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);
  });

  it("pipelines per-webhook (5 webhooks -> 10, capped at 12, BYO=1), fills idle webhooks first, and prevents over-pipelining when remaining <= inFlight", async () => {
    // 1. 5 webhooks with default maxConcurrentChunks=12 & maxConcurrentPerWebhook=2 -> effectiveConcurrency = 10
    const h = createHarness({
      webhookUrls: [WEBHOOK_1, WEBHOOK_2, WEBHOOK_3, WEBHOOK_4, WEBHOOK_5],
    });
    const { jar: adminJar, user: admin } = await setupAdmin(h);
    const { jar: bobJar, user: bob } = await createMember(h, adminJar, "bob");

    expect(h.storage.maxConcurrentChunks).toBe(12);
    expect(h.storage.maxConcurrentPerWebhook).toBe(2);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(10);

    const routingRes = await h.req(adminJar, "GET", "/api/admin/webhooks");
    expect(routingRes.status).toBe(200);
    const routingBody = (await routingRes.json()) as { routing: WebhookPoolRoutingInfo };
    expect(routingBody.routing).toMatchObject({
      mode: "pool",
      enabledPoolCount: 5,
      maxConcurrentChunks: 12,
      effectiveConcurrency: 10,
      byoOverrideActive: false,
    });

    // Adding 2 more webhooks (7 total -> 7*2 = 14) caps at maxConcurrentChunks = 12
    h.db.addWebhook("W6", WEBHOOK_6, true);
    h.db.addWebhook("W7", WEBHOOK_7, true);
    expect(h.storage.getRecommendedConcurrency(admin.id)).toBe(12);

    // BYO user stays at concurrency 1
    expect(
      (await h.req(bobJar, "PUT", "/api/account/byo-webhook", { json: { webhookUrl: BYO_WEBHOOK } }))
        .status
    ).toBe(200);
    expect(h.storage.getRecommendedConcurrency(bob.id)).toBe(1);

    // 2. Scheduler unit checks: idle webhooks filled before pipelining 2nd chunk, and remaining <= inFlight prevents over-pipelining
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
    const db = new VaultDb(":memory:", masterKey);
    try {
      db.addWebhook("W1", WEBHOOK_1, true);
      db.addWebhook("W2", WEBHOOK_2, true);
      db.addWebhook("W3", WEBHOOK_3, true);
      let fakeNow = 100_000;
      const scheduler = new WebhookScheduler(db, {
        maxConcurrentChunks: 12,
        maxConcurrentPerWebhook: 2,
        nowImpl: () => fakeNow,
      });

      // Acquire 3 leases -> all 3 idle webhooks get 1 each before any gets a 2nd
      const firstWave = [
        scheduler.acquireWebhook("u1"),
        scheduler.acquireWebhook("u1"),
        scheduler.acquireWebhook("u1"),
      ];
      expect(new Set(firstWave.map((l) => l.url))).toEqual(
        new Set([WEBHOOK_1, WEBHOOK_2, WEBHOOK_3])
      );
      expect(scheduler.getInFlightCount(WEBHOOK_1)).toBe(1);
      expect(scheduler.getInFlightCount(WEBHOOK_2)).toBe(1);
      expect(scheduler.getInFlightCount(WEBHOOK_3)).toBe(1);

      // Acquire 4th lease -> pipelines a 2nd chunk onto one of the 3 webhooks
      const fourth = scheduler.acquireWebhook("u1");
      expect(fourth.waitMs).toBe(0);
      expect(scheduler.getInFlightCount(fourth.url)).toBe(2);

      for (const l of [...firstWave, fourth]) {
        scheduler.releaseWebhook(l);
      }

      // Proactive saturation guard: W1 reports remaining=1 with 5s reset
      scheduler.reportResponseRateLimit(WEBHOOK_1, {
        limit: 5,
        remaining: 1,
        resetAfterMs: 5_000,
        bucket: "b1",
        isGlobal: false,
      });
      // Also make W3 cooldown so we test W1 vs W2 deterministically
      scheduler.reportRateLimit(WEBHOOK_3, 10_000);

      // Force W1 to be acquired first (exclude W2), leaving W1 with inFlight=1 and remaining=1
      const w1First = scheduler.acquireWebhook("u1", new Set([WEBHOOK_2]));
      expect(w1First.url).toBe(WEBHOOK_1);
      expect(w1First.waitMs).toBe(0);
      expect(scheduler.getInFlightCount(WEBHOOK_1)).toBe(1);

      // Now even if W2 already has inFlight=1 (both at inFlight=1), W1 has remaining (1) <= inFlight (1),
      // so scheduler MUST NOT pipeline a 2nd chunk onto W1; it picks W2 instead!
      const w2First = scheduler.acquireWebhook("u1");
      expect(w2First.url).toBe(WEBHOOK_2);
      expect(w2First.waitMs).toBe(0);

      const nextPick = scheduler.acquireWebhook("u1");
      expect(nextPick.url).toBe(WEBHOOK_2);
      expect(nextPick.waitMs).toBe(0);
      expect(scheduler.getInFlightCount(WEBHOOK_1)).toBe(1);
      expect(scheduler.getInFlightCount(WEBHOOK_2)).toBe(2);

      // If W2 is ALSO saturated (remaining=2 <= inFlight=2), next acquire sees all saturated and returns waitMs
      scheduler.reportResponseRateLimit(WEBHOOK_2, {
        limit: 5,
        remaining: 2,
        resetAfterMs: 8_000,
        bucket: "b2",
        isGlobal: false,
      });
      const saturatedPick = scheduler.acquireWebhook("u1");
      expect(saturatedPick.url).toBe(WEBHOOK_1); // earliest resetAtMs (5_000 < 8_000 < 10_000)
      expect(saturatedPick.waitMs).toBe(5_000);

      scheduler.releaseWebhook(w1First);
      scheduler.releaseWebhook(w2First);
      scheduler.releaseWebhook(nextPick);
      scheduler.releaseWebhook(saturatedPick);
    } finally {
      db.close();
    }
  });

  it("fails over cleanly on Discord 502, 503, network error, and uploadTimeoutMs timeout with verified DV3 bytes and zero leaked semaphore slots", async () => {
    const h = createHarness({
      webhookUrls: [WEBHOOK_1, WEBHOOK_2],
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
      discordUploadTimeoutMs: 40,
    });
    const { jar: adminJar } = await setupAdmin(h);

    // Inject 502, 503, network failure, and a hung socket (timeout) on WEBHOOK_1; WEBHOOK_2 stays healthy
    h.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_1, [
      { kind: "http", status: 502 },
      { kind: "http", status: 503 },
      { kind: "network", message: "fetch failed: socket hang up" },
      { kind: "hang" },
    ]);

    const payload = crypto.randomBytes(20_000);
    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "resilient-failover.bin", size: payload.byteLength },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    expect(session.chunks.length).toBeGreaterThanOrEqual(5);

    // Upload chunks — every transient error on WEBHOOK_1 fails over to WEBHOOK_2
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
    const completed = (await completeRes.json()) as CompleteUploadSessionResponse;

    // Zero leaked semaphore slots or webhook leases
    expect(h.storage.chunkSemaphore.activeCount).toBe(0);
    expect(h.storage.chunkSemaphore.waitingCount).toBe(0);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);

    // Full download decrypts DV3 chunks identically
    const dlRes = await h.req(adminJar, "GET", `/api/nodes/${completed.node.id}/content`);
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer()).equals(payload)).toBe(true);

    // Direct DiscordClient streaming timeout check: hung request aborts cleanly, cancels stream, throws DiscordTransientError(isTimeout=true)
    let receivedSignal: AbortSignal | undefined;
    let streamReadThrew = false;
    const timeoutClient = new DiscordClient({
      useStreamingMultipart: true,
      uploadTimeoutMs: 35,
      fetchImpl: async (_input, init) => {
        receivedSignal = init?.signal ?? undefined;
        const body = init?.body as ReadableStream<Uint8Array>;
        const reader = body.getReader();
        // Read just the first chunk (header) and then stall until aborted
        await reader.read();
        await new Promise<void>((_resolve, reject) => {
          receivedSignal?.addEventListener(
            "abort",
            () => {
              // Confirm subsequent pull on stream rejects once aborted
              reader.read().catch(() => {
                streamReadThrew = true;
              });
              reject(receivedSignal?.reason ?? new Error("Aborted"));
            },
            { once: true }
          );
        });
        return new Response("never", { status: 200 });
      },
    });

    let timeoutCaught: unknown;
    try {
      await timeoutClient.uploadChunkSingleAttempt(
        WEBHOOK_1,
        crypto.randomBytes(300_000),
        "hung.enc"
      );
    } catch (err) {
      timeoutCaught = err;
    }
    expect(receivedSignal?.aborted).toBe(true);
    expect(timeoutCaught).toBeInstanceOf(DiscordTransientError);
    expect((timeoutCaught as DiscordTransientError).retryable).toBe(true);
    expect((timeoutCaught as DiscordTransientError).status).toBeNull();
    expect((timeoutCaught as DiscordTransientError).isTimeout).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(streamReadThrew).toBe(true);
  });

  it("fails immediately without retrying on non-retryable HTTP 400 and 403 errors", async () => {
    for (const status of [400, 403] as const) {
      const h = createHarness({ webhookUrls: [WEBHOOK_1, WEBHOOK_2] });
      const { user: admin } = await setupAdmin(h);
      h.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_1, [{ kind: "http", status }]);
      h.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_2, [{ kind: "http", status }]);

      let caught: unknown;
      try {
        await h.storage.uploadCiphertextWithFailover(
          admin.id,
          Buffer.from("bad-request-payload"),
          `fail-${status}.enc`
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(DiscordTransientError);
      expect(caught).not.toBeInstanceOf(DiscordRateLimitError);
      expect((caught as Error).message).toContain(`HTTP ${status}`);
      // Failed fast on the very first attempt — zero retries, zero sleeps, zero leaked leases
      expect(h.mockDiscord.totalUploadCalls).toBe(1);
      expect(h.sleeps).toEqual([]);
      expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
      expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);
      expect(h.storage.chunkSemaphore.activeCount).toBe(0);
    }
  });
});

describe("Server Review Regression Suite: Strict Caps, Cooldowns, Transport Hardening & Cancellation", () => {
  const WEBHOOK_4 = "https://discord.com/api/webhooks/700000000000000004/TOKEN_FOUR_SECRET_DDD";
  const WEBHOOK_5 = "https://discord.com/api/webhooks/700000000000000005/TOKEN_FIVE_SECRET_EEE";

  it("strictly enforces per-webhook concurrency cap (<=2 across 5 webhooks with 12 concurrent uploads) and BYO cap (<=1 with 3 concurrent uploads)", async () => {
    const h = createHarness({
      webhookUrls: [WEBHOOK_1, WEBHOOK_2, WEBHOOK_3, WEBHOOK_4, WEBHOOK_5],
      uploadMaxConcurrentChunks: 12,
      uploadMaxConcurrentPerWebhook: 2,
    });
    const { jar: adminJar, user: admin } = await setupAdmin(h);
    const { jar: bobJar, user: bob } = await createMember(h, adminJar, "bob");

    h.mockDiscord.uploadDelayMs = 25;

    // 12 concurrent uploads across 5 admin webhooks (cap = 2/webhook => max 10 simultaneous)
    const adminResults = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        h.storage.uploadCiphertextWithFailover(
          admin.id,
          Buffer.from(`admin-chunk-${idx}`),
          `admin-${idx}.enc`
        )
      )
    );
    expect(adminResults).toHaveLength(12);
    expect(h.mockDiscord.peakInFlight).toBeLessThanOrEqual(10);
    expect(h.mockDiscord.peakInFlight).toBeGreaterThan(5);
    for (const url of [WEBHOOK_1, WEBHOOK_2, WEBHOOK_3, WEBHOOK_4, WEBHOOK_5]) {
      expect(h.mockDiscord.peakInFlightByUrl.get(url) ?? 0).toBeLessThanOrEqual(2);
      expect(h.storage.webhookScheduler.getInFlightCount(url)).toBe(0);
    }

    // Configure BYO webhook for Bob and fire 3 concurrent uploads -> peak on BYO MUST stay <= 1
    expect(
      (await h.req(bobJar, "PUT", "/api/account/byo-webhook", { json: { webhookUrl: BYO_WEBHOOK } }))
        .status
    ).toBe(200);
    const byoResults = await Promise.all(
      Array.from({ length: 3 }, (_, idx) =>
        h.storage.uploadCiphertextWithFailover(
          bob.id,
          Buffer.from(`byo-chunk-${idx}`),
          `byo-${idx}.enc`
        )
      )
    );
    expect(byoResults).toHaveLength(3);
    expect(byoResults.every((r) => r.webhookUrl === BYO_WEBHOOK)).toBe(true);
    expect(h.mockDiscord.peakInFlightByUrl.get(BYO_WEBHOOK)).toBe(1);
    expect(h.storage.webhookScheduler.getInFlightCount(BYO_WEBHOOK)).toBe(0);
  });

  it("never bypasses global 429, proactive global cooldown, or extended cooldown (waits full duration across bounded chunks without consuming retries)", async () => {
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
    const db = new VaultDb(":memory:", masterKey);
    try {
      db.addWebhook("W1", WEBHOOK_1, true);
      db.addWebhook("W2", WEBHOOK_2, true);

      let fakeNow = 1_000_000;
      const sleeps: number[] = [];
      let callCount = 0;
      let extendCooldownOnSleepNum: number | null = null;
      let schedulerRef: WebhookScheduler | null = null;

      let scenario: "global429" | "proactiveGlobal" | "extended" = "global429";
      const sentAtTimes: number[] = [];

      const fetchImpl: typeof globalThis.fetch = async (input) => {
        callCount += 1;
        sentAtTimes.push(fakeNow);
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const exHex = Math.floor(Date.now() / 1000 + 86_400).toString(16);

        if (scenario === "global429" && callCount === 1) {
          return new Response(JSON.stringify({ retry_after: 60, global: true }), {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "60",
              "X-RateLimit-Global": "true",
            },
          });
        }

        if (scenario === "proactiveGlobal" && callCount === 1) {
          return new Response(
            JSON.stringify({
              id: "proactive_1",
              attachments: [{ url: `https://cdn.discordapp.com/attachments/1/proactive_1/a.enc?ex=${exHex}` }],
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "X-RateLimit-Global": "true",
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset-After": "60",
              },
            }
          );
        }

        if (scenario === "extended" && callCount === 1) {
          return new Response(JSON.stringify({ retry_after: 40, global: true }), {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "40",
              "X-RateLimit-Global": "true",
            },
          });
        }

        return new Response(
          JSON.stringify({
            id: `ok_${callCount}_${url.slice(-3)}`,
            attachments: [{ url: `https://cdn.discordapp.com/attachments/1/ok_${callCount}/a.enc?ex=${exHex}` }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const discord = new DiscordClient({
        fetchImpl,
        maxRetries: 1, // Only 1 retry allowed -> proves waiting across multiple 30s chunks does NOT consume retries!
        maxRetryDelayMs: 30_000,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          fakeNow += ms;
          if (extendCooldownOnSleepNum !== null && sleeps.length === extendCooldownOnSleepNum) {
            // Another concurrent response extended global cooldown by +20s from current fakeNow
            schedulerRef?.reportRateLimit(WEBHOOK_2, 35_000, true);
          }
        },
      });

      const config: ServerConfig = {
        port: 0,
        host: "127.0.0.1",
        chunkSizeBytes: 8_192,
        minChunkSizeBytes: 4_096,
        maxChunkSizeBytes: 9_961_472,
        uploadMaxConcurrentChunks: 4,
        uploadMaxConcurrentPerWebhook: 2,
        discordUploadTimeoutMs: 60_000,
        dbPath: ":memory:",
        masterKey,
        webhookUrls: [WEBHOOK_1, WEBHOOK_2],
        defaultQuotaBytes: 1024 * 1024,
        sessionTtlDays: 7,
        trashRetentionDays: 30,
        orphanUploadHours: 6,
        cleanupIntervalMs: 0,
        cookieSecure: "false",
        adminUsername: null,
        adminPassword: null,
      };
      const storage = new StorageService(db, discord, config, { nowImpl: () => fakeNow });
      schedulerRef = storage.webhookScheduler;

      // 1. 60s global 429 waits full 60s across two 30s chunks and succeeds with maxRetries=1
      const t0 = fakeNow;
      const res1 = await storage.uploadCiphertextWithFailover("u1", Buffer.from("p1"), "p1.enc");
      expect(res1.uploaded.messageId).toBeTruthy();
      expect(callCount).toBe(2);
      expect(sleeps).toEqual([30_000, 30_000]);
      expect(sentAtTimes).toEqual([t0, t0 + 60_000]);

      // 2. 60s proactive global cooldown waits full 60s before next request is sent
      scenario = "proactiveGlobal";
      callCount = 0;
      sleeps.length = 0;
      sentAtTimes.length = 0;
      const t1 = fakeNow;
      await storage.uploadCiphertextWithFailover("u1", Buffer.from("p2a"), "p2a.enc");
      await storage.uploadCiphertextWithFailover("u1", Buffer.from("p2b"), "p2b.enc");
      expect(callCount).toBe(2);
      expect(sleeps).toEqual([30_000, 30_000]);
      expect(sentAtTimes).toEqual([t1, t1 + 60_000]);

      // 3. Cooldown extended while sleeping waits the additional time before sending
      scenario = "extended";
      callCount = 0;
      sleeps.length = 0;
      sentAtTimes.length = 0;
      extendCooldownOnSleepNum = 1; // After 1st 30s sleep (fakeNow=t2+30s), extends global cooldown to t2+65s (+35s remaining)
      const t2 = fakeNow;
      const res3 = await storage.uploadCiphertextWithFailover("u1", Buffer.from("p3"), "p3.enc");
      expect(res3.uploaded.messageId).toBeTruthy();
      expect(callCount).toBe(2);
      expect(sleeps).toEqual([30_000, 30_000, 5_000]);
      expect(sentAtTimes).toEqual([t2, t2 + 65_000]);
    } finally {
      db.close();
    }
  });

  it("handles body-read network failures, stalled 429 bodies preserving global headers, and malformed 200 JSON without retrying", async () => {
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);

    // 1. HTTP 200 whose body stream throws TypeError: terminated -> fails over to healthy WEBHOOK_2 and succeeds
    {
      const db = new VaultDb(":memory:", masterKey);
      try {
        db.addWebhook("W1", WEBHOOK_1, true);
        db.addWebhook("W2", WEBHOOK_2, true);
        const attempted: string[] = [];
        const exHex = Math.floor(Date.now() / 1000 + 86_400).toString(16);

        const discord = new DiscordClient({
          fetchImpl: async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            attempted.push(url);
            if (url.startsWith(WEBHOOK_1)) {
              const brokenBody = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.error(new TypeError(`terminated while talking to ${WEBHOOK_1}`));
                },
              });
              return new Response(brokenBody, {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            return new Response(
              JSON.stringify({
                id: "recovered_body_err",
                attachments: [{ url: `https://cdn.discordapp.com/attachments/1/recovered_body_err/a.enc?ex=${exHex}` }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          },
        });
        const config: ServerConfig = {
          port: 0,
          host: "127.0.0.1",
          chunkSizeBytes: 8_192,
          minChunkSizeBytes: 4_096,
          maxChunkSizeBytes: 9_961_472,
          uploadMaxConcurrentChunks: 4,
          uploadMaxConcurrentPerWebhook: 2,
          discordUploadTimeoutMs: 5_000,
          dbPath: ":memory:",
          masterKey,
          webhookUrls: [WEBHOOK_1, WEBHOOK_2],
          defaultQuotaBytes: 1024 * 1024,
          sessionTtlDays: 7,
          trashRetentionDays: 30,
          orphanUploadHours: 6,
          cleanupIntervalMs: 0,
          cookieSecure: "false",
          adminUsername: null,
          adminPassword: null,
        };
        const storage = new StorageService(db, discord, config);
        const res = await storage.uploadCiphertextWithFailover("u1", Buffer.from("abc"), "body-err.enc");
        expect(res.uploaded.messageId).toBe("recovered_body_err");
        expect(res.webhookUrl).toBe(WEBHOOK_2);
        expect(attempted).toHaveLength(2);
        expect(attempted[0]).toContain(WEBHOOK_1);
        expect(attempted[1]).toContain(WEBHOOK_2);
        expect(storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
        expect(storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);
      } finally {
        db.close();
      }
    }

    // 2. HTTP 429 with X-RateLimit-Global: true & Retry-After: 5 whose JSON body stalls -> STILL records global cooldown
    {
      const db = new VaultDb(":memory:", masterKey);
      try {
        db.addWebhook("W1", WEBHOOK_1, true);
        db.addWebhook("W2", WEBHOOK_2, true);
        let fakeNow = 500_000;
        const sleeps: number[] = [];
        let calls = 0;
        const exHex = Math.floor(Date.now() / 1000 + 86_400).toString(16);

        const discord = new DiscordClient({
          uploadTimeoutMs: 30,
          sleepImpl: async (ms) => {
            sleeps.push(ms);
            fakeNow += ms;
          },
          fetchImpl: async () => {
            calls += 1;
            if (calls === 1) {
              const stalledStream = new ReadableStream<Uint8Array>({
                start() {
                  // Never enqueues or closes -> stalls response.text() until uploadTimeoutMs
                },
              });
              return new Response(stalledStream, {
                status: 429,
                headers: {
                  "Content-Type": "application/json",
                  "X-RateLimit-Global": "true",
                  "Retry-After": "5",
                },
              });
            }
            return new Response(
              JSON.stringify({
                id: "after_stalled_429",
                attachments: [{ url: `https://cdn.discordapp.com/attachments/1/after_stalled_429/a.enc?ex=${exHex}` }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          },
        });
        const config: ServerConfig = {
          port: 0,
          host: "127.0.0.1",
          chunkSizeBytes: 8_192,
          minChunkSizeBytes: 4_096,
          maxChunkSizeBytes: 9_961_472,
          uploadMaxConcurrentChunks: 4,
          uploadMaxConcurrentPerWebhook: 2,
          discordUploadTimeoutMs: 30,
          dbPath: ":memory:",
          masterKey,
          webhookUrls: [WEBHOOK_1, WEBHOOK_2],
          defaultQuotaBytes: 1024 * 1024,
          sessionTtlDays: 7,
          trashRetentionDays: 30,
          orphanUploadHours: 6,
          cleanupIntervalMs: 0,
          cookieSecure: "false",
          adminUsername: null,
          adminPassword: null,
        };
        const storage = new StorageService(db, discord, config, { nowImpl: () => fakeNow });
        const startNow = fakeNow;
        const res = await storage.uploadCiphertextWithFailover("u1", Buffer.from("abc"), "stalled-429.enc");
        expect(res.uploaded.messageId).toBe("after_stalled_429");
        expect(calls).toBe(2);
        // Preserved 5s global cooldown instead of bypassing it!
        expect(sleeps).toEqual([5_000]);
        expect(fakeNow).toBe(startNow + 5_000);
      } finally {
        db.close();
      }
    }

    // 3. Malformed JSON on HTTP 200 fails fast without retrying
    {
      const db = new VaultDb(":memory:", masterKey);
      try {
        db.addWebhook("W1", WEBHOOK_1, true);
        db.addWebhook("W2", WEBHOOK_2, true);
        let calls = 0;
        const discord = new DiscordClient({
          fetchImpl: async () => {
            calls += 1;
            return new Response("{not-valid-json", {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          },
        });
        const config: ServerConfig = {
          port: 0,
          host: "127.0.0.1",
          chunkSizeBytes: 8_192,
          minChunkSizeBytes: 4_096,
          maxChunkSizeBytes: 9_961_472,
          uploadMaxConcurrentChunks: 4,
          uploadMaxConcurrentPerWebhook: 2,
          discordUploadTimeoutMs: 5_000,
          dbPath: ":memory:",
          masterKey,
          webhookUrls: [WEBHOOK_1, WEBHOOK_2],
          defaultQuotaBytes: 1024 * 1024,
          sessionTtlDays: 7,
          trashRetentionDays: 30,
          orphanUploadHours: 6,
          cleanupIntervalMs: 0,
          cookieSecure: "false",
          adminUsername: null,
          adminPassword: null,
        };
        const storage = new StorageService(db, discord, config);
        let caught: unknown;
        try {
          await storage.uploadCiphertextWithFailover("u1", Buffer.from("abc"), "bad-json.enc");
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(DiscordTransientError);
        expect((caught as Error).message).toContain("invalid JSON");
        expect(calls).toBe(1);
        expect(storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
      } finally {
        db.close();
      }
    }
  });

  it("enforces unified timeout when response.body.cancel() wedges on HTTP 503 and enforces uploadTimeoutMs in uploadChunk()", async () => {
    const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
    const db = new VaultDb(":memory:", masterKey);
    try {
      db.addWebhook("W1", WEBHOOK_1, true);
      db.addWebhook("W2", WEBHOOK_2, true);
      const exHex = Math.floor(Date.now() / 1000 + 86_400).toString(16);

      const discord = new DiscordClient({
        uploadTimeoutMs: 40,
        fetchImpl: async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(WEBHOOK_1)) {
            const fakeWedgedResponse = {
              ok: false,
              status: 503,
              headers: new Headers(),
              body: {
                cancel: () => new Promise<void>(() => {}), // Never resolves!
              },
            } as unknown as Response;
            return fakeWedgedResponse;
          }
          return new Response(
            JSON.stringify({
              id: "recovered_from_wedged_cancel",
              attachments: [{ url: `https://cdn.discordapp.com/attachments/1/recovered_from_wedged_cancel/a.enc?ex=${exHex}` }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        },
      });

      const config: ServerConfig = {
        port: 0,
        host: "127.0.0.1",
        chunkSizeBytes: 8_192,
        minChunkSizeBytes: 4_096,
        maxChunkSizeBytes: 9_961_472,
        uploadMaxConcurrentChunks: 4,
        uploadMaxConcurrentPerWebhook: 2,
        discordUploadTimeoutMs: 40,
        dbPath: ":memory:",
        masterKey,
        webhookUrls: [WEBHOOK_1, WEBHOOK_2],
        defaultQuotaBytes: 1024 * 1024,
        sessionTtlDays: 7,
        trashRetentionDays: 30,
        orphanUploadHours: 6,
        cleanupIntervalMs: 0,
        cookieSecure: "false",
        adminUsername: null,
        adminPassword: null,
      };
      const storage = new StorageService(db, discord, config);
      const t0 = Date.now();
      const res = await storage.uploadCiphertextWithFailover("u1", Buffer.from("abc"), "wedged.enc");
      const elapsed = Date.now() - t0;
      expect(res.uploaded.messageId).toBe("recovered_from_wedged_cancel");
      expect(res.webhookUrl).toBe(WEBHOOK_2);
      expect(elapsed).toBeLessThan(1_000);
      expect(storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
      expect(storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);
    } finally {
      db.close();
    }

    // uploadChunk() itself enforces uploadTimeoutMs
    const hangingClient = new DiscordClient({
      uploadTimeoutMs: 35,
      fetchImpl: async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new Error("Aborted")),
            { once: true }
          );
        }),
    });
    let caught: unknown;
    try {
      await hangingClient.uploadChunk(WEBHOOK_1, Buffer.from("hang"), "hang.enc");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DiscordTransientError);
    expect((caught as DiscordTransientError).isTimeout).toBe(true);
  });

  it("propagates AbortSignal cancellation through uploadSessionChunk and uploadCiphertextWithFailover without issuing further retries or leaking leases", async () => {
    const h = createHarness({
      webhookUrls: [WEBHOOK_1, WEBHOOK_2],
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
      discordUploadTimeoutMs: 5_000,
    });
    const { jar: adminJar, user: admin } = await setupAdmin(h);

    // 1. Direct uploadCiphertextWithFailover abort mid-flight stops immediately with 0 retries
    h.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_1, [{ kind: "hang" }]);
    const ac1 = new AbortController();
    const p1 = h.storage.uploadCiphertextWithFailover(
      admin.id,
      Buffer.from("abort-direct"),
      "abort-direct.enc",
      ac1.signal
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(h.mockDiscord.totalUploadCalls).toBe(1);
    ac1.abort(new Error("client disconnected"));

    let caught1: unknown;
    try {
      await p1;
    } catch (err) {
      caught1 = err;
    }
    expect(caught1).toBeInstanceOf(Error);
    expect((caught1 as Error).name).toBe("AbortError");
    expect(caught1).not.toBeInstanceOf(DiscordTransientError);
    // Zero additional upstream requests after abort!
    expect(h.mockDiscord.totalUploadCalls).toBe(1);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);

    // 2. FsService.uploadSessionChunk abort mid-flight stops upstream request & releases semaphore + webhook lease
    const payload = crypto.randomBytes(6_000);
    const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
      json: { parentId: null, name: "abort-session-chunk.bin", size: payload.byteLength },
    });
    expect(initRes.status).toBe(201);
    const session = (await initRes.json()) as InitUploadSessionResponse;
    const c0 = session.chunks[0]!;

    h.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_1, [{ kind: "hang" }]);
    h.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_2, [{ kind: "hang" }]);
    const callsBefore = h.mockDiscord.totalUploadCalls;
    const ac2 = new AbortController();
    const chunkStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(c0.offset, c0.offset + c0.size));
        controller.close();
      },
    });
    const p2 = h.fsService.uploadSessionChunk(
      admin.id,
      session.uploadId,
      c0.chunkIndex,
      chunkStream,
      String(c0.size),
      ac2.signal
    );

    await new Promise((r) => setTimeout(r, 15));
    expect(h.mockDiscord.totalUploadCalls).toBe(callsBefore + 1);
    expect(h.storage.chunkSemaphore.activeCount).toBe(1);
    ac2.abort();

    let caught2: unknown;
    try {
      await p2;
    } catch (err) {
      caught2 = err;
    }
    expect(caught2).toBeInstanceOf(Error);
    expect((caught2 as Error).name).toBe("AbortError");
    expect(h.mockDiscord.totalUploadCalls).toBe(callsBefore + 1);
    expect(h.storage.chunkSemaphore.activeCount).toBe(0);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);

    // 3. StorageService.uploadStreamToNode aborts sibling in-flight uploads when one chunk fails
    const hStream = createHarness({
      webhookUrls: [WEBHOOK_1, WEBHOOK_2],
      uploadMaxConcurrentChunks: 2,
      minChunkSizeBytes: 2_048,
      chunkSizeBytes: 4_096,
      discordUploadTimeoutMs: 5_000,
    });
    const { jar: streamAdminJar } = await setupAdmin(hStream);
    // Chunk 1 on WEBHOOK_1 hangs until aborted; Chunk 2 on WEBHOOK_2 fails with non-retryable 403
    hStream.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_1, [{ kind: "hang" }]);
    hStream.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_2, [{ kind: "http", status: 403 }]);
    const streamPayload = crypto.randomBytes(12_000);
    const tStart = Date.now();
    const streamRes = await hStream.req(streamAdminJar, "POST", "/api/nodes/upload?name=abort-sibling.bin", {
      body: streamPayload,
    });
    const streamElapsed = Date.now() - tStart;
    expect(streamRes.status).toBe(500);
    // Settled quickly via streamAbortController.abort() rather than waiting 5000ms for WEBHOOK_1 hang!
    expect(streamElapsed).toBeLessThan(1_000);
    expect(hStream.storage.chunkSemaphore.activeCount).toBe(0);
    expect(hStream.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
    expect(hStream.storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);
  });

  it("enforces strict rate-limit header parsing (rejects -1 and 1e308, clamps large delays, decimal-only reset-after) and treats HTTP 522 as transient", async () => {
    // Unit checks on header parsers
    expect(parseRetryAfterHeaderMs("-1")).toBeNull();
    expect(parseRetryAfterHeaderMs("-0.5")).toBeNull();
    expect(parseRetryAfterHeaderMs("1e308")).toBeNull();
    expect(parseRetryAfterHeaderMs("1e5")).toBeNull();
    expect(parseRetryAfterHeaderMs("+5")).toBeNull();
    expect(parseRetryAfterHeaderMs("garbage 1")).toBeNull();
    expect(parseRetryAfterHeaderMs("not-a-date 2027")).toBeNull();
    expect(parseRetryAfterHeaderMs("2.5")).toBe(2_500);
    expect(parseRetryAfterHeaderMs("9999999")).toBe(MAX_PARSED_RATE_LIMIT_DELAY_MS);
    expect(parseSecondsHeaderMs("-1")).toBeNull();
    expect(parseSecondsHeaderMs("1e308")).toBeNull();
    expect(parseSecondsHeaderMs("Wed, 21 Oct 2099 07:28:00 GMT")).toBeNull();
    expect(parseSecondsHeaderMs("12.25")).toBe(12_250);
    expect(parseSecondsHeaderMs("9999999")).toBe(MAX_PARSED_RATE_LIMIT_DELAY_MS);

    // Valid future HTTP-date on Retry-After is clamped to MAX_PARSED_RATE_LIMIT_DELAY_MS
    const farFutureDate = new Date(Date.now() + 86_400_000).toUTCString();
    expect(parseRetryAfterHeaderMs(farFutureDate)).toBe(MAX_PARSED_RATE_LIMIT_DELAY_MS);

    // 429 with Retry-After: -1 does NOT override valid JSON retry_after: 3.5
    const negHeaderClient = new DiscordClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ retry_after: 3.5 }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "-1",
            "X-RateLimit-Reset-After": "1e308",
          },
        }),
    });
    let caughtRl: unknown;
    try {
      await negHeaderClient.uploadChunkSingleAttempt(WEBHOOK_1, Buffer.from("x"), "x.enc");
    } catch (err) {
      caughtRl = err;
    }
    expect(caughtRl).toBeInstanceOf(DiscordRateLimitError);
    expect((caughtRl as DiscordRateLimitError).retryAfterMs).toBe(3_500);

    // HTTP 522 Cloudflare timeout is classified as DiscordTransientError
    const cf522Client = new DiscordClient({
      fetchImpl: async () => new Response("Connection Timed Out", { status: 522 }),
    });
    let caught522: unknown;
    try {
      await cf522Client.uploadChunkSingleAttempt(WEBHOOK_1, Buffer.from("x"), "x.enc");
    } catch (err) {
      caught522 = err;
    }
    expect(caught522).toBeInstanceOf(DiscordTransientError);
    expect((caught522 as DiscordTransientError).status).toBe(522);
  });

  it.each([
    { label: "HTTP 502", fault: { kind: "http" as const, status: 502 } },
    { label: "HTTP 503", fault: { kind: "http" as const, status: 503 } },
    { label: "HTTP 522", fault: { kind: "http" as const, status: 522 } },
    { label: "network error", fault: { kind: "network" as const, message: "fetch failed: ECONNRESET" } },
    { label: "timeout", fault: { kind: "hang" as const } },
  ])(
    "isolated transient failover ($label): consumes fault, fails over WEBHOOK_1 -> WEBHOOK_2, preserves DV3 bytes, leaks 0 slots",
    async ({ fault }) => {
      const h = createHarness({
        webhookUrls: [WEBHOOK_1, WEBHOOK_2],
        minChunkSizeBytes: 2_048,
        chunkSizeBytes: 4_096,
        discordUploadTimeoutMs: 40,
      });
      const { jar: adminJar } = await setupAdmin(h);

      h.mockDiscord.scriptedErrorsByUrl.set(WEBHOOK_1, [fault]);

      // Small single-chunk payload for deterministic sequence assertion: attempt 1 on WEBHOOK_1 -> fails over to WEBHOOK_2
      const payload = crypto.randomBytes(1_500);
      const initRes = await h.req(adminJar, "POST", "/api/uploads/init", {
        json: { parentId: null, name: "param-failover.bin", size: payload.byteLength },
      });
      expect(initRes.status).toBe(201);
      const session = (await initRes.json()) as InitUploadSessionResponse;
      expect(session.chunks).toHaveLength(1);

      const c0 = session.chunks[0]!;
      const putRes = await h.req(
        adminJar,
        "PUT",
        `/api/uploads/${session.uploadId}/chunks/${c0.chunkIndex}`,
        { body: payload.subarray(c0.offset, c0.offset + c0.size) }
      );
      expect(putRes.status).toBe(200);

      const completeRes = await h.req(adminJar, "POST", `/api/uploads/${session.uploadId}/complete`);
      expect(completeRes.status).toBe(201);
      const completed = (await completeRes.json()) as CompleteUploadSessionResponse;

      // Fault was actually consumed
      expect(h.mockDiscord.scriptedErrorsByUrl.get(WEBHOOK_1)).toHaveLength(0);
      // Exact attempted webhook sequence: WEBHOOK_1 failed -> WEBHOOK_2 succeeded
      expect(h.mockDiscord.attemptedWebhookUrls).toEqual([WEBHOOK_1, WEBHOOK_2]);
      expect(h.mockDiscord.uploadWebhookUrls).toEqual([WEBHOOK_2]);

      // Decrypted output matches byte-for-byte
      const dlRes = await h.req(adminJar, "GET", `/api/nodes/${completed.node.id}/content`);
      expect(dlRes.status).toBe(200);
      expect(Buffer.from(await dlRes.arrayBuffer()).equals(payload)).toBe(true);

      // Final clean state: zero active semaphore slots and zero in-flight webhook leases
      expect(h.storage.chunkSemaphore.activeCount).toBe(0);
      expect(h.storage.chunkSemaphore.waitingCount).toBe(0);
      expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
      expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_2)).toBe(0);
    }
  );

  it("enforces canonical webhook identity and restrictive BYO cap across overlapping admin/BYO and hostname variants", async () => {
    const h = createHarness({
      webhookUrls: [WEBHOOK_1],
      uploadMaxConcurrentChunks: 6,
      uploadMaxConcurrentPerWebhook: 2,
    });
    const { jar: adminJar, user: admin } = await setupAdmin(h);
    const { jar: bobJar, user: bob } = await createMember(h, adminJar, "bob-byo");
    const { jar: carolJar, user: carol } = await createMember(h, adminJar, "carol-byo");

    // Bob configures BYO pointing to the SAME webhook as admin pool (WEBHOOK_1),
    // Carol configures BYO pointing to canary.discord.com variant of the SAME webhook ID!
    const WEBHOOK_1_CANARY = WEBHOOK_1.replace("https://discord.com/", "https://canary.discord.com/");
    expect(
      (await h.req(bobJar, "PUT", "/api/account/byo-webhook", { json: { webhookUrl: WEBHOOK_1 } }))
        .status
    ).toBe(200);
    expect(
      (
        await h.req(carolJar, "PUT", "/api/account/byo-webhook", {
          json: { webhookUrl: WEBHOOK_1_CANARY },
        })
      ).status
    ).toBe(200);

    // 1. Bob acquires BYO lease -> admin pool MUST wait rather than admitting concurrently on same webhook
    const byoLease = await h.storage.webhookScheduler.acquireWebhookAsync(bob.id);
    expect(byoLease.isByo).toBe(true);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(1);
    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1_CANARY)).toBe(1);

    let adminAdmitted = false;
    const adminLeasePromise = h.storage.webhookScheduler.acquireWebhookAsync(admin.id).then((l) => {
      adminAdmitted = true;
      return l;
    });
    let carolAdmitted = false;
    const carolLeasePromise = h.storage.webhookScheduler.acquireWebhookAsync(carol.id).then((l) => {
      carolAdmitted = true;
      return l;
    });

    await new Promise((r) => setTimeout(r, 25));
    expect(adminAdmitted).toBe(false);
    expect(carolAdmitted).toBe(false);

    // Release Bob's lease -> next waiter (admin) is admitted while Carol still waits on canonical key
    h.storage.webhookScheduler.releaseWebhook(byoLease);
    const adminLease = await adminLeasePromise;
    expect(adminAdmitted).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(carolAdmitted).toBe(false);

    // Release admin's lease -> Carol is admitted cleanly
    h.storage.webhookScheduler.releaseWebhook(adminLease);
    const carolLease = await carolLeasePromise;
    expect(carolAdmitted).toBe(true);
    h.storage.webhookScheduler.releaseWebhook(carolLease);

    expect(h.storage.webhookScheduler.getInFlightCount(WEBHOOK_1)).toBe(0);
  });

  it("publishes 429 and proactive 2xx rate-limit headers immediately before body completes and sleeps full delay in uploadChunk()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-header-imm-"));
    const db = new VaultDb(path.join(tmpDir, "vault.sqlite"), parseMasterKey(TEST_MASTER_KEY_HEX));
    try {
      db.addWebhook("Hook 1", WEBHOOK_1, true);
    db.addWebhook("Hook 2", WEBHOOK_2, true);
    const admin = db.createUser({
      username: "admin",
      passwordHash: "hash",
      role: "admin",
      quotaBytes: 1024 * 1024,
    });

    let fakeNow = 500_000;
    const sleeps: number[] = [];
    let releaseStalledBody!: () => void;
    const stalledBodyGate = new Promise<void>((resolve) => {
      releaseStalledBody = resolve;
    });
    let callIdx = 0;

    const discord = new DiscordClient({
      uploadTimeoutMs: 5_000,
      maxRetryDelayMs: 30_000,
      sleepImpl: async (ms, signal) => {
        if (signal?.aborted) throw new Error("Aborted");
        sleeps.push(ms);
        fakeNow += ms;
      },
      fetchImpl: async () => {
        callIdx += 1;
        if (callIdx === 1) {
          // Stalled global 429 response body with headers already delivered
          const res = new Response(null, {
            status: 429,
            headers: {
              "X-RateLimit-Global": "true",
              "Retry-After": "5",
            },
          });
          Object.defineProperty(res, "text", {
            value: async () => {
              await stalledBodyGate;
              return JSON.stringify({ global: true, retry_after: 5 });
            },
          });
          return res;
        }
        return new Response(
          JSON.stringify({
            id: `msg-${callIdx}`,
            attachments: [{ url: `https://cdn.discordapp.com/attachments/1/msg-${callIdx}/x.enc` }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    const config: ServerConfig = {
      port: 0,
      host: "127.0.0.1",
      chunkSizeBytes: 4_096,
      minChunkSizeBytes: 2_048,
      maxChunkSizeBytes: 4_096,
      uploadMaxConcurrentChunks: 4,
      uploadMaxConcurrentPerWebhook: 2,
      dbPath: path.join(tmpDir, "vault.sqlite"),
      masterKey: parseMasterKey(TEST_MASTER_KEY_HEX),
      webhookUrls: [],
      defaultQuotaBytes: 1024 * 1024,
      sessionTtlDays: 7,
      trashRetentionDays: 30,
      orphanUploadHours: 6,
      cleanupIntervalMs: 60_000,
      cookieSecure: "false",
      adminUsername: null,
      adminPassword: null,
    };

    const storage = new StorageService(db, discord, config, { nowImpl: () => fakeNow });
    const ac = new AbortController();
    const firstUpload = storage.uploadCiphertextWithFailover(
      admin.id,
      Buffer.from("stalled-429"),
      "stalled-429.enc",
      ac.signal
    );

    // Wait one macrotask so headers are delivered while body is still stalled
    await new Promise((r) => setTimeout(r, 15));
    // Global cooldown MUST ALREADY be published before body resolves!
    expect(storage.webhookScheduler.getGlobalCooldownRemainingMs()).toBe(5_000);

    // Even if caller cancels during body stall, global cooldown remains intact for other uploads
    ac.abort();
    await expect(firstUpload).rejects.toThrow();
    expect(storage.webhookScheduler.getGlobalCooldownRemainingMs()).toBe(5_000);

    releaseStalledBody();

    // Direct uploadChunk() preserves full 60s validated delay across bounded 30s sleep chunks
    const directSleeps: number[] = [];
    let directAttempt = 0;
    const directClient = new DiscordClient({
      maxRetryDelayMs: 30_000,
      sleepImpl: async (ms) => {
        directSleeps.push(ms);
      },
      fetchImpl: async () => {
        directAttempt += 1;
        if (directAttempt === 1) {
          return new Response(JSON.stringify({ global: true, retry_after: 60 }), {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-RateLimit-Global": "true",
              "Retry-After": "60",
            },
          });
        }
        return new Response(
          JSON.stringify({
            id: "msg-direct-60s",
            attachments: [{ url: "https://cdn.discordapp.com/attachments/1/msg-direct-60s/x.enc" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
    const directRes = await directClient.uploadChunk(WEBHOOK_1, Buffer.from("direct"), "direct.enc");
    expect(directRes.messageId).toBe("msg-direct-60s");
    expect(directSleeps).toEqual([30_000, 30_000]);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enqueues deferred Discord delete when a 200 OK body completes after sibling cancellation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-late-orphan-"));
    const db = new VaultDb(path.join(tmpDir, "vault.sqlite"), parseMasterKey(TEST_MASTER_KEY_HEX));
    try {
      db.addWebhook("Hook 1", WEBHOOK_1, true);
    db.addWebhook("Hook 2", WEBHOOK_2, true);
    const admin = db.createUser({
      username: "admin",
      passwordHash: "hash",
      role: "admin",
      quotaBytes: 1024 * 1024,
    });

    let releaseLateBody!: () => void;
    const lateBodyGate = new Promise<void>((resolve) => {
      releaseLateBody = resolve;
    });
    let callNum = 0;

    const discord = new DiscordClient({
      uploadTimeoutMs: 5_000,
      fetchImpl: async () => {
        callNum += 1;
        if (callNum === 1) {
          // Headers already arrived (200 OK), body finishes AFTER sibling fails with 403
          const res = new Response(null, { status: 200 });
          Object.defineProperty(res, "text", {
            value: async () => {
              await lateBodyGate;
              return JSON.stringify({
                id: "late-orphan-msg-999",
                attachments: [
                  { url: "https://cdn.discordapp.com/attachments/1/late-orphan-msg-999/c0.enc" },
                ],
              });
            },
          });
          return res;
        }
        return new Response("Forbidden", { status: 403 });
      },
    });

    const config: ServerConfig = {
      port: 0,
      host: "127.0.0.1",
      chunkSizeBytes: 4_096,
      minChunkSizeBytes: 2_048,
      maxChunkSizeBytes: 4_096,
      uploadMaxConcurrentChunks: 2,
      uploadMaxConcurrentPerWebhook: 1,
      dbPath: path.join(tmpDir, "vault.sqlite"),
      masterKey: parseMasterKey(TEST_MASTER_KEY_HEX),
      webhookUrls: [],
      defaultQuotaBytes: 1024 * 1024,
      sessionTtlDays: 7,
      trashRetentionDays: 30,
      orphanUploadHours: 6,
      cleanupIntervalMs: 60_000,
      cookieSecure: "false",
      adminUsername: null,
      adminPassword: null,
    };

    const storage = new StorageService(db, discord, config);
    const nodeId = crypto.randomUUID();
    const noncePrefix = generateNoncePrefix();
    db.createNode({
      id: nodeId,
      ownerId: admin.id,
      parentId: null,
      name: "late-orphan.bin",
      type: "file",
      mimeType: "application/octet-stream",
      size: 0,
      chunkSize: 0,
      totalChunks: 0,
      noncePrefix: Buffer.from(noncePrefix).toString("base64url"),
      activeGeneration: 1,
      status: "uploading",
    });

    const payload = crypto.randomBytes(10_000);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });

    await expect(
      storage.uploadStreamToNode({
        nodeId,
        generation: 1,
        ownerId: admin.id,
        noncePrefix,
        stream,
        availableQuotaBytes: 1024 * 1024,
      })
    ).rejects.toThrow(/HTTP 403/);

    // Release the late 200 OK body after cancellation -> must persist into pending_discord_deletes!
    releaseLateBody();
    await new Promise((r) => setTimeout(r, 25));

    const pending = db.listPendingDiscordDeletes(50);
    expect(pending.some((p) => p.messageId === "late-orphan-msg-999")).toBe(true);
    expect(storage.chunkSemaphore.activeCount).toBe(0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recovers on previously attempted webhook A after short cooldown instead of stalling on webhook B 10-minute cooldown", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-recover-failover-"));
    const db = new VaultDb(path.join(tmpDir, "vault.sqlite"), parseMasterKey(TEST_MASTER_KEY_HEX));
    try {
      db.addWebhook("Hook 1", WEBHOOK_1, true);
    db.addWebhook("Hook 2", WEBHOOK_2, true);
    const admin = db.createUser({
      username: "admin",
      passwordHash: "hash",
      role: "admin",
      quotaBytes: 1024 * 1024,
    });

    let fakeNow = 900_000;
    const sleeps: number[] = [];
    const attempts: string[] = [];

    const discord = new DiscordClient({
      maxRetryDelayMs: 30_000,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
      fetchImpl: async (input) => {
        const url = String(input).split("?")[0]!;
        attempts.push(url);
        if (attempts.length === 1) {
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            id: "msg-recovered-a",
            attachments: [{ url: "https://cdn.discordapp.com/attachments/1/msg-recovered-a/x.enc" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    const config: ServerConfig = {
      port: 0,
      host: "127.0.0.1",
      chunkSizeBytes: 4_096,
      minChunkSizeBytes: 2_048,
      maxChunkSizeBytes: 4_096,
      uploadMaxConcurrentChunks: 4,
      uploadMaxConcurrentPerWebhook: 2,
      dbPath: path.join(tmpDir, "vault.sqlite"),
      masterKey: parseMasterKey(TEST_MASTER_KEY_HEX),
      webhookUrls: [],
      defaultQuotaBytes: 1024 * 1024,
      sessionTtlDays: 7,
      trashRetentionDays: 30,
      orphanUploadHours: 6,
      cleanupIntervalMs: 60_000,
      cookieSecure: "false",
      adminUsername: null,
      adminPassword: null,
    };

    const storage = new StorageService(db, discord, config, { nowImpl: () => fakeNow });
    // Put WEBHOOK_2 into a 10-minute cooldown before upload starts
    storage.webhookScheduler.reportRateLimit(WEBHOOK_2, 600_000, false);

    const res = await storage.uploadCiphertextWithFailover(
      admin.id,
      Buffer.from("recover-a"),
      "recover-a.enc"
    );
    expect(res.uploaded.messageId).toBe("msg-recovered-a");
    // Attempt 1 hit WEBHOOK_1 (503 -> 1s cooldown), then waited ONLY 1s for WEBHOOK_1 to recover (NOT 600s for WEBHOOK_2!)
    expect(attempts).toEqual([WEBHOOK_1, WEBHOOK_1]);
    expect(sleeps).toEqual([1_000]);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("publishes stalled 429 with only X-RateLimit-Reset-After immediately, recovers empty-attachment orphans, prevents maxRetryDelayMs=0 spin, and parses strict UTC HTTP-dates", async () => {
    // 1. Strict UTC HTTP-date parser: impossible dates rejected, leap day accepted, RFC 850 & UTC asctime parsed accurately
    expect(parseRetryAfterHeaderMs("Wed, 31 Feb 2027 00:00:00 GMT")).toBeNull();
    expect(parseRetryAfterHeaderMs("Thu, 29 Feb 2027 00:00:00 GMT")).toBeNull();
    expect(parseRetryAfterHeaderMs("Sun, 00 Jan 2027 00:00:00 GMT")).toBeNull();
    expect(parseRetryAfterHeaderMs("Wed, 01 Jan 2027 24:00:00 GMT")).toBeNull();
    expect(parseRetryAfterHeaderMs("Wed, 01 Jan 2027 23:59:60 GMT")).toBeNull();
    expect(parseRetryAfterHeaderMs("Tue, 29 Feb 2028 00:00:00 GMT")).toBe(
      MAX_PARSED_RATE_LIMIT_DELAY_MS
    );
    expect(parseRetryAfterHeaderMs("Sun Nov  6 08:49:37 1994")).toBe(0);
    expect(parseRetryAfterHeaderMs("Sunday, 06-Nov-94 08:49:37 GMT")).toBe(0);
    // Future UTC asctime ~5 seconds ahead must parse in UTC regardless of host TZ
    const futureUtc = new Date(Date.now() + 5_000);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const dayStr = String(futureUtc.getUTCDate()).padStart(2, " ");
    const hh = String(futureUtc.getUTCHours()).padStart(2, "0");
    const mm = String(futureUtc.getUTCMinutes()).padStart(2, "0");
    const ss = String(futureUtc.getUTCSeconds()).padStart(2, "0");
    const futureAsctime = `${days[futureUtc.getUTCDay()]} ${months[futureUtc.getUTCMonth()]} ${dayStr} ${hh}:${mm}:${ss} ${futureUtc.getUTCFullYear()}`;
    const parsedAsctimeMs = parseRetryAfterHeaderMs(futureAsctime);
    expect(parsedAsctimeMs).not.toBeNull();
    expect(parsedAsctimeMs!).toBeGreaterThanOrEqual(2_500);
    expect(parsedAsctimeMs!).toBeLessThanOrEqual(7_500);

    // 2. maxRetryDelayMs: 0 does NOT spin infinitely in uploadChunk() (both with Retry-After: 60 and without Retry-After)
    const zeroDelaySleeps: number[] = [];
    let zeroAttempt = 0;
    const zeroClient = new DiscordClient({
      maxRetryDelayMs: 0,
      sleepImpl: async (ms) => {
        zeroDelaySleeps.push(ms);
      },
      fetchImpl: async () => {
        zeroAttempt += 1;
        if (zeroAttempt === 1) {
          return new Response(JSON.stringify({ retry_after: 60 }), {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "60" },
          });
        }
        if (zeroAttempt === 2) {
          return new Response("{}", { status: 429 });
        }
        return new Response(
          JSON.stringify({
            id: "msg-zero-delay",
            attachments: [{ url: "https://cdn.discordapp.com/attachments/1/msg-zero-delay/x.enc" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
    const zeroRes = await zeroClient.uploadChunk(WEBHOOK_1, Buffer.from("z"), "z.enc");
    expect(zeroRes.messageId).toBe("msg-zero-delay");
    expect(zeroDelaySleeps).toEqual([0, 0]);

    // Fractional maxRetries: 0.5 normalizes to 1 (allows 1 retry) and uploadTimeoutMs: 0 preserves immediate 0ms timeout
    let fracAttempt = 0;
    const fracRetriesClient = new DiscordClient({
      maxRetries: 0.5,
      maxRetryDelayMs: 0,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        fracAttempt += 1;
        if (fracAttempt === 1) {
          return new Response("{}", { status: 429, headers: { "Retry-After": "1" } });
        }
        return new Response(
          JSON.stringify({
            id: "msg-frac-retry",
            attachments: [{ url: "https://cdn.discordapp.com/attachments/1/msg-frac-retry/x.enc" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });
    expect(fracRetriesClient.getMaxRetries()).toBe(1);
    const fracRes = await fracRetriesClient.uploadChunk(WEBHOOK_1, Buffer.from("f"), "f.enc");
    expect(fracRes.messageId).toBe("msg-frac-retry");

    const zeroTimeoutClient = new DiscordClient({
      uploadTimeoutMs: 0,
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return new Response("{}", { status: 200 });
      },
    });
    await expect(
      zeroTimeoutClient.uploadChunkSingleAttempt(WEBHOOK_1, Buffer.from("t"), "t.enc")
    ).rejects.toThrow(/timed out after 0ms/);

    // 429 with 1s header and 5s JSON body preserves the longer 5s delay
    const longerBodyClient = new DiscordClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ retry_after: 5 }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "1" },
        }),
    });
    let longerErr: unknown;
    try {
      await longerBodyClient.uploadChunkSingleAttempt(WEBHOOK_1, Buffer.from("lb"), "lb.enc");
    } catch (err) {
      longerErr = err;
    }
    expect(longerErr).toBeInstanceOf(DiscordRateLimitError);
    expect((longerErr as DiscordRateLimitError).retryAfterMs).toBe(5_000);

    // 3. Stalled 429 with ONLY X-RateLimit-Reset-After: 5 immediately sets per-webhook cooldown & maxRetryDelayMs=0 does not 1ms-poll scheduler
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-round4-edge-"));
    const db = new VaultDb(path.join(tmpDir, "vault.sqlite"), parseMasterKey(TEST_MASTER_KEY_HEX));
    try {
      db.addWebhook("Hook 1", WEBHOOK_1, true);
      const admin = db.createUser({
        username: "admin",
        passwordHash: "hash",
        role: "admin",
        quotaBytes: 1024 * 1024,
      });

      let fakeNow = 1_200_000;
      const schedSleeps: number[] = [];
      let release429Body!: () => void;
      const body429Gate = new Promise<void>((resolve) => {
        release429Body = resolve;
      });
      let reqNum = 0;

      const edgeDiscord = new DiscordClient({
        maxRetryDelayMs: 0,
        uploadTimeoutMs: 5_000,
        sleepImpl: async (ms, signal) => {
          if (signal?.aborted) throw new Error("Aborted");
          schedSleeps.push(ms);
          fakeNow += ms;
        },
        fetchImpl: async () => {
          reqNum += 1;
          if (reqNum === 1) {
            // Stalled 429 with ONLY X-RateLimit-Reset-After: 5
            const res = new Response(null, {
              status: 429,
              headers: { "X-RateLimit-Reset-After": "5" },
            });
            Object.defineProperty(res, "text", {
              value: async () => {
                await body429Gate;
                return "{}";
              },
            });
            return res;
          }
          if (reqNum === 2) {
            // Normal 200 OK with valid messageId and empty attachments -> orphan must be enqueued before throwing
            return new Response(JSON.stringify({ id: "orphan-normal-200", attachments: [] }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          // Late 200 OK after abort with empty attachments -> orphan must be enqueued, invalid id ignored
          const res = new Response(null, { status: 200 });
          Object.defineProperty(res, "text", {
            value: async () =>
              new Promise<string>((resolve) =>
                setTimeout(
                  () =>
                    resolve(
                      JSON.stringify({
                        id: reqNum === 3 ? "orphan-late-empty-att" : "../bad-id",
                        attachments: [],
                      })
                    ),
                  15
                )
              ),
          });
          return res;
        },
      });

      const config: ServerConfig = {
        port: 0,
        host: "127.0.0.1",
        chunkSizeBytes: 4_096,
        minChunkSizeBytes: 2_048,
        maxChunkSizeBytes: 4_096,
        uploadMaxConcurrentChunks: 4,
        uploadMaxConcurrentPerWebhook: 2,
        dbPath: path.join(tmpDir, "vault.sqlite"),
        masterKey: parseMasterKey(TEST_MASTER_KEY_HEX),
        webhookUrls: [],
        defaultQuotaBytes: 1024 * 1024,
        sessionTtlDays: 7,
        trashRetentionDays: 30,
        orphanUploadHours: 6,
        cleanupIntervalMs: 60_000,
        cookieSecure: "false",
        adminUsername: null,
        adminPassword: null,
      };

      const storage = new StorageService(db, edgeDiscord, config, { nowImpl: () => fakeNow });

      // Start req #1 (stalled 429 with ONLY X-RateLimit-Reset-After: 5)
      const ac1 = new AbortController();
      const p1 = storage.uploadCiphertextWithFailover(admin.id, Buffer.from("a"), "a.enc", ac1.signal);
      await new Promise((r) => setTimeout(r, 15));
      expect(storage.webhookScheduler.getCooldownRemainingMs(WEBHOOK_1)).toBe(5_000);
      ac1.abort();
      await expect(p1).rejects.toThrow();
      expect(storage.webhookScheduler.getCooldownRemainingMs(WEBHOOK_1)).toBe(5_000);
      release429Body();

      // Req #2 waits a SINGLE 5000ms chunk (NOT 5000x 1ms sleeps despite maxRetryDelayMs=0!) and then fails on missing attachment while enqueuing orphan-normal-200
      await expect(
        storage.uploadCiphertextWithFailover(admin.id, Buffer.from("b"), "b.enc")
      ).rejects.toThrow(/missing message id or attachment URL/);
      expect(schedSleeps).toEqual([5_000]);

      // Req #3: late 200 after abort with empty attachments enqueues orphan-late-empty-att
      const ac3 = new AbortController();
      const p3 = storage.uploadCiphertextWithFailover(admin.id, Buffer.from("c"), "c.enc", ac3.signal);
      await new Promise((r) => setTimeout(r, 5));
      ac3.abort();
      await expect(p3).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 30));

      // Req #4: late 200 after abort with invalid message id "../bad-id" is NOT enqueued
      const ac4 = new AbortController();
      const p4 = storage.uploadCiphertextWithFailover(admin.id, Buffer.from("d"), "d.enc", ac4.signal);
      await new Promise((r) => setTimeout(r, 5));
      ac4.abort();
      await expect(p4).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 30));

      const pendingIds = db.listPendingDiscordDeletes(50).map((p) => p.messageId);
      expect(pendingIds).toContain("orphan-normal-200");
      expect(pendingIds).toContain("orphan-late-empty-att");
      expect(pendingIds).not.toContain("../bad-id");
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails fast with UpstreamRateLimitedError on Cloudflare HTML 429 IP bans, halts delete draining on 429, aborts uploadStreamToNode on caller signal, and returns HTTP 503 + Retry-After", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-cf-429-"));
    const db = new VaultDb(path.join(tmpDir, "vault.sqlite"), parseMasterKey(TEST_MASTER_KEY_HEX));
    try {
      db.addWebhook("Hook 1", WEBHOOK_1, true);
      db.addWebhook("Hook 2", WEBHOOK_2, true);
      const admin = db.createUser({
        username: "admin",
        passwordHash: "hash",
        role: "admin",
        quotaBytes: 10 * 1024 * 1024,
      });

      let fakeNow = 2_000_000;
      let fetchCalls = 0;
      const sleeps: number[] = [];
      let mode: "cf429" | "ok" = "cf429";

      const cfDiscord = new DiscordClient({
        maxRetries: 5,
        maxRetryDelayMs: 30_000,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          fakeNow += ms;
        },
        fetchImpl: async (_input, init) => {
          fetchCalls += 1;
          if (mode === "cf429") {
            return new Response("<!doctype html><html><title>Access denied | Error 1015</title></html>", {
              status: 429,
              headers: {
                "content-type": "text/html; charset=UTF-8",
                "retry-after": "1677",
                "cf-ray": "test-ray-MEL",
              },
            });
          }
          if ((init?.method ?? "GET").toUpperCase() === "DELETE") {
            return new Response(null, { status: 204 });
          }
          const exHex = Math.floor((fakeNow + 3600_000) / 1000).toString(16);
          return new Response(
            JSON.stringify({
              id: `msg-${fetchCalls}`,
              attachments: [{ url: `https://cdn.discordapp.com/attachments/1/msg-${fetchCalls}/a.enc?ex=${exHex}` }],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        },
      });

      const config: ServerConfig = {
        port: 0,
        host: "127.0.0.1",
        chunkSizeBytes: 4_096,
        minChunkSizeBytes: 2_048,
        maxChunkSizeBytes: 4_096,
        uploadMaxConcurrentChunks: 4,
        uploadMaxConcurrentPerWebhook: 2,
        dbPath: path.join(tmpDir, "vault.sqlite"),
        masterKey: parseMasterKey(TEST_MASTER_KEY_HEX),
        webhookUrls: [],
        defaultQuotaBytes: 10 * 1024 * 1024,
        sessionTtlDays: 7,
        trashRetentionDays: 30,
        orphanUploadHours: 6,
        cleanupIntervalMs: 60_000,
        cookieSecure: "false",
        adminUsername: null,
        adminPassword: null,
      };

      const storage = new StorageService(db, cfDiscord, config, { nowImpl: () => fakeNow });

      // 1. First upload hitting Cloudflare HTML 429 fails fast in 1 attempt with 0 sleeps and arms IP ban
      let caughtErr: unknown;
      try {
        await storage.uploadCiphertextWithFailover(admin.id, Buffer.from("hello"), "cf.enc");
      } catch (err) {
        caughtErr = err;
      }
      expect(caughtErr).toBeInstanceOf(UpstreamRateLimitedError);
      expect((caughtErr as UpstreamRateLimitedError).status).toBe(503);
      expect((caughtErr as UpstreamRateLimitedError).retryAfterSeconds).toBe(
        Math.ceil(MAX_PARSED_RATE_LIMIT_DELAY_MS / 1000)
      );
      expect(fetchCalls).toBe(1);
      expect(sleeps).toEqual([]);
      expect(storage.chunkSemaphore.activeCount).toBe(0);

      // 2. Subsequent upload during active IP ban fails fast with ZERO Discord calls
      await expect(
        storage.uploadCiphertextWithFailover(admin.id, Buffer.from("hello2"), "cf2.enc")
      ).rejects.toBeInstanceOf(UpstreamRateLimitedError);
      expect(fetchCalls).toBe(1);

      // 3. drainPendingDiscordDeletes skips Discord entirely while IP ban is active
      for (let i = 1; i <= 5; i++) {
        db.enqueuePendingDiscordDeleteRaw(`pending-del-${i}`, WEBHOOK_1);
      }
      const skippedDrain = await storage.drainPendingDiscordDeletes(50);
      expect(skippedDrain).toEqual({ deleted: 0, failed: 0 });
      expect(fetchCalls).toBe(1);

      // 4. After IP ban window expires, if Discord still returns Cloudflare 429 on DELETE, drain stops after the FIRST item (1 request, NOT 5x6=30!)
      fakeNow += MAX_PARSED_RATE_LIMIT_DELAY_MS + 1_000;
      const haltedDrain = await storage.drainPendingDiscordDeletes(50);
      expect(haltedDrain).toEqual({ deleted: 0, failed: 1 });
      expect(fetchCalls).toBe(2);
      expect(storage.webhookScheduler.getIpBanRemainingMs()).toBeGreaterThan(0);

      // 5. Once ban expires and Discord recovers, both drain and upload succeed
      fakeNow += MAX_PARSED_RATE_LIMIT_DELAY_MS + 1_000;
      mode = "ok";
      const okDrain = await storage.drainPendingDiscordDeletes(50);
      expect(okDrain).toEqual({ deleted: 5, failed: 0 });
      const okUpload = await storage.uploadCiphertextWithFailover(admin.id, Buffer.from("ok"), "ok.enc");
      expect(okUpload.uploaded.messageId).toMatch(/^msg-/);

      // 6. uploadStreamToNode respects caller AbortSignal and releases chunkSemaphore cleanly
      let releaseHangingFetch!: () => void;
      const hangingFetchGate = new Promise<void>((resolve) => {
        releaseHangingFetch = resolve;
      });
      const slowDiscord = new DiscordClient({
        maxRetries: 0,
        uploadTimeoutMs: 30_000,
        fetchImpl: async (_input, init) => {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
              return;
            }
            const onAbort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            void hangingFetchGate.then(() => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          return new Response("{}", { status: 500 });
        },
      });
      const abortStorage = new StorageService(db, slowDiscord, config);
      const abortNodeId = crypto.randomUUID();
      const nonceBytes = generateNoncePrefix();
      db.createNode({
        id: abortNodeId,
        ownerId: admin.id,
        parentId: null,
        name: "abort-test.bin",
        type: "file",
        mimeType: "application/octet-stream",
        size: 0,
        chunkSize: 0,
        totalChunks: 0,
        noncePrefix: nonceBytes.toString("base64url"),
        activeGeneration: 1,
        status: "uploading",
      });

      const streamAc = new AbortController();
      const slowStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(6_000));
        },
      });
      const streamPromise = abortStorage.uploadStreamToNode({
        nodeId: abortNodeId,
        generation: 1,
        ownerId: admin.id,
        noncePrefix: nonceBytes,
        stream: slowStream,
        availableQuotaBytes: 1024 * 1024,
        signal: streamAc.signal,
      });
      await new Promise((r) => setTimeout(r, 20));
      streamAc.abort();
      await expect(streamPromise).rejects.toThrow();
      releaseHangingFetch();
      expect(abortStorage.chunkSemaphore.activeCount).toBe(0);

      // 7. HTTP route /api/uploads/:id/chunks/0 returns 503 + Retry-After when Cloudflare IP ban hits
      const appDb = new VaultDb(path.join(tmpDir, "app.sqlite"), parseMasterKey(TEST_MASTER_KEY_HEX));
      try {
        const appCfDiscord = new DiscordClient({
          fetchImpl: async () =>
            new Response("<!doctype html><html>Error 1015</html>", {
              status: 429,
              headers: {
                "content-type": "text/html",
                "retry-after": "120",
              },
            }),
        });
        const { app } = createApp({
          config: { ...config, dbPath: path.join(tmpDir, "app.sqlite"), webhookUrls: [WEBHOOK_1] },
          db: appDb,
          discord: appCfDiscord,
        });
        const setupRes = await app.request("http://localhost/api/auth/setup", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost" },
          body: JSON.stringify({ username: "admin", password: "StrongPassword123!" }),
        });
        expect(setupRes.status).toBe(201);
        const cookie = setupRes.headers.get("set-cookie")!.split(";")[0]!;

        const initRes = await app.request("http://localhost/api/uploads/init", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost", cookie },
          body: JSON.stringify({ name: "cf-test.bin", size: 128 }),
        });
        expect(initRes.status).toBe(201);
        const initBody = (await initRes.json()) as InitUploadSessionResponse;

        const chunkRes = await app.request(
          `http://localhost/api/uploads/${initBody.uploadId}/chunks/0`,
          {
            method: "PUT",
            headers: {
              "content-type": "application/octet-stream",
              "content-length": "128",
              origin: "http://localhost",
              cookie,
            },
            body: new Uint8Array(128),
          }
        );
        expect(chunkRes.status).toBe(503);
        expect(chunkRes.headers.get("retry-after")).toBe("120");
        const errBody = (await chunkRes.json()) as { error: string; retryAfterSeconds: number };
        expect(errBody.retryAfterSeconds).toBe(120);
        expect(errBody.error).toMatch(/rate-limiting/i);
      } finally {
        appDb.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
