import { expect, type Page } from "@playwright/test";

const OWNER = { email: "owner@homebase.test", password: "preview-only-not-a-real-secret" };

export async function signIn(page: Page) {
  await page.goto("/");
  // The form appears only after the first answer from the server, so asking any sooner always says no setup is needed.
  await page.getByLabel("Email").waitFor();
  const needsSetup = await page.getByRole("heading", { name: "Set up Homebase" }).isVisible().catch(() => false);
  await page.getByLabel("Email").fill(OWNER.email);
  await page.getByLabel("Password").fill(OWNER.password);
  await page.getByRole("button", { name: needsSetup ? "Create account" : "Sign in" }).click();
  // A new workspace asks first whether to import. The tests start fresh.
  const welcome = page.getByRole("button", { name: "Start fresh" });
  const today = page.getByRole("heading", { name: "Today", exact: true, level: 1 });
  await expect(welcome.or(today)).toBeVisible();
  if (await welcome.isVisible()) {
    await welcome.click();
    await expect(page.getByLabel("Page title")).toHaveValue("Getting started");
    await page.goto("/");
  }
  // Not the sidebar: on a phone it's a closed drawer.
  await expect(page.getByRole("heading", { name: "Today", exact: true, level: 1 })).toBeVisible();
}
