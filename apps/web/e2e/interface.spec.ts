import { expect, test, type Page } from "@playwright/test";
import type { Editor, JSONContent } from "@tiptap/core";
import type { DatabaseInfo } from "../src/api";
import { signIn } from "./helpers";

const mod = process.platform === "darwin" ? "Meta" : "Control";

async function api<T = unknown>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const response = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
      return (await response.json()) as T;
    },
    { method, path, body },
  );
}

const newPage = (page: Page, title: string, parent_id?: string) => api<{ id: string }>(page, "POST", "/hb/api/pages", { title, parent_id });

async function start(page: Page) {
  await signIn(page);
  await page.waitForLoadState("networkidle");
}

const synced =(page: Page) => expect(page.locator(".sync-status")).toHaveText("Synced");

async function setBody(page: Page, content: JSONContent[]) {
  await synced(page);
  await page.locator(".editor-body").evaluate((element, content) => {
    (element as HTMLElement & { editor: Editor }).editor.commands.setContent({ type: "doc", content });
  }, content);
  await synced(page);
}

const bodyJSON = (page: Page) => page.locator(".editor-body").evaluate((element) => (element as HTMLElement & { editor: Editor }).editor.getJSON());

async function inlinePage(page: Page) {
  const parent = await newPage(page, "Inline host");
  const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Inline tasks", parent_id: parent.id });
  await api(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "Inline task" });
  await page.goto(`/p/${parent.id}`);
  await setBody(page, [{ type: "pageRef", attrs: { pageId: info.database.id, viewId: info.views[0]!.id } }]);
  await expect(page.locator(".database-block .db-table tbody tr, .database-block .list-row")).toHaveCount(1);
  return { parent, info };
}

