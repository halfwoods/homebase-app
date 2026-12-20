import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import * as Y from "yjs";
import { buildApp } from "./app.js";
import { BODY_FIELD, projectBody, storeBody } from "./body.js";
import { createDatabase, createProperty, createRow, getRow, listProperties, listViews, queryDatabase, setCell, updateProperty } from "./databases.js";
import { backlinks, createPage, emptyTrash, getPage, listPages, searchPages, trashPage, updatePage } from "./pages.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
let dataDir: string;
let built: Built;
let headers: Record<string, string>;

const db = () => built.db;

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement("paragraph");
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

const bodyText = (id: string) => (db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(id) as { text: string } | undefined)?.text;

async function post(url: string, payload: unknown = {}) {
  const res = await built.app.inject({ method: "POST", url, headers, payload: payload as object });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "homebase-moves-"));
  built = await buildApp({ dataDir });
  const res = await built.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "owner@example.test", password: "correct horse battery" } });
  headers = { cookie: `${res.cookies[0]!.name}=${res.cookies[0]!.value}` };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await built.app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("moving a row to another database", () => {
  function twoTables() {
    const from = createDatabase(db(), { title: "From" }).database.id;
    const to = createDatabase(db(), { title: "To" }).database.id;
    return { from, to };
  }

  it("carries values to matching columns, options by name, and keeps the row's identity", async () => {
    const { from, to } = twoTables();
    const fromStage = createProperty(db(), from, { name: "Stage", type: "select", config: { options: [{ id: "a", name: "Open", color: "green" }, { id: "b", name: "Waiting", color: "red" }] } });
    const toStage = createProperty(db(), to, { name: "Stage", type: "select", config: { options: [{ id: "z", name: "open" }] } });
    const fromNote = createProperty(db(), from, { name: "Note", type: "text" });
    const toNote = createProperty(db(), to, { name: "note", type: "text" });
    const fromCount = createProperty(db(), from, { name: "Count", type: "number" });
    const toCount = createProperty(db(), to, { name: "Count", type: "text" });
    const first = createRow(db(), from, { title: "First", cells: { [fromStage.id]: "a", [fromNote.id]: "hello", [fromCount.id]: 3 } });
    const second = createRow(db(), from, { title: "Second", cells: { [fromStage.id]: "b" } });
    const other = createPage(db(), { title: "Linker" });
    const linking = new Y.Doc();
    const element = new Y.XmlElement("pageRef");
    element.setAttribute("pageId", first.id);
    linking.getXmlFragment(BODY_FIELD).insert(0, [element]);
    storeBody(db(), other.id, linking);

    expect((await post(`/hb/api/rows/${first.id}/move`, { databaseId: to })).status).toBe(200);
    expect((await post(`/hb/api/rows/${second.id}/move`, { databaseId: to })).status).toBe(200);

    expect(getPage(db(), first.id)).toMatchObject({ database_id: to, parent_id: to, title: "First" });
    const moved = getRow(db(), first.id).row;
    expect(moved.cells).toEqual({ [toStage.id]: "z", [toNote.id]: "hello", [toCount.id]: "3" });
    // "Waiting" wasn't an option here, so it joined the column, color included.
    const added = listProperties(db(), to).find((property) => property.id === toStage.id)!.config.options!.find((option) => option.name === "Waiting")!;
    expect(added.color).toBe("red");
    expect(getRow(db(), second.id).row.cells[toStage.id]).toBe(added.id);
    expect(backlinks(db(), first.id).map((link) => link.id)).toEqual([other.id]);
    expect(queryDatabase(db(), from).rows).toHaveLength(0);
    expect(queryDatabase(db(), to).rows.map((row) => row.title)).toEqual(["First", "Second"]);
  });

  it("puts a value with no matching column in the body, and keeps a record of the move", async () => {
    const { from, to } = twoTables();
    const effort = createProperty(db(), from, { name: "Effort", type: "select", config: { options: [{ id: "a", name: "Heavy" }] } });
    const due = createProperty(db(), from, { name: "Due", type: "date" });
    const row = createRow(db(), from, { title: "Row", cells: { [effort.id]: "a", [due.id]: { start: "2026-05-01" } } });
    storeBody(db(), row.id, (() => {
      const doc = new Y.Doc();
      doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("Existing body")]);
      return doc;
    })());
    const plan = (await built.app.inject({ url: `/hb/api/rows/${row.id}/move?to=${to}`, headers })).json();
    expect(plan.toBody).toHaveLength(2);
    expect(plan.toBody).toEqual(expect.arrayContaining([{ name: "Effort", text: "Heavy" }, { name: "Due", text: "2026-05-01" }]));

    await post(`/hb/api/rows/${row.id}/move`, { databaseId: to });
    expect(bodyText(row.id)).toContain("Existing body");
    expect(bodyText(row.id)).toContain("Effort: Heavy");
    expect(bodyText(row.id)).toContain("Due: 2026-05-01");
    const record = db().prepare("SELECT reason, data FROM schema_snapshot WHERE reason LIKE 'row moved%'").get() as { reason: string; data: string };
    expect(record.reason).toBe(`row moved to ${to}`);
    expect(JSON.parse(record.data).cells).toHaveLength(2);
  });

  it("moves nothing at all if saving the body fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { from, to } = twoTables();
    const effort = createProperty(db(), from, { name: "Effort", type: "text" });
    const row = createRow(db(), from, { title: "Row", cells: { [effort.id]: "Heavy" } });
    db().exec("CREATE TRIGGER no_bodies BEFORE INSERT ON page_body BEGIN SELECT RAISE(ABORT, 'no room'); END;");
    expect((await post(`/hb/api/rows/${row.id}/move`, { databaseId: to })).status).toBe(500);
    db().exec("DROP TRIGGER no_bodies");
    expect(getPage(db(), row.id)!.database_id).toBe(from);
    expect(getRow(db(), row.id).row.cells[effort.id]).toBe("Heavy");
    expect(db().prepare("SELECT COUNT(*) AS n FROM schema_snapshot").get()).toEqual({ n: 0 });
  });

  it("carries a two-way relation across when the new table relates to the same place, and writes it down when it doesn't", async () => {
    const { from, to } = twoTables();
    const people = createDatabase(db(), { title: "People" }).database.id;
    const person = createRow(db(), people, { title: "Sam" });
    const knownFrom = createProperty(db(), from, { name: "Who", type: "relation", config: { databaseId: people, twoWay: true } });
    const knownTo = createProperty(db(), to, { name: "Who", type: "relation", config: { databaseId: people, twoWay: true } });
    const elsewhere = createProperty(db(), from, { name: "Also", type: "relation", config: { databaseId: people, twoWay: true } });
    const row = createRow(db(), from, { title: "Row", cells: { [knownFrom.id]: [person.id], [elsewhere.id]: [person.id] } });

    await post(`/hb/api/rows/${row.id}/move`, { databaseId: to });

    expect(getRow(db(), row.id).row.cells[knownTo.id]).toEqual([person.id]);
    const sam = getRow(db(), person.id).row.cells;
    const inverseOf = (id: string) => listProperties(db(), people).find((property) => property.config.syncedPropertyId === id)!.id;
    expect(sam[inverseOf(knownTo.id)]).toEqual([row.id]);
    expect(sam[inverseOf(knownFrom.id)]).toBeUndefined();
    expect(sam[inverseOf(elsewhere.id)]).toBeUndefined();
    expect(bodyText(row.id)).toContain("Also: Sam");
  });

  it("won't move a row other rows reach only through a one-way link, because those links would stop working", async () => {
    const { from, to } = twoTables();
    const linker = createDatabase(db(), { title: "Linker" }).database.id;
    const oneWay = createProperty(db(), linker, { name: "Target", type: "relation", config: { databaseId: from } });
    const row = createRow(db(), from, { title: "Row" });
    createRow(db(), linker, { title: "L", cells: { [oneWay.id]: [row.id] } });
    const plan = (await built.app.inject({ url: `/hb/api/rows/${row.id}/move?to=${to}`, headers })).json();
    expect(plan.incomingLinks).toBe(1);
    const res = await post(`/hb/api/rows/${row.id}/move`, { databaseId: to });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/links to this row/);
    expect(getPage(db(), row.id)!.database_id).toBe(from);
  });

  it("keeps a moved row's older versions, but doesn't let them touch its new columns", async () => {
    const { from, to } = twoTables();
    const note = createProperty(db(), from, { name: "Note", type: "text" });
    const toNote = createProperty(db(), to, { name: "Note", type: "text" });
    const row = createRow(db(), from, { title: "Row", cells: { [note.id]: "first" } });
    setCell(db(), row.id, note.id, "second");
    const { id: revision } = db().prepare("SELECT id FROM page_revision WHERE page_id = ?").get(row.id) as { id: number };
    await post(`/hb/api/rows/${row.id}/move`, { databaseId: to });
    expect((await post(`/hb/api/pages/${row.id}/revisions/${revision}/restore`)).status).toBe(200);
    expect(getRow(db(), row.id).row.cells[toNote.id]).toBe("second");
    // What the old column held is still in that version.
    const saved = db().prepare("SELECT cells FROM page_revision WHERE id = ?").get(revision) as { cells: string };
    expect(JSON.parse(saved.cells)[note.id]).toBe("first");
  });

  it("sends a value a column can't fully hold to the body, whole", async () => {
    const { from, to } = twoTables();
    const many = createProperty(db(), from, { name: "Tags", type: "multi_select", config: { options: [{ id: "a", name: "Red" }, { id: "b", name: "Blue" }] } });
    const toTags = createProperty(db(), to, { name: "Tags", type: "select", config: { options: [] } });
    const when = createProperty(db(), from, { name: "When", type: "date" });
    const toWhen = createProperty(db(), to, { name: "When", type: "text" });
    const files = createProperty(db(), from, { name: "Files", type: "file" });
    const toFiles = createProperty(db(), to, { name: "Files", type: "text" });
    const row = createRow(db(), from, { title: "Row", cells: { [many.id]: ["a", "b"], [when.id]: { start: "2026-05-01", end: "2026-05-09" }, [files.id]: [{ name: "site", url: "https://example.com/x" }] } });
    const single = createRow(db(), from, { title: "One tag", cells: { [many.id]: ["b"] } });

    await post(`/hb/api/rows/${row.id}/move`, { databaseId: to });
    await post(`/hb/api/rows/${single.id}/move`, { databaseId: to });

    expect(bodyText(row.id)).toContain("Tags: Red, Blue");
    const moved = getRow(db(), row.id).row.cells;
    expect(moved[toTags.id]).toBeUndefined();
    expect(moved[toWhen.id]).toBe("2026-05-01 → 2026-05-09");
    expect(moved[toFiles.id]).toBe("site (https://example.com/x)");
    // One choice fits a single-choice column.
    expect(getRow(db(), single.id).row.cells[toTags.id]).toBeTruthy();
  });

  it("gives each column one value, sending a second to the body", async () => {
    const { from, to } = twoTables();
    const elsewhere = createDatabase(db(), { title: "Elsewhere" }).database.id;
    const here = createProperty(db(), from, { name: "Note", type: "text" });
    const stray = createProperty(db(), elsewhere, { name: "note", type: "text" });
    const toNote = createProperty(db(), to, { name: "Note", type: "text" });
    const row = createRow(db(), from, { title: "Row", cells: { [here.id]: "mine" } });
    // A leftover cell from another table, as an old import can leave.
    db().prepare("INSERT INTO cell (page_id, property_id, value) VALUES (?, ?, ?)").run(row.id, stray.id, JSON.stringify("stray"));

    await post(`/hb/api/rows/${row.id}/move`, { databaseId: to });
    const kept = String(getRow(db(), row.id).row.cells[toNote.id]);
    const body = bodyText(row.id) ?? "";
    expect(["mine", "stray"]).toContain(kept);
    expect(body).toContain(kept === "mine" ? "stray" : "mine");
  });

  it("won't move a row into a table inside itself", async () => {
    const { from } = twoTables();
    const row = createRow(db(), from, { title: "Row" });
    const inside = createDatabase(db(), { title: "Inside", parent_id: row.id }).database.id;
    expect((await post(`/hb/api/rows/${row.id}/move`, { databaseId: inside })).status).toBe(400);
    expect(getPage(db(), row.id)!.database_id).toBe(from);
  });
});

