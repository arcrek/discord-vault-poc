import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FileMetadata, WebhookMode } from "../shared/types.js";

export interface CreateFileInput {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  noncePrefix: string;
  webhookMode: WebhookMode;
  byoWebhookUrl: string | null;
  status?: "uploading" | "ready";
  createdAt?: string;
}

export interface UpsertChunkInput {
  fileId: string;
  chunkIndex: number;
  messageId: string;
  webhookIndex: number;
  webhookUrl: string;
  plaintextSize: number;
  ciphertextSize: number;
  cdnUrl: string | null;
  cdnExpiresAt: number | null;
}

export interface ChunkRecord {
  fileId: string;
  chunkIndex: number;
  messageId: string;
  webhookIndex: number;
  webhookUrl: string;
  plaintextSize: number;
  ciphertextSize: number;
  cdnUrl: string | null;
  cdnExpiresAt: number | null;
}

interface FileRow {
  id: string;
  name: string;
  mime_type: string;
  size: number;
  chunk_size: number;
  total_chunks: number;
  nonce_prefix: string;
  webhook_mode: string;
  status: string;
  created_at: string;
}

interface ChunkRow {
  file_id: string;
  chunk_index: number;
  message_id: string;
  webhook_index: number;
  webhook_url: string;
  plaintext_size: number;
  ciphertext_size: number;
  cdn_url: string | null;
  cdn_expires_at: number | null;
}

function toFileMetadata(row: FileRow): FileMetadata {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mime_type,
    size: Number(row.size),
    chunkSize: Number(row.chunk_size),
    totalChunks: Number(row.total_chunks),
    noncePrefix: row.nonce_prefix,
    webhookMode: row.webhook_mode as WebhookMode,
    status: row.status as "uploading" | "ready",
    createdAt: row.created_at,
  };
}

function toChunkRecord(row: ChunkRow): ChunkRecord {
  return {
    fileId: row.file_id,
    chunkIndex: Number(row.chunk_index),
    messageId: row.message_id,
    webhookIndex: Number(row.webhook_index),
    webhookUrl: row.webhook_url,
    plaintextSize: Number(row.plaintext_size),
    ciphertextSize: Number(row.ciphertext_size),
    cdnUrl: row.cdn_url ?? null,
    cdnExpiresAt: row.cdn_expires_at === null || row.cdn_expires_at === undefined ? null : Number(row.cdn_expires_at),
  };
}

