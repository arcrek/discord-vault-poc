import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { loadConfig, type ServerConfig } from "../src/server/config.js";
import { parseMasterKey } from "../src/server/crypto.js";
import { VaultDb } from "../src/server/db.js";
import { DiscordClient, isAllowedDiscordCdnHost, redactWebhookSecrets } from "../src/server/discord.js";

const TEST_MASTER_KEY_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const MASTER_KEY_BUF = parseMasterKey(TEST_MASTER_KEY_HEX);
const POOL_WEBHOOK_1 = "https://discord.com/api/webhooks/100000000000000001/SUPER_SECRET_POOL_TOKEN_AAA111";
const POOL_WEBHOOK_2 = "https://discord.com/api/webhooks/100000000000000002/SUPER_SECRET_POOL_TOKEN_BBB222";
const BYO_WEBHOOK = "https://discord.com/api/webhooks/200000000000000003/SUPER_SECRET_BYO_TOKEN_CCC333";

interface StoredMockMessage {
  id: string;
  webhookUrl: string;
  filename: string;
  bytes: Buffer;
  cdnUrl: string;
  deleted: boolean;
}

class MockDiscordServer {
  private seq = 1;
  readonly messages = new Map<string, StoredMockMessage>();
  readonly cdnMap = new Map<string, { messageId: string; expired: boolean }>();
  readonly uploadWebhookUrls: string[] = [];
  readonly deletedMessageIds: string[] = [];
  readonly resignCalls = new Map<string, number>();
  readonly testWebhookCalls: string[] = [];
  resignDelayMs = 0;
  failNextUploadsWith429 = 0;
  forceNextCdn404Url: string | null = null;
  cdnRedirectMap = new Map<string, string>();
  webhookTestStatus = 200;

  private makeCdnUrl(messageId: string, filename: string, version: number, expiresInSec = 86_400): string {
    const exHex = Math.floor(Date.now() / 1000 + expiresInSec).toString(16);
    const url = `https://cdn.discordapp.com/attachments/999/${messageId}/${encodeURIComponent(filename)}?ex=${exHex}&v=${version}`;
    this.cdnMap.set(url, { messageId, expired: expiresInSec <= 0 });
    return url;
  }

  getResignCount(messageId: string): number {
    return this.resignCalls.get(messageId) ?? 0;
  }

  readonly fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    // CDN redirect simulation
    if (this.cdnRedirectMap.has(url)) {
      return new Response(null, {
        status: 302,
        headers: { Location: this.cdnRedirectMap.get(url)! },
      });
    }