describe("turning a page into a row", () => {
  it("keeps what's inside it and any card pointing at it, and leaves the sidebar", async () => {
    const host = createPage(db(), { title: "Host" });
    const child = createPage(db(), { title: "Idea", parent_id: host.id });
    const inner = createPage(db(), { title: "Inner", parent_id: child.id });
    storeBody(db(), child.id, (() => {
      const doc = new Y.Doc();
      doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("Idea text")]);
      return doc;
    })());
    const table = createDatabase(db(), { title: "Ideas" }).database.id;
    expect((await post(`/hb/api/pages/${child.id}/to-row`, { databaseId: table })).status).toBe(200);
    expect(getPage(db(), child.id)).toMatchObject({ database_id: table, parent_id: table });
    expect(getPage(db(), inner.id)!.parent_id).toBe(child.id);
    expect(bodyText(child.id)).toBe("Idea text");
    expect(queryDatabase(db(), table).rows.map((row) => row.title)).toEqual(["Idea"]);
    expect(listPages(db()).some((page) => page.id === child.id)).toBe(false);
  });

  it("refuses a database, a row and a table inside the page itself", async () => {
    const page = createPage(db(), { title: "Page" });
    const inside = createDatabase(db(), { title: "Inside", parent_id: page.id }).database.id;
    const table = createDatabase(db(), { title: "Table" }).database.id;
    const row = createRow(db(), table, { title: "Row" });
    expect((await post(`/hb/api/pages/${page.id}/to-row`, { databaseId: inside })).status).toBe(400);
    expect((await post(`/hb/api/pages/${inside}/to-row`, { databaseId: table })).status).toBe(400);
    expect((await post(`/hb/api/pages/${row.id}/to-row`, { databaseId: inside })).status).toBe(400);
  });
});

