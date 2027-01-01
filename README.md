# DiscordVault

> **Warning — Technical Research & Personal Lab Use Only (Discord ToS Notice)**
> Using Discord as external file/CDN storage violates Discord's Terms of Service and carries data-loss, webhook-revocation, and account-suspension risks. Do **not** store irreplaceable or production-critical data in DiscordVault. Run only against a disposable Discord test server/channel.

**DiscordVault** is a self-hosted, multi-user cloud drive, **WebDAV (RFC 4918 Class 1 & 2)** server, and **S3-Compatible API Gateway (SigV4 path-style)** backed by Discord webhooks and local SQLite metadata. Files are split on-the-fly into randomized `8 MiB – 9.5 MiB` chunks, encrypted server-side with **DV3 AES-256-GCM** using per-file HKDF-SHA256 keys, uploaded in parallel with bounded RAM via a global chunk semaphore and rate-limit-aware webhook scheduler, and served over a modern **Material 3** web app, standard WebDAV clients, and AWS S3 SDKs/CLIs.

---

## Architecture & Key Features

- **Server-Side DV3 Chunked AES-256-GCM Encryption & Parallel Uploads**:
  - Streams uploads directly into randomized chunk sizes (`MIN_CHUNK_SIZE_BYTES` to `CHUNK_SIZE_BYTES`, default `8 MiB – 9.5 MiB`; backward-compatible with existing variable-size chunks) safe under Discord's standard unboosted 10 MiB attachment ceiling.
  - Supports parallel chunked upload sessions (`/api/uploads/*`), a parallel multi-file Web UI upload pool sharing a single chunk concurrency budget with smooth XHR byte-level progress, and concurrent streaming fan-out across multiple webhooks.
  - Bounded server-wide by `UPLOAD_MAX_CONCURRENT_CHUNKS` (default `12`, range `1–64`; lower to `4` on `<= 512 MB` VPS hosts) with per-webhook pipelining (`UPLOAD_MAX_CONCURRENT_PER_WEBHOOK`, default `2`, range `1–4` for admin pool webhooks; BYO webhooks stay `1`), proactive `X-RateLimit-*` + global cooldown tracking, per-chunk upstream timeouts (`DISCORD_UPLOAD_TIMEOUT_MS`), and immediate failover to healthy webhooks on HTTP `429` as well as transient `5xx`/network/timeout errors.
  - Derives a unique 256-bit key per file via HKDF-SHA256 from `VAULT_MASTER_KEY` and binds `("DV3", fileId, chunkIndex, isFinal, chunkByteOffset, plaintextSize)` into AAD — preventing bit-flip tampering, chunk reordering, cross-file swaps, truncation, and offset spoofing even on unknown-length chunked streams.
  - All Discord webhook URLs (admin pool, user BYO webhooks, and per-chunk webhook references) are encrypted at rest in SQLite (`node:sqlite`) with context-bound AES-256-GCM.
- **HTTP `206 Partial Content` Streaming & CDN Re-Sign Deduplication**:
  - Binary-searches variable chunk offsets ($O(\log N)$) to fetch and decrypt only the chunks covering requested byte ranges — enabling instant video/audio scrubbing in browsers, VLC, and Infuse.
  - Tracks Discord signed CDN `ex` timestamps (proactive 60s expiry buffer + reactive 403/404/410 fallback) and deduplicates concurrent in-flight `GET /messages/:id` re-signs per chunk.
  - Enforces a strict Discord CDN host allowlist (`cdn.discordapp.com`, `media.discordapp.net`) to prevent SSRF, and honors Discord `429 Retry-After` rate limits.
