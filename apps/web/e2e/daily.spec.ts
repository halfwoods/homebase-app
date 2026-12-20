import { expect, test, type Page } from "@playwright/test";
import type { DatabaseInfo, Property } from "../src/api";
import { signIn } from "./helpers";

async function api<T = unknown>(page: Page, method: string, path: string, data?: unknown): Promise<T> {
  const response = await page.request.fetch(path, { method, data });
  if (!response.ok()) throw new Error(`${method} ${path}: ${response.status()}`);
  return (await response.json()) as T;
}

const unique = () => Math.random().toString(36).slice(2, 8);

// One task table for the whole run, which is what a person has. The first capture makes it.
async function taskTable(page: Page) {
  await api(page, "POST", "/hb/api/capture", { text: `Setup ${unique()}` });
  const pages = await api<{ id: string; title: string; is_database: number }[]>(page, "GET", "/hb/api/pages");
  const database = pages.find((candidate) => candidate.is_database && candidate.title === "Tasks")!;
  const info = await api<DatabaseInfo>(page, "GET", `/hb/api/databases/${database.id}`);
  const status = info.properties.find((property) => property.name === "Status")!;
  const option = (name: string) => status.config.options!.find((candidate) => candidate.name === name)!.id;
  return { info, status, option, column: (name: string) => info.properties.find((property) => property.name === name) as Property };
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("Today adds to the inbox, lists focus tasks, and ticks them off with an undo", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const { info, status, option } = await taskTable(page);
  const name = `Focus ${unique()}`;
  const row = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: name, cells: { [status.id]: option("Next") } });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Today", exact: true, level: 1 })).toBeVisible();
  const focus = page.getByRole("region", { name: "Focus" });
  await expect(focus).toContainText(name);

  const added = `Captured ${unique()}`;
  await page.getByLabel("Add to your inbox").fill(added);
  await page.keyboard.press("Enter");
  await expect(page.locator(".toast-notice")).toContainText("Added to your inbox");
  await expect(page.getByLabel("Add to your inbox")).toHaveValue("");

  await focus.getByRole("button", { name: `Mark ${name} done` }).click();
  await expect(focus).not.toContainText(name);
  const read = async () => (await api<{ row: { cells: Record<string, unknown> } }>(page, "GET", `/hb/api/rows/${row.row.id}`)).row.cells[status.id];
  await expect.poll(read).toBe(option("Done"));
  await page.locator(".toast-notice").getByRole("button", { name: "Undo" }).click();
  await expect.poll(read).toBe(option("Next"));
  await expect(focus).toContainText(name);
  expect(errors).toEqual([]);
});

