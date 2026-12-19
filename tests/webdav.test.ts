import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import type { ServerConfig } from "../src/server/config.js";
import { parseMasterKey } from "../src/server/crypto.js";
import { VaultDb } from "../src/server/db.js";
import { DiscordClient } from "../src/server/discord.js";

const TEST_MASTER_KEY_HEX = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const TEST_WEBHOOK = "https://discord.com/api/webhooks/500000000000000001/WEBDAV_TEST_WEBHOOK_TOKEN";

function createOfflineMockDiscord(): DiscordClient {
  let seq = 1;
  const messages = new Map<string, { filename: string; bytes: Buffer; deleted: boolean }>();
  const cdnToMsg = new Map<string, string>();

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.startsWith("https://cdn.discordapp.com/")) {
      const id = cdnToMsg.get(url);
      const msg = id ? messages.get(id) : undefined;
      if (!msg || msg.deleted) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(new Uint8Array(msg.bytes), { status: 200 });
    }

    const msgMatch = /\/messages\/([^/?]+)$/.exec(url);
    if (msgMatch) {
      const id = decodeURIComponent(msgMatch[1]!);
      const msg = messages.get(id);
      if (method === "DELETE") {
        if (msg) msg.deleted = true;
        return new Response(null, { status: 204 });
      }
      if (method === "GET") {
        if (!msg || msg.deleted) return new Response("Not Found", { status: 404 });
        const ex = Math.floor(Date.now() / 1000 + 86_400).toString(16);
        const cdnUrl = `https://cdn.discordapp.com/attachments/1/${id}/${encodeURIComponent(msg.filename)}?ex=${ex}`;
        cdnToMsg.set(cdnUrl, id);
        return new Response(JSON.stringify({ id, attachments: [{ url: cdnUrl }] }), { status: 200 });
      }
    }

    if (method === "POST" && url.includes("/api/webhooks/")) {
      const form = init?.body as FormData;
      const entry = form.get("files[0]");
      if (!(entry instanceof Blob)) {
        return new Response("Missing file", { status: 400 });
      }
      const bytes = Buffer.from(await entry.arrayBuffer());
      const filename = entry instanceof File ? entry.name : "chunk.enc";
      const id = `dav_msg_${seq++}`;
      const ex = Math.floor(Date.now() / 1000 + 86_400).toString(16);
      const cdnUrl = `https://cdn.discordapp.com/attachments/1/${id}/${encodeURIComponent(filename)}?ex=${ex}`;
      messages.set(id, { filename, bytes, deleted: false });
      cdnToMsg.set(cdnUrl, id);
      return new Response(JSON.stringify({ id, attachments: [{ url: cdnUrl }] }), { status: 200 });
    }

    throw new Error(`Unexpected offline fetch in WebDAV test: ${method} ${url}`);
  };

  return new DiscordClient({ fetchImpl, sleepImpl: async () => {} });
}

