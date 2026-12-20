import { expect, test, type Page } from "@playwright/test";
import type { DatabaseInfo } from "../src/api";
import { signIn } from "./helpers";

const unique = () => Math.random().toString(36).slice(2, 8);

async function newDatabase(page: Page, title: string) {
  await page.getByRole("button", { name: "+ New database" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await expect(page.locator(".db-table")).toBeVisible();
  await expect(page.locator(".tree-title", { hasText: title })).toBeVisible();
  return page.url().split("/").pop()!;
}

async function addProperty(page: Page, name: string, type: string) {
  await page.getByRole("button", { name: "Add a property" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByLabel("Type").selectOption({ label: type });
  await dialog.getByRole("button", { name: "Add property" }).click();
  await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
}

async function newRow(page: Page, title: string) {
  const before = await page.locator(".db-table tbody tr").count();
  await page.locator(".db-toolbar").getByRole("button", { name: "New", exact: true }).click();
  const rows = page.locator(".db-table tbody tr");
  await expect(rows).toHaveCount(before + 1);
  const row = rows.nth(before);
  await row.getByRole("button", { name: "Edit Name" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill(title);
  await page.keyboard.press("Enter");
  await expect(row).toContainText(title);
  return row;
}

async function chooseOption(page: Page, row: ReturnType<Page["locator"]>, property: string, option: string) {
  await row.getByRole("button", { name: `Edit ${property}` }).click();
  await page.getByRole("dialog").getByRole("textbox").fill(option);
  await page.keyboard.press("Enter");
  await expect(row.locator(".tag", { hasText: option })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
});

test("builds a database by hand and edits each common kind of cell", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await newDatabase(page, `Tasks ${unique()}`);
  await addProperty(page, "Stage", "Select");
  await addProperty(page, "Tags", "Multi-select");
  await addProperty(page, "Hours", "Number");
  await addProperty(page, "Done", "Checkbox");
  await addProperty(page, "Due", "Date");
  await addProperty(page, "Site", "URL");
  await addProperty(page, "Double", "Formula");

  const row = await newRow(page, "Write the report");
  await chooseOption(page, row, "Stage", "Doing");
  await chooseOption(page, row, "Tags", "Urgent");
  await page.keyboard.press("Escape");

  await row.getByRole("button", { name: "Edit Hours" }).click();
  await page.getByRole("dialog").getByRole("spinbutton").fill("6");
  await page.keyboard.press("Enter");
  await expect(row).toContainText("6");

  await row.getByRole("button", { name: "Edit Done" }).click();
  await expect(row.getByRole("checkbox", { name: "Done" })).toBeChecked();

  await row.getByRole("button", { name: "Edit Due" }).click();
  await page.getByRole("dialog").getByLabel("Date").fill("2026-05-20");
  await page.keyboard.press("Escape");
  await expect(row).toContainText("2026");

  await row.getByRole("button", { name: "Edit Site" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("https://example.test/report");
  await page.keyboard.press("Enter");
  await expect(row.getByRole("link", { name: "https://example.test/report" })).toHaveAttribute("rel", /noopener/);

  await page.getByRole("button", { name: "Double", exact: true }).click();
  const formula = page.getByRole("dialog").locator("textarea");
  await formula.fill('prop("Hours") * 2');
  await formula.blur();
  await page.keyboard.press("Escape");
  await expect(row).toContainText("12");

  await page.reload();
  const reloaded = page.locator(".db-table tbody tr").first();
  await expect(reloaded).toContainText("Write the report");
  await expect(reloaded.locator(".tag", { hasText: "Doing" })).toBeVisible();
  await expect(reloaded).toContainText("12");
  expect(errors).toEqual([]);
});

test("filters and sorts save with the view, and an error in a formula stays in its cell", async ({ page }) => {
  await newDatabase(page, `Filtered ${unique()}`);
  await addProperty(page, "Hours", "Number");
  await addProperty(page, "Broken", "Formula");
  for (const [title, hours] of [["Small", "1"], ["Large", "50"], ["Medium", "10"]] as const) {
    const row = await newRow(page, title);
    await row.getByRole("button", { name: "Edit Hours" }).click();
    await page.getByRole("dialog").getByRole("spinbutton").fill(hours);
    await page.keyboard.press("Enter");
    await expect(row).toContainText(hours);
  }

  await page.getByRole("button", { name: "Broken", exact: true }).click();
  const formula = page.getByRole("dialog").locator("textarea");
  await formula.fill("1 +");
  await formula.blur();
  await page.keyboard.press("Escape");
  await expect(page.locator(".cell-error").first()).toContainText("ended unexpectedly");
  await expect(page.locator(".db-table tbody tr")).toHaveCount(3);

  await page.locator(".db-actions").getByRole("button", { name: "Sort" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "+ Add sort" }).click();
  await dialog.getByLabel("Sort property").selectOption({ label: "Hours" });
  await dialog.getByLabel("Sort direction").selectOption("descending");
  await page.keyboard.press("Escape");
  await expect(page.locator(".db-table tbody tr").first()).toContainText("Large");
  await expect(page.locator(".db-table tbody tr").last()).toContainText("Small");

  await page.locator(".db-actions").getByRole("button", { name: "Filter" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "+ Add filter" }).click();
  await dialog.getByLabel("Filter property").selectOption({ label: "Hours" });
  await dialog.getByLabel("Filter condition").selectOption({ label: ">" });
  await dialog.getByLabel("Value for Hours").fill("5");
  await page.keyboard.press("Escape");
  await expect(page.locator(".db-table tbody tr")).toHaveCount(2);
  await expect(page.locator(".db-actions").getByRole("button", { name: "Filter 1" })).toBeVisible();

  await page.reload();
  await expect(page.locator(".db-table tbody tr")).toHaveCount(2);
  await expect(page.locator(".db-table tbody tr").first()).toContainText("Large");
});

test("a board moves a card between columns by dragging", async ({ page }) => {
  await newDatabase(page, `Board ${unique()}`);
  await addProperty(page, "Stage", "Status");
  const row = await newRow(page, "Move me");
  await chooseOption(page, row, "Stage", "Todo");
  const second = await newRow(page, "Anchor");
  await chooseOption(page, second, "Stage", "Done");

  await page.getByRole("button", { name: "Add a view" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Board" }).click();
  await expect(page.locator(".board")).toBeVisible();

  const todo = page.locator(".board-column", { has: page.locator(".tag", { hasText: "Todo" }) });
  const done = page.locator(".board-column", { has: page.locator(".tag", { hasText: "Done" }) });
  await expect(todo.locator(".db-card")).toHaveCount(1);
  await todo.locator(".db-card").dragTo(done);
  await expect(done.locator(".db-card")).toHaveCount(2);
  await expect(todo.locator(".db-card")).toHaveCount(0);

  await page.reload();
  await expect(page.locator(".board-column", { has: page.locator(".tag", { hasText: "Done" }) }).locator(".db-card")).toHaveCount(2);
});

test("every layout shows the rows, and the calendar adds by day", async ({ page }) => {
  await newDatabase(page, `Layouts ${unique()}`);
  await addProperty(page, "Due", "Date");
  const row = await newRow(page, "Dated item");
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  await row.getByRole("button", { name: "Edit Due" }).click();
  await page.getByRole("dialog").getByLabel("Date").fill(day);
  await page.keyboard.press("Escape");

  const addView = async (label: string) => {
    await page.getByRole("button", { name: "Add a view" }).click();
    await page.getByRole("dialog").getByRole("button", { name: label }).click();
  };

  await addView("List");
  await expect(page.locator(".list-row", { hasText: "Dated item" })).toBeVisible();
  await addView("Gallery");
  await expect(page.locator(".gallery .db-card", { hasText: "Dated item" })).toBeVisible();
  await addView("Timeline");
  await expect(page.locator(".timeline-bar", { hasText: "Dated item" })).toBeVisible();
  await addView("Calendar");
  const cell = page.locator(`.calendar-day[data-day="${day}"]`);
  await expect(cell.locator(".calendar-item", { hasText: "Dated item" })).toBeVisible();
  await cell.hover();
  await cell.getByRole("button", { name: `New row on ${day}` }).click();
  await expect(cell.locator(".calendar-item")).toHaveCount(2);

  await page.locator(".calendar-item", { hasText: "Dated item" }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("Dated item");
  await expect(page.locator(".row-properties")).toContainText("Due");
});

test("a row opens as a page with editable properties and a working body, and stays out of the sidebar", async ({ page }) => {
  const title = `Rows ${unique()}`;
  await newDatabase(page, title);
  await addProperty(page, "Stage", "Select");
  const row = await newRow(page, "Open me");
  await row.getByRole("button", { name: "Open", exact: true }).click();

  await expect(page.getByLabel("Page title")).toHaveValue("Open me");
  await expect(page.locator(".breadcrumbs")).toContainText(title);
  await expect(page.locator(".tree-title", { hasText: "Open me" })).toHaveCount(0);

  await chooseOption(page, page.locator(".row-properties"), "Stage", "Active");

  await page.locator(".editor-body").click();
  await page.keyboard.type("Notes inside the row");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 10_000 });

  await page.reload();
  await expect(page.getByLabel("Page title")).toHaveValue("Open me");
  await expect(page.locator(".editor-body")).toContainText("Notes inside the row");
  await expect(page.locator(".row-properties .tag", { hasText: "Active" })).toBeVisible();

  await page.locator(".breadcrumbs a", { hasText: title }).click();
  await expect(page.locator(".db-table tbody tr").first()).toContainText("Active");
});

test("relations link both ways, and a rollup adds up what they point at", async ({ page }) => {
  const projects = `Projects ${unique()}`;
  const tasks = `Tasks ${unique()}`;
  const tasksId = await newDatabase(page, tasks);
  await addProperty(page, "Hours", "Number");
  const task = await newRow(page, "Task one");
  await task.getByRole("button", { name: "Edit Hours" }).click();
  await page.getByRole("dialog").getByRole("spinbutton").fill("7");
  await page.keyboard.press("Enter");
  await expect(task).toContainText("7");

  await newDatabase(page, projects);
  await page.getByRole("button", { name: "Add a property" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Work");
  await dialog.getByLabel("Type").selectOption({ label: "Relation" });
  await dialog.getByRole("combobox", { name: /^Related database/ }).selectOption({ label: tasks });
  await dialog.getByRole("button", { name: "Add property" }).click();
  await addProperty(page, "Total", "Rollup");

  const project = await newRow(page, "Project one");
  await project.getByRole("button", { name: "Edit Work" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Task one" }).click();
  await page.keyboard.press("Escape");
  await expect(project.locator(".relation-link", { hasText: "Task one" })).toBeVisible();

  await page.getByRole("button", { name: "Total", exact: true }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: /^Relation/ }).selectOption({ label: "Work" });
  await expect(dialog.getByRole("combobox", { name: /^Property/ }).locator("option", { hasText: "Hours" })).toBeAttached();
  await dialog.getByRole("combobox", { name: /^Property/ }).selectOption({ label: "Hours" });
  await dialog.getByRole("combobox", { name: /^Calculate/ }).selectOption({ label: "Sum" });
  await page.keyboard.press("Escape");
  await expect(project).toContainText("7");

  await page.goto(`/p/${tasksId}`);
  await expect(page.locator(".db-table tbody tr").first().locator(".relation-link", { hasText: "Project one" })).toBeVisible();
});

test("a database made from the slash menu links from its page, and trash takes its rows along", async ({ page }) => {
  await page.getByRole("button", { name: "+ New page" }).click();
  await expect(page.getByLabel("Page title")).toBeFocused();
  const host = `Host ${unique()}`;
  await page.keyboard.type(host);
  await page.keyboard.press("Enter");
  await expect(page.locator(".editor-body")).toBeFocused();
  await page.keyboard.type("/database");
  await page.keyboard.press("Enter");
  await expect(page.locator(".page-ref", { hasText: "Untitled" })).toBeVisible();
  await page.locator(".page-ref").click();
  await expect(page.locator(".db-table")).toBeVisible();
  await expect(page.getByLabel("Page title")).toBeFocused();
  const title = `Slash ${unique()}`;
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await newRow(page, "A row inside");

  // The sidebar has already opened down to this database.
  const treeRow = page.locator(".tree-row", { hasText: title });
  await treeRow.hover();
  await treeRow.getByRole("button", { name: `Move ${title} to trash` }).click();
  await page.getByRole("button", { name: "Trash", exact: true }).click();
  const trash = page.locator(".trash-page-list");
  await expect(trash).toContainText(title);
  await expect(trash).not.toContainText("A row inside");
  await trash.locator("li", { hasText: title }).getByRole("button", { name: /^Restore/ }).click();
  await page.locator(".tree-title", { hasText: title }).click();
  await expect(page.locator(".db-table tbody tr").first()).toContainText("A row inside");
});

test("clicking away from a text cell saves what was typed", async ({ page }) => {
  await newDatabase(page, `Click away ${unique()}`);
  await addProperty(page, "Note", "Text");
  await addProperty(page, "Hours", "Number");
  const row = await newRow(page, "Row");

  await row.getByRole("button", { name: "Edit Note" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("typed then clicked away");
  await page.getByLabel("Page title").click();
  await expect(row).toContainText("typed then clicked away");

  await row.getByRole("button", { name: "Edit Hours" }).click();
  await page.getByRole("dialog").getByRole("spinbutton").fill("42");
  await page.getByLabel("Page title").click();
  await expect(row).toContainText("42");

  await page.reload();
  await expect(page.locator(".db-table tbody tr").first()).toContainText("typed then clicked away");
  await expect(page.locator(".db-table tbody tr").first()).toContainText("42");
});

test("quick choices in a multi-select all stick, even with a slow connection", async ({ page }) => {
  const databaseId = await newDatabase(page, `Quick ${unique()}`);
  await addProperty(page, "Tags", "Multi-select");
  const row = await newRow(page, "Row");
  await chooseOption(page, row, "Tags", "One");
  await page.getByRole("dialog").getByRole("textbox").fill("Two");
  await page.keyboard.press("Enter");
  await expect(row.locator(".tag", { hasText: "Two" })).toBeVisible();
  await page.getByRole("dialog").getByRole("textbox").fill("Three");
  await page.keyboard.press("Enter");
  await expect(row.locator(".tag", { hasText: "Three" })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.route("**/cells/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.continue();
  });
  await row.getByRole("button", { name: "Edit Tags" }).click();
  const options = page.getByRole("dialog").getByRole("listbox");
  await options.getByRole("option", { name: "One" }).click();
  await options.getByRole("option", { name: "Two" }).click();
  await expect(options.getByRole("option", { name: "One" })).toHaveAttribute("aria-selected", "false");
  await expect(options.getByRole("option", { name: "Two" })).toHaveAttribute("aria-selected", "false");
  await page.keyboard.press("Escape");
  await expect(row.locator(".tag")).toHaveCount(1);

  // The server has to end up with the last choice, not whichever request landed last.
  await expect
    .poll(async () => {
      const { rows } = (await (await page.request.get(`/hb/api/databases/${databaseId}/rows`)).json()) as { rows: { cells: Record<string, unknown> }[] };
      return Object.values(rows[0]!.cells).flat().length;
    })
    .toBe(1);
  await page.unrouteAll({ behavior: "wait" });
  await page.reload();
  const reloaded = page.locator(".db-table tbody tr").first().locator(".tag");
  await expect(reloaded).toHaveCount(1);
  await expect(reloaded).toHaveText("Three");
});

test("dragging on the calendar moves the day and keeps the times", async ({ page }) => {
  await newDatabase(page, `Times ${unique()}`);
  await addProperty(page, "When", "Date");
  const dbId = page.url().split("/").pop()!;
  const row = await newRow(page, "Appointment");
  const info = (await (await page.request.get(`/hb/api/databases/${dbId}`)).json()) as { properties: { id: string; name: string }[] };
  const when = info.properties.find((p) => p.name === "When")!.id;
  const { rows } = (await (await page.request.get(`/hb/api/databases/${dbId}/rows`)).json()) as { rows: { id: string }[] };
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = (d: number) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(d)}`;
  const response = await page.request.patch(`/hb/api/rows/${rows[0]!.id}/cells/${encodeURIComponent(when)}`, { data: { value: { start: `${day(10)}T09:30`, end: `${day(11)}T10:30` } } });
  expect(response.ok()).toBe(true);
  await expect(row).toBeAttached();

  await page.getByRole("button", { name: "Add a view" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Calendar" }).click();
  const item = page.locator(`.calendar-day[data-day="${day(10)}"] .calendar-item`);
  await expect(item).toBeVisible();
  await item.dragTo(page.locator(`.calendar-day[data-day="${day(14)}"]`));
  await expect(page.locator(`.calendar-day[data-day="${day(14)}"] .calendar-item`)).toBeVisible();

  await expect
    .poll(async () => {
      const result = (await (await page.request.get(`/hb/api/rows/${rows[0]!.id}`)).json()) as { row: { cells: Record<string, unknown> } };
      return result.row.cells[when];
    })
    .toEqual({ start: `${day(14)}T09:30`, end: `${day(15)}T10:30` });
});

test("a relation picker can find a row that the first view hides", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: "Closed tasks" } })).json()) as DatabaseInfo;
  const done = (await (await page.request.post(`/hb/api/databases/${created.database.id}/properties`, { data: { name: "Done", type: "checkbox" } })).json()) as { id: string };
  await page.request.patch(`/hb/api/views/${created.views[0]!.id}`, { data: { config: { filter: { op: "and", rules: [{ propertyId: done.id, operator: "is", value: false }] } } } });
  await page.request.post(`/hb/api/databases/${created.database.id}/rows`, { data: { title: "Hidden closed task", cells: { [done.id]: true } } });
  const other = (await (await page.request.post("/hb/api/databases", { data: { title: "Links here" } })).json()) as DatabaseInfo;
  await page.request.post(`/hb/api/databases/${other.database.id}/properties`, { data: { name: "Task", type: "relation", config: { databaseId: created.database.id } } });
  await page.request.post(`/hb/api/databases/${other.database.id}/rows`, { data: { title: "A row" } });

  await page.goto(`/p/${other.database.id}`);
  await page.getByRole("button", { name: "Edit Task" }).click();
  await expect(page.getByRole("button", { name: "Hidden closed task" })).toBeVisible();
});

test("New never leaves a row where nobody can see it", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: "Dated" } })).json()) as DatabaseInfo;
  const databaseId = created.database.id;
  const due = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Due", type: "date" } })).json()) as { id: string };
  const person = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Who", type: "person" } })).json()) as { id: string };
  const rowCount = async () => ((await (await page.request.get(`/hb/api/databases/${databaseId}/rows`)).json()) as { rows: unknown[] }).rows.length;

  // A date filter fills the date in, so the new row appears in the view.
  await page.request.patch(`/hb/api/views/${created.views[0]!.id}`, { data: { config: { filter: { op: "and", rules: [{ propertyId: due.id, operator: "gte", value: "today" }] } } } });
  await page.goto(`/p/${databaseId}`);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.locator(".db-table tbody tr")).toHaveCount(1);

  // Calendars get today's date from the toolbar's New, so it lands in the month on screen.
  await page.request.post(`/hb/api/databases/${databaseId}/views`, { data: { type: "calendar", name: "Cal", config: { dateProperty: due.id } } });
  await page.request.patch(`/hb/api/views/${created.views[0]!.id}`, { data: { config: { filter: null } } });
  await page.goto(`/p/${databaseId}`);
  await page.getByRole("tab", { name: "Cal" }).click();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.locator(".calendar-day.today .calendar-item")).toHaveCount(2);

  // A filter it can't fill in opens the new row, rather than hiding it.
  await page.request.patch(`/hb/api/views/${created.views[0]!.id}`, { data: { config: { filter: { op: "and", rules: [{ propertyId: person.id, operator: "not_empty" }] } } } });
  await page.getByRole("tab", { name: created.views[0]!.name }).click();
  const before = await rowCount();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.getByLabel("Page title")).toBeVisible();
  await expect(page.locator(".row-properties")).toBeVisible();
  expect(await rowCount()).toBe(before + 1);
});

test("New leaves the new row ready for typing in its first column, in tables and lists", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: `Quick entry ${unique()}` } })).json()) as DatabaseInfo;
  const databaseId = created.database.id;
  await page.request.post(`/hb/api/databases/${databaseId}/views`, { data: { type: "list", name: "As a list" } });
  await page.goto(`/p/${databaseId}`);
  const nameBox = page.getByRole("dialog").getByRole("textbox", { name: "Name", exact: true });
  const rows = page.locator(".db-table tbody tr");

  await page.locator(".db-toolbar").getByRole("button", { name: "New", exact: true }).click();
  await expect(nameBox).toBeFocused();
  await page.keyboard.type("From the toolbar");
  await page.keyboard.press("Enter");
  await expect(rows.nth(0)).toContainText("From the toolbar");

  await page.getByRole("button", { name: "+ New", exact: true }).click();
  await expect(nameBox).toBeFocused();
  await page.keyboard.type("From the footer");
  await page.keyboard.press("Enter");
  await expect(rows.nth(1)).toContainText("From the footer");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.getByRole("tab", { name: "As a list" }).click();
  await page.getByRole("button", { name: "+ New", exact: true }).click();
  await expect(nameBox).toBeFocused();
  await page.keyboard.type("From the list");
  await page.keyboard.press("Enter");
  await expect(page.locator(".db-list .card-title", { hasText: "From the list" })).toBeVisible();
  const titles = ((await (await page.request.get(`/hb/api/databases/${databaseId}/rows`)).json()) as { rows: { title: string }[] }).rows.map((row) => row.title);
  expect(titles.sort()).toEqual(["From the footer", "From the list", "From the toolbar"]);
});

test("an open row picks up changes from another device, including new options", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: "Shared row" } })).json()) as DatabaseInfo;
  const notes = (await (await page.request.post(`/hb/api/databases/${created.database.id}/properties`, { data: { name: "Notes", type: "text" } })).json()) as { id: string };
  const stage = (await (await page.request.post(`/hb/api/databases/${created.database.id}/properties`, { data: { name: "Stage", type: "select", config: { options: [] } } })).json()) as { id: string };
  const row = (await (await page.request.post(`/hb/api/databases/${created.database.id}/rows`, { data: { title: "Before" } })).json()) as { row: { id: string } };
  await page.goto(`/p/${row.row.id}`);
  await expect(page.locator(".row-properties")).toBeVisible();

  const option = { id: "from-phone", name: "From the phone", color: "green" };
  await page.request.patch(`/hb/api/properties/${stage.id}`, { data: { config: { options: [option] } } });
  await page.request.patch(`/hb/api/rows/${row.row.id}/cells/${stage.id}`, { data: { value: option.id } });
  await page.request.patch(`/hb/api/rows/${row.row.id}/cells/${notes.id}`, { data: { value: "Typed on the phone" } });
  await page.request.patch(`/hb/api/pages/${row.row.id}`, { data: { title: "After" } });

  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator(".row-properties")).toContainText("From the phone");
  await expect(page.locator(".row-properties")).toContainText("Typed on the phone");
});

test("a table shows a timed date on the day it falls on here, and a calendar drag moves it by whole days", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: "Timed" } })).json()) as DatabaseInfo;
  const databaseId = created.database.id;
  const due = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "When", type: "date" } })).json()) as { id: string };
  await page.request.post(`/hb/api/databases/${databaseId}/views`, { data: { type: "calendar", name: "Cal", config: { dateProperty: due.id } } });

  // A late evening written as UTC, whose written date is usually tomorrow.
  const local = await page.evaluate(() => {
    const date = new Date();
    date.setHours(23, 30, 0, 0);
    return { iso: date.toISOString(), day: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}` };
  });
  await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "Late", cells: { [due.id]: { start: local.iso } } } });
  await page.goto(`/p/${databaseId}`);
  await page.getByRole("tab", { name: "Cal" }).click();
  await expect(page.locator(`[data-day="${local.day}"] .calendar-item`)).toContainText("Late");
});

test.describe("west of Greenwich", () => {
  test.use({ timezoneId: "America/Toronto" });

  test("picking a day for a stored instant saves that day, keeping the time", async ({ page }) => {
    const created = (await (await page.request.post("/hb/api/databases", { data: { title: "Instants" } })).json()) as DatabaseInfo;
    const due = (await (await page.request.post(`/hb/api/databases/${created.database.id}/properties`, { data: { name: "When", type: "date" } })).json()) as { id: string };
    // 21:30 on the 14th in Toronto, written as the 15th.
    const made = (await (await page.request.post(`/hb/api/databases/${created.database.id}/rows`, { data: { title: "Late", cells: { [due.id]: { start: "2026-07-15T01:30:00.000Z" } } } })).json()) as { row: { id: string } };
    await page.goto(`/p/${created.database.id}`);
    await page.getByRole("button", { name: "Edit When" }).click();
    const picker = page.getByRole("dialog").getByLabel("Date", { exact: true });
    await expect(picker).toHaveValue("2026-07-14");
    await picker.fill("2026-07-20");
    await expect.poll(async () => ((await (await page.request.get(`/hb/api/rows/${made.row.id}`)).json()) as { row: { cells: Record<string, { start: string }> } }).row.cells[due.id]?.start).toBe("2026-07-20T21:30");
  });
});

test("a timeline fits rows from years apart, and can go back to the coming weeks", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: "A life" } })).json()) as DatabaseInfo;
  const when = (await (await page.request.post(`/hb/api/databases/${created.database.id}/properties`, { data: { name: "When", type: "date" } })).json()) as { id: string };
  await page.request.post(`/hb/api/databases/${created.database.id}/views`, { data: { type: "timeline", name: "Life", config: { dateProperty: when.id } } });
  for (const [title, start] of [["Long ago", "1998-06-01"], ["More recent", "2024-03-15"]] as const) {
    await page.request.post(`/hb/api/databases/${created.database.id}/rows`, { data: { title, cells: { [when.id]: { start } } } });
  }
  await page.goto(`/p/${created.database.id}`);
  await page.getByRole("tab", { name: "Life" }).click();
  await expect(page.locator(".timeline-bar", { hasText: "Long ago" })).toBeVisible();
  await expect(page.locator(".timeline-bar", { hasText: "More recent" })).toBeVisible();
  await expect(page.locator(".timeline-scale")).toContainText("2000");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole("button", { name: "Today" }).click();
  await expect(page.locator(".timeline-bar")).toHaveCount(0);
  await expect(page.locator(".timeline")).toContainText("2 dated rows fall outside it");
  await page.getByRole("button", { name: "Fit all" }).click();
  await expect(page.locator(".timeline-bar")).toHaveCount(2);
  await page.locator(".timeline-bar", { hasText: "Long ago" }).click();
  await expect(page.getByLabel("Page title")).toHaveValue("Long ago");
});

