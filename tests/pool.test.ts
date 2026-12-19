import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeBase64Url, generateNoncePrefix } from "../src/shared/crypto.js";
import type {
  ChunkUploadResponse,
  DeleteFileResponse,
  FileDetailResponse,
  FileInitResponse,
  FileMetadata,
  PublicConfigResponse,
} from "../src/shared/types.js";
import { createApp } from "../src/server/app.js";
import {
  DEFAULT_CHUNK_SIZE_BYTES,
  DEFAULT_MIN_CHUNK_SIZE_BYTES,
  MAX_CHUNK_SIZE_BYTES,
  loadConfig,
  type ServerConfig,
} from "../src/server/config.js";
import { VaultDb } from "../src/server/db.js";
import {
  DiscordClient,
  WebhookPool,
  isAllowedDiscordCdnHost,
  parseDiscordCdnExpiry,
  redactWebhookSecrets,
  validateWebhookUrl,
} from "../src/server/discord.js";

const WEBHOOK_A = "https://discord.com/api/webhooks/100000000000000001/secret_token_alpha_111";
const WEBHOOK_B = "https://canary.discord.com/api/webhooks/100000000000000002/secret_token_beta_222";
const WEBHOOK_C = "https://ptb.discordapp.com/api/webhooks/100000000000000003/secret_token_gamma_333";
const BYO_WEBHOOK = "https://discord.com/api/webhooks/999999999999999999/byo_private_token_999";

function futureHexTimestampSeconds(offsetSeconds: number): string {
  return Math.floor(Date.now() / 1000 + offsetSeconds).toString(16);
}

interface MockDiscordCall {
  method: string;
  url: string;
}

interface StoredMockMessage {
  webhookUrl: string;
  messageId: string;
  filename: string;
  bytes: Uint8Array;
  cdnUrl: string;
}