export class VaultDb {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      const parentDir = path.dirname(path.resolve(dbPath));
      fs.mkdirSync(parentDir, { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        chunk_size INTEGER NOT NULL,
        total_chunks INTEGER NOT NULL,
        nonce_prefix TEXT NOT NULL,
        webhook_mode TEXT NOT NULL,
        byo_webhook_url TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chunks (
        file_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        webhook_index INTEGER NOT NULL,
        webhook_url TEXT NOT NULL,
        plaintext_size INTEGER NOT NULL,
        ciphertext_size INTEGER NOT NULL,
        cdn_url TEXT,
        cdn_expires_at INTEGER,
        PRIMARY KEY (file_id, chunk_index),
        FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
      );
    `);
  }

  createFile(input: CreateFileInput): FileMetadata {
    const status = input.status ?? "uploading";
    const createdAt = input.createdAt ?? new Date().toISOString();

    const stmt = this.db.prepare(`
      INSERT INTO files (
        id, name, mime_type, size, chunk_size, total_chunks,
        nonce_prefix, webhook_mode, byo_webhook_url, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      input.id,
      input.name,
      input.mimeType,
      input.size,
      input.chunkSize,
      input.totalChunks,
      input.noncePrefix,
      input.webhookMode,
      input.byoWebhookUrl,
      status,
      createdAt
    );

    return {
      id: input.id,
      name: input.name,
      mimeType: input.mimeType,
      size: input.size,
      chunkSize: input.chunkSize,
      totalChunks: input.totalChunks,
      noncePrefix: input.noncePrefix,
      webhookMode: input.webhookMode,
      status,
      createdAt,
    };
  }

  getFile(fileId: string): FileMetadata | null {
    const stmt = this.db.prepare(`
      SELECT id, name, mime_type, size, chunk_size, total_chunks,
             nonce_prefix, webhook_mode, status, created_at
      FROM files
      WHERE id = ?
    `);
    const row = stmt.get(fileId) as FileRow | undefined;
    return row ? toFileMetadata(row) : null;
  }

  getFileByoWebhookUrl(fileId: string): string | null {
    const stmt = this.db.prepare(`SELECT byo_webhook_url FROM files WHERE id = ?`);
    const row = stmt.get(fileId) as { byo_webhook_url: string | null } | undefined;
    return row?.byo_webhook_url ?? null;
  }

  listFiles(): FileMetadata[] {
    const stmt = this.db.prepare(`
      SELECT id, name, mime_type, size, chunk_size, total_chunks,
             nonce_prefix, webhook_mode, status, created_at
      FROM files
      ORDER BY created_at DESC, rowid DESC
    `);
    const rows = stmt.all() as unknown as FileRow[];
    return rows.map(toFileMetadata);
  }

  upsertChunk(input: UpsertChunkInput): void {
    const stmt = this.db.prepare(`
      INSERT INTO chunks (
        file_id, chunk_index, message_id, webhook_index, webhook_url,
        plaintext_size, ciphertext_size, cdn_url, cdn_expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (file_id, chunk_index) DO UPDATE SET
        message_id = excluded.message_id,
        webhook_index = excluded.webhook_index,
        webhook_url = excluded.webhook_url,
        plaintext_size = excluded.plaintext_size,
        ciphertext_size = excluded.ciphertext_size,
        cdn_url = excluded.cdn_url,
        cdn_expires_at = excluded.cdn_expires_at
    `);

    stmt.run(
      input.fileId,
      input.chunkIndex,
      input.messageId,
      input.webhookIndex,
      input.webhookUrl,
      input.plaintextSize,
      input.ciphertextSize,
      input.cdnUrl,
      input.cdnExpiresAt
    );
  }

  getChunk(fileId: string, chunkIndex: number): ChunkRecord | null {
    const stmt = this.db.prepare(`
      SELECT file_id, chunk_index, message_id, webhook_index, webhook_url,
             plaintext_size, ciphertext_size, cdn_url, cdn_expires_at
      FROM chunks
      WHERE file_id = ? AND chunk_index = ?
    `);
    const row = stmt.get(fileId, chunkIndex) as ChunkRow | undefined;
    return row ? toChunkRecord(row) : null;
  }

  listChunks(fileId: string): ChunkRecord[] {
    const stmt = this.db.prepare(`
      SELECT file_id, chunk_index, message_id, webhook_index, webhook_url,
             plaintext_size, ciphertext_size, cdn_url, cdn_expires_at
      FROM chunks
      WHERE file_id = ?
      ORDER BY chunk_index ASC
    `);
    const rows = stmt.all(fileId) as unknown as ChunkRow[];
    return rows.map(toChunkRecord);
  }

  markFileReady(fileId: string): FileMetadata | null {
    const stmt = this.db.prepare(`UPDATE files SET status = 'ready' WHERE id = ?`);
    const result = stmt.run(fileId);
    if (Number(result.changes) === 0) {
      return null;
    }
    return this.getFile(fileId);
  }

  updateChunkCdnUrl(fileId: string, chunkIndex: number, cdnUrl: string, cdnExpiresAt: number | null): void {
    const stmt = this.db.prepare(`
      UPDATE chunks
      SET cdn_url = ?, cdn_expires_at = ?
      WHERE file_id = ? AND chunk_index = ?
    `);
    stmt.run(cdnUrl, cdnExpiresAt, fileId, chunkIndex);
  }

  invalidateFileCache(fileId: string): number {
    const stmt = this.db.prepare(`
      UPDATE chunks
      SET cdn_url = NULL, cdn_expires_at = NULL
      WHERE file_id = ?
    `);
    const result = stmt.run(fileId);
    return Number(result.changes);
  }

  deleteFile(fileId: string): boolean {
    const stmt = this.db.prepare(`DELETE FROM files WHERE id = ?`);
    const result = stmt.run(fileId);
    return Number(result.changes) > 0;
  }

  getTableColumns(table: "files" | "chunks"): string[] {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }

  close(): void {
    this.db.close();
  }
}
