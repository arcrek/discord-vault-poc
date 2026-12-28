import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CreateS3AccessKeyResponse,
  S3AccessKeyDto,
  S3ConfigInfo,
} from "../src/shared/types.js";
import { createApp } from "../src/server/app.js";
import type { ServerConfig } from "../src/server/config.js";
import { parseMasterKey } from "../src/server/crypto.js";
import { VaultDb } from "../src/server/db.js";
import { DiscordClient } from "../src/server/discord.js";

const TEST_MASTER_KEY_HEX =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_WEBHOOK =
  "https://discord.com/api/webhooks/700000000000000001/S3_GATEWAY_TEST_WEBHOOK_TOKEN";

interface MockMessage {
  filename: string;
  bytes: Buffer;
  deleted: boolean;
}

interface MockDiscordHandle {
  client: DiscordClient;
  messages: Map<string, MockMessage>;
  liveMessageCount: () => number;
}

function createOfflineMockDiscord(): MockDiscordHandle {
  let seq = 1;
  const messages = new Map<string, MockMessage>();
  const cdnToMsg = new Map<string, string>();

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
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
        return new Response(
          JSON.stringify({ id, attachments: [{ url: cdnUrl }] }),
          { status: 200 }
        );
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
      const id = `s3_msg_${seq++}`;
      const ex = Math.floor(Date.now() / 1000 + 86_400).toString(16);
      const cdnUrl = `https://cdn.discordapp.com/attachments/1/${id}/${encodeURIComponent(filename)}?ex=${ex}`;
      messages.set(id, { filename, bytes, deleted: false });
      cdnToMsg.set(cdnUrl, id);
      return new Response(
        JSON.stringify({ id, attachments: [{ url: cdnUrl }] }),
        { status: 200 }
      );
    }

    throw new Error(`Unexpected offline fetch in S3 test: ${method} ${url}`);
  };

  return {
    client: new DiscordClient({ fetchImpl, sleepImpl: async () => {} }),
    messages,
    liveMessageCount: () => {
      let count = 0;
      for (const m of messages.values()) {
        if (!m.deleted) count++;
      }
      return count;
    },
  };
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

