import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

// Nothing here adds the build header for the app, so these prove the app's own requests carry it.
test.use({ extraHTTPHeaders: {} });

// The server's own SQLite library, so the tests don't need the sqlite3 command installed.
type Database = { exec(sql: string): void; prepare(sql: string): { get(...values: unknown[]): unknown }; close(): void };
const Sqlite = createRequire(join(import.meta.dirname, "..", "..", "server", "package.json"))("better-sqlite3") as new (path: string) => Database;
const database = () => join(process.env.HOMEBASE_E2E_DATA!, "homebase.db");
function withDatabase<T>(use: (db: Database) => T): T {
  const db = new Sqlite(database());
  try {
    return use(db);
  } finally {
    db.close();
  }
}
const sql = (statement: string) => withDatabase((db) => db.exec(statement));

async function newPage(page: Page, title: string) {
  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body")).toBeFocused();
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("the app's own requests and sync connection carry the current build", async ({ page }) => {
  await newPage(page, "Current build");
  await page.keyboard.type("words that reach the server");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 10_000 });
  const stored = await page.evaluate(() => fetch("/hb/api/search?q=reach").then((response) => response.json()));
  expect(stored).toHaveLength(1);
});

test("a new build locks an open tab behind a reload, and reloading brings it back", async ({ page }) => {
  await newPage(page, "Left open");
  await page.keyboard.type("typed before the deploy");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 10_000 });

  await page.route("/hb/api/build", (route) => route.fulfill({ json: { build: "a-newer-build" } }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const guard = page.getByRole("alertdialog", { name: "Homebase was updated" });
  await expect(guard).toBeVisible();
  await expect(guard.getByRole("button", { name: "Reload" })).toBeFocused();
  // The editor is gone altogether, so there's nothing to type into and nothing that can sync.
  await expect(page.locator(".editor-body")).toHaveCount(0);

  await page.unroute("/hb/api/build");
  await guard.getByRole("button", { name: "Reload" }).click();
  await expect(page.locator(".editor-body")).toContainText("typed before the deploy");
  await expect(guard).toBeHidden();
});

test("a write refused as out of date raises the same lock", async ({ page }) => {
  await newPage(page, "Refused");
  await page.route("/hb/api/pages/*", (route) => (route.request().method() === "PATCH" ? route.fulfill({ status: 409, json: { error: "Homebase was updated. Reload this page to keep editing.", code: "stale_build" } }) : route.fallback()));
  await page.getByLabel("Page title").fill("Refused, renamed");
  await page.getByLabel("Page title").blur();
  await expect(page.getByRole("alertdialog", { name: "Homebase was updated" })).toBeVisible();
});

test("an editor won't open a local copy written by a newer version of itself, even with no answer from the server", async ({ page }) => {
  await newPage(page, "Newer copy");
  const url = page.url();
  await page.evaluate(() => localStorage.setItem("homebase.editorSchema", "999"));
  await page.route("/hb/api/build", (route) => route.abort());
  await page.goto(url);
  await expect(page.getByRole("alertdialog", { name: "Homebase was updated" })).toBeVisible();
  await expect(page.locator(".editor-body")).toHaveCount(0);
  await page.evaluate(() => localStorage.removeItem("homebase.editorSchema"));
});

test("says a page isn't saved while the database refuses it, and catches up by itself", async ({ page }) => {
  await newPage(page, "Disk full");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 10_000 });
  const id = /\/p\/([\w-]+)/.exec(page.url())![1]!;
  sql("CREATE TRIGGER e2e_full_insert BEFORE INSERT ON page_body BEGIN SELECT RAISE(ABORT, 'full'); END; CREATE TRIGGER e2e_full_update BEFORE UPDATE ON page_body BEGIN SELECT RAISE(ABORT, 'full'); END;");
  try {
    await page.locator(".editor-body").click();
    await page.keyboard.type("nowhere to go yet");
    await expect(page.getByRole("status")).toHaveText(/Not saved yet/, { timeout: 10_000 });
    await expect(page.getByRole("status")).not.toHaveText("Synced");
  } finally {
    sql("DROP TRIGGER e2e_full_insert; DROP TRIGGER e2e_full_update;");
  }
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 15_000 });
  const stored = withDatabase((db) => (db.prepare("SELECT text FROM page_body WHERE page_id = ?").get(id) as { text: string }).text);
  expect(stored).toContain("nowhere to go yet");
});

test("a title edit made with no connection survives a reload and goes through once there's a signal", async ({ page }) => {
  await newPage(page, "Offline title");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 10_000 });
  const url = page.url();
  const id = /\/p\/([\w-]+)/.exec(url)![1]!;

  await page.route(`/hb/api/pages/${id}`, (route) => (route.request().method() === "PATCH" ? route.abort() : route.fallback()));
  await page.getByLabel("Page title").fill("Renamed on a train");
  await page.getByLabel("Page title").blur();
  await expect(page.locator(".sync-unsaved")).toHaveText(/Title not saved yet/);

  await page.reload();
  await expect(page.getByLabel("Page title")).toHaveValue("Renamed on a train");

  await page.unroute(`/hb/api/pages/${id}`);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => page.evaluate((pageId) => fetch(`/hb/api/pages/${pageId}`).then((response) => response.json()).then((found: { title: string }) => found.title), id)).toBe("Renamed on a train");
  await expect(page.locator(".sync-unsaved")).toHaveCount(0);
});

test("a slow title request can't overwrite a newer title", async ({ page }) => {
  await newPage(page, "First");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 10_000 });
  const id = /\/p\/([\w-]+)/.exec(page.url())![1]!;
  const sent: string[] = [];
  await page.route(`/hb/api/pages/${id}`, async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    sent.push((route.request().postDataJSON() as { title: string }).title);
    // The first one dawdles, as a retry on a poor connection would.
    if (sent.length === 1) await new Promise((resolve) => setTimeout(resolve, 800));
    return route.continue();
  });
  const title = page.getByLabel("Page title");
  await title.fill("Older title");
  await title.blur();
  await title.fill("Newest title");
  await title.blur();
  await expect.poll(() => sent).toEqual(["Older title", "Newest title"]);
  await expect.poll(() => page.evaluate((pageId) => fetch(`/hb/api/pages/${pageId}`).then((response) => response.json()).then((found: { title: string }) => found.title), id)).toBe("Newest title");
});
