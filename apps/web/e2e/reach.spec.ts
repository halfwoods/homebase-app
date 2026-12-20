import { expect, test, type Page } from "@playwright/test";
import type { Editor, JSONContent } from "@tiptap/core";
import type { DatabaseInfo } from "../src/api";
import { signIn } from "./helpers";

async function api<T = unknown>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const response = await page.request.fetch(path, { method, data });
  if (!response.ok()) throw new Error(`${method} ${path}: ${response.status()}`);
  return (await response.json()) as T;
}

const unique = () => Math.random().toString(36).slice(2, 8);
const synced = (page: Page) => expect(page.locator(".sync-status")).toHaveText("Synced", { timeout: 10_000 });

async function setBody(page: Page, content: JSONContent[]) {
  await synced(page);
  await page.locator(".editor-body").evaluate((element, content) => {
    (element as HTMLElement & { editor: Editor }).editor.commands.setContent({ type: "doc", content });
  }, content);
  await synced(page);
}

const words = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

test.describe("with a signal", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page);
  });

  test("a bookmark shows as a card, saying plainly when a site can't be read", async ({ page }) => {
    const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Card host" });
    await page.goto(`/p/${host.id}`);
    // This address can't be fetched: it's on the machine itself, which is exactly what must be refused.
    const url = "http://127.0.0.1:9/private/page";
    await setBody(page, [{ type: "bookmark", attrs: { url } }, words("After")]);
    const card = page.locator(".bookmark-card");
    await expect(card.locator("strong")).toHaveText("127.0.0.1/private/page");
    await expect(card.locator("small")).toContainText("No preview: Only the usual web ports are fetched");
    await expect(card.locator("a.bookmark-link")).toHaveAttribute("href", url);
    await card.getByRole("button", { name: "Save a copy" }).click();
    await expect(card.locator(".bookmark-refused")).toContainText("Only the usual web ports are fetched");
  });

  test("a gallery shows row covers, from the row or the first picture on its page", async ({ page }) => {
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: `Gallery ${unique()}` });
    await api(page, "POST", `/hb/api/databases/${info.database.id}/views`, { type: "gallery", name: "Pictures" });
    const covered = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "With a cover" });
    await api(page, "PATCH", `/hb/api/pages/${covered.row.id}`, { cover: "gradient:sage" });
    await api(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "Without one" });
    await page.goto(`/p/${info.database.id}`);
    await page.getByRole("tab", { name: "Pictures" }).click();
    await expect(page.locator(".db-card", { hasText: "With a cover" }).locator(".card-cover")).toBeVisible();
    await expect(page.locator(".db-card", { hasText: "Without one" }).locator(".card-cover")).toHaveCount(0);
  });

  test("a saved view can be picked from the slash menu", async ({ page }) => {
    const table = `Pickable ${unique()}`;
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: table });
    const second = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/views`, { type: "list", name: "As a list" });
    const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "View host" });
    await page.goto(`/p/${host.id}`);
    await synced(page);
    await page.locator(".editor-body").click();
    await page.keyboard.type("/existing");
    await page.getByRole("option", { name: /Existing table view/ }).click();
    const dialog = page.getByRole("dialog", { name: "Choose a table view" });
    await dialog.getByLabel("Find a table").fill(table);
    await dialog.getByRole("button", { name: table }).click();
    await dialog.getByRole("button", { name: /As a list/ }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".database-block .inline-view-name")).toContainText(table);
    const json = await page.locator(".editor-body").evaluate((element) => (element as HTMLElement & { editor: Editor }).editor.getJSON());
    expect(json.content?.some((node) => node.type === "pageRef" && node.attrs?.pageId === info.database.id && node.attrs?.viewId === second.id)).toBe(true);
  });

  test("a version can be previewed before restoring it", async ({ page }) => {
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Previews" });
    const notes = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: "Notes", type: "text" });
    const row = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "Earlier title", cells: { [notes.id]: "earlier note" } });
    await api(page, "PATCH", `/hb/api/rows/${row.row.id}/cells/${notes.id}`, { value: "later note" });
    await page.goto(`/p/${row.row.id}`);
    await page.getByRole("button", { name: "History" }).click();
    await page.locator(".history").getByRole("button", { name: "Preview" }).first().click();
    const preview = page.getByRole("dialog", { name: "Preview of an earlier version" });
    await expect(preview).toContainText("Earlier title");
    await expect(preview).toContainText("earlier note");
    await preview.getByRole("button", { name: "Close" }).click();
    await expect(page.locator(".row-properties")).toContainText("later note");
    await page.locator(".history").getByRole("button", { name: "Preview" }).first().click();
    await preview.getByRole("button", { name: "Restore this version" }).click();
    await expect(page.locator(".row-properties")).toContainText("earlier note");
  });

  test("a date can have a time, and lose it again", async ({ page }) => {
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Timed" });
    const when = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: "When", type: "date" });
    const row = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "An event", cells: { [when.id]: { start: "2030-03-04" } } });
    const stored = async () => (await api<{ row: { cells: Record<string, unknown> } }>(page, "GET", `/hb/api/rows/${row.row.id}`)).row.cells[when.id];
    await page.goto(`/p/${info.database.id}`);
    await page.getByRole("button", { name: "Edit When" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Add a time" }).click();
    await dialog.getByLabel("Time", { exact: true }).fill("09:30");
    await expect.poll(stored).toEqual({ start: "2030-03-04T09:30" });
    await dialog.getByLabel("Date", { exact: true }).fill("2030-03-06");
    await expect.poll(stored).toEqual({ start: "2030-03-06T09:30" });
    await dialog.getByRole("button", { name: "Remove time" }).click();
    await expect.poll(stored).toEqual({ start: "2030-03-06" });
  });

  test("a link can open a particular view, and a row says where it's used", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const people = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: `People ${unique()}` });
    const list = await api<{ id: string }>(page, "POST", `/hb/api/databases/${people.database.id}/views`, { type: "list", name: "Second view" });
    const person = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${people.database.id}/rows`, { title: "Sam" });
    const jobs = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Jobs" });
    const who = await api<{ id: string }>(page, "POST", `/hb/api/databases/${jobs.database.id}/properties`, { name: "Who", type: "relation", config: { databaseId: people.database.id } });
    const job = `Fix the roof ${unique()}`;
    await api(page, "POST", `/hb/api/databases/${jobs.database.id}/rows`, { title: job, cells: { [who.id]: [person.row.id] } });

    await page.goto(`/p/${people.database.id}`);
    await page.getByRole("tab", { name: "Second view" }).click();
    await page.getByRole("button", { name: "Layout" }).click();
    await page.getByRole("button", { name: "Copy a link to this view" }).click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain(`/p/${people.database.id}?view=${list.id}`);
    await page.getByRole("tab", { name: "Table" }).click();
    await page.goto(copied);
    await expect(page.getByRole("tab", { name: "Second view" })).toHaveAttribute("aria-selected", "true");

    await page.goto(`/p/${person.row.id}`);
    const used = page.getByRole("region", { name: "Rows linking here" });
    await expect(used).toContainText(job);
    await expect(used).toContainText("Jobs, Who");
  });
});

