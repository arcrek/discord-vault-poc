import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_S3_PATH_PREFIX,
  DEFAULT_S3_REGION,
  loadConfig,
  type ServerConfig,
} from "../src/server/config.js";
import {
  deriveFileKey,
  encryptChunkBuffer,
  encryptSecret,
  generateNoncePrefix,
  parseMasterKey,
} from "../src/server/crypto.js";
import { VaultDb } from "../src/server/db.js";
import { DiscordClient } from "../src/server/discord.js";
import { CleanupService } from "../src/server/services/cleanup.js";
import { FsError, FsService, isValidS3BucketName } from "../src/server/services/fs.js";
import { S3MultipartService } from "../src/server/services/s3Multipart.js";
import { StorageService } from "../src/server/services/storage.js";
import { encodeBase64Url } from "../src/shared/crypto.js";

const TEST_MASTER_KEY_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const MASTER_KEY_BUF = parseMasterKey(TEST_MASTER_KEY_HEX);
const POOL_WEBHOOK =
  "https://discord.com/api/webhooks/100000000000000001/SUPER_SECRET_POOL_TOKEN_AAA111";

interface MockMessage {
  id: string;
  webhookUrl: string;
  filename: string;
  bytes: Buffer;
  cdnUrl: string;
  deleted: boolean;
}

class MockDiscordServer {
  private seq = 1;
  readonly messages = new Map<string, MockMessage>();
  readonly cdnMap = new Map<string, string>();
  readonly deletedMessageIds: string[] = [];
  uploadCount = 0;

  private makeCdnUrl(messageId: string, filename: string): string {
    const exHex = Math.floor(Date.now() / 1000 + 86_400).toString(16);
    const url = `https://cdn.discordapp.com/attachments/999/${messageId}/${encodeURIComponent(filename)}?ex=${exHex}`;
    this.cdnMap.set(url, messageId);
    return url;
  }

  readonly fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.startsWith("https://cdn.discordapp.com/")) {
      const msgId = this.cdnMap.get(url);
      const msg = msgId ? this.messages.get(msgId) : undefined;
      if (!msg || msg.deleted) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(new Uint8Array(msg.bytes), { status: 200 });
    }

    const msgMatch =
      /^(https:\/\/discord\.com\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+)\/messages\/([^/?]+)$/.exec(
        url
      );
    if (msgMatch) {
      const messageId = decodeURIComponent(msgMatch[2]!);
      const msg = this.messages.get(messageId);
      if (method === "GET") {
        if (!msg || msg.deleted) {
          return new Response("Not Found", { status: 404 });
        }
        const freshUrl = this.makeCdnUrl(messageId, msg.filename);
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

    if (method === "POST" && url.startsWith("https://discord.com/api/webhooks/")) {
      const form = init?.body as FormData;
      const fileEntry = form.get("files[0]");
      if (!(fileEntry instanceof Blob)) {
        return new Response("Missing file", { status: 400 });
      }
      const bytes = Buffer.from(await fileEntry.arrayBuffer());
      const filename = fileEntry instanceof File ? fileEntry.name : "chunk.enc";
      const messageId = `msg_${this.seq++}`;
      const cdnUrl = this.makeCdnUrl(messageId, filename);
      this.uploadCount += 1;
      this.messages.set(messageId, {
        id: messageId,
        webhookUrl: POOL_WEBHOOK,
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

    return new Response("Unhandled", { status: 404 });
  };
}

function bufferToStream(buf: Buffer, pieceSize = 777): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= buf.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(buf.byteLength, offset + pieceSize);
      controller.enqueue(new Uint8Array(buf.subarray(offset, end)));
      offset = end;
    },
  });
}