test("the inline slash item creates a live database with editable cells, new rows and links to the full database", async ({ page, browser, context }) => {
  await start(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  const parent = await newPage(page, "Inline slash");
  await page.goto(`/p/${parent.id}`);
  await expect(page.getByRole("status")).toHaveText("Synced");
  await page.locator(".editor-body").click();
  await page.keyboard.type("/inline database");
  await expect(page.getByRole("option", { name: /Inline database/ })).toBeVisible();
  const response = page.waitForResponse((response) => response.url().endsWith("/hb/api/databases") && response.request().method() === "POST");
  await page.keyboard.press("Enter");
  const info = await (await response).json() as DatabaseInfo;
  expect(info.database.parent_id).toBe(parent.id);
  const block = page.locator(".database-block");
  await expect(block.locator(".inline-view-name")).toBeVisible();
  await expect(page.locator(".subpage-chip")).toHaveCount(0);
  await expect(block).toHaveAttribute("contenteditable", "false");
  await expect(block.getByRole("tab")).toHaveCount(0);
  const before = await bodyJSON(page);

  await block.getByRole("button", { name: "New", exact: true }).click();
  await expect(block.locator("tbody tr")).toHaveCount(1);
  await block.getByRole("button", { name: "Edit Name", exact: true }).click();
  await page.getByRole("dialog").getByRole("textbox", { name: "Name", exact: true }).fill("/heading 1 stays in the cell");
  await page.getByRole("dialog").getByRole("textbox", { name: "Name", exact: true }).press("Enter");
  await expect(block.locator("tbody tr")).toContainText(/heading 1 stays in the cell/);
  await expect(page.getByRole("listbox", { name: "Insert block" })).toHaveCount(0);
  expect(await bodyJSON(page)).toEqual(before);
  await expect.poll(async () => (await api<{ id: string }[]>(page, "GET", `/hb/api/pages/${info.database.id}/backlinks`)).length, { timeout: 10_000 }).toBe(1);

  // A clean profile has no IndexedDB body, so the server must supply the inline reference.
  const clean = await browser.newContext({ storageState: await context.storageState() });
  const reloaded = await clean.newPage();
  await reloaded.goto(`/p/${parent.id}`);
  await expect(reloaded.locator(".database-block tbody tr")).toContainText(/heading 1 stays in the cell/);
  await clean.close();
  await page.reload();
  await expect(block.locator("tbody tr")).toContainText(/heading 1 stays in the cell/);
  await expect(page.locator(".subpage-chip")).toHaveCount(0);

  await block.locator(".inline-view-name").click();
  await expect(page).toHaveURL(`/p/${info.database.id}`);
  await expect(page.getByRole("tab", { name: info.views[0]!.name, exact: true })).toBeVisible();
  await page.goto(`/p/${parent.id}`);
  await block.locator(".title-cell").hover();
  await block.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("/heading 1 stays in the cell");
  expect(errors).toEqual([]);
});

test("four inline sections lock their saved filters and never read or write the remembered view", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Four task sections");
  const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Section tasks", parent_id: parent.id });
  const sections = ["Today", "Next", "Later", "Done"];
  const views: string[] = [];
  for (const [index, name] of sections.entries()) {
    const view = index === 0 ? info.views[0]! : await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/views`, { type: "table", name });
    await api(page, "PATCH", `/hb/api/views/${view.id}`, { name, config: { filter: { op: "and", rules: [{ propertyId: info.properties[0]!.id, operator: "is", value: name }] } } });
    await api(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: name });
    views.push(view.id);
  }
  await page.evaluate(({ id, viewId }) => localStorage.setItem(`homebase.view.${id}`, viewId), { id: info.database.id, viewId: views[3]! });
  await page.addInitScript(() => {
    const calls: string[] = [];
    (window as Window & { viewStorageCalls?: string[] }).viewStorageCalls = calls;
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith("homebase.view.")) calls.push(`getItem:${key}`);
      return get.call(this, key);
    };
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("homebase.view.")) calls.push(`setItem:${key}`);
      set.call(this, key, value);
    };
  });
  await page.goto(`/p/${parent.id}`);
  await setBody(page, sections.flatMap((name, index) => [
    { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: name }] },
    { type: "pageRef", attrs: { pageId: info.database.id, viewId: views[index]! } },
  ]));
  await expect(page.locator(".database-block")).toHaveCount(4);
  for (const [index, name] of sections.entries()) {
    const block = page.locator(".database-block").nth(index);
    await expect(block.locator("tbody tr")).toHaveCount(1);
    await expect(block.locator("tbody tr")).toContainText(name);
    await expect(block.locator(".db-toolbar button")).toHaveText(["Filter 1", "Sort", "Properties", "New"]);
    await expect(block.locator(".inline-view-name")).toBeVisible();
  }
  await expect(page.getByRole("tab")).toHaveCount(0);
  expect(await page.evaluate(() => (window as Window & { viewStorageCalls?: string[] }).viewStorageCalls)).toEqual([]);
  await page.locator(".database-block").first().locator(".inline-view-name").click();
  await expect(page.getByRole("tab", { name: "Done", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("Enter in a title keeps an initial inline database and adds a paragraph above it", async ({ page }) => {
  await start(page);
  await inlinePage(page);
  await page.getByLabel("Page title").press("Enter");
  await page.keyboard.type("Notes above the database");
  await expect(page.locator(".editor-body > p").first()).toHaveText("Notes above the database");
  await expect(page.locator(".database-block tbody tr")).toContainText("Inline task");
});

test("a removed inline view says so, including after reload, and links to its database", async ({ page }) => {
  await start(page);
  const { info } = await inlinePage(page);
  await api(page, "POST", `/hb/api/databases/${info.database.id}/views`, { type: "table", name: "Surviving view" });
  await api(page, "DELETE", `/hb/api/views/${info.views[0]!.id}`);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".database-block")).toContainText("This view was removed.");
  await expect(page.locator(".database-block .db-table")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".database-block")).toContainText("This view was removed.");
  await page.getByRole("link", { name: "Open database", exact: true }).click();
  await expect(page).toHaveURL(`/p/${info.database.id}`);
  await expect(page.getByRole("tab", { name: "Surviving view" })).toBeVisible();
});

test("the Database slash item still inserts a card without a view id", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Database card host");
  await page.goto(`/p/${parent.id}`);
  await expect(page.getByRole("status")).toHaveText("Synced");
  await page.locator(".editor-body").click();
  await page.keyboard.type("/database");
  await page.keyboard.press("Enter");
  await expect(page.locator(".page-ref")).toHaveCount(1);
  await expect(page.locator(".database-block")).toHaveCount(0);
  expect((await bodyJSON(page)).content?.find((node) => node.type === "pageRef")?.attrs?.viewId).toBeNull();
  await expect(page.locator(".subpage-chip")).toHaveCount(0);
  await page.locator(".page-ref").click();
  await expect(page.locator(".db-toolbar")).toBeVisible();
});

test("inline page references keep their view ids when copied as HTML and pasted", async ({ page }) => {
  await start(page);
  const { info } = await inlinePage(page);
  const html = await page.locator(".editor-body").evaluate((element) => (element as HTMLElement & { editor: Editor }).editor.getHTML());
  expect(html).toContain(`data-view-id="${info.views[0]!.id}"`);
  await setBody(page, [{ type: "paragraph" }]);
  await page.locator(".editor-body").click();
  await page.locator(".editor-body").evaluate((element, html) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/html", html);
    element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  }, html);
  await expect(page.locator(".database-block tbody tr")).toContainText("Inline task");
  expect((await bodyJSON(page)).content?.find((node) => node.type === "pageRef")?.attrs).toEqual({ pageId: info.database.id, viewId: info.views[0]!.id });
});

test("an inline page goes quiet after syncing and re-rendering editor and database menus", async ({ page }) => {
  await start(page);
  await inlinePage(page);
  await page.getByLabel("Page title").press("Enter");
  await page.keyboard.type("/tab");
  await page.keyboard.press("Escape");
  for (let index = 0; index < 4; index++) await page.keyboard.press("Backspace");
  await page.locator(".database-block").getByRole("button", { name: "Filter", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("status")).toHaveText("Synced");
  await page.waitForTimeout(500);
  const writes = await page.locator(".editor-body").evaluate(async (element) => {
    const doc = (element as HTMLElement & { editor: Editor }).editor.extensionManager.extensions.find((extension) => extension.name === "collaboration")!.options.document as {
      on: (event: string, listener: () => void) => void;
      off: (event: string, listener: () => void) => void;
    };
    let count = 0;
    const updated = () => { count++; };
    doc.on("update", updated);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    doc.off("update", updated);
    return count;
  });
  expect(writes).toBe(0);
});

test("wide inline tables scroll inside their block and fit the page in dark mode", async ({ page }, testInfo) => {
  await start(page);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.emulateMedia({ colorScheme: "dark" });
  const { info } = await inlinePage(page);
  for (let index = 0; index < 7; index++) await api(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: `Detail ${index}`, type: "text" });
  await page.reload();
  await expect(page.locator(".database-block th")).toHaveCount(10);
  expect(await page.locator(".page-content").evaluate((element) => element.getBoundingClientRect().width)).toBe(1100);
  const scroll = page.locator(".database-block .table-scroll");
  expect(await scroll.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await scroll.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  expect(await scroll.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1600);
  expect(await page.locator(".page").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.locator(".database-block").evaluate((element) => getComputedStyle(element).color)).toBe("rgb(235, 232, 223)");
  expect(await page.locator(".database-block th").first().evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe("0px");
  await page.screenshot({ path: testInfo.outputPath("inline-dark-desktop.png") });
  await page.setViewportSize({ width: 1024, height: 768 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
  expect(await page.locator(".page").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test("a long title wraps instead of being cut off, and stays one paragraph", async ({ page }) => {
  await start(page);
  const { id } = await newPage(page, "A title long enough that it has to wrap onto a second line, and possibly a third one as well");
  await page.goto(`/p/${id}`);
  const title = page.getByLabel("Page title");
  await expect(title).toBeVisible();
  const box = await title.evaluate((element: HTMLTextAreaElement) => ({ height: element.clientHeight, scroll: element.scrollHeight }));
  expect(box.height).toBeGreaterThan(70);
  expect(box.scroll).toBeLessThanOrEqual(box.height);

  await title.fill("One\nline");
  await expect(title).toHaveValue("One line");
  await title.press("Enter");
  await expect(title).toHaveValue("One line");
  await expect(page.locator(".editor-body")).toBeFocused();
});

test("the sidebar opens to the current page, and collapsing by hand sticks", async ({ page }) => {
  await start(page);
  const top = await newPage(page, "Reveal top");
  const middle = await newPage(page, "Reveal middle", top.id);
  const leaf = await newPage(page, "Reveal leaf", middle.id);
  await page.goto(`/p/${leaf.id}`);

  const current = page.locator(".tree-row.current");
  await expect(current).toHaveText(/Reveal leaf/);
  await expect(current).toBeInViewport();

  await page.locator(".tree-row", { hasText: "Reveal top" }).getByRole("button", { name: "Collapse" }).click();
  await expect(page.locator(".tree-row", { hasText: "Reveal leaf" })).toHaveCount(0);
  await page.getByLabel("Page title").fill("Reveal leaf renamed");
  await page.waitForTimeout(500);
  await expect(page.locator(".tree-row", { hasText: "Reveal leaf" })).toHaveCount(0);
});

test("a row highlights its database in the sidebar, and its path stays right after the database moves", async ({ page }) => {
  await start(page);
  const { database } = await api<{ database: { id: string } }>(page, "POST", "/hb/api/databases", { title: "Highlight base" });
  const { row } = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${database.id}/rows`, { title: "A row" });
  const destination = await newPage(page, "Highlight destination");
  // Earlier tests leave a long sidebar, and a drag can't scroll it to reach its target.
  await page.setViewportSize({ width: 1280, height: 5000 });
  await page.goto(`/p/${row.id}`);
  await expect(page.locator(".tree-row.current")).toHaveText(/Highlight base/);

  await page.locator(".tree-row", { hasText: "Highlight base" }).dragTo(page.locator(".tree-row", { hasText: "Highlight destination" }));
  await expect(page.getByLabel("Page location").getByRole("link", { name: "Highlight destination" })).toBeVisible();
  await expect(page.locator(".tree-row.current")).toHaveText(/Highlight base/);
  expect(destination.id).toBeTruthy();
});