function sha256(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function md5Hex(buf: Uint8Array): string {
  return crypto.createHash("md5").update(buf).digest("hex");
}

function md5Base64(buf: Uint8Array): string {
  return crypto.createHash("md5").update(buf).digest("base64");
}

async function bodyToBuffer(body: unknown): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  if (typeof (body as { transformToByteArray?: () => Promise<Uint8Array> }).transformToByteArray === "function") {
    const bytes = await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
    return Buffer.from(bytes);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

interface S3TestHarness {
  baseUrl: string;
  s3Endpoint: string;
  region: string;
  db: VaultDb;
  mockDiscord: MockDiscordHandle;
  app: ReturnType<typeof createApp>["app"];
  cleanup: ReturnType<typeof createApp>["cleanup"];
  api: (
    jar: CookieJar | null,
    method: string,
    urlPath: string,
    opts?: { json?: unknown; body?: BodyInit | null; headers?: Record<string, string> }
  ) => Promise<Response>;
  createS3Client: (
    creds: { accessKeyId: string; secretAccessKey: string },
    opts?: { endpoint?: string; region?: string; customHost?: string }
  ) => S3Client;
  close: () => Promise<void>;
}

const activeHarnesses: S3TestHarness[] = [];

async function createS3Harness(options?: {
  configOverrides?: Partial<ServerConfig>;
  s3MinPartSizeBytes?: number;
}): Promise<S3TestHarness> {
  const masterKey = parseMasterKey(TEST_MASTER_KEY_HEX);
  const config: ServerConfig = {
    port: 0,
    host: "127.0.0.1",
    chunkSizeBytes: 256 * 1024, // 256 KiB for fast multi-chunk testing
    minChunkSizeBytes: 128 * 1024,
    maxChunkSizeBytes: 9_961_472,
    uploadMaxConcurrentChunks: 4,
    dbPath: ":memory:",
    masterKey,
    webhookUrls: [TEST_WEBHOOK],
    defaultQuotaBytes: 64 * 1024 * 1024, // 64 MiB
    sessionTtlDays: 7,
    trashRetentionDays: 30,
    orphanUploadHours: 6,
    cleanupIntervalMs: 0,
    cookieSecure: "false",
    adminUsername: null,
    adminPassword: null,
    s3Host: null,
    s3Region: "us-east-1",
    s3PathPrefix: "/s3",
    ...options?.configOverrides,
  };

  const db = new VaultDb(":memory:", masterKey, {
    defaultQuotaBytes: config.defaultQuotaBytes,
  });
  const mockDiscord = createOfflineMockDiscord();
  const created = createApp({
    config,
    db,
    discord: mockDiscord.client,
    s3MinPartSizeBytes: options?.s3MinPartSizeBytes,
  });

  const server = serve({
    fetch: created.app.fetch,
    port: 0,
    hostname: "127.0.0.1",
  });

  await new Promise<void>((resolve) => {
    if (server.listening) {
      resolve();
    } else {
      server.once("listening", () => resolve());
    }
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const prefix = config.s3PathPrefix ?? "";
  const s3Endpoint = `${baseUrl}${prefix}`;
  const region = config.s3Region ?? "us-east-1";

  const clients: S3Client[] = [];

  const api: S3TestHarness["api"] = async (jar, method, urlPath, opts = {}) => {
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
    const res = await fetch(`${baseUrl}${urlPath}`, init);
    jar?.capture(res);
    return res;
  };

  const createS3Client: S3TestHarness["createS3Client"] = (creds, opts = {}) => {
    const client = new S3Client({
      endpoint: opts.endpoint ?? s3Endpoint,
      region: opts.region ?? region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
      },
      // Avoid hanging retries on deterministic 4xx/5xx error assertions
      maxAttempts: 1,
    });
    if (opts.customHost) {
      const targetHost = opts.customHost;
      client.middlewareStack.add(
        (next) => async (args) => {
          const req = args.request as { headers?: Record<string, string> };
          if (req.headers) {
            req.headers["host"] = targetHost;
          }
          return next(args);
        },
        { step: "build", name: "overrideHostHeader", priority: "low" }
      );
    }
    clients.push(client);
    return client;
  };

  const harness: S3TestHarness = {
    baseUrl,
    s3Endpoint,
    region,
    db,
    mockDiscord,
    app: created.app,
    cleanup: created.cleanup,
    api,
    createS3Client,
    close: async () => {
      for (const c of clients) {
        c.destroy();
      }
      created.cleanup.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
          server.closeAllConnections();
        }
      });
      db.close();
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function setupAdminAndKey(
  h: S3TestHarness,
  opts?: {
    username?: string;
    scope?: "read" | "write";
    allowedBuckets?: string[] | null;
    label?: string;
  }
) {
  const jar = new CookieJar();
  const username = opts?.username ?? "alice";
  const setupRes = await h.api(jar, "POST", "/api/auth/setup", {
    json: { username, password: "StrongPassword123!" },
  });
  expect(setupRes.status).toBe(201);

  const keyRes = await h.api(jar, "POST", "/api/account/s3-keys", {
    json: {
      label: opts?.label ?? "Primary Key",
      scope: opts?.scope ?? "write",
      allowedBuckets: opts?.allowedBuckets ?? null,
    },
  });
  expect(keyRes.status).toBe(201);
  const created = (await keyRes.json()) as CreateS3AccessKeyResponse;
  return { jar, created };
}

async function expectS3Error(
  promise: Promise<unknown>,
  expectedStatus: number,
  expectedCode?: string
): Promise<S3ServiceException> {
  try {
    await promise;
    throw new Error(`Expected S3 error (${expectedStatus} ${expectedCode ?? ""}) but succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(S3ServiceException);
    const s3Err = err as S3ServiceException;
    expect(s3Err.$metadata.httpStatusCode).toBe(expectedStatus);
    if (expectedCode) {
      expect(s3Err.name).toBe(expectedCode);
    }
    return s3Err;
  }
}

describe("S3 Access Key Management REST API", () => {
  it("handles /api/account/s3-config and full CRUD for /api/account/s3-keys with validation, audit safety, and immediate revocation", async () => {
    const h = await createS3Harness({
      configOverrides: {
        s3Host: "s3.data.datnd.io.vn",
        s3Region: "ap-southeast-1",
        s3PathPrefix: "/s3",
      },
    });

    // Unauthenticated rejected
    expect((await h.api(null, "GET", "/api/account/s3-config")).status).toBe(401);
    expect((await h.api(null, "GET", "/api/account/s3-keys")).status).toBe(401);

    const jar = new CookieJar();
    expect(
      (await h.api(jar, "POST", "/api/auth/setup", {
        json: { username: "alice", password: "StrongPassword123!" },
      })).status
    ).toBe(201);

    // Config endpoint
    const cfgRes = await h.api(jar, "GET", "/api/account/s3-config");
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as S3ConfigInfo;
    expect(cfg).toEqual({
      enabled: true,
      host: "s3.data.datnd.io.vn",
      region: "ap-southeast-1",
      pathPrefix: "/s3",
    });

    // Validation errors
    expect(
      (await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "   ", scope: "write" },
      })).status
    ).toBe(400);
    expect(
      (await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "x".repeat(121), scope: "write" },
      })).status
    ).toBe(400);
    expect(
      (await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "BadScope", scope: "admin" },
      })).status
    ).toBe(400);
    expect(
      (await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "EmptyBuckets", scope: "write", allowedBuckets: [] },
      })).status
    ).toBe(400);
    expect(
      (await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "InvalidBucket", scope: "write", allowedBuckets: ["UPPER_CASE"] },
      })).status
    ).toBe(400);
    expect(
      (await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "DupBuckets", scope: "write", allowedBuckets: ["backups", "backups"] },
      })).status
    ).toBe(400);

    // Create key
    const createRes = await h.api(jar, "POST", "/api/account/s3-keys", {
      json: { label: "  CI Runner  ", scope: "write", allowedBuckets: ["backups"] },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateS3AccessKeyResponse;
    expect(created.accessKey.label).toBe("CI Runner");
    expect(created.accessKey.scope).toBe("write");
    expect(created.accessKey.allowedBuckets).toEqual(["backups"]);
    expect(created.accessKey.accessKeyId.startsWith("DVAK")).toBe(true);
    expect(created.secretAccessKey.length).toBeGreaterThanOrEqual(32);

    // List never returns secret
    const listRes = await h.api(jar, "GET", "/api/account/s3-keys");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { accessKeys: S3AccessKeyDto[] };
    expect(listBody.accessKeys).toHaveLength(1);
    expect(JSON.stringify(listBody)).not.toContain(created.secretAccessKey);

    // Patch key
    const patchRes = await h.api(jar, "PATCH", `/api/account/s3-keys/${created.accessKey.id}`, {
      json: { label: "Updated Runner", scope: "read", allowedBuckets: null },
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { accessKey: S3AccessKeyDto };
    expect(patched.accessKey.label).toBe("Updated Runner");
    expect(patched.accessKey.scope).toBe("read");
    expect(patched.accessKey.allowedBuckets).toBeNull();

    // Patch unknown -> 404
    expect(
      (await h.api(jar, "PATCH", "/api/account/s3-keys/nonexistent-id", {
        json: { label: "Nope" },
      })).status
    ).toBe(404);

    // Verify S3 auth works before revoke (updates lastUsedAt)
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });
    const lb = await s3.send(new ListBucketsCommand({}));
    expect(lb.Buckets ?? []).toEqual([]);

    // Confirm lastUsedAt populated
    const afterUseList = (await (await h.api(jar, "GET", "/api/account/s3-keys")).json()) as {
      accessKeys: S3AccessKeyDto[];
    };
    expect(afterUseList.accessKeys[0]!.lastUsedAt).not.toBeNull();

    // Revoke key
    const delRes = await h.api(jar, "DELETE", `/api/account/s3-keys/${created.accessKey.id}`);
    expect(delRes.status).toBe(200);
    expect((await delRes.json()) as { ok: boolean }).toEqual({ ok: true });

    // Second delete -> 404
    expect((await h.api(jar, "DELETE", `/api/account/s3-keys/${created.accessKey.id}`)).status).toBe(
      404
    );

    // S3 auth fails immediately after revoke
    await expectS3Error(s3.send(new ListBucketsCommand({})), 403, "InvalidAccessKeyId");

    // Audit logs recorded and NEVER leak secret
    const logs = h.db.listAuditLogs(50);
    const actions = logs.map((l) => l.action);
    expect(actions).toContain("s3_key.create");
    expect(actions).toContain("s3_key.update");
    expect(actions).toContain("s3_key.revoke");
    expect(JSON.stringify(logs)).not.toContain(created.secretAccessKey);
  });
});

describe("S3 Bucket Lifecycle & Drive Visibility Rules", () => {
  it("supports CreateBucket, ListBuckets, HeadBucket, DeleteBucket, BucketNotEmpty, and hides root loose files & non-S3 Drive folders", async () => {
    const h = await createS3Harness();
    const { jar, created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    // Create Drive items that are NOT valid S3 buckets:
    // 1. Folder with spaces/uppercase
    expect(
      (await h.api(jar, "POST", "/api/nodes/folder", {
        json: { parentId: null, name: "My Photos 2026" },
      })).status
    ).toBe(201);
    // 2. Folder too short (2 chars)
    expect(
      (await h.api(jar, "POST", "/api/nodes/folder", {
        json: { parentId: null, name: "ab" },
      })).status
    ).toBe(201);
    // 3. Loose root file (even with valid bucket-looking name)
    expect(
      (await h.api(jar, "POST", "/api/nodes/upload?name=loose-root-file", {
        body: "loose content",
        headers: { "Content-Type": "text/plain" },
      })).status
    ).toBe(201);

    // Initially ListBuckets is empty
    const initialList = await s3.send(new ListBucketsCommand({}));
    expect(initialList.Buckets ?? []).toEqual([]);

    // Invalid bucket name -> 400 InvalidBucketName
    await expectS3Error(
      s3.send(new CreateBucketCommand({ Bucket: "Bad_Bucket!" })),
      400,
      "InvalidBucketName"
    );

    // Create valid buckets
    await s3.send(new CreateBucketCommand({ Bucket: "alpha-bucket" }));
    await s3.send(new CreateBucketCommand({ Bucket: "beta-bucket" }));

    // Duplicate CreateBucket -> 409 BucketAlreadyOwnedByYou
    await expectS3Error(
      s3.send(new CreateBucketCommand({ Bucket: "alpha-bucket" })),
      409,
      "BucketAlreadyOwnedByYou"
    );

    // ListBuckets returns only valid top-level S3 folders sorted lexicographically
    const listRes = await s3.send(new ListBucketsCommand({}));
    expect((listRes.Buckets ?? []).map((b) => b.Name)).toEqual([
      "alpha-bucket",
      "beta-bucket",
    ]);

    // HeadBucket succeeds for existing bucket, 404 for missing or loose file / invalid folder
    const headOk = await s3.send(new HeadBucketCommand({ Bucket: "alpha-bucket" }));
    expect(headOk.$metadata.httpStatusCode).toBe(200);
    await expectS3Error(s3.send(new HeadBucketCommand({ Bucket: "missing-bucket" })), 404);
    await expectS3Error(s3.send(new HeadBucketCommand({ Bucket: "loose-root-file" })), 404);

    // Put object into alpha-bucket -> DeleteBucket must fail with 409 BucketNotEmpty
    await s3.send(
      new PutObjectCommand({
        Bucket: "alpha-bucket",
        Key: "keep.txt",
        Body: Buffer.from("still here"),
      })
    );
    await expectS3Error(
      s3.send(new DeleteBucketCommand({ Bucket: "alpha-bucket" })),
      409,
      "BucketNotEmpty"
    );

    // Delete object then delete bucket succeeds
    await s3.send(new DeleteObjectCommand({ Bucket: "alpha-bucket", Key: "keep.txt" }));
    await s3.send(new DeleteBucketCommand({ Bucket: "alpha-bucket" }));

    const afterDelete = await s3.send(new ListBucketsCommand({}));
    expect((afterDelete.Buckets ?? []).map((b) => b.Name)).toEqual(["beta-bucket"]);
  });
});

describe("S3 Object Operations (Put, Head, Get, Range, Conditionals, Content-MD5, UTF-8, Overwrite)", () => {
  it("handles small, 0-byte, multi-chunk, UTF-8/special keys, overwrite, Range 206, conditionals, Content-MD5, and response overrides", async () => {
    const h = await createS3Harness();
    const { created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "media-store" }));

    // 1. 0-byte object
    const emptyPut = await s3.send(
      new PutObjectCommand({
        Bucket: "media-store",
        Key: "empty.txt",
        Body: Buffer.alloc(0),
        ContentType: "text/plain",
      })
    );
    expect(emptyPut.ETag).toBe(`"${md5Hex(Buffer.alloc(0))}"`);
    const emptyGet = await s3.send(new GetObjectCommand({ Bucket: "media-store", Key: "empty.txt" }));
    expect((await bodyToBuffer(emptyGet.Body)).byteLength).toBe(0);

    // 2. UTF-8, spaces, punctuation, nested auto-created folders
    const specialKey = "tài liệu/2026 Q4/hello world (v2) [draft]+note.txt";
    const smallPayload = Buffer.from("Xin chào DiscordVault S3 Gateway! 🚀", "utf8");
    const putSmall = await s3.send(
      new PutObjectCommand({
        Bucket: "media-store",
        Key: specialKey,
        Body: smallPayload,
        ContentType: "text/plain; charset=utf-8",
        ContentMD5: md5Base64(smallPayload),
      })
    );
    expect(putSmall.ETag).toBe(`"${md5Hex(smallPayload)}"`);

    const headSmall = await s3.send(
      new HeadObjectCommand({ Bucket: "media-store", Key: specialKey })
    );
    expect(headSmall.ContentLength).toBe(smallPayload.byteLength);
    expect(headSmall.ContentType).toBe("text/plain");
    expect(headSmall.ETag).toBe(`"${md5Hex(smallPayload)}"`);
    expect(headSmall.AcceptRanges).toBe("bytes");

    const getSmall = await s3.send(
      new GetObjectCommand({
        Bucket: "media-store",
        Key: specialKey,
        ResponseContentType: "application/x-custom",
        ResponseContentDisposition: 'attachment; filename="custom.txt"',
      })
    );
    expect(getSmall.ContentType).toBe("application/x-custom");
    expect(getSmall.ContentDisposition).toBe('attachment; filename="custom.txt"');
    expect(await bodyToBuffer(getSmall.Body)).toEqual(smallPayload);

    // 3. Conditional headers: If-None-Match (304), If-Match mismatch (412), If-Match match (200)
    await expectS3Error(
      s3.send(
        new GetObjectCommand({
          Bucket: "media-store",
          Key: specialKey,
          IfNoneMatch: putSmall.ETag,
        })
      ),
      304
    );
    await expectS3Error(
      s3.send(
        new GetObjectCommand({
          Bucket: "media-store",
          Key: specialKey,
          IfMatch: '"00000000000000000000000000000000"',
        })
      ),
      412,
      "PreconditionFailed"
    );
    const ifMatchOk = await s3.send(
      new GetObjectCommand({
        Bucket: "media-store",
        Key: specialKey,
        IfMatch: putSmall.ETag,
      })
    );
    expect(await bodyToBuffer(ifMatchOk.Body)).toEqual(smallPayload);

    // 4. Bad Content-MD5 -> 400 BadDigest (object must not be created)
    const msgCountBeforeBad = h.mockDiscord.liveMessageCount();
    await expectS3Error(
      s3.send(
        new PutObjectCommand({
          Bucket: "media-store",
          Key: "corrupted.bin",
          Body: Buffer.from("actual body"),
          ContentMD5: md5Base64(Buffer.from("different body")),
        })
      ),
      400,
      "BadDigest"
    );
    await expectS3Error(
      s3.send(new HeadObjectCommand({ Bucket: "media-store", Key: "corrupted.bin" })),
      404
    );
    expect(h.mockDiscord.liveMessageCount()).toBe(msgCountBeforeBad);

    // 5. Multi-chunk binary upload + Range 206 + InvalidRange 416 + Overwrite
    const multiChunkBuf = crypto.randomBytes(600 * 1024); // > 2 chunks (chunk ceiling 256 KiB)
    const putMulti = await s3.send(
      new PutObjectCommand({
        Bucket: "media-store",
        Key: "blobs/multi.bin",
        Body: multiChunkBuf,
        ContentType: "application/octet-stream",
      })
    );
    expect(putMulti.ETag).toBe(`"${md5Hex(multiChunkBuf)}"`);

    // Full download SHA-256 check
    const fullGet = await s3.send(
      new GetObjectCommand({ Bucket: "media-store", Key: "blobs/multi.bin" })
    );
    const downloadedFull = await bodyToBuffer(fullGet.Body);
    expect(sha256(downloadedFull)).toBe(sha256(multiChunkBuf));

    // Range spanning across chunk boundaries
    const rangeStart = 120 * 1024;
    const rangeEnd = 410 * 1024;
    const rangeGet = await s3.send(
      new GetObjectCommand({
        Bucket: "media-store",
        Key: "blobs/multi.bin",
        Range: `bytes=${rangeStart}-${rangeEnd}`,
      })
    );
    expect(rangeGet.$metadata.httpStatusCode).toBe(206);
    expect(rangeGet.ContentRange).toBe(
      `bytes ${rangeStart}-${rangeEnd}/${multiChunkBuf.byteLength}`
    );
    const rangeBytes = await bodyToBuffer(rangeGet.Body);
    expect(rangeBytes).toEqual(multiChunkBuf.subarray(rangeStart, rangeEnd + 1));

    // Invalid range -> 416
    await expectS3Error(
      s3.send(
        new GetObjectCommand({
          Bucket: "media-store",
          Key: "blobs/multi.bin",
          Range: `bytes=${multiChunkBuf.byteLength + 100}-${multiChunkBuf.byteLength + 200}`,
        })
      ),
      416,
      "InvalidRange"
    );

    // Overwrite shrinks file & cleans old Discord chunks
    const replacement = Buffer.from("short replacement");
    const putReplace = await s3.send(
      new PutObjectCommand({
        Bucket: "media-store",
        Key: "blobs/multi.bin",
        Body: replacement,
      })
    );
    expect(putReplace.ETag).toBe(`"${md5Hex(replacement)}"`);
    const getReplaced = await s3.send(
      new GetObjectCommand({ Bucket: "media-store", Key: "blobs/multi.bin" })
    );
    expect(await bodyToBuffer(getReplaced.Body)).toEqual(replacement);
  });
});

describe("S3 ListObjectsV2, ListObjects V1 & Pagination", () => {
  it("lists with prefix, delimiter CommonPrefixes, StartAfter, EncodingType=url, and paginates without duplicates or skips", async () => {
    const h = await createS3Harness();
    const { created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "catalog" }));
    const keys = [
      "a-root.txt",
      "b-dir/1.txt",
      "b-dir/2.txt",
      "c-root.txt",
      "d-dir/sub/x.txt",
      "e-root.txt",
      "f-dir/y.txt",
      "z-space file.txt",
    ];
    for (const key of keys) {
      await s3.send(
        new PutObjectCommand({
          Bucket: "catalog",
          Key: key,
          Body: Buffer.from(`data:${key}`),
        })
      );
    }

    // Paginate ListObjectsV2 with delimiter='/' and MaxKeys=2 (interleaves Contents & CommonPrefixes!)
    const seenV2: string[] = [];
    let token: string | undefined;
    let pagesV2 = 0;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: "catalog",
          Delimiter: "/",
          MaxKeys: 2,
          ContinuationToken: token,
        })
      );
      pagesV2++;
      const pageItems = [
        ...(page.Contents ?? []).map((c) => c.Key!),
        ...(page.CommonPrefixes ?? []).map((p) => p.Prefix!),
      ];
      expect(page.KeyCount).toBe(pageItems.length);
      expect(pageItems.length).toBeLessThanOrEqual(2);
      seenV2.push(...pageItems);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);

    expect(pagesV2).toBe(4);
    expect(seenV2).toEqual([
      "a-root.txt",
      "b-dir/",
      "c-root.txt",
      "d-dir/",
      "e-root.txt",
      "f-dir/",
      "z-space file.txt",
    ]);

    // ListObjectsV2 with StartAfter + EncodingType=url
    const v2Filtered = await s3.send(
      new ListObjectsV2Command({
        Bucket: "catalog",
        StartAfter: "f-dir/y.txt",
        EncodingType: "url",
      })
    );
    expect((v2Filtered.Contents ?? []).map((c) => c.Key)).toEqual(["z-space%20file.txt"]);

    // Paginate ListObjects V1 with delimiter='/' and MaxKeys=3
    const seenV1: string[] = [];
    let marker: string | undefined;
    let pagesV1 = 0;
    do {
      const page = await s3.send(
        new ListObjectsCommand({
          Bucket: "catalog",
          Delimiter: "/",
          MaxKeys: 3,
          Marker: marker,
        })
      );
      pagesV1++;
      const pageItems = [
        ...(page.Contents ?? []).map((c) => c.Key!),
        ...(page.CommonPrefixes ?? []).map((p) => p.Prefix!),
      ].sort();
      expect(pageItems.length).toBeLessThanOrEqual(3);
      seenV1.push(...pageItems);
      marker = page.IsTruncated ? page.NextMarker : undefined;
    } while (marker);

    expect(pagesV1).toBe(3);
    expect(new Set(seenV1).size).toBe(seenV1.length);
    expect(seenV1).toEqual([
      "a-root.txt",
      "b-dir/",
      "c-root.txt",
      "d-dir/",
      "e-root.txt",
      "f-dir/",
      "z-space file.txt",
    ]);

    // Prefix query inside b-dir/
    const subDir = await s3.send(
      new ListObjectsV2Command({
        Bucket: "catalog",
        Prefix: "b-dir/",
        Delimiter: "/",
      })
    );
    expect((subDir.Contents ?? []).map((c) => c.Key)).toEqual(["b-dir/1.txt", "b-dir/2.txt"]);
    expect(subDir.CommonPrefixes ?? []).toEqual([]);
  });
});

describe("S3 CopyObject & Scoped Bucket Enforcement", () => {
  it("copies within and across buckets (COPY and REPLACE metadata) while respecting allowedBuckets", async () => {
    const h = await createS3Harness();
    const { jar, created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "src-bucket" }));
    await s3.send(new CreateBucketCommand({ Bucket: "dst-bucket" }));

    const payload = Buffer.from("copy me safely with utf-8 tên tệp", "utf8");
    await s3.send(
      new PutObjectCommand({
        Bucket: "src-bucket",
        Key: "dir/source file.txt",
        Body: payload,
        ContentType: "text/plain",
      })
    );

    // Cross-bucket copy preserving metadata
    const copyRes = await s3.send(
      new CopyObjectCommand({
        Bucket: "dst-bucket",
        Key: "copied/result.txt",
        CopySource: encodeURI("/src-bucket/dir/source file.txt"),
      })
    );
    expect(copyRes.CopyObjectResult?.ETag).toBe(`"${md5Hex(payload)}"`);

    const headCopied = await s3.send(
      new HeadObjectCommand({ Bucket: "dst-bucket", Key: "copied/result.txt" })
    );
    expect(headCopied.ContentType).toBe("text/plain");
    const getCopied = await s3.send(
      new GetObjectCommand({ Bucket: "dst-bucket", Key: "copied/result.txt" })
    );
    expect(await bodyToBuffer(getCopied.Body)).toEqual(payload);

    // Same-bucket self-copy with MetadataDirective=REPLACE
    await s3.send(
      new CopyObjectCommand({
        Bucket: "dst-bucket",
        Key: "copied/result.txt",
        CopySource: "dst-bucket/copied/result.txt",
        MetadataDirective: "REPLACE",
        ContentType: "text/markdown",
      })
    );
    const headReplaced = await s3.send(
      new HeadObjectCommand({ Bucket: "dst-bucket", Key: "copied/result.txt" })
    );
    expect(headReplaced.ContentType).toBe("text/markdown");

    // Scoped key allowed only on dst-bucket CANNOT copy from src-bucket
    const scopedRes = await h.api(jar, "POST", "/api/account/s3-keys", {
      json: { label: "DstOnly", scope: "write", allowedBuckets: ["dst-bucket"] },
    });
    const scopedKey = (await scopedRes.json()) as CreateS3AccessKeyResponse;
    const scopedS3 = h.createS3Client({
      accessKeyId: scopedKey.accessKey.accessKeyId,
      secretAccessKey: scopedKey.secretAccessKey,
    });

    await expectS3Error(
      scopedS3.send(
        new CopyObjectCommand({
          Bucket: "dst-bucket",
          Key: "blocked.txt",
          CopySource: "src-bucket/dir/source%20file.txt",
        })
      ),
      403,
      "AccessDenied"
    );
  });
});

describe("S3 Multipart Upload (Default 5 MiB Rule, Parallel Out-of-Order, Abort & Cleanup)", () => {
  it("completes a real >= 5 MiB multipart upload (out-of-order & parallel), verifies <md5>-N ETag, full SHA-256, and cross-part Range 206", async () => {
    const h = await createS3Harness({
      configOverrides: {
        // Larger chunks keep the 10 MiB+ multipart test fast while still multi-chunking each part
        chunkSizeBytes: 2 * 1024 * 1024,
        minChunkSizeBytes: 1 * 1024 * 1024,
        defaultQuotaBytes: 64 * 1024 * 1024,
      },
      // Default 5 MiB min part size rule (no override!)
    });
    const { created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "archives" }));

    const part1Buf = crypto.randomBytes(5 * 1024 * 1024 + 456);
    const part2Buf = crypto.randomBytes(5 * 1024 * 1024 + 123);
    const part3Buf = crypto.randomBytes(128 * 1024);
    const fullBuf = Buffer.concat([part1Buf, part2Buf, part3Buf]);

    const initRes = await s3.send(
      new CreateMultipartUploadCommand({
        Bucket: "archives",
        Key: "backups/db-dump.tar.gz",
        ContentType: "application/gzip",
      })
    );
    const uploadId = initRes.UploadId!;
    expect(uploadId).toBeTruthy();

    // ListMultipartUploads sees active upload
    const activeUploads = await s3.send(
      new ListMultipartUploadsCommand({ Bucket: "archives", Prefix: "backups/" })
    );
    expect(activeUploads.Uploads?.map((u) => ({ key: u.Key, id: u.UploadId }))).toEqual([
      { key: "backups/db-dump.tar.gz", id: uploadId },
    ]);

    // Upload parts in parallel and out-of-order (Part 3, Part 1, Part 2)
    const [u3, u1, u2] = await Promise.all([
      s3.send(
        new UploadPartCommand({
          Bucket: "archives",
          Key: "backups/db-dump.tar.gz",
          UploadId: uploadId,
          PartNumber: 3,
          Body: part3Buf,
          ContentMD5: md5Base64(part3Buf),
        })
      ),
      s3.send(
        new UploadPartCommand({
          Bucket: "archives",
          Key: "backups/db-dump.tar.gz",
          UploadId: uploadId,
          PartNumber: 1,
          Body: part1Buf,
          ContentMD5: md5Base64(part1Buf),
        })
      ),
      s3.send(
        new UploadPartCommand({
          Bucket: "archives",
          Key: "backups/db-dump.tar.gz",
          UploadId: uploadId,
          PartNumber: 2,
          Body: part2Buf,
          ContentMD5: md5Base64(part2Buf),
        })
      ),
    ]);

    expect(u1.ETag).toBe(`"${md5Hex(part1Buf)}"`);
    expect(u2.ETag).toBe(`"${md5Hex(part2Buf)}"`);
    expect(u3.ETag).toBe(`"${md5Hex(part3Buf)}"`);

    // ListParts with pagination
    const lp1 = await s3.send(
      new ListPartsCommand({
        Bucket: "archives",
        Key: "backups/db-dump.tar.gz",
        UploadId: uploadId,
        MaxParts: 2,
      })
    );
    expect(lp1.IsTruncated).toBe(true);
    expect(lp1.Parts?.map((p) => p.PartNumber)).toEqual([1, 2]);
    const lp2 = await s3.send(
      new ListPartsCommand({
        Bucket: "archives",
        Key: "backups/db-dump.tar.gz",
        UploadId: uploadId,
        MaxParts: 2,
        PartNumberMarker: lp1.NextPartNumberMarker,
      })
    );
    expect(lp2.IsTruncated).toBe(false);
    expect(lp2.Parts?.map((p) => p.PartNumber)).toEqual([3]);

    // CompleteMultipartUpload
    const expectedCombinedEtag = `"${crypto
      .createHash("md5")
      .update(
        Buffer.concat([
          Buffer.from(md5Hex(part1Buf), "hex"),
          Buffer.from(md5Hex(part2Buf), "hex"),
          Buffer.from(md5Hex(part3Buf), "hex"),
        ])
      )
      .digest("hex")}-3"`;

    const completeRes = await s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: "archives",
        Key: "backups/db-dump.tar.gz",
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: u1.ETag },
            { PartNumber: 2, ETag: u2.ETag },
            { PartNumber: 3, ETag: u3.ETag },
          ],
        },
      })
    );
    expect(completeRes.ETag).toBe(expectedCombinedEtag);

    // Full download SHA-256 verification
    const getFull = await s3.send(
      new GetObjectCommand({ Bucket: "archives", Key: "backups/db-dump.tar.gz" })
    );
    expect(getFull.ETag).toBe(expectedCombinedEtag);
    expect(getFull.ContentLength).toBe(fullBuf.byteLength);
    expect(sha256(await bodyToBuffer(getFull.Body))).toBe(sha256(fullBuf));

    // Cross-part Range 206 read spanning Part 1 -> Part 2 -> Part 3!
    const crossStart = part1Buf.byteLength - 4096;
    const crossEnd = part1Buf.byteLength + part2Buf.byteLength + 4095;
    const crossRange = await s3.send(
      new GetObjectCommand({
        Bucket: "archives",
        Key: "backups/db-dump.tar.gz",
        Range: `bytes=${crossStart}-${crossEnd}`,
      })
    );
    expect(crossRange.$metadata.httpStatusCode).toBe(206);
    expect(await bodyToBuffer(crossRange.Body)).toEqual(
      fullBuf.subarray(crossStart, crossEnd + 1)
    );
  });

  it("enforces EntityTooSmall, supports AbortMultipartUpload, and purges expired uploads via CleanupService", async () => {
    const h = await createS3Harness({ s3MinPartSizeBytes: 1024 });
    const { created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "mp-edge" }));

    // 1. EntityTooSmall when non-final part < minPartSizeBytes
    const smallInit = await s3.send(
      new CreateMultipartUploadCommand({ Bucket: "mp-edge", Key: "too-small.bin" })
    );
    const smallId = smallInit.UploadId!;
    const p1 = await s3.send(
      new UploadPartCommand({
        Bucket: "mp-edge",
        Key: "too-small.bin",
        UploadId: smallId,
        PartNumber: 1,
        Body: Buffer.alloc(512, 1),
      })
    );
    const p2 = await s3.send(
      new UploadPartCommand({
        Bucket: "mp-edge",
        Key: "too-small.bin",
        UploadId: smallId,
        PartNumber: 2,
        Body: Buffer.alloc(100, 2),
      })
    );
    await expectS3Error(
      s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: "mp-edge",
          Key: "too-small.bin",
          UploadId: smallId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 1, ETag: p1.ETag },
              { PartNumber: 2, ETag: p2.ETag },
            ],
          },
        })
      ),
      400,
      "EntityTooSmall"
    );

    // 2. AbortMultipartUpload frees staged Discord chunks and invalidates uploadId
    expect(h.mockDiscord.liveMessageCount()).toBeGreaterThan(0);
    await s3.send(
      new AbortMultipartUploadCommand({
        Bucket: "mp-edge",
        Key: "too-small.bin",
        UploadId: smallId,
      })
    );
    expect(h.mockDiscord.liveMessageCount()).toBe(0);
    await expectS3Error(
      s3.send(
        new ListPartsCommand({ Bucket: "mp-edge", Key: "too-small.bin", UploadId: smallId })
      ),
      404,
      "NoSuchUpload"
    );

    // 3. CleanupService purges expired multipart upload & deletes Discord messages
    const expInit = await s3.send(
      new CreateMultipartUploadCommand({ Bucket: "mp-edge", Key: "abandoned.bin" })
    );
    await s3.send(
      new UploadPartCommand({
        Bucket: "mp-edge",
        Key: "abandoned.bin",
        UploadId: expInit.UploadId!,
        PartNumber: 1,
        Body: crypto.randomBytes(2048),
      })
    );
    expect(h.mockDiscord.liveMessageCount()).toBeGreaterThan(0);

    // Run cleanup 10 hours in the future (default orphanUploadHours = 6)
    const cleanupRes = await h.cleanup.runCleanupPass(Date.now() + 10 * 3600_000);
    expect(cleanupRes.purgedS3MultipartUploads).toBe(1);
    expect(cleanupRes.deletedDiscordMessages).toBeGreaterThan(0);
    expect(h.mockDiscord.liveMessageCount()).toBe(0);
  });
});