describe("turning a list into a table", () => {
  function linkedParagraph(text: string, ...hrefs: string[]) {
    const element = new Y.XmlElement("paragraph");
    const inline = new Y.XmlText();
    let at = 0;
    inline.insert(at, text);
    at += text.length;
    for (const href of hrefs) {
      inline.insert(at, ` ${href}`, { link: { href } });
      at += href.length + 1;
    }
    element.insert(0, [inline]);
    return element;
  }

  it("makes a row per item, keeps ticks and links, and holds nested items in the row", async () => {
    const page = createPage(db(), { title: "Books" });
    const doc = new Y.Doc();
    const heading = new Y.XmlElement("heading");
    heading.setAttribute("level", "2");
    heading.insert(0, [new Y.XmlText("To read")]);
    const list = new Y.XmlElement("taskList");
    const item = (checked: boolean, ...children: Y.XmlElement[]) => {
      const element = new Y.XmlElement("taskItem");
      element.setAttribute("checked", checked as unknown as string);
      element.insert(0, children);
      return element;
    };
    const nested = new Y.XmlElement("bulletList");
    const nestedItem = new Y.XmlElement("listItem");
    nestedItem.insert(0, [paragraph("A note under it")]);
    nested.insert(0, [nestedItem]);
    list.insert(0, [item(true, paragraph("Read this")), item(false, linkedParagraph("Linked", "https://example.com/a"), nested), item(false, linkedParagraph("Two links", "https://example.com/b", "https://example.com/c")), item(false, new Y.XmlElement("paragraph"))]);
    doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("Before"), heading, list, paragraph("After")]);
    storeBody(db(), page.id, doc);

    const res = await post(`/hb/api/pages/${page.id}/list-to-table`, { index: 2 });
    expect(res.status).toBe(200);
    expect(res.body.rows).toBe(3);
    const databaseId = res.body.databaseId as string;
    expect(getPage(db(), databaseId)!.title).toBe("To read");
    const properties = listProperties(db(), databaseId);
    const doneId = properties.find((property) => property.name === "Done")!.id;
    const linkId = properties.find((property) => property.name === "Link")!.id;
    const rows = queryDatabase(db(), databaseId).rows;
    expect(rows.map((row) => row.title)).toEqual(["Read this", "Linked https://example.com/a", "Two links https://example.com/b https://example.com/c"]);
    expect(rows[0]!.cells[doneId]).toBe(true);
    expect(rows[1]!.cells[linkId]).toBe("https://example.com/a");
    expect(bodyText(rows[1]!.id)).toContain("A note under it");
    // Two links won't fit in one cell, so the original line goes in the row as well.
    expect(rows[2]!.cells[linkId]).toBe("https://example.com/b");
    expect(bodyText(rows[2]!.id)).toContain("https://example.com/c");

    const stored = new Y.Doc();
    Y.applyUpdate(stored, (db().prepare("SELECT state FROM page_body WHERE page_id = ?").get(page.id) as { state: Buffer }).state);
    const fragment = stored.getXmlFragment(BODY_FIELD);
    expect(fragment.toArray().map((node) => (node as Y.XmlElement).nodeName)).toEqual(["paragraph", "heading", "pageRef", "paragraph"]);
    expect((fragment.get(2) as Y.XmlElement).getAttribute("pageId")).toBe(databaseId);
    expect((fragment.get(2) as Y.XmlElement).getAttribute("viewId")).toBe(listViews(db(), databaseId)[0]!.id);
    expect(projectBody(stored).text).toContain("After");
  });

  it("keeps a ticked item with no words, and a line with only a break in it", async () => {
    const page = createPage(db(), { title: "Odd items" });
    const doc = new Y.Doc();
    const list = new Y.XmlElement("taskList");
    const ticked = new Y.XmlElement("taskItem");
    ticked.setAttribute("checked", true as unknown as string);
    ticked.insert(0, [new Y.XmlElement("paragraph")]);
    const broken = new Y.XmlElement("taskItem");
    const onlyBreak = new Y.XmlElement("paragraph");
    onlyBreak.insert(0, [new Y.XmlElement("hardBreak")]);
    broken.insert(0, [onlyBreak]);
    const nothing = new Y.XmlElement("taskItem");
    nothing.insert(0, [new Y.XmlElement("paragraph")]);
    list.insert(0, [ticked, broken, nothing]);
    doc.getXmlFragment(BODY_FIELD).insert(0, [list]);
    storeBody(db(), page.id, doc);
    const res = await post(`/hb/api/pages/${page.id}/list-to-table`, { index: 0 });
    expect(res.body.rows).toBe(2);
  });

  it("refuses if what's at that position isn't the list the person was looking at", async () => {
    const page = createPage(db(), { title: "Shifting" });
    const doc = new Y.Doc();
    const list = new Y.XmlElement("bulletList");
    const item = new Y.XmlElement("listItem");
    item.insert(0, [paragraph("Actual first item")]);
    list.insert(0, [item]);
    doc.getXmlFragment(BODY_FIELD).insert(0, [list]);
    storeBody(db(), page.id, doc);
    const wrong = await post(`/hb/api/pages/${page.id}/list-to-table`, { index: 0, expected: { type: "bulletList", items: 1, firstItem: "Something else" } });
    expect(wrong.status).toBe(409);
    expect(bodyText(page.id)).toBe("Actual first item");
    const right = await post(`/hb/api/pages/${page.id}/list-to-table`, { index: 0, expected: { type: "bulletList", items: 1, firstItem: "Actual first item" } });
    expect(right.status).toBe(200);
  });

  it("refuses something that isn't a list, and changes nothing", async () => {
    const page = createPage(db(), { title: "Plain" });
    const doc = new Y.Doc();
    doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("Just words")]);
    storeBody(db(), page.id, doc);
    const before = listPages(db()).length;
    expect((await post(`/hb/api/pages/${page.id}/list-to-table`, { index: 0 })).status).toBe(400);
    expect((await post(`/hb/api/pages/${page.id}/list-to-table`, { index: 9 })).status).toBe(400);
    expect(listPages(db())).toHaveLength(before);
    expect(bodyText(page.id)).toBe("Just words");
  });
});

