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

const body = (page: Page) => page.locator(".editor-body").evaluate((element) => (element as HTMLElement & { editor: Editor }).editor.getJSON().content ?? []);
const words = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
// Two seconds of green, made with ffmpeg, so playback and seeking are really exercised.
const CLIP = "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAO4EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggElTbuMU6uEHFO7a1OsggNY7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjIuMTIuMTAyV0GNTGF2ZjYyLjEyLjEwMkSJiECfQAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYhU8orrJC3FPpyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBELqBEJqBAlWwhFW5gQESVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjIuMTIuMTAyc3PWY8CLY8WIVPKK6yQtxT5nyKFFo4dFTkNPREVSRIeUTGF2YzYyLjI4LjEwMiBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAyLjAwMDAwMDAwMAAfQ7Z1QazngQCjvIEAAIDwAgCdASoQABAAAEcIhYWIhYSIAgICdaoD+AP6Ag1NGAD+/W7z/+K1h1nF/4rf/9Nk8VeM/+mLAKOVgQDIALEBAAEQEAAYABhYL/QACAAAo7yBAZCA8AIAnQEqEAAQAABHCIWFiIWEiAICAnWqA/gD+gINTRgA/v1u8//itYdZxf+K3//TZPFXjP/piwCjlYECWACxAQABEBAAGAAYWC/0AAgAAKO8gQMggPACAJ0BKhAAEAAARwiFhYiFhIgCAgJ1qgP4A/oCDU0YAP79bvP/4rWHWcX/it//02TxV4z/6YsAo5WBA+gAsQEAARAQABgAGFgv9AAIAACjvIEEsIDwAgCdASoQABAAAEcIhYWIhYSIAgICdaoD+AP6Ag1NGAD+/W7z/+K1h1nF/4rf/9Nk8VeM/+mLAKOVgQV4ALEBAAEQEAAYABhYL/QACAAAo7yBBkCA8AIAnQEqEAAQAABHCIWFiIWEiAICAnWqA/gD+gINTRgA/v1u8//itYdZxf+K3//TZPFXjP/piwCjlYEHCACxAQABEBAAGAAYWC/0AAgAABxTu2vbu4+zgQC3iveBAfGCAabwgQO7kLOCAZC3iveBAfGCAabwgVi7kLOCAyC3iveBAfGCAabwga27kbOCBLC3i/eBAfGCAabwggECu5GzggZAt4v3gQHxggGm8IIBVw==";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==";

async function openNewPage(page: Page, title: string) {
  const host = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title });
  await page.goto(`/p/${host.id}`);
  await synced(page);
  return host.id;
}

