# DiscordVault

> **Warning — Technical Research & Personal Lab Use Only (Discord ToS Notice)**
> Using Discord as external file/CDN storage violates Discord's Terms of Service and carries data-loss, webhook-revocation, and account-suspension risks. Do **not** store irreplaceable or production-critical data in DiscordVault. Run only against a disposable Discord test server/channel.

**DiscordVault** is a self-hosted, multi-user cloud drive and **WebDAV (RFC 4918 Class 1 & 2)** server backed by Discord webhooks and local SQLite metadata. Files are split on-the-fly into randomized `8 MiB – 9.5 MiB` chunks, encrypted server-side with **DV3 AES-256-GCM** using per-file HKDF-SHA256 keys, uploaded in parallel with bounded RAM via a global chunk semaphore and rate-limit-aware webhook scheduler, and served over both a modern **Material 3** web app and standard WebDAV clients.

---

## Architecture & Key Features

- **Server-Side DV3 Chunked AES-256-GCM Encryption & Parallel Uploads**:
  - Streams uploads directly into randomized chunk sizes (`MIN_CHUNK_SIZE_BYTES` to `CHUNK_SIZE_BYTES`, default `8 MiB – 9.5 MiB`; backward-compatible with existing variable-size chunks) safe under Discord's standard unboosted 10 MiB attachment ceiling.
  - Supports parallel chunked upload sessions (`/api/uploads/*`) and concurrent streaming fan-out across multiple webhooks, bounded server-wide by `UPLOAD_MAX_CONCURRENT_CHUNKS` with a rate-limit-aware webhook scheduler that fails over immediately to healthy webhooks on HTTP `429`.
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
| `UPLOAD_MAX_CONCURRENT_CHUNKS` | No | `4` | Global server-wide cap on concurrent in-flight encrypted chunk uploads (`1–32`). |
| `DEFAULT_QUOTA_BYTES` | No | `10737418240` | Default per-user quota in bytes (`10 GiB`). |
| `TRASH_RETENTION_DAYS` | No | `30` | Days before trashed items are permanently purged by the cleanup job. |
| `ORPHAN_UPLOAD_HOURS` | No | `6` | Hours before incomplete `uploading` staging nodes are purged. |
| `CLEANUP_INTERVAL_MS` | No | `900000` | Background cleanup interval in milliseconds (`15` min; `0` disables). |
| `ADMIN_USERNAME` | No | — | Optional headless bootstrap admin username (only used when DB has 0 users). |
| `ADMIN_PASSWORD` | No | — | Optional headless bootstrap admin password (`>= 8` chars, used with `ADMIN_USERNAME`). |
| `COOKIE_SECURE` | No | `auto` | Cookie `Secure` attribute mode: `auto` (detects HTTPS / `X-Forwarded-Proto`), `true`, or `false`. |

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

## Production Deployment (VPS + Nginx + GitHub Actions)

### Runtime Layout
- **Service**: `discord-vault.service` (systemd, runs as unprivileged `discordvault` user with `MemoryMax=512M`)
- **Releases**: `/opt/discord-vault/releases/<timestamp>-<sha>` with atomic symlink `/opt/discord-vault/current` (keeps last 3 releases)
- **Configuration**: `/opt/discord-vault/shared/.env` (`0600`, `discordvault:discordvault`)
- **SQLite Database**: `/var/lib/discord-vault/vault-v2.sqlite` (persists across releases)
- **Reverse Proxy**: Nginx `/etc/nginx/sites-available/data.datnd.io.vn` → `http://127.0.0.1:3000` with `client_max_body_size 0`, `proxy_request_buffering off`, and `proxy_buffering off` for streaming uploads/downloads and WebDAV.

### CI/CD Pipeline
[`.github/workflows/ci-deploy.yml`](.github/workflows/ci-deploy.yml) runs `typecheck`, `test`, and `build` on pull requests and pushes to `main`. On pushes to `main` (or manual `workflow_dispatch`), it packages `dist/` with production `node_modules` and deploys atomically over SSH, verifying `/api/health` both directly and via Nginx with automatic rollback on failure.

Required GitHub Actions repository secrets (names only):
- `VPS_HOST`, `VPS_USER`, `VPS_PORT`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`

### Operations & Rollback

```bash
# Service status & logs
systemctl status discord-vault.service
journalctl -u discord-vault.service -n 100 -f

# Manual rollback to a prior release
ls -1dt /opt/discord-vault/releases/*
ln -sfn /opt/discord-vault/releases/<previous-release> /opt/discord-vault/current
systemctl restart discord-vault.service
curl -fsS http://127.0.0.1:3000/api/health
```

### DNS & HTTPS
Point an `A` record for `data.datnd.io.vn` to the VPS IP. If using Cloudflare proxy (orange cloud), HTTPS terminates at Cloudflare and forwards `X-Forwarded-Proto: https` (honored by `COOKIE_SECURE=auto`). For direct TLS termination on Nginx (or Cloudflare Full Strict), run:

```bash
apt-get update && apt-get install -y certbot python3-certbot-nginx
certbot --nginx -d data.datnd.io.vn
```
