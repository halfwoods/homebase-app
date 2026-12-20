import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

const PORT = 3199;
// Workers load this file too, and have to find the same data folder as the server.
process.env.HOMEBASE_E2E_DATA ??= mkdtempSync(join(tmpdir(), "homebase-e2e-"));

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 30_000,
  use: {
    baseURL: `http://localhost:${PORT}`,
    // The installed Chrome avoids downloading a separate browser.
    channel: "chrome",
    // A service worker hides requests from test routes, so it's on only for the test of working with no signal.
    serviceWorkers: "block",
    // So a test's own requests aren't taken for an out-of-date tab. guard.spec.ts removes this to test the app's own.
    extraHTTPHeaders: { "X-Homebase-Build": readFileSync("dist/build-id.txt", "utf8").trim() },
  },
  webServer: {
    command: "node ../server/dist/index.js",
    port: PORT,
    reuseExistingServer: false,
    env: {
      PORT: String(PORT),
      HOMEBASE_DATA: process.env.HOMEBASE_E2E_DATA,
    },
  },
});
