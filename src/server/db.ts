import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_USER_QUOTA_BYTES } from "../shared/crypto.js";
import type {
  AdminMimeBreakdownItem,
  AdminStatsResponse,
  AdminUserUsageItem,
  AppPasswordDto,
  AppPasswordScope,
  AppSettings,
  AuditLogDto,
  CreateS3AccessKeyResponse,
  InternalShareDto,
  NodeDto,
  NodeStatus,
  NodeType,
  PublicLinkDto,
  S3AccessKeyDto,
  S3AccessKeyScope,
  SharePermission,
  UserPublic,
  UserRole,
  WebhookDto,
} from "../shared/types.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { extractWebhookId, redactWebhookSecrets } from "./discord.js";

export interface UserRecord {
  id: string;
  username: string;
  passwordHash: string;
  role: UserRole;
  quotaBytes: number;
  usedBytes: number;
  byoWebhookEnc: string | null;
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
  userAgent: string | null;
}

export interface AppPasswordRecord {
  id: string;
  userId: string;
  label: string;
  prefix: string;
  secretHash: string;
  scope: AppPasswordScope;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface WebhookRecord {
  id: string;
  label: string;
  urlEnc: string;
  enabled: boolean;
  lastStatus: number | null;
  lastCheckedAt: string | null;
  createdAt: string;
}

export interface NodeRecord {
  id: string;
  ownerId: string;
  parentId: string | null;
  name: string;
  type: NodeType;
  mimeType: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  noncePrefix: string | null;
  activeGeneration: number;
  nextGeneration: number;
  cryptoFileId: string | null;
  etag: string | null;
  status: NodeStatus;
  trashedAt: string | null;
  trashBatchId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChunkRecord {
  nodeId: string;
  generation: number;
  chunkIndex: number;
  byteOffset: number;
  messageId: string;
  webhookId: string | null;
  webhookUrlEnc: string;
  plaintextSize: number;
  ciphertextSize: number;
  cdnUrl: string | null;
  cdnExpiresAt: number | null;
  cryptoFileId: string | null;
  noncePrefix: string | null;
  cryptoChunkIndex: number | null;
  cryptoByteOffset: number | null;
  cryptoIsFinal: boolean | null;
}

export interface S3AccessKeyRecord {
  id: string;
  userId: string;
  label: string;
  accessKeyId: string;
  secretAccessKeyEnc: string;
  scope: S3AccessKeyScope;
  allowedBuckets: string[] | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface S3MultipartUploadRecord {
  id: string;
  userId: string;
  bucketName: string;
  objectKey: string;
  mimeType: string;
  createdAt: string;
  updatedAt: string;
}

export interface S3MultipartPartRecord {
  uploadId: string;
  partNumber: number;
  stagingNodeId: string;
  size: number;
  etagMd5: string;
  createdAt: string;
}

export interface PendingDiscordDeleteRecord {
  id: number;
  messageId: string;
  webhookUrlEnc: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

export interface ShareRecord {
  id: string;
  nodeId: string;
  ownerId: string;
  targetUserId: string;
  permission: SharePermission;
  createdAt: string;
}

export interface PublicLinkRecord {
  id: string;
  token: string;
  nodeId: string;
  ownerId: string;
  passwordHash: string | null;
  expiresAt: string | null;
  downloadCount: number;
  createdAt: string;
}

export interface WebDavLockRecord {
  token: string;
  canonicalKey: string;
  principalId: string;
  scope: string;
  depth: string;
  ownerInfo: string | null;
  expiresAt: number;
  createdAt: string;
}

export interface WebDavPropertyRecord {
  nodeId: string;
  namespace: string;
  name: string;
  valueXml: string;
  nsMapJson: string | null;
}

export interface UploadSessionRecord {
  id: string;
  stagingNodeId: string;
  actorUserId: string;
  ownerId: string;
  targetParentId: string | null;
  targetName: string;
  mimeType: string;
  overwrite: boolean;
  expectedSize: number;
  chunkPlanJson: string;
  createdAt: string;
  updatedAt: string;
}

const WEBHOOK_SECRET_CTX = "webhook_url";
const BYO_WEBHOOK_SECRET_CTX = "user_byo_webhook";
const CHUNK_WEBHOOK_SECRET_CTX = "chunk_webhook_url";
const S3_SECRET_KEY_CTX = "s3_secret_key";

function toUserRecord(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row.id),
    username: String(row.username),
    passwordHash: String(row.password_hash),
    role: row.role as UserRole,
    quotaBytes: Number(row.quota_bytes),
    usedBytes: Number(row.used_bytes),
    byoWebhookEnc: row.byo_webhook_enc ? String(row.byo_webhook_enc) : null,
    disabled: Boolean(row.disabled),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function toUserPublic(user: UserRecord): UserPublic {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    quotaBytes: user.quotaBytes,
    usedBytes: user.usedBytes,
    byoWebhookConfigured: Boolean(user.byoWebhookEnc),
    disabled: user.disabled,
    createdAt: user.createdAt,
  };
}

function toNodeRecord(row: Record<string, unknown>): NodeRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    parentId: row.parent_id ? String(row.parent_id) : null,
    name: String(row.name),
    type: row.type as NodeType,
    mimeType: String(row.mime_type),
    size: Number(row.size),
    chunkSize: Number(row.chunk_size),
    totalChunks: Number(row.total_chunks),
    noncePrefix: row.nonce_prefix ? String(row.nonce_prefix) : null,
    activeGeneration: Number(row.active_generation ?? 1),
    nextGeneration: Number(row.next_generation ?? row.active_generation ?? 1),
    cryptoFileId: row.crypto_file_id ? String(row.crypto_file_id) : null,
    etag: row.etag ? String(row.etag) : null,
    status: row.status as NodeStatus,
    trashedAt: row.trashed_at ? String(row.trashed_at) : null,
    trashBatchId: row.trash_batch_id ? String(row.trash_batch_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function toNodeDto(node: NodeRecord, extra?: Partial<NodeDto>): NodeDto {
  return {
    id: node.id,
    ownerId: node.ownerId,
    parentId: node.parentId,
    name: node.name,
    type: node.type,
    mimeType: node.mimeType,
    size: node.size,
    totalChunks: node.totalChunks,
    status: node.status,
    trashedAt: node.trashedAt,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    ...extra,
  };
}

function toChunkRecord(row: Record<string, unknown>): ChunkRecord {
  return {
    nodeId: String(row.node_id),
    generation: Number(row.generation ?? 1),
    chunkIndex: Number(row.chunk_index),
    byteOffset: Number(row.byte_offset ?? 0),
    messageId: String(row.message_id),
    webhookId: row.webhook_id ? String(row.webhook_id) : null,
    webhookUrlEnc: String(row.webhook_url_enc),
    plaintextSize: Number(row.plaintext_size),
    ciphertextSize: Number(row.ciphertext_size),
    cdnUrl: row.cdn_url ? String(row.cdn_url) : null,
    cdnExpiresAt:
      row.cdn_expires_at === null || row.cdn_expires_at === undefined
        ? null
        : Number(row.cdn_expires_at),
    cryptoFileId: row.crypto_file_id ? String(row.crypto_file_id) : null,
    noncePrefix: row.nonce_prefix ? String(row.nonce_prefix) : null,
    cryptoChunkIndex:
      row.crypto_chunk_index === null || row.crypto_chunk_index === undefined
        ? null
        : Number(row.crypto_chunk_index),
    cryptoByteOffset:
      row.crypto_byte_offset === null || row.crypto_byte_offset === undefined
        ? null
        : Number(row.crypto_byte_offset),
    cryptoIsFinal:
      row.crypto_is_final === null || row.crypto_is_final === undefined
        ? null
        : Boolean(row.crypto_is_final),
  };
}

function toS3AccessKeyRecord(row: Record<string, unknown>): S3AccessKeyRecord {
  let allowedBuckets: string[] | null = null;
  if (row.allowed_buckets_json !== null && row.allowed_buckets_json !== undefined) {
    try {
      const parsed = JSON.parse(String(row.allowed_buckets_json));
      if (Array.isArray(parsed)) {
        allowedBuckets = parsed.map((v) => String(v));
      }
    } catch {
      allowedBuckets = null;
    }
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    label: String(row.label),
    accessKeyId: String(row.access_key_id),
    secretAccessKeyEnc: String(row.secret_access_key_enc),
    scope: row.scope as S3AccessKeyScope,
    allowedBuckets,
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    createdAt: String(row.created_at),
  };
}

export function toS3AccessKeyDto(record: S3AccessKeyRecord): S3AccessKeyDto {
  return {
    id: record.id,
    label: record.label,
    accessKeyId: record.accessKeyId,
    scope: record.scope,
    allowedBuckets: record.allowedBuckets,
    lastUsedAt: record.lastUsedAt,
    createdAt: record.createdAt,
  };
}

function toS3MultipartUploadRecord(row: Record<string, unknown>): S3MultipartUploadRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    bucketName: String(row.bucket_name),
    objectKey: String(row.object_key),
    mimeType: String(row.mime_type),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toS3MultipartPartRecord(row: Record<string, unknown>): S3MultipartPartRecord {
  return {
    uploadId: String(row.upload_id),
    partNumber: Number(row.part_number),
    stagingNodeId: String(row.staging_node_id),
    size: Number(row.size),
    etagMd5: String(row.etag_md5),
    createdAt: String(row.created_at),
  };
}

function toWebDavLockRecord(row: Record<string, unknown>): WebDavLockRecord {
  return {
    token: String(row.token),
    canonicalKey: String(row.canonical_key),
    principalId: String(row.principal_id),
    scope: String(row.scope),
    depth: String(row.depth),
    ownerInfo: row.owner_info ? String(row.owner_info) : null,
    expiresAt: Number(row.expires_at),
    createdAt: String(row.created_at),
  };
}

function toUploadSessionRecord(row: Record<string, unknown>): UploadSessionRecord {
  return {
    id: String(row.id),
    stagingNodeId: String(row.staging_node_id),
    actorUserId: String(row.actor_user_id),
    ownerId: String(row.owner_id),
    targetParentId: row.target_parent_id ? String(row.target_parent_id) : null,
    targetName: String(row.target_name),
    mimeType: String(row.mime_type),
    overwrite: Boolean(row.overwrite),
    expectedSize: Number(row.expected_size),
    chunkPlanJson: String(row.chunk_plan_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function categorizeMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.startsWith("video/")) return "Video";
  if (lower.startsWith("image/")) return "Images";
  if (lower.startsWith("audio/")) return "Audio";
  if (
    lower.startsWith("text/") ||
    lower === "application/pdf" ||
    lower === "application/json" ||
    lower === "application/xml"
  ) {
    return "Documents";
  }
  if (lower.includes("zip") || lower.includes("tar") || lower.includes("gzip") || lower.includes("7z")) {
    return "Archives";
  }
  return "Other";
}

export interface VaultDbOptions {
  defaultQuotaBytes?: number;
  trashRetentionDays?: number;
  orphanUploadHours?: number;
}

export class VaultDb {
  private readonly db: DatabaseSync;
  private readonly masterKey: Buffer;
  private readonly dbPath: string;
  private webhookPoolVersion = 0;

  constructor(dbPath: string, masterKey: Buffer, options: VaultDbOptions = {}) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const parentDir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(parentDir, { recursive: true });
    }
    this.masterKey = masterKey;
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.migrate(options);
  }

  private migrate(options: VaultDbOptions): void {
    const existingTables = new Set(
      (
        this.db
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .all() as unknown as Array<{ name: string }>
      ).map((r) => r.name)
    );

    // NEVER auto-drop legacy POC tables; refuse safely to prevent destroying user metadata/Discord references
    if (existingTables.has("files") && !existingTables.has("users")) {
      this.db.close();
      throw new Error(
        `Incompatible legacy DiscordVault POC database detected at "${this.dbPath}". ` +
          `Back up the existing database and configure a separate DB_PATH (e.g. ./data/vault-v2.sqlite) before starting DiscordVault.`
      );
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
        quota_bytes INTEGER NOT NULL,
        used_bytes INTEGER NOT NULL DEFAULT 0,
        byo_webhook_enc TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        user_agent TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS app_passwords (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        prefix TEXT NOT NULL,
        secret_hash TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL CHECK(scope IN ('read', 'write')),
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_passwords_user ON app_passwords(user_id);

      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        url_enc TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_status INTEGER,
        last_checked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('file', 'folder')),
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size INTEGER NOT NULL DEFAULT 0,
        chunk_size INTEGER NOT NULL DEFAULT 0,
        total_chunks INTEGER NOT NULL DEFAULT 0,
        nonce_prefix TEXT,
        active_generation INTEGER NOT NULL DEFAULT 1,
        next_generation INTEGER NOT NULL DEFAULT 1,
        crypto_file_id TEXT,
        etag TEXT,
        status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('uploading', 'ready')),
        trashed_at TEXT,
        trash_batch_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_owner_parent ON nodes(owner_id, parent_id, trashed_at);
      CREATE INDEX IF NOT EXISTS idx_nodes_owner_trash ON nodes(owner_id, trashed_at);
      CREATE INDEX IF NOT EXISTS idx_nodes_status_updated ON nodes(status, updated_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_nodes_unique_active_name
        ON nodes(owner_id, COALESCE(parent_id, ''), name)
        WHERE trashed_at IS NULL AND status = 'ready';

      CREATE TABLE IF NOT EXISTS chunks (
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL DEFAULT 1,
        chunk_index INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        message_id TEXT NOT NULL,
        webhook_id TEXT REFERENCES webhooks(id) ON DELETE SET NULL,
        webhook_url_enc TEXT NOT NULL,
        plaintext_size INTEGER NOT NULL,
        ciphertext_size INTEGER NOT NULL,
        cdn_url TEXT,
        cdn_expires_at INTEGER,
        crypto_file_id TEXT,
        nonce_prefix TEXT,
        crypto_chunk_index INTEGER,
        crypto_byte_offset INTEGER,
        crypto_is_final INTEGER,
        PRIMARY KEY (node_id, generation, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS s3_access_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        access_key_id TEXT NOT NULL UNIQUE,
        secret_access_key_enc TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('read', 'write')),
        allowed_buckets_json TEXT,
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_s3_access_keys_user ON s3_access_keys(user_id);

      CREATE TABLE IF NOT EXISTS s3_multipart_uploads (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        bucket_name TEXT NOT NULL,
        object_key TEXT NOT NULL,
        mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_s3_multipart_uploads_user_bucket ON s3_multipart_uploads(user_id, bucket_name);
      CREATE INDEX IF NOT EXISTS idx_s3_multipart_uploads_updated ON s3_multipart_uploads(updated_at);

      CREATE TABLE IF NOT EXISTS s3_multipart_parts (
        upload_id TEXT NOT NULL REFERENCES s3_multipart_uploads(id) ON DELETE CASCADE,
        part_number INTEGER NOT NULL CHECK(part_number >= 1 AND part_number <= 10000),
        staging_node_id TEXT NOT NULL UNIQUE REFERENCES nodes(id) ON DELETE CASCADE,
        size INTEGER NOT NULL,
        etag_md5 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (upload_id, part_number)
      );

      CREATE TABLE IF NOT EXISTS pending_discord_deletes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL,
        webhook_url_enc TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_sessions (
        id TEXT PRIMARY KEY,
        staging_node_id TEXT NOT NULL UNIQUE REFERENCES nodes(id) ON DELETE CASCADE,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_parent_id TEXT,
        target_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        overwrite INTEGER NOT NULL DEFAULT 0,
        expected_size INTEGER NOT NULL,
        chunk_plan_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_sessions_staging ON upload_sessions(staging_node_id);
      CREATE INDEX IF NOT EXISTS idx_upload_sessions_actor ON upload_sessions(actor_user_id);

      CREATE TABLE IF NOT EXISTS shares (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        permission TEXT NOT NULL CHECK(permission IN ('read', 'write')),
        created_at TEXT NOT NULL,
        UNIQUE(node_id, target_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_shares_target ON shares(target_user_id);
      CREATE INDEX IF NOT EXISTS idx_shares_owner ON shares(owner_id);

      CREATE TABLE IF NOT EXISTS public_links (
        id TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        password_hash TEXT,
        expires_at TEXT,
        download_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_public_links_node ON public_links(node_id);

      CREATE TABLE IF NOT EXISTS webdav_locks (
        token TEXT PRIMARY KEY,
        canonical_key TEXT NOT NULL,
        principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        scope TEXT NOT NULL DEFAULT 'exclusive',
        depth TEXT NOT NULL DEFAULT '0',
        owner_info TEXT,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webdav_properties (
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        namespace TEXT NOT NULL,
        name TEXT NOT NULL,
        value_xml TEXT NOT NULL,
        ns_map_json TEXT,
        PRIMARY KEY (node_id, namespace, name)
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        username TEXT,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        detail TEXT,
        ip TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
    `);

    // Transactional schema upgrade for existing v2/early-v3 application databases
    this.upgradeExistingSchema();

    // Ensure v3 indexes exist after upgrade
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_chunks_node_gen_offset
        ON chunks(node_id, generation, byte_offset);
      CREATE INDEX IF NOT EXISTS idx_webdav_locks_key
        ON webdav_locks(canonical_key);
    `);

    this.db
      .prepare(`INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('version', '4')`)
      .run();

    const defaultSettings: Record<string, string> = {
      allow_public_signup: "false",
      allow_user_byo_webhook: "true",
      default_quota_bytes: String(options.defaultQuotaBytes ?? DEFAULT_USER_QUOTA_BYTES),
      trash_retention_days: String(options.trashRetentionDays ?? 30),
      orphan_upload_hours: String(options.orphanUploadHours ?? 6),
    };
    const insertSetting = this.db.prepare(
      `INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`
    );
    for (const [k, v] of Object.entries(defaultSettings)) {
      insertSetting.run(k, v);
    }
  }

  private getTableColumns(table: string): Set<string> {
    const rows = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as unknown as Array<{ name: string }>;
    return new Set(rows.map((r) => r.name));
  }

  private upgradeExistingSchema(): void {
    const nodeCols = this.getTableColumns("nodes");
    const chunkCols = this.getTableColumns("chunks");
    const lockCols = this.getTableColumns("webdav_locks");
    const propCols = this.getTableColumns("webdav_properties");

    const needsUpgrade =
      !nodeCols.has("active_generation") ||
      !nodeCols.has("next_generation") ||
      !nodeCols.has("crypto_file_id") ||
      !nodeCols.has("etag") ||
      !nodeCols.has("trash_batch_id") ||
      !chunkCols.has("generation") ||
      !chunkCols.has("byte_offset") ||
      !chunkCols.has("crypto_file_id") ||
      !chunkCols.has("nonce_prefix") ||
      !chunkCols.has("crypto_chunk_index") ||
      !chunkCols.has("crypto_byte_offset") ||
      !chunkCols.has("crypto_is_final") ||
      !lockCols.has("canonical_key") ||
      !propCols.has("ns_map_json");

    if (!needsUpgrade) {
      return;
    }

    this.transaction(() => {
      if (!nodeCols.has("active_generation")) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN active_generation INTEGER NOT NULL DEFAULT 1;`);
      }
      if (!nodeCols.has("next_generation")) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN next_generation INTEGER NOT NULL DEFAULT 1;`);
        this.db.exec(`UPDATE nodes SET next_generation = active_generation;`);
      }
      if (!nodeCols.has("crypto_file_id")) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN crypto_file_id TEXT;`);
      }
      if (!nodeCols.has("etag")) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN etag TEXT;`);
      }
      if (!nodeCols.has("trash_batch_id")) {
        this.db.exec(`ALTER TABLE nodes ADD COLUMN trash_batch_id TEXT;`);
      }

      if (!chunkCols.has("generation") || !chunkCols.has("byte_offset")) {
        this.db.exec(`
          CREATE TABLE chunks_v3 (
            node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
            generation INTEGER NOT NULL DEFAULT 1,
            chunk_index INTEGER NOT NULL,
            byte_offset INTEGER NOT NULL DEFAULT 0,
            message_id TEXT NOT NULL,
            webhook_id TEXT REFERENCES webhooks(id) ON DELETE SET NULL,
            webhook_url_enc TEXT NOT NULL,
            plaintext_size INTEGER NOT NULL,
            ciphertext_size INTEGER NOT NULL,
            cdn_url TEXT,
            cdn_expires_at INTEGER,
            crypto_file_id TEXT,
            nonce_prefix TEXT,
            crypto_chunk_index INTEGER,
            crypto_byte_offset INTEGER,
            crypto_is_final INTEGER,
            PRIMARY KEY (node_id, generation, chunk_index)
          );
          INSERT INTO chunks_v3 (
            node_id, generation, chunk_index, byte_offset, message_id, webhook_id,
            webhook_url_enc, plaintext_size, ciphertext_size, cdn_url, cdn_expires_at
          )
          SELECT
            node_id,
            1,
            chunk_index,
            COALESCE(
              SUM(plaintext_size) OVER (
                PARTITION BY node_id
                ORDER BY chunk_index ASC
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ),
              0
            ),
            message_id,
            webhook_id,
            webhook_url_enc,
            plaintext_size,
            ciphertext_size,
            cdn_url,
            cdn_expires_at
          FROM chunks;
          DROP TABLE chunks;
          ALTER TABLE chunks_v3 RENAME TO chunks;
        `);
      } else {
        if (!chunkCols.has("crypto_file_id")) {
          this.db.exec(`ALTER TABLE chunks ADD COLUMN crypto_file_id TEXT;`);
        }
        if (!chunkCols.has("nonce_prefix")) {
          this.db.exec(`ALTER TABLE chunks ADD COLUMN nonce_prefix TEXT;`);
        }
        if (!chunkCols.has("crypto_chunk_index")) {
          this.db.exec(`ALTER TABLE chunks ADD COLUMN crypto_chunk_index INTEGER;`);
        }
        if (!chunkCols.has("crypto_byte_offset")) {
          this.db.exec(`ALTER TABLE chunks ADD COLUMN crypto_byte_offset INTEGER;`);
        }
        if (!chunkCols.has("crypto_is_final")) {
          this.db.exec(`ALTER TABLE chunks ADD COLUMN crypto_is_final INTEGER;`);
        }
      }

      if (!lockCols.has("canonical_key")) {
        const now = Date.now();
        const oldLocks = this.db
          .prepare(
            `SELECT token, node_path, owner_id, scope, depth, owner_info, expires_at, created_at
             FROM webdav_locks WHERE expires_at > ?`
          )
          .all(now) as unknown as Array<{
          token: string;
          node_path: string;
          owner_id: string;
          scope: string;
          depth: string;
          owner_info: string | null;
          expires_at: number;
          created_at: string;
        }>;

        this.db.exec(`
          DROP TABLE webdav_locks;
          CREATE TABLE webdav_locks (
            token TEXT PRIMARY KEY,
            canonical_key TEXT NOT NULL,
            principal_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            scope TEXT NOT NULL DEFAULT 'exclusive',
            depth TEXT NOT NULL DEFAULT '0',
            owner_info TEXT,
            expires_at INTEGER NOT NULL,
            created_at TEXT NOT NULL
          );
        `);

        const insertMigratedLock = this.db.prepare(
          `INSERT OR REPLACE INTO webdav_locks (token, canonical_key, principal_id, scope, depth, owner_info, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        );

        for (const old of oldLocks) {
          const segs = old.node_path.split("/").filter((s) => s.length > 0);
          let canonicalKey: string | null = null;

          if (segs.length === 0) {
            canonicalKey = `root:${old.owner_id}`;
          } else if (segs[0] === "_Shared") {
            if (segs.length === 1) {
              canonicalKey = `shared-root:${old.owner_id}`;
            } else {
              // Resolve legacy _Shared mount path against shares received by old.owner_id
              const shareRows = this.db
                .prepare(
                  `SELECT s.node_id, n.name AS node_name, n.owner_id AS node_owner_id, ou.username AS owner_username
                   FROM shares s
                   JOIN nodes n ON n.id = s.node_id
                   JOIN users ou ON ou.id = s.owner_id
                   WHERE s.target_user_id = ? AND n.trashed_at IS NULL AND n.status = 'ready'
                   ORDER BY s.created_at DESC`
                )
                .all(old.owner_id) as unknown as Array<{
                node_id: string;
                node_name: string;
                node_owner_id: string;
                owner_username: string;
              }>;
              const nameCounts = new Map<string, number>();
              for (const sr of shareRows) {
                nameCounts.set(sr.node_name, (nameCounts.get(sr.node_name) ?? 0) + 1);
              }
              // Match strictly on exact legacy display name first (before any literal fallback)
              const matched =
                shareRows.find((sr) => {
                  const disp =
                    (nameCounts.get(sr.node_name) ?? 0) > 1
                      ? `${sr.node_name} (${sr.owner_username})`
                      : sr.node_name;
                  return disp === segs[1];
                }) ?? shareRows.find((sr) => sr.node_name === segs[1]);
              if (matched) {
                let currId = matched.node_id;
                let resolved = true;
                for (let i = 2; i < segs.length; i++) {
                  const seg = segs[i]!;
                  const child = this.db
                    .prepare(
                      `SELECT id FROM nodes WHERE owner_id = ? AND parent_id = ? AND name = ? AND trashed_at IS NULL AND status = 'ready'`
                    )
                    .get(matched.node_owner_id, currId, seg) as { id: string } | undefined;
                  if (child) {
                    currId = child.id;
                  } else if (i === segs.length - 1) {
                    canonicalKey = `pending:node:${currId}/${seg}`;
                    resolved = false;
                    break;
                  } else {
                    resolved = false;
                    break;
                  }
                }
                if (resolved) {
                  canonicalKey = `node:${currId}`;
                }
              }
            }
          } else {
            let parentId: string | null = null;
            let resolved = true;
            for (let i = 0; i < segs.length; i++) {
              const seg = segs[i]!;
              const child: { id: string } | undefined =
                parentId === null
                  ? (this.db
                      .prepare(
                        `SELECT id FROM nodes WHERE owner_id = ? AND parent_id IS NULL AND name = ? AND trashed_at IS NULL AND status = 'ready'`
                      )
                      .get(old.owner_id, seg) as { id: string } | undefined)
                  : (this.db
                      .prepare(
                        `SELECT id FROM nodes WHERE owner_id = ? AND parent_id = ? AND name = ? AND trashed_at IS NULL AND status = 'ready'`
                      )
                      .get(old.owner_id, parentId, seg) as { id: string } | undefined);
              if (child) {
                parentId = child.id;
              } else if (i === segs.length - 1) {
                const parentKey = parentId ? `node:${parentId}` : `root:${old.owner_id}`;
                canonicalKey = `pending:${parentKey}/${seg}`;
                resolved = false;
                break;
              } else {
                resolved = false;
                break;
              }
            }
            if (resolved && parentId) {
              canonicalKey = `node:${parentId}`;
            }
          }

          if (canonicalKey) {
            insertMigratedLock.run(
              old.token,
              canonicalKey,
              old.owner_id,
              old.scope,
              old.depth,
              old.owner_info,
              Number(old.expires_at),
              old.created_at
            );
          }
        }
      }

      if (!propCols.has("ns_map_json")) {
        this.db.exec(`ALTER TABLE webdav_properties ADD COLUMN ns_map_json TEXT;`);
      }
    });
  }

  // --- Transactions ---
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // --- Settings ---
  getSettings(): AppSettings {
    const rows = this.db
      .prepare(`SELECT key, value FROM settings`)
      .all() as unknown as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      allowPublicSignup: map.get("allow_public_signup") === "true",
      allowUserByoWebhook: map.get("allow_user_byo_webhook") !== "false",
      defaultQuotaBytes: Number(map.get("default_quota_bytes") ?? DEFAULT_USER_QUOTA_BYTES),
      trashRetentionDays: Number(map.get("trash_retention_days") ?? 30),
      orphanUploadHours: Number(map.get("orphan_upload_hours") ?? 6),
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const upsert = this.db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    );
    if (patch.allowPublicSignup !== undefined) {
      upsert.run("allow_public_signup", patch.allowPublicSignup ? "true" : "false");
    }
    if (patch.allowUserByoWebhook !== undefined) {
      upsert.run("allow_user_byo_webhook", patch.allowUserByoWebhook ? "true" : "false");
    }
    if (patch.defaultQuotaBytes !== undefined) {
      upsert.run("default_quota_bytes", String(Math.max(0, Math.floor(patch.defaultQuotaBytes))));
    }
    if (patch.trashRetentionDays !== undefined) {
      upsert.run("trash_retention_days", String(Math.max(1, Math.floor(patch.trashRetentionDays))));
    }
    if (patch.orphanUploadHours !== undefined) {
      upsert.run("orphan_upload_hours", String(Math.max(1, Math.floor(patch.orphanUploadHours))));
    }
    return this.getSettings();
  }

  // --- Users ---
  countUsers(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM users`).get() as { cnt: number };
    return Number(row.cnt);
  }

  createUser(input: {
    id?: string;
    username: string;
    passwordHash: string;
    role: UserRole;
    quotaBytes: number;
  }): UserRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, quota_bytes, used_bytes, disabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`
      )
      .run(id, input.username.trim(), input.passwordHash, input.role, input.quotaBytes, now, now);
    return this.getUserById(id)!;
  }

  getUserById(id: string): UserRecord | null {
    const row = this.db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toUserRecord(row) : null;
  }

  getUserByUsername(username: string): UserRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM users WHERE username = ? COLLATE NOCASE`)
      .get(username.trim()) as Record<string, unknown> | undefined;
    return row ? toUserRecord(row) : null;
  }

  listUsers(): UserRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM users ORDER BY created_at ASC`)
      .all() as unknown as Array<Record<string, unknown>>;
    return rows.map(toUserRecord);
  }

  updateUser(
    id: string,
    patch: {
      role?: UserRole;
      quotaBytes?: number;
      disabled?: boolean;
      passwordHash?: string;
    }
  ): UserRecord | null {
    const existing = this.getUserById(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE users SET role = ?, quota_bytes = ?, disabled = ?, password_hash = ?, updated_at = ? WHERE id = ?`
      )
      .run(
        patch.role ?? existing.role,
        patch.quotaBytes ?? existing.quotaBytes,
        patch.disabled !== undefined ? (patch.disabled ? 1 : 0) : existing.disabled ? 1 : 0,
        patch.passwordHash ?? existing.passwordHash,
        now,
        id
      );
    return this.getUserById(id);
  }

  setUserByoWebhook(userId: string, webhookUrl: string | null): UserRecord | null {
    const enc = webhookUrl ? encryptSecret(this.masterKey, webhookUrl, BYO_WEBHOOK_SECRET_CTX) : null;
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`UPDATE users SET byo_webhook_enc = ?, updated_at = ? WHERE id = ?`)
      .run(enc, now, userId);
    if (Number(res.changes) === 0) return null;
    return this.getUserById(userId);
  }

  getUserByoWebhookDecrypted(userId: string): string | null {
    const user = this.getUserById(userId);
    if (!user?.byoWebhookEnc) return null;
    return decryptSecret(this.masterKey, user.byoWebhookEnc, BYO_WEBHOOK_SECRET_CTX);
  }

  deleteUser(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  recalculateUserUsage(userId: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(size), 0) AS total FROM nodes WHERE owner_id = ? AND type = 'file' AND status = 'ready'`
      )
      .get(userId) as { total: number };
    const total = Number(row.total);
    this.db.prepare(`UPDATE users SET used_bytes = ? WHERE id = ?`).run(total, userId);
    return total;
  }

  // --- Sessions ---
  createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: string;
    userAgent?: string | null;
  }): SessionRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at, last_seen_at, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.userId, input.tokenHash, input.expiresAt, now, now, input.userAgent ?? null);
    return {
      id,
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      createdAt: now,
      lastSeenAt: now,
      userAgent: input.userAgent ?? null,
    };
  }

  getSessionByTokenHash(tokenHash: string): SessionRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM sessions WHERE token_hash = ?`)
      .get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      userId: String(row.user_id),
      tokenHash: String(row.token_hash),
      expiresAt: String(row.expires_at),
      createdAt: String(row.created_at),
      lastSeenAt: String(row.last_seen_at),
      userAgent: row.user_agent ? String(row.user_agent) : null,
    };
  }

  touchSession(id: string): void {
    this.db
      .prepare(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  deleteSessionByTokenHash(tokenHash: string): void {
    this.db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash);
  }

  deleteUserSessions(userId: string, exceptSessionId?: string): void {
    if (exceptSessionId) {
      this.db
        .prepare(`DELETE FROM sessions WHERE user_id = ? AND id != ?`)
        .run(userId, exceptSessionId);
    } else {
      this.db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
    }
  }

  purgeExpiredSessions(): number {
    const res = this.db
      .prepare(`DELETE FROM sessions WHERE expires_at <= ?`)
      .run(new Date().toISOString());
    return Number(res.changes);
  }

  // --- WebDAV App Passwords ---
  createAppPassword(input: {
    userId: string;
    label: string;
    prefix: string;
    secretHash: string;
    scope: AppPasswordScope;
  }): AppPasswordDto {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_passwords (id, user_id, label, prefix, secret_hash, scope, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.userId, input.label.trim(), input.prefix, input.secretHash, input.scope, now);
    return {
      id,
      label: input.label.trim(),
      prefix: input.prefix,
      scope: input.scope,
      lastUsedAt: null,
      createdAt: now,
    };
  }

  listAppPasswords(userId: string): AppPasswordDto[] {
    const rows = this.db
      .prepare(
        `SELECT id, label, prefix, scope, last_used_at, created_at FROM app_passwords WHERE user_id = ? ORDER BY created_at DESC`
      )
      .all(userId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      label: String(r.label),
      prefix: String(r.prefix),
      scope: r.scope as AppPasswordScope,
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      createdAt: String(r.created_at),
    }));
  }