test.describe("with no signal", () => {
  test.use({ serviceWorkers: "allow" });

  test("the app and pages already read still open, and edits made there arrive afterwards", async ({ page, context }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await signIn(page);
    const title = `Packing list ${unique()}`;
    const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title });
    await page.goto(`/p/${host.id}`);
    await setBody(page, [words("Spare tube and pump")]);
    // Once the worker controls this page, a reload fills its copies.
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 10_000 }).catch(() => page.reload());
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await expect(page.locator(".editor-body")).toContainText("Spare tube and pump");
    await synced(page);
    // Opening something that isn't the app must not become what the app opens to with no signal.
    await page.goto("/hb/api/session");
    await page.goto(`/p/${host.id}`);
    await expect(page.locator(".editor-body")).toContainText("Spare tube and pump");

    await context.setOffline(true);
    await page.reload();
    await expect(page.getByLabel("Page title")).toHaveValue(title);
    await expect(page.locator(".editor-body")).toContainText("Spare tube and pump");
    await expect(page.locator(".sync-status")).toContainText("Offline", { timeout: 10_000 });
    await page.locator(".editor-body").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" and a lighter");
    await page.waitForTimeout(500);
    await page.reload();
    await expect(page.locator(".editor-body")).toContainText("and a lighter");

    await context.setOffline(false);
    await page.reload();
    await synced(page);
    await expect.poll(() => page.evaluate(() => fetch("/hb/api/search?q=lighter").then((response) => response.json()).then((found: { title: string }[]) => found.map((result) => result.title)))).toContain(title);
    expect(errors).toEqual([]);
  });

  test("the worker never answers for the page itself while there's a connection", async ({ page }) => {
    await signIn(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    const before = await page.evaluate(() => fetch("/", { cache: "no-store" }).then((response) => response.headers.get("cache-control")));
    expect(before).toBe("no-cache");
    // The app checks the server's build itself, so what the worker holds can't keep an old build going.
    expect(await page.evaluate(() => fetch("/hb/api/build").then((response) => response.status))).toBe(200);
    expect(await page.evaluate(async () => (await caches.open("homebase-data-v1").then((cache) => cache.match("/hb/api/build"))) === undefined)).toBe(true);
  });

  test("signing out leaves nothing readable on the device", async ({ page }) => {
    await signIn(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await expect.poll(() => page.evaluate(async () => (await (await caches.open("homebase-data-v1")).keys()).length)).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect.poll(() => page.evaluate(async () => (await (await caches.open("homebase-data-v1")).keys()).length)).toBe(0);
  });
});