test("the capture hotkey adds to the inbox from anywhere", async ({ page }) => {
  await taskTable(page);
  const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Somewhere else" });
  await page.goto(`/p/${host.id}`);
  await expect(page.locator(".editor-body")).toBeVisible();
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+Shift+KeyE`);
  const dialog = page.getByRole("dialog", { name: "Add to your inbox" });
  await expect(dialog.getByRole("textbox")).toBeFocused();
  const text = `By hotkey ${unique()}`;
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".toast-notice")).toContainText("Added to your inbox");
  const found = await api<{ title: string }[]>(page, "GET", `/hb/api/search?q=${encodeURIComponent(text)}`);
  expect(found.map((result) => result.title)).toContain(text);
});

test("a new connection's secret comes into view, and pressing New again while it's being made adds nothing", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.goto("/settings");
  const connections = page.getByRole("region", { name: "Connections" });
  const before = (await api<unknown[]>(page, "GET", "/hb/api/tokens")).length;
  // A busy server can take seconds to answer, which is when a person presses again.
  await page.route("**/hb/api/tokens", async (route) => {
    if (route.request().method() === "POST") await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });

  const row = connections.locator("li", { hasText: "Claude connector" });
  await row.getByRole("button", { name: "New" }).click();
  const making = row.getByRole("button", { name: "Making…" });
  await expect(making).toBeDisabled();
  await making.click({ force: true });

  await expect(connections.locator(".new-secret")).toBeInViewport({ ratio: 0.99 });
  await expect(connections.locator(".new-secret code").first()).toHaveText(/^hb_api_/);
  await expect(row.getByRole("button", { name: "New" })).toBeEnabled();
  expect((await api<unknown[]>(page, "GET", "/hb/api/tokens")).length).toBe(before + 1);
});

test("each connection says whether it has really been used, without reloading, and that it doesn't expire", async ({ page, request }) => {
  for (const { id } of await api<{ id: string }[]>(page, "GET", "/hb/api/tokens")) await api(page, "DELETE", `/hb/api/tokens/${id}`);
  await page.goto("/settings");
  const connections = page.getByRole("region", { name: "Connections" });
  await expect(connections).toContainText("They don't expire");
  const row = connections.locator(".settings-kinds li", { hasText: "Claude connector" });
  await expect(row.locator(".connection-status")).toHaveText("Not connected");

  await row.getByRole("button", { name: "New" }).click();
  await expect(row.locator(".connection-status")).toHaveText(/^Not connected yet/);
  const token = await connections.locator(".new-secret code").first().textContent();
  await expect(connections.locator(".new-secret")).toContainText(`--scope user homebase`);
  await expect(connections.getByRole("button", { name: "Copy command" })).toBeVisible();

  const refused = await request.post("/hb/mcp", { headers: { authorization: "Bearer hb_api_wrong" }, data: {} });
  expect(refused.status()).toBe(401);
  const response = await request.post("/hb/mcp", {
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } },
  });
  expect(response.status()).toBe(200);
  await expect(row.locator(".connection-status")).toHaveText(/^Connected\. Last used/, { timeout: 8000 });

  await connections.getByRole("button", { name: "Done" }).click();
  await expect(connections.locator(".new-secret")).toHaveCount(0);
  await row.getByRole("button", { name: "New" }).click();
  await expect(connections.locator(".new-secret")).toBeVisible();
  await connections.getByRole("button", { name: "Done" }).click();
  const made = connections.locator(".trash-page-list li", { hasText: "Claude connector" });
  await expect(made.locator(".connection-status")).toHaveText(["Not used yet", /^Connected\. Last used/]);

  await page.clock.setFixedTime(Date.now() + 31 * 24 * 60 * 60 * 1000);
  await page.reload();
  await expect(row.locator(".connection-status")).toHaveText(/^Idle\. Last used/);
  for (let left = await made.count(); left > 0; left--) {
    await made.first().getByRole("button", { name: /^Revoke/ }).click();
    await made.first().getByRole("button", { name: /^Click again to revoke/ }).click();
    await expect(made).toHaveCount(left - 1);
  }
  await expect(row.locator(".connection-status")).toHaveText("Not connected");
});

test("a token made in Settings works for capture and the calendar, and stops when revoked", async ({ page, request }) => {
  const { info, column } = await taskTable(page);
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Settings", exact: true, level: 1 })).toBeVisible();
  const connections = page.getByRole("region", { name: "Connections" });
  await connections.locator("li", { hasText: "Quick capture" }).getByRole("button", { name: "New" }).click();
  const secret = await connections.locator(".new-secret code").first().textContent();
  expect(secret).toMatch(/^hb_capture_/);

  const response = await request.post("/hb/capture", { headers: { authorization: `Bearer ${secret}`, "x-homebase-build": "" }, data: { title: "Shared from a phone", url: "https://example.com/shared" } });
  expect(response.status()).toBe(200);
  await connections.getByRole("button", { name: "Done" }).click();
  await expect(connections.locator(".new-secret")).toHaveCount(0);

  await connections.locator("li", { hasText: "Calendar feed" }).getByRole("button", { name: "New" }).click();
  const feedAddress = await connections.locator(".new-secret code").first().textContent();
  expect(feedAddress).toMatch(/\/hb\/calendar\/hb_calendar_.+\.ics$/);
  await api(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "In the calendar", cells: { [column("Due date").id]: { start: "2030-01-15" } } });
  const feed = await request.get(new URL(feedAddress!).pathname);
  expect(await feed.text()).toContain("SUMMARY:In the calendar");

  const row = connections.locator(".trash-page-list li", { hasText: "Quick capture" }).first();
  await row.getByRole("button", { name: /^Revoke/ }).click();
  await row.getByRole("button", { name: /^Click again to revoke/ }).click();
  await expect(connections.locator(".trash-page-list")).not.toContainText("Quick capture");
  expect((await request.post("/hb/capture", { headers: { authorization: `Bearer ${secret}` }, data: { text: "Too late" } })).status()).toBe(401);
});

test("new pages and rows can start from a template", async ({ page }) => {
  const folderHost = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: `Template host ${unique()}` });
  const folder = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "Templates", parent_id: folderHost.id });
  const name = `Weekly review ${unique()}`;
  await api(page, "POST", "/hb/api/pages", { title: name, parent_id: folder.id });
  await page.goto("/");

  await page.getByRole("button", { name: "+ From a template" }).click();
  await page.getByRole("dialog", { name: "New page from a template" }).getByRole("button", { name: new RegExp(name) }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("");
  await expect(page.locator(".editor-body")).toBeVisible();

  const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: `Reviews ${unique()}` });
  await page.goto(`/p/${info.database.id}`);
  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "New row from a template…" }).click();
  await page.getByRole("dialog", { name: "New row from a template" }).getByRole("button", { name: new RegExp(name) }).click();
  await expect(page.locator(".row-properties")).toBeVisible();
  const { rows } = await api<{ rows: unknown[] }>(page, "GET", `/hb/api/databases/${info.database.id}/rows`);
  expect(rows).toHaveLength(1);
});

test("the sidebar can be grouped into sections, and anything left out stays under Pages", async ({ page }) => {
  const first = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: `Grouped ${unique()}` });
  const title = (await api<{ title: string }>(page, "GET", `/hb/api/pages/${first.id}`)).title;
  await page.goto("/settings");
  const section = page.getByRole("region", { name: "Sidebar sections" });
  await section.getByLabel("New section name").fill("Daily");
  await page.keyboard.press("Enter");
  await section.getByLabel(`Section for ${title}`).selectOption({ label: "Daily" });
  const sidebar = page.getByRole("navigation", { name: "Pages" });
  await expect(sidebar.getByRole("region", { name: "Daily" }).locator(".tree-title")).toHaveText(title);
  await page.reload();
  await expect(sidebar.getByRole("region", { name: "Daily" }).locator(".tree-title")).toHaveText(title);
  await expect(sidebar.getByRole("heading", { name: "Pages", exact: true })).toBeVisible();
  await page.goto("/settings");
  await section.getByRole("button", { name: "Remove the section Daily" }).click();
  await expect(sidebar.getByRole("region", { name: "Daily" })).toHaveCount(0);
  await expect(sidebar.locator(".tree-title", { hasText: title })).toBeVisible();
});

test("sidebar sections close, stay closed after a reload, and show where the open page is", async ({ page }) => {
  const title = `Closable ${unique()}`;
  const { id } = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title });
  await page.goto("/settings");
  const settings = page.getByRole("region", { name: "Sidebar sections" });
  await settings.getByLabel("New section name").fill("Work");
  await page.keyboard.press("Enter");
  await settings.getByLabel(`Section for ${title}`).selectOption({ label: "Work" });

  const sidebar = page.getByRole("navigation", { name: "Pages" });
  const work = sidebar.getByRole("region", { name: "Work" });
  const heading = work.getByRole("button", { name: "Work", exact: true });
  await expect(work.locator(".tree-title")).toHaveText(title);
  await heading.click();
  await expect(work.locator(".tree-title")).toHaveCount(0);
  await page.reload();
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(work.locator(".tree-title")).toHaveCount(0);

  await page.goto(`/p/${id}`);
  await expect(page.getByLabel("Page title")).toHaveValue(title);
  await expect(work.locator(".tree-title")).toHaveCount(0);
  await expect(work.locator(".sidebar-heading.current")).toBeVisible();

  await page.getByRole("button", { name: "Add to favorites" }).click();
  const favorites = sidebar.getByRole("region", { name: "Favorites" });
  await expect(favorites.getByRole("link", { name: title })).toBeVisible();
  await favorites.getByRole("button", { name: "Favorites", exact: true }).click();
  await expect(favorites.getByRole("link", { name: title })).toHaveCount(0);

  const others = sidebar.getByRole("region", { name: "Pages" });
  const firstOther = others.locator(".tree-title").first();
  await expect(firstOther).toBeVisible();
  await others.getByRole("button", { name: "Pages", exact: true }).click();
  await expect(others.locator(".tree-title")).toHaveCount(0);
  await others.getByRole("button", { name: "Pages", exact: true }).click();

  await heading.click();
  await expect(work.locator(".tree-row.current .tree-title")).toHaveText(title);
  await expect(work.locator(".sidebar-heading.current")).toHaveCount(0);

  await page.getByRole("button", { name: "Remove from favorites" }).click();
  await expect(favorites).toHaveCount(0);
  await page.goto("/settings");
  await settings.getByRole("button", { name: "Remove the section Work" }).click();
  await expect(work).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("tasks can be ticked off from their cards, and more than a few fit on a screen", async ({ page }) => {
    const { info, status, option, column } = await taskTable(page);
    const created = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: `Phone tasks ${unique()}` });
    const stage = await api<{ id: string; config: { options: { id: string; name: string }[] } }>(page, "POST", `/hb/api/databases/${created.database.id}/properties`, { name: "Status", type: "select", config: { options: [{ id: "n", name: "Next", color: "blue" }, { id: "d", name: "Done", color: "green" }] } });
    const area = await api<{ id: string }>(page, "POST", `/hb/api/databases/${created.database.id}/properties`, { name: "Area", type: "select", config: { options: [{ id: "a", name: "Home and Bike", color: "green" }] } });
    const effort = await api<{ id: string }>(page, "POST", `/hb/api/databases/${created.database.id}/properties`, { name: "Effort", type: "select", config: { options: [{ id: "q", name: "Quick", color: "green" }] } });
    const note = await api<{ id: string }>(page, "POST", `/hb/api/databases/${created.database.id}/properties`, { name: "Note", type: "text" });
    for (let index = 0; index < 8; index++) {
      await api(page, "POST", `/hb/api/databases/${created.database.id}/rows`, { title: `Phone task ${index}`, cells: { [stage.id]: "n", [area.id]: "a", [effort.id]: "q", [note.id]: "A note that runs on for a good long while, past the edge of the screen" } });
    }
    void info; void status; void option; void column;

    await page.goto(`/p/${created.database.id}`);
    const cards = page.locator(".list-row");
    await expect(cards).toHaveCount(8);
    const heights = await cards.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
    expect(Math.max(...heights)).toBeLessThan(110);
    const toolbarBottom = (await page.locator(".db-toolbar").boundingBox())!;
    const fit = await cards.evaluateAll((elements) => elements.filter((element) => element.getBoundingClientRect().bottom <= window.innerHeight).length);
    expect(fit, `from ${Math.round(toolbarBottom.y)}`).toBeGreaterThanOrEqual(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await cards.first().getByRole("button", { name: "Mark Phone task 0 done" }).click();
    await expect(page.locator(".undo-bar")).toContainText("Done: Phone task 0");
    await expect(cards.first().getByRole("img", { name: "Done" })).toBeVisible();
    await page.locator(".undo-bar").getByRole("button", { name: "Undo" }).click();
    await expect(cards.first().getByRole("button", { name: "Mark Phone task 0 done" })).toBeVisible();
  });
});