  findAppPasswordBySecretHash(userId: string, secretHash: string): AppPasswordRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM app_passwords WHERE user_id = ? AND secret_hash = ?`)
      .get(userId, secretHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      userId: String(row.user_id),
      label: String(row.label),
      prefix: String(row.prefix),
      secretHash: String(row.secret_hash),
      scope: row.scope as AppPasswordScope,
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
      createdAt: String(row.created_at),
    };
  }

  touchAppPassword(id: string): void {
    this.db
      .prepare(`UPDATE app_passwords SET last_used_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  deleteAppPassword(userId: string, id: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM app_passwords WHERE id = ? AND user_id = ?`)
      .run(id, userId);
    return Number(res.changes) > 0;
  }

  // --- Webhooks (encrypted at rest) ---
  getWebhookPoolVersion(): number {
    return this.webhookPoolVersion;
  }

  countWebhooks(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM webhooks`).get() as { cnt: number };
    return Number(row.cnt);
  }

  countEnabledWebhooks(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM webhooks WHERE enabled = 1`)
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  addWebhook(label: string, webhookUrl: string, enabled = true): WebhookDto {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const urlEnc = encryptSecret(this.masterKey, webhookUrl.trim(), WEBHOOK_SECRET_CTX);
    this.db
      .prepare(
        `INSERT INTO webhooks (id, label, url_enc, enabled, created_at) VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, label.trim(), urlEnc, enabled ? 1 : 0, now);
    this.webhookPoolVersion += 1;
    return {
      id,
      label: label.trim(),
      maskedUrl: redactWebhookSecrets(webhookUrl.trim()),
      enabled,
      lastStatus: null,
      lastCheckedAt: null,
      createdAt: now,
      chunkCount: 0,
      totalBytes: 0,
    };
  }