describe("S3 Presigned URLs (@aws-sdk/s3-request-presigner)", () => {
  it("supports presigned GET, HEAD, PUT, rejects expired URLs and rejects read-only key presigned PUT", async () => {
    const h = await createS3Harness();
    const { jar, created: writeKey } = await setupAdminAndKey(h, { scope: "write" });
    const readKeyRes = await h.api(jar, "POST", "/api/account/s3-keys", {
      json: { label: "ReadOnly", scope: "read" },
    });
    const readKey = (await readKeyRes.json()) as CreateS3AccessKeyResponse;

    const writeS3 = h.createS3Client({
      accessKeyId: writeKey.accessKey.accessKeyId,
      secretAccessKey: writeKey.secretAccessKey,
    });
    const readS3 = h.createS3Client({
      accessKeyId: readKey.accessKey.accessKeyId,
      secretAccessKey: readKey.secretAccessKey,
    });

    await writeS3.send(new CreateBucketCommand({ Bucket: "presign-box" }));

    // 1. Presigned PUT
    const putPayload = Buffer.from("uploaded via presigned PUT URL!", "utf8");
    const putUrl = await getSignedUrl(
      writeS3,
      new PutObjectCommand({
        Bucket: "presign-box",
        Key: "uploads/hello.txt",
        ContentType: "text/plain",
      }),
      { expiresIn: 300 }
    );
    const putRes = await fetch(putUrl, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: putPayload,
    });
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get("etag")).toBe(`"${md5Hex(putPayload)}"`);

    // 2. Presigned HEAD
    const headUrl = await getSignedUrl(
      readS3,
      new HeadObjectCommand({ Bucket: "presign-box", Key: "uploads/hello.txt" }),
      { expiresIn: 300 }
    );
    const headRes = await fetch(headUrl, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(Number(headRes.headers.get("content-length"))).toBe(putPayload.byteLength);
    expect(await headRes.text()).toBe("");

    // 3. Presigned GET + Range
    const getUrl = await getSignedUrl(
      readS3,
      new GetObjectCommand({ Bucket: "presign-box", Key: "uploads/hello.txt" }),
      { expiresIn: 300 }
    );
    const getRes = await fetch(getUrl);
    expect(getRes.status).toBe(200);
    expect(Buffer.from(await getRes.arrayBuffer())).toEqual(putPayload);

    const rangeRes = await fetch(getUrl, { headers: { Range: "bytes=0-7" } });
    expect(rangeRes.status).toBe(206);
    expect(Buffer.from(await rangeRes.arrayBuffer())).toEqual(putPayload.subarray(0, 8));

    // 4. Expired presigned URL -> 403
    const expiredUrl = await getSignedUrl(
      readS3,
      new GetObjectCommand({ Bucket: "presign-box", Key: "uploads/hello.txt" }),
      { expiresIn: 1, signingDate: new Date(Date.now() - 120_000) }
    );
    const expiredRes = await fetch(expiredUrl);
    expect(expiredRes.status).toBe(403);
    expect(await expiredRes.text()).toContain("<Code>AccessDenied</Code>");

    // 5. Read-only key presigned PUT -> 403
    const readOnlyPutUrl = await getSignedUrl(
      readS3,
      new PutObjectCommand({ Bucket: "presign-box", Key: "uploads/forbidden.txt" }),
      { expiresIn: 300 }
    );
    const roPutRes = await fetch(readOnlyPutUrl, {
      method: "PUT",
      body: "should be denied",
    });
    expect(roPutRes.status).toBe(403);
    expect(await roPutRes.text()).toContain("<Code>AccessDenied</Code>");
  });
});

