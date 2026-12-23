import { expect, test, type Page } from "@playwright/test";
import type { Editor, JSONContent } from "@tiptap/core";
import type { DatabaseInfo } from "../src/api";
import { signIn } from "./helpers";

async function api<T = unknown>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const response = await page.request.fetch(path, { method, data });
  if (!response.ok()) throw new Error(`${method} ${path}: ${response.status()}`);
  return (await response.json()) as T;
}

const synced = (page: Page) => expect(page.locator(".sync-status")).toHaveText("Synced", { timeout: 10_000 });

async function setBody(page: Page, content: JSONContent[]) {
  await synced(page);
  await page.locator(".editor-body").evaluate((element, content) => {
    (element as HTMLElement & { editor: Editor }).editor.commands.setContent({ type: "doc", content });
  }, content);
  await synced(page);
}

function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return errors;
}

async function table(page: Page, title: string, rows: string[]) {
  const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title });
  for (const row of rows) await api(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: row });
  return info;
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("many rows can be selected, edited together, moved and trashed", async ({ page }) => {
  const errors = watchErrors(page);
  const other = await table(page, "Moved to here", []);
  const info = await table(page, "Bulk table", ["One", "Two", "Three", "Four"]);
  const stage = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: "Stage", type: "select", config: { options: [{ id: "s1", name: "Ready", color: "green" }] } });
  await page.goto(`/p/${info.database.id}`);
  await expect(page.locator(".db-table tbody tr")).toHaveCount(4);

  await page.getByLabel("Select One").check({ force: true });
  await page.getByLabel("Select Two").check({ force: true });
  const bar = page.getByRole("toolbar", { name: "Selected rows" });
  await expect(bar).toContainText("2 selected");

  await bar.getByRole("button", { name: "Edit" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("option", { name: "Ready" }).click();
  await expect(bar).toHaveCount(0);
  await expect(page.locator(".db-table tbody tr", { hasText: "One" })).toContainText("Ready");
  await expect(page.locator(".db-table tbody tr", { hasText: "Two" })).toContainText("Ready");
  await expect(page.locator(".db-table tbody tr", { hasText: "Three" })).not.toContainText("Ready");
  void stage;

  await page.getByLabel("Select Three").check({ force: true });
  await bar.getByRole("button", { name: "Move" }).click();
  await page.getByRole("dialog", { name: /Move 1 row to/ }).getByRole("button", { name: /Moved to here/ }).click();
  await expect(page.locator(".db-table tbody tr")).toHaveCount(3);
  expect(((await api<{ rows: { title: string }[] }>(page, "GET", `/hb/api/databases/${other.database.id}/rows`)).rows).map((row) => row.title)).toEqual(["Three"]);

  await page.getByLabel("Select every row showing").check({ force: true });
  await expect(bar).toContainText("3 selected");
  await bar.getByRole("button", { name: "Trash" }).click();
  await bar.getByRole("button", { name: "Click again to trash" }).click();
  await expect(page.locator(".db-table tbody tr")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a row can move to another table, shown first, and a page can become a row", async ({ page }) => {
  const errors = watchErrors(page);
  const target = await table(page, "New home", []);
  const source = await table(page, "Old home", ["Mover"]);
  const effort = await api<{ id: string }>(page, "POST", `/hb/api/databases/${source.database.id}/properties`, { name: "Effort", type: "text" });
  const { rows } = await api<{ rows: { id: string }[] }>(page, "GET", `/hb/api/databases/${source.database.id}/rows`);
  await api(page, "PATCH", `/hb/api/rows/${rows[0]!.id}/cells/${effort.id}`, { value: "Heavy" });

  await page.goto(`/p/${rows[0]!.id}`);
  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Move to another table…" }).click();
  const dialog = page.getByRole("dialog", { name: "Move to another table" });
  await dialog.getByRole("button", { name: /New home/ }).click();
  await expect(dialog).toContainText("Effort");
  await dialog.getByRole("button", { name: "Move row" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".breadcrumbs")).toContainText("New home");
  await expect(page.locator(".editor-body")).toContainText("Effort: Heavy");

  const parent = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "A parent" });
  const child = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Page becoming a row", parent_id: parent.id });
  await page.goto(`/p/${child.id}`);
  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Turn into a table row…" }).click();
  await page.getByRole("dialog", { name: "Turn into a row of" }).getByRole("button", { name: /New home/ }).click();
  await expect(page.locator(".row-properties")).toBeVisible();
  await expect(page.locator(".breadcrumbs")).toContainText("New home");
  expect(errors).toEqual([]);
});