- **Multi-User Virtual File System, Quotas & Sharing**:
  - Role-based access (`admin` / `member`), First-Run Admin Setup, optional public signup toggle, scrypt password hashing, HttpOnly session cookies, and audit logging.
  - Nested folders, binary & multipart streaming uploads, rename, move (with cycle protection), recursive folder copy (re-encrypted with fresh chunk keys/messages), Trash with conflict-safe restore, and automated background retention/orphan cleanup.
  - **Internal Sharing**: Share files or folders with other users (`read` or `write`), inherited automatically down folder subtrees.
  - **Public Share Links**: Generate unauthenticated download/folder-browse links with optional password protection and expiration timestamps.
  - **Multi-Webhook Pool & BYO Webhook Override**: Round-robin across admin-managed webhooks, with optional per-user BYO Discord webhook override controlled by admin policy.
- **Material 3 Web UI (React 19 + MUI v9 & MUI X v9)**:
  - Built with `@mui/material` v9, `@mui/x-data-grid`, `@mui/x-tree-view`, `@mui/x-charts`, and `@mui/x-date-pickers` featuring drag-and-drop uploads, media/document previews, folder tree navigation, sharing modals, and an Admin analytics dashboard.
- **RFC 4918 WebDAV (Class 1 & 2) + `/dav/_Shared/`**:
  - Authenticated via scoped **WebDAV App Passwords** (`read` or `write`) — your main account password is never accepted on `/dav/`.
  - Supports `OPTIONS`, `PROPFIND` (Depth 0 & 1), `GET`/`HEAD` (with `Range`), `PUT` (including chunked streaming without `Content-Length`), `MKCOL`, `MOVE`, `COPY`, `DELETE` (soft-deletes to Trash), `LOCK`, `UNLOCK`, and `PROPPATCH`.
  - Exposes items shared with you under the virtual `/dav/_Shared/` directory (disambiguating duplicate names as `<name> (<owner>)`).
- **S3-Compatible API Gateway (SigV4 Path-Style)**:
  - Authenticated via per-user **S3 Access Keys** (`read` or `write` scope, optional per-bucket `allowedBuckets` restriction) with AWS Signature Version 4 (Authorization header, `aws-chunked` streaming, and presigned URLs).
  - Unifies S3 buckets directly with your top-level Drive folders — objects uploaded via S3 appear immediately in the Web UI and WebDAV, and vice versa.
  - Supports `ListBuckets`, `CreateBucket`, `HeadBucket`, `DeleteBucket`, `ListObjectsV2`, `ListObjects` (v1), `PutObject`, `HeadObject`, `GetObject` (`Range` 206, conditional headers, response overrides), `CopyObject`, `DeleteObject`, `DeleteObjects`, and zero-reupload **Multipart Uploads** (`CreateMultipartUpload`, `UploadPart`, `ListParts`, `ListMultipartUploads`, `CompleteMultipartUpload`, `AbortMultipartUpload`).

---

## Quick Start

### Option 1: Local Node.js (`>= 22.13`)

1. Generate a 32-byte master key and create `.env`:
   ```bash
   cp .env.example .env
   openssl rand -hex 32
   ```
   Paste the generated 64-character hex string into `VAULT_MASTER_KEY` in `.env`, and set `DISCORD_WEBHOOK_URLS` to one or more disposable Discord webhook URLs.

2. Install dependencies, build, and start:
   ```bash
   npm install
   npm run build
   npm start
   ```

3. Open `http://127.0.0.1:3000` and complete the **First-Run Admin Setup** screen.

### Option 2: Docker Compose

1. Create `.env` from `.env.example` and configure `VAULT_MASTER_KEY` and `DISCORD_WEBHOOK_URLS`:
   ```bash
   cp .env.example .env
   # Edit .env with VAULT_MASTER_KEY=$(openssl rand -hex 32) and DISCORD_WEBHOOK_URLS=...
   ```

2. Build and start the container:
   ```bash
   docker compose up -d --build
   ```

3. Open `http://localhost:3000` (SQLite data persists in the Docker named volume `vault_data` mounted at `/app/data/vault-v2.sqlite`).

---

## WebDAV Setup Guide (`/dav/` & `/dav/_Shared/`)

