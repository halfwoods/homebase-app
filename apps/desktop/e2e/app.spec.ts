import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launch, quit, start } from "./launch.js";

const today = (page: import("@playwright/test").Page) => page.getByRole("heading", { name: "Today", exact: true, level: 1 });

test("opens without signing in, keeps a page across a restart, and backs up and restores", async () => {
  const userData = mkdtempSync(join(tmpdir(), "homebase-app-"));

  let running = await launch(userData);
  let { page } = running;
  // A new workspace offers an import first.
  await page.getByRole("button", { name: "Start fresh" }).click();
  await expect(today(page)).toBeVisible();

  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type("Garden plans");
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body")).toBeFocused();
  await page.keyboard.type("Plant the beans in April.");

  // Only one copy runs: a second launch hands over to the first and leaves.
  const second = start(userData);
  expect(await second.exited).toBe(0);
  expect(running.child.exitCode).toBeNull();

  // Quitting straight after typing still keeps what was typed.
  expect(await quit(running)).toBe(0);

  running = await launch(userData);
  ({ page } = running);
  await expect(today(page)).toBeVisible();
  await page.locator(".tree-title", { hasText: "Garden plans" }).click();
  await expect(page.locator(".editor-body")).toContainText("Plant the beans in April.");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const backups = page.getByRole("region", { name: "Backups" });
  await backups.getByRole("button", { name: "Back up now" }).click();
  await expect(backups.getByRole("list", { name: "Backups" }).locator("li")).toHaveCount(1);

  // A page made after the backup is gone once it's restored.
  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type("After the backup");
  await page.keyboard.press("Enter");
  await expect(page.locator(".tree-title", { hasText: "After the backup" })).toBeVisible();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await backups.getByRole("button", { name: "Restore…" }).first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Restore" }).click();
  await expect(page.locator(".tree-title", { hasText: "Garden plans" })).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".tree-title", { hasText: "After the backup" })).toHaveCount(0);

  expect(await quit(running)).toBe(0);
});
