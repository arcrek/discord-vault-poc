import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { expect, test } from "@playwright/test";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { sha256Hex } from "../src/server/crypto.js";
import { VaultDb } from "../src/server/db.js";
import { DiscordClient } from "../src/server/discord.js";
import type { FsService } from "../src/server/services/fs.js";

function basicAuthHeader(username: string, secret: string): string {
  return `Basic ${Buffer.from(`${username}:${secret}`).toString("base64")}`;
}

test("Live E2E: setup, webhooks, multi-user, folders, preview, public/internal share, WebDAV (/dav & /dav/_Shared), and permanent delete", async ({
  browser,
}) => {
  const baseConfig = loadConfig({ cwd: process.cwd() });
  test.skip(
    baseConfig.webhookUrls.length === 0,
    "Requires DISCORD_WEBHOOK_URLS in .env for live Discord E2E"
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-e2e-"));
  const dbPath = path.join(tmpDir, "vault.sqlite");
  const staticDir = path.resolve(process.cwd(), "dist/public");
  if (!fs.existsSync(path.join(staticDir, "index.html"))) {
    throw new Error("dist/public/index.html missing — run `npm run build` before `npm run test:e2e`");
  }

  const config = {
    ...baseConfig,
    port: 0,
    host: "127.0.0.1",
    dbPath,
    minChunkSizeBytes: 256 * 1024,
    chunkSizeBytes: 512 * 1024,
    adminUsername: null,
    adminPassword: null,
    cookieSecure: "false" as const,
  };

  const db = new VaultDb(dbPath, config.masterKey, {
    defaultQuotaBytes: config.defaultQuotaBytes,
    trashRetentionDays: config.trashRetentionDays,
    orphanUploadHours: config.orphanUploadHours,
  });
  const discord = new DiscordClient();
  const created = createApp({ config, db, discord, staticDir });
  const fsService: FsService = created.fsService;

  const server = serve({
    fetch: created.app.fetch,
    port: 0,
    hostname: "127.0.0.1",
  });

  const baseUrl = await new Promise<string>((resolve) => {
    server.once("listening", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  const adminCtx = await browser.newContext({ baseURL: baseUrl });
  const publicCtx = await browser.newContext({ baseURL: baseUrl });
  const memberCtx = await browser.newContext({ baseURL: baseUrl });

  try {
    // 1. First-Run Admin Setup via Material 3 UI
    const adminPage = await adminCtx.newPage();
    await adminPage.goto("/");
    await expect(adminPage.getByTestId("auth-username")).toBeVisible();
    await adminPage.getByTestId("auth-username").fill("admin_e2e");
    await adminPage.getByTestId("auth-password").fill("AdminPass123!");
    await adminPage.getByTestId("auth-confirm-password").fill("AdminPass123!");
    await adminPage.getByTestId("auth-submit").click();
    await expect(adminPage.getByTestId("nav-drive")).toBeVisible();

    // 2. Admin Console: verify Dashboard Charts, Webhook Pool live test, and create member user
    await adminPage.getByTestId("nav-admin").click();
    await expect(adminPage.getByTestId("admin-tab-overview")).toBeVisible();

    await adminPage.getByTestId("admin-tab-webhooks").click();
    await expect(adminPage.getByText("Env Webhook #1")).toBeVisible();
    // Click test webhook icon button in first row
    const testWhBtn = adminPage.locator('[aria-label="Kiểm tra kết nối"]').first();
    await testWhBtn.click();
    await expect(adminPage.getByText("HTTP 200", { exact: true })).toBeVisible();

    await adminPage.getByTestId("admin-tab-users").click();
    await adminPage.getByTestId("admin-create-user-btn").click();
    await adminPage.getByTestId("admin-new-username").fill("member_e2e");
    await adminPage.getByTestId("admin-new-password").fill("MemberPass123!");
    await adminPage.getByTestId("admin-create-user-submit").click();
    await expect(adminPage.getByText("member_e2e")).toBeVisible();

    // 3. Create Folder & Upload Multi-Chunk File via Drive UI
    await adminPage.getByTestId("nav-drive").click();
    await adminPage.getByTestId("toolbar-new-folder-btn").click();
    await adminPage.getByTestId("create-folder-input").fill("TeamDocs");
    await adminPage.getByTestId("create-folder-submit").click();
    const mainArea = adminPage.locator("main");
    await expect(mainArea.getByText("TeamDocs", { exact: true })).toBeVisible();

    // Enter TeamDocs folder
    await mainArea.getByText("TeamDocs", { exact: true }).click();
    await expect(mainArea.getByRole("navigation").getByText("TeamDocs")).toBeVisible();

    // Create ~600 KiB deterministic text file (> 512 KiB maxChunkSize so it splits into >= 2 chunks on Discord)
    const repeatLine = "DiscordVault-Live-E2E-Line-0123456789abcdef-Material3-WebDAV!\n";
    const sampleContent = repeatLine.repeat(10_000); // ~620 KiB
    const sampleBuffer = Buffer.from(sampleContent, "utf8");
    const sampleSha = sha256Hex(sampleBuffer);

    await adminPage.getByTestId("file-upload-input").setInputFiles({
      name: "sample-e2e.txt",
      mimeType: "text/plain",
      buffer: sampleBuffer,
    });
    await expect(mainArea.getByText("sample-e2e.txt", { exact: true })).toBeVisible({ timeout: 60_000 });

    // Open Preview Dialog & verify streamed plaintext preview
    await adminPage.getByRole("button", { name: "Xem trước sample-e2e.txt" }).click();
    await expect(adminPage.getByTestId("dialog-preview")).toBeVisible();
    await expect(adminPage.getByTestId("dialog-preview")).toContainText("DiscordVault-Live-E2E-Line");
    await adminPage.keyboard.press("Escape");
    await expect(adminPage.getByTestId("dialog-preview")).toBeHidden();

    // 4. Create Password-Protected Public Share Link & Verify in Incognito Context
    const adminUser = db.getUserByUsername("admin_e2e")!;
    const teamFolder = db.findActiveChildByName(adminUser.id, null, "TeamDocs")!;
    const sampleFile = db.findActiveChildByName(adminUser.id, teamFolder.id, "sample-e2e.txt")!;
    expect(sampleFile.totalChunks).toBeGreaterThanOrEqual(2);

    await adminPage.getByTestId(`node-share-btn-${sampleFile.id}`).click();
    await expect(adminPage.getByTestId("dialog-share")).toBeVisible();
    await adminPage.getByTestId("share-public-password").fill("PubSecret99");
    await adminPage.getByTestId("share-public-create").click();
    await expect(adminPage.getByTestId("share-public-copy").first()).toBeVisible();

    const links = db.listPublicLinksByOwner(adminUser.id, sampleFile.id);
    expect(links.length).toBe(1);
    const pubToken = links[0]!.token;
    await adminPage.getByTestId("dialog-share").getByRole("button", { name: "Đóng" }).click();
    await expect(adminPage.getByTestId("dialog-share")).toBeHidden();

    const pubPage = await publicCtx.newPage();
    await pubPage.goto(`/s/${pubToken}`);
    await expect(pubPage.getByTestId("public-password-input")).toBeVisible();
    await pubPage.getByTestId("public-password-input").fill("PubSecret99");
    await pubPage.getByTestId("public-unlock-btn").click();
    await expect(pubPage.getByTestId("public-node-name")).toHaveText("sample-e2e.txt");
    await expect(pubPage.getByTestId("public-text-preview")).toContainText("DiscordVault-Live-E2E-Line");

    // Verify full public download SHA-256 using publicCtx cookies
    const pubDownloadRes = await publicCtx.request.get(`${baseUrl}/api/public/${pubToken}/content?download=1`);
    expect(pubDownloadRes.status()).toBe(200);
    const pubDownloadedBytes = await pubDownloadRes.body();
    expect(sha256Hex(pubDownloadedBytes)).toBe(sampleSha);

    // 5. Internal Share: share TeamDocs folder with member_e2e (write permission)
    await adminPage.getByTestId("nav-drive").click();
    await expect(adminPage.getByTestId(`node-share-btn-${teamFolder.id}`)).toBeVisible();
    await adminPage.getByTestId(`node-share-btn-${teamFolder.id}`).click();
    await adminPage.getByTestId("share-tab-internal").click();
    await adminPage.getByTestId("share-internal-username").fill("member_e2e");
    await adminPage.getByRole("option", { name: "member_e2e" }).click();
    // Choose write permission via MUI Select combobox
    await adminPage.getByRole("combobox", { name: "Quyền hạn" }).click();
    await adminPage.getByRole("option", { name: /Sửa|Write/i }).click();
    await adminPage.getByTestId("share-internal-submit").click();
    await expect(adminPage.getByTestId("dialog-share")).toContainText("member_e2e");
    await adminPage.getByTestId("dialog-share").getByRole("button", { name: "Đóng" }).click();
    await expect(adminPage.getByTestId("dialog-share")).toBeHidden();

    // 6. Member Login, Shared-with-me check, & WebDAV App Password generation
    const memberPage = await memberCtx.newPage();
    await memberPage.goto("/");
    await memberPage.getByTestId("auth-username").fill("member_e2e");
    await memberPage.getByTestId("auth-password").fill("MemberPass123!");
    await memberPage.getByTestId("auth-submit").click();
    await expect(memberPage.getByTestId("nav-drive")).toBeVisible();

    await memberPage.getByTestId("nav-shared").click();
    await expect(memberPage.getByText("TeamDocs")).toBeVisible();

    await memberPage.getByTestId("nav-webdav").click();
    await memberPage.getByTestId("webdav-label-input").fill("Playwright WebDAV Client");
    await memberPage.getByTestId("webdav-create-btn").click();
    const secretBox = memberPage.getByTestId("webdav-secret-value");
    await expect(secretBox).toBeVisible();
    const webdavSecret = (await secretBox.textContent())?.trim() ?? "";
    expect(webdavSecret.startsWith("dv_")).toBe(true);

    // 7. Live WebDAV Operations on /dav/ & /dav/_Shared/
    const authHdr = basicAuthHeader("member_e2e", webdavSecret);

    const optRes = await fetch(`${baseUrl}/dav/`, {
      method: "OPTIONS",
      headers: { Authorization: authHdr },
    });
    expect(optRes.status).toBe(200);
    expect(optRes.headers.get("dav")).toContain("2");

    const propRoot = await fetch(`${baseUrl}/dav/`, {
      method: "PROPFIND",
      headers: { Authorization: authHdr, Depth: "1" },
    });
    expect(propRoot.status).toBe(207);
    const propRootXml = await propRoot.text();
    expect(propRootXml).toContain("/dav/_Shared/");

    // MKCOL, PUT, GET Range 206, MOVE, DELETE on member's own drive
    const mkcolRes = await fetch(`${baseUrl}/dav/WebDavDir`, {
      method: "MKCOL",
      headers: { Authorization: authHdr },
    });
    expect(mkcolRes.status).toBe(201);

    const davPayload = crypto.randomBytes(300 * 1024);
    const davSha = sha256Hex(davPayload);
    const putRes = await fetch(`${baseUrl}/dav/WebDavDir/hello.bin`, {
      method: "PUT",
      headers: {
        Authorization: authHdr,
        "Content-Type": "application/octet-stream",
      },
      body: davPayload,
    });
    expect(putRes.status).toBe(201);

    const rangeRes = await fetch(`${baseUrl}/dav/WebDavDir/hello.bin`, {
      method: "GET",
      headers: { Authorization: authHdr, Range: "bytes=1000-4095" },
    });
    expect(rangeRes.status).toBe(206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBuf.equals(davPayload.subarray(1000, 4096))).toBe(true);

    const moveRes = await fetch(`${baseUrl}/dav/WebDavDir/hello.bin`, {
      method: "MOVE",
      headers: {
        Authorization: authHdr,
        Destination: `${baseUrl}/dav/WebDavDir/moved.bin`,
      },
    });
    expect(moveRes.status).toBe(201);

    const getMoved = await fetch(`${baseUrl}/dav/WebDavDir/moved.bin`, {
      method: "GET",
      headers: { Authorization: authHdr },
    });
    expect(getMoved.status).toBe(200);
    expect(sha256Hex(Buffer.from(await getMoved.arrayBuffer()))).toBe(davSha);

    // Read & Write inside /dav/_Shared/TeamDocs/
    const propShared = await fetch(`${baseUrl}/dav/_Shared/TeamDocs/`, {
      method: "PROPFIND",
      headers: { Authorization: authHdr, Depth: "1" },
    });
    expect(propShared.status).toBe(207);
    expect(await propShared.text()).toContain("sample-e2e.txt");

    const getSharedFile = await fetch(`${baseUrl}/dav/_Shared/TeamDocs/sample-e2e.txt`, {
      method: "GET",
      headers: { Authorization: authHdr },
    });
    expect(getSharedFile.status).toBe(200);
    expect(sha256Hex(Buffer.from(await getSharedFile.arrayBuffer()))).toBe(sampleSha);

    const memberWritePayload = Buffer.from("Written by member over WebDAV _Shared!\n", "utf8");
    const putShared = await fetch(`${baseUrl}/dav/_Shared/TeamDocs/from-member.txt`, {
      method: "PUT",
      headers: { Authorization: authHdr, "Content-Type": "text/plain" },
      body: memberWritePayload,
    });
    expect(putShared.status).toBe(201);

    // Delete moved.bin via WebDAV (moves to member_e2e trash)
    const delRes = await fetch(`${baseUrl}/dav/WebDavDir/moved.bin`, {
      method: "DELETE",
      headers: { Authorization: authHdr },
    });
    expect(delRes.status).toBe(204);

    // 8. Empty Trash via UI for member_e2e & Trash + Empty Trash for admin_e2e (verifying Discord cleanup)
    await memberPage.getByTestId("nav-trash").click();
    await expect(memberPage.getByText("moved.bin")).toBeVisible();
    await memberPage.getByTestId("empty-trash-btn").click();
    await memberPage.getByTestId("confirm-empty-trash-btn").click();
    await expect(memberPage.getByText("moved.bin")).toBeHidden({ timeout: 30_000 });

    // Admin sees member's uploaded file, trashes TeamDocs, empties trash
    await adminPage.getByTestId("nav-drive").click();
    await adminPage.getByTestId(`node-more-btn-${teamFolder.id}`).click();
    await adminPage.getByTestId("menu-trash").click();
    await expect(mainArea.getByText("TeamDocs", { exact: true })).toBeHidden();

    await adminPage.getByTestId("nav-trash").click();
    await expect(mainArea.getByText("TeamDocs", { exact: true })).toBeVisible();
    await adminPage.getByTestId("empty-trash-btn").click();
    await adminPage.getByTestId("confirm-empty-trash-btn").click();
    await expect(mainArea.getByText("TeamDocs", { exact: true })).toBeHidden({ timeout: 60_000 });

    // Verify all Discord chunks & user storage were cleanly purged
    const stats = db.getAdminStats();
    expect(stats.totalChunks).toBe(0);
    expect(stats.totalUsedBytes).toBe(0);
  } finally {
    // Guaranteed cleanup of any remaining files/chunks on Discord even on failure
    try {
      for (const u of db.listUsers()) {
        for (const n of [...db.listChildren(u.id, null), ...db.listTrashedRoots(u.id)]) {
          await fsService.permanentlyDeleteNodeInternal(n).catch(() => {});
        }
      }
    } catch {
      // Best-effort cleanup
    }
    await adminCtx.close().catch(() => {});
    await publicCtx.close().catch(() => {});
    await memberCtx.close().catch(() => {});
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