class CookieJar {
  private cookies = new Map<string, string>();
  capture(res: Response): void {
    const rawList =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];
    for (const raw of rawList) {
      const first = raw.split(";")[0] ?? "";
      const idx = first.indexOf("=");
      if (idx > 0) {
        this.cookies.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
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

function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

interface DavHarness {
  db: VaultDb;
  app: ReturnType<typeof createApp>["app"];
  api: (
    jar: CookieJar | null,
    method: string,
    urlPath: string,
    opts?: { json?: unknown; body?: BodyInit | null; headers?: Record<string, string> }
  ) => Promise<Response>;
  dav: (
    method: string,
    urlPath: string,
    opts?: { auth?: string; headers?: Record<string, string>; body?: BodyInit | null }
  ) => Promise<Response>;
  close: () => void;
}

const active: DavHarness[] = [];

function createDavHarness(overrides: Partial<ServerConfig> = {}): DavHarness {
  const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
  const config: ServerConfig = {
    port: 0,
    host: "127.0.0.1",
    chunkSizeBytes: 8_192,
    minChunkSizeBytes: 2_048,
    maxChunkSizeBytes: 9_961_472,
    dbPath: ":memory:",
    masterKey,
    webhookUrls: [TEST_WEBHOOK],
    defaultQuotaBytes: 120_000,
    sessionTtlDays: 7,
    trashRetentionDays: 30,
    orphanUploadHours: 6,
    cleanupIntervalMs: 0,
    cookieSecure: "false",
    adminUsername: null,
    adminPassword: null,
    ...overrides,
  };

  const db = new VaultDb(":memory:", masterKey, { defaultQuotaBytes: config.defaultQuotaBytes });
  const discord = createOfflineMockDiscord();
  const { app, cleanup } = createApp({ config, db, discord });

  const api: DavHarness["api"] = async (jar, method, urlPath, opts = {}) => {
    const headers = new Headers(opts.headers);
    const ck = jar?.header();
    if (ck) headers.set("Cookie", ck);
    let body: BodyInit | null | undefined = opts.body;
    if (opts.json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(opts.json);
    }
    const init: RequestInit & { duplex?: "half" } = { method, headers };
    if (body !== undefined && body !== null) {
      init.body = body;
      if (body instanceof ReadableStream) init.duplex = "half";
    }
    const res = await app.fetch(new Request(`http://127.0.0.1${urlPath}`, init));
    jar?.capture(res);
    return res;
  };

  const dav: DavHarness["dav"] = async (method, urlPath, opts = {}) => {
    const headers = new Headers(opts.headers);
    if (opts.auth) headers.set("Authorization", opts.auth);
    const init: RequestInit & { duplex?: "half" } = { method, headers };
    if (opts.body !== undefined && opts.body !== null) {
      init.body = opts.body;
      if (opts.body instanceof ReadableStream) init.duplex = "half";
    }
    return app.fetch(new Request(`http://127.0.0.1${urlPath}`, init));
  };

  const harness: DavHarness = {
    db,
    app,
    api,
    dav,
    close: () => {
      cleanup.stop();
      db.close();
    },
  };
  active.push(harness);
  return harness;
}

afterEach(() => {
  while (active.length > 0) {
    active.pop()!.close();
  }
});

async function setupUserWithAppPasswords(
  h: DavHarness,
  adminJar: CookieJar | null,
  username: string,
  password: string,
  quotaBytes?: number
) {
  const jar = new CookieJar();
  if (!adminJar) {
    const res = await h.api(jar, "POST", "/api/auth/setup", { json: { username, password } });
    expect(res.status).toBe(201);
  } else {
    const res = await h.api(adminJar, "POST", "/api/admin/users", {
      json: { username, password, role: "member", quotaBytes },
    });
    expect(res.status).toBe(201);
    const loginRes = await h.api(jar, "POST", "/api/auth/login", { json: { username, password } });
    expect(loginRes.status).toBe(200);
  }

  const writeTokRes = await h.api(jar, "POST", "/api/account/webdav-passwords", {
    json: { label: "WriteClient", scope: "write" },
  });
  expect(writeTokRes.status).toBe(201);
  const writeSecret = ((await writeTokRes.json()) as { secret: string }).secret;

  const readTokRes = await h.api(jar, "POST", "/api/account/webdav-passwords", {
    json: { label: "ReadClient", scope: "read" },
  });
  expect(readTokRes.status).toBe(201);
  const readSecret = ((await readTokRes.json()) as { secret: string }).secret;

  return {
    jar,
    writeAuth: basicAuth(username, writeSecret),
    readAuth: basicAuth(username, readSecret),
  };
}

describe("WebDAV Authentication, Scopes & OPTIONS", () => {
  it("enforces Basic Auth with App Passwords, rejects main password, enforces read-scope restrictions, and advertises DAV 1, 2", async () => {
    const h = createDavHarness();
    const { writeAuth, readAuth } = await setupUserWithAppPasswords(h, null, "alice", "MainAccountPass123!");

    // Unauthenticated -> 401 + WWW-Authenticate: Basic
    const unauth = await h.dav("PROPFIND", "/dav/");
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("Basic");

    // Main account password MUST be rejected (App Password required!)
    const mainPwAttempt = await h.dav("PROPFIND", "/dav/", {
      auth: basicAuth("alice", "MainAccountPass123!"),
    });
    expect(mainPwAttempt.status).toBe(401);

    // OPTIONS returns DAV: 1, 2 and all WebDAV methods
    const optRes = await h.dav("OPTIONS", "/dav/", { auth: writeAuth });
    expect(optRes.status).toBe(200);
    expect(optRes.headers.get("dav")).toBe("1, 2");
    const allow = optRes.headers.get("allow") ?? "";
    for (const m of [
      "OPTIONS",
      "GET",
      "HEAD",
      "PUT",
      "DELETE",
      "PROPFIND",
      "PROPPATCH",
      "MKCOL",
      "COPY",
      "MOVE",
      "LOCK",
      "UNLOCK",
    ]) {
      expect(allow).toContain(m);
    }

    // Seed a file with write token so read-scope can read it
    expect(
      (await h.dav("PUT", "/dav/readme.txt", { auth: writeAuth, body: Buffer.from("hello dav") })).status
    ).toBe(201);

    // Read-scope allows PROPFIND, GET, HEAD
    expect((await h.dav("PROPFIND", "/dav/", { auth: readAuth, headers: { Depth: "1" } })).status).toBe(207);
    const readGet = await h.dav("GET", "/dav/readme.txt", { auth: readAuth });
    expect(readGet.status).toBe(200);
    expect(await readGet.text()).toBe("hello dav");
    expect((await h.dav("HEAD", "/dav/readme.txt", { auth: readAuth })).status).toBe(200);

    // Read-scope gets 403 on PUT, MKCOL, DELETE, MOVE, COPY, LOCK, PROPPATCH
    expect(
      (await h.dav("PUT", "/dav/new.txt", { auth: readAuth, body: Buffer.from("x") })).status
    ).toBe(403);
    expect((await h.dav("MKCOL", "/dav/newdir", { auth: readAuth })).status).toBe(403);
    expect((await h.dav("DELETE", "/dav/readme.txt", { auth: readAuth })).status).toBe(403);
    expect(
      (
        await h.dav("MOVE", "/dav/readme.txt", {
          auth: readAuth,
          headers: { Destination: "/dav/moved.txt" },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await h.dav("COPY", "/dav/readme.txt", {
          auth: readAuth,
          headers: { Destination: "/dav/copied.txt" },
        })
      ).status
    ).toBe(403);
    expect((await h.dav("LOCK", "/dav/readme.txt", { auth: readAuth })).status).toBe(403);
    expect((await h.dav("PROPPATCH", "/dav/readme.txt", { auth: readAuth })).status).toBe(403);
  });
});

describe("WebDAV Class 1 Operations (PROPFIND, MKCOL, PUT, GET/Range, MOVE, COPY, DELETE)", () => {
  it("handles PROPFIND Depth 0/1/infinity with XML escaping & percent-encoding, MKCOL error codes, streaming PUT, Range 206/416, MOVE/COPY Overwrite, and DELETE to trash", async () => {
    const h = createDavHarness({ chunkSizeBytes: 8_192, minChunkSizeBytes: 2_048, defaultQuotaBytes: 50_000 });
    const { jar: aliceJar, writeAuth } = await setupUserWithAppPasswords(h, null, "alice", "AlicePass123!");

    // MKCOL: 201 create, 405 duplicate, 409 missing parent, 415 non-empty body
    expect((await h.dav("MKCOL", "/dav/Docs", { auth: writeAuth })).status).toBe(201);
    expect((await h.dav("MKCOL", "/dav/Docs", { auth: writeAuth })).status).toBe(405);
    expect((await h.dav("MKCOL", "/dav/NoParent/Sub", { auth: writeAuth })).status).toBe(409);
    expect(
      (
        await h.dav("MKCOL", "/dav/WithBody", {
          auth: writeAuth,
          headers: { "Content-Length": "4" },
          body: "body",
        })
      ).status
    ).toBe(415);

    // PUT: 0-byte (201), overwrite (204), missing parent (409)
    const zeroPut = await h.dav("PUT", "/dav/Docs/zero.txt", {
      auth: writeAuth,
      body: new Uint8Array(0),
      headers: { "Content-Length": "0" },
    });
    expect(zeroPut.status).toBe(201);

    const overwritePut = await h.dav("PUT", "/dav/Docs/zero.txt", {
      auth: writeAuth,
      body: Buffer.from("updated content"),
    });
    expect(overwritePut.status).toBe(204);

    expect(
      (await h.dav("PUT", "/dav/MissingDir/file.txt", { auth: writeAuth, body: Buffer.from("x") })).status
    ).toBe(409);

    // Special filename with spaces and '&' -> verify XML escaping and percent-encoded href in PROPFIND
    const specialName = "Report & Notes 2026.txt";
    const encodedSpecialPath = `/dav/Docs/${encodeURIComponent(specialName)}`;
    expect(
      (await h.dav("PUT", encodedSpecialPath, { auth: writeAuth, body: Buffer.from("special") })).status
    ).toBe(201);

    // PROPFIND Depth: infinity -> 403
    expect(
      (await h.dav("PROPFIND", "/dav/Docs/", { auth: writeAuth, headers: { Depth: "infinity" } })).status
    ).toBe(403);

    // PROPFIND Depth: 0 returns only Docs itself
    const pf0 = await h.dav("PROPFIND", "/dav/Docs/", { auth: writeAuth, headers: { Depth: "0" } });
    expect(pf0.status).toBe(207);
    const pf0Xml = await pf0.text();
    expect(pf0Xml).toContain("<D:href>/dav/Docs/</D:href>");
    expect(pf0Xml).not.toContain("zero.txt");

    // PROPFIND Depth: 1 lists children with properly escaped XML & percent-encoded href
    const pf1 = await h.dav("PROPFIND", "/dav/Docs/", { auth: writeAuth, headers: { Depth: "1" } });
    expect(pf1.status).toBe(207);
    const pf1Xml = await pf1.text();
    expect(pf1Xml).toContain("<D:displayname>Report &amp; Notes 2026.txt</D:displayname>");
    expect(pf1Xml).toContain("<D:href>/dav/Docs/Report%20%26%20Notes%202026.txt</D:href>");

    // Multi-chunk randomized streaming PUT WITHOUT Content-Length
    const streamPayload = crypto.randomBytes(22_000);
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(streamPayload.subarray(0, 7_000));
        controller.enqueue(streamPayload.subarray(7_000, 15_000));
        controller.enqueue(streamPayload.subarray(15_000));
        controller.close();
      },
    });
    const streamPut = await h.dav("PUT", "/dav/Docs/streamed.bin", {
      auth: writeAuth,
      body: chunkedStream,
    });
    expect(streamPut.status).toBe(201);

    // GET full + HEAD + Range 206 + Range 416
    const getFull = await h.dav("GET", "/dav/Docs/streamed.bin", { auth: writeAuth });
    expect(getFull.status).toBe(200);
    expect(Buffer.from(await getFull.arrayBuffer()).equals(streamPayload)).toBe(true);

    const headRes = await h.dav("HEAD", "/dav/Docs/streamed.bin", { auth: writeAuth });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(streamPayload.byteLength));

    const getRange = await h.dav("GET", "/dav/Docs/streamed.bin", {
      auth: writeAuth,
      headers: { Range: "bytes=3000-12999" },
    });
    expect(getRange.status).toBe(206);
    expect(getRange.headers.get("content-range")).toBe(`bytes 3000-12999/${streamPayload.byteLength}`);
    expect(Buffer.from(await getRange.arrayBuffer()).equals(streamPayload.subarray(3000, 13000))).toBe(true);

    const badRange = await h.dav("GET", "/dav/Docs/streamed.bin", {
      auth: writeAuth,
      headers: { Range: "bytes=999999-" },
    });
    expect(badRange.status).toBe(416);

    // PUT exceeding quota (50,000 B) -> 507
    const overQuota = await h.dav("PUT", "/dav/Docs/huge.bin", {
      auth: writeAuth,
      body: crypto.randomBytes(40_000),
      headers: { "Content-Length": "40000" },
    });
    expect(overQuota.status).toBe(507);

    // MOVE & COPY with Overwrite: F (412) and Overwrite: T (204)
    expect((await h.dav("MKCOL", "/dav/Archive", { auth: writeAuth })).status).toBe(201);

    const copyNew = await h.dav("COPY", "/dav/Docs/zero.txt", {
      auth: writeAuth,
      headers: { Destination: "http://127.0.0.1/dav/Archive/copied.txt" },
    });
    expect(copyNew.status).toBe(201);

    // COPY onto existing destination with Overwrite: F -> 412
    const copyNoOverwrite = await h.dav("COPY", encodedSpecialPath, {
      auth: writeAuth,
      headers: { Destination: "/dav/Archive/copied.txt", Overwrite: "F" },
    });
    expect(copyNoOverwrite.status).toBe(412);

    // COPY onto existing destination with Overwrite: T -> 204
    const copyOverwrite = await h.dav("COPY", encodedSpecialPath, {
      auth: writeAuth,
      headers: { Destination: "/dav/Archive/copied.txt", Overwrite: "T" },
    });
    expect(copyOverwrite.status).toBe(204);
    expect(await (await h.dav("GET", "/dav/Archive/copied.txt", { auth: writeAuth })).text()).toBe("special");

    // MOVE rename + cross-folder move with Overwrite: F -> 412 and Overwrite: T -> 204
    const moveNoOverwrite = await h.dav("MOVE", "/dav/Docs/zero.txt", {
      auth: writeAuth,
      headers: { Destination: "/dav/Archive/copied.txt", Overwrite: "F" },
    });
    expect(moveNoOverwrite.status).toBe(412);

    const moveOverwrite = await h.dav("MOVE", "/dav/Docs/zero.txt", {
      auth: writeAuth,
      headers: { Destination: "/dav/Archive/copied.txt", Overwrite: "T" },
    });
    expect(moveOverwrite.status).toBe(204);
    expect((await h.dav("GET", "/dav/Docs/zero.txt", { auth: writeAuth })).status).toBe(404);
    expect(await (await h.dav("GET", "/dav/Archive/copied.txt", { auth: writeAuth })).text()).toBe(
      "updated content"
    );

    // DELETE moves item to user's Trash (204), visible in /api/nodes/trash
    const delRes = await h.dav("DELETE", "/dav/Archive/copied.txt", { auth: writeAuth });
    expect(delRes.status).toBe(204);
    expect((await h.dav("GET", "/dav/Archive/copied.txt", { auth: writeAuth })).status).toBe(404);

    const trashRes = await h.api(aliceJar, "GET", "/api/nodes/trash");
    expect(trashRes.status).toBe(200);
    const trashBody = (await trashRes.json()) as { nodes: Array<{ name: string }> };
    expect(trashBody.nodes.some((n) => n.name === "copied.txt")).toBe(true);
  });
});

describe("WebDAV Class 2 Locking (LOCK / UNLOCK / PROPPATCH)", () => {
  it("supports exclusive LOCK, 423 Locked without If token, writing with matching If token, lock refresh, UNLOCK, and PROPPATCH 207", async () => {
    const h = createDavHarness();
    const { writeAuth } = await setupUserWithAppPasswords(h, null, "alice", "AlicePass123!");

    expect(
      (await h.dav("PUT", "/dav/doc.txt", { auth: writeAuth, body: Buffer.from("v1") })).status
    ).toBe(201);

    // Acquire exclusive lock
    const lockRes = await h.dav("LOCK", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { Timeout: "Second-600", Depth: "0" },
      body: `<?xml version="1.0" encoding="utf-8"?>
        <D:lockinfo xmlns:D="DAV:">
          <D:lockscope><D:exclusive/></D:lockscope>
          <D:locktype><D:write/></D:locktype>
          <D:owner><D:href>alice@macbook</D:href></D:owner>
        </D:lockinfo>`,
    });
    expect(lockRes.status).toBe(200);
    const lockTokenHeader = lockRes.headers.get("lock-token") ?? "";
    expect(lockTokenHeader).toMatch(/^<opaquelocktoken:.+>$/);
    const lockXml = await lockRes.text();
    expect(lockXml).toContain("opaquelocktoken:");

    // Writing without If header -> 423 Locked
    expect(
      (await h.dav("PUT", "/dav/doc.txt", { auth: writeAuth, body: Buffer.from("v2-blocked") })).status
    ).toBe(423);
    expect((await h.dav("DELETE", "/dav/doc.txt", { auth: writeAuth })).status).toBe(423);

    // Second LOCK without If header -> 423 Locked
    expect((await h.dav("LOCK", "/dav/doc.txt", { auth: writeAuth })).status).toBe(423);

    // Writing with matching If: (<token>) succeeds
    const putWithLock = await h.dav("PUT", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { If: `(${lockTokenHeader})` },
      body: Buffer.from("v2-locked-ok"),
    });
    expect(putWithLock.status).toBe(204);

    // Refresh lock via LOCK with If: (<token>)
    const refreshRes = await h.dav("LOCK", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { If: `(${lockTokenHeader})`, Timeout: "Second-1200" },
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.headers.get("lock-token")).toBe(lockTokenHeader);

    // PROPPATCH without If token on locked resource -> 423 Locked
    const ppBlocked = await h.dav("PROPPATCH", "/dav/doc.txt", {
      auth: writeAuth,
      body: `<?xml version="1.0" encoding="utf-8"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="http://example.com/ns/"><D:set><D:prop><Z:author>Alice</Z:author></D:prop></D:set></D:propertyupdate>`,
    });
    expect(ppBlocked.status).toBe(423);

    // PROPPATCH with matching If token persists custom dead properties and returns 207
    const ppRes = await h.dav("PROPPATCH", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { If: `(${lockTokenHeader})` },
      body: `<?xml version="1.0" encoding="utf-8"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="http://example.com/ns/"><D:set><D:prop><Z:author>Alice</Z:author><Z:tag>draft</Z:tag></D:prop></D:set></D:propertyupdate>`,
    });
    expect(ppRes.status).toBe(207);
    expect(await ppRes.text()).toContain("<D:href>/dav/doc.txt</D:href>");

    // Selective PROPFIND returns persisted dead properties + 404 propstat for missing properties
    const pfSelect = await h.dav("PROPFIND", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { Depth: "0" },
      body: `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:Z="http://example.com/ns/"><D:prop><D:displayname/><Z:author/><Z:missing/></D:prop></D:propfind>`,
    });
    expect(pfSelect.status).toBe(207);
    const pfSelectXml = await pfSelect.text();
    expect(pfSelectXml).toContain("<D:displayname>doc.txt</D:displayname>");
    expect(pfSelectXml).toContain("Alice");
    expect(pfSelectXml).toContain("404 Not Found");