function createMockDiscordHarness(options?: {
  initialExpiryOffsetSec?: number;
  refreshedExpiryOffsetSec?: number;
  failCdnOnceWithStatus?: number;
  rateLimitPlan?: Array<{ status: 429; retryAfterHeader?: string; retryAfterBody?: number }>;
}) {
  const calls: MockDiscordCall[] = [];
  const messages = new Map<string, StoredMockMessage>();
  const cdnBlobs = new Map<string, Uint8Array>();
  let messageSeq = 1;
  let cdnVersion = 1;
  let failedCdnOnce = false;
  const remainingRateLimits = [...(options?.rateLimitPlan ?? [])];

  const initialOffset = options?.initialExpiryOffsetSec ?? 3600;
  const refreshedOffset = options?.refreshedExpiryOffsetSec ?? 7200;

  const makeCdnUrl = (messageId: string, filename: string, offsetSec: number): string => {
    const ex = futureHexTimestampSeconds(offsetSec);
    const v = cdnVersion++;
    return `https://cdn.discordapp.com/attachments/123456789/${messageId}/${filename}?ex=${ex}&is=65000000&hm=mock${v}`;
  };

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url });

    if (remainingRateLimits.length > 0 && url.includes("/api/webhooks/")) {
      const next429 = remainingRateLimits.shift()!;
      const headers = new Headers();
      if (next429.retryAfterHeader !== undefined) {
        headers.set("Retry-After", next429.retryAfterHeader);
      }
      if (next429.retryAfterBody !== undefined) {
        headers.set("Content-Type", "application/json");
        return new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: next429.retryAfterBody }), {
          status: 429,
          headers,
        });
      }
      return new Response("Rate limited", { status: 429, headers });
    }

    // Upload chunk: POST .../api/webhooks/:id/:token?wait=true
    if (method === "POST" && url.includes("/api/webhooks/")) {
      const webhookUrl = url.split("?")[0]!;
      const form = init?.body as FormData;
      const file = form.get("files[0]") as File;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const messageId = `msg_${messageSeq++}`;
      const cdnUrl = makeCdnUrl(messageId, file.name, initialOffset);

      messages.set(messageId, {
        webhookUrl,
        messageId,
        filename: file.name,
        bytes,
        cdnUrl,
      });
      cdnBlobs.set(cdnUrl, bytes);

      return new Response(
        JSON.stringify({
          id: messageId,
          attachments: [{ id: `att_${messageId}`, filename: file.name, url: cdnUrl, size: bytes.byteLength }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Re-sign: GET .../api/webhooks/:id/:token/messages/:messageId
    if (method === "GET" && url.includes("/api/webhooks/") && url.includes("/messages/")) {
      const messageId = decodeURIComponent(url.split("/messages/")[1]!);
      const stored = messages.get(messageId);
      if (!stored) {
        return new Response(JSON.stringify({ message: "Unknown Message" }), { status: 404 });
      }
      const freshCdnUrl = makeCdnUrl(messageId, stored.filename, refreshedOffset);
      stored.cdnUrl = freshCdnUrl;
      cdnBlobs.set(freshCdnUrl, stored.bytes);

      return new Response(
        JSON.stringify({
          id: messageId,
          attachments: [{ id: `att_${messageId}`, filename: stored.filename, url: freshCdnUrl, size: stored.bytes.byteLength }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Delete: DELETE .../api/webhooks/:id/:token/messages/:messageId
    if (method === "DELETE" && url.includes("/api/webhooks/") && url.includes("/messages/")) {
      const messageId = decodeURIComponent(url.split("/messages/")[1]!);
      messages.delete(messageId);
      return new Response(null, { status: 204 });
    }

    // CDN fetch
    if (method === "GET" && url.startsWith("https://cdn.discordapp.com/")) {
      if (options?.failCdnOnceWithStatus && !failedCdnOnce) {
        failedCdnOnce = true;
        return new Response("Expired", { status: options.failCdnOnceWithStatus });
      }
      const blob = cdnBlobs.get(url);
      if (!blob) {
        return new Response("Not Found", { status: 404 });
      }
      const copy = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength) as ArrayBuffer;
      return new Response(copy, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(blob.byteLength),
        },
      });
    }

    return new Response("Unhandled mock route", { status: 500 });
  };

  return { calls, messages, cdnBlobs, fetchImpl };
}

function makeTestConfig(webhookUrls: string[]): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    chunkSizeBytes: 1024,
    minChunkSizeBytes: 256,
    maxChunkSizeBytes: MAX_CHUNK_SIZE_BYTES,
    dbPath: ":memory:",
    webhookUrls,
  };
}

describe("DiscordVault Backend, Pool, Proxy, and Security", () => {
  const openDbs: VaultDb[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createTestDb(): VaultDb {
    const db = new VaultDb(":memory:");
    openDbs.push(db);
    return db;
  }

  it("distributes 6 chunks round-robin across 3 configured pool webhooks in exact [0, 1, 2, 0, 1, 2] sequence", async () => {
    const db = createTestDb();
    const webhookUrls = [WEBHOOK_A, WEBHOOK_B, WEBHOOK_C];
    const pool = new WebhookPool(webhookUrls);
    const harness = createMockDiscordHarness();
    const discord = new DiscordClient({ fetchImpl: harness.fetchImpl, sleepImpl: async () => {} });
    const app = createApp({ config: makeTestConfig(webhookUrls), db, pool, discord });

    const chunkSize = 64;
    const totalChunks = 6;
    const initRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "roundrobin.bin",
        mimeType: "application/octet-stream",
        size: chunkSize * totalChunks,
        chunkSize,
        totalChunks,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    expect(initRes.status).toBe(201);
    const initData = (await initRes.json()) as FileInitResponse;
    expect(initData.webhookMode).toBe("pool");
    expect(initData.poolSizeUsed).toBe(3);

    const assignedIndices: number[] = [];
    for (let i = 0; i < totalChunks; i++) {
      const payload = new Uint8Array(chunkSize + 16).fill(i + 1);
      const uploadRes = await app.request(`/api/files/${initData.fileId}/chunks/${i}`, {
        method: "POST",
        body: payload,
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as ChunkUploadResponse;
      assignedIndices.push(uploaded.webhookIndex);
    }

    expect(assignedIndices).toEqual([0, 1, 2, 0, 1, 2]);

    const uploadCalls = harness.calls.filter((c) => c.method === "POST");
    expect(uploadCalls.map((c) => c.url)).toEqual([
      `${WEBHOOK_A}?wait=true`,
      `${WEBHOOK_B}?wait=true`,
      `${WEBHOOK_C}?wait=true`,
      `${WEBHOOK_A}?wait=true`,
      `${WEBHOOK_B}?wait=true`,
      `${WEBHOOK_C}?wait=true`,
    ]);

    const completeRes = await app.request(`/api/files/${initData.fileId}/complete`, { method: "POST" });
    expect(completeRes.status).toBe(200);
    const completeData = (await completeRes.json()) as { file: FileMetadata };
    expect(completeData.file.status).toBe("ready");
  });

  it("routes BYO webhook mode strictly to the BYO webhook without advancing or exposing pool webhooks", async () => {
    const db = createTestDb();
    const poolWebhooks = [WEBHOOK_A, WEBHOOK_B, WEBHOOK_C];
    const pool = new WebhookPool(poolWebhooks);
    const harness = createMockDiscordHarness();
    const discord = new DiscordClient({ fetchImpl: harness.fetchImpl, sleepImpl: async () => {} });
    const app = createApp({ config: makeTestConfig(poolWebhooks), db, pool, discord });

    const initRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "private-byo.bin",
        mimeType: "application/octet-stream",
        size: 128,
        chunkSize: 64,
        totalChunks: 2,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "byo",
        webhookUrl: BYO_WEBHOOK,
      }),
    });
    expect(initRes.status).toBe(201);
    const initData = (await initRes.json()) as FileInitResponse;
    expect(initData.webhookMode).toBe("byo");
    expect(initData.poolSizeUsed).toBe(1);

    for (let i = 0; i < 2; i++) {
      const uploadRes = await app.request(`/api/files/${initData.fileId}/chunks/${i}`, {
        method: "POST",
        body: new Uint8Array(64 + 16).fill(0xaa),
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as ChunkUploadResponse;
      expect(uploaded.webhookIndex).toBe(0);
    }

    const postUrls = harness.calls.filter((c) => c.method === "POST").map((c) => c.url);
    expect(postUrls).toEqual([`${BYO_WEBHOOK}?wait=true`, `${BYO_WEBHOOK}?wait=true`]);

    // Pool cursor must not have advanced — next() should still return index 0
    expect(pool.next()).toEqual({ index: 0, url: WEBHOOK_A });

    // Public detail endpoint must not expose BYO or pool webhook URLs
    const detailRes = await app.request(`/api/files/${initData.fileId}`);
    const detailText = await detailRes.text();
    expect(detailText).not.toContain(BYO_WEBHOOK);
    expect(detailText).not.toContain("byo_private_token_999");
    expect(detailText).not.toContain("secret_token_");
  });

  it("handles HTTP 429 Retry-After header and JSON retry_after body cleanly and succeeds", async () => {
    const sleepCalls: number[] = [];
    const harness = createMockDiscordHarness({
      rateLimitPlan: [
        { status: 429, retryAfterHeader: "1.5" },
        { status: 429, retryAfterBody: 0.25 },
      ],
    });
    const discord = new DiscordClient({
      fetchImpl: harness.fetchImpl,
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const result = await discord.uploadChunk(WEBHOOK_A, new Uint8Array([1, 2, 3, 4]), "chunk0.enc");
    expect(result.messageId).toBe("msg_1");
    expect(sleepCalls).toEqual([1500, 250]);
    expect(harness.calls.filter((c) => c.method === "POST")).toHaveLength(3);
  });

  it("decodes hex ex timestamps with parseDiscordCdnExpiry and re-signs expired or invalidated cache", async () => {
    expect(
      parseDiscordCdnExpiry(
        "https://cdn.discordapp.com/attachments/1/2/file.enc?ex=66000000&is=65f00000&hm=abc"
      )
    ).toBe(0x66000000 * 1000);
    expect(parseDiscordCdnExpiry("https://cdn.discordapp.com/attachments/1/2/file.enc")).toBeNull();
    expect(parseDiscordCdnExpiry("https://cdn.discordapp.com/attachments/1/2/file.enc?ex=nothex")).toBeNull();
    expect(parseDiscordCdnExpiry("not a valid url")).toBeNull();

    // Case 1: Initial URL is fresh -> cache hit, then invalidate -> re-sign
    const db = createTestDb();
    const pool = new WebhookPool([WEBHOOK_A]);
    const harness = createMockDiscordHarness({ initialExpiryOffsetSec: 3600, refreshedExpiryOffsetSec: 7200 });
    const discord = new DiscordClient({ fetchImpl: harness.fetchImpl, sleepImpl: async () => {} });
    const app = createApp({ config: makeTestConfig([WEBHOOK_A]), db, pool, discord });

    const initRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "resign-test.bin",
        mimeType: "application/octet-stream",
        size: 32,
        chunkSize: 64,
        totalChunks: 1,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    const { fileId } = (await initRes.json()) as FileInitResponse;
    const payload = new Uint8Array(48);
    for (let i = 0; i < payload.length; i++) payload[i] = i;

    const uploadRes = await app.request(`/api/files/${fileId}/chunks/0`, {
      method: "POST",
      body: payload,
    });
    const uploaded = (await uploadRes.json()) as ChunkUploadResponse;

    // First fetch: cache hit
    const firstGet = await app.request(`/api/files/${fileId}/chunks/0`);
    expect(firstGet.status).toBe(200);
    expect(firstGet.headers.get("X-Resigned")).toBe("false");
    expect(firstGet.headers.get("X-Cache-Status")).toBe("hit");
    expect(firstGet.headers.get("X-Chunk-Index")).toBe("0");
    expect(firstGet.headers.get("Cache-Control")).toBe("no-store");
    expect(new Uint8Array(await firstGet.arrayBuffer())).toEqual(payload);

    // Invalidate cache -> must trigger GET /webhooks/.../messages/:messageId
    const invRes = await app.request(`/api/files/${fileId}/invalidate-cache`, { method: "POST" });
    expect(invRes.status).toBe(200);
    expect(await invRes.json()).toEqual({ fileId, cleared: 1 });

    const secondGet = await app.request(`/api/files/${fileId}/chunks/0`);
    expect(secondGet.status).toBe(200);
    expect(secondGet.headers.get("X-Resigned")).toBe("true");
    expect(secondGet.headers.get("X-Cache-Status")).toBe("refreshed");
    expect(new Uint8Array(await secondGet.arrayBuffer())).toEqual(payload);

    const resignCalls = harness.calls.filter(
      (c) => c.method === "GET" && c.url === `${WEBHOOK_A}/messages/${uploaded.messageId}`
    );
    expect(resignCalls).toHaveLength(1);

    // Case 2: Expired timestamp (within 60s buffer) triggers proactive re-sign
    db.updateChunkCdnUrl(
      fileId,
      0,
      `https://cdn.discordapp.com/attachments/1/2/old.enc?ex=${futureHexTimestampSeconds(30)}`,
      Date.now() + 30_000
    );
    const thirdGet = await app.request(`/api/files/${fileId}/chunks/0`);
    expect(thirdGet.status).toBe(200);
    expect(thirdGet.headers.get("X-Resigned")).toBe("true");
    expect(thirdGet.headers.get("X-Cache-Status")).toBe("refreshed");

    // Case 3: Reactive re-sign on upstream 404 even when cached URL looked fresh
    const harness404 = createMockDiscordHarness({
      initialExpiryOffsetSec: 3600,
      refreshedExpiryOffsetSec: 7200,
      failCdnOnceWithStatus: 404,
    });
    const db2 = createTestDb();
    const app2 = createApp({
      config: makeTestConfig([WEBHOOK_A]),
      db: db2,
      pool: new WebhookPool([WEBHOOK_A]),
      discord: new DiscordClient({ fetchImpl: harness404.fetchImpl, sleepImpl: async () => {} }),
    });

    const init2 = await app2.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "reactive.bin",
        mimeType: "application/octet-stream",
        size: 16,
        chunkSize: 64,
        totalChunks: 1,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    const { fileId: fileId2 } = (await init2.json()) as FileInitResponse;
    await app2.request(`/api/files/${fileId2}/chunks/0`, {
      method: "POST",
      body: payload,
    });

    const reactiveGet = await app2.request(`/api/files/${fileId2}/chunks/0`);
    expect(reactiveGet.status).toBe(200);
    expect(reactiveGet.headers.get("X-Resigned")).toBe("true");
    expect(reactiveGet.headers.get("X-Cache-Status")).toBe("refreshed");
    expect(new Uint8Array(await reactiveGet.arrayBuffer())).toEqual(payload);
  });

  it("enforces SSRF protection by rejecting non-Discord CDN hosts and unsafe URLs", async () => {
    expect(isAllowedDiscordCdnHost("https://cdn.discordapp.com/attachments/1/2/a.bin")).toBe(true);
    expect(isAllowedDiscordCdnHost("https://media.discordapp.net/attachments/1/2/a.bin")).toBe(true);

    const disallowed = [
      "http://cdn.discordapp.com/attachments/1/2/a.bin",
      "https://evil.example.com/attachments/1/2/a.bin",
      "https://cdn.discordapp.com.evil.com/attachments/1/2/a.bin",
      "https://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/secret",
      "https://user:pass@cdn.discordapp.com/attachments/1/2/a.bin",
      "https://cdn.discordapp.com:8443/attachments/1/2/a.bin",
      "file:///etc/passwd",
    ];

    for (const url of disallowed) {
      expect(isAllowedDiscordCdnHost(url)).toBe(false);
    }

    let fetchCalled = false;
    const discord = new DiscordClient({
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response("should not happen");
      },
    });

    await expect(discord.fetchCdnStream("https://169.254.169.254/latest/meta-data/")).rejects.toThrow(
      /Disallowed Discord CDN host/
    );
    expect(fetchCalled).toBe(false);

    // Also block redirects from an allowed CDN host to an attacker host
    const redirectDiscord = new DiscordClient({
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example.com/pwn" },
        }),
    });

    await expect(
      redirectDiscord.fetchCdnStream("https://cdn.discordapp.com/attachments/1/2/a.bin")
    ).rejects.toThrow(/Disallowed Discord CDN redirect host/);
  });

  it("never leaks webhook URLs/tokens in public API responses and stores zero encryption key columns in SQLite", async () => {
    const db = createTestDb();
    const webhookUrls = [WEBHOOK_A, WEBHOOK_B];
    const pool = new WebhookPool(webhookUrls);
    const harness = createMockDiscordHarness();
    const discord = new DiscordClient({ fetchImpl: harness.fetchImpl, sleepImpl: async () => {} });
    const app = createApp({ config: makeTestConfig(webhookUrls), db, pool, discord });

    // Verify DB schema contains zero encryption key columns
    const allColumns = [...db.getTableColumns("files"), ...db.getTableColumns("chunks")];
    for (const col of allColumns) {
      expect(col.toLowerCase()).not.toMatch(/key|secret|master|cipher_key|aes/);
    }

    const initRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "secret-check.txt",
        mimeType: "text/plain",
        size: 10,
        chunkSize: 64,
        totalChunks: 1,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "byo",
        webhookUrl: BYO_WEBHOOK,
      }),
    });
    const { fileId } = (await initRes.json()) as FileInitResponse;
    await app.request(`/api/files/${fileId}/chunks/0`, {
      method: "POST",
      body: new Uint8Array(26).fill(7),
    });

    const configRes = await app.request("/api/config");
    const configText = await configRes.text();
    const configJson = JSON.parse(configText) as PublicConfigResponse;
    expect(configJson.poolSize).toBe(2);
    expect(configJson.defaultChunkSizeBytes).toBe(1024);
    expect(configJson.maxChunkSizeBytes).toBe(MAX_CHUNK_SIZE_BYTES);

    const filesText = await (await app.request("/api/files")).text();
    const detailText = await (await app.request(`/api/files/${fileId}`)).text();
    const detailJson = JSON.parse(detailText) as FileDetailResponse;
    expect(detailJson.chunks[0]).toEqual({
      chunkIndex: 0,
      plaintextSize: 10,
      ciphertextSize: 26,
      webhookIndex: 0,
      hasCachedUrl: true,
    });

    const combined = `${configText}\n${filesText}\n${detailText}`;
    for (const forbidden of [
      WEBHOOK_A,
      WEBHOOK_B,
      BYO_WEBHOOK,
      "secret_token_alpha_111",
      "secret_token_beta_222",
      "byo_private_token_999",
      "byo_webhook_url",
      "webhook_url",
    ]) {
      expect(combined).not.toContain(forbidden);
    }

    // Verify redaction helper strips tokens
    expect(redactWebhookSecrets(`Failed calling ${WEBHOOK_A}`)).toBe(
      "Failed calling https://discord.com/api/webhooks/100000000000000001/[REDACTED]"
    );
  });

  it("deletes all Discord chunk messages and cascades DB rows on DELETE /api/files/:id", async () => {
    const db = createTestDb();
    const webhookUrls = [WEBHOOK_A, WEBHOOK_B];
    const pool = new WebhookPool(webhookUrls);
    const harness = createMockDiscordHarness();
    const discord = new DiscordClient({ fetchImpl: harness.fetchImpl, sleepImpl: async () => {} });
    const app = createApp({ config: makeTestConfig(webhookUrls), db, pool, discord });

    const initRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "delete-me.bin",
        mimeType: "application/octet-stream",
        size: 150,
        chunkSize: 64,
        totalChunks: 3,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    const { fileId } = (await initRes.json()) as FileInitResponse;

    const uploadedMsgIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const up = await app.request(`/api/files/${fileId}/chunks/${i}`, {
        method: "POST",
        body: new Uint8Array(32).fill(i + 1),
      });
      const data = (await up.json()) as ChunkUploadResponse;
      uploadedMsgIds.push(data.messageId);
    }

    const delRes = await app.request(`/api/files/${fileId}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    const delData = (await delRes.json()) as DeleteFileResponse;
    expect(delData).toEqual({
      fileId,
      deletedMessages: 3,
      failedMessages: 0,
    });

    const deleteCalls = harness.calls.filter((c) => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(3);
    expect(deleteCalls.map((c) => c.url)).toEqual([
      `${WEBHOOK_A}/messages/${uploadedMsgIds[0]}`,
      `${WEBHOOK_B}/messages/${uploadedMsgIds[1]}`,
      `${WEBHOOK_A}/messages/${uploadedMsgIds[2]}`,
    ]);

    expect(db.getFile(fileId)).toBeNull();
    expect(db.listChunks(fileId)).toEqual([]);
    expect((await app.request(`/api/files/${fileId}`)).status).toBe(404);
  });

  it("loads .env with process.env precedence, supports fallback DISCORD_WEBHOOK_URL, and validates webhook format", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-config-test-"));
    tempDirs.push(tmp);

    fs.writeFileSync(
      path.join(tmp, ".env"),
      [
        "# comment line",
        `DISCORD_WEBHOOK_URL=${WEBHOOK_A}`,
        "PORT=4000",
        "CHUNK_SIZE_BYTES=2097152",
      ].join("\n")
    );

    // Fallback to DISCORD_WEBHOOK_URL from .env
    const cfg1 = loadConfig({ cwd: tmp, env: {} });
    expect(cfg1.port).toBe(4000);
    expect(cfg1.chunkSizeBytes).toBe(2097152);
    expect(cfg1.webhookUrls).toEqual([WEBHOOK_A]);

    // process.env takes precedence over .env
    const cfg2 = loadConfig({
      cwd: tmp,
      env: {
        PORT: "5050",
        DISCORD_WEBHOOK_URLS: `${WEBHOOK_B}, ${WEBHOOK_C}`,
      },
    });
    expect(cfg2.port).toBe(5050);
    expect(cfg2.chunkSizeBytes).toBe(2097152);
    expect(cfg2.webhookUrls).toEqual([WEBHOOK_B, WEBHOOK_C]);

    // Defaults when neither .env nor env set
    const emptyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-config-empty-"));
    tempDirs.push(emptyTmp);
    const cfg3 = loadConfig({ cwd: emptyTmp, env: {} });
    expect(cfg3.port).toBe(3000);
    expect(cfg3.chunkSizeBytes).toBe(DEFAULT_CHUNK_SIZE_BYTES);
    expect(cfg3.dbPath).toBe("./data/vault.sqlite");
    expect(cfg3.webhookUrls).toEqual([]);

    // Strict webhook validation rejects invalid URLs and redacts errors
    expect(validateWebhookUrl(WEBHOOK_A)).toBe(true);
    expect(validateWebhookUrl("https://evil.com/api/webhooks/123/abc")).toBe(false);
    expect(validateWebhookUrl("http://discord.com/api/webhooks/123/abc")).toBe(false);
    expect(() =>
      loadConfig({
        cwd: emptyTmp,
        env: { DISCORD_WEBHOOK_URLS: "https://evil.com/api/webhooks/123/secret_token" },
      })
    ).toThrow(/Invalid Discord webhook URL/);
  });

  it("serves /sw-stream/* as 404 JSON, /sw.js with Service-Worker-Allowed, and SPA fallback for /view/:id", async () => {
    const tmpStatic = fs.mkdtempSync(path.join(os.tmpdir(), "dv-static-test-"));
    tempDirs.push(tmpStatic);
    fs.writeFileSync(path.join(tmpStatic, "index.html"), "<!doctype html><html><body>DiscordVault SPA</body></html>");
    fs.writeFileSync(path.join(tmpStatic, "sw.js"), "// mock service worker");

    const db = createTestDb();
    const app = createApp({
      config: makeTestConfig([WEBHOOK_A]),
      db,
      pool: new WebhookPool([WEBHOOK_A]),
      discord: new DiscordClient({ fetchImpl: createMockDiscordHarness().fetchImpl }),
      staticDir: tmpStatic,
    });

    const swStreamRes = await app.request("/sw-stream/file-123");
    expect(swStreamRes.status).toBe(404);
    expect(await swStreamRes.json()).toEqual({ error: "Service Worker required for decrypted streaming" });

    const swRes = await app.request("/sw.js");
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get("Service-Worker-Allowed")).toBe("/");
    expect(swRes.headers.get("Cache-Control")).toBe("no-cache");
    expect(await swRes.text()).toContain("mock service worker");

    const viewRes = await app.request("/view/some-file-id");
    expect(viewRes.status).toBe(200);
    expect(await viewRes.text()).toContain("DiscordVault SPA");

    const healthRes = await app.request("/api/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });
  });

  it("enforces MIME validation, bounded body streaming (413), and upload state guards", async () => {
    const harness = createMockDiscordHarness();
    const db = createTestDb();
    const app = createApp({
      config: makeTestConfig([WEBHOOK_A]),
      db,
      pool: new WebhookPool([WEBHOOK_A]),
      discord: new DiscordClient({ fetchImpl: harness.fetchImpl }),
    });

    // Reject CRLF / malformed MIME types
    const badMimeRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "bad.bin",
        mimeType: "text/html\r\nX-Injected: 1",
        size: 16,
        chunkSize: 64,
        totalChunks: 1,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    expect(badMimeRes.status).toBe(400);

    // Reject oversized /api/files/init body (> 64 KiB)
    const hugeInitRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "huge.bin",
        padding: "A".repeat(70 * 1024),
      }),
    });
    expect(hugeInitRes.status).toBe(413);

    // Create valid small-chunk file (chunkSize = 64 => max ciphertext = 80 bytes)
    const initRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "bounded.bin",
        mimeType: "video/webm",
        size: 64,
        chunkSize: 64,
        totalChunks: 1,
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    expect(initRes.status).toBe(201);
    const { fileId } = (await initRes.json()) as { fileId: string };

    // Stream an oversized body WITHOUT Content-Length header to prove bounded reader aborts with 413
    let chunksSent = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent >= 10) {
          controller.close();
          return;
        }
        chunksSent++;
        controller.enqueue(new Uint8Array(32)); // 32 * 3 = 96 > 80 bytes
      },
    });
    const oversizedReq = new Request(`http://localhost/api/files/${fileId}/chunks/0`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit);
    const oversizedRes = await app.request(oversizedReq);
    expect(oversizedRes.status).toBe(413);
    expect(chunksSent).toBeLessThan(10); // Stream was aborted early without reading all chunks

    // Reject payload shorter than 16-byte GCM tag
    const shortRes = await app.request(`/api/files/${fileId}/chunks/0`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(8),
    });
    expect(shortRes.status).toBe(400);

    // Upload valid chunk and complete, then reject subsequent chunk overwrite (409)
    const validRes = await app.request(`/api/files/${fileId}/chunks/0`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(80),
    });
    expect(validRes.status).toBe(201);

    const completeRes = await app.request(`/api/files/${fileId}/complete`, { method: "POST" });
    expect(completeRes.status).toBe(200);

    const overwriteRes = await app.request(`/api/files/${fileId}/chunks/0`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(80),
    });
    expect(overwriteRes.status).toBe(409);
  });

  it("supports standard-server 9.5 MiB max defaults, random chunk mode, and plaintext size reconciliation on /complete", async () => {
    const harness = createMockDiscordHarness();
    const db = createTestDb();
    const defaultCfg: ServerConfig = {
      port: 0,
      host: "127.0.0.1",
      chunkSizeBytes: DEFAULT_CHUNK_SIZE_BYTES,
      minChunkSizeBytes: DEFAULT_MIN_CHUNK_SIZE_BYTES,
      maxChunkSizeBytes: MAX_CHUNK_SIZE_BYTES,
      dbPath: ":memory:",
      webhookUrls: [WEBHOOK_A],
    };
    const app = createApp({
      config: defaultCfg,
      db,
      pool: new WebhookPool([WEBHOOK_A]),
      discord: new DiscordClient({ fetchImpl: harness.fetchImpl }),
    });

    const cfgRes = await app.request("/api/config");
    expect(cfgRes.status).toBe(200);
    const publicCfg = (await cfgRes.json()) as PublicConfigResponse;
    expect(publicCfg.defaultChunkSizeBytes).toBe(9_961_472);
    expect(publicCfg.maxChunkSizeBytes).toBe(9_961_472);
    expect(publicCfg.defaultMinChunkSizeBytes).toBe(2_097_152);
    expect(publicCfg.defaultRandomizeChunks).toBe(true);

    // Initialize random-chunk upload (total 150 bytes split unevenly across 3 chunks: 40 + 75 + 35)
    const initRes = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "variable.bin",
        mimeType: "application/octet-stream",
        size: 150,
        chunkSize: 100, // max ceiling
        totalChunks: 3,
        chunkMode: "random",
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    expect(initRes.status).toBe(201);
    const { fileId } = (await initRes.json()) as FileInitResponse;

    const sizes = [40, 75, 35];
    for (let i = 0; i < sizes.length; i++) {
      const res = await app.request(`/api/files/${fileId}/chunks/${i}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(sizes[i]! + 16),
      });
      expect(res.status).toBe(201);
    }

    const completeRes = await app.request(`/api/files/${fileId}/complete`, { method: "POST" });
    expect(completeRes.status).toBe(200);

    const detailRes = await app.request(`/api/files/${fileId}`);
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as FileDetailResponse;
    expect(detail.chunks.map((c) => c.plaintextSize)).toEqual([40, 75, 35]);

    // Verify /complete rejects mismatched total plaintext sum
    const mismatchInit = await app.request("/api/files/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "mismatch.bin",
        mimeType: "application/octet-stream",
        size: 150,
        chunkSize: 100,
        totalChunks: 2,
        chunkMode: "random",
        noncePrefix: encodeBase64Url(generateNoncePrefix()),
        webhookMode: "pool",
      }),
    });
    expect(mismatchInit.status).toBe(201);
    const { fileId: badId } = (await mismatchInit.json()) as FileInitResponse;

    await app.request(`/api/files/${badId}/chunks/0`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(50 + 16),
    });
    await app.request(`/api/files/${badId}/chunks/1`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(50 + 16), // sum=100 != 150
    });
    const badComplete = await app.request(`/api/files/${badId}/complete`, { method: "POST" });
    expect(badComplete.status).toBe(400);
  });
});