1. Sign in to the DiscordVault web UI, open **Account / WebDAV App Passwords**, and create a new App Password with either **`read`** (read-only) or **`write`** (read/write) scope.
2. Copy the generated secret (`dv_...`) — it is shown once.
3. Connect using:
   - **URL**: `http://<your-host>:3000/dav/` (use `https://` behind a reverse proxy)
   - **Username**: your DiscordVault username
   - **Password**: the generated **App Password** (not your main login password)

### Client Examples

- **macOS Finder**: Press `Cmd + K` (*Connect to Server*) → enter `http://<host>:3000/dav/` → authenticate with username & App Password.
- **Windows File Explorer**: *Map network drive* → enter `https://<host>/dav/` (note: Windows WebClient requires HTTPS unless `BasicAuthLevel` is adjusted) → enter username & App Password.
- **rclone**:
  ```bash
  rclone config create discordvault webdav \
    url=http://127.0.0.1:3000/dav/ \
    vendor=other \
    user=YOUR_USERNAME \
    pass=YOUR_APP_PASSWORD

  rclone ls discordvault:
  rclone ls discordvault:_Shared
  ```
- **VLC / Infuse**: Add a new **WebDAV** share pointing to `<host>` with path `/dav/`, your username, and a `read`-scope App Password for direct HTTP `206` seekable media playback (including shared libraries inside `/dav/_Shared/`).

> **Note on `/dav/_Shared/`**: Direct uploads, `MKCOL`, or `DELETE` on `/dav/_Shared` itself are blocked (`403`). Inside any folder shared with `write` permission (e.g. `/dav/_Shared/TeamFolder/`), you can upload, create subfolders, rename/move, and delete files — updates appear immediately in the owner's drive.

---

## S3-Compatible API Gateway Setup Guide

DiscordVault exposes a path-style S3-compatible API secured by **AWS Signature Version 4 (SigV4)** and per-user **S3 Access Keys** (created under **Account → S3 Access Keys** in the Web UI or `POST /api/account/s3-keys`).

### Bucket ↔ Drive Mapping & Delete Semantics
- **Unified Storage**: Each valid S3 bucket corresponds directly to a top-level folder in your personal Drive whose name matches S3 bucket naming rules (`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`, excluding IPv4 literals and `_Shared`). Nested object keys (e.g. `backups/2026/db.sql`) automatically map to Drive subfolders and appear immediately in both the Web UI and WebDAV.
- **Visibility Filter**: Loose files at Drive root and top-level folders with non-S3 names (e.g. uppercase letters or spaces) remain private to Drive/WebDAV and are hidden from S3 `ListBuckets`.
- **Hard-Delete Semantics**: Per AWS S3 expectations, S3 `DeleteObject` and `DeleteObjects` **permanently delete** the object immediately (bypassing Trash), reclaim user quota right away, and delete the underlying Discord chunk messages. (WebDAV `DELETE` continues to soft-delete into Trash.)
- **Endpoint Routing**:
  - **Path-prefix mode** (default): `http://<host>:3000/s3` (configured via `S3_PATH_PREFIX=/s3`).
  - **Dedicated S3 host mode** (recommended for production): set `S3_HOST=s3.data.datnd.io.vn` so requests matching that `Host` header (forwarded by Nginx via `proxy_set_header Host $http_host;`) route directly at `/` (even buckets literally named `api`, `dav`, or `s` work without conflicting with the web app).

### Client Examples

#### AWS CLI (`aws s3`)
```bash
export AWS_ACCESS_KEY_ID="DVAK..."
export AWS_SECRET_ACCESS_KEY="..."
export AWS_DEFAULT_REGION="us-east-1"

# Create bucket, upload, list, and download (use https://s3.data.datnd.io.vn in production)
aws --endpoint-url http://127.0.0.1:3000/s3 s3 mb s3://backups
aws --endpoint-url http://127.0.0.1:3000/s3 s3 cp ./archive.tar.gz s3://backups/daily/archive.tar.gz
aws --endpoint-url http://127.0.0.1:3000/s3 s3 ls s3://backups/daily/
aws --endpoint-url http://127.0.0.1:3000/s3 s3 presign s3://backups/daily/archive.tar.gz --expires-in 3600
```