test("a row added from the bottom of a grouped or sorted table appears at the bottom", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: `Bottom ${unique()}` } })).json()) as DatabaseInfo;
  const databaseId = created.database.id;
  const viewId = created.views[0]!.id;
  const stage = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Stage", type: "select", config: { options: [{ id: "t", name: "Todo", color: "blue" }] } } })).json()) as { id: string };
  const made = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Made", type: "created_time" } })).json()) as { id: string };
  await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "Staged", cells: { [stage.id]: "t" } } });
  await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "Unstaged" } });
  const rows = page.locator(".db-table tbody tr:not(.group-row, .group-new)");
  const addAtBottom = async (title: string) => {
    const before = await rows.count();
    await page.locator(".db-table tfoot").getByRole("button", { name: "+ New" }).click();
    await expect(rows).toHaveCount(before + 1);
    await rows.last().getByRole("button", { name: "Edit Name" }).click();
    await page.getByRole("dialog").getByRole("textbox").fill(title);
    await page.keyboard.press("Enter");
    await expect(rows.last()).toContainText(title);
  };

  // A new row has no group value, so the group for rows without one comes last.
  await page.request.patch(`/hb/api/views/${viewId}`, { data: { config: { groupBy: stage.id } } });
  await page.goto(`/p/${databaseId}`);
  await expect(page.locator(".group-row").last()).toContainText("No Stage");
  await addAtBottom("Grouped new");
  await page.reload();
  await expect(rows.last()).toContainText("Grouped new");

  // Newest first would put it at the top, so it stays where it was added until the view is opened again.
  await page.request.patch(`/hb/api/views/${viewId}`, { data: { config: { groupBy: null, sort: [{ propertyId: made.id, direction: "descending" }] } } });
  await page.goto(`/p/${databaseId}`);
  await expect(rows.first()).toContainText("Grouped new");
  await addAtBottom("Sorted new");
  await expect(rows.first()).toContainText("Grouped new");
  await page.reload();
  await expect(rows.first()).toContainText("Sorted new");

  // Choosing a sort puts a row just added in its sorted place straight away.
  await addAtBottom("Resorted new");
  await page.locator(".db-actions").getByRole("button", { name: "Sort 1" }).click();
  await page.getByRole("dialog").getByLabel("Sort direction").selectOption("ascending");
  await page.keyboard.press("Escape");
  await expect(rows.last()).toContainText("Resorted new");
  await page.locator(".db-actions").getByRole("button", { name: "Sort 1" }).click();
  await page.getByRole("dialog").getByLabel("Sort direction").selectOption("descending");
  await page.keyboard.press("Escape");
  await expect(rows.first()).toContainText("Resorted new");
});

