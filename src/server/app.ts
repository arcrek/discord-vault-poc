import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { serveStatic } from "@hono/node-server/serve-static";
import type { ServerConfig } from "./config.js";
import type { VaultDb } from "./db.js";
import { DiscordClient, redactWebhookSecrets } from "./discord.js";
import { bootstrapInitialData, requireSameOriginForCookieMutations } from "./middleware/auth.js";
import { createAdminRoutes } from "./routes/admin.js";
import { createAuthRoutes } from "./routes/auth.js";
import { createNodeRoutes } from "./routes/nodes.js";
import { createShareRoutes } from "./routes/shares.js";
import { createUploadRoutes } from "./routes/uploads.js";
import { createWebDavRoutes } from "./routes/webdav.js";
import { CleanupService } from "./services/cleanup.js";
import { FsService } from "./services/fs.js";
import { StorageService } from "./services/storage.js";

export interface CreateAppOptions {
  config: ServerConfig;
  db: VaultDb;
  discord: DiscordClient;
  staticDir?: string;
}

export interface CreatedApp {
  app: Hono;
  storage: StorageService;
  fsService: FsService;
  cleanup: CleanupService;
}

export function createApp(options: CreateAppOptions): CreatedApp {
  const { config, db, discord, staticDir } = options;

  bootstrapInitialData(db, config);

  const storage = new StorageService(db, discord, config);
  const fsService = new FsService(db, storage);
  const cleanup = new CleanupService(db, fsService, storage);

  const app = new Hono();

  app.onError((err, c) => {
    const safeMessage = redactWebhookSecrets(
      err instanceof Error ? err.message : "Internal server error"
    );
    return c.json({ error: safeMessage }, 500);
  });

  app.use("/api/*", requireSameOriginForCookieMutations());

  app.get("/api/health", (c) => {
    return c.json({
      ok: true,
      version: "1.0.0",
      needsSetup: db.countUsers() === 0,
    });
  });

  // Mount API and WebDAV routers
  app.route("/", createAuthRoutes(db, discord, config));
  app.route("/", createNodeRoutes(db, fsService, storage));
  app.route("/", createUploadRoutes(db, fsService));
  app.route("/", createShareRoutes(db, fsService, storage, config));
  app.route("/", createAdminRoutes(db, discord, fsService, cleanup, storage));
  app.route("/", createWebDavRoutes(db, fsService, storage));

  app.all("/api/*", (c) => {
    return c.json({ error: "Not found" }, 404);
  });

  if (staticDir && fs.existsSync(staticDir)) {
    const relativeRoot = path.relative(process.cwd(), path.resolve(staticDir)) || ".";
    const indexPath = path.join(path.resolve(staticDir), "index.html");

    app.use("/*", serveStatic({ root: relativeRoot }));

    if (fs.existsSync(indexPath)) {
      app.get("/*", serveStatic({ root: relativeRoot, path: "index.html" }));
    }
  }

  return { app, storage, fsService, cleanup };
}