describe("acting on many rows", () => {
  it("sets a value, trashes, and moves, reporting any that can't", async () => {
    const table = createDatabase(db(), { title: "Many" }).database.id;
    const other = createDatabase(db(), { title: "Other" }).database.id;
    const note = createProperty(db(), table, { name: "Note", type: "text" });
    const linker = createDatabase(db(), { title: "Linker" }).database.id;
    const oneWay = createProperty(db(), linker, { name: "Target", type: "relation", config: { databaseId: table } });
    const rows = ["A", "B", "C", "D"].map((title) => createRow(db(), table, { title }));
    createRow(db(), linker, { title: "L", cells: { [oneWay.id]: [rows[3]!.id] } });

    const set = await post("/hb/api/rows/bulk", { rowIds: [rows[0]!.id, rows[1]!.id], action: "set", propertyId: note.id, value: "same" });
    expect(set.body).toEqual({ changed: 2, blocked: [] });
    expect(getRow(db(), rows[1]!.id).row.cells[note.id]).toBe("same");

    // Bad input leaves the others untouched.
    expect((await post("/hb/api/rows/bulk", { rowIds: [rows[0]!.id, "missing"], action: "set", propertyId: note.id, value: "other" })).status).toBe(404);
    expect(getRow(db(), rows[0]!.id).row.cells[note.id]).toBe("same");

    const moved = await post("/hb/api/rows/bulk", { rowIds: [rows[2]!.id, rows[3]!.id], action: "move", databaseId: other });
    expect(moved.body.changed).toBe(1);
    expect((moved.body.blocked as unknown[]).length).toBe(1);
    expect(getPage(db(), rows[2]!.id)!.database_id).toBe(other);
    expect(getPage(db(), rows[3]!.id)!.database_id).toBe(table);

    expect((await post("/hb/api/rows/bulk", { rowIds: [rows[0]!.id, rows[1]!.id], action: "trash" })).body.changed).toBe(2);
    expect(getPage(db(), rows[0]!.id)!.trashed_at).not.toBeNull();
    expect(queryDatabase(db(), table).rows.map((row) => row.title)).toEqual(["D"]);
    expect((await post("/hb/api/rows/bulk", { rowIds: [], action: "trash" })).status).toBe(400);
  });

  it("says which rows moved even when the trouble is the disk", async () => {
    const table = createDatabase(db(), { title: "Many" }).database.id;
    const other = createDatabase(db(), { title: "Other" }).database.id;
    const note = createProperty(db(), table, { name: "Note", type: "text" });
    const plain = createRow(db(), table, { title: "No body needed" });
    const needsBody = createRow(db(), table, { title: "Needs a body", cells: { [note.id]: "words" } });
    db().exec("CREATE TRIGGER no_bodies BEFORE INSERT ON page_body BEGIN SELECT RAISE(ABORT, 'no room'); END;");
    const res = await post("/hb/api/rows/bulk", { rowIds: [plain.id, needsBody.id], action: "move", databaseId: other });
    db().exec("DROP TRIGGER no_bodies");
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(1);
    expect(res.body.blocked).toEqual([{ id: needsBody.id, reason: "It couldn't be saved" }]);
    expect(getPage(db(), plain.id)!.database_id).toBe(other);
    expect(getPage(db(), needsBody.id)!.database_id).toBe(table);
  });
});