async function streamToBuffer(stream: ReadableStream<Uint8Array> | null): Promise<Buffer> {
  if (!stream) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function md5Hex(buf: Buffer): string {
  return crypto.createHash("md5").update(buf).digest("hex");
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createHarness(opts: {
  chunkSizeBytes?: number;
  minChunkSizeBytes?: number;
  quotaBytes?: number;
  minPartSizeBytes?: number;
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-s3-core-"));
  const dbPath = path.join(tmpDir, "vault.sqlite");
  const mockDiscord = new MockDiscordServer();
  const discord = new DiscordClient({
    fetchImpl: mockDiscord.fetchImpl,
    maxRetries: 2,
    maxRetryDelayMs: 50,
  });

  const config: ServerConfig = {
    port: 0,
    host: "127.0.0.1",
    chunkSizeBytes: opts.chunkSizeBytes ?? 2048,
    minChunkSizeBytes: opts.minChunkSizeBytes ?? 1024,
    maxChunkSizeBytes: 9_961_472,
    uploadMaxConcurrentChunks: 4,
    dbPath,
    masterKey: MASTER_KEY_BUF,
    webhookUrls: [POOL_WEBHOOK],
    defaultQuotaBytes: opts.quotaBytes ?? 100 * 1024 * 1024,
    sessionTtlDays: 7,
    trashRetentionDays: 30,
    orphanUploadHours: 6,
    cleanupIntervalMs: 0,
    cookieSecure: "false",
    adminUsername: null,
    adminPassword: null,
    s3Host: null,
    s3Region: DEFAULT_S3_REGION,
    s3PathPrefix: DEFAULT_S3_PATH_PREFIX,
  };

  const db = new VaultDb(dbPath, MASTER_KEY_BUF, {
    defaultQuotaBytes: config.defaultQuotaBytes,
    orphanUploadHours: config.orphanUploadHours,
  });
  db.addWebhook("Pool 1", POOL_WEBHOOK, true);
  const user = db.createUser({
    username: "alice",
    passwordHash: "hash",
    role: "admin",
    quotaBytes: config.defaultQuotaBytes,
  });

  const storage = new StorageService(db, discord, config);
  const fsService = new FsService(db, storage);
  const multipart = new S3MultipartService(db, fsService, storage, {
    minPartSizeBytes: opts.minPartSizeBytes ?? 1024,
  });
  const cleanup = new CleanupService(db, fsService, storage);

  cleanups.push(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { db, dbPath, tmpDir, user, mockDiscord, storage, fsService, multipart, cleanup, config };
}

describe("S3 config loading", () => {
  it("loads defaults and validates S3_HOST, S3_REGION, and S3_PATH_PREFIX", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-s3-cfg-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const def = loadConfig({ cwd: tmpDir, env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX } });
    expect(def.s3Host).toBeNull();
    expect(def.s3Region).toBe("us-east-1");
    expect(def.s3PathPrefix).toBe("/s3");

    const custom = loadConfig({
      cwd: tmpDir,
      env: {
        VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX,
        S3_HOST: "  S3.Example.COM:9000 ",
        S3_REGION: "ap-southeast-1",
        S3_PATH_PREFIX: "custom-s3/",
      },
    });
    expect(custom.s3Host).toBe("s3.example.com:9000");
    expect(custom.s3Region).toBe("ap-southeast-1");
    expect(custom.s3PathPrefix).toBe("/custom-s3");

    for (const disabledVal of ["", "none", "false", "FALSE"]) {
      const dis = loadConfig({
        cwd: tmpDir,
        env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX, S3_PATH_PREFIX: disabledVal },
      });
      expect(dis.s3PathPrefix).toBeNull();
    }

    expect(() =>
      loadConfig({
        cwd: tmpDir,
        env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX, S3_HOST: "https://s3.example.com" },
      })
    ).toThrow(/S3_HOST/);

    expect(() =>
      loadConfig({
        cwd: tmpDir,
        env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX, S3_HOST: "s3.example.com/path" },
      })
    ).toThrow(/S3_HOST/);

    expect(() =>
      loadConfig({
        cwd: tmpDir,
        env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX, S3_REGION: "us_east_1!" },
      })
    ).toThrow(/S3_REGION/);

    for (const badPrefix of ["/", "/api", "/api/v1", "/dav", "/dav/x", "/s", "/s/abc"]) {
      expect(() =>
        loadConfig({
          cwd: tmpDir,
          env: { VAULT_MASTER_KEY: TEST_MASTER_KEY_HEX, S3_PATH_PREFIX: badPrefix },
        })
      ).toThrow(/S3_PATH_PREFIX/);
    }
  });
});