  findWebhookByUrlOrDiscordId(webhookUrl: string): WebhookDto | null {
    const trimmed = webhookUrl.trim();
    const targetDiscordId = extractWebhookId(trimmed);
    const rows = this.db
      .prepare(`SELECT * FROM webhooks ORDER BY created_at ASC`)
      .all() as unknown as Array<Record<string, unknown>>;

    for (const r of rows) {
      let decrypted: string;
      try {
        decrypted = decryptSecret(this.masterKey, String(r.url_enc), WEBHOOK_SECRET_CTX).trim();
      } catch {
        continue;
      }
      const existingDiscordId = extractWebhookId(decrypted);
      if (
        decrypted === trimmed ||
        (targetDiscordId !== null && existingDiscordId === targetDiscordId)
      ) {
        return {
          id: String(r.id),
          label: String(r.label),
          maskedUrl: redactWebhookSecrets(decrypted),
          enabled: Boolean(r.enabled),
          lastStatus:
            r.last_status === null || r.last_status === undefined ? null : Number(r.last_status),
          lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
          createdAt: String(r.created_at),
        };
      }
    }
    return null;
  }

  listWebhooks(): WebhookDto[] {
    const rows = this.db
      .prepare(
        `SELECT w.*,
                COALESCE(c.chunk_count, 0) AS chunk_count,
                COALESCE(c.total_bytes, 0) AS total_bytes
         FROM webhooks w
         LEFT JOIN (
           SELECT webhook_id,
                  COUNT(*) AS chunk_count,
                  COALESCE(SUM(plaintext_size), 0) AS total_bytes
           FROM chunks
           WHERE webhook_id IS NOT NULL
           GROUP BY webhook_id
         ) c ON c.webhook_id = w.id
         ORDER BY w.created_at ASC`
      )
      .all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let masked = "https://discord.com/api/webhooks/[ENCRYPTED]";
      try {
        masked = redactWebhookSecrets(
          decryptSecret(this.masterKey, String(r.url_enc), WEBHOOK_SECRET_CTX)
        );
      } catch {
        // Keep placeholder if key mismatch
      }
      return {
        id: String(r.id),
        label: String(r.label),
        maskedUrl: masked,
        enabled: Boolean(r.enabled),
        lastStatus: r.last_status === null || r.last_status === undefined ? null : Number(r.last_status),
        lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
        createdAt: String(r.created_at),
        chunkCount: Number(r.chunk_count ?? 0),
        totalBytes: Number(r.total_bytes ?? 0),
      };
    });
  }

  listEnabledWebhooksDecrypted(): Array<{ id: string; label: string; url: string }> {
    const rows = this.db
      .prepare(`SELECT id, label, url_enc FROM webhooks WHERE enabled = 1 ORDER BY created_at ASC`)
      .all() as unknown as Array<{ id: string; label: string; url_enc: string }>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      url: decryptSecret(this.masterKey, r.url_enc, WEBHOOK_SECRET_CTX),
    }));
  }

  getWebhookDecrypted(id: string): { id: string; label: string; url: string; enabled: boolean } | null {
    const row = this.db
      .prepare(`SELECT id, label, url_enc, enabled FROM webhooks WHERE id = ?`)
      .get(id) as { id: string; label: string; url_enc: string; enabled: number } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      label: row.label,
      url: decryptSecret(this.masterKey, row.url_enc, WEBHOOK_SECRET_CTX),
      enabled: Boolean(row.enabled),
    };
  }

  updateWebhook(
    id: string,
    patch: { label?: string; enabled?: boolean; lastStatus?: number | null; lastCheckedAt?: string | null }
  ): boolean {
    const existing = this.db.prepare(`SELECT * FROM webhooks WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return false;
    const nextLastStatus: number | null =
      patch.lastStatus !== undefined
        ? patch.lastStatus
        : existing.last_status === null || existing.last_status === undefined
          ? null
          : Number(existing.last_status);
    const nextLastCheckedAt: string | null =
      patch.lastCheckedAt !== undefined
        ? patch.lastCheckedAt
        : existing.last_checked_at === null || existing.last_checked_at === undefined
          ? null
          : String(existing.last_checked_at);

    this.db
      .prepare(
        `UPDATE webhooks SET label = ?, enabled = ?, last_status = ?, last_checked_at = ? WHERE id = ?`
      )
      .run(
        patch.label !== undefined ? patch.label.trim() : String(existing.label),
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : Number(existing.enabled),
        nextLastStatus,
        nextLastCheckedAt,
        id
      );
    if (patch.label !== undefined || patch.enabled !== undefined) {
      this.webhookPoolVersion += 1;
    }
    return true;
  }

  deleteWebhook(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM webhooks WHERE id = ?`).run(id);
    const deleted = Number(res.changes) > 0;
    if (deleted) {
      this.webhookPoolVersion += 1;
    }
    return deleted;
  }

  // --- Nodes (Virtual FS) ---
  createNode(input: {
    id?: string;
    ownerId: string;
    parentId: string | null;
    name: string;
    type: NodeType;
    mimeType?: string;
    size?: number;
    chunkSize?: number;
    totalChunks?: number;
    noncePrefix?: string | null;
    activeGeneration?: number;
    etag?: string | null;
    status?: NodeStatus;
  }): NodeRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO nodes (
          id, owner_id, parent_id, name, type, mime_type, size,
          chunk_size, total_chunks, nonce_prefix, active_generation, etag, status, trashed_at, trash_batch_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(
        id,
        input.ownerId,
        input.parentId,
        input.name,
        input.type,
        input.mimeType ?? (input.type === "folder" ? "inode/directory" : "application/octet-stream"),
        input.size ?? 0,
        input.chunkSize ?? 0,
        input.totalChunks ?? 0,
        input.noncePrefix ?? null,
        input.activeGeneration ?? 1,
        input.etag ?? null,
        input.status ?? "ready",
        now,
        now
      );
    return this.getNode(id)!;
  }

  getNode(id: string): NodeRecord | null {
    const row = this.db.prepare(`SELECT * FROM nodes WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? toNodeRecord(row) : null;
  }

  findActiveChildByName(ownerId: string, parentId: string | null, name: string): NodeRecord | null {
    const row =
      parentId === null
        ? (this.db
            .prepare(
              `SELECT * FROM nodes WHERE owner_id = ? AND parent_id IS NULL AND name = ? AND trashed_at IS NULL AND status = 'ready'`
            )
            .get(ownerId, name) as Record<string, unknown> | undefined)
        : (this.db
            .prepare(
              `SELECT * FROM nodes WHERE owner_id = ? AND parent_id = ? AND name = ? AND trashed_at IS NULL AND status = 'ready'`
            )
            .get(ownerId, parentId, name) as Record<string, unknown> | undefined);
    return row ? toNodeRecord(row) : null;
  }

  listChildren(ownerId: string, parentId: string | null): NodeRecord[] {
    const rows =
      parentId === null
        ? (this.db
            .prepare(
              `SELECT * FROM nodes
               WHERE owner_id = ? AND parent_id IS NULL AND trashed_at IS NULL AND status = 'ready'
               ORDER BY CASE WHEN type = 'folder' THEN 0 ELSE 1 END, name COLLATE NOCASE ASC`
            )
            .all(ownerId) as unknown as Array<Record<string, unknown>>)
        : (this.db
            .prepare(
              `SELECT * FROM nodes
               WHERE owner_id = ? AND parent_id = ? AND trashed_at IS NULL AND status = 'ready'
               ORDER BY CASE WHEN type = 'folder' THEN 0 ELSE 1 END, name COLLATE NOCASE ASC`
            )
            .all(ownerId, parentId) as unknown as Array<Record<string, unknown>>);
    return rows.map(toNodeRecord);
  }

  listAllFolders(ownerId: string): NodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE owner_id = ? AND type = 'folder' AND trashed_at IS NULL AND status = 'ready'
         ORDER BY name COLLATE NOCASE ASC`
      )
      .all(ownerId) as unknown as Array<Record<string, unknown>>;
    return rows.map(toNodeRecord);
  }

  searchNodes(ownerId: string, query: string, mimePrefix?: string): NodeRecord[] {
    const like = `%${query.replace(/[%_\\]/g, "\\$&")}%`;
    if (mimePrefix && mimePrefix !== "all") {
      if (mimePrefix === "documents") {
        const rows = this.db
          .prepare(
            `SELECT * FROM nodes
             WHERE owner_id = ? AND trashed_at IS NULL AND status = 'ready'
               AND name LIKE ? ESCAPE '\\'
               AND (mime_type LIKE 'text/%' OR mime_type = 'application/pdf' OR mime_type = 'application/json')
             ORDER BY updated_at DESC LIMIT 200`
          )
          .all(ownerId, like) as unknown as Array<Record<string, unknown>>;
        return rows.map(toNodeRecord);
      }
      const rows = this.db
        .prepare(
          `SELECT * FROM nodes
           WHERE owner_id = ? AND trashed_at IS NULL AND status = 'ready'
             AND name LIKE ? ESCAPE '\\'
             AND mime_type LIKE ?
           ORDER BY updated_at DESC LIMIT 200`
        )
        .all(ownerId, like, `${mimePrefix}%`) as unknown as Array<Record<string, unknown>>;
      return rows.map(toNodeRecord);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM nodes
         WHERE owner_id = ? AND trashed_at IS NULL AND status = 'ready'
           AND name LIKE ? ESCAPE '\\'
         ORDER BY CASE WHEN type = 'folder' THEN 0 ELSE 1 END, updated_at DESC LIMIT 200`
      )
      .all(ownerId, like) as unknown as Array<Record<string, unknown>>;
    return rows.map(toNodeRecord);
  }

  listTrashedRoots(ownerId: string): NodeRecord[] {
    // Return top-level trashed items AND any independently trashed children (different trash_batch_id from parent)
    const rows = this.db
      .prepare(
        `SELECT n.* FROM nodes n
         LEFT JOIN nodes p ON n.parent_id = p.id
         WHERE n.owner_id = ? AND n.trashed_at IS NOT NULL
           AND (
             n.parent_id IS NULL
             OR p.trashed_at IS NULL
             OR COALESCE(n.trash_batch_id, '') != COALESCE(p.trash_batch_id, '')
           )
         ORDER BY n.trashed_at DESC`
      )
      .all(ownerId) as unknown as Array<Record<string, unknown>>;
    return rows.map(toNodeRecord);
  }

  getSubtreeNodes(rootId: string): NodeRecord[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree AS (
           SELECT * FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.* FROM nodes n INNER JOIN tree t ON n.parent_id = t.id
         )
         SELECT * FROM tree`
      )
      .all(rootId) as unknown as Array<Record<string, unknown>>;
    return rows.map(toNodeRecord);
  }

  getAncestors(nodeId: string): NodeRecord[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE anc AS (
           SELECT *, 0 AS depth FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.*, anc.depth + 1 FROM nodes n INNER JOIN anc ON n.id = anc.parent_id
         )
         SELECT * FROM anc ORDER BY depth DESC`
      )
      .all(nodeId) as unknown as Array<Record<string, unknown>>;
    return rows.map(toNodeRecord);
  }

  countAllDirectChildren(parentId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM nodes WHERE parent_id = ?`)
      .get(parentId) as { count: number };
    return Number(row.count);
  }

  hasAnyActiveFilesUnderFolder(ownerId: string, rootFolderId: string): boolean {
    const row = this.db
      .prepare(
        `WITH RECURSIVE tree AS (
           SELECT id, type
           FROM nodes
           WHERE owner_id = ? AND parent_id = ? AND trashed_at IS NULL AND status = 'ready'
           UNION ALL
           SELECT c.id, c.type
           FROM nodes c
           INNER JOIN tree t ON c.parent_id = t.id
           WHERE t.type = 'folder' AND c.owner_id = ? AND c.trashed_at IS NULL AND c.status = 'ready'
         )
         SELECT 1 AS found FROM tree WHERE type = 'file' LIMIT 1`
      )
      .get(ownerId, rootFolderId, ownerId) as { found: number } | undefined;
    return Boolean(row);
  }

  listActiveFilesUnderFolder(
    ownerId: string,
    rootFolderId: string
  ): Array<{ key: string; node: NodeRecord }> {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree AS (
           SELECT n.*, n.name AS rel_key
           FROM nodes n
           WHERE n.owner_id = ? AND n.parent_id = ? AND n.trashed_at IS NULL AND n.status = 'ready'
           UNION ALL
           SELECT c.*, t.rel_key || '/' || c.name AS rel_key
           FROM nodes c
           INNER JOIN tree t ON c.parent_id = t.id
           WHERE t.type = 'folder' AND c.owner_id = ? AND c.trashed_at IS NULL AND c.status = 'ready'
         )
         SELECT * FROM tree WHERE type = 'file'`
      )
      .all(ownerId, rootFolderId, ownerId) as unknown as Array<Record<string, unknown>>;

    return rows
      .map((r) => ({
        key: String(r.rel_key),
        node: toNodeRecord(r),
      }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  finalizeFileNode(
    nodeId: string,
    update: {
      size: number;
      chunkSize: number;
      totalChunks: number;
      mimeType?: string;
      noncePrefix?: string;
      activeGeneration?: number;
      cryptoFileId?: string | null;
      etag?: string | null;
    }
  ): NodeRecord | null {
    const existing = this.getNode(nodeId);
    if (!existing) return null;
    const now = new Date().toISOString();
    const nextCryptoFileId =
      update.cryptoFileId !== undefined ? update.cryptoFileId : existing.cryptoFileId;
    const nextEtag = update.etag !== undefined ? update.etag : existing.etag;
    this.db
      .prepare(
        `UPDATE nodes
         SET size = ?, chunk_size = ?, total_chunks = ?, mime_type = ?,
             nonce_prefix = ?, active_generation = ?, crypto_file_id = ?, etag = ?, status = 'ready', updated_at = ?
         WHERE id = ?`
      )
      .run(
        update.size,
        update.chunkSize,
        update.totalChunks,
        update.mimeType ?? existing.mimeType,
        update.noncePrefix ?? existing.noncePrefix,
        update.activeGeneration ?? existing.activeGeneration,
        nextCryptoFileId,
        nextEtag,
        now,
        nodeId
      );
    return this.getNode(nodeId);
  }

  /**
   * Atomically reserves a strictly unique generation number for a node in SQLite so
   * concurrent writers can never share or roll back each other's generation.
   */
  reserveNextGenerationInTx(nodeId: string): number {
    const row = this.db
      .prepare(
        `UPDATE nodes SET next_generation = next_generation + 1 WHERE id = ? RETURNING next_generation`
      )
      .get(nodeId) as { next_generation: number } | undefined;
    if (!row) {
      throw new Error(`Node not found while allocating generation: ${nodeId}`);
    }
    return Number(row.next_generation);
  }

  allocateNodeGeneration(nodeId: string): number {
    return this.transaction(() => this.reserveNextGenerationInTx(nodeId));
  }

  /**
   * Moves staged chunks from a temporary staging node onto an existing logical node's reserved generation
   * directly inside SQLite (used when a trailing-field multipart upload overwrites an existing file).
   */
  reassignStagingChunksToNode(
    stagingNodeId: string,
    targetNodeId: string,
    targetGeneration: number
  ): void {
    this.db
      .prepare(`UPDATE chunks SET node_id = ?, generation = ? WHERE node_id = ?`)
      .run(targetNodeId, targetGeneration, stagingNodeId);
  }

  updateStagingFileMetadata(
    nodeId: string,
    update: { size: number; chunkSize: number; totalChunks: number; etag?: string | null }
  ): void {
    const now = new Date().toISOString();
    if (update.etag !== undefined) {
      this.db
        .prepare(
          `UPDATE nodes SET size = ?, chunk_size = ?, total_chunks = ?, etag = ?, updated_at = ? WHERE id = ?`
        )
        .run(update.size, update.chunkSize, update.totalChunks, update.etag, now, nodeId);
      return;
    }
    this.db
      .prepare(
        `UPDATE nodes SET size = ?, chunk_size = ?, total_chunks = ?, updated_at = ? WHERE id = ?`
      )
      .run(update.size, update.chunkSize, update.totalChunks, now, nodeId);
  }

  markSubtreeReady(rootId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.id FROM nodes n INNER JOIN tree t ON n.parent_id = t.id
         )
         UPDATE nodes SET status = 'ready', updated_at = ? WHERE id IN (SELECT id FROM tree)`
      )
      .run(rootId, now);
    return Number(res.changes);
  }

  updateNodeMetadata(
    nodeId: string,
    patch: { name?: string; parentId?: string | null; mimeType?: string; ownerId?: string }
  ): NodeRecord | null {
    const existing = this.getNode(nodeId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE nodes SET owner_id = ?, name = ?, parent_id = ?, mime_type = ?, updated_at = ? WHERE id = ?`
      )
      .run(
        patch.ownerId ?? existing.ownerId,
        patch.name ?? existing.name,
        patch.parentId !== undefined ? patch.parentId : existing.parentId,
        patch.mimeType ?? existing.mimeType,
        now,
        nodeId
      );
    return this.getNode(nodeId);
  }

  markSubtreeTrashed(rootId: string, trashedAt: string, trashBatchId: string): number {
    const now = new Date().toISOString();
    // Preserve already-trashed descendants' own trashed_at and trash_batch_id!
    const res = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.id FROM nodes n INNER JOIN tree t ON n.parent_id = t.id
         )
         UPDATE nodes
         SET trashed_at = ?, trash_batch_id = ?, updated_at = ?
         WHERE id IN (SELECT id FROM tree) AND trashed_at IS NULL`
      )
      .run(rootId, trashedAt, trashBatchId, now);
    return Number(res.changes);
  }

  restoreSubtreeByBatch(rootId: string, trashBatchId: string | null): number {
    const now = new Date().toISOString();
    if (!trashBatchId) {
      const res = this.db
        .prepare(`UPDATE nodes SET trashed_at = NULL, trash_batch_id = NULL, updated_at = ? WHERE id = ?`)
        .run(now, rootId);
      return Number(res.changes);
    }
    const res = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.id FROM nodes n INNER JOIN tree t ON n.parent_id = t.id
         )
         UPDATE nodes
         SET trashed_at = NULL, trash_batch_id = NULL, updated_at = ?
         WHERE id IN (SELECT id FROM tree) AND trash_batch_id = ?`
      )
      .run(rootId, now, trashBatchId);
    return Number(res.changes);
  }

  deleteNodeRow(nodeId: string): boolean {
    const res = this.db.prepare(`DELETE FROM nodes WHERE id = ?`).run(nodeId);
    return Number(res.changes) > 0;
  }

  listOrphanUploadingNodes(olderThanIso: string): NodeRecord[] {
    // Only top-level uploading roots so deleting cascades cleanly; exclude active S3 multipart part staging nodes
    const rows = this.db
      .prepare(
        `SELECT n.* FROM nodes n
         LEFT JOIN nodes p ON n.parent_id = p.id
         LEFT JOIN s3_multipart_parts smp ON smp.staging_node_id = n.id
         WHERE n.status = 'uploading' AND n.updated_at <= ?
           AND (n.parent_id IS NULL OR p.status != 'uploading')
           AND smp.staging_node_id IS NULL`
      )
      .all(olderThanIso) as unknown as Array<Record<string, unknown>>;
    return rows.map(toNodeRecord);
  }

  listExpiredTrashedRoots(olderThanIso: string): NodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT n.* FROM nodes n
         LEFT JOIN nodes p ON n.parent_id = p.id
         WHERE n.trashed_at IS NOT NULL AND n.trashed_at <= ?
           AND (
             n.parent_id IS NULL
             OR p.trashed_at IS NULL
             OR COALESCE(n.trash_batch_id, '') != COALESCE(p.trash_batch_id, '')
           )`
      )
      .all(olderThanIso) as unknown as Array<Record<string, unknown>>;
    return rows.map(toNodeRecord);
  }

  // --- Chunks ---
  upsertChunk(input: {
    nodeId: string;
    generation: number;
    chunkIndex: number;
    byteOffset: number;
    messageId: string;
    webhookId: string | null;
    webhookUrl: string;
    plaintextSize: number;
    ciphertextSize: number;
    cdnUrl: string | null;
    cdnExpiresAt: number | null;
    cryptoFileId?: string | null;
    noncePrefix?: string | null;
    cryptoChunkIndex?: number | null;
    cryptoByteOffset?: number | null;
    cryptoIsFinal?: boolean | null;
  }): void {
    const urlEnc = encryptSecret(this.masterKey, input.webhookUrl, CHUNK_WEBHOOK_SECRET_CTX);
    const cryptoIsFinalInt =
      input.cryptoIsFinal === null || input.cryptoIsFinal === undefined
        ? null
        : input.cryptoIsFinal
          ? 1
          : 0;
    this.db
      .prepare(
        `INSERT INTO chunks (
          node_id, generation, chunk_index, byte_offset, message_id, webhook_id, webhook_url_enc,
          plaintext_size, ciphertext_size, cdn_url, cdn_expires_at,
          crypto_file_id, nonce_prefix, crypto_chunk_index, crypto_byte_offset, crypto_is_final
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node_id, generation, chunk_index) DO UPDATE SET
          byte_offset = excluded.byte_offset,
          message_id = excluded.message_id,
          webhook_id = excluded.webhook_id,
          webhook_url_enc = excluded.webhook_url_enc,
          plaintext_size = excluded.plaintext_size,
          ciphertext_size = excluded.ciphertext_size,
          cdn_url = excluded.cdn_url,
          cdn_expires_at = excluded.cdn_expires_at,
          crypto_file_id = excluded.crypto_file_id,
          nonce_prefix = excluded.nonce_prefix,
          crypto_chunk_index = excluded.crypto_chunk_index,
          crypto_byte_offset = excluded.crypto_byte_offset,
          crypto_is_final = excluded.crypto_is_final`
      )
      .run(
        input.nodeId,
        input.generation,
        input.chunkIndex,
        input.byteOffset,
        input.messageId,
        input.webhookId,
        urlEnc,
        input.plaintextSize,
        input.ciphertextSize,
        input.cdnUrl,
        input.cdnExpiresAt,
        input.cryptoFileId ?? null,
        input.noncePrefix ?? null,
        input.cryptoChunkIndex ?? null,
        input.cryptoByteOffset ?? null,
        cryptoIsFinalInt
      );
  }

  decryptChunkWebhookUrl(chunk: ChunkRecord): string {
    return decryptSecret(this.masterKey, chunk.webhookUrlEnc, CHUNK_WEBHOOK_SECRET_CTX);
  }

  decryptPendingDeleteWebhookUrl(rec: PendingDiscordDeleteRecord): string {
    return decryptSecret(this.masterKey, rec.webhookUrlEnc, CHUNK_WEBHOOK_SECRET_CTX);
  }

  getChunk(nodeId: string, generation: number, chunkIndex: number): ChunkRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM chunks WHERE node_id = ? AND generation = ? AND chunk_index = ?`)
      .get(nodeId, generation, chunkIndex) as Record<string, unknown> | undefined;
    return row ? toChunkRecord(row) : null;
  }

  countChunksForGeneration(nodeId: string, generation: number): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM chunks WHERE node_id = ? AND generation = ?`)
      .get(nodeId, generation) as { cnt: number };
    return Number(row.cnt);
  }

  sumChunkPlaintextSizeForGeneration(nodeId: string, generation: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(plaintext_size), 0) AS total FROM chunks WHERE node_id = ? AND generation = ?`
      )
      .get(nodeId, generation) as { total: number };
    return Number(row.total);
  }

  // --- Upload Sessions ---
  createUploadSession(input: {
    id?: string;
    stagingNodeId: string;
    actorUserId: string;
    ownerId: string;
    targetParentId: string | null;
    targetName: string;
    mimeType: string;
    overwrite: boolean;
    expectedSize: number;
    chunkPlanJson: string;
  }): UploadSessionRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO upload_sessions (
          id, staging_node_id, actor_user_id, owner_id, target_parent_id,
          target_name, mime_type, overwrite, expected_size, chunk_plan_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.stagingNodeId,
        input.actorUserId,
        input.ownerId,
        input.targetParentId,
        input.targetName,
        input.mimeType,
        input.overwrite ? 1 : 0,
        input.expectedSize,
        input.chunkPlanJson,
        now,
        now
      );
    return this.getUploadSession(id)!;
  }

  getUploadSession(id: string): UploadSessionRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM upload_sessions WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? toUploadSessionRecord(row) : null;
  }

  touchUploadSession(id: string): void {
    const now = new Date().toISOString();
    const row = this.db
      .prepare(`UPDATE upload_sessions SET updated_at = ? WHERE id = ? RETURNING staging_node_id`)
      .get(now, id) as { staging_node_id: string } | undefined;
    if (row) {
      this.db
        .prepare(`UPDATE nodes SET updated_at = ? WHERE id = ?`)
        .run(now, row.staging_node_id);
    }
  }

  deleteUploadSession(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM upload_sessions WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  listChunks(nodeId: string, generation?: number): ChunkRecord[] {
    const rows = (
      generation !== undefined
        ? this.db
            .prepare(`SELECT * FROM chunks WHERE node_id = ? AND generation = ? ORDER BY chunk_index ASC`)
            .all(nodeId, generation)
        : this.db
            .prepare(`SELECT * FROM chunks WHERE node_id = ? ORDER BY generation ASC, chunk_index ASC`)
            .all(nodeId)
    ) as unknown as Array<Record<string, unknown>>;
    return rows.map(toChunkRecord);
  }

  /**
   * Indexed byte-range chunk lookup using (node_id, generation, byte_offset).
   * Returns only chunks overlapping [rangeStart, rangeEndInclusive] without loading the full chunk list.
   */
  listChunksInByteRange(
    nodeId: string,
    generation: number,
    rangeStart: number,
    rangeEndInclusive: number
  ): ChunkRecord[] {
    // First find the starting byte_offset <= rangeStart (O(log N) via index DESC LIMIT 1)
    const firstRow = this.db
      .prepare(
        `SELECT byte_offset FROM chunks
         WHERE node_id = ? AND generation = ? AND byte_offset <= ?
         ORDER BY byte_offset DESC LIMIT 1`
      )
      .get(nodeId, generation, rangeStart) as { byte_offset: number } | undefined;

    if (!firstRow) {
      return [];
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM chunks
         WHERE node_id = ? AND generation = ?
           AND byte_offset >= ? AND byte_offset <= ?
         ORDER BY byte_offset ASC, chunk_index ASC`
      )
      .all(nodeId, generation, Number(firstRow.byte_offset), rangeEndInclusive) as unknown as Array<
      Record<string, unknown>
    >;
    return rows.map(toChunkRecord);
  }

  listChunksForNodes(nodeIds: string[]): ChunkRecord[] {
    if (nodeIds.length === 0) return [];
    const placeholders = nodeIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM chunks WHERE node_id IN (${placeholders}) ORDER BY node_id, generation, chunk_index ASC`
      )
      .all(...nodeIds) as unknown as Array<Record<string, unknown>>;
    return rows.map(toChunkRecord);
  }

  updateChunkCdnUrl(
    nodeId: string,
    generation: number,
    chunkIndex: number,
    cdnUrl: string,
    cdnExpiresAt: number | null
  ): void {
    this.db
      .prepare(
        `UPDATE chunks SET cdn_url = ?, cdn_expires_at = ? WHERE node_id = ? AND generation = ? AND chunk_index = ?`
      )
      .run(cdnUrl, cdnExpiresAt, nodeId, generation, chunkIndex);
  }

  deleteChunksForGeneration(nodeId: string, generation: number): void {
    this.db
      .prepare(`DELETE FROM chunks WHERE node_id = ? AND generation = ?`)
      .run(nodeId, generation);
  }

  /**
   * SQLite-direct O(1) JS memory transfer of a specific generation's chunks to pending_discord_deletes,
   * followed by deleting only that generation's chunk rows.
   */
  enqueueAndDeleteChunksForGeneration(nodeId: string, generation: number): number {
    const now = new Date().toISOString();
    const inserted = this.db
      .prepare(
        `INSERT INTO pending_discord_deletes (message_id, webhook_url_enc, attempts, created_at)
         SELECT message_id, webhook_url_enc, 0, ?
         FROM chunks
         WHERE node_id = ? AND generation = ?`
      )
      .run(now, nodeId, generation);
    this.db
      .prepare(`DELETE FROM chunks WHERE node_id = ? AND generation = ?`)
      .run(nodeId, generation);
    return Number(inserted.changes);
  }

  /**
   * SQLite-direct O(1) JS memory transfer of an entire node subtree's chunks into pending_discord_deletes.
   */
  enqueueSubtreeChunksForDelete(rootId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM nodes WHERE id = ?
           UNION ALL
           SELECT n.id FROM nodes n INNER JOIN tree t ON n.parent_id = t.id
         )
         INSERT INTO pending_discord_deletes (message_id, webhook_url_enc, attempts, created_at)
         SELECT c.message_id, c.webhook_url_enc, 0, ?
         FROM chunks c
         WHERE c.node_id IN (SELECT id FROM tree)`
      )
      .run(rootId, now);
    return Number(res.changes);
  }

  // --- Pending Discord Deletes (Durable Fair-Scheduled Retry Queue) ---
  enqueuePendingDiscordDeleteRaw(messageId: string, webhookUrl: string): void {
    const urlEnc = encryptSecret(this.masterKey, webhookUrl, CHUNK_WEBHOOK_SECRET_CTX);
    this.db
      .prepare(
        `INSERT INTO pending_discord_deletes (message_id, webhook_url_enc, attempts, created_at)
         VALUES (?, ?, 0, ?)`
      )
      .run(messageId, urlEnc, new Date().toISOString());
  }

  enqueuePendingDiscordDeletes(chunks: Array<{ messageId: string; webhookUrlEnc: string }>): number {
    if (chunks.length === 0) return 0;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO pending_discord_deletes (message_id, webhook_url_enc, attempts, created_at)
       VALUES (?, ?, 0, ?)`
    );
    for (const c of chunks) {
      stmt.run(c.messageId, c.webhookUrlEnc, now);
    }
    return chunks.length;
  }

  listPendingDiscordDeletes(limit = 200): PendingDiscordDeleteRecord[] {
    // Fair scheduling: lowest attempts first so permanently failing entries never starve fresh entries
    const rows = this.db
      .prepare(`SELECT * FROM pending_discord_deletes ORDER BY attempts ASC, id ASC LIMIT ?`)
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      messageId: String(r.message_id),
      webhookUrlEnc: String(r.webhook_url_enc),
      attempts: Number(r.attempts),
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at),
    }));
  }

  removePendingDiscordDelete(id: number): void {
    this.db.prepare(`DELETE FROM pending_discord_deletes WHERE id = ?`).run(id);
  }

  markPendingDiscordDeleteAttemptFailed(id: number, errorMsg: string): void {
    this.db
      .prepare(
        `UPDATE pending_discord_deletes SET attempts = attempts + 1, last_error = ? WHERE id = ?`
      )
      .run(redactWebhookSecrets(errorMsg).slice(0, 500), id);
  }

  // --- Internal Shares ---
  upsertShare(input: {
    nodeId: string;
    ownerId: string;
    targetUserId: string;
    permission: SharePermission;
  }): InternalShareDto {
    const existing = this.db
      .prepare(`SELECT * FROM shares WHERE node_id = ? AND target_user_id = ?`)
      .get(input.nodeId, input.targetUserId) as Record<string, unknown> | undefined;
    let shareId: string;
    if (existing) {
      shareId = String(existing.id);
      this.db
        .prepare(`UPDATE shares SET permission = ? WHERE id = ?`)
        .run(input.permission, shareId);
    } else {
      shareId = crypto.randomUUID();
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO shares (id, node_id, owner_id, target_user_id, permission, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(shareId, input.nodeId, input.ownerId, input.targetUserId, input.permission, now);
    }
    const row = this.db
      .prepare(
        `SELECT s.id, s.node_id, n.name AS node_name, n.type AS node_type, n.size AS node_size, n.mime_type AS node_mime_type,
                s.owner_id, ou.username AS owner_username,
                s.target_user_id, tu.username AS target_username,
                s.permission, s.created_at
         FROM shares s
         JOIN nodes n ON n.id = s.node_id
         JOIN users ou ON ou.id = s.owner_id
         JOIN users tu ON tu.id = s.target_user_id
         WHERE s.id = ?`
      )
      .get(shareId) as Record<string, unknown>;
    return {
      id: String(row.id),
      nodeId: String(row.node_id),
      nodeName: String(row.node_name),
      nodeType: row.node_type as NodeType,
      nodeSize: Number(row.node_size),
      nodeMimeType: String(row.node_mime_type),
      ownerId: String(row.owner_id),
      ownerUsername: String(row.owner_username),
      targetUserId: String(row.target_user_id),
      targetUsername: String(row.target_username),
      permission: row.permission as SharePermission,
      createdAt: String(row.created_at),
    };
  }

  getShareById(id: string): ShareRecord | null {
    const row = this.db.prepare(`SELECT * FROM shares WHERE id = ?`).get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      nodeId: String(row.node_id),
      ownerId: String(row.owner_id),
      targetUserId: String(row.target_user_id),
      permission: row.permission as SharePermission,
      createdAt: String(row.created_at),
    };
  }

  findShareForUserOnNodes(targetUserId: string, nodeIds: string[]): ShareRecord | null {
    if (nodeIds.length === 0) return null;
    const placeholders = nodeIds.map(() => "?").join(",");
    const row = this.db
      .prepare(
        `SELECT * FROM shares WHERE target_user_id = ? AND node_id IN (${placeholders})
         ORDER BY CASE WHEN permission = 'write' THEN 0 ELSE 1 END LIMIT 1`
      )
      .get(targetUserId, ...nodeIds) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      nodeId: String(row.node_id),
      ownerId: String(row.owner_id),
      targetUserId: String(row.target_user_id),
      permission: row.permission as SharePermission,
      createdAt: String(row.created_at),
    };
  }

  listSharesWithUser(targetUserId: string): InternalShareDto[] {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.node_id, n.name AS node_name, n.type AS node_type, n.size AS node_size, n.mime_type AS node_mime_type,
                s.owner_id, ou.username AS owner_username,
                s.target_user_id, tu.username AS target_username,
                s.permission, s.created_at
         FROM shares s
         JOIN nodes n ON n.id = s.node_id
         JOIN users ou ON ou.id = s.owner_id
         JOIN users tu ON tu.id = s.target_user_id
         WHERE s.target_user_id = ? AND n.trashed_at IS NULL AND n.status = 'ready'
         ORDER BY s.created_at DESC`
      )
      .all(targetUserId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      nodeId: String(r.node_id),
      nodeName: String(r.node_name),
      nodeType: r.node_type as NodeType,
      nodeSize: Number(r.node_size),
      nodeMimeType: String(r.node_mime_type),
      ownerId: String(r.owner_id),
      ownerUsername: String(r.owner_username),
      targetUserId: String(r.target_user_id),
      targetUsername: String(r.target_username),
      permission: r.permission as SharePermission,
      createdAt: String(r.created_at),
    }));
  }

  listSharesByOwner(ownerId: string, nodeId?: string): InternalShareDto[] {
    const sql = `
      SELECT s.id, s.node_id, n.name AS node_name, n.type AS node_type, n.size AS node_size, n.mime_type AS node_mime_type,
             s.owner_id, ou.username AS owner_username,
             s.target_user_id, tu.username AS target_username,
             s.permission, s.created_at
      FROM shares s
      JOIN nodes n ON n.id = s.node_id
      JOIN users ou ON ou.id = s.owner_id
      JOIN users tu ON tu.id = s.target_user_id
      WHERE s.owner_id = ? AND n.trashed_at IS NULL ${nodeId ? "AND s.node_id = ?" : ""}
      ORDER BY s.created_at DESC`;
    const rows = (nodeId
      ? this.db.prepare(sql).all(ownerId, nodeId)
      : this.db.prepare(sql).all(ownerId)) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      nodeId: String(r.node_id),
      nodeName: String(r.node_name),
      nodeType: r.node_type as NodeType,
      nodeSize: Number(r.node_size),
      nodeMimeType: String(r.node_mime_type),
      ownerId: String(r.owner_id),
      ownerUsername: String(r.owner_username),
      targetUserId: String(r.target_user_id),
      targetUsername: String(r.target_username),
      permission: r.permission as SharePermission,
      createdAt: String(r.created_at),
    }));
  }

  deleteShare(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM shares WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  // --- Public Share Links ---
  createPublicLink(input: {
    token: string;
    nodeId: string;
    ownerId: string;
    passwordHash: string | null;
    expiresAt: string | null;
  }): PublicLinkRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO public_links (id, token, node_id, owner_id, password_hash, expires_at, download_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(id, input.token, input.nodeId, input.ownerId, input.passwordHash, input.expiresAt, now);
    return {
      id,
      token: input.token,
      nodeId: input.nodeId,
      ownerId: input.ownerId,
      passwordHash: input.passwordHash,
      expiresAt: input.expiresAt,
      downloadCount: 0,
      createdAt: now,
    };
  }

  getPublicLinkByToken(token: string): PublicLinkRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM public_links WHERE token = ?`)
      .get(token) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      token: String(row.token),
      nodeId: String(row.node_id),
      ownerId: String(row.owner_id),
      passwordHash: row.password_hash ? String(row.password_hash) : null,
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      downloadCount: Number(row.download_count),
      createdAt: String(row.created_at),
    };
  }

  getPublicLinkById(id: string): PublicLinkRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM public_links WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      token: String(row.token),
      nodeId: String(row.node_id),
      ownerId: String(row.owner_id),
      passwordHash: row.password_hash ? String(row.password_hash) : null,
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      downloadCount: Number(row.download_count),
      createdAt: String(row.created_at),
    };
  }

  listPublicLinksByOwner(ownerId: string, nodeId?: string): PublicLinkDto[] {
    const sql = `
      SELECT l.id, l.token, l.node_id, n.name AS node_name, n.type AS node_type,
             l.password_hash, l.expires_at, l.download_count, l.created_at
      FROM public_links l
      JOIN nodes n ON n.id = l.node_id
      WHERE l.owner_id = ? AND n.trashed_at IS NULL ${nodeId ? "AND l.node_id = ?" : ""}
      ORDER BY l.created_at DESC`;
    const rows = (nodeId
      ? this.db.prepare(sql).all(ownerId, nodeId)
      : this.db.prepare(sql).all(ownerId)) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      token: String(r.token),
      nodeId: String(r.node_id),
      nodeName: String(r.node_name),
      nodeType: r.node_type as NodeType,
      hasPassword: Boolean(r.password_hash),
      expiresAt: r.expires_at ? String(r.expires_at) : null,
      downloadCount: Number(r.download_count),
      createdAt: String(r.created_at),
    }));
  }

  incrementPublicLinkDownloads(id: string): void {
    this.db
      .prepare(`UPDATE public_links SET download_count = download_count + 1 WHERE id = ?`)
      .run(id);
  }

  deletePublicLink(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM public_links WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  // --- WebDAV Locks (Canonical Resource-Scoped Across Principals) ---
  purgeExpiredWebDavLocks(now = Date.now()): void {
    this.db.prepare(`DELETE FROM webdav_locks WHERE expires_at <= ?`).run(now);
  }

  createWebDavLock(input: {
    token: string;
    canonicalKey: string;
    principalId: string;
    scope: string;
    depth: string;
    ownerInfo: string | null;
    expiresAt: number;
  }): WebDavLockRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO webdav_locks (token, canonical_key, principal_id, scope, depth, owner_info, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.token,
        input.canonicalKey,
        input.principalId,
        input.scope,
        input.depth,
        input.ownerInfo,
        input.expiresAt,
        now
      );
    return { ...input, createdAt: now };
  }

  listActiveWebDavLocksForKey(canonicalKey: string): WebDavLockRecord[] {
    const now = Date.now();
    this.purgeExpiredWebDavLocks(now);
    const rows = this.db
      .prepare(`SELECT * FROM webdav_locks WHERE canonical_key = ? AND expires_at > ?`)
      .all(canonicalKey, now) as unknown as Array<Record<string, unknown>>;
    return rows.map(toWebDavLockRecord);
  }

  /**
   * Returns active pending null-resource locks located directly inside any of the given folder IDs
   * (canonical_key LIKE 'pending:node:<folderId>/%').
   */
  listPendingDescendantWebDavLocks(folderIds: string[]): WebDavLockRecord[] {
    if (folderIds.length === 0) return [];
    const now = Date.now();
    this.purgeExpiredWebDavLocks(now);
    const results: WebDavLockRecord[] = [];
    const stmt = this.db.prepare(
      `SELECT * FROM webdav_locks WHERE canonical_key LIKE ? AND expires_at > ?`
    );
    for (const fid of folderIds) {
      const rows = stmt.all(`pending:node:${fid}/%`, now) as unknown as Array<
        Record<string, unknown>
      >;
      for (const r of rows) {
        results.push(toWebDavLockRecord(r));
      }
    }
    return results;
  }

  /**
   * Returns all active locks affecting a target resource:
   * - Any lock directly on `targetKey`
   * - Any lock with `depth != '0'` (i.e. `infinity`) on any key in `ancestorKeys`
   */
  findAffectingWebDavLocks(targetKey: string, ancestorKeys: string[]): WebDavLockRecord[] {
    const now = Date.now();
    this.purgeExpiredWebDavLocks(now);

    const directRows = this.db
      .prepare(`SELECT * FROM webdav_locks WHERE canonical_key = ? AND expires_at > ?`)
      .all(targetKey, now) as unknown as Array<Record<string, unknown>>;
    const results = directRows.map(toWebDavLockRecord);

    if (ancestorKeys.length > 0) {
      const placeholders = ancestorKeys.map(() => "?").join(",");
      const ancRows = this.db
        .prepare(
          `SELECT * FROM webdav_locks
           WHERE canonical_key IN (${placeholders}) AND LOWER(depth) != '0' AND expires_at > ?`
        )
        .all(...ancestorKeys, now) as unknown as Array<Record<string, unknown>>;
      for (const r of ancRows) {
        results.push(toWebDavLockRecord(r));
      }
    }
    return results;
  }

  getWebDavLockByToken(token: string): WebDavLockRecord | null {
    const now = Date.now();
    this.purgeExpiredWebDavLocks(now);
    const row = this.db
      .prepare(`SELECT * FROM webdav_locks WHERE token = ? AND expires_at > ?`)
      .get(token, now) as Record<string, unknown> | undefined;
    return row ? toWebDavLockRecord(row) : null;
  }

  refreshWebDavLockForTarget(
    token: string,
    canonicalKey: string,
    principalId: string,
    isAdmin: boolean,
    expiresAt: number
  ): WebDavLockRecord | null {
    const now = Date.now();
    this.purgeExpiredWebDavLocks(now);
    const lock = this.getWebDavLockByToken(token);
    if (!lock || lock.canonicalKey !== canonicalKey) {
      return null;
    }
    if (lock.principalId !== principalId && !isAdmin) {
      return null;
    }
    const res = this.db
      .prepare(`UPDATE webdav_locks SET expires_at = ? WHERE token = ? AND canonical_key = ? AND expires_at > ?`)
      .run(expiresAt, token, canonicalKey, now);
    if (Number(res.changes) === 0) return null;
    return this.getWebDavLockByToken(token);
  }

  deleteWebDavLockForTarget(token: string, canonicalKey: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM webdav_locks WHERE token = ? AND canonical_key = ?`)
      .run(token, canonicalKey);
    return Number(res.changes) > 0;
  }

  migratePendingWebDavLockToNode(pendingKey: string, nodeKey: string): void {
    this.db
      .prepare(`UPDATE webdav_locks SET canonical_key = ? WHERE canonical_key = ?`)
      .run(nodeKey, pendingKey);
  }

  // --- WebDAV Dead Properties (Namespace-Aware) ---
  listWebDavProperties(nodeId: string): WebDavPropertyRecord[] {
    const rows = this.db
      .prepare(
        `SELECT node_id, namespace, name, value_xml, ns_map_json FROM webdav_properties WHERE node_id = ? ORDER BY namespace, name`
      )
      .all(nodeId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      nodeId: String(r.node_id),
      namespace: String(r.namespace),
      name: String(r.name),
      valueXml: String(r.value_xml),
      nsMapJson: r.ns_map_json ? String(r.ns_map_json) : null,
    }));
  }

  setWebDavProperty(
    nodeId: string,
    namespace: string,
    name: string,
    valueXml: string,
    nsMapJson: string | null = null
  ): void {
    this.db
      .prepare(
        `INSERT INTO webdav_properties (node_id, namespace, name, value_xml, ns_map_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(node_id, namespace, name) DO UPDATE SET
           value_xml = excluded.value_xml,
           ns_map_json = excluded.ns_map_json`
      )
      .run(nodeId, namespace, name, valueXml, nsMapJson);
  }

  removeWebDavProperty(nodeId: string, namespace: string, name: string): void {
    this.db
      .prepare(`DELETE FROM webdav_properties WHERE node_id = ? AND namespace = ? AND name = ?`)
      .run(nodeId, namespace, name);
  }

  // --- S3 Access Keys ---
  createS3AccessKey(input: {
    userId: string;
    label: string;
    scope: S3AccessKeyScope;
    allowedBuckets?: string[] | null;
  }): CreateS3AccessKeyResponse {
    const id = crypto.randomUUID();
    const accessKeyId = `DVAK${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
    const secretAccessKey = crypto.randomBytes(32).toString("base64url");
    const secretAccessKeyEnc = encryptSecret(this.masterKey, secretAccessKey, S3_SECRET_KEY_CTX);
    const normalizedBuckets =
      input.allowedBuckets === undefined || input.allowedBuckets === null
        ? null
        : Array.from(new Set(input.allowedBuckets.map((b) => b.trim()).filter((b) => b.length > 0)));
    const allowedBucketsJson = normalizedBuckets === null ? null : JSON.stringify(normalizedBuckets);
    const now = new Date().toISOString();
    const label = input.label.trim();

    this.db
      .prepare(
        `INSERT INTO s3_access_keys (
          id, user_id, label, access_key_id, secret_access_key_enc, scope, allowed_buckets_json, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
      )
      .run(id, input.userId, label, accessKeyId, secretAccessKeyEnc, input.scope, allowedBucketsJson, now);

    return {
      accessKey: {
        id,
        label,
        accessKeyId,
        scope: input.scope,
        allowedBuckets: normalizedBuckets,
        lastUsedAt: null,
        createdAt: now,
      },
      secretAccessKey,
    };
  }

  listS3AccessKeysForUser(userId: string): S3AccessKeyDto[] {
    const rows = this.db
      .prepare(`SELECT * FROM s3_access_keys WHERE user_id = ? ORDER BY created_at DESC`)
      .all(userId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => toS3AccessKeyDto(toS3AccessKeyRecord(r)));
  }

  getS3AccessKeyByAccessKeyId(accessKeyId: string): S3AccessKeyRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM s3_access_keys WHERE access_key_id = ?`)
      .get(accessKeyId) as Record<string, unknown> | undefined;
    return row ? toS3AccessKeyRecord(row) : null;
  }

  decryptS3AccessKeySecret(record: S3AccessKeyRecord): string {
    return decryptSecret(this.masterKey, record.secretAccessKeyEnc, S3_SECRET_KEY_CTX);
  }

  updateS3AccessKey(
    userId: string,
    id: string,
    patch: {
      label?: string;
      scope?: S3AccessKeyScope;
      allowedBuckets?: string[] | null;
    }
  ): S3AccessKeyDto | null {
    const row = this.db
      .prepare(`SELECT * FROM s3_access_keys WHERE id = ? AND user_id = ?`)
      .get(id, userId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const existing = toS3AccessKeyRecord(row);
    const nextLabel = patch.label !== undefined ? patch.label.trim() : existing.label;
    const nextScope = patch.scope !== undefined ? patch.scope : existing.scope;
    let nextBuckets: string[] | null = existing.allowedBuckets;
    if (patch.allowedBuckets !== undefined) {
      nextBuckets =
        patch.allowedBuckets === null
          ? null
          : Array.from(
              new Set(patch.allowedBuckets.map((b) => b.trim()).filter((b) => b.length > 0))
            );
    }
    const nextBucketsJson = nextBuckets === null ? null : JSON.stringify(nextBuckets);
    this.db
      .prepare(
        `UPDATE s3_access_keys SET label = ?, scope = ?, allowed_buckets_json = ? WHERE id = ? AND user_id = ?`
      )
      .run(nextLabel, nextScope, nextBucketsJson, id, userId);

    const updated = this.db
      .prepare(`SELECT * FROM s3_access_keys WHERE id = ? AND user_id = ?`)
      .get(id, userId) as Record<string, unknown> | undefined;
    return updated ? toS3AccessKeyDto(toS3AccessKeyRecord(updated)) : null;
  }

  revokeS3AccessKey(userId: string, id: string): boolean {
    const res = this.db
      .prepare(`DELETE FROM s3_access_keys WHERE id = ? AND user_id = ?`)
      .run(id, userId);
    return Number(res.changes) > 0;
  }

  touchS3AccessKey(id: string): void {
    this.db
      .prepare(`UPDATE s3_access_keys SET last_used_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  // --- S3 Multipart Uploads ---
  createS3MultipartUpload(input: {
    id?: string;
    userId: string;
    bucketName: string;
    objectKey: string;
    mimeType?: string;
  }): S3MultipartUploadRecord {
    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const mimeType = input.mimeType?.trim() || "application/octet-stream";
    this.db
      .prepare(
        `INSERT INTO s3_multipart_uploads (
          id, user_id, bucket_name, object_key, mime_type, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.userId, input.bucketName, input.objectKey, mimeType, now, now);
    return this.getS3MultipartUpload(id)!;
  }

  getS3MultipartUpload(id: string): S3MultipartUploadRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM s3_multipart_uploads WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return row ? toS3MultipartUploadRecord(row) : null;
  }

  listS3MultipartUploads(
    userId: string,
    bucketName: string,
    prefix?: string
  ): S3MultipartUploadRecord[] {
    const rows = (
      prefix && prefix.length > 0
        ? this.db
            .prepare(
              `SELECT * FROM s3_multipart_uploads
               WHERE user_id = ? AND bucket_name = ? AND substr(object_key, 1, length(?)) = ?
               ORDER BY object_key ASC, created_at ASC`
            )
            .all(userId, bucketName, prefix, prefix)
        : this.db
            .prepare(
              `SELECT * FROM s3_multipart_uploads
               WHERE user_id = ? AND bucket_name = ?
               ORDER BY object_key ASC, created_at ASC`
            )
            .all(userId, bucketName)
    ) as unknown as Array<Record<string, unknown>>;
    return rows.map(toS3MultipartUploadRecord);
  }

  upsertS3MultipartPartInTx(input: {
    uploadId: string;
    partNumber: number;
    stagingNodeId: string;
    size: number;
    etagMd5: string;
  }): S3MultipartPartRecord {
    const existing = this.db
      .prepare(`SELECT staging_node_id FROM s3_multipart_parts WHERE upload_id = ? AND part_number = ?`)
      .get(input.uploadId, input.partNumber) as { staging_node_id: string } | undefined;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO s3_multipart_parts (
          upload_id, part_number, staging_node_id, size, etag_md5, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(upload_id, part_number) DO UPDATE SET
          staging_node_id = excluded.staging_node_id,
          size = excluded.size,
          etag_md5 = excluded.etag_md5,
          created_at = excluded.created_at`
      )
      .run(input.uploadId, input.partNumber, input.stagingNodeId, input.size, input.etagMd5, now);

    if (existing && existing.staging_node_id !== input.stagingNodeId) {
      this.enqueueSubtreeChunksForDelete(existing.staging_node_id);
      this.deleteNodeRow(existing.staging_node_id);
    }

    this.db
      .prepare(`UPDATE s3_multipart_uploads SET updated_at = ? WHERE id = ?`)
      .run(now, input.uploadId);

    const row = this.db
      .prepare(`SELECT * FROM s3_multipart_parts WHERE upload_id = ? AND part_number = ?`)
      .get(input.uploadId, input.partNumber) as Record<string, unknown>;
    return toS3MultipartPartRecord(row);
  }

  upsertS3MultipartPart(input: {
    uploadId: string;
    partNumber: number;
    stagingNodeId: string;
    size: number;
    etagMd5: string;
  }): S3MultipartPartRecord {
    return this.transaction(() => this.upsertS3MultipartPartInTx(input));
  }

  listS3MultipartParts(uploadId: string): S3MultipartPartRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM s3_multipart_parts WHERE upload_id = ? ORDER BY part_number ASC`)
      .all(uploadId) as unknown as Array<Record<string, unknown>>;
    return rows.map(toS3MultipartPartRecord);
  }

  deleteS3MultipartUploadRow(uploadId: string): boolean {
    const res = this.db.prepare(`DELETE FROM s3_multipart_uploads WHERE id = ?`).run(uploadId);
    return Number(res.changes) > 0;
  }

  listExpiredS3MultipartUploads(cutoffIso: string): S3MultipartUploadRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM s3_multipart_uploads WHERE updated_at <= ? ORDER BY updated_at ASC`)
      .all(cutoffIso) as unknown as Array<Record<string, unknown>>;
    return rows.map(toS3MultipartUploadRecord);
  }

  /**
   * Zero-reupload S3 Multipart completion primitive:
   * Copies each staged part's chunk rows onto (targetNodeId, targetGeneration) with contiguous
   * global chunk_index and byte_offset while preserving per-chunk DV3 crypto parameters
   * (crypto_file_id, nonce_prefix, crypto_chunk_index, crypto_byte_offset, crypto_is_final),
   * then deletes the staging node rows WITHOUT enqueuing their reassigned Discord messages for delete.
   */
  reassignMultipartPartsToNodeInTx(
    targetNodeId: string,
    targetGeneration: number,
    parts: Array<{
      stagingNodeId: string;
      stagingNoncePrefix: string;
      stagingCryptoFileId: string;
    }>
  ): { totalChunks: number; totalSize: number } {
    let globalChunkIndex = 0;
    let globalByteOffset = 0;

    const insertChunkStmt = this.db.prepare(
      `INSERT INTO chunks (
        node_id, generation, chunk_index, byte_offset, message_id, webhook_id, webhook_url_enc,
        plaintext_size, ciphertext_size, cdn_url, cdn_expires_at,
        crypto_file_id, nonce_prefix, crypto_chunk_index, crypto_byte_offset, crypto_is_final
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const part of parts) {
      const partChunks = this.listChunks(part.stagingNodeId, 1);
      for (let i = 0; i < partChunks.length; i++) {
        const c = partChunks[i]!;
        const isPartFinal =
          c.cryptoIsFinal !== null ? c.cryptoIsFinal : i === partChunks.length - 1;
        const effCryptoFileId = c.cryptoFileId ?? part.stagingCryptoFileId;
        const effNoncePrefix = c.noncePrefix ?? part.stagingNoncePrefix;
        const effCryptoChunkIndex = c.cryptoChunkIndex ?? c.chunkIndex;
        const effCryptoByteOffset = c.cryptoByteOffset ?? c.byteOffset;

        insertChunkStmt.run(
          targetNodeId,
          targetGeneration,
          globalChunkIndex,
          globalByteOffset,
          c.messageId,
          c.webhookId,
          c.webhookUrlEnc,
          c.plaintextSize,
          c.ciphertextSize,
          c.cdnUrl,
          c.cdnExpiresAt,
          effCryptoFileId,
          effNoncePrefix,
          effCryptoChunkIndex,
          effCryptoByteOffset,
          isPartFinal ? 1 : 0
        );

        globalChunkIndex += 1;
        globalByteOffset += c.plaintextSize;
      }

      this.deleteNodeRow(part.stagingNodeId);
    }

    return {
      totalChunks: globalChunkIndex,
      totalSize: globalByteOffset,
    };
  }

  // --- Audit Logs ---
  addAuditLog(input: {
    userId?: string | null;
    username?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    detail?: string | null;
    ip?: string | null;
  }): void {
    const safeDetail = input.detail ? redactWebhookSecrets(input.detail) : null;
    this.db
      .prepare(
        `INSERT INTO audit_logs (user_id, username, action, target_type, target_id, detail, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.userId ?? null,
        input.username ?? null,
        input.action,
        input.targetType ?? null,
        input.targetId ?? null,
        safeDetail,
        input.ip ?? null,
        new Date().toISOString()
      );
  }

  listAuditLogs(limit = 200, actionFilter?: string): AuditLogDto[] {
    const clamped = Math.min(500, Math.max(1, limit));
    const rows = (actionFilter
      ? this.db
          .prepare(`SELECT * FROM audit_logs WHERE action LIKE ? ORDER BY id DESC LIMIT ?`)
          .all(`%${actionFilter}%`, clamped)
      : this.db
          .prepare(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?`)
          .all(clamped)) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      userId: r.user_id ? String(r.user_id) : null,
      username: r.username ? String(r.username) : null,
      action: String(r.action),
      targetType: r.target_type ? String(r.target_type) : null,
      targetId: r.target_id ? String(r.target_id) : null,
      detail: r.detail ? String(r.detail) : null,
      ip: r.ip ? String(r.ip) : null,
      createdAt: String(r.created_at),
    }));
  }

  // --- Admin Stats ---
  getAdminStats(): AdminStatsResponse {
    const userSummary = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN disabled = 0 THEN 1 ELSE 0 END) AS active,
                COALESCE(SUM(used_bytes), 0) AS used,
                COALESCE(SUM(quota_bytes), 0) AS quota
         FROM users`
      )
      .get() as Record<string, unknown>;

    const nodeSummary = this.db
      .prepare(
        `SELECT SUM(CASE WHEN type = 'file' AND status = 'ready' AND trashed_at IS NULL THEN 1 ELSE 0 END) AS files,
                SUM(CASE WHEN type = 'folder' AND status = 'ready' AND trashed_at IS NULL THEN 1 ELSE 0 END) AS folders,
                SUM(CASE WHEN trashed_at IS NOT NULL THEN 1 ELSE 0 END) AS trashed
         FROM nodes`
      )
      .get() as Record<string, unknown>;

    const chunkSummary = this.db
      .prepare(`SELECT COUNT(*) AS total FROM chunks`)
      .get() as { total: number };

    const webhookSummary = this.db
      .prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled FROM webhooks`
      )
      .get() as Record<string, unknown>;

    const userUsageRows = this.db
      .prepare(
        `SELECT u.id AS user_id, u.username, u.used_bytes, u.quota_bytes,
                COUNT(CASE WHEN n.type = 'file' AND n.status = 'ready' THEN 1 END) AS file_count
         FROM users u
         LEFT JOIN nodes n ON n.owner_id = u.id
         GROUP BY u.id
         ORDER BY u.used_bytes DESC, u.username ASC`
      )
      .all() as unknown as Array<Record<string, unknown>>;

    const userUsage: AdminUserUsageItem[] = userUsageRows.map((r) => ({
      userId: String(r.user_id),
      username: String(r.username),
      usedBytes: Number(r.used_bytes),
      quotaBytes: Number(r.quota_bytes),
      fileCount: Number(r.file_count),
    }));

    const mimeRows = this.db
      .prepare(
        `SELECT mime_type, COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS bytes
         FROM nodes
         WHERE type = 'file' AND status = 'ready'
         GROUP BY mime_type`
      )
      .all() as unknown as Array<{ mime_type: string; cnt: number; bytes: number }>;

    const categoryMap = new Map<string, AdminMimeBreakdownItem>();
    for (const r of mimeRows) {
      const cat = categorizeMime(r.mime_type);
      const curr = categoryMap.get(cat) ?? { category: cat, bytes: 0, count: 0 };
      curr.bytes += Number(r.bytes);
      curr.count += Number(r.cnt);
      categoryMap.set(cat, curr);
    }

    return {
      totalUsers: Number(userSummary.total ?? 0),
      activeUsers: Number(userSummary.active ?? 0),
      totalFiles: Number(nodeSummary.files ?? 0),
      totalFolders: Number(nodeSummary.folders ?? 0),
      totalChunks: Number(chunkSummary.total ?? 0),
      totalUsedBytes: Number(userSummary.used ?? 0),
      totalQuotaBytes: Number(userSummary.quota ?? 0),
      enabledWebhooks: Number(webhookSummary.enabled ?? 0),
      totalWebhooks: Number(webhookSummary.total ?? 0),
      trashedCount: Number(nodeSummary.trashed ?? 0),
      userUsage,
      mimeBreakdown: Array.from(categoryMap.values()).sort((a, b) => b.bytes - a.bytes),
    };
  }

  close(): void {
    this.db.close();
  }
}
