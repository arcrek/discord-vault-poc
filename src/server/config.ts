import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_RANDOM_MIN_CHUNK_BYTES,
  DEFAULT_USER_QUOTA_BYTES,
  DISCORD_STANDARD_MAX_CHUNK_BYTES,
} from "../shared/crypto.js";
import { parseMasterKey } from "./crypto.js";
import { redactWebhookSecrets, validateWebhookUrl } from "./discord.js";

export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_CHUNK_SIZE_BYTES = DISCORD_STANDARD_MAX_CHUNK_BYTES; // 9.5 MiB
export const DEFAULT_MIN_CHUNK_SIZE_BYTES = DEFAULT_RANDOM_MIN_CHUNK_BYTES; // 8 MiB
export const MAX_CHUNK_SIZE_BYTES = DISCORD_STANDARD_MAX_CHUNK_BYTES; // 9.5 MiB
export const DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS = 12;
export const MAX_UPLOAD_MAX_CONCURRENT_CHUNKS = 64;
export const DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK = 2;
export const MAX_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK = 4;
export const DEFAULT_DISCORD_UPLOAD_TIMEOUT_MS = 60_000;
export const MIN_DISCORD_UPLOAD_TIMEOUT_MS = 5_000;
export const MAX_DISCORD_UPLOAD_TIMEOUT_MS = 600_000;
export const DEFAULT_DB_PATH = "./data/vault-v2.sqlite";
export const DEFAULT_SESSION_TTL_DAYS = 7;
export const DEFAULT_TRASH_RETENTION_DAYS = 30;
export const DEFAULT_ORPHAN_UPLOAD_HOURS = 6;
export const DEFAULT_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_S3_REGION = "us-east-1";
export const DEFAULT_S3_PATH_PREFIX = "/s3";

export interface ServerConfig {
  port: number;
  host: string;
  chunkSizeBytes: number;
  minChunkSizeBytes: number;
  maxChunkSizeBytes: number;
  uploadMaxConcurrentChunks?: number;
  uploadMaxConcurrentPerWebhook?: number;
  discordUploadTimeoutMs?: number;
  dbPath: string;
  masterKey: Buffer;
  webhookUrls: string[];
  defaultQuotaBytes: number;
  sessionTtlDays: number;
  trashRetentionDays: number;
  orphanUploadHours: number;
  cleanupIntervalMs: number;
  cookieSecure: "auto" | "true" | "false";
  adminUsername: string | null;
  adminPassword: string | null;
  s3Host?: string | null;
  s3Region?: string;
  s3PathPrefix?: string | null;
}

export interface LoadConfigOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export function parseDotEnv(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eqIndex = withoutExport.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = withoutExport.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    parsed[key] = value;
  }

  return parsed;
}

function readDotEnvFile(cwd: string): Record<string, string> {
  const envPath = path.join(cwd, ".env");
  if (!fs.existsSync(envPath)) {
    return {};
  }
  const content = fs.readFileSync(envPath, "utf8");
  return parseDotEnv(content);
}

function parseStrictInt(raw: string, name: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for ${name}`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Out-of-range integer for ${name}`);
  }
  return value;
}

function parseS3Host(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    /\s/.test(trimmed)
  ) {
    throw new Error("Invalid S3_HOST: must be a bare hostname with optional :port (no scheme or path)");
  }
  const colonIdx = trimmed.indexOf(":");
  let hostname = trimmed;
  if (colonIdx !== -1) {
    if (trimmed.indexOf(":", colonIdx + 1) !== -1) {
      throw new Error("Invalid S3_HOST: invalid host:port format");
    }
    hostname = trimmed.slice(0, colonIdx);
    const portStr = trimmed.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) {
      throw new Error("Invalid S3_HOST: invalid port");
    }
    const portNum = Number.parseInt(portStr, 10);
    if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("Invalid S3_HOST: port must be between 1 and 65535");
    }
  }
  if (
    !hostname ||
    hostname.startsWith(".") ||
    hostname.endsWith(".") ||
    hostname.startsWith("-") ||
    hostname.endsWith("-") ||
    hostname.includes("..") ||
    !/^[a-z0-9.-]+$/.test(hostname)
  ) {
    throw new Error("Invalid S3_HOST: invalid hostname");
  }
  return trimmed;
}

function parseS3Region(raw: string | undefined): string {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  const region = trimmed === "" ? DEFAULT_S3_REGION : trimmed;
  if (!/^[a-z0-9-]+$/.test(region)) {
    throw new Error("Invalid S3_REGION: must match /^[a-z0-9-]+$/");
  }
  return region;
}

