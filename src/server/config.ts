import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_RANDOM_MIN_CHUNK_BYTES,
  DISCORD_STANDARD_MAX_CHUNK_BYTES,
} from "../shared/crypto.js";
import { redactWebhookSecrets, validateWebhookUrl } from "./discord.js";

export const DEFAULT_PORT = 3000;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_CHUNK_SIZE_BYTES = DISCORD_STANDARD_MAX_CHUNK_BYTES; // 9.5 MiB (standard Discord max safe ceiling)
export const DEFAULT_MIN_CHUNK_SIZE_BYTES = DEFAULT_RANDOM_MIN_CHUNK_BYTES; // 2 MiB
export const MAX_CHUNK_SIZE_BYTES = DISCORD_STANDARD_MAX_CHUNK_BYTES; // 9.5 MiB
export const DEFAULT_DB_PATH = "./data/vault.sqlite";

export interface ServerConfig {
  port: number;
  host: string;
  chunkSizeBytes: number;
  minChunkSizeBytes: number;
  maxChunkSizeBytes: number;
  dbPath: string;
  webhookUrls: string[];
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

export function loadConfig(options: LoadConfigOptions = {}): ServerConfig {
  const cwd = options.cwd ?? process.cwd();
  const sourceEnv = options.env ?? process.env;
  const dotEnv = readDotEnvFile(cwd);

  const merged: Record<string, string | undefined> = { ...dotEnv };
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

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

  return {
    port,
    host,
    chunkSizeBytes,
    minChunkSizeBytes,
    maxChunkSizeBytes: MAX_CHUNK_SIZE_BYTES,
    dbPath,
    webhookUrls,
  };
}