describe("Cross-Protocol Unification (S3 <-> REST Drive <-> WebDAV), Hard-Delete & Quota", () => {
  it("unifies S3, REST Drive, and WebDAV transparently and immediately frees quota & Discord messages on S3 delete", async () => {
    const h = await createS3Harness();
    const { jar, created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    // Create a WebDAV app password for alice
    const davTokRes = await h.api(jar, "POST", "/api/account/webdav-passwords", {
      json: { label: "DavClient", scope: "write" },
    });
    const davSecret = ((await davTokRes.json()) as { secret: string }).secret;
    const davAuth = `Basic ${Buffer.from(`alice:${davSecret}`).toString("base64")}`;

    // 1. Upload via S3 -> verify visible via REST /api/nodes and WebDAV /dav/
    await s3.send(new CreateBucketCommand({ Bucket: "unified-box" }));
    const s3Payload = crypto.randomBytes(64 * 1024);
    await s3.send(
      new PutObjectCommand({
        Bucket: "unified-box",
        Key: "reports/q1.bin",
        Body: s3Payload,
      })
    );

    // Check REST /api/nodes
    const rootList = (await (await h.api(jar, "GET", "/api/nodes")).json()) as {
      nodes: Array<{ id: string; name: string; type: string }>;
    };
    const bucketNode = rootList.nodes.find((n) => n.name === "unified-box");
    expect(bucketNode?.type).toBe("folder");

    const subList = (await (
      await h.api(jar, "GET", `/api/nodes?parentId=${bucketNode!.id}`)
    ).json()) as { nodes: Array<{ id: string; name: string }> };
    const reportsNode = subList.nodes.find((n) => n.name === "reports");
    expect(reportsNode).toBeTruthy();

    const filesList = (await (
      await h.api(jar, "GET", `/api/nodes?parentId=${reportsNode!.id}`)
    ).json()) as { nodes: Array<{ id: string; name: string; size: number }> };
    const q1Node = filesList.nodes.find((n) => n.name === "q1.bin");
    expect(q1Node?.size).toBe(s3Payload.byteLength);

    // Check REST download SHA-256
    const restDl = await h.api(jar, "GET", `/api/nodes/${q1Node!.id}/content`);
    expect(restDl.status).toBe(200);
    expect(sha256(new Uint8Array(await restDl.arrayBuffer()))).toBe(sha256(s3Payload));

    // Check WebDAV GET SHA-256
    const davDl = await fetch(`${h.baseUrl}/dav/unified-box/reports/q1.bin`, {
      headers: { Authorization: davAuth },
    });
    expect(davDl.status).toBe(200);
    expect(sha256(new Uint8Array(await davDl.arrayBuffer()))).toBe(sha256(s3Payload));

    // 2. Upload via WebDAV into a valid top-level folder -> verify visible via S3
    expect(
      (
        await fetch(`${h.baseUrl}/dav/from-dav`, {
          method: "MKCOL",
          headers: { Authorization: davAuth },
        })
      ).status
    ).toBe(201);
    const davPayload = Buffer.from("created via WebDAV, read via S3!", "utf8");
    expect(
      (
        await fetch(`${h.baseUrl}/dav/from-dav/hello.txt`, {
          method: "PUT",
          headers: { Authorization: davAuth, "Content-Type": "text/plain" },
          body: davPayload,
        })
      ).status
    ).toBe(201);

    const listDavBucket = await s3.send(new ListObjectsV2Command({ Bucket: "from-dav" }));
    expect((listDavBucket.Contents ?? []).map((c) => c.Key)).toEqual(["hello.txt"]);
    const s3ReadDav = await s3.send(
      new GetObjectCommand({ Bucket: "from-dav", Key: "hello.txt" })
    );
    expect(await bodyToBuffer(s3ReadDav.Body)).toEqual(davPayload);

    // 3. Hard-delete via DeleteObject & DeleteObjects immediately decrements quota & deletes Discord messages
    const userBefore = h.db.getUserByUsername("alice")!;
    expect(userBefore.usedBytes).toBe(s3Payload.byteLength + davPayload.byteLength);
    expect(h.mockDiscord.liveMessageCount()).toBeGreaterThanOrEqual(2);

    // DeleteObject (including idempotent delete of nonexistent key)
    await s3.send(new DeleteObjectCommand({ Bucket: "unified-box", Key: "reports/q1.bin" }));
    await s3.send(new DeleteObjectCommand({ Bucket: "unified-box", Key: "does/not/exist.txt" }));
    expect(h.db.getUserByUsername("alice")!.usedBytes).toBe(davPayload.byteLength);

    // Batch DeleteObjects (normal + Quiet mode)
    await s3.send(
      new PutObjectCommand({ Bucket: "from-dav", Key: "extra.txt", Body: Buffer.from("12345") })
    );
    const batchDel = await s3.send(
      new DeleteObjectsCommand({
        Bucket: "from-dav",
        Delete: {
          Objects: [{ Key: "hello.txt" }, { Key: "extra.txt" }, { Key: "ghost.txt" }],
        },
      })
    );
    expect((batchDel.Deleted ?? []).map((d) => d.Key).sort()).toEqual([
      "extra.txt",
      "ghost.txt",
      "hello.txt",
    ]);
    expect(batchDel.Errors ?? []).toEqual([]);

    // Quiet mode returns empty Deleted list
    const quietDel = await s3.send(
      new DeleteObjectsCommand({
        Bucket: "from-dav",
        Delete: { Quiet: true, Objects: [{ Key: "ghost.txt" }] },
      })
    );
    expect(quietDel.Deleted ?? []).toEqual([]);

    expect(h.db.getUserByUsername("alice")!.usedBytes).toBe(0);
    expect(h.mockDiscord.liveMessageCount()).toBe(0);
  });
});

describe("S3 Scoped Access Keys (Read-Only & Allowed Buckets)", () => {
  it("enforces read-only scope and allowedBuckets restriction across all S3 operations", async () => {
    const h = await createS3Harness();
    const { jar, created: adminKey } = await setupAdminAndKey(h);
    const adminS3 = h.createS3Client({
      accessKeyId: adminKey.accessKey.accessKeyId,
      secretAccessKey: adminKey.secretAccessKey,
    });

    await adminS3.send(new CreateBucketCommand({ Bucket: "backups" }));
    await adminS3.send(new CreateBucketCommand({ Bucket: "photos" }));
    await adminS3.send(
      new PutObjectCommand({ Bucket: "backups", Key: "db.sql", Body: Buffer.from("SELECT 1;") })
    );
    await adminS3.send(
      new PutObjectCommand({ Bucket: "photos", Key: "img.jpg", Body: Buffer.from("JPG") })
    );

    // Create read-only key
    const roKey = (await (
      await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "RO", scope: "read" },
      })
    ).json()) as CreateS3AccessKeyResponse;
    const roS3 = h.createS3Client({
      accessKeyId: roKey.accessKey.accessKeyId,
      secretAccessKey: roKey.secretAccessKey,
    });

    expect((await roS3.send(new ListBucketsCommand({}))).Buckets?.map((b) => b.Name)).toEqual([
      "backups",
      "photos",
    ]);
    expect(
      (await bodyToBuffer((await roS3.send(new GetObjectCommand({ Bucket: "backups", Key: "db.sql" }))).Body)).toString()
    ).toBe("SELECT 1;");

    await expectS3Error(roS3.send(new CreateBucketCommand({ Bucket: "new-bkt" })), 403, "AccessDenied");
    await expectS3Error(roS3.send(new DeleteBucketCommand({ Bucket: "photos" })), 403, "AccessDenied");
    await expectS3Error(
      roS3.send(new PutObjectCommand({ Bucket: "backups", Key: "x.txt", Body: Buffer.from("no") })),
      403,
      "AccessDenied"
    );
    await expectS3Error(
      roS3.send(new DeleteObjectCommand({ Bucket: "backups", Key: "db.sql" })),
      403,
      "AccessDenied"
    );
    await expectS3Error(
      roS3.send(
        new DeleteObjectsCommand({ Bucket: "backups", Delete: { Objects: [{ Key: "db.sql" }] } })
      ),
      403,
      "AccessDenied"
    );
    await expectS3Error(
      roS3.send(new CreateMultipartUploadCommand({ Bucket: "backups", Key: "big.bin" })),
      403,
      "AccessDenied"
    );

    // Create bucket-scoped write key: allowedBuckets = ["backups"]
    const bktKey = (await (
      await h.api(jar, "POST", "/api/account/s3-keys", {
        json: { label: "BackupsOnly", scope: "write", allowedBuckets: ["backups"] },
      })
    ).json()) as CreateS3AccessKeyResponse;
    const bktS3 = h.createS3Client({
      accessKeyId: bktKey.accessKey.accessKeyId,
      secretAccessKey: bktKey.secretAccessKey,
    });

    // Only lists "backups"
    expect((await bktS3.send(new ListBucketsCommand({}))).Buckets?.map((b) => b.Name)).toEqual([
      "backups",
    ]);
    // Can write to "backups"
    await bktS3.send(
      new PutObjectCommand({ Bucket: "backups", Key: "ok.txt", Body: Buffer.from("allowed") })
    );
    // Denied on "photos"
    await expectS3Error(bktS3.send(new HeadBucketCommand({ Bucket: "photos" })), 403);
    await expectS3Error(bktS3.send(new ListObjectsV2Command({ Bucket: "photos" })), 403, "AccessDenied");
    await expectS3Error(
      bktS3.send(new GetObjectCommand({ Bucket: "photos", Key: "img.jpg" })),
      403,
      "AccessDenied"
    );
    await expectS3Error(
      bktS3.send(new PutObjectCommand({ Bucket: "photos", Key: "x.jpg", Body: Buffer.from("no") })),
      403,
      "AccessDenied"
    );
  });
});