test("search results say where each page lives", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Whereabouts parent");
  await newPage(page, "Findme unusual", parent.id);
  await page.getByLabel("Search pages").fill("findme");
  const result = page.locator(".search-results li", { hasText: "Findme unusual" });
  await expect(result.locator(".result-path")).toHaveText("Whereabouts parent");
});

test("rules inside a nested filter group can be read, changed and removed", async ({ page }) => {
  await start(page);
  const { database, views, properties } = await api<{ database: { id: string }; views: { id: string }[]; properties: { id: string }[] }>(page, "POST", "/hb/api/databases", { title: "Nested filters" });
  const titleId = properties[0]!.id;
  await api(page, "POST", `/hb/api/databases/${database.id}/rows`, { title: "apple" });
  await api(page, "POST", `/hb/api/databases/${database.id}/rows`, { title: "pear" });
  await api(page, "PATCH", `/hb/api/views/${views[0]!.id}`, {
    config: { filter: { op: "and", rules: [{ op: "or", rules: [{ propertyId: titleId, operator: "contains", value: "apple" }, { propertyId: titleId, operator: "contains", value: "kiwi" }] }] } },
  });
  await page.goto(`/p/${database.id}`);
  await expect(page.locator(".db-table tbody tr")).toHaveCount(1);
  await page.getByRole("button", { name: "Filter 2" }).click();

  const nested = page.getByRole("group", { name: "Rules matched together" });
  await expect(nested.getByLabel("Filter condition")).toHaveCount(2);
  await expect(page.getByText(/nested group of/)).toHaveCount(0);

  await nested.getByLabel("Value for Name").first().fill("pear");
  await expect(page.locator(".db-table tbody tr")).toContainText(/pear/);

  await nested.getByRole("button", { name: "Remove filter" }).first().click();
  await nested.getByRole("button", { name: "Remove filter" }).first().click();
  await expect(nested).toHaveCount(0);
  await expect(page.locator(".db-table tbody tr")).toHaveCount(2);
});

test("only pages with sub-pages show an arrow", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Arrow parent");
  await newPage(page, "Arrow child", parent.id);
  await page.reload();
  await expect(page.locator(".tree-row", { hasText: "Arrow parent" }).getByRole("button", { name: "Expand" })).toBeVisible();
  const lonely = await newPage(page, "Arrow lonely");
  await page.reload();
  await expect(page.locator(".tree-row", { hasText: "Arrow lonely" })).toBeVisible();
  await expect(page.locator(".tree-row", { hasText: "Arrow lonely" }).getByRole("button", { name: /Expand|Collapse/ })).toHaveCount(0);
  expect(lonely.id).toBeTruthy();
});

test("a page that starts with a card doesn't open looking selected", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Card first");
  await page.goto(`/p/${parent.id}`);
  const body = page.locator(".editor-body");
  await body.click();
  await page.keyboard.type("/page");
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body .page-ref")).toHaveCount(1);
  await expect(page.getByLabel("Page title")).toHaveValue("Card first");
  await page.waitForTimeout(2500);
  await page.reload();
  await expect(page.locator(".editor-body .page-ref")).toHaveCount(1);
  await page.waitForTimeout(300);
  const ring = await page.locator(".editor-body > *").first().evaluate((element) => getComputedStyle(element).outlineStyle);
  expect(ring).toBe("none");
});