async function slash(page: Page, label: string) {
  await page.locator(".editor-body").evaluate((element) => (element as HTMLElement & { editor: Editor }).editor.commands.focus("end"));
  await page.keyboard.press("Enter");
  await page.keyboard.type(`/${label}`);
  await page.locator(".slash-menu").getByRole("option", { name: new RegExp(`^${label}`) }).first().waitFor();
  await page.keyboard.press("Enter");
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test.describe("features that hadn't been tried in a real browser", () => {
  test("the block handle moves a block", async ({ page }) => {
    await openNewPage(page, `Handle ${unique()}`);
    await setBody(page, [words("Alpha"), words("Bravo"), words("Charlie")]);
    const alpha = page.locator(".editor-body p", { hasText: "Alpha" });
    const charlie = page.locator(".editor-body p", { hasText: "Charlie" });
    await alpha.hover();
    const grip = page.locator(".drag-grip");
    await expect(grip).toBeVisible();
    const from = (await grip.boundingBox())!;
    const to = (await charlie.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 20, to.y + to.height / 2, { steps: 6 });
    await page.mouse.move(to.x + 20, to.y + to.height + 6, { steps: 3 });
    await page.mouse.up();
    await expect.poll(async () => (await body(page)).map((node) => (node.content?.[0] as { text?: string } | undefined)?.text)).toEqual(["Bravo", "Charlie", "Alpha"]);
    await synced(page);
  });

  test("a picture can be pasted or dropped in", async ({ page }) => {
    await openNewPage(page, `Pictures ${unique()}`);
    await setBody(page, [words("Text")]);
    const send = (kind: "paste" | "drop") =>
      page.locator(".editor-body").evaluate(
        async (element, { kind, png }) => {
          const bytes = Uint8Array.from(atob(png), (letter) => letter.charCodeAt(0));
          const data = new DataTransfer();
          data.items.add(new File([bytes], `${kind}.png`, { type: "image/png" }));
          const box = element.getBoundingClientRect();
          element.dispatchEvent(kind === "paste" ? new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }) : new DragEvent("drop", { dataTransfer: data, clientX: box.left + 20, clientY: box.top + 4, bubbles: true, cancelable: true }));
        },
        { kind, png: PNG },
      );
    await page.locator(".editor-body").click();
    await send("paste");
    await expect(page.locator(".editor-body img")).toHaveCount(1);
    await send("drop");
    await expect(page.locator(".editor-body img")).toHaveCount(2);
    await expect(page.locator(".editor-body img").first()).toHaveAttribute("src", /^\/hb\/api\/files\/[0-9a-f]{64}$/);
    await expect.poll(() => page.locator(".editor-body img").first().evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBe(1);
    await synced(page);
  });

  test("the video, file, bookmark and embed items in the slash menu all work", async ({ page }) => {
    await openNewPage(page, `Blocks ${unique()}`);
    await setBody(page, [words("Start")]);

    let chooser = page.waitForEvent("filechooser");
    await slash(page, "Video");
    const clip = Buffer.from(CLIP, "base64");
    await (await chooser).setFiles({ name: "clip.webm", mimeType: "video/webm", buffer: clip });
    const video = page.locator(".editor-body video");
    await expect(video).toHaveCount(1);
    const address = (await video.getAttribute("src"))!;
    expect(address).toMatch(/^\/hb\/api\/files\/[0-9a-f]{64}$/);
    await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).duration)).toBeGreaterThan(1);
    await video.evaluate(
      (element) =>
        new Promise<void>((resolve, reject) => {
          const player = element as HTMLVideoElement;
          player.addEventListener("seeked", () => resolve(), { once: true });
          player.addEventListener("error", () => reject(new Error("The video wouldn't play")), { once: true });
          player.currentTime = 1;
        }),
    );
    // iPhones won't play a video from a server that can't send part of a file.
    const part = await page.request.get(address, { headers: { Range: "bytes=4-9" } });
    expect(part.status()).toBe(206);
    expect(part.headers()["content-range"]).toBe(`bytes 4-9/${clip.length}`);
    expect(await part.body()).toEqual(clip.subarray(4, 10));
    expect((await page.request.get(address, { headers: { Range: `bytes=${clip.length}-` } })).status()).toBe(416);
    const whole = await page.request.get(address);
    expect(whole.status()).toBe(200);
    expect(whole.headers()["accept-ranges"]).toBe("bytes");
    const head = await page.request.head(address);
    expect(head.status()).toBe(200);
    expect(head.headers()["content-length"]).toBe(String(clip.length));

    chooser = page.waitForEvent("filechooser");
    await slash(page, "File");
    await (await chooser).setFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Some notes") });
    await expect(page.locator(".editor-body .attachment", { hasText: "notes.txt" })).toBeVisible();

    await slash(page, "Bookmark");
    await page.locator('input[inputmode="url"]').fill("https://127.0.0.1/not-fetched");
    await page.keyboard.press("Enter");
    await expect(page.locator(".bookmark-card")).toContainText("No preview");

    await page.route("https://embed.example.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<p>Framed</p>" }));
    await slash(page, "Embed");
    await page.locator('input[inputmode="url"]').fill("https://embed.example.test/frame");
    await page.keyboard.press("Enter");
    await expect(page.locator('.editor-body iframe[src="https://embed.example.test/frame"]')).toBeVisible();
    await synced(page);
    await page.reload();
    await expect(page.locator(".editor-body video")).toHaveCount(1);
    await expect(page.locator(".editor-body .attachment", { hasText: "notes.txt" })).toBeVisible();
    await expect(page.locator(".bookmark-card")).toBeVisible();
    await expect(page.locator(".editor-body iframe")).toBeVisible();
  });

  test("restoring a page from its history brings the earlier words back", async ({ page }) => {
    await openNewPage(page, `History ${unique()}`);
    await setBody(page, [words("The first draft")]);
    await setBody(page, [words("A later rewrite")]);
    await page.reload();
    await synced(page);
    await page.getByRole("button", { name: "History" }).click();
    await page.locator(".history").getByRole("button", { name: "Preview" }).first().click();
    const preview = page.getByRole("dialog", { name: "Preview of an earlier version" });
    await expect(preview).toContainText("The first draft");
    await preview.getByRole("button", { name: "Restore this version" }).click();
    await expect(page.locator(".editor-body")).toContainText("The first draft");
    await expect(page.locator(".editor-body")).not.toContainText("A later rewrite");
    await synced(page);
  });
});

