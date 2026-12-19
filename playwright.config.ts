import { defineConfig } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

function findCachedChromiumExecutable(): string | undefined {
  const cacheDir = path.join(os.homedir(), ".cache", "ms-playwright");
  if (!fs.existsSync(cacheDir)) return undefined;
  const entries = fs.readdirSync(cacheDir).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse();
  for (const entry of entries) {
    const candidate = path.join(cacheDir, entry, "chrome-headless-shell-linux64", "chrome-headless-shell");
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const cachedExecutable = findCachedChromiumExecutable();

export default defineConfig({
  testDir: "./tests",
  testMatch: "**/*.spec.ts",
  timeout: 120_000,
  expect: {
    timeout: 30_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    headless: true,
    launchOptions: cachedExecutable
      ? {
          executablePath: cachedExecutable,
          args: ["--no-sandbox", "--disable-setuid-sandbox"],
        }
      : {
          args: ["--no-sandbox", "--disable-setuid-sandbox"],
        },
  },
});