describe("S3_HOST Routing Isolation", () => {
  it("routes S3_HOST requests (including bucket literally named 'api') to S3 while normal host keeps /api, /dav, /s working", async () => {
    const h = await createS3Harness({
      configOverrides: {
        s3Host: "s3.data.datnd.io.vn",
        s3PathPrefix: "/s3",
      },
    });
    const { jar, created } = await setupAdminAndKey(h);

    // Connect S3Client directly to root baseUrl (no /s3 prefix!) with Host: s3.data.datnd.io.vn
    const hostS3 = h.createS3Client(
      {
        accessKeyId: created.accessKey.accessKeyId,
        secretAccessKey: created.secretAccessKey,
      },
      {
        endpoint: h.baseUrl,
        customHost: "s3.data.datnd.io.vn",
      }
    );

    // Create a bucket literally named "api" and put object "health" inside it (path: /api/health on S3 host!)
    await hostS3.send(new CreateBucketCommand({ Bucket: "api" }));
    await hostS3.send(
      new PutObjectCommand({
        Bucket: "api",
        Key: "health",
        Body: Buffer.from("from-s3-bucket-named-api", "utf8"),
        ContentType: "text/plain",
      })
    );

    const s3ApiHealth = await hostS3.send(new GetObjectCommand({ Bucket: "api", Key: "health" }));
    expect((await bodyToBuffer(s3ApiHealth.Body)).toString("utf8")).toBe(
      "from-s3-bucket-named-api"
    );

    // Normal host /api/health still returns the JSON health check!
    const normalHealth = await fetch(`${h.baseUrl}/api/health`);
    expect(normalHealth.status).toBe(200);
    const healthJson = (await normalHealth.json()) as { ok: boolean };
    expect(healthJson.ok).toBe(true);

    // Normal host /dav/ still serves WebDAV (401 unauthenticated with WWW-Authenticate: Basic)
    const normalDav = await fetch(`${h.baseUrl}/dav/`, { method: "PROPFIND" });
    expect(normalDav.status).toBe(401);
    expect(normalDav.headers.get("www-authenticate")).toContain("Basic");

    // Normal host /s/:token still serves public links (404 for unknown token)
    const normalShare = await fetch(`${h.baseUrl}/s/nonexistent-token`);
    expect(normalShare.status).toBe(404);

    // Normal host /api/nodes shows the "api" folder created via S3_HOST
    const nodesJson = (await (await h.api(jar, "GET", "/api/nodes")).json()) as {
      nodes: Array<{ name: string; type: string }>;
    };
    expect(nodesJson.nodes.some((n) => n.name === "api" && n.type === "folder")).toBe(true);

    // Regression: spoofed X-Forwarded-Host must NEVER trigger S3 routing on normal host
    const spoofedMain = await fetch(`${h.baseUrl}/api/health`, {
      headers: { "X-Forwarded-Host": "s3.data.datnd.io.vn" },
    });
    expect(spoofedMain.status).toBe(200);
    expect(((await spoofedMain.json()) as { ok: boolean }).ok).toBe(true);

    // Regression: spoofed X-Forwarded-Host on S3_HOST must NEVER bypass S3 isolation to expose /api/health
    const spoofedOnS3Host = await h.app.request("http://s3.data.datnd.io.vn/api/health", {
      headers: {
        Host: "s3.data.datnd.io.vn",
        "X-Forwarded-Host": "data.datnd.io.vn",
      },
    });
    expect(spoofedOnS3Host.status).toBe(403);
    expect(await spoofedOnS3Host.text()).toContain("<Code>AccessDenied</Code>");
  });
});

