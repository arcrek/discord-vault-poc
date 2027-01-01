import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { VaultDb } from "./db.js";
import { DiscordClient } from "./discord.js";

function main(): void {
  const config = loadConfig();
  const db = new VaultDb(config.dbPath, config.masterKey, {
    defaultQuotaBytes: config.defaultQuotaBytes,
    trashRetentionDays: config.trashRetentionDays,
    orphanUploadHours: config.orphanUploadHours,
  });
  const discord = new DiscordClient({
    uploadTimeoutMs: config.discordUploadTimeoutMs,
  });

  const staticDir =
    process.env.STATIC_DIR && process.env.STATIC_DIR.trim() !== ""
      ? path.resolve(process.env.STATIC_DIR)
      : path.resolve(process.cwd(), "dist/public");

  const { app, cleanup } = createApp({
    config,
    db,
    discord,
    staticDir,
  });

  cleanup.start(config.cleanupIntervalMs);

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      const enabledWebhooks = db.listEnabledWebhooksDecrypted().length;
      console.log(
        `[discord-vault] listening on http://${info.address}:${info.port} (webhooks=${enabledWebhooks}, chunkRange=${config.minChunkSizeBytes}-${config.chunkSizeBytes}, maxConcurrentChunks=${config.uploadMaxConcurrentChunks}, maxPerWebhook=${config.uploadMaxConcurrentPerWebhook}, db=${config.dbPath})`
      );
    }
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[discord-vault] received ${signal}, shutting down...`);
    cleanup.stop();
    server.close(() => {
      try {
        db.close();
      } catch {
        // Ignore close errors during shutdown
      }
      process.exit(0);
    });
    if ("closeIdleConnections" in server && typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();