    // Atomic PROPPATCH failure: attempting to modify protected live prop <D:getetag> rejects entire update (403 + 424)
    const ppAtomicFail = await h.dav("PROPPATCH", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { If: `(${lockTokenHeader})` },
      body: `<?xml version="1.0" encoding="utf-8"?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="http://example.com/ns/"><D:set><D:prop><Z:tag>should-not-commit</Z:tag><D:getetag>forged</D:getetag></D:prop></D:set></D:propertyupdate>`,
    });
    expect(ppAtomicFail.status).toBe(207);
    const ppFailXml = await ppAtomicFail.text();
    expect(ppFailXml).toContain("403 Forbidden");
    expect(ppFailXml).toContain("424 Failed Dependency");
    // Verify <Z:tag> remained "draft" (atomic rollback!)
    const pfVerify = await h.dav("PROPFIND", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { Depth: "0" },
      body: `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:Z="http://example.com/ns/"><D:prop><Z:tag/></D:prop></D:propfind>`,
    });
    const pfVerifyXml = await pfVerify.text();
    expect(pfVerifyXml).toContain("draft");
    expect(pfVerifyXml).not.toContain("should-not-commit");

    // Refresh & UNLOCK against wrong path must fail (412 / 409)
    const wrongRefresh = await h.dav("LOCK", "/dav/other.txt", {
      auth: writeAuth,
      headers: { If: `(${lockTokenHeader})` },
    });
    expect(wrongRefresh.status).toBe(412);
    const wrongUnlock = await h.dav("UNLOCK", "/dav/other.txt", {
      auth: writeAuth,
      headers: { "Lock-Token": lockTokenHeader },
    });
    expect(wrongUnlock.status).toBe(409);

    // UNLOCK returns 204 and allows subsequent PUT without If header
    const unlockRes = await h.dav("UNLOCK", "/dav/doc.txt", {
      auth: writeAuth,
      headers: { "Lock-Token": lockTokenHeader },
    });
    expect(unlockRes.status).toBe(204);

    const putAfterUnlock = await h.dav("PUT", "/dav/doc.txt", {
      auth: writeAuth,
      body: Buffer.from("v3-unlocked"),
    });
    expect(putAfterUnlock.status).toBe(204);
    expect(await (await h.dav("GET", "/dav/doc.txt", { auth: writeAuth })).text()).toBe("v3-unlocked");
  });
});