test.describe("reading a page", () => {
  test("a link in the text opens: pages here in the app, and anything else in a new tab", async ({ page, context }) => {
    const target = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: `Linked page ${unique()}` });
    await openNewPage(page, `Links ${unique()}`);
    const link = (text: string, href: string) => ({ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "link", attrs: { href } }] }] });
    await setBody(page, [link("Inside", `/p/${target.id}`), link("Outside", "https://outside.example.test/page")]);
    await context.route("https://outside.example.test/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>Out</title>" }));
    const opened = context.waitForEvent("page");
    await page.locator(".editor-body a", { hasText: "Outside" }).click();
    const outside = await opened;
    await outside.waitForLoadState();
    expect(outside.url()).toBe("https://outside.example.test/page");
    await outside.close();
    await page.evaluate(() => {
      (window as unknown as { stayedLoaded: boolean }).stayedLoaded = true;
    });
    await page.locator(".editor-body a", { hasText: "Inside" }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${target.id}$`));
    expect(await page.evaluate(() => (window as unknown as { stayedLoaded?: boolean }).stayedLoaded)).toBe(true);
  });

  test("a table in a page names its source once, and tools wait until they're wanted", async ({ page }) => {
    const table = `Source ${unique()}`;
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: table });
    const second = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/views`, { type: "table", name: "Second" });
    await openNewPage(page, `Sections ${unique()}`);
    const view = (viewId: string) => ({ type: "pageRef", attrs: { pageId: info.database.id, viewId } });
    await setBody(page, [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "One" }] }, view(info.views[0]!.id), { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Two" }] }, view(second.id)]);
    const names = page.locator(".database-block .inline-view-name");
    await expect(names).toHaveCount(2);
    await expect(names.first()).toContainText(table);
    await expect(names.nth(1)).not.toContainText(table);
    await expect(names.nth(1)).toHaveAttribute("aria-label", `Open ${table}`);
    await page.locator(".page-title").hover();
    const filter = page.locator(".database-block").nth(1).getByRole("button", { name: "Filter" });
    await expect(filter).toHaveCSS("opacity", "0");
    await page.locator(".database-block").nth(1).hover();
    await expect(filter).toHaveCSS("opacity", "1");
  });

  test("cards on a hub say what's inside and sit two to a line", async ({ page }) => {
    const hub = await openNewPage(page, `Hub ${unique()}`);
    const made = await Promise.all(["First", "Second", "Third"].map((title) => api<{ id: string }>(page, "POST", "/hb/api/pages", { title, parent_id: hub })));
    await api(page, "POST", "/hb/api/pages", { title: "Inside", parent_id: made[0]!.id });
    await page.reload();
    await synced(page);
    await setBody(page, made.map((child) => ({ type: "pageRef", attrs: { pageId: child.id } })));
    const cards = page.locator(".editor-body > .page-ref");
    await expect(cards).toHaveCount(3);
    await expect(cards.first()).toContainText("1 page");
    await expect(cards.first()).toContainText("edited");
    const [one, two, three] = await Promise.all([cards.nth(0).boundingBox(), cards.nth(1).boundingBox(), cards.nth(2).boundingBox()]);
    expect(two!.y).toBe(one!.y);
    expect(two!.x).toBeGreaterThan(one!.x + one!.width - 1);
    expect(three!.y).toBeGreaterThan(one!.y + one!.height - 1);
  });

  test("a row with many empty fields keeps them out of the way until asked", async ({ page }) => {
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: `Sparse ${unique()}` });
    const filled = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: "Filled", type: "text" });
    for (const name of ["One", "Two", "Three", "Four"]) await api(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name, type: "text" });
    const row = await api<{ row: { id: string } }>(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "Sparse row", cells: { [filled.id]: "A value" } });
    await page.goto(`/p/${row.row.id}`);
    const fields = page.locator(".row-properties");
    await expect(fields).toContainText("Filled");
    await expect(fields.getByText("Four", { exact: true })).toHaveCount(0);
    await fields.getByRole("button", { name: /empty fields/ }).click();
    await expect(fields.getByText("Four", { exact: true })).toBeVisible();
    await fields.getByRole("button", { name: "Hide empty fields" }).click();
    await expect(fields.getByText("Four", { exact: true })).toHaveCount(0);

    // A field emptied while the row is open stays put, so it can't vanish from under the cursor.
    await api(page, "PATCH", `/hb/api/rows/${row.row.id}/cells/${filled.id}`, { value: null });
    await page.getByLabel("Page title").click();
    await page.keyboard.press("Tab");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(fields.getByText("Filled", { exact: true })).toBeVisible();
  });

  test("the source's name moves to the next view if the first one goes", async ({ page }) => {
    const table = `Moves along ${unique()}`;
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: table });
    const second = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/views`, { type: "table", name: "Second" });
    await openNewPage(page, `Sections ${unique()}`);
    const view = (viewId: string) => ({ type: "pageRef", attrs: { pageId: info.database.id, viewId } });
    await setBody(page, [view(info.views[0]!.id), view(second.id)]);
    const names = page.locator(".database-block .inline-view-name");
    await expect(names.nth(1)).not.toContainText(table);
    await page.locator(".editor-body").evaluate((element) => (element as HTMLElement & { editor: Editor }).editor.commands.deleteRange({ from: 0, to: 1 }));
    await expect(names).toHaveCount(1);
    await expect(names.first()).toContainText(table);
  });

  test("the title sits at the top, and the page starts straight under it", async ({ page }) => {
    const id = await openNewPage(page, `Near the top ${unique()}`);
    await api(page, "PATCH", `/hb/api/pages/${id}`, { icon: "📌" });
    await page.reload();
    const icon = (await page.locator(".page-icon").boundingBox())!;
    const title = (await page.locator(".page-title").boundingBox())!;
    expect(Math.abs(icon.y - title.y)).toBeLessThan(10);
    expect(title.y + title.height).toBeLessThan(130);
  });

  test("a wide table says there's more, keeps its names in view, and keeps a long note from stretching its row", async ({ page }) => {
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: `Wide ${unique()}` });
    const columns: { id: string }[] = [];
    for (let index = 0; index < 8; index++) columns.push(await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: `Column ${index}`, type: "text" }));
    await api(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "A row", cells: { [columns[0]!.id]: "A very long note. ".repeat(200) } });
    await page.goto(`/p/${info.database.id}`);
    const scroller = page.locator(".table-scroll");
    await expect(page.locator("tbody .title-cell").first()).toContainText("A row");
    expect(await scroller.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
    const name = page.locator("tbody .title-cell").first();
    const before = (await name.boundingBox())!;
    expect(before.height).toBeLessThan(110);
    await scroller.evaluate((element) => element.scrollTo({ left: 600 }));
    await expect.poll(async () => (await name.boundingBox())!.x).toBe(before.x);
    await page.locator("tbody .cell-text").first().evaluate((element) => element.scrollIntoView({ inline: "center" }));
  });
});

test.describe("using it by keyboard", () => {
  test("focus can be seen, menus close with Escape and give focus back", async ({ page }) => {
    await openNewPage(page, `Keys ${unique()}`);
    const options = page.getByRole("button", { name: "Page options" });
    await options.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(options).toBeFocused();
    await expect(options).not.toHaveCSS("outline-style", "none");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(options).toBeFocused();
  });

  test("the slash menu works with arrows and Enter", async ({ page }) => {
    await openNewPage(page, `Slash keys ${unique()}`);
    await page.locator(".editor-body").click();
    await page.keyboard.type("/");
    await expect(page.locator(".slash-menu")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.locator(".editor-body h1")).toHaveCount(1);
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("one long value doesn't push table cards off the screen", async ({ page }) => {
    const info = await api<DatabaseInfo>(page, "POST", "/hb/api/databases", { title: `Long cards ${unique()}` });
    const notes = await api<{ id: string }>(page, "POST", `/hb/api/databases/${info.database.id}/properties`, { name: "Notes", type: "text" });
    await api(page, "POST", `/hb/api/databases/${info.database.id}/rows`, { title: "Long", cells: { [notes.id]: "A very long note that goes on. ".repeat(40) } });
    await page.goto(`/p/${info.database.id}`);
    const card = page.locator(".list-row").first();
    await expect(card).toBeVisible();
    const box = (await card.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  });

  test("cards take the full width and every main control is large enough to tap", async ({ page }) => {
    const hub = await openNewPage(page, `Phone hub ${unique()}`);
    const child = await api<{ id: string }>(page, "POST", "/hb/api/pages", { title: "A place", parent_id: hub });
    await setBody(page, [{ type: "pageRef", attrs: { pageId: child.id } }, { type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [words("A thing to do")] }] }]);
    const card = (await page.locator(".editor-body > .page-ref").boundingBox())!;
    expect(card.height).toBeGreaterThanOrEqual(44);
    expect(card.width).toBeGreaterThan(340);
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(sideways).toBe(0);
    const tap = await page.locator(".editor-body li > label").evaluate((label) => {
      const after = getComputedStyle(label, "::after");
      return { position: after.position, inset: after.top };
    });
    expect(tap).toEqual({ position: "absolute", inset: "-10px" });
    // Just beside the box, inside the larger area that takes the tap.
    const box = (await page.locator(".editor-body li > label input").boundingBox())!;
    await page.touchscreen.tap(box.x - 5, box.y + box.height / 2);
    await expect(page.locator(".editor-body li > label input")).toBeChecked();
  });
});