test("a list becomes a table in place, leaving the writing around it alone", async ({ page }) => {
  const errors = watchErrors(page);
  const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "List host" });
  await page.goto(`/p/${host.id}`);
  await setBody(page, [
    { type: "paragraph", content: [{ type: "text", text: "Kept above" }] },
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Groceries" }] },
    {
      type: "taskList",
      content: [
        { type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "Rice" }] }] },
        { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "Beans" }] }] },
      ],
    },
    { type: "paragraph", content: [{ type: "text", text: "Kept below" }] },
  ]);
  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Turn this list into a table" }).click();
  await expect(page.locator(".toast")).toContainText("Put the cursor in a list first");
  await page.locator(".toast button").click();

  await page.locator(".editor-body li", { hasText: "Beans" }).click();
  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Turn this list into a table" }).click();
  await expect(page.locator(".database-block .db-table tbody tr")).toHaveCount(2);
  await expect(page.locator(".database-block .db-table tbody tr", { hasText: "Rice" }).locator("input[type=checkbox][aria-label=Done]")).toBeChecked();
  await expect(page.locator(".editor-body")).toContainText("Kept above");
  await expect(page.locator(".editor-body")).toContainText("Kept below");
  await expect(page.locator(".editor-body ul[data-type=taskList]")).toHaveCount(0);
  await synced(page);
  await page.reload();
  await expect(page.locator(".database-block .db-table tbody tr")).toHaveCount(2);
  expect(errors).toEqual([]);
});

test("a long table can show 10 rows with Show all, saved per view", async ({ page }) => {
  const rows = Array.from({ length: 13 }, (_, index) => `Row ${index + 1}`);
  const info = await table(page, "Long table", rows);
  const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Long host" });
  await page.goto(`/p/${info.database.id}`);
  await expect(page.locator(".db-table tbody tr")).toHaveCount(13);
  await page.getByRole("button", { name: "Layout" }).click();
  await page.getByRole("dialog").getByLabel("Show at most").selectOption("10");
  await expect(page.locator(".db-table tbody tr")).toHaveCount(10);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Show all 13 rows" })).toBeVisible();

  // The setting belongs to the view, so it holds where that view sits inside a page too.
  await page.goto(`/p/${host.id}`);
  await setBody(page, [{ type: "pageRef", attrs: { pageId: info.database.id, viewId: info.views[0]!.id } }, { type: "paragraph", content: [{ type: "text", text: "The writing after it" }] }]);
  await expect(page.locator(".database-block .db-table tbody tr")).toHaveCount(10);
  await page.getByRole("button", { name: "Show all 13 rows" }).click();
  await expect(page.locator(".database-block .db-table tbody tr")).toHaveCount(13);
  // Something ticked past the limit can't stay selected once it's out of sight.
  await page.getByLabel("Select Row 12").check({ force: true });
  await expect(page.getByRole("toolbar", { name: "Selected rows" })).toContainText("1 selected");
  await page.getByRole("button", { name: "Show the first 10" }).click();
  await expect(page.locator(".database-block .db-table tbody tr")).toHaveCount(10);
  await expect(page.getByRole("toolbar", { name: "Selected rows" })).toHaveCount(0);
});

test("a long page has an outline that jumps to its headings, beside the page or behind a button", async ({ page }) => {
  const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Outlined" });
  await page.goto(`/p/${host.id}`);
  const filler = Array.from({ length: 30 }, () => ({ type: "paragraph", content: [{ type: "text", text: "Lots of writing." }] }));
  const heading = (text: string, level: number) => ({ type: "heading", attrs: { level }, content: [{ type: "text", text }] });
  await setBody(page, [heading("First part", 1), ...filler, heading("Second part", 2), ...filler, heading("Third part", 2), ...filler]);

  await page.setViewportSize({ width: 1600, height: 800 });
  const outline = page.getByRole("navigation", { name: "Page outline" });
  await expect(outline.getByRole("button", { name: "Third part" })).toBeVisible();
  await outline.getByRole("button", { name: "Third part" }).click();
  await expect(page.locator(".editor-body h2", { hasText: "Third part" })).toBeInViewport();
  await expect(outline.getByRole("button", { name: "Third part" })).toHaveAttribute("aria-current", "location");

  await page.setViewportSize({ width: 1000, height: 800 });
  const toggle = outline.getByRole("button", { name: "Outline" });
  await expect(toggle).toBeVisible();
  await toggle.click();
  await outline.getByRole("button", { name: "First part" }).click();
  await expect(page.locator(".editor-body h1", { hasText: "First part" })).toBeInViewport();
  await expect(outline.getByRole("button", { name: "First part" })).toHaveCount(0);
});