#### rclone (`s3`)
```bash
rclone config create discordvault-s3 s3 \
  provider=Other \
  access_key_id=DVAK... \
  secret_access_key=... \
  region=us-east-1 \
  endpoint=https://s3.data.datnd.io.vn \
  force_path_style=true

rclone lsd discordvault-s3:
rclone copy ./local-folder discordvault-s3:backups/local-folder
```

#### Node.js (`@aws-sdk/client-s3`)
```ts
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const s3 = new S3Client({
  endpoint: "https://s3.data.datnd.io.vn", // or "http://127.0.0.1:3000/s3"
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  },
});

await s3.send(new PutObjectCommand({ Bucket: "backups", Key: "hello.txt", Body: "hello world" }));
const signedUrl = await getSignedUrl(
  s3,
  new GetObjectCommand({ Bucket: "backups", Key: "hello.txt" }),
  { expiresIn: 300 }
);
```

### Dedicated S3 Reverse Proxy (Nginx + Cloudflare Note)

Configure a dedicated Nginx virtual host for `s3.data.datnd.io.vn` with request/response buffering disabled so large streaming uploads, multipart uploads, and `Range` downloads stream directly with low RAM usage:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name s3.data.datnd.io.vn;

    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

> **Cloudflare Proxy Upload Limit Warning**: Cloudflare Free and Pro plans enforce a **100 MiB maximum HTTP request body size** when orange-cloud proxying is enabled. For `s3.data.datnd.io.vn`, either configure S3 clients to use multipart uploads with part sizes `< 100 MiB` (the AWS SDK/CLI default is `8 MiB`–`16 MiB` per part, which works under Cloudflare!) or set the `s3.data.datnd.io.vn` DNS record to **DNS-only (grey cloud)** with direct TLS termination via Certbot/Nginx for unrestricted single-PUT sizes.

---

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `VAULT_MASTER_KEY` | **Yes** | — | 32-byte master key (`64` hex chars or base64url). Generate with `openssl rand -hex 32`. |
| `DISCORD_WEBHOOK_URLS` | No* | `""` | Comma-separated Discord webhook URLs seeded into the pool on first run (*can also be added later in Admin UI). |
| `PORT` | No | `3000` | HTTP listen port (`docker-compose.yml` maps `${PORT:-3000}:3000`). |
| `HOST` | No | `127.0.0.1` | Bind address (`0.0.0.0` in Docker). |
| `DB_PATH` | No | `./data/vault-v2.sqlite` | Path to the SQLite database file (`/app/data/vault-v2.sqlite` in Docker). |
| `CHUNK_SIZE_BYTES` | No | `9961472` | Upper bound for randomized chunk sizing (`9.5 MiB` max ceiling). |
| `MIN_CHUNK_SIZE_BYTES` | No | `8388608` | Lower bound for randomized chunk sizing (`8 MiB`, must be `<= CHUNK_SIZE_BYTES`). |
| `UPLOAD_MAX_CONCURRENT_CHUNKS` | No | `12` | Global server-wide cap on concurrent in-flight encrypted chunk uploads (`1–64`; lower to `4` on `<= 512 MB` VPS hosts). |
| `UPLOAD_MAX_CONCURRENT_PER_WEBHOOK` | No | `2` | Max concurrent chunk uploads pipelined per admin pool webhook (`1–4`; BYO webhooks stay `1`). |
| `DISCORD_UPLOAD_TIMEOUT_MS` | No | `60000` | Per-chunk upstream Discord upload timeout in milliseconds (`5000–600000`). |
| `DEFAULT_QUOTA_BYTES` | No | `10737418240` | Default per-user quota in bytes (`10 GiB`). |
| `TRASH_RETENTION_DAYS` | No | `30` | Days before trashed items are permanently purged by the cleanup job. |
| `ORPHAN_UPLOAD_HOURS` | No | `6` | Hours before incomplete `uploading` staging nodes are purged. |
| `CLEANUP_INTERVAL_MS` | No | `900000` | Background cleanup interval in milliseconds (`15` min; `0` disables). |
| `ADMIN_USERNAME` | No | — | Optional headless bootstrap admin username (only used when DB has 0 users). |
| `ADMIN_PASSWORD` | No | — | Optional headless bootstrap admin password (`>= 8` chars, used with `ADMIN_USERNAME`). |
| `COOKIE_SECURE` | No | `auto` | Cookie `Secure` attribute mode: `auto` (detects HTTPS / `X-Forwarded-Proto`), `true`, or `false`. |
| `S3_HOST` | No | — | Dedicated bare hostname (with optional `:port`, e.g. `s3.data.datnd.io.vn`) that routes directly to the S3 gateway at `/`. |
| `S3_REGION` | No | `us-east-1` | AWS SigV4 region expected by the S3 gateway (`^[a-z0-9-]+$`). |
| `S3_PATH_PREFIX` | No | `/s3` | Path prefix fallback for S3 requests on the main host (set to `none` or empty to disable). |