test("pressing Enter in the title of a page that starts with a card keeps the card", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Card kept");
  await page.goto(`/p/${parent.id}`);
  await page.locator(".editor-body").click();
  await page.keyboard.type("/page");
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body .page-ref")).toHaveCount(1);
  await page.getByLabel("Page title").click();
  await page.getByLabel("Page title").press("Enter");
  await page.keyboard.type("Typed above");
  await expect(page.locator(".editor-body > p").first()).toHaveText("Typed above");
  await expect(page.locator(".editor-body .page-ref")).toHaveCount(1);
});

test("a new row fills in what its view filters on, so it stays in the section that made it", async ({ page }) => {
  await start(page);
  const { database, views } = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Seeded rows" });
  const priority = await api<{ id: string; config: { options: { id: string; name: string }[] } }>(page, "POST", `/hb/api/databases/${database.id}/properties`, { name: "Priority", type: "select", config: { options: [{ id: "high", name: "High" }, { id: "low", name: "Low" }] } });
  const focus = await api<{ id: string }>(page, "POST", `/hb/api/databases/${database.id}/properties`, { name: "Focus", type: "checkbox" });
  const kind = await api<{ id: string }>(page, "POST", `/hb/api/databases/${database.id}/properties`, { name: "Kind", type: "text" });
  await api(page, "PATCH", `/hb/api/views/${views[0]!.id}`, {
    config: { filter: { op: "and", rules: [{ op: "and", rules: [{ propertyId: focus.id, operator: "is", value: true }] }, { propertyId: priority.id, operator: "is", value: "high" }, { propertyId: kind.id, operator: "contains", value: "Bike" }, { propertyId: priority.id, operator: "is_not", value: "low" }] } },
  });
  await page.goto(`/p/${database.id}`);
  await expect(page.locator(".db-table tbody tr")).toHaveCount(0);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.locator(".db-table tbody tr")).toHaveCount(1);
  await expect(page.locator(".db-table tbody tr")).toContainText("High");
  await expect(page.locator(".db-table tbody tr")).toContainText("Bike");
});