describe("SQLite migration v3 -> v4", () => {
  it("preserves existing v3 data and adds v4 S3 tables and columns cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-s3-mig-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const dbPath = path.join(tmpDir, "v3.sqlite");

    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta VALUES ('version', '3');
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
        nonce_prefix TEXT, active_generation INTEGER NOT NULL DEFAULT 1, next_generation INTEGER NOT NULL DEFAULT 1,
        crypto_file_id TEXT, status TEXT NOT NULL DEFAULT 'ready', trashed_at TEXT, trash_batch_id TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE chunks (
        node_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1, chunk_index INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0, message_id TEXT NOT NULL, webhook_id TEXT,
        webhook_url_enc TEXT NOT NULL, plaintext_size INTEGER NOT NULL, ciphertext_size INTEGER NOT NULL,
        cdn_url TEXT, cdn_expires_at INTEGER, PRIMARY KEY (node_id, generation, chunk_index)
      );
      CREATE TABLE pending_discord_deletes (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, webhook_url_enc TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL);
      CREATE TABLE upload_sessions (id TEXT PRIMARY KEY, staging_node_id TEXT NOT NULL UNIQUE, actor_user_id TEXT NOT NULL, owner_id TEXT NOT NULL, target_parent_id TEXT, target_name TEXT NOT NULL, mime_type TEXT NOT NULL, overwrite INTEGER NOT NULL DEFAULT 0, expected_size INTEGER NOT NULL, chunk_plan_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE shares (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, owner_id TEXT NOT NULL, target_user_id TEXT NOT NULL, permission TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE public_links (id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, node_id TEXT NOT NULL, owner_id TEXT NOT NULL, password_hash TEXT, expires_at TEXT, download_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE webdav_locks (token TEXT PRIMARY KEY, canonical_key TEXT NOT NULL, principal_id TEXT NOT NULL, scope TEXT NOT NULL, depth TEXT NOT NULL, owner_info TEXT, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE webdav_properties (node_id TEXT NOT NULL, namespace TEXT NOT NULL, name TEXT NOT NULL, value_xml TEXT NOT NULL, ns_map_json TEXT, PRIMARY KEY (node_id, namespace, name));
      CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, username TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, detail TEXT, ip TEXT, created_at TEXT NOT NULL);
    `);

    const now = new Date().toISOString();
    const noncePrefix = generateNoncePrefix();
    const fileId = "v3-existing-file";
    const plaintext = Buffer.from("Legacy v3 content preserved across v4 migration!");
    const fileKey = deriveFileKey(MASTER_KEY_BUF, fileId);
    const ciphertext = encryptChunkBuffer(fileKey, plaintext, {
      fileId,
      noncePrefix,
      chunkIndex: 0,
      isFinal: true,
      chunkByteOffset: 0,
      plaintextSize: plaintext.byteLength,
    });
    const whEnc = encryptSecret(MASTER_KEY_BUF, POOL_WEBHOOK, "chunk_webhook_url");

    oldDb
      .prepare(`INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`)
      .run("u1", "alice", "hash", "admin", 100000, plaintext.byteLength, now, now);
    oldDb
      .prepare(
        `INSERT INTO nodes VALUES (?, ?, NULL, ?, 'file', 'text/plain', ?, 1024, 1, ?, 1, 1, NULL, 'ready', NULL, NULL, ?, ?)`
      )
      .run(fileId, "u1", "legacy.txt", plaintext.byteLength, encodeBase64Url(noncePrefix), now, now);
    oldDb
      .prepare(`INSERT INTO chunks VALUES (?, 1, 0, 0, 'legacy_msg', NULL, ?, ?, ?, NULL, NULL)`)
      .run(fileId, whEnc, plaintext.byteLength, ciphertext.byteLength);
    oldDb.close();

    const upgraded = new VaultDb(dbPath, MASTER_KEY_BUF);
    cleanups.push(() => upgraded.close());

    // Verify existing node and chunk survived with null v4 columns
    const node = upgraded.getNode(fileId);
    expect(node).not.toBeNull();
    expect(node!.name).toBe("legacy.txt");
    expect(node!.etag).toBeNull();

    const chunks = upgraded.listChunks(fileId, 1);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.cryptoFileId).toBeNull();
    expect(chunks[0]!.noncePrefix).toBeNull();
    expect(chunks[0]!.cryptoChunkIndex).toBeNull();
    expect(chunks[0]!.cryptoByteOffset).toBeNull();
    expect(chunks[0]!.cryptoIsFinal).toBeNull();

    // Verify new v4 tables work immediately
    const createdKey = upgraded.createS3AccessKey({
      userId: "u1",
      label: "Migrated Key",
      scope: "read",
      allowedBuckets: null,
    });
    expect(createdKey.accessKey.accessKeyId).toMatch(/^DVAK[0-9A-F]{16}$/);

    // Verify schema_meta bumped to '4'
    const verifyDb = new DatabaseSync(dbPath);
    const meta = verifyDb
      .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
      .get() as { value: string };
    verifyDb.close();
    expect(meta.value).toBe("4");

    // Verify legacy chunk still decrypts using node-level fallback
    const mockDiscord = new MockDiscordServer();
    mockDiscord.messages.set("legacy_msg", {
      id: "legacy_msg",
      webhookUrl: POOL_WEBHOOK,
      filename: "legacy.enc",
      bytes: ciphertext,
      cdnUrl: "https://cdn.discordapp.com/attachments/999/legacy_msg/legacy.enc",
      deleted: false,
    });
    const discord = new DiscordClient({ fetchImpl: mockDiscord.fetchImpl });
    const storage = new StorageService(upgraded, discord, {
      port: 0,
      host: "127.0.0.1",
      chunkSizeBytes: 1024,
      minChunkSizeBytes: 512,
      maxChunkSizeBytes: 9_961_472,
      dbPath,
      masterKey: MASTER_KEY_BUF,
      webhookUrls: [POOL_WEBHOOK],
      defaultQuotaBytes: 100000,
      sessionTtlDays: 7,
      trashRetentionDays: 30,
      orphanUploadHours: 6,
      cleanupIntervalMs: 0,
      cookieSecure: "false",
      adminUsername: null,
      adminPassword: null,
    });
    const streamRes = storage.streamFileContent(node!);
    expect(streamRes.headers.get("ETag")).toContain(fileId);
    const downloaded = await streamToBuffer(streamRes.body);
    expect(downloaded.toString("utf8")).toBe(plaintext.toString("utf8"));
  });
});

describe("S3 Access Keys DB lifecycle", () => {
  it("creates, encrypts/decrypts, lists, updates, touches, and revokes keys", () => {
    const { db, user } = createHarness();

    const created = db.createS3AccessKey({
      userId: user.id,
      label: "CI Backup Key",
      scope: "write",
      allowedBuckets: ["backups", "media", "backups"],
    });

    expect(created.accessKey.accessKeyId).toMatch(/^DVAK[0-9A-F]{16}$/);
    expect(created.secretAccessKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.accessKey.scope).toBe("write");
    expect(created.accessKey.allowedBuckets).toEqual(["backups", "media"]);
    expect(created.accessKey.lastUsedAt).toBeNull();

    const fetched = db.getS3AccessKeyByAccessKeyId(created.accessKey.accessKeyId);
    expect(fetched).not.toBeNull();
    expect(fetched!.secretAccessKeyEnc).not.toContain(created.secretAccessKey);
    expect(db.decryptS3AccessKeySecret(fetched!)).toBe(created.secretAccessKey);

    db.touchS3AccessKey(created.accessKey.id);
    const afterTouch = db.getS3AccessKeyByAccessKeyId(created.accessKey.accessKeyId)!;
    expect(afterTouch.lastUsedAt).not.toBeNull();

    const updated = db.updateS3AccessKey(user.id, created.accessKey.id, {
      label: "Read-Only Backup",
      scope: "read",
      allowedBuckets: null,
    });
    expect(updated).not.toBeNull();
    expect(updated!.label).toBe("Read-Only Backup");
    expect(updated!.scope).toBe("read");
    expect(updated!.allowedBuckets).toBeNull();

    const list = db.listS3AccessKeysForUser(user.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(created.accessKey.id);

    expect(db.revokeS3AccessKey("wrong-user", created.accessKey.id)).toBe(false);
    expect(db.revokeS3AccessKey(user.id, created.accessKey.id)).toBe(true);
    expect(db.getS3AccessKeyByAccessKeyId(created.accessKey.accessKeyId)).toBeNull();
    expect(db.listS3AccessKeysForUser(user.id)).toHaveLength(0);
  });
});

describe("S3 Bucket & Object FsService operations", () => {
  it("validates bucket names, puts objects with MD5 ETag, handles BadDigest rollback, copies, lists, and hard-deletes with immediate quota release", async () => {
    const { db, user, fsService, storage, mockDiscord } = createHarness();

    expect(isValidS3BucketName("my-bucket-01")).toBe(true);
    expect(isValidS3BucketName("ab")).toBe(false);
    expect(isValidS3BucketName("MyBucket")).toBe(false);
    expect(isValidS3BucketName("192.168.1.1")).toBe(false);
    expect(isValidS3BucketName("_Shared")).toBe(false);
    expect(isValidS3BucketName("-leading")).toBe(false);

    // Create a Drive folder with spaces (should NOT show up as S3 bucket)
    fsService.createFolder(user.id, null, "Drive Folder");
    const bucket = fsService.createS3Bucket(user.id, "app-assets");
    expect(bucket.name).toBe("app-assets");

    const buckets = fsService.listS3Buckets(user.id);
    expect(buckets.map((b) => b.name)).toEqual(["app-assets"]);

    // Put object with nested folders & valid MD5
    const payload = crypto.randomBytes(3500);
    const expectedMd5 = md5Hex(payload);
    const putRes = await fsService.putS3ObjectStream(
      user.id,
      bucket.id,
      "nested/dir/file.bin",
      "application/octet-stream",
      bufferToStream(payload),
      expectedMd5
    );
    expect(putRes.etag).toBe(expectedMd5);
    expect(putRes.node.etag).toBe(expectedMd5);
    expect(putRes.node.size).toBe(payload.byteLength);
    expect(db.getUserById(user.id)!.usedBytes).toBe(payload.byteLength);

    // Stream back and verify real MD5 ETag header
    const streamed = storage.streamFileContent(putRes.node);
    expect(streamed.headers.get("ETag")).toBe(`"${expectedMd5}"`);
    const downloaded = await streamToBuffer(streamed.body);
    expect(sha256Hex(downloaded)).toBe(sha256Hex(payload));

    // BadDigest mismatch must roll back chunks, Discord messages, and leave no ghost folders
    const badPayload = Buffer.from("corrupted payload bytes");
    const deletedBeforeBad = mockDiscord.deletedMessageIds.length;
    await expect(
      fsService.putS3ObjectStream(
        user.id,
        bucket.id,
        "ghost/sub/bad.txt",
        "text/plain",
        bufferToStream(badPayload),
        "00000000000000000000000000000000"
      )
    ).rejects.toMatchObject({ status: 400, message: "BadDigest" });

    expect(mockDiscord.deletedMessageIds.length).toBeGreaterThan(deletedBeforeBad);
    expect(fsService.resolveS3Object(user.id, bucket.id, "ghost/sub/bad.txt")).toBeNull();
    expect(db.findActiveChildByName(user.id, bucket.id, "ghost")).toBeNull();
    expect(db.getUserById(user.id)!.usedBytes).toBe(payload.byteLength);

    // Copy object to another key
    const copyRes = await fsService.copyS3Object(
      user.id,
      bucket.id,
      "nested/dir/file.bin",
      bucket.id,
      "a-first/copy.bin"
    );
    expect(copyRes.etag).toBe(expectedMd5);
    expect(db.getUserById(user.id)!.usedBytes).toBe(payload.byteLength * 2);

    // Listing is sorted lexicographically by key
    const listed = fsService.listS3BucketObjects(user.id, bucket.id);
    expect(listed.map((o) => o.key)).toEqual(["a-first/copy.bin", "nested/dir/file.bin"]);

    // Non-empty bucket delete returns 409 BucketNotEmpty
    expect(() => fsService.deleteS3Bucket(user.id, "app-assets")).toThrow(FsError);
    try {
      fsService.deleteS3Bucket(user.id, "app-assets");
    } catch (e) {
      expect((e as FsError).status).toBe(409);
      expect((e as FsError).message).toBe("BucketNotEmpty");
    }

    // Hard delete object releases quota & deletes Discord messages immediately
    const deletedBeforeHard = mockDiscord.deletedMessageIds.length;
    expect(await fsService.hardDeleteS3Object(user.id, bucket.id, "nested/dir/file.bin")).toBe(
      true
    );
    expect(await fsService.hardDeleteS3Object(user.id, bucket.id, "nested/dir/file.bin")).toBe(
      false
    );
    expect(mockDiscord.deletedMessageIds.length).toBeGreaterThan(deletedBeforeHard);
    expect(db.getUserById(user.id)!.usedBytes).toBe(payload.byteLength);
  });
});

describe("Zero-reupload S3 Multipart Upload & HTTP 206 Range across parts", () => {
  it("supports out-of-order parts, part overwrite, multi-chunk parts, zero-reupload completion, combined ETag, full SHA-256, and cross-part 206 Range reads", async () => {
    const { db, user, fsService, storage, multipart, mockDiscord } = createHarness({
      chunkSizeBytes: 1024,
      minChunkSizeBytes: 512,
      minPartSizeBytes: 1024,
    });

    fsService.createS3Bucket(user.id, "mp-bucket");
    const upload = multipart.createUpload(user.id, "mp-bucket", "videos/big.bin", "video/mp4");

    // Multi-chunk parts (> chunkSizeBytes = 1024 so every part splits into multiple DV3 chunks!)
    const part1Old = crypto.randomBytes(2100);
    const part1 = crypto.randomBytes(3100); // ~4-5 chunks
    const part2 = crypto.randomBytes(2600); // ~3-4 chunks
    const part3 = crypto.randomBytes(1750); // ~2-3 chunks (final part)
    const unusedPart4 = crypto.randomBytes(1200);

    // Upload out of order: part 3, part 1 (old), overwrite part 1 (new), part 2, unused part 4
    const p3Res = await multipart.uploadPart(
      user.id,
      "mp-bucket",
      "videos/big.bin",
      upload.id,
      3,
      bufferToStream(part3),
      md5Hex(part3)
    );
    await multipart.uploadPart(
      user.id,
      "mp-bucket",
      "videos/big.bin",
      upload.id,
      1,
      bufferToStream(part1Old)
    );

    const deletesBeforeOverwritePart = mockDiscord.deletedMessageIds.length;
    const p1Res = await multipart.uploadPart(
      user.id,
      "mp-bucket",
      "videos/big.bin",
      upload.id,
      1,
      bufferToStream(part1)
    );
    // Overwriting part 1 must have drained part1Old's Discord messages
    expect(mockDiscord.deletedMessageIds.length).toBeGreaterThan(deletesBeforeOverwritePart);

    const p2Res = await multipart.uploadPart(
      user.id,
      "mp-bucket",
      "videos/big.bin",
      upload.id,
      2,
      bufferToStream(part2)
    );
    await multipart.uploadPart(
      user.id,
      "mp-bucket",
      "videos/big.bin",
      upload.id,
      4,
      bufferToStream(unusedPart4)
    );

    // Verify listParts returns parts ordered by partNumber
    expect(
      multipart.listParts(user.id, "mp-bucket", "videos/big.bin", upload.id).map((p) => p.partNumber)
    ).toEqual([1, 2, 3, 4]);

    // Verify InvalidPartOrder and InvalidPart ETag mismatch are rejected without destroying upload
    await expect(
      multipart.completeUpload(user.id, "mp-bucket", "videos/big.bin", upload.id, [
        { partNumber: 2, etag: p2Res.etag },
        { partNumber: 1, etag: p1Res.etag },
      ])
    ).rejects.toMatchObject({ status: 400, message: "InvalidPartOrder" });

    await expect(
      multipart.completeUpload(user.id, "mp-bucket", "videos/big.bin", upload.id, [
        { partNumber: 1, etag: "deadbeefdeadbeefdeadbeefdeadbeef" },
      ])
    ).rejects.toMatchObject({ status: 400, message: "InvalidPart" });

    // Record Discord upload count BEFORE completeUpload to prove ZERO re-uploads!
    const uploadsBeforeComplete = mockDiscord.uploadCount;
    const deletesBeforeComplete = mockDiscord.deletedMessageIds.length;

    const completed = await multipart.completeUpload(
      user.id,
      "mp-bucket",
      "videos/big.bin",
      upload.id,
      [
        { partNumber: 1, etag: `"${p1Res.etag}"` }, // quoted ETag accepted
        { partNumber: 2, etag: p2Res.etag },
        { partNumber: 3, etag: `"${p3Res.etag}"` },
      ]
    );

    // ZERO re-uploads to Discord!
    expect(mockDiscord.uploadCount).toBe(uploadsBeforeComplete);
    // Unused part 4's Discord chunks were drained on completion!
    expect(mockDiscord.deletedMessageIds.length).toBeGreaterThan(deletesBeforeComplete);

    // Verify combined S3 Multipart ETag format: <md5(concat(part_md5_raw))>-3
    const expectedCombinedEtag = `${crypto
      .createHash("md5")
      .update(
        Buffer.concat([
          Buffer.from(p1Res.etag, "hex"),
          Buffer.from(p2Res.etag, "hex"),
          Buffer.from(p3Res.etag, "hex"),
        ])
      )
      .digest("hex")}-3`;

    expect(completed.etag).toBe(expectedCombinedEtag);
    expect(completed.node.etag).toBe(expectedCombinedEtag);

    const expectedFull = Buffer.concat([part1, part2, part3]);
    expect(completed.node.size).toBe(expectedFull.byteLength);
    expect(completed.node.totalChunks).toBeGreaterThanOrEqual(6);
    expect(db.getUserById(user.id)!.usedBytes).toBe(expectedFull.byteLength);

    // Full download SHA-256 verification
    const fullStream = storage.streamFileContent(completed.node);
    expect(fullStream.status).toBe(200);
    expect(fullStream.headers.get("ETag")).toBe(`"${expectedCombinedEtag}"`);
    const fullDownloaded = await streamToBuffer(fullStream.body);
    expect(fullDownloaded.byteLength).toBe(expectedFull.byteLength);
    expect(sha256Hex(fullDownloaded)).toBe(sha256Hex(expectedFull));

    // HTTP 206 Range reads crossing part boundaries!
    const ranges: Array<[number, number]> = [
      // Crosses Part 1 -> Part 2 boundary (3100)
      [part1.byteLength - 200, part1.byteLength + 250],
      // Crosses Part 1 -> Part 2 -> Part 3 (all 3 parts!)
      [1500, part1.byteLength + part2.byteLength + 400],
      // Exact single byte at start of Part 2
      [part1.byteLength, part1.byteLength],
      // Crosses Part 2 -> Part 3 boundary
      [part1.byteLength + part2.byteLength - 100, expectedFull.byteLength - 1],
    ];

    for (const [start, end] of ranges) {
      const ranged = storage.streamFileContent(completed.node, {
        rangeHeader: `bytes=${start}-${end}`,
      });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get("Content-Range")).toBe(
        `bytes ${start}-${end}/${expectedFull.byteLength}`
      );
      const sliceBuf = await streamToBuffer(ranged.body);
      expect(sliceBuf.equals(expectedFull.subarray(start, end + 1))).toBe(true);
    }

    // Suffix byte range crossing Part 2 -> Part 3
    const suffixLen = part3.byteLength + 300;
    const suffixRes = storage.streamFileContent(completed.node, {
      rangeHeader: `bytes=-${suffixLen}`,
    });
    expect(suffixRes.status).toBe(206);
    const suffixBuf = await streamToBuffer(suffixRes.body);
    expect(suffixBuf.equals(expectedFull.subarray(expectedFull.byteLength - suffixLen))).toBe(true);
  });

  it("enforces default 5 MiB minimum non-final part size and cleans up aborted uploads", async () => {
    const { user, fsService, storage, db, mockDiscord } = createHarness();
    // Default constructor uses 5 MiB minPartSizeBytes
    const strictMultipart = new S3MultipartService(db, fsService, storage);
    fsService.createS3Bucket(user.id, "strict-bucket");

    const upload = strictMultipart.createUpload(user.id, "strict-bucket", "small.bin");
    const p1 = await strictMultipart.uploadPart(
      user.id,
      "strict-bucket",
      "small.bin",
      upload.id,
      1,
      bufferToStream(Buffer.alloc(1024, 1))
    );
    const p2 = await strictMultipart.uploadPart(
      user.id,
      "strict-bucket",
      "small.bin",
      upload.id,
      2,
      bufferToStream(Buffer.alloc(512, 2))
    );

    // Non-final part < 5 MiB must throw EntityTooSmall
    await expect(
      strictMultipart.completeUpload(user.id, "strict-bucket", "small.bin", upload.id, [
        { partNumber: 1, etag: p1.etag },
        { partNumber: 2, etag: p2.etag },
      ])
    ).rejects.toMatchObject({ status: 400, message: "EntityTooSmall" });

    // Abort deletes all staged Discord messages and removes upload
    const deletesBeforeAbort = mockDiscord.deletedMessageIds.length;
    const abortRes = await strictMultipart.abortUpload(
      user.id,
      "strict-bucket",
      "small.bin",
      upload.id
    );
    expect(abortRes.deletedMessages).toBeGreaterThanOrEqual(2);
    expect(mockDiscord.deletedMessageIds.length).toBeGreaterThan(deletesBeforeAbort);
    expect(db.getS3MultipartUpload(upload.id)).toBeNull();
  });
});

describe("CleanupService S3 multipart expiration", () => {
  it("purges expired S3 multipart uploads without harming active ones whose earlier parts are older than orphanUploadHours", async () => {
    const { db, dbPath, user, fsService, multipart, cleanup, mockDiscord } = createHarness({
      minPartSizeBytes: 100,
    });

    fsService.createS3Bucket(user.id, "cleanup-bucket");

    const expiredUpload = multipart.createUpload(user.id, "cleanup-bucket", "expired.bin");
    await multipart.uploadPart(
      user.id,
      "cleanup-bucket",
      "expired.bin",
      expiredUpload.id,
      1,
      bufferToStream(crypto.randomBytes(1500))
    );

    const activeUpload = multipart.createUpload(user.id, "cleanup-bucket", "active.bin");
    const activePart1 = await multipart.uploadPart(
      user.id,
      "cleanup-bucket",
      "active.bin",
      activeUpload.id,
      1,
      bufferToStream(crypto.randomBytes(1500))
    );

    // Simulate timestamps:
    // - expiredUpload updated_at = 10h ago
    // - activeUpload Part 1 staging node updated_at = 10h ago, BUT activeUpload updated_at = 1h ago!
    const nowMs = Date.now();
    const tenHoursAgo = new Date(nowMs - 10 * 3600_000).toISOString();
    const oneHourAgo = new Date(nowMs - 1 * 3600_000).toISOString();

    const activeParts = db.listS3MultipartParts(activeUpload.id);
    expect(activeParts).toHaveLength(1);
    const activePart1StagingId = activeParts[0]!.stagingNodeId;

    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare(`UPDATE s3_multipart_uploads SET updated_at = ? WHERE id = ?`)
      .run(tenHoursAgo, expiredUpload.id);
    rawDb
      .prepare(`UPDATE s3_multipart_uploads SET updated_at = ? WHERE id = ?`)
      .run(oneHourAgo, activeUpload.id);
    rawDb
      .prepare(`UPDATE nodes SET updated_at = ? WHERE id = ?`)
      .run(tenHoursAgo, activePart1StagingId);
    rawDb.close();

    const deletesBeforeCleanup = mockDiscord.deletedMessageIds.length;
    const res = await cleanup.runCleanupPass(nowMs);

    expect(res.purgedS3MultipartUploads).toBe(1);
    expect(res.purgedOrphans).toBe(0);
    expect(mockDiscord.deletedMessageIds.length).toBeGreaterThan(deletesBeforeCleanup);

    // Expired upload is gone; active upload and its older Part 1 staging node are completely intact!
    expect(db.getS3MultipartUpload(expiredUpload.id)).toBeNull();
    expect(db.getS3MultipartUpload(activeUpload.id)).not.toBeNull();
    expect(db.getNode(activePart1StagingId)).not.toBeNull();

    // Active upload can still complete cleanly!
    const completed = await multipart.completeUpload(
      user.id,
      "cleanup-bucket",
      "active.bin",
      activeUpload.id,
      [{ partNumber: 1, etag: activePart1.etag }]
    );
    expect(completed.node.size).toBe(1500);
  });
});