test("a short page has no outline", async ({ page }) => {
  const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Short" });
  await page.goto(`/p/${host.id}`);
  await setBody(page, [{ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Only one" }] }]);
  await expect(page.getByRole("navigation", { name: "Page outline" })).toHaveCount(0);
});

test("emptying the trash needs the phrase typed, and only then deletes", async ({ page }) => {
  const trashed = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Delete me for good" });
  await api(page, "POST", `/hb/api/pages/${trashed.id}/trash`);
  await page.goto("/trash");
  await expect(page.locator(".trash-page-list")).toContainText("Delete me for good");
  await page.getByRole("button", { name: "Empty trash" }).click();
  const dialog = page.getByRole("dialog", { name: "Empty the trash" });
  const confirm = dialog.getByRole("button", { name: "Delete forever" });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("textbox").fill("empty");
  await expect(confirm).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.locator(".trash-page-list")).toContainText("Delete me for good");

  await page.getByRole("button", { name: "Empty trash" }).click();
  await dialog.getByRole("textbox").fill("empty trash");
  await confirm.click();
  await expect(page.getByText("Trash is empty.")).toBeVisible();
  expect((await page.request.get(`/hb/api/pages/${trashed.id}`)).status()).toBe(404);
});

test("search finds words inside table cells", async ({ page }) => {
  const info = await table(page, "Searchable", ["An ordinary title"]);
  const note = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: "Note", type: "text" });
  const { rows } = await api<{ rows: { id: string }[] }>(page, "GET", `/hb/api/databases/${info.database.id}/rows`);
  await api(page, "PATCH", `/hb/api/rows/${rows[0]!.id}/cells/${note.id}`, { value: "ptarmigan sighting" });
  await page.getByLabel("Search pages").fill("ptarmigan");
  await expect(page.locator(".search-results")).toContainText("An ordinary title");
  await expect(page.locator(".search-results")).toContainText("ptarmigan sighting");
});

test("the app is sent compressed and cached, with an icon and a manifest for shortcuts", async ({ page, request }) => {
  const script = page.waitForResponse((response) => /\/assets\/index-.*\.js$/.test(response.url()));
  await page.goto("/");
  const response = await script;
  const headers = response.headers();
  expect(headers["content-encoding"]).toBe("br");
  expect(headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  const compressed = await request.get(new URL(response.url()).pathname, { headers: { "accept-encoding": "br" } });
  expect(compressed.headers()["content-encoding"]).toBe("br");
  expect(Number(compressed.headers()["content-length"])).toBeLessThan(450_000);

  const html = await request.get("/");
  expect(html.headers()["cache-control"]).toBe("no-cache");
  expect(await page.locator('link[rel="manifest"]').getAttribute("href")).toBe("/manifest.webmanifest");
  const manifest = (await (await request.get("/manifest.webmanifest")).json()) as { name: string; icons: { src: string; purpose?: string }[] };
  expect(manifest.name).toBe("Homebase");
  expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true);
  for (const path of [...manifest.icons.map((icon) => icon.src), "/apple-touch-icon.png", "/favicon.svg"]) {
    const icon = await request.get(path);
    expect(icon.status(), path).toBe(200);
    expect(icon.headers()["content-type"]).toMatch(/image\//);
  }
});

test("Settings shows the licences of the open-source software inside", async ({ page }) => {
  await page.goto("/settings");
  const about = page.getByRole("region", { name: "About" });
  await about.getByRole("button", { name: "Show open-source licences" }).click();
  await expect(about.getByLabel("Open-source licences")).toContainText("prosemirror-model");
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("rows can be selected from the cards", async ({ page }) => {
    const info = await table(page, "Phone bulk", ["Alpha", "Beta"]);
    await page.goto(`/p/${info.database.id}`);
    await page.getByRole("button", { name: "More view options" }).click();
    await page.getByRole("button", { name: "Select rows" }).click();
    await page.getByLabel("Select Alpha").check();
    const bar = page.getByRole("toolbar", { name: "Selected rows" });
    await expect(bar).toContainText("1 selected");
    for (const name of ["Edit", "Move", "Trash", "Clear"]) {
      const box = (await bar.getByRole("button", { name }).boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
