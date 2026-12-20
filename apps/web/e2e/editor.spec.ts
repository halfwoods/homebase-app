import { expect, test, type Page } from "@playwright/test";
import { signIn } from "./helpers";

async function newPage(page: Page, title: string) {
  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body")).toBeFocused();
}

async function slash(page: Page, query: string) {
  await page.keyboard.type(`/${query}`);
  await expect(page.getByRole("listbox", { name: "Insert block" })).toBeVisible();
  await page.keyboard.press("Enter");
}

const synced = (page: Page) => expect(page.getByRole("status")).toHaveText("Synced", { timeout: 10_000 });

// Counts writes to the live document, reaching it through the element TipTap attaches itself to.
function idleWrites(page: Page, ms: number) {
  return page.evaluate(async (duration) => {
    type Doc = { on: (e: string, f: () => void) => void; off: (e: string, f: () => void) => void };
    const dom = document.querySelector(".ProseMirror") as unknown as {
      editor: { extensionManager: { extensions: { name: string; options: { document?: Doc } }[] } };
    };
    const doc = dom.editor.extensionManager.extensions.find((x) => x.name === "collaboration")!.options.document!;
    let writes = 0;
    const count = () => {
      writes += 1;
    };
    doc.on("update", count);
    await new Promise((r) => setTimeout(r, duration));
    doc.off("update", count);
    return writes;
  }, ms);
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("a structured page goes quiet once synced, even after menus re-render the editor", async ({ page }) => {
  await newPage(page, "Quiet page");
  await page.keyboard.type("Intro");
  await page.keyboard.press("Enter");
  await slash(page, "to-do");
  await page.keyboard.type("Book the venue");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await slash(page, "heading 2");
  await page.keyboard.type("Milestones");
  await synced(page);

  // Opening and closing the slash menu re-renders the editor, which is what used to start the write loop.
  await page.keyboard.press("Enter");
  await page.keyboard.type("/tab");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await synced(page);

  await page.waitForTimeout(500);
  expect(await idleWrites(page, 2000)).toBe(0);
});

test("edits reach the server and are found by search", async ({ page, context, browser }) => {
  await newPage(page, "Durable page");
  await page.keyboard.type("Remember the capybara");
  await synced(page);
  // Saving is debounced by up to two seconds, so wait for the server before searching.
  await expect
    .poll(() => page.evaluate(() => fetch("/hb/api/search?q=capybara").then((r) => r.json()).then((found: unknown[]) => found.length)), { timeout: 10_000 })
    .toBe(1);
  await page.getByLabel("Search pages").fill("capybara");
  await expect(page.locator(".search-results")).toContainText("Durable page");

  // A clean profile has no local copy of the page, so only the server can supply this text.
  const clean = await browser.newContext({ storageState: await context.storageState() });
  const elsewhere = await clean.newPage();
  await elsewhere.goto(page.url());
  await expect(elsewhere.locator(".editor-body")).toContainText("Remember the capybara");
  await clean.close();
});

test("two tabs edit the same page live", async ({ page, context }) => {
  await newPage(page, "Shared page");
  const url = page.url();
  const other = await context.newPage();
  await other.goto(url);
  await expect(other.locator(".editor-body")).toBeVisible();
  await synced(other);

  await page.keyboard.type("hello from one tab");
  await expect(other.locator(".editor-body")).toContainText("hello from one tab");

  await other.locator(".editor-body").click();
  await other.keyboard.press("Enter");
  await other.keyboard.type("hello from the other");
  await expect(page.locator(".editor-body")).toContainText("hello from the other");
});

test("slash blocks land where people expect", async ({ page }) => {
  await newPage(page, "Block page");
  await slash(page, "callout");
  await page.keyboard.type("In the callout");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("After the callout");
  await expect(page.locator("[data-callout]")).toHaveText("In the callout");

  await page.keyboard.press("Enter");
  await slash(page, "two");
  await page.keyboard.type("Left text");
  await expect(page.locator("[data-column]").first()).toHaveText("Left text");

  const body = (await page.locator(".editor-body").boundingBox())!;
  await page.mouse.click(body.x + 300, body.y + body.height - 20);
  await page.keyboard.type("/code");
  await page.keyboard.press("Enter");
  await page.keyboard.type("a /b");
  await expect(page.getByRole("listbox", { name: "Insert block" })).toBeHidden();
});

test("nested pages link both ways, and trash takes and returns the subtree", async ({ page }) => {
  await newPage(page, "Parent page");
  await slash(page, "page");
  await page.locator(".page-ref").click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type("Child page");
  await page.keyboard.press("Enter");
  await expect(page.locator(".breadcrumbs")).toContainText("Parent page");
  await expect(page.locator(".backlinks")).toContainText("Parent page");

  const parentRow = page.locator(".tree-row", { hasText: "Parent page" });
  await parentRow.hover();
  await parentRow.getByRole("button", { name: "Move Parent page to trash" }).click();
  await expect(page.getByRole("heading", { name: "Today", exact: true, level: 1 })).toBeVisible();

  await page.getByRole("button", { name: "Trash", exact: true }).click();
  const trash = page.locator(".trash-page-list");
  await trash.locator("li", { hasText: "Parent page" }).getByRole("button", { name: /^Restore/ }).click();
  await expect(page.locator(".tree-title", { hasText: "Parent page" })).toBeVisible();
  await expect(trash).not.toContainText("Child page");
});