test("each group in a grouped view has its own New, and a row's page keeps what it's grouped by in view", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: `Groups ${unique()}` } })).json()) as DatabaseInfo;
  const databaseId = created.database.id;
  const viewId = created.views[0]!.id;
  const stage = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Stage", type: "select", config: { options: [{ id: "t", name: "Todo", color: "blue" }, { id: "d", name: "Doing", color: "green" }] } } })).json()) as { id: string };
  for (const name of ["Notes", "Owner", "Place", "Link"]) await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name, type: "text" } });
  await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "Filed", cells: { [stage.id]: "t" } } });
  await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "Unfiled" } });
  await page.request.patch(`/hb/api/views/${viewId}`, { data: { config: { groupBy: stage.id } } });
  const inTodo = async () => ((await (await page.request.get(`/hb/api/databases/${databaseId}/rows`)).json()) as { rows: { title: string; cells: Record<string, unknown> }[] }).rows.filter((row) => row.cells[stage.id] === "t");

  await page.goto(`/p/${databaseId}`);
  // The group with no value has no New of its own: the one at the bottom, right below it, adds there.
  await expect(page.getByRole("button", { name: "New row in No Stage" })).toHaveCount(0);
  await page.getByRole("button", { name: "New row in Todo" }).click();
  await expect.poll(async () => (await inTodo()).length).toBe(2);
  const todoRows = page.locator(".db-table tbody tr:not(.group-row, .group-new)");
  await expect(todoRows).toHaveCount(3);

  await page.request.patch(`/hb/api/views/${viewId}`, { data: { type: "list" } });
  await page.reload();
  await page.locator(".list-group", { hasText: "Todo" }).getByRole("button", { name: "New row in Todo" }).click();
  await expect.poll(async () => (await inTodo()).length).toBe(3);

  // Four empty fields go behind a button, but Stage doesn't, because a view files rows by it.
  const fresh = (await (await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "Fresh" } })).json()) as { row: { id: string } };
  await page.goto(`/p/${fresh.row.id}`);
  await expect(page.getByRole("button", { name: "4 empty fields" })).toBeVisible();
  await expect(page.locator(".row-properties dt", { hasText: "Stage" })).toBeVisible();
});

