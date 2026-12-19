# DiscordVault POC

> **Technical Research POC Only — Do NOT use for production or irreplaceable data.**
> Using Discord as external file/CDN storage violates Discord's Terms of Service and carries data-loss / account-suspension risks. Run only against a disposable test server/channel to study chunked AEAD encryption, signed-URL refreshing, CORS proxying, and Service Worker HTTP `206 Partial Content` streaming.

## What This POC Demonstrates

- **Client-Side Variable/Randomized Chunked AES-256-GCM**: Defaults to randomized chunk sizing (**`2 MiB – 9.5 MiB`**, tuned to the safe ceiling under Discord's standard 10 MiB unboosted server attachment cap) with optional fixed-size presets. Derives a per-file 256-bit key via HKDF-SHA256 (`salt = fileId`), encrypts each chunk with deterministic nonces (`8-byte random prefix || uint32BE chunkIndex`), and binds `(version="DV2", fileId, chunkIndex, totalChunks, isFinal, chunkByteOffset, plaintextSize)` in AAD to prevent tampering, reordering, truncation, and manifest size/offset spoofing.
- **In-Browser Streaming & Seeking (Service Worker HTTP 206)**: `/sw.js` intercepts `/sw-stream/:fileId`, receives the decryption key and variable `chunkSizes[]` via `MessageChannel`, binary-searches HTTP `Range` headers across uneven chunk offsets ($O(\log N)$), fetches and decrypts only required chunks, and returns `206 Partial Content`.
- **Client-Only Key Handling**: The 256-bit master key stays strictly in the URL `#k=<base64url>` fragment (and optional uploader `localStorage`) — never sent to backend `/api/*` requests and never stored in SQLite.
- **Multi-Webhook Pool & BYO Override**: Supports a server-configured comma-separated pool (`DISCORD_WEBHOOK_URLS`) distributed round-robin across chunks, or per-upload BYO Discord Webhook URL override. Respects Discord HTTP `429 Retry-After`.
- **Automatic Signed CDN Re-Signing & Streaming CORS Proxy**: Stores only chunk `message_id` and cached CDN URL metadata in local `node:sqlite`. Checks `ex` hex expiry timestamps (proactive 60s margin + reactive 403/404/410 fallback) and re-signs via `GET /webhooks/{id}/{token}/messages/{messageId}`, streaming ciphertext directly from `cdn.discordapp.com` / `media.discordapp.net` (SSRF host allowlist) without buffering whole files in backend RAM.
- **File List & Synchronized Deletion**: Lists locally indexed files and deletes both local SQLite rows and Discord chunk messages (`DELETE /webhooks/{id}/{token}/messages/{messageId}`).

## Requirements

- Node.js `>= 22.13` (tested on Node `26.x` with built-in `node:sqlite`)
- One or more disposable Discord test Webhook URLs

## Quick Start

1. Copy `.env.example` to `.env` and configure `DISCORD_WEBHOOK_URLS`:
   ```bash
   cp .env.example .env
   ```
2. Install, build, and run:
   ```bash
   npm install
   npm run build
   npm start
   ```
3. Open `http://127.0.0.1:3000`.

## Verification Commands

```bash
npm run typecheck   # TypeScript type-check across shared, server, client, tests
npm run build       # Build server (tsc) + client SPA (vite) + Service Worker (esbuild)
npm test            # Vitest unit & integration tests (crypto tamper/reorder/truncation + pool/re-sign/SSRF)
npm run test:e2e    # Live Playwright E2E against DISCORD_WEBHOOK_URLS in .env (cleans up all Discord messages)
```
