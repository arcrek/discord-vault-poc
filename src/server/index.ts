import path from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { VaultDb } from "./db.js";
import { DiscordClient, WebhookPool } from "./discord.js";

function main(): void {
  const config = loadConfig();
  const db = new VaultDb(config.dbPath);
  const pool = new WebhookPool(config.webhookUrls);
  const discord = new DiscordClient();

  const staticDir =
    process.env.STATIC_DIR && process.env.STATIC_DIR.trim() !== ""
      ? path.resolve(process.env.STATIC_DIR)
      : path.resolve(process.cwd(), "dist/public");

  const app = createApp({
    config,
    db,
    pool,
    discord,
    staticDir,
  });

  const server = serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      console.log(
        `[discord-vault] listening on http://${info.address}:${info.port} (poolSize=${pool.size}, chunkSize=${config.chunkSizeBytes}, db=${config.dbPath})`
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