test("views that don't fit go into a menu, keeping the open one showing, and same-named views can be told apart", async ({ page }) => {
  await start(page);
  const { database, views } = await api<{ database: { id: string }; views: { id: string }[] }>(page, "POST", "/hb/api/databases", { title: "Many views" });
  await api(page, "PATCH", `/hb/api/views/${views[0]!.id}`, { name: "Quick wins" });
  await api(page, "POST", `/hb/api/databases/${database.id}/views`, { type: "list", name: "Quick wins" });
  for (let n = 0; n < 14; n++) await api(page, "POST", `/hb/api/databases/${database.id}/views`, { type: "table", name: `A long view name ${n}` });
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto(`/p/${database.id}`);

  await expect(page.getByRole("tab", { name: "Quick wins (table)" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Quick wins (list)" })).toBeVisible();

  const tabs = page.locator(".view-tabs-row");
  const toolbarHeight = await page.locator(".db-toolbar").evaluate((element) => element.getBoundingClientRect().height);
  expect(toolbarHeight).toBeLessThan(60);
  const shown = await tabs.getByRole("tab").count();
  expect(shown).toBeLessThan(16);

  await page.getByRole("button", { name: `${16 - shown} more` }).click();
  await page.getByRole("button", { name: "A long view name 13" }).click();
  await expect(page.getByRole("tab", { name: "A long view name 13" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Quick wins (table)" })).toBeVisible();

  // A much longer name still fits beside the options instead of running under them.
  await api(page, "POST", `/hb/api/databases/${database.id}/views`, { type: "table", name: "An extremely long view name that goes on and on and on and on and on for quite some time" });
  await page.reload();
  await page.getByRole("button", { name: /^\d+ more$/ }).click();
  await page.getByRole("button", { name: /^An extremely long/ }).click();
  await expect(page.getByRole("tab", { name: /^An extremely long/ })).toHaveAttribute("aria-selected", "true");
  const tabsEnd = await page.locator(".view-tabs").evaluate((element) => element.getBoundingClientRect().right);
  const actionsStart = await page.locator(".db-actions").evaluate((element) => element.getBoundingClientRect().left);
  expect(tabsEnd).toBeLessThanOrEqual(actionsStart);
  const lastTab = await page.locator(".view-tabs > button").last().evaluate((element) => element.getBoundingClientRect().right);
  expect(lastTab).toBeLessThanOrEqual(actionsStart);
});

test("home shows favorites and recent pages, and starring a page adds it to the sidebar", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Home parent");
  const { id } = await newPage(page, "Home favorite", parent.id);
  await page.goto(`/p/${id}`);
  await expect(page.getByLabel("Page title")).toHaveValue("Home favorite");
  await page.getByRole("button", { name: "Add to favorites" }).click();
  await expect(page.getByRole("button", { name: "Remove from favorites" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("region", { name: "Favorites" }).getByRole("link", { name: "Home favorite" })).toBeVisible();

  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Today", exact: true, level: 1 })).toBeVisible();
  const favorites = page.locator("main").getByRole("region", { name: "Favorites" });
  await expect(favorites.getByRole("link", { name: /Home favorite/ })).toContainText("Home parent");
  await expect(page.locator("main").getByRole("region", { name: "Recent" }).getByRole("link", { name: /Home favorite/ })).toBeVisible();

  await favorites.getByRole("link", { name: /Home favorite/ }).click();
  await page.getByRole("button", { name: "Remove from favorites" }).click();
  await expect(page.getByRole("region", { name: "Favorites" })).toHaveCount(0);
});

test("keyboard shortcuts find pages, make pages, hide the sidebar and list themselves", async ({ page }) => {
  await start(page);
  await newPage(page, "Keyboard target");
  await page.reload();
  await expect(page.locator(".tree-row", { hasText: "Keyboard target" })).toBeVisible();

  await page.keyboard.press(`${mod}+k`);
  const find = page.getByRole("dialog", { name: "Quick find" });
  await expect(find.getByLabel("Find a page")).toBeFocused();
  await page.keyboard.type("keyboard tar");
  await expect(find.getByRole("option", { name: /Keyboard target/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(find).toHaveCount(0);
  await expect(page.getByLabel("Page title")).toHaveValue("Keyboard target");

  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByRole("dialog", { name: "Quick find" }).getByRole("option", { name: /Keyboard target/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Quick find" })).toHaveCount(0);

  // Tab stays inside a dialog, Enter never opens a result for the previous search, and closing puts focus back.
  await page.getByLabel("Page title").focus();
  await page.keyboard.press(`${mod}+k`);
  const open = page.getByRole("dialog", { name: "Quick find" });
  await page.keyboard.type("keyboard target");
  await expect(open.getByRole("option", { name: /Keyboard target/ })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(open.getByLabel("Find a page")).toBeFocused();
  await page.route("**/hb/api/search*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  });
  await open.getByLabel("Find a page").fill("nothing matches this at all");
  await page.keyboard.press("Enter");
  await expect(open).toBeVisible();
  await page.unroute("**/hb/api/search*");
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Page title")).toBeFocused();

  await page.keyboard.press(`${mod}+\\`);
  await expect(page.locator("nav.sidebar")).toBeHidden();
  await page.getByRole("button", { name: "Toggle page list" }).click();
  await expect(page.locator("nav.sidebar")).toBeVisible();

  await page.keyboard.press(`${mod}+/`);
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveCount(0);

  const before = page.url();
  await page.keyboard.press(`${mod}+Alt+n`);
  await expect(page.getByLabel("Page title")).toHaveValue("");
  expect(page.url()).not.toBe(before);
});

test("the page menu duplicates, moves and trashes, and icons and covers show on the page", async ({ page }) => {
  await start(page);
  const destination = await newPage(page, "Menu destination");
  const source = await newPage(page, "Menu source");
  await newPage(page, "Menu child", source.id);
  await page.goto(`/p/${source.id}`);
  await expect(page.getByLabel("Page title")).toHaveValue("Menu source");

  await page.getByRole("button", { name: "Add icon" }).click({ force: true });
  await page.getByRole("button", { name: "Use 🚲" }).click();
  await expect(page.getByRole("button", { name: "Change icon" })).toHaveText("🚲");
  await expect(page.locator(".tree-row", { hasText: "Menu source" })).toContainText("🚲");

  await page.getByRole("button", { name: "Add cover" }).click({ force: true });
  await page.getByRole("button", { name: "Use the sea cover" }).click();
  await expect(page.locator(".page-cover-art")).toHaveClass(/cover-gradient-sea/);
  await page.reload();
  await expect(page.locator(".page-cover-art")).toHaveClass(/cover-gradient-sea/);

  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Duplicate" }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("Menu source (copy)");
  await expect(page.locator(".subpage-chip", { hasText: "Menu child" })).toBeVisible();

  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Move to…" }).click();
  const move = page.getByRole("dialog", { name: /^Move/ });
  await move.getByLabel("Find a page to move into").fill("menu");
  await expect(move.getByRole("button", { name: /Menu child/ })).toHaveCount(1);
  await move.getByRole("button", { name: /Menu destination/ }).click();
  await expect(page.getByLabel("Page location").getByRole("link", { name: "Menu destination" })).toBeVisible();
  expect(destination.id).toBeTruthy();

  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Move to trash" }).click();
  await expect(page.getByRole("heading", { name: "Today", exact: true, level: 1 })).toBeVisible();
});

test("icons and covers can also be set from the page menu", async ({ page }) => {
  await start(page);
  const { id } = await newPage(page, "Menu icon");
  await page.goto(`/p/${id}`);
  await page.getByRole("button", { name: "Page options" }).click();
  await page.getByRole("button", { name: "Add icon" }).last().click();
  await page.getByRole("button", { name: "Use 🌱" }).click();
  await expect(page.getByRole("button", { name: "Change icon" })).toHaveText("🌱");
  await page.getByRole("button", { name: "Page options" }).click();
  await page.locator(".popover").getByRole("button", { name: "Add cover" }).click();
  await page.getByRole("button", { name: "Use the dusk cover" }).click();
  await expect(page.locator(".page-cover-art")).toHaveClass(/cover-gradient-dusk/);
});

test("sub-pages without a card in the body show under the title, without flashing ones that have one", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Chips parent");
  await newPage(page, "Chips loose child", parent.id);
  await page.goto(`/p/${parent.id}`);
  const chips = page.getByRole("navigation", { name: "Sub-pages" });
  await expect(chips.getByRole("link", { name: /Chips loose child/ })).toBeVisible();

  await page.locator(".editor-body").click();
  await page.keyboard.type("/page");
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body .page-ref")).toHaveCount(1);
  await expect(chips.getByRole("link")).toHaveCount(1);
  await page.waitForTimeout(600);
  await expect(chips.getByRole("link")).toHaveCount(1);

  await chips.getByRole("link", { name: /Chips loose child/ }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("Chips loose child");
});

test("the trash is a page you can search, showing counts, and restoring brings pages back", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Trash search parent");
  await newPage(page, "Trash search child", parent.id);
  const other = await newPage(page, "Trash other");
  await api(page, "POST", `/hb/api/pages/${parent.id}/trash`);
  await api(page, "POST", `/hb/api/pages/${other.id}/trash`);
  await page.reload();

  await page.getByRole("button", { name: "Trash", exact: true }).click();
  await expect(page).toHaveURL(/\/trash$/);
  const list = page.locator(".trash-page-list");
  await expect(list.locator("li", { hasText: "Trash search parent" })).toContainText("2 pages");

  await page.getByLabel("Search the trash").fill("other");
  await expect(list.locator("li")).toHaveCount(1);
  await expect(list.locator("li")).toContainText("Trash other");
  await page.getByLabel("Search the trash").fill("");

  await page.getByRole("button", { name: "Restore Trash search parent" }).click();
  await expect(list.locator("li", { hasText: "Trash search parent" })).toHaveCount(0);
  await expect(page.locator(".tree-row", { hasText: "Trash search parent" })).toBeVisible();

  await page.reload();
  await expect(page.locator(".trash-page-list li", { hasText: "Trash other" })).toBeVisible();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });

  test("inline tables show cards with a locked view and 44px toolbar targets", async ({ page }, testInfo) => {
    await start(page);
    const { info } = await inlinePage(page);
    const block = page.locator(".database-block");
    await expect(block.locator(".db-table")).toHaveCount(0);
    await expect(block.locator(".list-row .card-title")).toHaveText("Inline task");
    await expect(block.getByRole("tab")).toHaveCount(0);
    await expect(block.getByRole("button", { name: /^View:|Layout|More view options/ })).toHaveCount(0);
    await expect(block.locator(".db-toolbar button")).toHaveText(["Filter", "Sort", "Properties", "New"]);
    const small = await block.locator(".db-toolbar button, .db-toolbar a").evaluateAll((elements) => elements
      .map((element) => ({ text: element.textContent, box: element.getBoundingClientRect() }))
      .filter(({ box }) => box.width < 44 || box.height < 44)
      .map(({ text }) => text));
    expect(small).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    expect(await block.locator(".db-toolbar").evaluate((element) => element.getBoundingClientRect().height)).toBeLessThan(60);
    await page.screenshot({ path: testInfo.outputPath("inline-phone.png") });
    await block.getByRole("button", { name: "Properties", exact: true }).click();
    await expect(page.locator(".popover .property-row")).toHaveCount(info.properties.length);
    await page.keyboard.press("Escape");
    await block.getByRole("button", { name: "Inline task", exact: true }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Inline task");
  });

  async function database(page: Page) {
    const { database, views, properties } = await api<{ database: { id: string }; views: { id: string }[]; properties: { id: string }[] }>(page, "POST", "/hb/api/databases", { title: "Phone base" });
    const status = await api<{ id: string }>(page, "POST", `/hb/api/databases/${database.id}/properties`, { name: "Note", type: "text" });
    await api(page, "POST", `/hb/api/databases/${database.id}/rows`, { title: "A task with a fairly long title on a small screen", cells: { [status.id]: "Details" } });
    for (const name of ["Second view", "Third view", "Fourth view"]) await api(page, "POST", `/hb/api/databases/${database.id}/views`, { type: "table", name });
    return { database, views, properties };
  }

  test("tables become cards, with no Open button covering the title", async ({ page }) => {
    await start(page);
    const { database: base } = await database(page);
    await page.goto(`/p/${base.id}`);
    await expect(page.locator(".db-table")).toHaveCount(0);
    const card = page.locator(".list-row").first();
    await expect(card).toContainText("Details");
    await expect(page.locator(".open-row")).toHaveCount(0);
    await card.locator(".card-title").click();
    await expect(page.getByLabel("Page title")).toHaveValue(/A task with/);
  });

  test("views and options sit on one row, so rows start high on the screen", async ({ page }) => {
    await start(page);
    const { database: base } = await database(page);
    await page.goto(`/p/${base.id}`);
    await expect(page.locator(".list-row").first()).toBeVisible();
    const top = await page.locator(".list-row").first().evaluate((element) => element.getBoundingClientRect().top);
    expect(top).toBeLessThan(812 / 3);
    const toolbar = await page.locator(".db-toolbar").evaluate((element) => element.getBoundingClientRect().height);
    expect(toolbar).toBeLessThan(60);

    await page.getByRole("button", { name: /^View:/ }).click();
    await page.getByRole("button", { name: "Third view" }).click();
    await expect(page.getByRole("button", { name: "View: Third view" })).toBeVisible();

    await page.getByRole("button", { name: "More view options" }).click();
    await page.getByRole("button", { name: "Properties" }).click();
    await expect(page.locator(".popover .property-row").first()).toBeVisible();
    const box = await page.locator(".popover").boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(375);
  });

  test("emoji in the icon picker are big enough to tap", async ({ page }) => {
    await start(page);
    const { id } = await newPage(page, "Phone icon");
    await page.goto(`/p/${id}`);
    await page.getByRole("button", { name: "Page options" }).click();
    await page.getByRole("button", { name: "Add icon" }).click();
    const smallest = await page.locator(".emoji-grid button").evaluateAll((buttons) => Math.min(...buttons.map((button) => Math.min(button.getBoundingClientRect().width, button.getBoundingClientRect().height))));
    expect(smallest).toBeGreaterThanOrEqual(44);
  });

  test("a closed drawer can't be reached with the keyboard, and cards name their values", async ({ page }) => {
    await start(page);
    const { database: base } = await database(page);
    await page.goto(`/p/${base.id}`);
    await expect(page.locator("nav.sidebar")).toBeHidden();
    await expect(page.locator(".list-row .card-property-name").first()).toHaveText("Note");
  });

  test("everything you tap is at least 44px, and nothing scrolls sideways", async ({ page }) => {
    await start(page);
    const { database: base } = await database(page);
    const check = async (selector: string) => {
      const small = await page.locator(selector).evaluateAll((elements) =>
        elements
          .filter((element) => element.getClientRects().length > 0)
          .map((element) => ({ label: element.getAttribute("aria-label") ?? element.textContent ?? "", box: element.getBoundingClientRect() }))
          .filter(({ box }) => box.height < 44 || box.width < 44)
          .map(({ label, box }) => `${label.trim().slice(0, 24)} ${Math.round(box.width)}x${Math.round(box.height)}`),
      );
      expect(small).toEqual([]);
    };

    await page.goto(`/p/${base.id}`);
    await expect(page.locator(".list-row").first()).toBeVisible();
    await check(".page-bar button, .db-toolbar button");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

    await page.getByRole("button", { name: "Toggle page list" }).click();
    await check(".tree-row button, .sidebar-footer button");
    await expect(page.getByRole("button", { name: /to trash/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Trash", exact: true })).toBeVisible();
    await page.locator(".sidebar-scrim").click({ position: { x: 360, y: 400 } });

    await page.getByRole("button", { name: "Page options" }).click();
    await check(".popover button");
    await expect(page.getByRole("button", { name: "Move to trash" })).toBeVisible();
  });

  test("home and the trash fit the screen", async ({ page }) => {
    await start(page);
    const { id } = await newPage(page, "Phone recent");
    await api(page, "POST", `/hb/api/pages/${id}/visit`);
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Today", exact: true, level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.goto("/trash");
    await expect(page.getByRole("heading", { name: "Trash", level: 1 })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});

test("cutting and pasting a file or video block keeps its link", async ({ page }) => {
  await start(page);
  const parent = await newPage(page, "Paste host");
  await page.goto(`/p/${parent.id}`);
  const url = `/hb/api/files/${"a".repeat(64)}`;
  await setBody(page, [
    { type: "attachment", attrs: { url, name: "report.pdf", mime: "application/pdf", size: 2048 } },
    { type: "attachment", attrs: { url, name: "clip.mp4", mime: "video/mp4", size: 4096 } },
    { type: "paragraph" },
  ]);
  const roundTrip = await page.locator(".editor-body").evaluate((element) => {
    const { editor } = element as HTMLElement & { editor: Editor };
    const { dom } = editor.view.serializeForClipboard(editor.state.doc.slice(0, editor.state.doc.content.size - 2));
    const html = dom.innerHTML;
    editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
    editor.view.pasteHTML(html);
    return editor.getJSON();
  });
  const pasted = (roundTrip.content ?? []).filter((node) => node.type === "attachment").map((node) => node.attrs);
  expect(pasted).toEqual([
    { url, name: "report.pdf", mime: "application/pdf", size: 2048 },
    { url, name: "clip.mp4", mime: "video/mp4", size: 4096 },
  ]);
  await expect(page.locator(".block-invalid")).toHaveCount(0);
});

test("restoring a version in the history panel brings back a row's title and overwritten cell", async ({ page }) => {
  await start(page);
  const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Versions" });
  const notes = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: "Notes", type: "text" });
  const row = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "Old title", cells: { [notes.id]: "old note" } });
  await api(page, "PATCH", `/hb/api/rows/${row.row.id}/cells/${notes.id}`, { value: "new note" });
  await api(page, "PATCH", `/hb/api/pages/${row.row.id}`, { title: "New title" });

  await page.goto(`/p/${row.row.id}`);
  await expect(page.getByLabel("Page title")).toHaveValue("New title");
  await expect(page.locator(".row-properties")).toContainText("new note");
  await page.getByRole("button", { name: "History" }).click();
  await page.locator(".history").getByRole("button", { name: "Restore" }).first().click();
  await expect(page.getByLabel("Page title")).toHaveValue("Old title");
  await expect(page.locator(".row-properties")).toContainText("old note");
});

async function task(page: Page) {
  const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Opening" });
  const { row } = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "A row that takes a while" });
  return { info, rowId: row.id };
}

test("a row that's slow to arrive says it's opening, not that it's missing", async ({ page }) => {
  await start(page);
  const { rowId } = await task(page);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/hb/api/pages/${rowId}`, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/p/${rowId}`);
  await expect(page.locator(".page-opening")).toHaveText("Opening…");
  await expect(page.getByRole("heading", { name: "This page isn't available" })).toHaveCount(0);
  release();
  await expect(page.getByLabel("Page title")).toHaveValue("A row that takes a while");
  await expect(page.locator(".page-opening")).toHaveCount(0);
});

test("a row that can't be reached can be tried again, and only a page that's gone says so", async ({ page }) => {
  await start(page);
  const { rowId } = await task(page);
  await page.route(`**/hb/api/pages/${rowId}`, (route) => route.abort());
  await page.goto(`/p/${rowId}`);
  await expect(page.getByRole("heading", { name: "Couldn't open this page" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "This page isn't available" })).toHaveCount(0);
  await page.unroute(`**/hb/api/pages/${rowId}`);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("A row that takes a while");

  await page.goto("/p/00000000-0000-0000-0000-000000000000");
  await expect(page.getByRole("heading", { name: "This page isn't available" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("the open view's tab shortens instead of covering the tabs beside it", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 800 });
  await start(page);
  const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: "Narrow tabs" });
  await api(page, "PATCH", `/hb/api/views/${info.views[0]!.id}`, { name: "A view with quite a long name" });
  await api(page, "POST", `/hb/api/databases/${info.database.id}/views`, { type: "table", name: "Another view" });
  await page.goto(`/p/${info.database.id}`);
  const active = page.locator(".view-tabs-row .view-tab.active");
  const more = page.getByRole("button", { name: "1 more" });
  await expect(more).toBeVisible();
  const [activeBox, moreBox] = [await active.boundingBox(), await more.boundingBox()];
  expect(activeBox!.x + activeBox!.width).toBeLessThanOrEqual(moreBox!.x);
});

test.describe("on a phone with Safari's bars showing", () => {
  test.use({ viewport: { width: 402, height: 680 }, hasTouch: true, isMobile: true });

  test("every page says how it's connected", async ({ page, context }) => {
    await start(page);
    await expect(page.locator(".page-bar .sync-status")).toHaveText("Connected");
    await expect(page.locator(".page-bar .sync-status")).toBeVisible();

    const { id } = await newPage(page, "A synced page");
    await page.goto(`/p/${id}`);
    await synced(page);
    await expect(page.locator(".sync-status")).toBeVisible();

    const { info } = await task(page);
    await page.goto(`/p/${info.database.id}`);
    await expect(page.locator(".page-bar .sync-status")).toHaveText("Connected");
    await context.setOffline(true);
    await expect(page.locator(".page-bar .sync-status")).toHaveText("Offline");
    await context.setOffline(false);
    await expect(page.locator(".page-bar .sync-status")).toHaveText("Connected");

    await page.goto("/settings");
    await expect(page.locator(".page-bar .sync-status")).toHaveText("Connected");
  });

  test("the status checks as soon as a page opens, and recovers by itself", async ({ page }) => {
    await start(page);
    await page.route("/hb/api/build", (route) => route.abort());
    await page.reload();
    await expect(page.locator(".page-bar .sync-status")).toHaveText("Offline");
    await page.unroute("/hb/api/build");
    await expect(page.locator(".page-bar .sync-status")).toHaveText("Connected", { timeout: 10_000 });
  });

  test("the drawer leaves room for the page list", async ({ page }) => {
    await start(page);
    await page.getByRole("button", { name: "Toggle page list" }).click();
    const [capture, newPageButton] = [await page.getByRole("button", { name: "+ Add to inbox" }).boundingBox(), await page.getByRole("button", { name: "+ New page" }).boundingBox()];
    expect(capture!.y).toBe(newPageButton!.y);
    expect(capture!.height).toBeGreaterThanOrEqual(44);
    expect(await page.locator(".tree").evaluate((element) => element.getBoundingClientRect().height)).toBeGreaterThan(680 / 2);
  });

  test("a row's bar names its table in full, once", async ({ page }) => {
    await start(page);
    const { rowId } = await task(page);
    await page.goto(`/p/${rowId}`);
    await page.getByLabel("Page title").waitFor();
    const parent = page.locator(".breadcrumbs a").last();
    await expect(parent).toHaveText("Opening");
    await expect(page.locator(".breadcrumbs li:visible")).toHaveCount(2);
    const clipped = await page.locator(".breadcrumbs li").nth(-2).evaluate((element) => element.scrollWidth > element.clientWidth);
    expect(clipped).toBe(false);
  });

  test("no field is small enough for Safari to zoom into", async ({ page }) => {
    await start(page);
    const small = (selector: string) => page.locator(selector).evaluateAll((fields) => fields.filter((field) => field.getBoundingClientRect().width > 0 && parseFloat(getComputedStyle(field).fontSize) < 16).map((field) => field.outerHTML.slice(0, 80)));
    const fields = "input:not([type=checkbox]):not([type=radio]), select, textarea";
    expect(await small(fields)).toEqual([]);
    await api(page, "PUT", "/hb/api/sidebar", { sections: [{ name: "A section", pageIds: [] }] });
    await page.goto("/settings");
    await page.locator(".settings-pages select").first().waitFor();
    expect(await small(fields)).toEqual([]);
    await page.goto("/trash");
    await page.locator(".trash-search").waitFor();
    expect(await small(fields)).toEqual([]);
    const { info } = await task(page);
    await page.goto(`/p/${info.database.id}`);
    await page.locator(".list-row").first().waitFor();
    await page.getByRole("button", { name: /^Filter/ }).click();
    await page.getByRole("button", { name: "+ Add filter" }).first().click();
    await page.locator(".filter-rule").first().waitFor();
    expect(await small(fields)).toEqual([]);
  });
});

test.describe("on a phone on its side", () => {
  test.use({ viewport: { width: 874, height: 402 }, hasTouch: true, isMobile: true });

  test("the sidebar is a drawer and tables are cards, as they are upright", async ({ page }) => {
    await start(page);
    const { info } = await task(page);
    await page.goto(`/p/${info.database.id}`);
    await expect(page.locator(".list-row").first()).toBeVisible();
    await expect(page.locator(".db-table")).toHaveCount(0);
    await expect(page.locator("nav.sidebar")).toBeHidden();
    await page.getByRole("button", { name: "Toggle page list" }).click();
    await expect(page.locator("nav.sidebar")).toBeVisible();
  });
});

test("a row in a database inside a page opens its menu on right-click", async ({ page }) => {
  await start(page);
  await inlinePage(page);
  const row = page.locator(".database-block .db-table tbody tr").first();
  await row.locator(".title-cell").click({ button: "right" });
  const menu = page.locator(".popover", { has: page.locator(".row-menu") });
  await expect(menu).toContainText("Inline task");
  await expect(menu.getByRole("button", { name: "Duplicate" })).toBeVisible();
});

test("the first letter typed into a new page's title is kept, however soon it comes", async ({ page }) => {
  // Types the moment the title takes focus, which is what someone quick manages on a busy computer.
  await page.addInitScript(() => {
    let typed = false;
    addEventListener("focusin", (event) => {
      if (typed || !(event.target instanceof HTMLTextAreaElement) || event.target.className !== "page-title") return;
      typed = true;
      queueMicrotask(() => document.execCommand("insertText", false, "T"));
    });
  });
  await signIn(page);
  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type("asks");
  await expect(page.getByLabel("Page title")).toHaveValue("Tasks");
});