function parseS3PathPrefix(raw: string | undefined): string | null {
  if (raw === undefined) {
    return DEFAULT_S3_PATH_PREFIX;
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "" || lower === "none" || lower === "false") {
    return null;
  }
  if (/\s/.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error("Invalid S3_PATH_PREFIX");
  }
  let normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  normalized = normalized.replace(/\/+$/, "");
  if (normalized === "" || normalized === "/") {
    throw new Error("Invalid S3_PATH_PREFIX: cannot be '/'");
  }
  if (normalized.includes("//")) {
    throw new Error("Invalid S3_PATH_PREFIX: cannot contain empty segments");
  }
  const lowerNorm = normalized.toLowerCase();
  for (const reserved of ["/api", "/dav", "/s"]) {
    if (lowerNorm === reserved || lowerNorm.startsWith(`${reserved}/`)) {
      throw new Error(`Invalid S3_PATH_PREFIX: conflicts with reserved route '${reserved}'`);
    }
  }
  return normalized;
}

export function loadConfig(
  options: LoadConfigOptions = {}
): ServerConfig & {
  uploadMaxConcurrentChunks: number;
  uploadMaxConcurrentPerWebhook: number;
  discordUploadTimeoutMs: number;
  s3Host: string | null;
  s3Region: string;
  s3PathPrefix: string | null;
} {
  const cwd = options.cwd ?? process.cwd();
  const sourceEnv = options.env ?? process.env;
  const dotEnv = readDotEnvFile(cwd);

  const merged: Record<string, string | undefined> = { ...dotEnv };
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  const rawMasterKey = merged.VAULT_MASTER_KEY?.trim() ?? "";
  if (!rawMasterKey) {
    throw new Error(
      "VAULT_MASTER_KEY is required (generate with `openssl rand -hex 32` and set in .env)"
    );
  }
  const masterKey = parseMasterKey(rawMasterKey);

  const port = merged.PORT && merged.PORT.trim() !== "" ? parseStrictInt(merged.PORT, "PORT") : DEFAULT_PORT;
  if (port < 0 || port > 65535) {
    throw new Error("PORT must be between 0 and 65535");
  }

  const host = merged.HOST && merged.HOST.trim() !== "" ? merged.HOST.trim() : DEFAULT_HOST;

  const chunkSizeBytes =
    merged.CHUNK_SIZE_BYTES && merged.CHUNK_SIZE_BYTES.trim() !== ""
      ? parseStrictInt(merged.CHUNK_SIZE_BYTES, "CHUNK_SIZE_BYTES")
      : DEFAULT_CHUNK_SIZE_BYTES;

  if (chunkSizeBytes <= 0 || chunkSizeBytes > MAX_CHUNK_SIZE_BYTES) {
    throw new Error(`CHUNK_SIZE_BYTES must be between 1 and ${MAX_CHUNK_SIZE_BYTES}`);
  }

  const defaultMin = Math.min(DEFAULT_MIN_CHUNK_SIZE_BYTES, chunkSizeBytes);
  const minChunkSizeBytes =
    merged.MIN_CHUNK_SIZE_BYTES && merged.MIN_CHUNK_SIZE_BYTES.trim() !== ""
      ? parseStrictInt(merged.MIN_CHUNK_SIZE_BYTES, "MIN_CHUNK_SIZE_BYTES")
      : defaultMin;

  if (minChunkSizeBytes <= 0 || minChunkSizeBytes > chunkSizeBytes) {
    throw new Error(`MIN_CHUNK_SIZE_BYTES must be between 1 and ${chunkSizeBytes}`);
  }

  const uploadMaxConcurrentChunks =
    merged.UPLOAD_MAX_CONCURRENT_CHUNKS && merged.UPLOAD_MAX_CONCURRENT_CHUNKS.trim() !== ""
      ? parseStrictInt(merged.UPLOAD_MAX_CONCURRENT_CHUNKS, "UPLOAD_MAX_CONCURRENT_CHUNKS")
      : DEFAULT_UPLOAD_MAX_CONCURRENT_CHUNKS;

  if (
    uploadMaxConcurrentChunks < 1 ||
    uploadMaxConcurrentChunks > MAX_UPLOAD_MAX_CONCURRENT_CHUNKS
  ) {
    throw new Error(
      `UPLOAD_MAX_CONCURRENT_CHUNKS must be between 1 and ${MAX_UPLOAD_MAX_CONCURRENT_CHUNKS}`
    );
  }

  const uploadMaxConcurrentPerWebhook =
    merged.UPLOAD_MAX_CONCURRENT_PER_WEBHOOK &&
    merged.UPLOAD_MAX_CONCURRENT_PER_WEBHOOK.trim() !== ""
      ? parseStrictInt(
          merged.UPLOAD_MAX_CONCURRENT_PER_WEBHOOK,
          "UPLOAD_MAX_CONCURRENT_PER_WEBHOOK"
        )
      : DEFAULT_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK;

  if (
    uploadMaxConcurrentPerWebhook < 1 ||
    uploadMaxConcurrentPerWebhook > MAX_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK
  ) {
    throw new Error(
      `UPLOAD_MAX_CONCURRENT_PER_WEBHOOK must be between 1 and ${MAX_UPLOAD_MAX_CONCURRENT_PER_WEBHOOK}`
    );
  }

  const discordUploadTimeoutMs =
    merged.DISCORD_UPLOAD_TIMEOUT_MS && merged.DISCORD_UPLOAD_TIMEOUT_MS.trim() !== ""
      ? parseStrictInt(merged.DISCORD_UPLOAD_TIMEOUT_MS, "DISCORD_UPLOAD_TIMEOUT_MS")
      : DEFAULT_DISCORD_UPLOAD_TIMEOUT_MS;

  if (
    discordUploadTimeoutMs < MIN_DISCORD_UPLOAD_TIMEOUT_MS ||
    discordUploadTimeoutMs > MAX_DISCORD_UPLOAD_TIMEOUT_MS
  ) {
    throw new Error(
      `DISCORD_UPLOAD_TIMEOUT_MS must be between ${MIN_DISCORD_UPLOAD_TIMEOUT_MS} and ${MAX_DISCORD_UPLOAD_TIMEOUT_MS}`
    );
  }

  const dbPath = merged.DB_PATH && merged.DB_PATH.trim() !== "" ? merged.DB_PATH.trim() : DEFAULT_DB_PATH;

  const rawWebhookList =
    merged.DISCORD_WEBHOOK_URLS && merged.DISCORD_WEBHOOK_URLS.trim() !== ""
      ? merged.DISCORD_WEBHOOK_URLS
      : merged.DISCORD_WEBHOOK_URL ?? "";

  const webhookUrls = rawWebhookList
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const url of webhookUrls) {
    if (!validateWebhookUrl(url)) {
      throw new Error(`Invalid Discord webhook URL configured: ${redactWebhookSecrets(url)}`);
    }
  }

  const defaultQuotaBytes =
    merged.DEFAULT_QUOTA_BYTES && merged.DEFAULT_QUOTA_BYTES.trim() !== ""
      ? parseStrictInt(merged.DEFAULT_QUOTA_BYTES, "DEFAULT_QUOTA_BYTES")
      : DEFAULT_USER_QUOTA_BYTES;

  const sessionTtlDays =
    merged.SESSION_TTL_DAYS && merged.SESSION_TTL_DAYS.trim() !== ""
      ? Math.max(1, parseStrictInt(merged.SESSION_TTL_DAYS, "SESSION_TTL_DAYS"))
      : DEFAULT_SESSION_TTL_DAYS;

  const trashRetentionDays =
    merged.TRASH_RETENTION_DAYS && merged.TRASH_RETENTION_DAYS.trim() !== ""
      ? Math.max(1, parseStrictInt(merged.TRASH_RETENTION_DAYS, "TRASH_RETENTION_DAYS"))
      : DEFAULT_TRASH_RETENTION_DAYS;

  const orphanUploadHours =
    merged.ORPHAN_UPLOAD_HOURS && merged.ORPHAN_UPLOAD_HOURS.trim() !== ""
      ? Math.max(1, parseStrictInt(merged.ORPHAN_UPLOAD_HOURS, "ORPHAN_UPLOAD_HOURS"))
      : DEFAULT_ORPHAN_UPLOAD_HOURS;

  const cleanupIntervalMs =
    merged.CLEANUP_INTERVAL_MS && merged.CLEANUP_INTERVAL_MS.trim() !== ""
      ? parseStrictInt(merged.CLEANUP_INTERVAL_MS, "CLEANUP_INTERVAL_MS")
      : DEFAULT_CLEANUP_INTERVAL_MS;

  const rawCookieSecure = (merged.COOKIE_SECURE ?? "auto").trim().toLowerCase();
  const cookieSecure: "auto" | "true" | "false" =
    rawCookieSecure === "true" || rawCookieSecure === "false" ? rawCookieSecure : "auto";

  const adminUsername = merged.ADMIN_USERNAME?.trim() || null;
  const adminPassword = merged.ADMIN_PASSWORD?.trim() || null;

  const s3Host = parseS3Host(merged.S3_HOST);
  const s3Region = parseS3Region(merged.S3_REGION);
  const s3PathPrefix = parseS3PathPrefix(merged.S3_PATH_PREFIX);

  return {
    port,
    host,
    chunkSizeBytes,
    minChunkSizeBytes,
    maxChunkSizeBytes: MAX_CHUNK_SIZE_BYTES,
    uploadMaxConcurrentChunks,
    uploadMaxConcurrentPerWebhook,
    discordUploadTimeoutMs,
    dbPath,
    masterKey,
    webhookUrls,
    defaultQuotaBytes,
    sessionTtlDays,
    trashRetentionDays,
    orphanUploadHours,
    cleanupIntervalMs,
    cookieSecure,
    adminUsername,
    adminPassword,
    s3Host,
    s3Region,
    s3PathPrefix,
  };
}
