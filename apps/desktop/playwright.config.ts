import { defineConfig } from "@playwright/test";

// Opens the real app window: the staged app (pnpm --filter @homebase/desktop stage), or a packed one when
// HOMEBASE_APP_EXECUTABLE names its binary. On Linux without a screen, run it under xvfb-run.
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
});