describe("WebDAV /dav/_Shared/ Virtual Namespace", () => {
  it("lists _Shared at root, disambiguates duplicate names, enforces read vs write shares, updates owner tree, and blocks mutations directly on _Shared", async () => {
    const h = createDavHarness();
    const { jar: adminJar } = await setupUserWithAppPasswords(h, null, "admin", "AdminPass123!");
    const { jar: owner1Jar } = await setupUserWithAppPasswords(h, adminJar, "owner1", "Owner1Pass123!");
    const { jar: owner2Jar } = await setupUserWithAppPasswords(h, adminJar, "owner2", "Owner2Pass123!");
    const { writeAuth: guestWriteAuth } = await setupUserWithAppPasswords(
      h,
      adminJar,
      "guest",
      "GuestPass123!"
    );

    // owner1 & owner2 both create a file named "Notes.txt" and share read-only with guest -> must disambiguate!
    const o1Notes = (
      (await (
        await h.api(owner1Jar, "POST", "/api/nodes/upload?name=Notes.txt", {
          body: Buffer.from("owner1-notes-content-0123456789"),
        })
      ).json()) as { node: { id: string } }
    ).node;
    const o2Notes = (
      (await (
        await h.api(owner2Jar, "POST", "/api/nodes/upload?name=Notes.txt", {
          body: Buffer.from("owner2-notes-content-9876543210"),
        })
      ).json()) as { node: { id: string } }
    ).node;

    // owner1 also creates a folder "Collab" and shares it with WRITE permission to guest
    const collabFolder = (
      (await (await h.api(owner1Jar, "POST", "/api/nodes/folder", { json: { name: "Collab" } })).json()) as {
        node: { id: string };
      }
    ).node;

    expect(
      (
        await h.api(owner1Jar, "POST", "/api/shares/internal", {
          json: { nodeId: o1Notes.id, username: "guest", permission: "read" },
        })
      ).status
    ).toBe(201);
    expect(
      (
        await h.api(owner2Jar, "POST", "/api/shares/internal", {
          json: { nodeId: o2Notes.id, username: "guest", permission: "read" },
        })
      ).status
    ).toBe(201);
    expect(
      (
        await h.api(owner1Jar, "POST", "/api/shares/internal", {
          json: { nodeId: collabFolder.id, username: "guest", permission: "write" },
        })
      ).status
    ).toBe(201);

    // 1. _Shared appears in root PROPFIND Depth 1
    const rootPf = await h.dav("PROPFIND", "/dav/", { auth: guestWriteAuth, headers: { Depth: "1" } });
    expect(rootPf.status).toBe(207);
    expect(await rootPf.text()).toContain("<D:href>/dav/_Shared/</D:href>");

    // 2. PROPFIND /dav/_Shared/ lists disambiguated Notes.txt items and Collab folder
    const sharedPf = await h.dav("PROPFIND", "/dav/_Shared/", {
      auth: guestWriteAuth,
      headers: { Depth: "1" },
    });
    expect(sharedPf.status).toBe(207);
    const sharedXml = await sharedPf.text();
    expect(sharedXml).toContain("<D:displayname>Notes.txt (owner1)</D:displayname>");
    expect(sharedXml).toContain("<D:displayname>Notes.txt (owner2)</D:displayname>");
    expect(sharedXml).toContain("<D:displayname>Collab</D:displayname>");

    // 3. Reading shared file (GET & Range) works; writing/deleting on read share returns 403
    const o1Path = `/dav/_Shared/${encodeURIComponent("Notes.txt (owner1)")}`;
    const o2Path = `/dav/_Shared/${encodeURIComponent("Notes.txt (owner2)")}`;

    const getO1 = await h.dav("GET", o1Path, { auth: guestWriteAuth });
    expect(getO1.status).toBe(200);
    expect(await getO1.text()).toBe("owner1-notes-content-0123456789");

    const rangeO2 = await h.dav("GET", o2Path, {
      auth: guestWriteAuth,
      headers: { Range: "bytes=0-11" },
    });
    expect(rangeO2.status).toBe(206);
    expect(await rangeO2.text()).toBe("owner2-notes");

    expect(
      (await h.dav("PUT", o1Path, { auth: guestWriteAuth, body: Buffer.from("hacked") })).status
    ).toBe(403);
    expect((await h.dav("DELETE", o1Path, { auth: guestWriteAuth })).status).toBe(403);

    // 4. Attempting PUT / MKCOL / DELETE directly on /dav/_Shared returns 403
    expect(
      (await h.dav("PUT", "/dav/_Shared/direct.txt", { auth: guestWriteAuth, body: Buffer.from("no") }))
        .status
    ).toBe(403);
    expect((await h.dav("MKCOL", "/dav/_Shared/NewDir", { auth: guestWriteAuth })).status).toBe(403);
    expect((await h.dav("DELETE", "/dav/_Shared", { auth: guestWriteAuth })).status).toBe(403);
    expect((await h.dav("DELETE", "/dav/_Shared/Collab", { auth: guestWriteAuth })).status).toBe(403);

    // 5. PUT, MKCOL, MOVE, DELETE inside write-shared folder works & updates owner1's tree!
    expect((await h.dav("MKCOL", "/dav/_Shared/Collab/Drafts", { auth: guestWriteAuth })).status).toBe(201);
    expect(
      (
        await h.dav("PUT", "/dav/_Shared/Collab/Drafts/plan.txt", {
          auth: guestWriteAuth,
          body: Buffer.from("guest contribution"),
        })
      ).status
    ).toBe(201);

    // MOVE plan.txt -> final.txt inside shared folder
    expect(
      (
        await h.dav("MOVE", "/dav/_Shared/Collab/Drafts/plan.txt", {
          auth: guestWriteAuth,
          headers: { Destination: "/dav/_Shared/Collab/final.txt" },
        })
      ).status
    ).toBe(201);

    // Verify owner1 sees "Drafts" and "final.txt" in their own drive API!
    const ownerListRes = await h.api(owner1Jar, "GET", `/api/nodes?parentId=${collabFolder.id}`);
    expect(ownerListRes.status).toBe(200);
    const ownerList = (await ownerListRes.json()) as {
      nodes: Array<{ id: string; name: string; type: string }>;
    };
    expect(ownerList.nodes.some((n) => n.name === "Drafts" && n.type === "folder")).toBe(true);
    const finalFile = ownerList.nodes.find((n) => n.name === "final.txt")!;
    expect(finalFile).toBeDefined();

    const ownerDl = await h.api(owner1Jar, "GET", `/api/nodes/${finalFile.id}/content`);
    expect(ownerDl.status).toBe(200);
    expect(await ownerDl.text()).toBe("guest contribution");

    // DELETE inside write-shared folder succeeds (204) and moves it to owner1's trash
    expect((await h.dav("DELETE", "/dav/_Shared/Collab/final.txt", { auth: guestWriteAuth })).status).toBe(
      204
    );
    expect((await h.dav("GET", "/dav/_Shared/Collab/final.txt", { auth: guestWriteAuth })).status).toBe(404);
  });

  it("handles direct-shared file PUT without overwriting guest's personal root file, and enforces cross-principal & ancestor locks", async () => {
    const h = createDavHarness();
    const { jar: ownerJar, writeAuth: ownerWriteAuth } = await setupUserWithAppPasswords(
      h,
      null,
      "owner",
      "OwnerPass123!"
    );
    const { jar: guestJar, writeAuth: guestWriteAuth } = await setupUserWithAppPasswords(
      h,
      ownerJar,
      "guest",
      "GuestPass123!"
    );

    // Owner has a root-level file "shared.txt" AND a nested file "nested.txt" inside an unshared folder "PrivateDir"
    const upRoot = await h.api(ownerJar, "POST", "/api/nodes/upload?name=shared.txt", {
      body: Buffer.from("owner-root-v1"),
    });
    const ownerSharedRoot = ((await upRoot.json()) as { node: { id: string } }).node;

    const privFolderRes = await h.api(ownerJar, "POST", "/api/nodes/folder", {
      json: { name: "PrivateDir" },
    });
    const privFolder = ((await privFolderRes.json()) as { node: { id: string } }).node;
    const upNested = await h.api(
      ownerJar,
      "POST",
      `/api/nodes/upload?parentId=${privFolder.id}&name=nested.txt`,
      { body: Buffer.from("owner-nested-v1") }
    );
    const ownerNestedFile = ((await upNested.json()) as { node: { id: string } }).node;

    // Guest ALSO has their own personal file named "shared.txt" at their own root!
    const guestPersonalUp = await h.api(guestJar, "POST", "/api/nodes/upload?name=shared.txt", {
      body: Buffer.from("guest-personal-untouched"),
    });
    const guestPersonal = ((await guestPersonalUp.json()) as { node: { id: string } }).node;

    // Owner directly shares BOTH files with guest with write permission
    expect(
      (
        await h.api(ownerJar, "POST", "/api/shares/internal", {
          json: { nodeId: ownerSharedRoot.id, username: "guest", permission: "write" },
        })
      ).status
    ).toBe(201);
    expect(
      (
        await h.api(ownerJar, "POST", "/api/shares/internal", {
          json: { nodeId: ownerNestedFile.id, username: "guest", permission: "write" },
        })
      ).status
    ).toBe(201);

    // Guest overwrites BOTH directly-shared files via WebDAV PUT
    expect(
      (
        await h.dav("PUT", "/dav/_Shared/shared.txt", {
          auth: guestWriteAuth,
          body: Buffer.from("owner-root-v2-by-guest"),
        })
      ).status
    ).toBe(204);
    expect(
      (
        await h.dav("PUT", "/dav/_Shared/nested.txt", {
          auth: guestWriteAuth,
          body: Buffer.from("owner-nested-v2-by-guest"),
        })
      ).status
    ).toBe(204);

    // Owner's files were updated in place (same IDs!), and Guest's personal root file is completely UNTOUCHED!
    expect(
      await (await h.api(ownerJar, "GET", `/api/nodes/${ownerSharedRoot.id}/content`)).text()
    ).toBe("owner-root-v2-by-guest");
    expect(
      await (await h.api(ownerJar, "GET", `/api/nodes/${ownerNestedFile.id}/content`)).text()
    ).toBe("owner-nested-v2-by-guest");
    expect(
      await (await h.api(guestJar, "GET", `/api/nodes/${guestPersonal.id}/content`)).text()
    ).toBe("guest-personal-untouched");

    // Cross-principal & ancestor lock enforcement:
    // Owner shares a folder "LockDir" (write) and locks it with Depth: infinity
    const lockDirRes = await h.api(ownerJar, "POST", "/api/nodes/folder", {
      json: { name: "LockDir" },
    });
    const lockDir = ((await lockDirRes.json()) as { node: { id: string } }).node;
    await h.api(ownerJar, "POST", "/api/shares/internal", {
      json: { nodeId: lockDir.id, username: "guest", permission: "write" },
    });

    const lockFolderRes = await h.dav("LOCK", "/dav/LockDir", {
      auth: ownerWriteAuth,
      headers: { Depth: "infinity" },
      body: `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>`,
    });
    expect(lockFolderRes.status).toBe(200);
    const folderLockToken = lockFolderRes.headers.get("lock-token")!;

    // Guest is blocked (423 Locked) from PUT or MKCOL inside locked ancestor folder!
    expect(
      (
        await h.dav("PUT", "/dav/_Shared/LockDir/child.txt", {
          auth: guestWriteAuth,
          body: Buffer.from("blocked"),
        })
      ).status
    ).toBe(423);
    expect(
      (await h.dav("MKCOL", "/dav/_Shared/LockDir/SubDir", { auth: guestWriteAuth })).status
    ).toBe(423);

    // Guest cannot UNLOCK owner's lock (403 Forbidden)
    expect(
      (
        await h.dav("UNLOCK", "/dav/_Shared/LockDir", {
          auth: guestWriteAuth,
          headers: { "Lock-Token": folderLockToken },
        })
      ).status
    ).toBe(403);

    // Owner unlocks -> Guest can now write!
    expect(
      (
        await h.dav("UNLOCK", "/dav/LockDir", {
          auth: ownerWriteAuth,
          headers: { "Lock-Token": folderLockToken },
        })
      ).status
    ).toBe(204);
    expect(
      (
        await h.dav("PUT", "/dav/_Shared/LockDir/child.txt", {
          auth: guestWriteAuth,
          body: Buffer.from("allowed-after-unlock"),
        })
      ).status
    ).toBe(201);
  });

  it("blocks guest from using/refreshing owner's lock token, enforces descendant locks on COPY, migrates pending COPY locks, preserves nested XML namespaces, and disambiguates literal vs generated _Shared names", async () => {
    const h = createDavHarness();
    const { jar: aliceJar, writeAuth: aliceAuth } = await setupUserWithAppPasswords(
      h,
      null,
      "alice",
      "AlicePass123!"
    );
    const { jar: bobJar } = await setupUserWithAppPasswords(h, aliceJar, "bob", "BobPass123!");
    const { writeAuth: guestAuth } = await setupUserWithAppPasswords(
      h,
      aliceJar,
      "guest",
      "GuestPass123!"
    );

    // 1. Guest learns owner's lock token from PROPFIND, tries to refresh & PUT with it -> BLOCKED!
    const lockedFileUp = await h.api(aliceJar, "POST", "/api/nodes/upload?name=locked.txt", {
      body: Buffer.from("owner-locked-v1"),
    });
    const lockedFile = ((await lockedFileUp.json()) as { node: { id: string } }).node;
    await h.api(aliceJar, "POST", "/api/shares/internal", {
      json: { nodeId: lockedFile.id, username: "guest", permission: "write" },
    });

    const ownerLockRes = await h.dav("LOCK", "/dav/locked.txt", {
      auth: aliceAuth,
      body: `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>`,
    });
    expect(ownerLockRes.status).toBe(200);
    const ownerToken = ownerLockRes.headers.get("lock-token")!;

    // Guest tries to refresh owner's lock -> 403 Forbidden
    expect(
      (
        await h.dav("LOCK", "/dav/_Shared/locked.txt", {
          auth: guestAuth,
          headers: { If: `(${ownerToken})` },
        })
      ).status
    ).toBe(403);
    // Guest tries to PUT using owner's lock token -> 423 Locked
    expect(
      (
        await h.dav("PUT", "/dav/_Shared/locked.txt", {
          auth: guestAuth,
          headers: { If: `(${ownerToken})` },
          body: Buffer.from("guest-hijack"),
        })
      ).status
    ).toBe(423);

    // 2. COPY overwriting a folder containing a locked child without token -> 423 Locked
    expect((await h.dav("MKCOL", "/dav/SrcCol", { auth: aliceAuth })).status).toBe(201);
    expect((await h.dav("MKCOL", "/dav/DstCol", { auth: aliceAuth })).status).toBe(201);
    expect(
      (await h.dav("PUT", "/dav/DstCol/protected.txt", { auth: aliceAuth, body: Buffer.from("safe") })).status
    ).toBe(201);
    const childLock = await h.dav("LOCK", "/dav/DstCol/protected.txt", {
      auth: aliceAuth,
      body: `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>`,
    });
    expect(childLock.status).toBe(200);

    const copyOverLockedChild = await h.dav("COPY", "/dav/SrcCol", {
      auth: aliceAuth,
      headers: { Destination: "/dav/DstCol", Overwrite: "T" },
    });
    expect(copyOverLockedChild.status).toBe(423);
    expect(
      await (await h.dav("GET", "/dav/DstCol/protected.txt", { auth: aliceAuth })).text()
    ).toBe("safe");

    // 3. Pending null-resource lock migrated when COPY creates the destination
    expect(
      (await h.dav("PUT", "/dav/orig.txt", { auth: aliceAuth, body: Buffer.from("orig-body") })).status
    ).toBe(201);
    const pendingLockRes = await h.dav("LOCK", "/dav/copied-locked.txt", {
      auth: aliceAuth,
      body: `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>`,
    });
    expect(pendingLockRes.status).toBe(200);
    const pendingToken = pendingLockRes.headers.get("lock-token")!;

    expect(
      (
        await h.dav("COPY", "/dav/orig.txt", {
          auth: aliceAuth,
          headers: { Destination: "/dav/copied-locked.txt", If: `(${pendingToken})` },
        })
      ).status
    ).toBe(201);
    // Subsequent DELETE without token must be blocked (423) because pending lock migrated to node:<id>!
    expect((await h.dav("DELETE", "/dav/copied-locked.txt", { auth: aliceAuth })).status).toBe(423);

    // 4. Nested namespaced dead property preserves xmlns:Z in PROPFIND XML
    const nsPatch = await h.dav("PROPPATCH", "/dav/orig.txt", {
      auth: aliceAuth,
      body: `<?xml version="1.0" encoding="utf-8"?>
        <D:propertyupdate xmlns:D="DAV:" xmlns:A="http://a.example/" xmlns:Z="http://z.example/">
          <D:set><D:prop><A:meta><Z:inner>nested-val</Z:inner></A:meta></D:prop></D:set>
        </D:propertyupdate>`,
    });
    expect(nsPatch.status).toBe(207);
    const nsPropfind = await h.dav("PROPFIND", "/dav/orig.txt", {
      auth: aliceAuth,
      headers: { Depth: "0" },
      body: `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:A="http://a.example/"><D:prop><A:meta/></D:prop></D:propfind>`,
    });
    expect(nsPropfind.status).toBe(207);
    const nsXml = await nsPropfind.text();
    expect(nsXml).toContain('xmlns:Z="http://z.example/"');
    expect(nsXml).toContain("<Z:inner>nested-val</Z:inner>");

    // 5. _Shared collision-free disambiguation across alice/x, bob/x, and literal alice/"x (alice)"
    const ax = ((await (await h.api(aliceJar, "POST", "/api/nodes/upload?name=x", { body: Buffer.from("ALICE_X") })).json()) as { node: { id: string } }).node;
    const axLit = ((await (await h.api(aliceJar, "POST", `/api/nodes/upload?name=${encodeURIComponent("x (alice)")}`, { body: Buffer.from("ALICE_LITERAL") })).json()) as { node: { id: string } }).node;
    const bx = ((await (await h.api(bobJar, "POST", "/api/nodes/upload?name=x", { body: Buffer.from("BOB_X") })).json()) as { node: { id: string } }).node;

    await h.api(aliceJar, "POST", "/api/shares/internal", { json: { nodeId: ax.id, username: "guest", permission: "read" } });
    await h.api(aliceJar, "POST", "/api/shares/internal", { json: { nodeId: axLit.id, username: "guest", permission: "read" } });
    await h.api(bobJar, "POST", "/api/shares/internal", { json: { nodeId: bx.id, username: "guest", permission: "read" } });

    const sharedPf = await h.dav("PROPFIND", "/dav/_Shared/", { auth: guestAuth, headers: { Depth: "1" } });
    expect(sharedPf.status).toBe(207);
    const sharedXml = await sharedPf.text();
    const hrefs = Array.from(sharedXml.matchAll(/<D:href>([^<]+)<\/D:href>/g))
      .map((m) => m[1]!)
      .filter((href) => href.startsWith("/dav/_Shared/") && href !== "/dav/_Shared/" && href !== "/dav/_Shared/locked.txt");

    // All 3 hrefs must be strictly unique and resolve to all 3 distinct payloads!
    expect(new Set(hrefs).size).toBe(3);
    const contents = new Set<string>();
    for (const href of hrefs) {
      const r = await h.dav("GET", href, { auth: guestAuth });
      expect(r.status).toBe(200);
      contents.add(await r.text());
    }
    expect(contents).toEqual(new Set(["ALICE_X", "ALICE_LITERAL", "BOB_X"]));

    // 6. Pending descendant lock inside DstCol2 blocks parent COPY overwrite (423)!
    expect((await h.dav("MKCOL", "/dav/DstCol2", { auth: aliceAuth })).status).toBe(201);
    const pendDescLock = await h.dav("LOCK", "/dav/DstCol2/future-child.txt", {
      auth: aliceAuth,
      body: `<?xml version="1.0" encoding="utf-8"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>`,
    });
    expect(pendDescLock.status).toBe(200);
    expect(
      (
        await h.dav("COPY", "/dav/SrcCol", {
          auth: aliceAuth,
          headers: { Destination: "/dav/DstCol2", Overwrite: "T" },
        })
      ).status
    ).toBe(423);

    // 7. Nested namespace rebinding + XML comment & quoted '>' / fake xmlns inside another attribute value
    const rebindPatch = await h.dav("PROPPATCH", "/dav/orig.txt", {
      auth: aliceAuth,
      body: `<?xml version="1.0" encoding="utf-8"?>
        <!-- <D:propertyupdate xmlns:D="DAV:" xmlns:A="urn:wrong-comment" xmlns:Z="urn:wrong-comment"> -->
        <D:propertyupdate xmlns:D="DAV:" xmlns:A="http://a.example/" data-hint="a > b xmlns:A='urn:wrong'" xmlns:Z="urn:one">
          <D:set><D:prop><A:rebind><Z:first/><Z:second xmlns:Z="urn:two"/></A:rebind></D:prop></D:set>
        </D:propertyupdate>`,
    });
    expect(rebindPatch.status).toBe(207);
    const rebindPf = await h.dav("PROPFIND", "/dav/orig.txt", {
      auth: aliceAuth,
      headers: { Depth: "0" },
      body: `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:A="http://a.example/"><D:prop><A:rebind/></D:prop></D:propfind>`,
    });
    const rebindXml = await rebindPf.text();
    expect(rebindXml).toContain('xmlns:Z="urn:one"');
    expect(rebindXml).toContain('<Z:first/><Z:second xmlns:Z="urn:two"/>');

    // 8. Reserving owner, shortened UUID, AND full UUID literal names in _Shared still yields strictly distinct hrefs!
    const axShortName = `x (alice-${ax.id.slice(0, 8)})`;
    const axFullName = `x (alice-${ax.id})`;
    const axRes1 = ((await (await h.api(aliceJar, "POST", `/api/nodes/upload?name=${encodeURIComponent(axShortName)}`, { body: Buffer.from("RES_SHORT") })).json()) as { node: { id: string } }).node;
    const axRes2 = ((await (await h.api(aliceJar, "POST", `/api/nodes/upload?name=${encodeURIComponent(axFullName)}`, { body: Buffer.from("RES_FULL") })).json()) as { node: { id: string } }).node;
    await h.api(aliceJar, "POST", "/api/shares/internal", { json: { nodeId: axRes1.id, username: "guest", permission: "read" } });
    await h.api(aliceJar, "POST", "/api/shares/internal", { json: { nodeId: axRes2.id, username: "guest", permission: "read" } });

    const sharedPf2 = await h.dav("PROPFIND", "/dav/_Shared/", { auth: guestAuth, headers: { Depth: "1" } });
    const sharedXml2 = await sharedPf2.text();
    const hrefs2 = Array.from(sharedXml2.matchAll(/<D:href>([^<]+)<\/D:href>/g))
      .map((m) => m[1]!)
      .filter((href) => href.startsWith("/dav/_Shared/") && href !== "/dav/_Shared/" && href !== "/dav/_Shared/locked.txt");
    expect(hrefs2).toHaveLength(5);
    expect(new Set(hrefs2).size).toBe(5);
  });
});
