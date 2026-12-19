# DiscordVault POC

> **Technical Research POC Only — Do NOT use for production or irreplaceable data.**
> Using Discord as external file/CDN storage violates Discord's Terms of Service and carries data-loss / account-suspension risks. Run only against a disposable test server/channel to study chunked AEAD encryption, signed-URL refreshing, CORS proxying, and Service Worker HTTP `206 Partial Content` streaming.

## Setup

1. Copy `.env.example` to `.env` and add one or more disposable Discord test Webhook URLs in `DISCORD_WEBHOOK_URLS`.
2. `.env` and local SQLite files are `.gitignore`d by default — never commit real webhook URLs.