describe("emptying the trash", () => {
  it("needs the typed phrase", async () => {
    const page = createPage(db(), { title: "Gone" });
    trashPage(db(), page.id);
    expect((await post("/hb/api/trash/empty", {})).status).toBe(400);
    expect((await post("/hb/api/trash/empty", { confirm: "yes" })).status).toBe(400);
    expect(getPage(db(), page.id)).toBeDefined();
  });

  it("removes trashed pages and everything of theirs, and nothing else", async () => {
    const keep = createPage(db(), { title: "Keep" });
    const doomed = createPage(db(), { title: "Doomed searchword" });
    const child = createPage(db(), { title: "Doomed child", parent_id: doomed.id });
    const doc = new Y.Doc();
    const reference = new Y.XmlElement("pageRef");
    reference.setAttribute("pageId", keep.id);
    doc.getXmlFragment(BODY_FIELD).insert(0, [reference]);
    storeBody(db(), doomed.id, doc);
    const keepDoc = new Y.Doc();
    const back = new Y.XmlElement("pageRef");
    back.setAttribute("pageId", doomed.id);
    keepDoc.getXmlFragment(BODY_FIELD).insert(0, [back, paragraph("still here")]);
    storeBody(db(), keep.id, keepDoc);
    const table = createDatabase(db(), { title: "Doomed table", parent_id: doomed.id }).database.id;
    const stage = createProperty(db(), table, { name: "Stage", type: "text" });
    const row = createRow(db(), table, { title: "Doomed row", cells: { [stage.id]: "x" } });
    const live = createDatabase(db(), { title: "Live" }).database.id;
    const relation = createProperty(db(), live, { name: "To doomed", type: "relation", config: { databaseId: table } });
    const other = createDatabase(db(), { title: "Survivor" }).database.id;
    const survivor = createRow(db(), other, { title: "Stays" });
    const liveRow = createRow(db(), live, { title: "L", cells: { [relation.id]: [row.id] } });
    const linkPage = createPage(db(), { title: "Link to doomed db" });
    db().prepare("UPDATE page SET linked_database_id = ? WHERE id = ?").run(table, linkPage.id);
    updatePage(db(), keep.id, { title: "Keep renamed" });

    trashPage(db(), doomed.id);
    const res = await post("/hb/api/trash/empty", { confirm: "empty trash" });
    expect(res.status).toBe(200);
    expect(res.body.pages).toBe(4);

    for (const id of [doomed.id, child.id, table, row.id]) expect(getPage(db(), id)).toBeUndefined();
    expect(db().pragma("foreign_key_check")).toEqual([]);
    expect(db().pragma("integrity_check", { simple: true })).toBe("ok");
    expect(searchPages(db(), "searchword")).toEqual([]);
    expect(getPage(db(), keep.id)!.title).toBe("Keep renamed");
    expect(bodyText(keep.id)).toContain("still here");
    expect(getPage(db(), survivor.id)).toBeDefined();
    expect(getRow(db(), liveRow.id).row.cells[relation.id]).toBeUndefined();
    expect(getPage(db(), linkPage.id)!.linked_database_id).toBeNull();
    expect(backlinks(db(), keep.id)).toEqual([]);
  });

  it("moves a live page out from under a trashed one, and won't orphan a live row", async () => {
    const doomed = createPage(db(), { title: "Doomed" });
    const kid = createPage(db(), { title: "Kid", parent_id: doomed.id });
    trashPage(db(), doomed.id);
    db().prepare("UPDATE page SET trashed_at = NULL WHERE id = ?").run(kid.id);
    emptyTrash(db());
    expect(getPage(db(), kid.id)).toMatchObject({ parent_id: null, title: "Kid" });

    const table = createDatabase(db(), { title: "T" }).database.id;
    const row = createRow(db(), table, { title: "R" });
    trashPage(db(), table);
    db().prepare("UPDATE page SET trashed_at = NULL WHERE id = ?").run(row.id);
    expect((await post("/hb/api/trash/empty", { confirm: "empty trash" })).status).toBe(409);
    expect(getPage(db(), table)).toBeDefined();
    expect(getPage(db(), row.id)).toBeDefined();
  });

  it("doesn't let a new page go under a trashed one", async () => {
    const doomed = createPage(db(), { title: "Doomed" });
    const page = createPage(db(), { title: "Page" });
    trashPage(db(), doomed.id);
    expect((await post("/hb/api/pages", { parent_id: doomed.id, title: "Kid" })).status).toBe(400);
    const moved = await built.app.inject({ method: "PATCH", url: `/hb/api/pages/${page.id}`, headers, payload: { parent_id: doomed.id } });
    expect(moved.statusCode).toBe(409);
  });
});

