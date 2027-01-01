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
import { createS3Handler, isS3HostMatch } from "./routes/s3.js";
import { createS3KeyRoutes } from "./routes/s3Keys.js";
import { createShareRoutes } from "./routes/shares.js";
import { createUploadRoutes } from "./routes/uploads.js";
import { createWebDavRoutes } from "./routes/webdav.js";
import { CleanupService } from "./services/cleanup.js";
import { FsService } from "./services/fs.js";
import { S3MultipartService } from "./services/s3Multipart.js";
import { StorageService, UpstreamRateLimitedError } from "./services/storage.js";

export interface CreateAppOptions {
  config: ServerConfig;
  db: VaultDb;
  discord: DiscordClient;
  staticDir?: string;
  s3MinPartSizeBytes?: number;
}

export interface CreatedApp {
  app: Hono;
  storage: StorageService;
  fsService: FsService;
  s3Multipart: S3MultipartService;
  cleanup: CleanupService;
}

export function createApp(options: CreateAppOptions): CreatedApp {
  const { config, db, discord, staticDir } = options;

  bootstrapInitialData(db, config);

  const storage = new StorageService(db, discord, config);
  const fsService = new FsService(db, storage);
  const s3Multipart = new S3MultipartService(db, fsService, storage, {
    minPartSizeBytes: options.s3MinPartSizeBytes,
  });
  const cleanup = new CleanupService(db, fsService, storage);

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof UpstreamRateLimitedError) {
      c.header("Retry-After", String(err.retryAfterSeconds));
      return c.json(
        { error: err.message, retryAfterSeconds: err.retryAfterSeconds },
        503
      );
    }
    const safeMessage = redactWebhookSecrets(
      err instanceof Error ? err.message : "Internal server error"
    );
    return c.json({ error: safeMessage }, 500);
  });

  // S3 API Gateway dispatch MUST run before cookie origin guards, /api/*, /dav/*, /s/*, and static files
  const s3Handler = createS3Handler({ db, fsService, storage, s3Multipart, config });
  app.use("*", async (c, next) => {
    const req = c.req.raw;
    if (config.s3Host && isS3HostMatch(req, config.s3Host)) {
      return s3Handler(req, null);
    }
    const prefix = config.s3PathPrefix;
    if (prefix) {
      const pathname = new URL(req.url).pathname;
      if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
        return s3Handler(req, prefix);
      }
    }
    await next();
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
  app.route("/", createS3KeyRoutes(db, config));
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

  return { app, storage, fsService, s3Multipart, cleanup };
}