test("right-clicking a row files it, duplicates it and trashes it with undo", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: `Menu ${unique()}` } })).json()) as DatabaseInfo;
  const databaseId = created.database.id;
  const category = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Category", type: "select", config: { options: [{ id: "w", name: "Work", color: "blue" }, { id: "h", name: "Home", color: "green" }] } } })).json()) as { id: string };
  for (const title of ["Alpha", "Beta", "Gamma"]) await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title } });
  await page.request.patch(`/hb/api/views/${created.views[0]!.id}`, { data: { config: { groupBy: category.id } } });
  await page.goto(`/p/${databaseId}`);
  const rows = page.locator(".db-table tbody tr:not(.group-row, .group-new)");
  const row = (title: string) => rows.filter({ has: page.locator(".cell-title", { hasText: new RegExp(`^${title}$`) }) });
  const menu = page.locator(".popover", { has: page.locator(".row-menu") });
  const titles = () => rows.locator(".title-cell .cell-title").allInnerTexts();

  // A right-click inside a cell's editor is about the editor, not the row.
  await row("Alpha").getByRole("button", { name: "Edit Category" }).click();
  await page.getByRole("option", { name: "Home" }).click({ button: "right" });
  await expect(menu).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Filing a row under a category, including one no row is in yet.
  await row("Alpha").locator(".title-cell").click({ button: "right" });
  await expect(menu).toContainText("Alpha");
  await menu.getByRole("button", { name: /^Category/ }).click();
  await page.getByRole("option", { name: "Work" }).click();
  await expect(menu).toHaveCount(0);
  await expect(page.locator(".group-row", { hasText: "Work" })).toBeVisible();
  const categoryOf = async (title: string) => ((await (await page.request.get(`/hb/api/databases/${databaseId}/rows`)).json()) as { rows: { title: string; cells: Record<string, unknown> }[] }).rows.find((found) => found.title === title)?.cells[category.id];
  await expect.poll(() => categoryOf("Alpha")).toBe("w");

  // A second right-click moves the menu to the other row.
  await row("Beta").locator(".title-cell").click({ button: "right" });
  await expect(menu).toContainText("Beta");
  const firstTop = (await menu.boundingBox())!.y;
  // Alpha is above, in Work, where the open menu doesn't cover it.
  await row("Alpha").locator(".title-cell").click({ button: "right" });
  await expect(menu).toContainText("Alpha");
  expect((await menu.boundingBox())!.y).not.toBe(firstTop);
  await page.keyboard.press("Escape");

  // The copy goes right below its original.
  await row("Beta").locator(".title-cell").click({ button: "right" });
  await menu.getByRole("button", { name: "Duplicate" }).click();
  await expect(row("Beta \\(copy\\)")).toHaveCount(1);
  const order = await titles();
  expect(order.indexOf("Beta (copy)")).toBe(order.indexOf("Beta") + 1);

  // Trash at once, with Undo in sight.
  await row("Beta \\(copy\\)").locator(".title-cell").click({ button: "right" });
  await menu.getByRole("button", { name: "Move to trash" }).click();
  await expect(row("Beta \\(copy\\)")).toHaveCount(0);
  const undo = page.locator(".undo-bar");
  await expect(undo).toContainText("Moved to trash: Beta (copy)");
  await expect(undo).toBeInViewport();
  await undo.getByRole("button", { name: "Undo" }).click();
  await expect(row("Beta \\(copy\\)")).toHaveCount(1);

  // The ⋯ opens the same menu, and closing it goes back to the ⋯.
  await row("Gamma").hover();
  const actions = row("Gamma").getByRole("button", { name: "Actions for Gamma" });
  await actions.click();
  await expect(menu).toContainText("Gamma");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(actions).toBeFocused();
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("each card has a ⋯ for its menu, and each group a + that files the new row", async ({ page }) => {
    const created = (await (await page.request.post("/hb/api/databases", { data: { title: `Phone menu ${unique()}` } })).json()) as DatabaseInfo;
    const databaseId = created.database.id;
    const category = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Category", type: "select", config: { options: [{ id: "w", name: "Work", color: "blue" }] } } })).json()) as { id: string };
    await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "On the go", cells: { [category.id]: "w" } } });
    await page.request.patch(`/hb/api/views/${created.views[0]!.id}`, { data: { config: { groupBy: category.id } } });
    await page.goto(`/p/${databaseId}`);

    const card = page.locator(".list-row", { hasText: "On the go" });
    const actions = card.getByRole("button", { name: "Actions for On the go" });
    await expect(actions).toBeVisible();
    await actions.tap();
    const menu = page.locator(".popover", { has: page.locator(".row-menu") });
    await expect(menu.getByRole("button", { name: "Duplicate" })).toBeVisible();
    // The ⋯ sits in the card's corner rather than making the card taller.
    const box = (await card.boundingBox())!;
    expect(box.height).toBeLessThan(110);
    await page.keyboard.press("Escape");

    await page.locator(".list-group", { hasText: "Work" }).getByRole("button", { name: "New row in Work" }).tap();
    await expect(page.locator(".list-group", { hasText: "Work" }).locator(".list-row")).toHaveCount(2);
  });
});