describe("searching inside cells", () => {
  it("finds text, numbers, options and dates, says where, and keeps up with edits", () => {
    const table = createDatabase(db(), { title: "Findable" }).database.id;
    const note = createProperty(db(), table, { name: "Note", type: "text" });
    const stage = createProperty(db(), table, { name: "Stage", type: "select", config: { options: [{ id: "o1", name: "Marmalade" }] } });
    const tags = createProperty(db(), table, { name: "Tags", type: "multi_select", config: { options: [{ id: "t1", name: "Rhubarb" }] } });
    const row = createRow(db(), table, { title: "Plain title", cells: { [note.id]: "Something about pelicans here", [stage.id]: "o1", [tags.id]: ["t1"] } });

    const found = searchPages(db(), "pelicans");
    expect(found.map((result) => result.id)).toEqual([row.id]);
    expect(found[0]!.snippet).toContain("pelicans");
    expect(searchPages(db(), "marmalade").map((result) => result.id)).toEqual([row.id]);
    expect(searchPages(db(), "rhubarb").map((result) => result.id)).toEqual([row.id]);

    setCell(db(), row.id, note.id, "Now about herons");
    expect(searchPages(db(), "pelicans")).toEqual([]);
    expect(searchPages(db(), "herons").map((result) => result.id)).toEqual([row.id]);

    updateProperty(db(), stage.id, { config: { options: [{ id: "o1", name: "Quince" }] } });
    expect(searchPages(db(), "marmalade")).toEqual([]);
    expect(searchPages(db(), "quince").map((result) => result.id)).toEqual([row.id]);

    updateProperty(db(), note.id, { type: "number" });
    expect(searchPages(db(), "herons")).toEqual([]);

    trashPage(db(), row.id);
    expect(searchPages(db(), "quince")).toEqual([]);
  });

  it("is rebuilt on upgrade, keeping each page's number", async () => {
    const table = createDatabase(db(), { title: "Upgrade" }).database.id;
    const note = createProperty(db(), table, { name: "Note", type: "text" });
    const row = createRow(db(), table, { title: "Older row", cells: { [note.id]: "Lichen" } });
    const page = createPage(db(), { title: "Older page" });
    const doc = new Y.Doc();
    doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("Body words")]);
    storeBody(db(), page.id, doc);
    const { seq } = db().prepare("SELECT seq FROM page WHERE id = ?").get(row.id) as { seq: number };
    db().exec("DROP TABLE page_fts; CREATE VIRTUAL TABLE page_fts USING fts5(title, body, tokenize = 'porter unicode61'); INSERT INTO page_fts (rowid, title, body) SELECT seq, title, '' FROM page; ALTER TABLE page_revision DROP COLUMN cells_database; DROP TABLE api_token; DROP TABLE user_setting; DROP TABLE link_preview; ALTER TABLE page_body DROP COLUMN first_image;");
    db().pragma("user_version = 5");
    await built.app.close();
    built = await buildApp({ dataDir });
    expect(searchPages(db(), "lichen").map((result) => result.id)).toEqual([row.id]);
    expect(searchPages(db(), "words").map((result) => result.id)).toEqual([page.id]);
    expect(db().prepare("SELECT rowid FROM page_fts WHERE page_fts MATCH 'lichen'").get()).toEqual({ rowid: seq });
    expect(db().pragma("user_version", { simple: true })).toBe(8);
  });

  it("rolls the upgrade back whole if it fails", async () => {
    const page = createPage(db(), { title: "Searchable before" });
    // A cell that can't be read as JSON makes the rebuild stop partway through.
    const table = createDatabase(db(), { title: "T" }).database.id;
    const note = createProperty(db(), table, { name: "Note", type: "text" });
    const row = createRow(db(), table, { title: "R" });
    db().prepare("INSERT INTO cell (page_id, property_id, value) VALUES (?, ?, ?)").run(row.id, note.id, "not json");
    db().exec("DROP TABLE page_fts; CREATE VIRTUAL TABLE page_fts USING fts5(title, body, tokenize = 'porter unicode61'); INSERT INTO page_fts (rowid, title, body) SELECT seq, title, '' FROM page; ALTER TABLE page_revision DROP COLUMN cells_database; DROP TABLE api_token; DROP TABLE user_setting; DROP TABLE link_preview; ALTER TABLE page_body DROP COLUMN first_image;");
    db().pragma("user_version = 5");
    await built.app.close();
    await expect(buildApp({ dataDir })).rejects.toThrow();
    const check = new Database(join(dataDir, "homebase.db"));
    expect(check.pragma("user_version", { simple: true })).toBe(5);
    expect(check.prepare("SELECT name FROM pragma_table_info('page_revision') WHERE name = 'cells_database'").get()).toBeUndefined();
    expect(check.prepare("SELECT title FROM page_fts WHERE page_fts MATCH 'searchable'").get()).toEqual({ title: "Searchable before" });
    check.prepare("DELETE FROM cell WHERE value = 'not json'").run();
    check.close();
    built = await buildApp({ dataDir });
    expect(searchPages(db(), "searchable").map((result) => result.id)).toEqual([page.id]);
  });
});