---

## Verification & Development Commands

```bash
npm run dev:server  # Run Hono backend with hot reload (tsx watch)
npm run dev:client  # Run Vite React dev server (proxies /api, /dav, /s -> :3000)
npm run typecheck   # TypeScript strict type-checking across shared, server, client, tests
npm run build       # Build server (tsc) + client SPA (vite)
npm test            # Offline Vitest unit, integration & WebDAV compliance suites
npm run test:e2e    # Live Playwright E2E tests (requires valid webhook in .env)
```

---

## Production Deployment (VPS + Caddy + GitHub Actions)

### Runtime Layout
- **Service**: `discord-vault.service` (systemd on Ubuntu ARM64, runs as unprivileged `discordvault` user with `MemoryMax=2G`, listening on `0.0.0.0:3000` with external port `3000` blocked by `iptables` and only Docker bridge `172.20.0.0/16 -> 172.20.0.1:3000` allowed)
- **Releases**: `/opt/discord-vault/releases/<timestamp>-<sha>` with atomic symlink `/opt/discord-vault/current` (keeps last 3 releases)
- **Configuration**: `/opt/discord-vault/shared/.env` (`0600`, `discordvault:discordvault`)
- **SQLite Database**: `/var/lib/discord-vault/vault-v2.sqlite` (persists across releases)
- **Reverse Proxy**: Dockerized Caddy (`/opt/media-stack/caddy/Caddyfile`) for `data.datnd.io.vn` → `http://172.20.0.1:3000` with `flush_interval -1` for unbuffered streaming uploads/downloads, WebDAV, S3, and automatic Let's Encrypt HTTPS.

### CI/CD Pipeline
[`.github/workflows/ci-deploy.yml`](.github/workflows/ci-deploy.yml) runs `typecheck`, `test`, and `build` on pull requests and pushes to `main`. On pushes to `main` (or manual `workflow_dispatch`), it packages `dist/` with production `node_modules` and deploys atomically over SSH (supporting non-root `sudo` deploy users), verifying `/api/health` both directly and via the reverse proxy with automatic rollback on failure.

Required GitHub Actions repository secrets (names only):
- `VPS_HOST`, `VPS_USER`, `VPS_PORT`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`

### Operations & Rollback

```bash
# Service status & logs
sudo systemctl status discord-vault.service
sudo journalctl -u discord-vault.service -n 100 -f

# Manual rollback to a prior release
ls -1dt /opt/discord-vault/releases/*
sudo ln -sfn /opt/discord-vault/releases/<previous-release> /opt/discord-vault/current
sudo systemctl restart discord-vault.service
curl -fsS http://127.0.0.1:3000/api/health
```

### DNS & HTTPS
Point an `A` record for `data.datnd.io.vn` to the VPS IP (`161.33.80.1`). Caddy automatically obtains and renews Let's Encrypt TLS certificates for `data.datnd.io.vn` and forwards `X-Forwarded-Proto: https` (honored by `COOKIE_SECURE=auto`).