test("a view grouped by a link names each group after the rows it links to", async ({ page }) => {
  const clients = (await (await page.request.post("/hb/api/databases", { data: { title: `Clients ${unique()}` } })).json()) as DatabaseInfo;
  const acme = (await (await page.request.post(`/hb/api/databases/${clients.database.id}/rows`, { data: { title: "Acme" } })).json()) as { row: { id: string } };
  const meetings = (await (await page.request.post("/hb/api/databases", { data: { title: `Meetings ${unique()}` } })).json()) as DatabaseInfo;
  const client = (await (await page.request.post(`/hb/api/databases/${meetings.database.id}/properties`, { data: { name: "Client", type: "relation", config: { databaseId: clients.database.id } } })).json()) as { id: string };
  await page.request.post(`/hb/api/databases/${meetings.database.id}/rows`, { data: { title: "Kickoff", cells: { [client.id]: [acme.row.id] } } });
  await page.request.patch(`/hb/api/views/${meetings.views[0]!.id}`, { data: { config: { groupBy: client.id } } });
  await page.goto(`/p/${meetings.database.id}`);
  await expect(page.locator(".group-row")).toHaveText(/Acme/);
  await expect(page.locator(".group-row")).not.toContainText(acme.row.id);
  // A new meeting from that group links to the same client.
  await page.getByRole("button", { name: "New row in Acme" }).click();
  await expect(page.locator(".group-row", { hasText: "Acme" })).toContainText("2");
});

