import { test, expect } from "@playwright/test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { ServerType } from "@hono/node-server";
import { serve } from "@hono/node-server";
import { loadConfig } from "../src/server/config.js";
import { VaultDb } from "../src/server/db.js";
import { DiscordClient, WebhookPool } from "../src/server/discord.js";
import { createApp } from "../src/server/app.js";
import { DISCORD_STANDARD_MAX_CHUNK_BYTES, GCM_TAG_BYTES } from "../src/shared/crypto.js";

function findCachedFfmpeg(): string {
  const cacheDir = path.join(os.homedir(), ".cache", "ms-playwright");
  if (!fs.existsSync(cacheDir)) {
    throw new Error("ms-playwright cache directory not found");
  }
  const entries = fs.readdirSync(cacheDir).filter((d) => d.startsWith("ffmpeg-")).sort().reverse();
  for (const entry of entries) {
    const candidate = path.join(cacheDir, entry, "ffmpeg-linux");
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("Cached Playwright ffmpeg-linux binary not found");
}

function sha256File(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

test.describe("Live Discord Webhook E2E Verification", () => {
  let server: ServerType | null = null;
  let db: VaultDb | null = null;
  let discord: DiscordClient | null = null;
  let baseUrl = "";
  let tempDir = "";
  let tempDbPath = "";
  let trackedMessagesForCleanup: Array<{ webhookUrl: string; messageId: string }> = [];
  let serverChunkGetLog: Array<{ fileId: string; chunkIndex: number; resigned: boolean }> = [];
  let serverApiRequests: Array<{ method: string; url: string; headers: string }> = [];

  test.beforeAll(async () => {
    const config = loadConfig();
    if (config.webhookUrls.length === 0) {
      throw new Error("DISCORD_WEBHOOK_URLS must be configured in .env for live E2E verification");
    }

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-vault-e2e-"));
    tempDbPath = path.join(tempDir, "e2e-vault.sqlite");

    const e2eConfig = {
      ...config,
      port: 0,
      host: "127.0.0.1",
      dbPath: tempDbPath,
      chunkSizeBytes: DISCORD_STANDARD_MAX_CHUNK_BYTES,
      minChunkSizeBytes: 2_097_152,
      maxChunkSizeBytes: DISCORD_STANDARD_MAX_CHUNK_BYTES,
    };

    db = new VaultDb(tempDbPath);
    const pool = new WebhookPool(e2eConfig.webhookUrls);
    discord = new DiscordClient();
    const staticDir = path.resolve(process.cwd(), "dist", "public");
    if (!fs.existsSync(path.join(staticDir, "index.html")) || !fs.existsSync(path.join(staticDir, "sw.js"))) {
      throw new Error("Built client assets not found in dist/public. Run `npm run build` first.");
    }

    const app = createApp({
      config: e2eConfig,
      db,
      pool,
      discord,
      staticDir,
    });

    const instrumentedFetch: typeof app.fetch = async (req, env, executionCtx) => {
      const reqUrl = req.url;
      if (reqUrl.includes("/api/")) {
        const hdrObj: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          hdrObj[k] = v;
        });
        serverApiRequests.push({
          method: req.method,
          url: reqUrl,
          headers: JSON.stringify(hdrObj),
        });
      }
      const res = await app.fetch(req, env, executionCtx);
      const chunkGetMatch = req.method === "GET" ? reqUrl.match(/\/api\/files\/([^/]+)\/chunks\/(\d+)$/) : null;
      if (chunkGetMatch) {
        serverChunkGetLog.push({
          fileId: decodeURIComponent(chunkGetMatch[1]!),
          chunkIndex: Number.parseInt(chunkGetMatch[2]!, 10),
          resigned: res.headers.get("x-resigned") === "true",
        });
      }
      return res;
    };

    await new Promise<void>((resolve, reject) => {
      server = serve(
        {
          fetch: instrumentedFetch,
          hostname: "127.0.0.1",
          port: 0,
        },
        (info) => {
          baseUrl = `http://127.0.0.1:${info.port}`;
          resolve();
        }
      );
      server.on("error", reject);
    });
  });

  test.afterAll(async () => {
    // Safety cleanup: delete any Discord messages still tracked if a test aborted mid-flight
    if (discord && trackedMessagesForCleanup.length > 0) {
      for (const item of trackedMessagesForCleanup) {
        try {
          await discord.deleteMessage(item.webhookUrl, item.messageId);
        } catch {
          // Best-effort cleanup
        }
      }
    }

    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
    }
    if (db) {
      db.close();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("uploads multi-chunk VP9 WebM to live Discord, proves ciphertext + re-sign + SW HTTP 206 seek + SHA-256 download + clean Discord delete", async ({
    page,
    browser,
  }) => {
    serverChunkGetLog = [];
    serverApiRequests = [];
    expect(db).not.toBeNull();
    expect(discord).not.toBeNull();

    // 1. Generate a genuine, playable, seekable VP9 WebM video (~1.1-1.6 MiB -> >= 4 chunks at 256 KiB)
    //    using Chromium canvas JPEG frames piped into Playwright's bundled ffmpeg-linux.
    const ffmpegPath = findCachedFfmpeg();
    await page.setContent("<canvas id='c' width='480' height='270'></canvas>");
    const jpegFramesBase64: string[] = await page.evaluate(() => {
      const canvas = document.getElementById("c") as HTMLCanvasElement;
      const ctx = canvas.getContext("2d")!;
      const frames: string[] = [];
      const total = 70; // 7 seconds @ 10 fps
      for (let f = 0; f < total; f++) {
        // High-frequency colorful deterministic scene so VP9 stays above ~1.1 MiB
        const img = ctx.createImageData(canvas.width, canvas.height);
        const data = img.data;
        let state = (f + 1) * 2654435761;
        for (let i = 0; i < data.length; i += 4) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          data[i] = (state >>> 24) & 0xff;
          data[i + 1] = (state >>> 16) & 0xff;
          data[i + 2] = (state >>> 8) & 0xff;
          data[i + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 48px monospace";
        ctx.fillText(`FRAME ${f}`, 40, 140);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
        frames.push(dataUrl.slice(dataUrl.indexOf(",") + 1));
      }
      return frames;
    });

    const mjpegStream = Buffer.concat(jpegFramesBase64.map((b64) => Buffer.from(b64, "base64")));
    const videoPath = path.join(tempDir, "live-e2e-sample.webm");
    const ff = spawnSync(
      ffmpegPath,
      [
        "-y",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-framerate",
        "10",
        "-i",
        "pipe:0",
        "-c:v",
        "libvpx-vp9",
        "-b:v",
        "2000k",
        "-minrate",
        "1600k",
        "-maxrate",
        "2500k",
        "-g",
        "10",
        "-deadline",
        "realtime",
        "-cpu-used",
        "8",
        videoPath,
      ],
      { input: mjpegStream }
    );
    expect(ff.status, `ffmpeg failed: ${ff.stderr?.toString().slice(-400)}`).toBe(0);

    const originalVideoBytes = fs.readFileSync(videoPath);
    const originalSha256 = sha256File(originalVideoBytes);
    const minRandomChunk = 196_608; // 192 KiB
    const maxRandomChunk = 393_216; // 384 KiB
    expect(
      Math.ceil(originalVideoBytes.byteLength / maxRandomChunk),
      `Expected video large enough for >= 4 randomized chunks (${originalVideoBytes.byteLength} B)`
    ).toBeGreaterThanOrEqual(4);

    // 2. Capture all outgoing requests to backend /api/* to prove ZERO decryption key leakage
    const apiRequests: Array<{ url: string; headers: Record<string, string>; postData: string | null }> = [];
    page.on("request", (req) => {
      const reqUrl = req.url();
      if (reqUrl.startsWith(`${baseUrl}/api/`)) {
        const isBinaryChunkUpload = req.method() === "POST" && /\/api\/files\/[^/]+\/chunks\/\d+$/.test(reqUrl);
        apiRequests.push({
          url: reqUrl,
          headers: req.headers(),
          postData: isBinaryChunkUpload ? null : req.postData(),
        });
      }
    });

    // 3. Open Home UI, verify Service Worker active + Pool configured + default standard-server random preset selected
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await expect(page.locator("#sw-status-pill")).toContainText("Active");
    await expect(page.locator("#pool-status-pill")).not.toContainText("0");
    await expect(page.getByTestId("chunk-size-select")).toHaveValue("random:2097152-9961472");

    // 4. Select randomized 192–384 KiB preset so the ~1.5 MiB video splits into >= 4 uneven chunks on live Discord
    await page.getByTestId("chunk-size-select").selectOption(`random:${minRandomChunk}-${maxRandomChunk}`);
    await page.getByTestId("file-input").setInputFiles(videoPath);
    await page.getByTestId("upload-btn").click();

    // Wait for upload completion and share link containing #k=
    const shareLinkInput = page.getByTestId("share-link-input");
    await expect(shareLinkInput).toBeVisible({ timeout: 60_000 });
    const shareLink = await shareLinkInput.inputValue();
    expect(shareLink).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/view\/[0-9a-f-]+#k=[A-Za-z0-9_-]{43}$/);

    const parsedShareUrl = new URL(shareLink);
    const fileId = parsedShareUrl.pathname.replace(/^\/view\//, "");
    const keyBase64Url = parsedShareUrl.hash.replace(/^#k=/, "");
    expect(fileId.length).toBeGreaterThan(8);
    expect(keyBase64Url.length).toBe(43);

    // Record Discord message references & verify randomized non-uniform chunk sizes on REAL Discord
    const uploadedChunks = db!.listChunks(fileId);
    const expectedChunks = uploadedChunks.length;
    expect(expectedChunks).toBeGreaterThanOrEqual(4);
    const distinctChunkSizes = new Set(uploadedChunks.map((c) => c.plaintextSize));
    expect(
      distinctChunkSizes.size,
      `Expected randomized non-uniform chunk sizes, got: [${uploadedChunks.map((c) => c.plaintextSize).join(",")}]`
    ).toBeGreaterThanOrEqual(2);
    for (const c of uploadedChunks) {
      expect(c.plaintextSize).toBeGreaterThanOrEqual(minRandomChunk);
      expect(c.plaintextSize).toBeLessThanOrEqual(maxRandomChunk);
    }
    trackedMessagesForCleanup = uploadedChunks.map((c) => ({
      webhookUrl: c.webhookUrl,
      messageId: c.messageId,
    }));

    // 5. Prove decryption key NEVER leaked in any backend API request
    for (const r of apiRequests) {
      expect(r.url).not.toContain(keyBase64Url);
      expect(JSON.stringify(r.headers)).not.toContain(keyBase64Url);
      if (r.postData) {
        expect(r.postData).not.toContain(keyBase64Url);
      }
    }

    // 6. Prove raw attachment stored on Discord is ciphertext (not WebM plaintext)
    const chunk0PlainSize = uploadedChunks[0]!.plaintextSize;
    const rawChunk0Res = await fetch(`${baseUrl}/api/files/${fileId}/chunks/0`);
    expect(rawChunk0Res.status).toBe(200);
    const rawChunk0Buf = Buffer.from(await rawChunk0Res.arrayBuffer());
    expect(rawChunk0Buf.byteLength).toBe(chunk0PlainSize + GCM_TAG_BYTES);
    // WebM EBML magic header is 1A 45 DF A3 — ciphertext must NOT match plaintext
    const ebmlMagic = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    expect(originalVideoBytes.subarray(0, 4).equals(ebmlMagic)).toBe(true);
    expect(rawChunk0Buf.subarray(0, 4).equals(ebmlMagic)).toBe(false);
    expect(rawChunk0Buf.subarray(0, chunk0PlainSize).equals(originalVideoBytes.subarray(0, chunk0PlainSize))).toBe(false);

    // 7. Invalidate cached CDN URLs to force LIVE re-sign via GET /webhooks/{id}/{token}/messages/{messageId}
    const invRes = await fetch(`${baseUrl}/api/files/${fileId}/invalidate-cache`, { method: "POST" });
    expect(invRes.status).toBe(200);
    const invJson = (await invRes.json()) as { cleared: number };
    expect(invJson.cleared).toBe(expectedChunks);

    const resignedChunkRes = await fetch(`${baseUrl}/api/files/${fileId}/chunks/0`);
    expect(resignedChunkRes.status).toBe(200);
    expect(resignedChunkRes.headers.get("x-resigned")).toBe("true");
    expect(resignedChunkRes.headers.get("x-cache-status")).toBe("refreshed");
    const refreshedRecord = db!.getChunk(fileId, 0);
    expect(refreshedRecord?.cdnUrl).toBeTruthy();
    const refreshedUrlObj = new URL(refreshedRecord!.cdnUrl!);
    expect(refreshedUrlObj.searchParams.get("ex")).toMatch(/^[0-9a-f]+$/i);
    expect(refreshedUrlObj.searchParams.get("is")).toMatch(/^[0-9a-f]+$/i);
    expect(refreshedUrlObj.searchParams.get("hm")).toBeTruthy();

    // 8. Invalidate cache again before opening viewer in a BRAND-NEW ISOLATED browser context
    //    (zero shared localStorage — proves #k= fragment alone unlocks streaming!)
    //    and track chunk fetches directly on the server (including Service Worker fetches).
    await fetch(`${baseUrl}/api/files/${fileId}/invalidate-cache`, { method: "POST" });
    serverChunkGetLog = [];

    const viewerContext = await browser.newContext({ acceptDownloads: true });
    const viewerPage = await viewerContext.newPage();
    const sw206Responses: Array<{
      status: number;
      contentRange: string | null;
      csp: string | null;
      nosniff: string | null;
    }> = [];

    viewerContext.on("response", (res) => {
      const u = res.url();
      if (u.includes(`/sw-stream/${fileId}`) && res.status() === 206) {
        sw206Responses.push({
          status: res.status(),
          contentRange: res.headers()["content-range"] ?? null,
          csp: res.headers()["content-security-policy"] ?? null,
          nosniff: res.headers()["x-content-type-options"] ?? null,
        });
      }
    });

    try {
      await viewerPage.goto(shareLink, { waitUntil: "domcontentloaded" });
      await expect(viewerPage.getByTestId("viewer-section")).toBeVisible();
      await expect(viewerPage.getByTestId("viewer-filename")).toContainText("live-e2e-sample.webm");

      const videoEl = viewerPage.getByTestId("viewer-video");
      await expect(videoEl).toBeVisible();

      // Wait for video metadata to load (finite duration > 0)
      const duration = await viewerPage.waitForFunction(() => {
        const v = document.querySelector("[data-testid='viewer-video']") as HTMLVideoElement | null;
        if (!v || v.readyState < 1 || !Number.isFinite(v.duration) || v.duration <= 0) return null;
        return v.duration;
      });
      const videoDuration = (await duration.jsonValue()) as number;
      expect(videoDuration).toBeGreaterThan(2);

      // Non-vacuous check: verify Service Worker genuinely fetched >= 1 chunk AND strictly < ALL chunks on initial load
      await expect
        .poll(async () => Number((await viewerPage.getByTestId("resigned-count").textContent()) || "0"))
        .toBeGreaterThanOrEqual(1);
      await expect
        .poll(() => new Set(serverChunkGetLog.filter((e) => e.fileId === fileId).map((e) => e.chunkIndex)).size)
        .toBeGreaterThanOrEqual(1);

      const initialServerChunks = new Set(serverChunkGetLog.filter((e) => e.fileId === fileId).map((e) => e.chunkIndex));
      expect(initialServerChunks.size).toBeGreaterThanOrEqual(1);
      expect(
        initialServerChunks.size,
        `Expected partial chunk fetch on initial load (1 <= fetched < ${expectedChunks}), got chunks: [${[...initialServerChunks].join(",")}]`
      ).toBeLessThan(expectedChunks);

      // Verify Service Worker security headers on HTTP 206 responses (XSS defense)
      expect(sw206Responses.length).toBeGreaterThanOrEqual(1);
      expect(sw206Responses[0]!.nosniff).toBe("nosniff");
      expect(sw206Responses[0]!.csp).toContain("sandbox");

      // Seek video to ~75% of duration and wait for seeked + decoded frame
      const targetTime = videoDuration * 0.75;
      const seekResult = await viewerPage.evaluate(async (seekTo: number) => {
        const v = document.querySelector("[data-testid='viewer-video']") as HTMLVideoElement;
        return await new Promise<{ currentTime: number; readyState: number; error: number | null }>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Seek timed out (readyState=${v.readyState}, currentTime=${v.currentTime})`)),
            25_000
          );
          const onSeeked = () => {
            clearTimeout(timer);
            resolve({
              currentTime: v.currentTime,
              readyState: v.readyState,
              error: v.error ? v.error.code : null,
            });
          };
          const onError = () => {
            clearTimeout(timer);
            reject(new Error(`Video error code=${v.error?.code}`));
          };
          v.addEventListener("seeked", onSeeked, { once: true });
          v.addEventListener("error", onError, { once: true });
          v.currentTime = seekTo;
        });
      }, targetTime);

      expect(seekResult.error).toBeNull();
      expect(seekResult.readyState).toBeGreaterThanOrEqual(2);
      expect(Math.abs(seekResult.currentTime - targetTime)).toBeLessThan(1.5);

      // Verify seeking fetched at least one NEW chunk beyond initial load
      const postSeekServerChunks = new Set(serverChunkGetLog.filter((e) => e.fileId === fileId).map((e) => e.chunkIndex));
      const newChunksAfterSeek = [...postSeekServerChunks].filter((idx) => !initialServerChunks.has(idx));
      expect(
        newChunksAfterSeek.length,
        `Expected seek to 75% to fetch at least one new chunk beyond [${[...initialServerChunks].join(",")}], got [${[...postSeekServerChunks].join(",")}]`
      ).toBeGreaterThanOrEqual(1);

      // Verify live re-sign occurred on server during SW streaming
      const resignedEvents = serverChunkGetLog.filter((e) => e.fileId === fileId && e.resigned);
      expect(resignedEvents.length).toBeGreaterThanOrEqual(1);

      // 9. Click Download (decrypted) and verify exact SHA-256 byte-for-byte match
      const downloadPromise = viewerPage.waitForEvent("download", { timeout: 60_000 });
      await viewerPage.getByTestId("download-btn").click();
      const download = await downloadPromise;
      const downloadedPath = path.join(tempDir, "downloaded.webm");
      await download.saveAs(downloadedPath);
      const downloadedBytes = fs.readFileSync(downloadedPath);
      expect(downloadedBytes.byteLength).toBe(originalVideoBytes.byteLength);
      expect(sha256File(downloadedBytes)).toBe(originalSha256);

      // Verify ZERO decryption key leakage across EVERY backend API request (uploader + viewer + SW)
      expect(serverApiRequests.length).toBeGreaterThan(0);
      for (const req of serverApiRequests) {
        expect(req.url).not.toContain(keyBase64Url);
        expect(req.headers).not.toContain(keyBase64Url);
      }
    } finally {
      await viewerContext.close();
    }

    // 10. File List & Live Synchronized Delete (DB + Discord 404 verification)
    await page.reload({ waitUntil: "networkidle" });
    const fileRow = page.getByTestId(`file-row-${fileId}`);
    await expect(fileRow).toBeVisible();
    await page.getByTestId(`delete-file-${fileId}`).click();
    await expect(fileRow).toBeHidden({ timeout: 30_000 });

    // Confirm local DB metadata removed (API returns 404)
    const getAfterDelete = await fetch(`${baseUrl}/api/files/${fileId}`);
    expect(getAfterDelete.status).toBe(404);

    // Confirm EVERY chunk message on REAL Discord now returns 404
    for (const item of trackedMessagesForCleanup) {
      const checkRes = await fetch(`${item.webhookUrl}/messages/${item.messageId}`, { method: "GET" });
      expect(checkRes.status, `Expected Discord message to be deleted (404), got ${checkRes.status}`).toBe(404);
    }

    // All Discord messages verified deleted; clear safety cleanup list
    trackedMessagesForCleanup = [];
  });

  test("accepts standard Discord max-allowed chunk size (9.5 MiB) via default preset, round-trips SHA-256, and deletes cleanly", async ({
    page,
    browser,
  }) => {
    expect(db).not.toBeNull();

    // Generate a 9.5 MiB binary payload (exact DISCORD_STANDARD_MAX_CHUNK_BYTES = 9,961,472 B)
    const maxChunkPath = path.join(tempDir, "max-standard-9.5mib.bin");
    const maxBuf = crypto.randomBytes(DISCORD_STANDARD_MAX_CHUNK_BYTES);
    fs.writeFileSync(maxChunkPath, maxBuf);
    const expectedSha256 = sha256File(maxBuf);

    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await expect(page.locator("#sw-status-pill")).toContainText("Active");
    // Default standard-server preset must already be selected (Random 2–9.5 MiB)
    await expect(page.getByTestId("chunk-size-select")).toHaveValue("random:2097152-9961472");

    await page.getByTestId("file-input").setInputFiles(maxChunkPath);
    await page.getByTestId("upload-btn").click();

    const shareLinkInput = page.getByTestId("share-link-input");
    await expect(shareLinkInput).toBeVisible({ timeout: 60_000 });
    const shareLink = await shareLinkInput.inputValue();
    const fileId = new URL(shareLink).pathname.replace(/^\/view\//, "");

    const chunks = db!.listChunks(fileId);
    expect(chunks.length).toBe(1);
    expect(chunks[0]!.plaintextSize).toBe(DISCORD_STANDARD_MAX_CHUNK_BYTES);
    expect(chunks[0]!.ciphertextSize).toBe(DISCORD_STANDARD_MAX_CHUNK_BYTES + GCM_TAG_BYTES);

    trackedMessagesForCleanup = chunks.map((c) => ({
      webhookUrl: c.webhookUrl,
      messageId: c.messageId,
    }));

    // Download & verify SHA-256 in isolated context
    const viewerContext = await browser.newContext({ acceptDownloads: true });
    try {
      const viewerPage = await viewerContext.newPage();
      await viewerPage.goto(shareLink, { waitUntil: "domcontentloaded" });
      await expect(viewerPage.getByTestId("download-btn")).toBeEnabled();
      const dlPromise = viewerPage.waitForEvent("download", { timeout: 60_000 });
      await viewerPage.getByTestId("download-btn").click();
      const dl = await dlPromise;
      const outPath = path.join(tempDir, "downloaded-9.5mib.bin");
      await dl.saveAs(outPath);
      const downloaded = fs.readFileSync(outPath);
      expect(downloaded.byteLength).toBe(DISCORD_STANDARD_MAX_CHUNK_BYTES);
      expect(sha256File(downloaded)).toBe(expectedSha256);
    } finally {
      await viewerContext.close();
    }

    // Delete via UI & confirm 404 on real Discord
    await page.reload({ waitUntil: "networkidle" });
    await page.getByTestId(`delete-file-${fileId}`).click();
    await expect(page.getByTestId(`file-row-${fileId}`)).toBeHidden({ timeout: 30_000 });

    const checkRes = await fetch(`${trackedMessagesForCleanup[0]!.webhookUrl}/messages/${trackedMessagesForCleanup[0]!.messageId}`, {
      method: "GET",
    });
    expect(checkRes.status).toBe(404);
    trackedMessagesForCleanup = [];
  });
});