    // CDN download
    if (url.startsWith("https://cdn.discordapp.com/") || url.startsWith("https://media.discordapp.net/")) {
      if (this.forceNextCdn404Url === url) {
        this.forceNextCdn404Url = null;
        return new Response("Expired", { status: 404 });
      }
      const entry = this.cdnMap.get(url);
      if (!entry || entry.expired) {
        return new Response("Not Found", { status: 404 });
      }
      const msg = this.messages.get(entry.messageId);
      if (!msg || msg.deleted) {
        return new Response("Gone", { status: 404 });
      }
      return new Response(new Uint8Array(msg.bytes), {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    }

    // Webhook message endpoints: GET (resign) / DELETE
    const msgMatch = /^(https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+)\/messages\/([^/?]+)$/.exec(
      url
    );
    if (msgMatch) {
      const messageId = decodeURIComponent(msgMatch[2]!);
      const msg = this.messages.get(messageId);

      if (method === "GET") {
        this.resignCalls.set(messageId, (this.resignCalls.get(messageId) ?? 0) + 1);
        if (this.resignDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.resignDelayMs));
        }
        if (!msg || msg.deleted) {
          return new Response(JSON.stringify({ message: "Unknown Message" }), { status: 404 });
        }
        const freshUrl = this.makeCdnUrl(messageId, msg.filename, this.getResignCount(messageId) + 1, 86_400);
        msg.cdnUrl = freshUrl;
        return new Response(JSON.stringify({ id: messageId, attachments: [{ url: freshUrl }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (method === "DELETE") {
        this.deletedMessageIds.push(messageId);
        if (msg) {
          msg.deleted = true;
        }
        return new Response(null, { status: 204 });
      }
    }

    // Webhook root: POST upload or GET testWebhook
    const whMatch = /^(https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+)(\?.*)?$/.exec(
      url
    );
    if (whMatch) {
      const baseWebhook = whMatch[1]!;

      if (method === "GET") {
        this.testWebhookCalls.push(baseWebhook);
        return new Response(JSON.stringify({ id: "100000000000000001", name: "MockHook" }), {
          status: this.webhookTestStatus,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (method === "POST") {
        if (this.failNextUploadsWith429 > 0) {
          this.failNextUploadsWith429 -= 1;
          return new Response(JSON.stringify({ message: "Rate limited", retry_after: 0.01 }), {
            status: 429,
            headers: { "Content-Type": "application/json", "Retry-After": "0.01" },
          });
        }

        const form = init?.body as FormData;
        const fileEntry = form.get("files[0]");
        if (!(fileEntry instanceof Blob)) {
          return new Response("Missing file", { status: 400 });
        }
        const bytes = Buffer.from(await fileEntry.arrayBuffer());
        const filename = fileEntry instanceof File ? fileEntry.name : "chunk.enc";
        const messageId = `msg_${this.seq++}`;
        const cdnUrl = this.makeCdnUrl(messageId, filename, 1, 86_400);

        this.uploadWebhookUrls.push(baseWebhook);
        this.messages.set(messageId, {
          id: messageId,
          webhookUrl: baseWebhook,
          filename,
          bytes,
          cdnUrl,
          deleted: false,
        });

        return new Response(JSON.stringify({ id: messageId, attachments: [{ url: cdnUrl }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    throw new Error(`Unexpected fetch URL in offline test: ${method} ${url}`);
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

interface TestHarness {
  config: ServerConfig;
  db: VaultDb;
  mockDiscord: MockDiscordServer;
  discord: DiscordClient;
  app: ReturnType<typeof createApp>["app"];
  cleanup: ReturnType<typeof createApp>["cleanup"];
  fsService: ReturnType<typeof createApp>["fsService"];
  storage: ReturnType<typeof createApp>["storage"];
  tempDir: string;
  dbPath: string;
  req: (
    jar: CookieJar | null,
    method: string,
    urlPath: string,
    opts?: { json?: unknown; body?: BodyInit | null; headers?: Record<string, string> }
  ) => Promise<Response>;
  close: () => void;
}

const activeHarnesses: TestHarness[] = [];

function createTestHarness(overrides: Partial<ServerConfig> & { useDiskDb?: boolean } = {}): TestHarness {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-app-test-"));
  const dbPath = overrides.useDiskDb ? path.join(tempDir, "vault.sqlite") : ":memory:";
  const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);

  const config: ServerConfig = {
    port: 0,
    host: "127.0.0.1",
    chunkSizeBytes: 8_192,
    minChunkSizeBytes: 2_048,
    maxChunkSizeBytes: 9_961_472,
    dbPath,
    masterKey,
    webhookUrls: [POOL_WEBHOOK_1, POOL_WEBHOOK_2],
    defaultQuotaBytes: 1024 * 1024, // 1 MiB
    sessionTtlDays: 7,
    trashRetentionDays: 30,
    orphanUploadHours: 6,
    cleanupIntervalMs: 0,
    cookieSecure: "false",
    adminUsername: null,
    adminPassword: null,
    ...overrides,
  };

  const db = new VaultDb(dbPath, masterKey, {
    defaultQuotaBytes: config.defaultQuotaBytes,
    trashRetentionDays: config.trashRetentionDays,
    orphanUploadHours: config.orphanUploadHours,
  });

  const mockDiscord = new MockDiscordServer();
  const discord = new DiscordClient({
    fetchImpl: mockDiscord.fetchImpl,
    sleepImpl: async () => {},
  });

  const { app, cleanup, fsService, storage } = createApp({ config, db, discord });

  const req: TestHarness["req"] = async (jar, method, urlPath, opts = {}) => {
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

  const harness: TestHarness = {
    config,
    db,
    mockDiscord,
    discord,
    app,
    cleanup,
    fsService,
    storage,
    tempDir,
    dbPath,
    req,
    close: () => {
      cleanup.stop();
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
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

async function setupAdmin(h: TestHarness, username = "admin", password = "AdminPassword123!") {
  const jar = new CookieJar();
  const res = await h.req(jar, "POST", "/api/auth/setup", { json: { username, password } });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { user: { id: string; username: string; role: string } };
  return { jar, user: body.user };
}

async function createAndLoginMember(
  h: TestHarness,
  adminJar: CookieJar,
  username: string,
  password = "MemberPassword123!",
  quotaBytes?: number
) {
  const createRes = await h.req(adminJar, "POST", "/api/admin/users", {
    json: { username, password, role: "member", quotaBytes },
  });
  expect(createRes.status).toBe(201);
  const created = (await createRes.json()) as { user: { id: string; username: string } };

  const jar = new CookieJar();
  const loginRes = await h.req(jar, "POST", "/api/auth/login", { json: { username, password } });
  expect(loginRes.status).toBe(200);
  return { jar, user: created.user };
}

describe("loadConfig validation", () => {
  it("requires VAULT_MASTER_KEY and validates webhook URLs, chunk bounds, and numeric settings", () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-cfg-"));
    try {
      expect(() => loadConfig({ cwd: emptyDir, env: {} })).toThrow(/VAULT_MASTER_KEY is required/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            DISCORD_WEBHOOK_URLS: "https://evil.example.com/api/webhooks/123/secret_leak",
          },
        })
      ).toThrow(/Invalid Discord webhook URL/);

      expect(() =>
        loadConfig({
          cwd: emptyDir,
          env: {
            VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
            DISCORD_WEBHOOK_URLS: "https://discord.com/api/webhooks/123/not valid",
          },
        })
      ).toThrow(/Invalid Discord webhook URL/);

      const cfg = loadConfig({
        cwd: emptyDir,
        env: {
          VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
          DISCORD_WEBHOOK_URLS: `${POOL_WEBHOOK_1}, ${POOL_WEBHOOK_2}`,
          PORT: "4123",
          HOST: "0.0.0.0",
          CHUNK_SIZE_BYTES: "65536",
          MIN_CHUNK_SIZE_BYTES: "16384",
          DEFAULT_QUOTA_BYTES: "52428800",
          TRASH_RETENTION_DAYS: "14",
          ORPHAN_UPLOAD_HOURS: "3",
          CLEANUP_INTERVAL_MS: "60000",
          COOKIE_SECURE: "true",
        },
      });

      expect(cfg.port).toBe(4123);
      expect(cfg.host).toBe("0.0.0.0");
      expect(cfg.chunkSizeBytes).toBe(65536);
      expect(cfg.minChunkSizeBytes).toBe(16384);
      expect(cfg.defaultQuotaBytes).toBe(52_428_800);
      expect(cfg.trashRetentionDays).toBe(14);
      expect(cfg.orphanUploadHours).toBe(3);
      expect(cfg.cleanupIntervalMs).toBe(60_000);
      expect(cfg.cookieSecure).toBe("true");
      expect(cfg.webhookUrls).toEqual([POOL_WEBHOOK_1, POOL_WEBHOOK_2]);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});

describe("DiscordClient SSRF allowlist, 429 retry, and redaction", () => {
  it("enforces CDN host allowlist on direct fetch and redirects, and retries 429 Retry-After", async () => {
    expect(isAllowedDiscordCdnHost("https://cdn.discordapp.com/attachments/1/2/a.enc")).toBe(true);
    expect(isAllowedDiscordCdnHost("https://media.discordapp.net/attachments/1/2/a.enc")).toBe(true);
    expect(isAllowedDiscordCdnHost("http://cdn.discordapp.com/attachments/1/2/a.enc")).toBe(false);
    expect(isAllowedDiscordCdnHost("https://169.254.169.254/latest/meta-data/")).toBe(false);
    expect(isAllowedDiscordCdnHost("https://user:pass@cdn.discordapp.com/a")).toBe(false);
    expect(isAllowedDiscordCdnHost("https://cdn.discordapp.com:8443/a")).toBe(false);

    expect(redactWebhookSecrets(`err ${POOL_WEBHOOK_1}`)).toBe(
      "err https://discord.com/api/webhooks/100000000000000001/[REDACTED]"
    );

    const mock = new MockDiscordServer();
    const sleeps: number[] = [];
    const client = new DiscordClient({
      fetchImpl: mock.fetchImpl,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });

    // 429 Retry-After succeeds after 2 retries
    mock.failNextUploadsWith429 = 2;
    const uploaded = await client.uploadChunk(POOL_WEBHOOK_1, Buffer.from("encrypted-bytes"), "test.enc");
    expect(uploaded.messageId).toBe("msg_1");
    expect(sleeps.length).toBe(2);
    expect(sleeps[0]).toBe(10);

    // Direct SSRF rejection
    await expect(client.fetchCdnStream("https://internal.local/secret")).rejects.toThrow(
      /Disallowed Discord CDN host/
    );

    // Redirect to disallowed host is rejected
    const badRedirectSrc = "https://cdn.discordapp.com/attachments/1/2/redir-bad";
    mock.cdnRedirectMap.set(badRedirectSrc, "https://evil.example.com/payload");
    await expect(client.fetchCdnStream(badRedirectSrc)).rejects.toThrow(/Disallowed Discord CDN redirect host/);

    // Redirect to allowed media.discordapp.net -> cdn URL succeeds
    const goodRedirectSrc = "https://media.discordapp.net/attachments/1/2/redir-ok";
    mock.cdnRedirectMap.set(goodRedirectSrc, uploaded.cdnUrl);
    const okRes = await client.fetchCdnStream(goodRedirectSrc);
    expect(okRes.status).toBe(200);
    expect(Buffer.from(await okRes.arrayBuffer()).toString("utf8")).toBe("encrypted-bytes");
  });
});

describe("Auth & RBAC", () => {
  it("supports First-Run Admin setup, blocks second setup, enforces sessions, signup toggle, disabled users, and password change session invalidation", async () => {
    const h = createTestHarness();

    // Health and status before setup
    const healthRes = await h.req(null, "GET", "/api/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, needsSetup: true });

    // Protected route rejects unauthenticated
    expect((await h.req(null, "GET", "/api/nodes")).status).toBe(401);

    // First-run setup
    const { jar: adminJar } = await setupAdmin(h, "rootadmin", "SuperSecure123!");

    // Second setup rejected with 409
    const secondSetup = await h.req(null, "POST", "/api/auth/setup", {
      json: { username: "other", password: "SuperSecure123!" },
    });
    expect(secondSetup.status).toBe(409);

    // Public signup disabled by default (403)
    const regBlocked = await h.req(null, "POST", "/api/auth/register", {
      json: { username: "alice", password: "AlicePassword1!" },
    });
    expect(regBlocked.status).toBe(403);

    // Admin enables public signup
    const enableSignup = await h.req(adminJar, "PATCH", "/api/admin/settings", {
      json: { allowPublicSignup: true },
    });
    expect(enableSignup.status).toBe(200);

    // Public signup now succeeds (201)
    const aliceJar1 = new CookieJar();
    const regOk = await h.req(aliceJar1, "POST", "/api/auth/register", {
      json: { username: "alice", password: "AlicePassword1!" },
    });
    expect(regOk.status).toBe(201);
    const aliceBody = (await regOk.json()) as { user: { id: string; role: string } };
    expect(aliceBody.user.role).toBe("member");

    // Member blocked from admin endpoints (403)
    expect((await h.req(aliceJar1, "GET", "/api/admin/stats")).status).toBe(403);

    // Login second session for alice
    const aliceJar2 = new CookieJar();
    expect(
      (
        await h.req(aliceJar2, "POST", "/api/auth/login", {
          json: { username: "alice", password: "AlicePassword1!" },
        })
      ).status
    ).toBe(200);

    // Password change from session 1 invalidates session 2 while keeping session 1 valid
    const pwChange = await h.req(aliceJar1, "POST", "/api/auth/password", {
      json: { currentPassword: "AlicePassword1!", newPassword: "AliceNewPassword2!" },
    });
    expect(pwChange.status).toBe(200);

    expect((await h.req(aliceJar1, "GET", "/api/nodes")).status).toBe(200);
    expect((await h.req(aliceJar2, "GET", "/api/nodes")).status).toBe(401);

    // Logout invalidates session 1
    expect((await h.req(aliceJar1, "POST", "/api/auth/logout")).status).toBe(200);
    expect((await h.req(aliceJar1, "GET", "/api/nodes")).status).toBe(401);

    // Admin disables alice -> login blocked with 403
    const disableRes = await h.req(adminJar, "PATCH", `/api/admin/users/${aliceBody.user.id}`, {
      json: { disabled: true },
    });
    expect(disableRes.status).toBe(200);

    const disabledLogin = await h.req(null, "POST", "/api/auth/login", {
      json: { username: "alice", password: "AliceNewPassword2!" },
    });
    expect(disabledLogin.status).toBe(403);
  });
});

describe("Admin, Webhook Security at Rest, and BYO Webhook Override", () => {
  it("supports User & Webhook CRUD, tests webhooks, encrypts all webhook tokens at rest in SQLite, and enforces BYO webhook toggle", async () => {
    const h = createTestHarness({ useDiskDb: true });
    const { jar: adminJar } = await setupAdmin(h);
    const { jar: bobJar, user: bob } = await createAndLoginMember(h, adminJar, "bob");

    // List seeded webhooks and verify masked URL hides raw token
    const listWhRes = await h.req(adminJar, "GET", "/api/admin/webhooks");
    expect(listWhRes.status).toBe(200);
    const listWh = (await listWhRes.json()) as { webhooks: Array<{ id: string; maskedUrl: string }> };
    expect(listWh.webhooks.length).toBe(2);
    expect(listWh.webhooks[0]!.maskedUrl).not.toContain("SUPER_SECRET_POOL_TOKEN");

    // Add, update, test, and delete a webhook
    const extraToken = "EXTRA_WEBHOOK_SECRET_999888777";
    const extraUrl = `https://discord.com/api/webhooks/300000000000000009/${extraToken}`;
    const addWhRes = await h.req(adminJar, "POST", "/api/admin/webhooks", {
      json: { label: "Extra Pool", url: extraUrl, enabled: true },
    });
    expect(addWhRes.status).toBe(201);
    const addedWh = ((await addWhRes.json()) as { webhook: { id: string } }).webhook;

    const testWhRes = await h.req(adminJar, "POST", `/api/admin/webhooks/${addedWh.id}/test`);
    expect(testWhRes.status).toBe(200);
    expect(await testWhRes.json()).toEqual({ ok: true, status: 200 });
    expect(h.mockDiscord.testWebhookCalls).toContain(extraUrl);

    expect(
      (await h.req(adminJar, "PATCH", `/api/admin/webhooks/${addedWh.id}`, { json: { enabled: false } }))
        .status
    ).toBe(200);
    expect((await h.req(adminJar, "DELETE", `/api/admin/webhooks/${addedWh.id}`)).status).toBe(200);

    // Bob configures BYO webhook (enabled by default)
    const setByoRes = await h.req(bobJar, "PUT", "/api/account/byo-webhook", {
      json: { webhookUrl: BYO_WEBHOOK },
    });
    expect(setByoRes.status).toBe(200);
    const testByoRes = await h.req(bobJar, "POST", "/api/account/byo-webhook/test");
    expect(testByoRes.status).toBe(200);

    // Upload by Bob routes to BYO webhook instead of server pool
    const upByo = await h.req(bobJar, "POST", "/api/nodes/upload?name=byo.txt", {
      body: Buffer.from("byo-payload-content"),
    });
    expect(upByo.status).toBe(201);
    expect(h.mockDiscord.uploadWebhookUrls[h.mockDiscord.uploadWebhookUrls.length - 1]).toBe(BYO_WEBHOOK);

    // Verify SQLite files on disk contain ZERO raw webhook tokens in plaintext!
    const dbFiles = [h.dbPath, `${h.dbPath}-wal`, `${h.dbPath}-shm`].filter((f) => fs.existsSync(f));
    expect(dbFiles.length).toBeGreaterThan(0);
    const combinedRawDb = dbFiles.map((f) => fs.readFileSync(f).toString("latin1")).join("\n");
    expect(combinedRawDb).not.toContain("SUPER_SECRET_POOL_TOKEN_AAA111");
    expect(combinedRawDb).not.toContain("SUPER_SECRET_POOL_TOKEN_BBB222");
    expect(combinedRawDb).not.toContain("SUPER_SECRET_BYO_TOKEN_CCC333");
    expect(combinedRawDb).not.toContain(extraToken);

    // Admin disables BYO webhooks -> Bob cannot set new BYO (403) and uploads fall back to pool
    expect(
      (await h.req(adminJar, "PATCH", "/api/admin/settings", { json: { allowUserByoWebhook: false } }))
        .status
    ).toBe(200);
    expect(
      (await h.req(bobJar, "PUT", "/api/account/byo-webhook", { json: { webhookUrl: BYO_WEBHOOK } }))
        .status
    ).toBe(403);

    const upPool = await h.req(bobJar, "POST", "/api/nodes/upload?name=pool.txt", {
      body: Buffer.from("pool-fallback-content"),
    });
    expect(upPool.status).toBe(201);
    expect([POOL_WEBHOOK_1, POOL_WEBHOOK_2]).toContain(
      h.mockDiscord.uploadWebhookUrls[h.mockDiscord.uploadWebhookUrls.length - 1]
    );

    // Admin deletes Bob -> cleans up Bob's Discord messages
    const delBob = await h.req(adminJar, "DELETE", `/api/admin/users/${bob.id}`);
    expect(delBob.status).toBe(200);
    const delBody = (await delBob.json()) as { deletedMessages: number };
    expect(delBody.deletedMessages).toBeGreaterThanOrEqual(2);
    expect(h.mockDiscord.deletedMessageIds.length).toBeGreaterThanOrEqual(2);
  });
});

describe("Virtual FS, Encryption Confidentiality, Quota, Range 206/416, Copy, and Trash Lifecycle", () => {
  it("handles nested folders, binary & multipart upload, 0-byte, overwrite, quota 507, cycle rejection, recursive copy, Range 206/416, and trash restore/empty", async () => {
    const h = createTestHarness({ chunkSizeBytes: 8_192, minChunkSizeBytes: 2_048 });
    const { jar: adminJar } = await setupAdmin(h);
    const { jar: userJar } = await createAndLoginMember(h, adminJar, "alice", "AlicePass123!", 60_000);

    // Create nested folders
    const f1Res = await h.req(userJar, "POST", "/api/nodes/folder", { json: { name: "Projects" } });
    expect(f1Res.status).toBe(201);
    const f1 = ((await f1Res.json()) as { node: { id: string } }).node;

    const f2Res = await h.req(userJar, "POST", "/api/nodes/folder", {
      json: { parentId: f1.id, name: "SubA" },
    });
    expect(f2Res.status).toBe(201);
    const f2 = ((await f2Res.json()) as { node: { id: string } }).node;

    // Folder cycle rejection: moving Projects into SubA -> 400
    const cycleRes = await h.req(userJar, "PATCH", `/api/nodes/${f1.id}`, {
      json: { parentId: f2.id },
    });
    expect(cycleRes.status).toBe(400);

    // Binary streaming multi-chunk upload (~25 KiB -> multiple randomized chunks between 2-8 KiB)
    const secretMarker = "TOP_SECRET_PLAINTEXT_MARKER_DO_NOT_LEAK_TO_DISCORD";
    const bigPayload = Buffer.concat([
      Buffer.from(secretMarker, "utf8"),
      crypto.randomBytes(25_000),
      Buffer.from("TAIL_END_BYTES_98765", "utf8"),
    ]);
    const binUpRes = await h.req(
      userJar,
      "POST",
      `/api/nodes/upload?parentId=${f2.id}&name=multi.bin`,
      { body: bigPayload, headers: { "Content-Length": String(bigPayload.byteLength) } }
    );
    expect(binUpRes.status).toBe(201);
    const binNode = ((await binUpRes.json()) as { node: { id: string; size: number; totalChunks: number } })
      .node;
    expect(binNode.size).toBe(bigPayload.byteLength);
    expect(binNode.totalChunks).toBeGreaterThanOrEqual(3);

    // Verify ciphertext confidentiality on Mock Discord (never equals or contains plaintext)
    const chunksOfBin = h.db.listChunks(binNode.id);
    expect(chunksOfBin.length).toBe(binNode.totalChunks);
    for (const ch of chunksOfBin) {
      const stored = h.mockDiscord.messages.get(ch.messageId)!;
      expect(stored).toBeDefined();
      expect(stored.bytes.toString("latin1")).not.toContain(secretMarker);
      expect(stored.bytes.toString("latin1")).not.toContain("TAIL_END_BYTES_98765");
    }

    // Full download + Range 206 streaming + HEAD + 416 invalid range
    const fullRes = await h.req(userJar, "GET", `/api/nodes/${binNode.id}/content?download=1`);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("content-disposition")).toContain("multi.bin");
    expect(Buffer.from(await fullRes.arrayBuffer()).equals(bigPayload)).toBe(true);

    const headRes = await h.req(userJar, "HEAD", `/api/nodes/${binNode.id}/content`);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(bigPayload.byteLength));
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");

    // Cross-chunk range 1500..15000
    const rangeRes = await h.req(userJar, "GET", `/api/nodes/${binNode.id}/content`, {
      headers: { Range: "bytes=1500-15000" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 1500-15000/${bigPayload.byteLength}`);
    expect(Buffer.from(await rangeRes.arrayBuffer()).equals(bigPayload.subarray(1500, 15001))).toBe(true);

    // Suffix range bytes=-20
    const suffixRes = await h.req(userJar, "GET", `/api/nodes/${binNode.id}/content`, {
      headers: { Range: "bytes=-20" },
    });
    expect(suffixRes.status).toBe(206);
    expect(Buffer.from(await suffixRes.arrayBuffer()).toString("utf8")).toBe("TAIL_END_BYTES_98765");

    // Invalid range -> 416
    const badRangeRes = await h.req(userJar, "GET", `/api/nodes/${binNode.id}/content`, {
      headers: { Range: `bytes=${bigPayload.byteLength + 100}-` },
    });
    expect(badRangeRes.status).toBe(416);

    // Multipart upload + overwrite
    const form1 = new FormData();
    form1.append("file", new File(["hello multipart v1"], "note.txt", { type: "text/plain" }));
    form1.append("parentId", f1.id);
    const mpRes1 = await h.req(userJar, "POST", "/api/nodes/upload", { body: form1 });
    expect(mpRes1.status).toBe(201);
    const noteV1 = ((await mpRes1.json()) as { node: { id: string } }).node;
    const noteV1MsgId = h.db.listChunks(noteV1.id)[0]!.messageId;

    // Duplicate without overwrite -> 409
    const dupRes = await h.req(userJar, "POST", `/api/nodes/upload?parentId=${f1.id}&name=note.txt`, {
      body: Buffer.from("v2"),
    });
    expect(dupRes.status).toBe(409);

    // Overwrite=true replaces file and deletes old Discord chunk message
    const ovRes = await h.req(
      userJar,
      "POST",
      `/api/nodes/upload?parentId=${f1.id}&name=note.txt&overwrite=true`,
      { body: Buffer.from("hello multipart v2 overwritten") }
    );
    expect(ovRes.status).toBe(201);
    const ovBody = (await ovRes.json()) as { node: { id: string }; overwritten: boolean };
    expect(ovBody.overwritten).toBe(true);
    expect(h.mockDiscord.deletedMessageIds).toContain(noteV1MsgId);

    // 0-byte upload & download
    const zeroRes = await h.req(userJar, "POST", "/api/nodes/upload?name=empty.txt", {
      body: new Uint8Array(0),
      headers: { "Content-Length": "0" },
    });
    expect(zeroRes.status).toBe(201);
    const zeroNode = ((await zeroRes.json()) as { node: { id: string; size: number } }).node;
    expect(zeroNode.size).toBe(0);
    const zeroDl = await h.req(userJar, "GET", `/api/nodes/${zeroNode.id}/content`);
    expect(zeroDl.status).toBe(200);
    expect((await zeroDl.arrayBuffer()).byteLength).toBe(0);

    // Recursive folder copy (f1 -> copied folder with new IDs & re-encrypted chunks)
    const copyRes = await h.req(userJar, "POST", `/api/nodes/${f1.id}/copy`, {
      json: { targetParentId: null, newName: "Projects Copy" },
    });
    expect(copyRes.status).toBe(201);
    const copiedFolder = ((await copyRes.json()) as { node: { id: string; name: string } }).node;
    expect(copiedFolder.id).not.toBe(f1.id);

    const copiedChildren = (await (
      await h.req(userJar, "GET", `/api/nodes?parentId=${copiedFolder.id}`)
    ).json()) as { nodes: Array<{ id: string; name: string; type: string }> };
    const copiedSubA = copiedChildren.nodes.find((n) => n.name === "SubA")!;
    expect(copiedSubA.id).not.toBe(f2.id);

    const copiedSubChildren = (await (
      await h.req(userJar, "GET", `/api/nodes?parentId=${copiedSubA.id}`)
    ).json()) as { nodes: Array<{ id: string; name: string }> };
    const copiedMulti = copiedSubChildren.nodes.find((n) => n.name === "multi.bin")!;
    expect(copiedMulti.id).not.toBe(binNode.id);
    // Re-encrypted chunks have brand new Discord message IDs
    const copiedChunks = h.db.listChunks(copiedMulti.id);
    expect(copiedChunks[0]!.messageId).not.toBe(chunksOfBin[0]!.messageId);
    const copiedContent = await h.req(userJar, "GET", `/api/nodes/${copiedMulti.id}/content`);
    expect(Buffer.from(await copiedContent.arrayBuffer()).equals(bigPayload)).toBe(true);

    // Quota enforcement (507): Alice's quota is 60,000 B and already uses ~50,140 B
    const overflowStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(crypto.randomBytes(6_000));
        controller.enqueue(crypto.randomBytes(10_000));
        controller.close();
      },
    });
    const overRes = await h.req(userJar, "POST", "/api/nodes/upload?name=too_big.bin", {
      body: overflowStream,
    });
    expect(overRes.status).toBe(507);

    // Permanent delete copiedFolder frees quota so upload now succeeds
    const permDelRes = await h.req(userJar, "DELETE", `/api/nodes/${copiedFolder.id}?permanent=1`);
    expect(permDelRes.status).toBe(200);
    for (const ch of copiedChunks) {
      expect(h.mockDiscord.deletedMessageIds).toContain(ch.messageId);
    }

    const nowFitsRes = await h.req(userJar, "POST", "/api/nodes/upload?name=fits_now.bin", {
      body: crypto.randomBytes(16_000),
    });
    expect(nowFitsRes.status).toBe(201);
    const fitsNode = ((await nowFitsRes.json()) as { node: { id: string } }).node;

    // Rename & Move
    const renRes = await h.req(userJar, "PATCH", `/api/nodes/${fitsNode.id}`, {
      json: { name: "renamed.bin" },
    });
    expect(renRes.status).toBe(200);
    expect(((await renRes.json()) as { node: { name: string } }).node.name).toBe("renamed.bin");

    // Trash -> create conflicting name -> Restore (auto-renames to "renamed (1).bin") -> Trash again -> Empty Trash
    expect((await h.req(userJar, "DELETE", `/api/nodes/${fitsNode.id}`)).status).toBe(200);
    const trashList = (await (await h.req(userJar, "GET", "/api/nodes/trash")).json()) as {
      nodes: Array<{ id: string }>;
    };
    expect(trashList.nodes.some((n) => n.id === fitsNode.id)).toBe(true);

    // Create active file with same name "renamed.bin" at root
    const conflictFileRes = await h.req(userJar, "POST", "/api/nodes/upload?name=renamed.bin", {
      body: Buffer.from("conflict"),
    });
    expect(conflictFileRes.status).toBe(201);

    // Restore resolves conflict by appending " (1)"
    const restoreRes = await h.req(userJar, "POST", `/api/nodes/${fitsNode.id}/restore`);
    expect(restoreRes.status).toBe(200);
    expect(((await restoreRes.json()) as { node: { name: string } }).node.name).toBe("renamed (1).bin");

    // Trash again and Empty Trash -> deletes Discord messages
    const fitsChunks = h.db.listChunks(fitsNode.id);
    expect((await h.req(userJar, "DELETE", `/api/nodes/${fitsNode.id}`)).status).toBe(200);
    const emptyRes = await h.req(userJar, "POST", "/api/nodes/trash/empty");
    expect(emptyRes.status).toBe(200);
    const emptyBody = (await emptyRes.json()) as { deletedNodes: number; deletedMessages: number };
    expect(emptyBody.deletedNodes).toBe(1);
    expect(emptyBody.deletedMessages).toBe(fitsChunks.length);
    for (const ch of fitsChunks) {
      expect(h.mockDiscord.deletedMessageIds).toContain(ch.messageId);
    }
  });
});

describe("CDN Re-Sign Deduplication & Reactive Refresh", () => {
  it("deduplicates concurrent re-signs when 2 Range requests hit an expired chunk URL simultaneously", async () => {
    const h = createTestHarness({ chunkSizeBytes: 32_768, minChunkSizeBytes: 16_384 });
    const { jar: adminJar } = await setupAdmin(h);

    const payload = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz");
    const upRes = await h.req(adminJar, "POST", "/api/nodes/upload?name=dedup.txt", {
      body: payload,
    });
    expect(upRes.status).toBe(201);
    const node = ((await upRes.json()) as { node: { id: string } }).node;
    const chunk = h.db.listChunks(node.id)[0]!;

    // Force chunk CDN URL to be expired
    h.db.updateChunkCdnUrl(node.id, 1, 0, chunk.cdnUrl!, Date.now() - 120_000);
    h.mockDiscord.resignDelayMs = 40;

    // Fire 2 concurrent Range requests hitting the same expired chunk
    const [r1, r2] = await Promise.all([
      h.req(adminJar, "GET", `/api/nodes/${node.id}/content`, { headers: { Range: "bytes=0-15" } }),
      h.req(adminJar, "GET", `/api/nodes/${node.id}/content`, { headers: { Range: "bytes=16-31" } }),
    ]);

    expect(r1.status).toBe(206);
    expect(r2.status).toBe(206);
    expect(await r1.text()).toBe(payload.subarray(0, 16).toString("utf8"));
    expect(await r2.text()).toBe(payload.subarray(16, 32).toString("utf8"));

    // GET /messages/:id MUST have been called ONLY ONCE thanks to in-flight dedup!
    expect(h.mockDiscord.getResignCount(chunk.messageId)).toBe(1);

    // Also test reactive re-sign when cached URL appears fresh by timestamp but Discord CDN returns 404
    const updatedChunk = h.db.listChunks(node.id)[0]!;
    h.mockDiscord.resignDelayMs = 0;
    h.mockDiscord.forceNextCdn404Url = updatedChunk.cdnUrl!;

    const r3 = await h.req(adminJar, "GET", `/api/nodes/${node.id}/content`);
    expect(r3.status).toBe(200);
    expect(await r3.text()).toBe(payload.toString("utf8"));
    expect(h.mockDiscord.getResignCount(chunk.messageId)).toBe(2);
  });
});

describe("Internal Sharing & Public Share Links", () => {
  it("enforces read vs write internal shares with subfolder inheritance and blocks non-shared users", async () => {
    const h = createTestHarness();
    const { jar: adminJar } = await setupAdmin(h);
    const { jar: ownerJar } = await createAndLoginMember(h, adminJar, "owner");
    const { jar: readerJar } = await createAndLoginMember(h, adminJar, "reader");
    const { jar: writerJar } = await createAndLoginMember(h, adminJar, "writer");
    const { jar: outsiderJar } = await createAndLoginMember(h, adminJar, "outsider");

    // Owner creates SharedRoot / SubFolder / secret.txt
    const rootFolder = (
      (await (await h.req(ownerJar, "POST", "/api/nodes/folder", { json: { name: "TeamDocs" } })).json()) as {
        node: { id: string };
      }
    ).node;
    const subFolder = (
      (await (
        await h.req(ownerJar, "POST", "/api/nodes/folder", {
          json: { parentId: rootFolder.id, name: "Specs" },
        })
      ).json()) as { node: { id: string } }
    ).node;
    const file = (
      (await (
        await h.req(ownerJar, "POST", `/api/nodes/upload?parentId=${subFolder.id}&name=spec.txt`, {
          body: Buffer.from("v1 spec body"),
        })
      ).json()) as { node: { id: string } }
    ).node;

    // Share TeamDocs as read to reader, write to writer
    expect(
      (
        await h.req(ownerJar, "POST", "/api/shares/internal", {
          json: { nodeId: rootFolder.id, username: "reader", permission: "read" },
        })
      ).status
    ).toBe(201);
    expect(
      (
        await h.req(ownerJar, "POST", "/api/shares/internal", {
          json: { nodeId: rootFolder.id, username: "writer", permission: "write" },
        })
      ).status
    ).toBe(201);

    // Reader can list subfolder and read file (inherited permission)
    expect((await h.req(readerJar, "GET", `/api/nodes?parentId=${subFolder.id}`)).status).toBe(200);
    const readContent = await h.req(readerJar, "GET", `/api/nodes/${file.id}/content`);
    expect(readContent.status).toBe(200);
    expect(await readContent.text()).toBe("v1 spec body");

    // Reader gets 403 on upload, create folder, rename, and trash
    expect(
      (
        await h.req(readerJar, "POST", `/api/nodes/upload?parentId=${subFolder.id}&name=nope.txt`, {
          body: Buffer.from("x"),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await h.req(readerJar, "POST", "/api/nodes/folder", {
          json: { parentId: subFolder.id, name: "DeniedDir" },
        })
      ).status
    ).toBe(403);
    expect(
      (await h.req(readerJar, "PATCH", `/api/nodes/${file.id}`, { json: { name: "hacked.txt" } })).status
    ).toBe(403);
    expect((await h.req(readerJar, "DELETE", `/api/nodes/${file.id}`)).status).toBe(403);

    // Writer can upload & create subfolder inside inherited shared subfolder
    const writerUpload = await h.req(
      writerJar,
      "POST",
      `/api/nodes/upload?parentId=${subFolder.id}&name=contrib.txt`,
      { body: Buffer.from("from writer") }
    );
    expect(writerUpload.status).toBe(201);
    const writerDir = await h.req(writerJar, "POST", "/api/nodes/folder", {
      json: { parentId: subFolder.id, name: "WriterSub" },
    });
    expect(writerDir.status).toBe(201);

    // Outsider gets 403 on folder and file
    expect((await h.req(outsiderJar, "GET", `/api/nodes?parentId=${subFolder.id}`)).status).toBe(403);
    expect((await h.req(outsiderJar, "GET", `/api/nodes/${file.id}/content`)).status).toBe(403);
  });

  it("supports unprotected, password-protected, expired, folder-scoped, and revoked public share links", async () => {
    const h = createTestHarness();
    const { jar: adminJar } = await setupAdmin(h);

    const sharedFolder = (
      (await (await h.req(adminJar, "POST", "/api/nodes/folder", { json: { name: "PublicBox" } })).json()) as {
        node: { id: string };
      }
    ).node;
    const nestedFolder = (
      (await (
        await h.req(adminJar, "POST", "/api/nodes/folder", {
          json: { parentId: sharedFolder.id, name: "Nested" },
        })
      ).json()) as { node: { id: string } }
    ).node;
    const insideFile = (
      (await (
        await h.req(adminJar, "POST", `/api/nodes/upload?parentId=${nestedFolder.id}&name=hello.txt`, {
          body: Buffer.from("public-hello-world-0123456789"),
        })
      ).json()) as { node: { id: string } }
    ).node;
    const outsideFile = (
      (await (
        await h.req(adminJar, "POST", "/api/nodes/upload?name=private.txt", {
          body: Buffer.from("private-secret"),
        })
      ).json()) as { node: { id: string } }
    ).node;

    // 1. Unprotected file link
    const openLinkRes = await h.req(adminJar, "POST", "/api/shares/public", {
      json: { nodeId: insideFile.id },
    });
    expect(openLinkRes.status).toBe(201);
    const openLink = ((await openLinkRes.json()) as { link: { id: string; token: string } }).link;

    const dlOpen = await h.req(null, "GET", `/api/public/${openLink.token}/content`);
    expect(dlOpen.status).toBe(200);
    expect(await dlOpen.text()).toBe("public-hello-world-0123456789");

    // 2. Password-protected file link
    const pwLinkRes = await h.req(adminJar, "POST", "/api/shares/public", {
      json: { nodeId: insideFile.id, password: "LinkSecret99" },
    });
    expect(pwLinkRes.status).toBe(201);
    const pwLink = ((await pwLinkRes.json()) as { link: { id: string; token: string } }).link;

    // Locked before unlock -> 401
    expect((await h.req(null, "GET", `/api/public/${pwLink.token}/content`)).status).toBe(401);
    expect(
      (await h.req(null, "POST", `/api/public/${pwLink.token}/unlock`, { json: { password: "wrong" } }))
        .status
    ).toBe(401);

    // Unlock sets cookie -> 200 and 206 work
    const guestJar = new CookieJar();
    const unlockOk = await h.req(guestJar, "POST", `/api/public/${pwLink.token}/unlock`, {
      json: { password: "LinkSecret99" },
    });
    expect(unlockOk.status).toBe(200);

    const dlUnlocked = await h.req(guestJar, "GET", `/api/public/${pwLink.token}/content`);
    expect(dlUnlocked.status).toBe(200);
    expect(await dlUnlocked.text()).toBe("public-hello-world-0123456789");

    const rangeUnlocked = await h.req(guestJar, "GET", `/api/public/${pwLink.token}/content`, {
      headers: { Range: "bytes=0-5" },
    });
    expect(rangeUnlocked.status).toBe(206);
    expect(await rangeUnlocked.text()).toBe("public");

    // 3. Expired link -> 410
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    expect(
      (
        await h.req(adminJar, "POST", "/api/shares/public", {
          json: { nodeId: insideFile.id, expiresAt: pastIso },
        })
      ).status
    ).toBe(400);

    const expiredRecord = h.db.createPublicLink({
      token: "expired_tok_12345",
      nodeId: insideFile.id,
      ownerId: h.db.getNode(insideFile.id)!.ownerId,
      passwordHash: null,
      expiresAt: pastIso,
    });
    expect((await h.req(null, "GET", `/api/public/${expiredRecord.token}`)).status).toBe(410);
    expect((await h.req(null, "GET", `/api/public/${expiredRecord.token}/content`)).status).toBe(410);

    // 4. Folder browsing + blocking access outside shared folder (403)
    const folderLinkRes = await h.req(adminJar, "POST", "/api/shares/public", {
      json: { nodeId: sharedFolder.id },
    });
    expect(folderLinkRes.status).toBe(201);
    const folderLink = ((await folderLinkRes.json()) as { link: { id: string; token: string } }).link;

    const browseSub = await h.req(
      null,
      "GET",
      `/api/public/${folderLink.token}?folderId=${nestedFolder.id}`
    );
    expect(browseSub.status).toBe(200);
    const browseBody = (await browseSub.json()) as { children: Array<{ id: string; name: string }> };
    expect(browseBody.children.some((c) => c.id === insideFile.id)).toBe(true);

    const dlInside = await h.req(
      null,
      "GET",
      `/api/public/${folderLink.token}/content?nodeId=${insideFile.id}`
    );
    expect(dlInside.status).toBe(200);

    // Trying to access outsideFile through folderLink -> 403!
    const dlOutside = await h.req(
      null,
      "GET",
      `/api/public/${folderLink.token}/content?nodeId=${outsideFile.id}`
    );
    expect(dlOutside.status).toBe(403);

    // 5. Revoking link -> 404
    expect((await h.req(adminJar, "DELETE", `/api/shares/public/${openLink.id}`)).status).toBe(200);
    expect((await h.req(null, "GET", `/api/public/${openLink.token}`)).status).toBe(404);
  });
});

describe("CleanupService background retention & orphan purge", () => {
  it("purges orphan uploading nodes past orphanUploadHours and expired trashed nodes past trashRetentionDays, deletes Discord messages, and recalculates quota", async () => {
    const h = createTestHarness({ orphanUploadHours: 6, trashRetentionDays: 30 });
    const { jar: adminJar, user: admin } = await setupAdmin(h);

    // Upload a normal file and trash it
    const upRes = await h.req(adminJar, "POST", "/api/nodes/upload?name=old_trash.bin", {
      body: crypto.randomBytes(4_096),
    });
    expect(upRes.status).toBe(201);
    const trashedNode = ((await upRes.json()) as { node: { id: string } }).node;
    const trashedChunks = h.db.listChunks(trashedNode.id);
    expect(trashedChunks.length).toBeGreaterThanOrEqual(1);
    expect((await h.req(adminJar, "DELETE", `/api/nodes/${trashedNode.id}`)).status).toBe(200);

    // Create a simulated crashed/orphan uploading node with 1 uploaded Discord chunk
    const orphanUploaded = await h.discord.uploadChunk(
      POOL_WEBHOOK_1,
      Buffer.from("orphan-ciphertext-bytes"),
      "orphan.chunk.0.enc"
    );
    const orphanNode = h.db.createNode({
      ownerId: admin.id,
      parentId: null,
      name: "crashed.bin",
      type: "file",
      status: "uploading",
    });
    h.db.upsertChunk({
      nodeId: orphanNode.id,
      generation: 1,
      chunkIndex: 0,
      byteOffset: 0,
      messageId: orphanUploaded.messageId,
      webhookId: null,
      webhookUrl: POOL_WEBHOOK_1,
      plaintextSize: 100,
      ciphertextSize: 116,
      cdnUrl: orphanUploaded.cdnUrl,
      cdnExpiresAt: orphanUploaded.expiresAt,
    });

    // Running cleanup right now must NOT purge fresh orphan or fresh trash
    const earlyResult = await h.cleanup.runCleanupPass(Date.now());
    expect(earlyResult.purgedOrphans).toBe(0);
    expect(earlyResult.purgedTrashed).toBe(0);

    // Advance 7 hours -> purges orphan ONLY, keeps trashed file (needs 30 days)
    const after7h = await h.cleanup.runCleanupPass(Date.now() + 7 * 3600_000);
    expect(after7h.purgedOrphans).toBe(1);
    expect(after7h.purgedTrashed).toBe(0);
    expect(after7h.deletedDiscordMessages).toBe(1);
    expect(h.mockDiscord.deletedMessageIds).toContain(orphanUploaded.messageId);
    expect(h.db.getNode(orphanNode.id)).toBeNull();
    expect(h.db.getNode(trashedNode.id)).not.toBeNull();

    // Advance 31 days -> purges expired trashed node, deletes its Discord messages, and frees user quota
    const after31d = await h.cleanup.runCleanupPass(Date.now() + 31 * 86400_000);
    expect(after31d.purgedOrphans).toBe(0);
    expect(after31d.purgedTrashed).toBe(1);
    expect(after31d.deletedDiscordMessages).toBe(trashedChunks.length);
    for (const ch of trashedChunks) {
      expect(h.mockDiscord.deletedMessageIds).toContain(ch.messageId);
    }
    expect(h.db.getNode(trashedNode.id)).toBeNull();
    expect(h.db.getUserById(admin.id)!.usedBytes).toBe(0);
  });
});

describe("Security, Upgrade Safety, Concurrency, and Data-Integrity Regressions", () => {
  it("refuses incompatible legacy POC databases without dropping existing tables", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-legacy-db-"));
    const legacyPath = path.join(tmpDir, "vault.sqlite");
    try {
      const legacy = new DatabaseSync(legacyPath);
      legacy.exec(`
        CREATE TABLE files (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE chunks (file_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, message_id TEXT NOT NULL);
        INSERT INTO files VALUES ('f1', 'precious.bin');
        INSERT INTO chunks VALUES ('f1', 0, 'msg-123');
      `);
      legacy.close();

      expect(() => new VaultDb(legacyPath, MASTER_KEY_BUF)).toThrow(/Incompatible legacy DiscordVault POC database/i);

      // Verify legacy rows were NOT destroyed
      const verify = new DatabaseSync(legacyPath);
      const row = verify.prepare(`SELECT name FROM files WHERE id = 'f1'`).get() as { name: string };
      expect(row.name).toBe("precious.bin");
      verify.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles concurrent POST /api/auth/setup atomically so only one admin is created", async () => {
    const h = createTestHarness();
    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        h.app.fetch(
          new Request("http://localhost/api/auth/setup", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: `admin${i}`, password: "StrongPassword123!" }),
          })
        )
      )
    );
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(4);
    expect(h.db.countUsers()).toBe(1);
  });

  it("prevents stored XSS on HTML/SVG uploads, supports safe text preview, and handles Vietnamese Content-Disposition filenames", async () => {
    const h = createTestHarness();
    const jar = new CookieJar();
    await h.req(jar, "POST", "/api/auth/setup", {
      json: { username: "admin", password: "AdminPassword123!" },
    });

    // Upload active HTML & SVG payloads
    const htmlUp = await h.req(jar, "POST", "/api/nodes/upload?name=evil.html&mimeType=text/html", {
      body: Buffer.from("<script>alert(1)</script>"),
    });
    expect(htmlUp.status).toBe(201);
    const htmlNode = ((await htmlUp.json()) as { node: { id: string } }).node;

    const htmlGet = await h.req(jar, "GET", `/api/nodes/${htmlNode.id}/content`);
    expect(htmlGet.status).toBe(200);
    expect(htmlGet.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlGet.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(htmlGet.headers.get("content-disposition")).toContain("attachment");
    expect(htmlGet.headers.get("content-type")).toBe("application/octet-stream");

    // Safe text preview mode serves text/plain + sandbox CSP
    const htmlTextPreview = await h.req(jar, "GET", `/api/nodes/${htmlNode.id}/content?preview=text`);
    expect(htmlTextPreview.status).toBe(200);
    expect(htmlTextPreview.headers.get("content-type")).toContain("text/plain");
    expect(htmlTextPreview.headers.get("content-security-policy")).toContain("sandbox");

    const svgUp = await h.req(jar, "POST", "/api/nodes/upload?name=xss.svg&mimeType=image/svg+xml", {
      body: Buffer.from('<svg onload="alert(1)"/>'),
    });
    const svgNode = ((await svgUp.json()) as { node: { id: string } }).node;
    const svgGet = await h.req(jar, "GET", `/api/nodes/${svgNode.id}/content`);
    expect(svgGet.headers.get("content-disposition")).toContain("attachment");
    expect(svgGet.headers.get("content-type")).toBe("application/octet-stream");

    // Vietnamese Unicode filename download must NOT throw ByteString TypeError
    const vnName = "Tài liệu tiếng Việt — báo cáo.pdf";
    const vnUp = await h.req(
      jar,
      "POST",
      `/api/nodes/upload?name=${encodeURIComponent(vnName)}&mimeType=application/pdf`,
      { body: Buffer.from("%PDF-1.4 fake pdf bytes") }
    );
    expect(vnUp.status).toBe(201);
    const vnNode = ((await vnUp.json()) as { node: { id: string } }).node;

    const vnDl = await h.req(jar, "GET", `/api/nodes/${vnNode.id}/content?download=1`);
    expect(vnDl.status).toBe(200);
    const cd = vnDl.headers.get("content-disposition") ?? "";
    expect(cd).toContain("attachment;");
    expect(cd).toContain("filename*=");
    expect(cd).toContain(encodeURIComponent(vnName));
  });

  it("rejects self-COPY without destroying source, preserves shares/links on overwrite, and isolates independent trash batches", async () => {
    const h = createTestHarness();
    const adminJar = new CookieJar();
    await h.req(adminJar, "POST", "/api/auth/setup", {
      json: { username: "admin", password: "AdminPassword123!" },
    });
    await h.req(adminJar, "POST", "/api/admin/users", {
      json: { username: "bob", password: "BobPassword123!", role: "member" },
    });
    const bobJar = new CookieJar();
    await h.req(bobJar, "POST", "/api/auth/login", {
      json: { username: "bob", password: "BobPassword123!" },
    });

    // 1. Self-copy of folder with overwrite=true must fail cleanly and NOT delete its children
    const fRes = await h.req(adminJar, "POST", "/api/nodes/folder", { json: { name: "VaultDir" } });
    const folder = ((await fRes.json()) as { node: { id: string } }).node;
    const childRes = await h.req(
      adminJar,
      "POST",
      `/api/nodes/upload?parentId=${folder.id}&name=keep.txt`,
      { body: Buffer.from("important-v1") }
    );
    const child = ((await childRes.json()) as { node: { id: string } }).node;

    const selfCopy = await h.req(adminJar, "POST", `/api/nodes/${folder.id}/copy`, {
      json: { targetParentId: null, newName: "VaultDir", overwrite: true },
    });
    expect(selfCopy.status).toBe(400);
    expect(h.db.getNode(child.id)).not.toBeNull();

    // 2. Overwriting a file preserves its node ID, internal shares, and public links!
    const shareRes = await h.req(adminJar, "POST", "/api/shares/internal", {
      json: { nodeId: child.id, username: "bob", permission: "read" },
    });
    expect(shareRes.status).toBe(201);
    const shareBody = (await shareRes.json()) as { share: { nodeName: string; targetUsername: string } };
    expect(shareBody.share.nodeName).toBe("keep.txt");
    expect(shareBody.share.targetUsername).toBe("bob");

    const pubRes = await h.req(adminJar, "POST", "/api/shares/public", {
      json: { nodeId: child.id },
    });
    const pubToken = ((await pubRes.json()) as { link: { token: string } }).link.token;

    const ovRes = await h.req(
      adminJar,
      "POST",
      `/api/nodes/upload?parentId=${folder.id}&name=keep.txt&overwrite=true`,
      { body: Buffer.from("important-v2-updated") }
    );
    expect(ovRes.status).toBe(201);
    const ovNode = ((await ovRes.json()) as { node: { id: string } }).node;
    expect(ovNode.id).toBe(child.id); // Preserved logical ID!

    // Bob's internal share AND public link still work and serve v2 content!
    const bobRead = await h.req(bobJar, "GET", `/api/nodes/${child.id}/content`);
    expect(bobRead.status).toBe(200);
    expect(await bobRead.text()).toBe("important-v2-updated");

    const pubRead = await h.req(new CookieJar(), "GET", `/api/public/${pubToken}/content`);
    expect(pubRead.status).toBe(200);
    expect(await pubRead.text()).toBe("important-v2-updated");

    // 3. Independent trash batches: trash child -> recreate same name -> trash parent -> restore parent!
    expect((await h.req(adminJar, "DELETE", `/api/nodes/${child.id}`)).status).toBe(200);

    const newChildRes = await h.req(
      adminJar,
      "POST",
      `/api/nodes/upload?parentId=${folder.id}&name=keep.txt`,
      { body: Buffer.from("fresh-replacement") }
    );
    expect(newChildRes.status).toBe(201);
    const newChild = ((await newChildRes.json()) as { node: { id: string } }).node;

    // Trash parent folder, then restore parent folder
    expect((await h.req(adminJar, "DELETE", `/api/nodes/${folder.id}`)).status).toBe(200);
    const restoreRes = await h.req(adminJar, "POST", `/api/nodes/${folder.id}/restore`);
    expect(restoreRes.status).toBe(200);

    // Fresh child is restored; independently trashed old child stays safely in trash!
    expect(h.db.getNode(newChild.id)!.trashedAt).toBeNull();
    expect(h.db.getNode(child.id)!.trashedAt).not.toBeNull();
  });

  it("blocks cross-site cookie-authenticated mutations (CSRF protection)", async () => {
    const h = createTestHarness();
    const jar = new CookieJar();
    await h.req(jar, "POST", "/api/auth/setup", {
      json: { username: "admin", password: "AdminPassword123!" },
    });

    const badOrigin = await h.req(jar, "POST", "/api/nodes/folder", {
      headers: { Origin: "https://evil.example.com" },
      json: { name: "CsrfDir" },
    });
    expect(badOrigin.status).toBe(403);

    const badFetchSite = await h.req(jar, "POST", "/api/nodes/folder", {
      headers: { "Sec-Fetch-Site": "cross-site" },
      json: { name: "CsrfDir2" },
    });
    expect(badFetchSite.status).toBe(403);
  });

  it("isolates concurrent overwrites so a failed delayed upload never deletes a committed generation", async () => {
    const h = createTestHarness();
    const jar = new CookieJar();
    await h.req(jar, "POST", "/api/auth/setup", {
      json: { username: "admin", password: "AdminPassword123!" },
    });
    const admin = h.db.getUserByUsername("admin")!;

    const up = await h.req(jar, "POST", "/api/nodes/upload?name=race.txt", {
      body: Buffer.from("v1"),
    });
    const node = ((await up.json()) as { node: { id: string } }).node;

    // Start a delayed overwrite stream that will fail AFTER a second writer commits
    let abortDelayed!: () => void;
    let chunk1Sent!: () => void;
    const chunk1Ready = new Promise<void>((r) => {
      chunk1Sent = r;
    });
    const delayedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.from("partial")));
        chunk1Sent();
        abortDelayed = () => controller.error(new Error("client aborted delayed upload"));
      },
    });

    const delayedPromise = h.fsService.overwriteExistingFileStream(admin.id, node.id, {
      stream: delayedStream,
    });
    await chunk1Ready;

    // Fast writer overwrites and commits cleanly
    const fastRes = await h.req(jar, "POST", "/api/nodes/upload?name=race.txt&overwrite=true", {
      body: Buffer.from("goodv2"),
    });
    expect(fastRes.status).toBe(201);

    // Now abort the delayed writer and verify its rollback did NOT destroy goodv2
    abortDelayed();
    await expect(delayedPromise).rejects.toThrow(/aborted/i);

    const readAfter = await h.req(jar, "GET", `/api/nodes/${node.id}/content`);
    expect(readAfter.status).toBe(200);
    expect(await readAfter.text()).toBe("goodv2");
  });

  it("preserves logical node ID and public links on trailing-parentId multipart overwrite and bounds leading fields", async () => {
    const h = createTestHarness();
    const jar = new CookieJar();
    await h.req(jar, "POST", "/api/auth/setup", {
      json: { username: "admin", password: "AdminPassword123!" },
    });

    const fRes = await h.req(jar, "POST", "/api/nodes/folder", { json: { name: "Docs" } });
    const folder = ((await fRes.json()) as { node: { id: string } }).node;

    const v1Res = await h.req(jar, "POST", `/api/nodes/upload?parentId=${folder.id}&name=report.txt`, {
      body: Buffer.from("v1-content"),
    });
    const v1Node = ((await v1Res.json()) as { node: { id: string } }).node;

    const pubRes = await h.req(jar, "POST", "/api/shares/public", { json: { nodeId: v1Node.id } });
    const token = ((await pubRes.json()) as { link: { token: string } }).link.token;

    // Multipart overwrite with parentId appended AFTER file (trailing field!)
    const form = new FormData();
    form.append("file", new File(["v2-multipart-content"], "report.txt", { type: "text/plain" }));
    form.append("parentId", folder.id);
    const mpOv = await h.req(jar, "POST", "/api/nodes/upload?overwrite=true", { body: form });
    expect(mpOv.status).toBe(201);
    const mpBody = (await mpOv.json()) as { node: { id: string }; overwritten: boolean };
    expect(mpBody.overwritten).toBe(true);
    expect(mpBody.node.id).toBe(v1Node.id);

    // Existing public link still works and serves v2 content!
    const pubGet = await h.req(new CookieJar(), "GET", `/api/public/${token}/content`);
    expect(pubGet.status).toBe(200);
    expect(await pubGet.text()).toBe("v2-multipart-content");

    // Excessive leading multipart fields are rejected (bounded O(1) memory)
    const spamForm = new FormData();
    for (let i = 0; i < 25; i++) {
      spamForm.append(`field_${i}`, "x".repeat(512));
    }
    spamForm.append("file", new File(["tiny"], "tiny.txt", { type: "text/plain" }));
    const spamRes = await h.req(jar, "POST", "/api/nodes/upload", { body: spamForm });
    expect(spamRes.status).toBe(400);

    // 17th trailing field (parentId after 16 dummy fields) must be explicitly rejected (400),
    // must NOT silently overwrite a root file, and must leave ZERO orphan uploading nodes/chunks!
    const rootProtected = ((await (await h.req(jar, "POST", "/api/nodes/upload?name=protected.txt", { body: Buffer.from("root-safe") })).json()) as { node: { id: string } }).node;
    const trailing17 = new FormData();
    trailing17.append("file", new File(["bad-overwrite"], "protected.txt", { type: "text/plain" }));
    for (let i = 0; i < 16; i++) {
      trailing17.append(`pad_${i}`, "v");
    }
    trailing17.append("parentId", folder.id);
    const trail17Res = await h.req(jar, "POST", "/api/nodes/upload?overwrite=true", {
      body: trailing17,
    });
    expect(trail17Res.status).toBe(400);
    expect(await (await h.req(jar, "GET", `/api/nodes/${rootProtected.id}/content`)).text()).toBe(
      "root-safe"
    );

    // Oversized trailing fields even when upfront parentId is given -> 400 and clean rollback!
    const trailingBig = new FormData();
    trailingBig.append("file", new File(["big-trail"], "oversized-trail.txt", { type: "text/plain" }));
    for (let i = 0; i < 10; i++) {
      trailingBig.append(`big_${i}`, "a".repeat(8000)); // > 64 KiB total
    }
    const trailBigRes = await h.req(jar, "POST", `/api/nodes/upload?parentId=${folder.id}`, {
      body: trailingBig,
    });
    expect(trailBigRes.status).toBe(400);
    expect(h.db.listOrphanUploadingNodes(new Date(Date.now() + 60_000).toISOString())).toHaveLength(0);

    // Truncated multipart request ending right after boundary without '--' terminator must return 400 and not overwrite!
    const boundary = "----dvTruncatedBoundary";
    const truncatedBody = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="protected.txt"\r\nContent-Type: text/plain\r\n\r\ntruncated-data\r\n--${boundary}`;
    const truncRes = await h.req(jar, "POST", "/api/nodes/upload?overwrite=true", {
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body: Buffer.from(truncatedBody, "utf8"),
    });
    expect(truncRes.status).toBe(400);
    expect(await (await h.req(jar, "GET", `/api/nodes/${rootProtected.id}/content`)).text()).toBe(
      "root-safe"
    );
  });

  it("revalidates source access on file-overwrite COPY and prevents mid-COPY overlap & fair-schedules pending deletes", async () => {
    const h = createTestHarness();
    const adminJar = new CookieJar();
    await h.req(adminJar, "POST", "/api/auth/setup", {
      json: { username: "admin", password: "AdminPassword123!" },
    });
    await h.req(adminJar, "POST", "/api/admin/users", {
      json: { username: "bob", password: "BobPassword123!", role: "member" },
    });
    const bobJar = new CookieJar();
    await h.req(bobJar, "POST", "/api/auth/login", {
      json: { username: "bob", password: "BobPassword123!" },
    });
    const admin = h.db.getUserByUsername("admin")!;
    const bob = h.db.getUserByUsername("bob")!;

    // 1. Fair pending_discord_deletes scheduling: 205 failing entries (attempts=1) do not starve fresh entry #206 (attempts=0)
    for (let i = 0; i < 205; i++) {
      h.db.enqueuePendingDiscordDeleteRaw(`failing-${i}`, POOL_WEBHOOK_1);
    }
    for (const item of h.db.listPendingDiscordDeletes(250)) {
      h.db.markPendingDiscordDeleteAttemptFailed(item.id, "perm 500");
    }
    h.db.enqueuePendingDiscordDeleteRaw("fresh-206", POOL_WEBHOOK_1);
    const batch = h.db.listPendingDiscordDeletes(200);
    expect(batch[0]!.messageId).toBe("fresh-206");

    // 2. Source share revoked mid-COPY during file-overwrite fast path must fail at commit!
    const srcUp = await h.req(adminJar, "POST", "/api/nodes/upload?name=secret.txt", {
      body: Buffer.from("secret-data"),
    });
    const srcNode = ((await srcUp.json()) as { node: { id: string } }).node;
    const shareRes = await h.req(adminJar, "POST", "/api/shares/internal", {
      json: { nodeId: srcNode.id, username: "bob", permission: "read" },
    });
    const shareId = ((await shareRes.json()) as { share: { id: string } }).share.id;

    const dstUp = await h.req(bobJar, "POST", "/api/nodes/upload?name=target.txt", {
      body: Buffer.from("bob-original"),
    });
    const dstNode = ((await dstUp.json()) as { node: { id: string } }).node;

    // Intercept uploadStreamToNode once to revoke share mid-flight before commit transaction
    const origUpload = h.storage.uploadStreamToNode.bind(h.storage);
    let intercepted = false;
    h.storage.uploadStreamToNode = async (params) => {
      const result = await origUpload(params);
      if (!intercepted) {
        intercepted = true;
        h.db.deleteShare(shareId);
      }
      return result;
    };

    await expect(
      h.fsService.copyNode(bob.id, srcNode.id, null, { newName: "target.txt", overwrite: true })
    ).rejects.toThrow(/Access denied/i);

    h.storage.uploadStreamToNode = origUpload;
    // Bob's original destination content remains untouched!
    expect(await (await h.req(bobJar, "GET", `/api/nodes/${dstNode.id}/content`)).text()).toBe(
      "bob-original"
    );

    // 3. Mid-COPY folder move creating ancestor overlap must fail inside commit transaction!
    const dirA = ((await (await h.req(adminJar, "POST", "/api/nodes/folder", { json: { name: "DirA" } })).json()) as { node: { id: string } }).node;
    const dirB = ((await (await h.req(adminJar, "POST", "/api/nodes/folder", { json: { name: "DirB" } })).json()) as { node: { id: string } }).node;
    const dirOut = ((await (await h.req(adminJar, "POST", "/api/nodes/folder", { json: { parentId: dirB.id, name: "out" } })).json()) as { node: { id: string } }).node;
    const valuable = ((await (await h.req(adminJar, "POST", `/api/nodes/upload?parentId=${dirOut.id}&name=valuable.txt`, { body: Buffer.from("keep-me") })).json()) as { node: { id: string } }).node;
    await h.req(adminJar, "POST", `/api/nodes/upload?parentId=${dirA.id}&name=a.txt`, { body: Buffer.from("from-a") });

    let movedMidCopy = false;
    h.storage.uploadStreamToNode = async (params) => {
      const result = await origUpload(params);
      if (!movedMidCopy) {
        movedMidCopy = true;
        h.db.updateNodeMetadata(dirB.id, { parentId: dirA.id });
      }
      return result;
    };

    await expect(
      h.fsService.copyNode(admin.id, dirA.id, dirB.id, { newName: "out", overwrite: true })
    ).rejects.toThrow(/subfolder/i);

    h.storage.uploadStreamToNode = origUpload;
    expect(h.db.getNode(valuable.id)).not.toBeNull();
  });

  it("upgrades an existing v2 (18e98bb) application database transactionally with computed byte_offsets", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-v2-upgrade-"));
    const dbPath = path.join(tmpDir, "vault-v2-old.sqlite");
    try {
      const { encryptChunkBuffer, encryptSecret, generateNoncePrefix, deriveFileKey } = await import(
        "../src/server/crypto.js"
      );
      const { encodeBase64Url } = await import("../src/shared/crypto.js");

      // Create a genuine v2 schema database (without generation, byte_offset, next_generation, trash_batch_id, canonical_key)
      const oldDb = new DatabaseSync(dbPath);
      oldDb.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta VALUES ('version', '2');
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE users (
          id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
          role TEXT NOT NULL, quota_bytes INTEGER NOT NULL, used_bytes INTEGER NOT NULL DEFAULT 0,
          byo_webhook_enc TEXT, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, user_agent TEXT);
        CREATE TABLE app_passwords (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, prefix TEXT NOT NULL, secret_hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, last_used_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE webhooks (id TEXT PRIMARY KEY, label TEXT NOT NULL, url_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_status INTEGER, last_checked_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE nodes (
          id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL, type TEXT NOT NULL,
          mime_type TEXT NOT NULL DEFAULT 'application/octet-stream', size INTEGER NOT NULL DEFAULT 0,
          chunk_size INTEGER NOT NULL DEFAULT 0, total_chunks INTEGER NOT NULL DEFAULT 0,
          nonce_prefix TEXT, status TEXT NOT NULL DEFAULT 'ready', trashed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE chunks (
          node_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, message_id TEXT NOT NULL, webhook_id TEXT,
          webhook_url_enc TEXT NOT NULL, plaintext_size INTEGER NOT NULL, ciphertext_size INTEGER NOT NULL,
          cdn_url TEXT, cdn_expires_at INTEGER, PRIMARY KEY (node_id, chunk_index)
        );
        CREATE TABLE shares (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, owner_id TEXT NOT NULL, target_user_id TEXT NOT NULL, permission TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE public_links (id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, node_id TEXT NOT NULL, owner_id TEXT NOT NULL, password_hash TEXT, expires_at TEXT, download_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
        CREATE TABLE webdav_locks (token TEXT PRIMARY KEY, node_path TEXT NOT NULL, owner_id TEXT NOT NULL, scope TEXT NOT NULL, depth TEXT NOT NULL, owner_info TEXT, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, username TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, detail TEXT, ip TEXT, created_at TEXT NOT NULL);
      `);

      const now = new Date().toISOString();
      const noncePrefix = generateNoncePrefix();
      const fileId = "legacy-v2-node";
      const fileKey = deriveFileKey(MASTER_KEY_BUF, fileId);
      const p0 = Buffer.from("CHUNK_ZERO_12345");
      const p1 = Buffer.from("CHUNK_ONE_67890!");
      const c0 = encryptChunkBuffer(fileKey, p0, { fileId, noncePrefix, chunkIndex: 0, isFinal: false, chunkByteOffset: 0, plaintextSize: p0.byteLength });
      const c1 = encryptChunkBuffer(fileKey, p1, { fileId, noncePrefix, chunkIndex: 1, isFinal: true, chunkByteOffset: p0.byteLength, plaintextSize: p1.byteLength });
      const whEnc = encryptSecret(MASTER_KEY_BUF, POOL_WEBHOOK_1, "chunk_webhook_url");

      oldDb.prepare(`INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`).run("u1", "alice", "hash", "admin", 100000, p0.byteLength + p1.byteLength, now, now);
      oldDb.prepare(`INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`).run("u2", "bob", "hash", "member", 100000, 0, now, now);
      oldDb.prepare(`INSERT INTO nodes VALUES (?, ?, NULL, ?, 'file', 'text/plain', ?, 16, 2, ?, 'ready', NULL, ?, ?)`).run(fileId, "u1", "old.txt", p0.byteLength + p1.byteLength, encodeBase64Url(noncePrefix), now, now);
      oldDb.prepare(`INSERT INTO nodes VALUES (?, ?, NULL, ?, 'folder', 'inode/directory', 0, 0, 0, NULL, 'ready', NULL, ?, ?)`).run("shared-dir-v2", "u1", "SharedDir", now, now);
      oldDb.prepare(`INSERT INTO shares VALUES ('sh1', ?, 'u1', 'u2', 'write', ?)`).run(fileId, now);
      oldDb.prepare(`INSERT INTO shares VALUES ('sh2', 'shared-dir-v2', 'u1', 'u2', 'write', ?)`).run(now);
      oldDb.prepare(`INSERT INTO chunks VALUES (?, 0, 'm0', NULL, ?, ?, ?, NULL, NULL)`).run(fileId, whEnc, p0.byteLength, c0.byteLength);
      oldDb.prepare(`INSERT INTO chunks VALUES (?, 1, 'm1', NULL, ?, ?, ?, NULL, NULL)`).run(fileId, whEnc, p1.byteLength, c1.byteLength);
      const futureExp = Date.now() + 3600_000;
      oldDb.prepare(`INSERT INTO webdav_locks VALUES (?, ?, ?, 'exclusive', '0', 'alice', ?, ?)`).run(
        "opaquelocktoken:v2-migrated-lock",
        "/old.txt",
        "u1",
        futureExp,
        now
      );
      oldDb.prepare(`INSERT INTO webdav_locks VALUES (?, ?, ?, 'exclusive', '0', 'bob', ?, ?)`).run(
        "opaquelocktoken:v2-shared-file-lock",
        "/_Shared/old.txt",
        "u2",
        futureExp,
        now
      );
      oldDb.prepare(`INSERT INTO webdav_locks VALUES (?, ?, ?, 'exclusive', '0', 'bob', ?, ?)`).run(
        "opaquelocktoken:v2-shared-pending-lock",
        "/_Shared/SharedDir/pending.txt",
        "u2",
        futureExp,
        now
      );
      oldDb.close();

      // Open with v3 VaultDb -> must upgrade cleanly, compute byte_offsets, AND preserve active personal + _Shared WebDAV locks!
      const upgraded = new VaultDb(dbPath, MASTER_KEY_BUF);
      const chunks = upgraded.listChunks(fileId, 1);
      expect(chunks).toHaveLength(2);
      expect(chunks[0]!.byteOffset).toBe(0);
      expect(chunks[1]!.byteOffset).toBe(p0.byteLength);
      const rangeChunks = upgraded.listChunksInByteRange(fileId, 1, p0.byteLength + 2, p0.byteLength + 6);
      expect(rangeChunks).toHaveLength(1);
      expect(rangeChunks[0]!.chunkIndex).toBe(1);
      const migratedLock = upgraded.getWebDavLockByToken("opaquelocktoken:v2-migrated-lock");
      expect(migratedLock).not.toBeNull();
      expect(migratedLock!.canonicalKey).toBe(`node:${fileId}`);
      expect(migratedLock!.principalId).toBe("u1");

      const migratedSharedFileLock = upgraded.getWebDavLockByToken("opaquelocktoken:v2-shared-file-lock");
      expect(migratedSharedFileLock).not.toBeNull();
      expect(migratedSharedFileLock!.canonicalKey).toBe(`node:${fileId}`);
      expect(migratedSharedFileLock!.principalId).toBe("u2");

      const migratedSharedPendingLock = upgraded.getWebDavLockByToken("opaquelocktoken:v2-shared-pending-lock");
      expect(migratedSharedPendingLock).not.toBeNull();
      expect(migratedSharedPendingLock!.canonicalKey).toBe("pending:node:shared-dir-v2/pending.txt");
      expect(migratedSharedPendingLock!.principalId).toBe("u2");
      upgraded.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