describe("serving the app", () => {
  it("sends finished compressed files, lets hashed ones be kept, and checks the rest", async () => {
    await built.app.close();
    const webDir = join(dataDir, "web");
    mkdirSync(join(webDir, "assets"), { recursive: true });
    writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Homebase</title>");
    writeFileSync(join(webDir, "index.html.br"), "pretend brotli html");
    writeFileSync(join(webDir, "assets", "index-abc.js"), "console.log(1)");
    writeFileSync(join(webDir, "assets", "index-abc.js.br"), "pretend brotli js");
    writeFileSync(join(webDir, "assets", "index-abc.js.gz"), "pretend gzip js");
    writeFileSync(join(webDir, "manifest.webmanifest"), "{}");
    built = await buildApp({ dataDir: join(dataDir, "second"), webDir, buildId: null });

    const js = await built.app.inject({ url: "/assets/index-abc.js", headers: { "accept-encoding": "br, gzip" } });
    expect(js.statusCode).toBe(200);
    expect(js.headers["content-encoding"]).toBe("br");
    expect(js.body).toBe("pretend brotli js");
    expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(String(js.headers.vary).toLowerCase()).toContain("accept-encoding");

    const page = await built.app.inject({ url: "/p/some-page", headers: { "accept-encoding": "br" } });
    expect(page.statusCode).toBe(200);
    expect(page.headers["cache-control"]).toBe("no-cache");

    const plain = await built.app.inject({ url: "/assets/index-abc.js", headers: { "accept-encoding": "identity" } });
    expect(plain.body).toBe("console.log(1)");

    expect((await built.app.inject({ url: "/manifest.webmanifest" })).headers["cache-control"]).toBe("no-cache");
  });

  it("compresses a large answer, but not an uploaded file", async () => {
    const table = createDatabase(db(), { title: "Big" }).database.id;
    for (let index = 0; index < 40; index++) createRow(db(), table, { title: `A fairly long row title, number ${index}` });
    const res = await built.app.inject({ url: `/hb/api/databases/${table}/rows`, headers: { ...headers, "accept-encoding": "br" } });
    expect(res.headers["content-encoding"]).toBe("br");
    const small = await built.app.inject({ url: "/hb/api/session", headers: { ...headers, "accept-encoding": "br" } });
    expect(small.headers["content-encoding"]).toBeUndefined();
  });
});