test("the row menu works from a calendar, and fits what the view groups by", async ({ page }) => {
  const created = (await (await page.request.post("/hb/api/databases", { data: { title: `Menu kinds ${unique()}` } })).json()) as DatabaseInfo;
  const databaseId = created.database.id;
  const viewId = created.views[0]!.id;
  const due = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Due", type: "date" } })).json()) as { id: string };
  const done = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Done", type: "checkbox" } })).json()) as { id: string };
  const owner = (await (await page.request.post(`/hb/api/databases/${databaseId}/properties`, { data: { name: "Owner", type: "text" } })).json()) as { id: string };
  const today = new Date();
  const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  await page.request.post(`/hb/api/databases/${databaseId}/rows`, { data: { title: "Dated", cells: { [due.id]: { start: day }, [owner.id]: "Sam" } } });
  const menu = page.locator(".popover", { has: page.locator(".row-menu") });

  await page.request.post(`/hb/api/databases/${databaseId}/views`, { data: { type: "calendar", name: "Cal", config: { dateProperty: due.id } } });
  await page.goto(`/p/${databaseId}`);
  await page.getByRole("tab", { name: "Cal" }).click();
  await page.locator(".calendar-item", { hasText: "Dated" }).click({ button: "right" });
  await expect(menu).toContainText("Dated");
  await page.keyboard.press("Escape");

  // Grouped by a checkbox, the menu ticks it rather than opening a text box.
  await page.request.patch(`/hb/api/views/${viewId}`, { data: { config: { groupBy: done.id } } });
  await page.getByRole("tab", { name: created.views[0]!.name }).click();
  await page.locator(".db-table .title-cell", { hasText: "Dated" }).click({ button: "right" });
  await menu.getByRole("button", { name: "Tick Done" }).click();
  await expect.poll(async () => ((await (await page.request.get(`/hb/api/databases/${databaseId}/rows`)).json()) as { rows: { cells: Record<string, unknown> }[] }).rows[0]!.cells[done.id]).toBe(true);

  // Grouped by text, the menu says what the row has.
  await page.request.patch(`/hb/api/views/${viewId}`, { data: { config: { groupBy: owner.id } } });
  await page.reload();
  await page.locator(".db-table .title-cell", { hasText: "Dated" }).click({ button: "right" });
  await expect(menu.getByRole("button", { name: /^Owner/ })).toContainText("Sam");
  await menu.getByRole("button", { name: /^Owner/ }).click();
  await expect(menu.getByRole("textbox")).toBeFocused();
});