describe("Security & Lifecycle Hardening Regressions", () => {
  it("blocks presigned PutObject escalation into CopyObject via unsigned x-amz-copy-source", async () => {
    const h = await createS3Harness();
    const { created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "secrets" }));
    await s3.send(new CreateBucketCommand({ Bucket: "uploads" }));
    await s3.send(
      new PutObjectCommand({
        Bucket: "secrets",
        Key: "confidential.txt",
        Body: Buffer.from("top-secret-data", "utf8"),
      })
    );

    const presignedPutUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: "uploads", Key: "avatar.txt" }),
      { expiresIn: 300 }
    );

    const attackRes = await fetch(presignedPutUrl, {
      method: "PUT",
      headers: {
        "x-amz-copy-source": "/secrets/confidential.txt",
      },
    });
    expect(attackRes.status).toBe(403);
    expect(await attackRes.text()).toContain("<Code>SignatureDoesNotMatch</Code>");

    // Ensure target object was NOT created
    await expectS3Error(
      s3.send(new HeadObjectCommand({ Bucket: "uploads", Key: "avatar.txt" })),
      404
    );
  });

  it("prunes empty intermediate folders on DeleteObject so DeleteBucket and key reuse succeed", async () => {
    const h = await createS3Harness();
    const { created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "nested-cleanup" }));
    await s3.send(
      new PutObjectCommand({
        Bucket: "nested-cleanup",
        Key: "2026/04/report.txt",
        Body: Buffer.from("hello nested", "utf8"),
      })
    );

    // Delete the nested object
    await s3.send(new DeleteObjectCommand({ Bucket: "nested-cleanup", Key: "2026/04/report.txt" }));

    // Reusing former folder prefix "2026" as a file key must succeed
    await s3.send(
      new PutObjectCommand({
        Bucket: "nested-cleanup",
        Key: "2026",
        Body: Buffer.from("now-a-file", "utf8"),
      })
    );
    const reused = await s3.send(new GetObjectCommand({ Bucket: "nested-cleanup", Key: "2026" }));
    expect((await bodyToBuffer(reused.Body)).toString("utf8")).toBe("now-a-file");

    // Delete "2026" and then DeleteBucket must succeed with 204
    await s3.send(new DeleteObjectCommand({ Bucket: "nested-cleanup", Key: "2026" }));
    await s3.send(new DeleteBucketCommand({ Bucket: "nested-cleanup" }));
    await expectS3Error(s3.send(new HeadBucketCommand({ Bucket: "nested-cleanup" })), 404);
  });

  it("returns 400 InvalidArgument (not 500) for non-ASCII response-content-disposition override", async () => {
    const h = await createS3Harness();
    const { created } = await setupAdminAndKey(h);
    const s3 = h.createS3Client({
      accessKeyId: created.accessKey.accessKeyId,
      secretAccessKey: created.secretAccessKey,
    });

    await s3.send(new CreateBucketCommand({ Bucket: "headers-test" }));
    await s3.send(
      new PutObjectCommand({
        Bucket: "headers-test",
        Key: "doc.txt",
        Body: Buffer.from("abc", "utf8"),
      })
    );

    const badUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: "headers-test",
        Key: "doc.txt",
        ResponseContentDisposition: 'attachment; filename="tài-liệu.txt"',
      }),
      { expiresIn: 300 }
    );
    const res = await fetch(badUrl);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("<Code>InvalidArgument</Code>");
  });
});
