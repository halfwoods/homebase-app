import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { BODY_FIELD, loadBody, projectBody, storeBody } from "./body.js";
import { openDb, type Db } from "./db.js";
import {
  DatabaseError,
  createDatabase,
  createProperty,
  createRow,
  createView,
  deleteProperty,
  deleteView,
  duplicatePage,
  getDatabase,
  getProperty,
  getRow,
  listProperties,
  listViews,
  queryDatabase,
  setCell,
  updateProperty,
  updateView,
  type FilterGroup,
} from "./databases.js";
import { backlinks, createPage, getPage, homeFor, listPages, listTrash, recordVisit, restorePage, searchPages, setFavorite, trashPage, updatePage } from "./pages.js";

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "homebase-db-"));
  db = openDb(dir);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function newDatabase(title = "Tasks") {
  const { database, views } = createDatabase(db, { title });
  return { id: database.id, viewId: views[0]!.id };
}

const cell = (rowId: string, propertyId: string) => getRow(db, rowId).row.cells[propertyId];
const computed = (rowId: string, propertyId: string) => getRow(db, rowId).row.computed[propertyId];

function filterTitles(databaseId: string, viewId: string, filter: FilterGroup): string[] {
  updateView(db, viewId, { config: { filter } });
  return queryDatabase(db, databaseId, viewId).rows.map((row) => row.title);
}

const CURRENT_SCHEMA = 9;

describe("migration", () => {
  it("upgrades a version 1 database in place, keeping page identity and search", () => {
    db.close();
    const legacyDir = join(dir, "legacy");
    db = openDb(legacyDir);
    const page = createPage(db, { title: "Older page" });
    const before = db.prepare("SELECT seq FROM page WHERE id = ?").get(page.id) as { seq: number };
    db.exec(`
      DROP TRIGGER page_row_insert; DROP TRIGGER page_row_update;
      DROP TABLE api_token; DROP TABLE user_setting; DROP TABLE link_preview; ALTER TABLE page_body DROP COLUMN first_image;
      ALTER TABLE page_revision DROP COLUMN cells; ALTER TABLE page_revision DROP COLUMN cells_database;
      DROP TABLE favorite; DROP TABLE page_visit; ALTER TABLE page DROP COLUMN cover;
      DROP TABLE cell; DROP TABLE property; DROP TABLE view; DROP TABLE schema_snapshot; DROP TABLE import_source; DROP TABLE import_baseline; DROP TABLE import_row_baseline;
      DROP INDEX page_database;
      ALTER TABLE page DROP COLUMN is_database; ALTER TABLE page DROP COLUMN database_id; ALTER TABLE page DROP COLUMN linked_database_id;
    `);
    db.pragma("user_version = 1");
    db.close();

    db = openDb(legacyDir);
    expect(db.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA);
    expect(getPage(db, page.id)?.title).toBe("Older page");
    expect((db.prepare("SELECT seq FROM page WHERE id = ?").get(page.id) as { seq: number }).seq).toBe(before.seq);
    expect(searchPages(db, "older").map((r) => r.id)).toEqual([page.id]);
    db.close();
    db = openDb(legacyDir);
    expect(db.pragma("user_version", { simple: true })).toBe(CURRENT_SCHEMA);
  });

  it("rolls back a failed migration, leaving the database usable at the old version", () => {
    db.close();
    const path = join(dir, "homebase.db");
    const raw = new Database(path);
    raw.pragma("user_version = 1");
    // A clashing object makes the migration fail midway.
    raw.exec("CREATE TABLE IF NOT EXISTS clash_marker (id TEXT)");
    raw.exec("DROP TRIGGER page_row_insert; DROP TRIGGER page_row_update; DROP TABLE cell; DROP TABLE view; DROP TABLE schema_snapshot; DROP TABLE import_source; DROP INDEX page_database;");
    raw.exec("ALTER TABLE page DROP COLUMN is_database; ALTER TABLE page DROP COLUMN database_id; ALTER TABLE page DROP COLUMN linked_database_id;");
    // The property table is left behind on purpose, so CREATE TABLE property fails.
    raw.close();
    expect(() => openDb(dir)).toThrow(/already exists/);
    const check = new Database(path);
    expect(check.pragma("user_version", { simple: true })).toBe(1);
    expect(check.prepare("SELECT name FROM pragma_table_info('page') WHERE name = 'is_database'").get()).toBeUndefined();
    check.close();
    db = new Database(":memory:");
  });
});

describe("rows stay inside their database", () => {
  it("is enforced by the database itself, even against direct writes", () => {
    const { id } = newDatabase();
    const row = createRow(db, id, { title: "Row" });
    const other = createPage(db, { title: "Elsewhere" });
    expect(() => db.prepare("UPDATE page SET parent_id = ? WHERE id = ?").run(other.id, row.id)).toThrow(/stay inside its database/);
    expect(() => db.prepare("UPDATE page SET database_id = ? WHERE id = ?").run(other.id, other.id)).toThrow(/stay inside its database/);
    expect(getPage(db, row.id)?.parent_id).toBe(id);
  });

  it("refuses moves in and out through the page layer, but allows reordering", () => {
    const { id } = newDatabase();
    const row = createRow(db, id, { title: "Row" });
    const other = createPage(db, { title: "Elsewhere" });
    expect(() => updatePage(db, row.id, { parent_id: other.id })).toThrow(/can't be moved out/);
    expect(() => updatePage(db, other.id, { parent_id: id })).toThrow(/can't be moved into/);
    expect(updatePage(db, row.id, { position: 5.5 }).position).toBe(5.5);
  });

  it("keeps rows out of the page tree but searchable", () => {
    const { id } = newDatabase();
    const row = createRow(db, id, { title: "Findable okapi" });
    expect(listPages(db).map((p) => p.id)).toEqual([id]);
    expect(searchPages(db, "okapi").map((r) => r.id)).toEqual([row.id]);
  });

  it("trashes rows with their database, lists only the database, and restores them together", () => {
    const { id, viewId } = newDatabase();
    createRow(db, id, { title: "One" });
    createRow(db, id, { title: "Two" });
    trashPage(db, id);
    expect(listPages(db, true).map((p) => p.id)).toEqual([id]);
    restorePage(db, id);
    expect(queryDatabase(db, id, viewId).rows).toHaveLength(2);
  });

  it("refuses to restore a row while its database is in the trash", async () => {
    const { id, viewId } = newDatabase();
    const row = createRow(db, id, { title: "Alone" });
    trashPage(db, row.id);
    expect(queryDatabase(db, id, viewId).rows).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 3));
    trashPage(db, id);
    expect(() => restorePage(db, row.id)).toThrow(/Restore the database first/);
    expect(getPage(db, row.id)?.parent_id).toBe(id);
    restorePage(db, id);
    // It was trashed separately, so restoring the database doesn't bring it back.
    expect(queryDatabase(db, id, viewId).rows).toHaveLength(0);
    restorePage(db, row.id);
    expect(queryDatabase(db, id, viewId).rows).toHaveLength(1);
  });
});

describe("cells", () => {
  it("validates each type, and clears a cell when given an empty value", () => {
    const { id } = newDatabase();
    const row = createRow(db, id, { title: "Row" });
    const number = createProperty(db, id, { name: "Count", type: "number" });
    const text = createProperty(db, id, { name: "Note", type: "text" });
    const check = createProperty(db, id, { name: "Done", type: "checkbox" });
    const date = createProperty(db, id, { name: "Due", type: "date" });
    const url = createProperty(db, id, { name: "Link", type: "url" });

    setCell(db, row.id, number.id, 5);
    expect(cell(row.id, number.id)).toBe(5);
    expect(() => setCell(db, row.id, number.id, "five")).toThrow(/needs a number/);
    expect(() => setCell(db, row.id, number.id, Infinity)).toThrow(/needs a number/);

    setCell(db, row.id, text.id, "hello");
    setCell(db, row.id, text.id, "");
    expect(cell(row.id, text.id)).toBeUndefined();

    setCell(db, row.id, check.id, true);
    expect(cell(row.id, check.id)).toBe(true);
    setCell(db, row.id, check.id, false);
    expect(cell(row.id, check.id)).toBeUndefined();

    setCell(db, row.id, date.id, { start: "2026-03-01", end: "2026-03-05" });
    expect(cell(row.id, date.id)).toEqual({ start: "2026-03-01", end: "2026-03-05" });
    expect(() => setCell(db, row.id, date.id, { start: "not a date" })).toThrow(/valid date/);

    setCell(db, row.id, url.id, "https://example.test");
    expect(cell(row.id, url.id)).toBe("https://example.test");
  });

  it("refuses unknown options, other databases' properties, and calculated properties", () => {
    const { id } = newDatabase();
    const second = newDatabase("Other");
    const row = createRow(db, id, { title: "Row" });
    const select = createProperty(db, id, { name: "Stage", type: "select", config: { options: [{ id: "a", name: "A" }] } });
    const foreign = createProperty(db, second.id, { name: "Foreign", type: "text" });
    const formula = createProperty(db, id, { name: "Calc", type: "formula", config: { expression: "1 + 1" } });
    expect(() => setCell(db, row.id, select.id, "zzz")).toThrow(/isn't an option/);
    expect(() => setCell(db, row.id, foreign.id, "x")).toThrow(/another database/);
    expect(() => setCell(db, row.id, formula.id, 3)).toThrow(/calculated/);
  });

  it("writes the title through to the page, and updates its search entry", () => {
    const { id } = newDatabase();
    const row = createRow(db, id, { title: "Before" });
    const title = listProperties(db, id).find((p) => p.type === "title")!;
    setCell(db, row.id, title.id, "After narwhal");
    expect(getPage(db, row.id)?.title).toBe("After narwhal");
    expect(searchPages(db, "narwhal").map((r) => r.id)).toEqual([row.id]);
  });

  it("keeps people and files with their identity, and rejects unsafe file links", () => {
    const { id } = newDatabase();
    const row = createRow(db, id);
    const person = createProperty(db, id, { name: "Owner", type: "person" });
    const file = createProperty(db, id, { name: "Attachment", type: "file" });
    setCell(db, row.id, person.id, [{ id: "user-1", name: "Sam" }]);
    expect(cell(row.id, person.id)).toEqual([{ id: "user-1", name: "Sam" }]);
    setCell(db, row.id, file.id, [{ name: "a.pdf", hash: "a".repeat(64) }, { name: "b", url: "https://example.test/b" }]);
    expect(cell(row.id, file.id)).toEqual([{ name: "a.pdf", hash: "a".repeat(64) }, { name: "b", url: "https://example.test/b" }]);
    expect(() => setCell(db, row.id, file.id, [{ name: "x", url: "javascript:alert(1)" }])).toThrow(/uploaded file or a web link/);
  });

  it("numbers rows automatically, including rows that existed before the property", () => {
    const { id } = newDatabase();
    const first = createRow(db, id);
    const second = createRow(db, id);
    const auto = createProperty(db, id, { name: "ID", type: "auto_increment_id" });
    const third = createRow(db, id);
    expect([cell(first.id, auto.id), cell(second.id, auto.id), cell(third.id, auto.id)]).toEqual([1, 2, 3]);
    expect(() => setCell(db, third.id, auto.id, 99)).toThrow(/calculated/);
  });

  it("records edit times on the row", () => {
    const { id } = newDatabase();
    const row = createRow(db, id);
    const text = createProperty(db, id, { name: "Note", type: "text" });
    db.prepare("UPDATE page SET updated_at = 1000 WHERE id = ?").run(row.id);
    setCell(db, row.id, text.id, "changed");
    expect(getPage(db, row.id)!.updated_at).toBeGreaterThan(1000);
  });
});

describe("relations", () => {
  function pair() {
    const left = newDatabase("Projects");
    const right = newDatabase("Tasks");
    const relation = createProperty(db, left.id, { name: "Tasks", type: "relation", config: { databaseId: right.id, twoWay: true } });
    const inverseId = relation.config.syncedPropertyId!;
    return { left, right, relation, inverseId };
  }

  it("keeps both sides of a two-way relation in step, applying only the difference", () => {
    const { left, right, relation, inverseId } = pair();
    const project = createRow(db, left.id, { title: "P" });
    const a = createRow(db, right.id, { title: "A" });
    const b = createRow(db, right.id, { title: "B" });

    setCell(db, project.id, relation.id, [a.id, b.id]);
    expect(cell(a.id, inverseId)).toEqual([project.id]);
    expect(cell(b.id, inverseId)).toEqual([project.id]);

    setCell(db, project.id, relation.id, [b.id]);
    expect(cell(a.id, inverseId)).toBeUndefined();
    expect(cell(b.id, inverseId)).toEqual([project.id]);

    setCell(db, b.id, inverseId, []);
    expect(cell(project.id, relation.id)).toBeUndefined();
  });

  it("does nothing to the other side of a one-way relation", () => {
    const left = newDatabase("L");
    const right = newDatabase("R");
    const relation = createProperty(db, left.id, { name: "To R", type: "relation", config: { databaseId: right.id } });
    expect(listProperties(db, right.id)).toHaveLength(1);
    const a = createRow(db, left.id);
    const b = createRow(db, right.id);
    setCell(db, a.id, relation.id, [b.id]);
    expect(cell(a.id, relation.id)).toEqual([b.id]);
  });

  it("refuses to link a page from outside the related database", () => {
    const { left, relation } = pair();
    const project = createRow(db, left.id);
    const stray = createPage(db, { title: "Stray" });
    expect(() => setCell(db, project.id, relation.id, [stray.id])).toThrow(/isn't in the related database/);
    expect(() => setCell(db, project.id, relation.id, ["missing"])).toThrow(/isn't in the related database/);
  });

  it("rolls the whole write back when part of it fails", () => {
    const { left, right, relation, inverseId } = pair();
    const project = createRow(db, left.id);
    const good = createRow(db, right.id);
    expect(() => setCell(db, project.id, relation.id, [good.id, "missing"])).toThrow();
    expect(cell(project.id, relation.id)).toBeUndefined();
    expect(cell(good.id, inverseId)).toBeUndefined();
  });

  it("hides a trashed target but remembers it, so restoring brings the link back", () => {
    const { left, right, relation } = pair();
    const project = createRow(db, left.id);
    const task = createRow(db, right.id, { title: "T" });
    setCell(db, project.id, relation.id, [task.id]);
    trashPage(db, task.id);
    let result = getRow(db, project.id);
    expect(result.row.cells[relation.id]).toEqual([task.id]);
    expect(result.references[task.id]).toMatchObject({ available: false });
    restorePage(db, task.id);
    result = getRow(db, project.id);
    expect(result.references[task.id]).toMatchObject({ title: "T", available: true });
  });

  it("retains a target that isn't available from a partial import, marked unavailable", () => {
    const { left, relation } = pair();
    const project = createRow(db, left.id);
    db.prepare("INSERT INTO cell (page_id, property_id, value) VALUES (?, ?, ?)").run(project.id, relation.id, JSON.stringify(["not-imported"]));
    const result = getRow(db, project.id);
    expect(result.references["not-imported"]).toEqual({ title: "", icon: null, available: false });
    // Removing it must not fail because the other side doesn't exist.
    setCell(db, project.id, relation.id, []);
    expect(cell(project.id, relation.id)).toBeUndefined();
  });

  it("deletes both sides together, keeping recoverable copies", () => {
    const { left, right, relation, inverseId } = pair();
    const project = createRow(db, left.id);
    const task = createRow(db, right.id);
    setCell(db, project.id, relation.id, [task.id]);
    deleteProperty(db, relation.id);
    expect(() => getProperty(db, relation.id)).toThrow(DatabaseError);
    expect(() => getProperty(db, inverseId)).toThrow(DatabaseError);
    expect(db.prepare("SELECT COUNT(*) AS n FROM cell").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM schema_snapshot").get()).toEqual({ n: 2 });
  });

  it("removes the other side when a relation changes to another type", () => {
    const { left, right, relation, inverseId } = pair();
    const project = createRow(db, left.id);
    const task = createRow(db, right.id);
    setCell(db, project.id, relation.id, [task.id]);
    updateProperty(db, relation.id, { type: "text" });
    expect(() => getProperty(db, inverseId)).toThrow(DatabaseError);
    expect(getRow(db, task.id).row.cells[inverseId]).toBeUndefined();
  });

  it("supports a database relating to itself", () => {
    const { id } = newDatabase();
    const relation = createProperty(db, id, { name: "Parent", type: "relation", config: { databaseId: id, twoWay: true } });
    const a = createRow(db, id, { title: "A" });
    const b = createRow(db, id, { title: "B" });
    setCell(db, a.id, relation.id, [b.id]);
    expect(cell(b.id, relation.config.syncedPropertyId!)).toEqual([a.id]);
  });
});

describe("formulas and rollups", () => {
  it("calculates from other properties, and an error stays in its own cell", () => {
    const { id } = newDatabase();
    const price = createProperty(db, id, { name: "Price", type: "number" });
    const qty = createProperty(db, id, { name: "Qty", type: "number" });
    const total = createProperty(db, id, { name: "Total", type: "formula", config: { expression: 'prop("Price") * prop("Qty")' } });
    const broken = createProperty(db, id, { name: "Broken", type: "formula", config: { expression: "1 +" } });
    const row = createRow(db, id, { cells: { [price.id]: 2.5, [qty.id]: 4 } });
    expect(computed(row.id, total.id)).toEqual({ value: 10, display: "10" });
    expect(computed(row.id, broken.id)?.error).toMatch(/ended unexpectedly/);
  });

  it("gives formulas option names, titles and dates rather than raw ids", () => {
    const { id } = newDatabase();
    const stage = createProperty(db, id, { name: "Stage", type: "select", config: { options: [{ id: "o1", name: "Done" }] } });
    const due = createProperty(db, id, { name: "Due", type: "date" });
    const check = createProperty(db, id, { name: "IsDone", type: "formula", config: { expression: 'prop("Stage") == "Done"' } });
    const title = createProperty(db, id, { name: "Shout", type: "formula", config: { expression: 'upper(prop("Name"))' } });
    const year = createProperty(db, id, { name: "Year", type: "formula", config: { expression: 'year(prop("Due"))' } });
    const row = createRow(db, id, { title: "quiet", cells: { [stage.id]: "o1", [due.id]: { start: "2026-06-01" } } });
    expect(computed(row.id, check.id)?.value).toBe(true);
    expect(computed(row.id, title.id)?.value).toBe("QUIET");
    expect(computed(row.id, year.id)?.value).toBe(2026);
  });

  it("follows a rename, so formulas keep working", () => {
    const { id } = newDatabase();
    const price = createProperty(db, id, { name: "Price", type: "number" });
    const double = createProperty(db, id, { name: "Double", type: "formula", config: { expression: 'prop("Price") * 2' } });
    const row = createRow(db, id, { cells: { [price.id]: 4 } });
    updateProperty(db, price.id, { name: "Cost" });
    expect(getProperty(db, double.id).config.expression).toBe('prop("Cost") * 2');
    expect(computed(row.id, double.id)?.value).toBe(8);
  });

  it("follows a rename written in any of the quotes a formula allows", () => {
    const { id } = newDatabase();
    const price = createProperty(db, id, { name: "Unit price", type: "number" });
    createProperty(db, id, { name: "Other", type: "number" });
    const written = ["prop('Unit price') * 2", "prop( \"Unit price\" ) + prop('Other')", "prop(“Unit price”) - 1", 'prop("Unit price\'s") + 1', "\"prop('Unit price')\" + prop('Unit price')"];
    const formulas = written.map((expression, index) => createProperty(db, id, { name: `F${index}`, type: "formula", config: { expression } }));
    updateProperty(db, price.id, { name: 'Say "cost"' });
    expect(formulas.map((formula) => getProperty(db, formula.id).config.expression)).toEqual([
      'prop("Say \\"cost\\"") * 2',
      'prop("Say \\"cost\\"") + prop(\'Other\')',
      'prop("Say \\"cost\\"") - 1',
      'prop("Unit price\'s") + 1',
      // Inside quotes it's only text, and has to stay as written.
      '"prop(\'Unit price\')" + prop("Say \\"cost\\"")',
    ]);
    const row = createRow(db, id, { cells: { [price.id]: 4 } });
    expect(computed(row.id, formulas[0]!.id)?.value).toBe(8);
  });

  it("reports cycles in the cell, including across databases, without crashing", () => {
    const left = newDatabase("L");
    const right = newDatabase("R");
    const relation = createProperty(db, left.id, { name: "To R", type: "relation", config: { databaseId: right.id, twoWay: true } });
    const self = createProperty(db, left.id, { name: "Self", type: "formula", config: { expression: 'prop("Self") + 1' } });
    const a = createProperty(db, left.id, { name: "A", type: "formula", config: { expression: 'prop("B")' } });
    createProperty(db, left.id, { name: "B", type: "formula", config: { expression: 'prop("A")' } });
    const rowLeft = createRow(db, left.id);
    const rowRight = createRow(db, right.id);
    setCell(db, rowLeft.id, relation.id, [rowRight.id]);

    const rollupRight = createProperty(db, right.id, { name: "Back", type: "rollup", config: { relationPropertyId: relation.config.syncedPropertyId!, targetPropertyId: "placeholder", aggregation: "count" } });
    const rollupLeft = createProperty(db, left.id, { name: "Across", type: "rollup", config: { relationPropertyId: relation.id, targetPropertyId: rollupRight.id, aggregation: "show_original" } });
    updateProperty(db, rollupRight.id, { config: { targetPropertyId: rollupLeft.id } });

    expect(computed(rowLeft.id, self.id)?.error).toMatch(/depends on itself/);
    expect(computed(rowLeft.id, a.id)?.error).toMatch(/depends on itself/);
    expect(computed(rowLeft.id, rollupLeft.id)?.error).toMatch(/depends on itself/);
  });

  it("keeps a failing formula in its own cell, so the rest of the database still loads", () => {
    const { id, viewId } = newDatabase();
    const note = createProperty(db, id, { name: "Note", type: "text" });
    const bad = ["map()", "fromTimestamp(1e20)", "[fromTimestamp(1e20)]", 'prop("Note").filter()'].map((expression, index) =>
      createProperty(db, id, { name: `Bad ${index}`, type: "formula", config: { expression } }),
    );
    const good = createProperty(db, id, { name: "Good", type: "formula", config: { expression: "1 + 1" } });
    createRow(db, id, { title: "Row", cells: { [note.id]: "hello" } });
    updateView(db, viewId, { config: { sort: [{ propertyId: bad[1]!.id, direction: "ascending" }], filter: { op: "and", rules: [{ propertyId: bad[0]!.id, operator: "empty" }] } } });
    const { rows } = queryDatabase(db, id, viewId);
    expect(rows).toHaveLength(1);
    for (const property of bad) expect(rows[0]!.computed[property.id]?.error).toBeTruthy();
    expect(rows[0]!.computed[good.id]?.value).toBe(2);
  });

  it("filters a formula's result by its real type, though the filter box sends text", () => {
    const { id, viewId } = newDatabase();
    const two = createProperty(db, id, { name: "Two", type: "formula", config: { expression: "1 + 1" } });
    const yes = createProperty(db, id, { name: "Yes", type: "formula", config: { expression: "1 == 1" } });
    createRow(db, id, { title: "Row" });
    expect(filterTitles(id, viewId, { op: "and", rules: [{ propertyId: two.id, operator: "is", value: "2" }] })).toEqual(["Row"]);
    expect(filterTitles(id, viewId, { op: "and", rules: [{ propertyId: two.id, operator: "is", value: "3" }] })).toEqual([]);
    expect(filterTitles(id, viewId, { op: "and", rules: [{ propertyId: two.id, operator: "gte", value: "2" }] })).toEqual(["Row"]);
    expect(filterTitles(id, viewId, { op: "and", rules: [{ propertyId: yes.id, operator: "is", value: "true" }] })).toEqual(["Row"]);
  });

  it("rolls up related rows with each calculation", () => {
    const projects = newDatabase("Projects");
    const tasks = newDatabase("Tasks");
    const relation = createProperty(db, projects.id, { name: "Tasks", type: "relation", config: { databaseId: tasks.id, twoWay: true } });
    const hours = createProperty(db, tasks.id, { name: "Hours", type: "number" });
    const done = createProperty(db, tasks.id, { name: "Done", type: "checkbox" });
    const project = createRow(db, projects.id);
    const rows = [
      createRow(db, tasks.id, { title: "a", cells: { [hours.id]: 2, [done.id]: true } }),
      createRow(db, tasks.id, { title: "b", cells: { [hours.id]: 4 } }),
      createRow(db, tasks.id, { title: "c" }),
    ];
    setCell(db, project.id, relation.id, rows.map((r) => r.id));
    const rollup = (aggregation: string, target = hours.id) => {
      const property = createProperty(db, projects.id, { name: `R ${aggregation} ${target}`, type: "rollup", config: { relationPropertyId: relation.id, targetPropertyId: target, aggregation } });
      return computed(project.id, property.id)?.value;
    };
    expect(rollup("sum")).toBe(6);
    expect(rollup("average")).toBe(3);
    expect(rollup("min")).toBe(2);
    expect(rollup("max")).toBe(4);
    expect(rollup("median")).toBe(3);
    expect(rollup("range")).toBe(2);
    expect(rollup("count")).toBe(3);
    expect(rollup("count_values")).toBe(2);
    expect(rollup("empty")).toBe(1);
    expect(rollup("percent_checked", done.id)).toBe(33);
    expect(rollup("checked", done.id)).toBe(1);
    const titleProp = listProperties(db, tasks.id).find((p) => p.type === "title")!;
    expect(rollup("show_original", titleProp.id)).toEqual(["a", "b", "c"]);
  });

  it("ignores trashed rows, and flags a rollup that isn't set up", () => {
    const projects = newDatabase("P");
    const tasks = newDatabase("T");
    const relation = createProperty(db, projects.id, { name: "T", type: "relation", config: { databaseId: tasks.id } });
    const hours = createProperty(db, tasks.id, { name: "Hours", type: "number" });
    const sum = createProperty(db, projects.id, { name: "Sum", type: "rollup", config: { relationPropertyId: relation.id, targetPropertyId: hours.id, aggregation: "sum" } });
    const unset = createProperty(db, projects.id, { name: "Unset", type: "rollup", config: {} });
    const project = createRow(db, projects.id);
    const a = createRow(db, tasks.id, { cells: { [hours.id]: 1 } });
    const b = createRow(db, tasks.id, { cells: { [hours.id]: 2 } });
    setCell(db, project.id, relation.id, [a.id, b.id]);
    expect(computed(project.id, sum.id)?.value).toBe(3);
    trashPage(db, b.id);
    expect(computed(project.id, sum.id)?.value).toBe(1);
    expect(computed(project.id, unset.id)?.error).toMatch(/needs setting up/);
  });

  it("stays fast at the size of the owner's largest database, with calculations", () => {
    const { id, viewId } = newDatabase();
    const other = newDatabase("Related");
    const relation = createProperty(db, id, { name: "Rel", type: "relation", config: { databaseId: other.id, twoWay: true } });
    const value = createProperty(db, other.id, { name: "Value", type: "number" });
    const textProps = Array.from({ length: 14 }, (_, i) => createProperty(db, id, { name: `T${i}`, type: "text" }));
    const number = createProperty(db, id, { name: "N", type: "number" });
    createProperty(db, id, { name: "F1", type: "formula", config: { expression: 'prop("N") * 2 + length(prop("T0"))' } });
    createProperty(db, id, { name: "F2", type: "formula", config: { expression: 'if(prop("F1") > 10, "big", "small")' } });
    createProperty(db, id, { name: "F3", type: "formula", config: { expression: 'prop("F2") + " " + prop("Name")' } });
    createProperty(db, id, { name: "Roll", type: "rollup", config: { relationPropertyId: relation.id, targetPropertyId: value.id, aggregation: "sum" } });
    const targets = Array.from({ length: 50 }, (_, i) => createRow(db, other.id, { cells: { [value.id]: i } }).id);
    db.transaction(() => {
      for (let i = 0; i < 643; i++) {
        const row = createRow(db, id, { title: `Row ${i}`, cells: { [number.id]: i } });
        for (const text of textProps) setCell(db, row.id, text.id, `value ${i}`);
        setCell(db, row.id, relation.id, targets.slice(0, 5));
      }
    })();
    updateView(db, viewId, {
      config: {
        sort: [{ propertyId: listProperties(db, id).find((p) => p.name === "F1")!.id, direction: "descending" }],
        filter: { op: "and", rules: [{ propertyId: listProperties(db, id).find((p) => p.name === "F2")!.id, operator: "is", value: "big" }] },
      },
    });
    const started = performance.now();
    const { rows } = queryDatabase(db, id, viewId);
    const elapsed = performance.now() - started;
    expect(rows.length).toBeGreaterThan(600);
    expect(rows[0]!.computed[listProperties(db, id).find((p) => p.name === "F2")!.id]?.value).toBe("big");
    expect(rows[0]!.computed[listProperties(db, id).find((p) => p.name === "Roll")!.id]?.value).toBe(10);
    expect(elapsed).toBeLessThan(1500);
  }, 60_000);

  it("stops an expensive request with an error in the cells rather than stalling", () => {
    const { id, viewId } = newDatabase();
    const heavy = createProperty(db, id, {
      name: "Heavy",
      type: "formula",
      config: { expression: `[${"1,".repeat(2000)}1].map([${"1,".repeat(2000)}1].sum())` },
    });
    for (let i = 0; i < 6; i++) createRow(db, id);
    const started = performance.now();
    const { rows } = queryDatabase(db, id, viewId);
    expect(rows.at(-1)!.computed[heavy.id]?.error).toMatch(/too long/);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("schema changes", () => {
  it("refuses duplicate names, and any change to the title's type or existence", () => {
    const { id } = newDatabase();
    createProperty(db, id, { name: "Stage", type: "text" });
    expect(() => createProperty(db, id, { name: "stage", type: "number" })).toThrow(/already a property/);
    expect(() => createProperty(db, id, { type: "title" })).toThrow(/exactly one title/);
    const title = listProperties(db, id).find((p) => p.type === "title")!;
    expect(() => updateProperty(db, title.id, { type: "text" })).toThrow(/can't change type/);
    expect(() => deleteProperty(db, title.id)).toThrow(/can't be deleted/);
  });

  it("converts values on a type change where the meaning carries over", () => {
    const { id } = newDatabase();
    const text = createProperty(db, id, { name: "Value", type: "text" });
    const row1 = createRow(db, id, { cells: { [text.id]: "12" } });
    const row2 = createRow(db, id, { cells: { [text.id]: "not a number" } });
    updateProperty(db, text.id, { type: "number" });
    expect(cell(row1.id, text.id)).toBe(12);
    expect(cell(row2.id, text.id)).toBeUndefined();
    const snapshotRow = db.prepare("SELECT data FROM schema_snapshot ORDER BY id DESC LIMIT 1").get() as { data: string };
    expect(snapshotRow.data).toContain("not a number");
  });

  it("creates options from text values, and keeps option choices between option types", () => {
    const { id } = newDatabase();
    const text = createProperty(db, id, { name: "Value", type: "text" });
    const row = createRow(db, id, { cells: { [text.id]: "Alpha" } });
    createRow(db, id, { cells: { [text.id]: "Alpha" } });
    const asSelect = updateProperty(db, text.id, { type: "select" });
    expect(asSelect.config.options?.map((o) => o.name)).toEqual(["Alpha"]);
    const optionId = asSelect.config.options![0]!.id;
    expect(cell(row.id, text.id)).toBe(optionId);
    const asMulti = updateProperty(db, text.id, { type: "multi_select" });
    expect(asMulti.config.options?.[0]?.id).toBe(optionId);
    expect(cell(row.id, text.id)).toEqual([optionId]);
    updateProperty(db, text.id, { type: "text" });
    expect(cell(row.id, text.id)).toBe("Alpha");
  });

  it("clears values when their option is removed, and keeps renamed options attached", () => {
    const { id } = newDatabase();
    const select = createProperty(db, id, { name: "Stage", type: "select", config: { options: [{ id: "a", name: "A" }, { id: "b", name: "B" }] } });
    const multi = createProperty(db, id, { name: "Tags", type: "multi_select", config: { options: [{ id: "x", name: "X" }, { id: "y", name: "Y" }] } });
    const row = createRow(db, id, { cells: { [select.id]: "a", [multi.id]: ["x", "y"] } });
    updateProperty(db, select.id, { config: { options: [{ id: "a", name: "Renamed" }] } });
    expect(cell(row.id, select.id)).toBe("a");
    expect(getProperty(db, select.id).config.options?.map((o) => o.name)).toEqual(["Renamed", "B"]);
    updateProperty(db, select.id, { config: { removeOptionIds: ["a"] } });
    expect(cell(row.id, select.id)).toBeUndefined();
    updateProperty(db, multi.id, { config: { removeOptionIds: ["x"] } });
    expect(cell(row.id, multi.id)).toEqual(["y"]);
  });

  it("never erases an option just because another tab's list didn't include it", () => {
    const { id } = newDatabase();
    const select = createProperty(db, id, { name: "Stage", type: "select", config: { options: [{ id: "a", name: "A" }] } });
    const row = createRow(db, id);
    // Tab B adds an option and uses it. Tab A, still holding the old list, then adds a different one.
    updateProperty(db, select.id, { config: { options: [{ id: "from-b", name: "From B" }] } });
    setCell(db, row.id, select.id, "from-b");
    updateProperty(db, select.id, { config: { options: [{ id: "from-a", name: "From A" }] } });
    expect(getProperty(db, select.id).config.options?.map((o) => o.id)).toEqual(["a", "from-b", "from-a"]);
    expect(cell(row.id, select.id)).toBe("from-b");
  });

  it("can't rewire a relation by editing its config directly", () => {
    const { id } = newDatabase();
    const other = newDatabase("Other");
    const relation = createProperty(db, id, { name: "Rel", type: "relation", config: { databaseId: other.id, twoWay: true } });
    const before = relation.config;
    updateProperty(db, relation.id, { config: { databaseId: id, syncedPropertyId: "elsewhere" } });
    expect(getProperty(db, relation.id).config).toEqual(before);
  });

  it("removes a deleted property from every view", () => {
    const { id, viewId } = newDatabase();
    const stage = createProperty(db, id, { name: "Stage", type: "select", config: { options: [] } });
    const note = createProperty(db, id, { name: "Note", type: "text" });
    updateView(db, viewId, {
      config: {
        groupBy: stage.id,
        visibleProperties: [stage.id, note.id],
        sort: [{ propertyId: stage.id, direction: "ascending" }],
        footer: { [stage.id]: "count", [note.id]: "count" },
        filter: { op: "and", rules: [{ propertyId: stage.id, operator: "not_empty" }, { op: "or", rules: [{ propertyId: stage.id, operator: "empty" }] }, { propertyId: note.id, operator: "not_empty" }] },
      },
    });
    deleteProperty(db, stage.id);
    const { config } = listViews(db, id)[0]!;
    expect(config.groupBy).toBeNull();
    expect(config.visibleProperties).toEqual([note.id]);
    expect(config.sort).toEqual([]);
    expect(config.footer).toEqual({ [note.id]: "count" });
    expect(config.filter?.rules).toEqual([{ propertyId: note.id, operator: "not_empty" }]);
  });
});

describe("views", () => {
  it("picks sensible defaults, and keeps at least one view", () => {
    const { id, viewId } = newDatabase();
    const stage = createProperty(db, id, { name: "Stage", type: "status", config: { options: [] } });
    const due = createProperty(db, id, { name: "Due", type: "date" });
    const board = createView(db, id, { type: "board" });
    const calendar = createView(db, id, { type: "calendar" });
    expect(board.config.groupBy).toBe(stage.id);
    expect(calendar.config.dateProperty).toBe(due.id);
    expect(() => createView(db, id, { type: "mystery" })).toThrow(/Unknown view type/);
    deleteView(db, board.id);
    deleteView(db, calendar.id);
    expect(() => deleteView(db, viewId)).toThrow(/at least one view/);
  });

  it("shows a linked page's database", () => {
    const { id } = newDatabase();
    const linked = createPage(db, { title: "Linked" });
    db.prepare("UPDATE page SET linked_database_id = ? WHERE id = ?").run(id, linked.id);
    expect(getDatabase(db, linked.id).database.id).toBe(id);
    expect(() => getDatabase(db, createPage(db, { title: "Plain" }).id)).toThrow(/isn't a database/);
  });
});

describe("filtering and sorting", () => {
  function setup() {
    const { id, viewId } = newDatabase();
    const stage = createProperty(db, id, { name: "Stage", type: "select", config: { options: [{ id: "todo", name: "To do" }, { id: "doing", name: "Doing" }, { id: "done", name: "Done" }] } });
    const tags = createProperty(db, id, { name: "Tags", type: "multi_select", config: { options: [{ id: "red", name: "Red" }, { id: "blue", name: "Blue" }] } });
    const count = createProperty(db, id, { name: "Count", type: "number" });
    const done = createProperty(db, id, { name: "Finished", type: "checkbox" });
    const due = createProperty(db, id, { name: "Due", type: "date" });
    const note = createProperty(db, id, { name: "Note", type: "text" });
    createRow(db, id, { title: "Alpha", cells: { [stage.id]: "doing", [tags.id]: ["red"], [count.id]: 1, [done.id]: true, [due.id]: { start: "2026-01-10" }, [note.id]: "hello World" } });
    createRow(db, id, { title: "beta", cells: { [stage.id]: "todo", [tags.id]: ["red", "blue"], [count.id]: 20, [due.id]: { start: "2026-02-10" } } });
    createRow(db, id, { title: "Gamma", cells: { [stage.id]: "done", [count.id]: 3, [note.id]: "other" } });
    createRow(db, id, { title: "Delta" });
    return { id, viewId, stage, tags, count, done, due, note };
  }
  const rule = (propertyId: string, operator: string, value?: unknown): FilterGroup => ({ op: "and", rules: [{ propertyId, operator, value }] });

  it("filters every property kind", () => {
    const { id, viewId, stage, tags, count, done, due, note } = setup();
    expect(filterTitles(id, viewId, rule(stage.id, "is", "done"))).toEqual(["Gamma"]);
    expect(filterTitles(id, viewId, rule(stage.id, "is_not", "done"))).toEqual(["Alpha", "beta", "Delta"]);
    expect(filterTitles(id, viewId, rule(stage.id, "is", ["done", "todo"]))).toEqual(["beta", "Gamma"]);
    expect(filterTitles(id, viewId, rule(tags.id, "contains", "blue"))).toEqual(["beta"]);
    expect(filterTitles(id, viewId, rule(tags.id, "not_contains", "red"))).toEqual(["Gamma", "Delta"]);
    expect(filterTitles(id, viewId, rule(tags.id, "empty"))).toEqual(["Gamma", "Delta"]);
    expect(filterTitles(id, viewId, rule(count.id, "gt", 2))).toEqual(["beta", "Gamma"]);
    expect(filterTitles(id, viewId, rule(count.id, "lte", 3))).toEqual(["Alpha", "Gamma"]);
    expect(filterTitles(id, viewId, rule(done.id, "is", true))).toEqual(["Alpha"]);
    expect(filterTitles(id, viewId, rule(done.id, "is", false))).toEqual(["beta", "Gamma", "Delta"]);
    expect(filterTitles(id, viewId, rule(due.id, "gte", "2026-02-01"))).toEqual(["beta"]);
    expect(filterTitles(id, viewId, rule(due.id, "is", "2026-01-10"))).toEqual(["Alpha"]);
    expect(filterTitles(id, viewId, rule(note.id, "contains", "WORLD"))).toEqual(["Alpha"]);
    expect(filterTitles(id, viewId, rule(note.id, "not_empty"))).toEqual(["Alpha", "Gamma"]);
    expect(filterTitles(id, viewId, rule(note.id, "starts_with", "oth"))).toEqual(["Gamma"]);
  });

  it("understands relative dates", () => {
    const { id, viewId, due } = setup();
    const row = createRow(db, id, { title: "Today" });
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    setCell(db, row.id, due.id, { start: day });
    expect(filterTitles(id, viewId, rule(due.id, "is", "today"))).toEqual(["Today"]);
    // The first ten characters of this are tomorrow, or yesterday, for part of every day in most time zones.
    const nearMidnight = new Date();
    nearMidnight.setHours(23, 30, 0, 0);
    const instant = createRow(db, id, { title: "Late tonight", cells: { [due.id]: { start: nearMidnight.toISOString() } } });
    expect(filterTitles(id, viewId, rule(due.id, "is", "today"))).toContain("Late tonight");
    trashPage(db, instant.id);
  });

  it("combines rules with and, or and nesting, and an unfinished rule hides nothing", () => {
    const { id, viewId, stage, count } = setup();
    expect(
      filterTitles(id, viewId, {
        op: "or",
        rules: [
          { propertyId: stage.id, operator: "is", value: "done" },
          { op: "and", rules: [{ propertyId: count.id, operator: "gt", value: 10 }, { propertyId: stage.id, operator: "is", value: "todo" }] },
        ],
      }),
    ).toEqual(["beta", "Gamma"]);
    expect(filterTitles(id, viewId, rule(stage.id, "is"))).toHaveLength(4);
    expect(filterTitles(id, viewId, rule("deleted-property", "is", "x"))).toHaveLength(4);
  });

  it("sorts by type, keeping empty values last in both directions", () => {
    const { id, viewId, count, stage } = setup();
    const title = listProperties(db, id).find((p) => p.type === "title")!;
    const titles = (propertyId: string, direction: "ascending" | "descending") => {
      updateView(db, viewId, { config: { filter: null, sort: [{ propertyId, direction }] } });
      return queryDatabase(db, id, viewId).rows.map((row) => row.title);
    };
    expect(titles(count.id, "ascending")).toEqual(["Alpha", "Gamma", "beta", "Delta"]);
    expect(titles(count.id, "descending")).toEqual(["beta", "Gamma", "Alpha", "Delta"]);
    // Options sort by their order in the list, not alphabetically.
    expect(titles(stage.id, "ascending")).toEqual(["beta", "Alpha", "Gamma", "Delta"]);
    // Title sorting ignores case.
    expect(titles(title.id, "ascending")).toEqual(["Alpha", "beta", "Delta", "Gamma"]);
  });

  it("sorts dates by the actual moment, across time zones and date-only values", () => {
    const { id, viewId } = newDatabase();
    const when = createProperty(db, id, { name: "When", type: "date" });
    createRow(db, id, { title: "Utc", cells: { [when.id]: { start: "2026-11-02T08:00:00Z" } } });
    createRow(db, id, { title: "Sydney", cells: { [when.id]: { start: "2026-11-02T09:00:00+10:00" } } });
    createRow(db, id, { title: "Next day", cells: { [when.id]: { start: "2026-11-04" } } });
    createRow(db, id, { title: "Earlier day", cells: { [when.id]: { start: "2026-10-30" } } });
    updateView(db, viewId, { config: { sort: [{ propertyId: when.id, direction: "ascending" }] } });
    expect(queryDatabase(db, id, viewId).rows.map((r) => r.title)).toEqual(["Earlier day", "Sydney", "Utc", "Next day"]);
  });

  it("orders by position when unsorted, so manual ordering holds", () => {
    const { id, viewId } = newDatabase();
    const first = createRow(db, id, { title: "First" });
    createRow(db, id, { title: "Second" });
    updatePage(db, first.id, { position: 99 });
    expect(queryDatabase(db, id, viewId).rows.map((r) => r.title)).toEqual(["Second", "First"]);
  });
});

describe("duplicating a page", () => {
  const bodyWithRef = (pageId: string, viewId?: string) => {
    const doc = new Y.Doc();
    const card = new Y.XmlElement("pageRef");
    card.setAttribute("pageId", pageId);
    if (viewId) card.setAttribute("viewId", viewId);
    doc.getXmlFragment(BODY_FIELD).insert(0, [card]);
    return doc;
  };

  it("remaps inline database views inside the copied subtree without changing select option ids", () => {
    const parent = createPage(db, { title: "Task List" });
    const { database, views } = createDatabase(db, { title: "Tasks", parent_id: parent.id });
    const viewId = views[0]!.id;
    const status = createProperty(db, database.id, { name: "Status", type: "select", config: { options: [{ id: viewId, name: "Open" }] } });
    const filter: FilterGroup = { op: "and", rules: [{ propertyId: status.id, operator: "is", value: viewId }] };
    updateView(db, viewId, { config: { filter } });
    createRow(db, database.id, { title: "Visible", cells: { [status.id]: viewId } });
    const secondView = createView(db, database.id, { name: "Everything", type: "table" });
    const child = createPage(db, { parent_id: parent.id, title: "Another section" });
    storeBody(db, parent.id, bodyWithRef(database.id, viewId));
    storeBody(db, child.id, bodyWithRef(database.id, secondView.id));

    const copy = duplicatePage(db, parent.id);
    const children = listPages(db).filter((page) => page.parent_id === copy.id);
    const copiedDatabase = children.find((page) => page.is_database)!;
    const copiedChild = children.find((page) => page.title === child.title)!;
    const copiedViews = listViews(db, copiedDatabase.id);
    for (const { pageId, originalView } of [{ pageId: copy.id, originalView: views[0]! }, { pageId: copiedChild.id, originalView: secondView }]) {
      const doc = new Y.Doc();
      loadBody(db, pageId, doc);
      const ref = doc.getXmlFragment(BODY_FIELD).get(0) as Y.XmlElement;
      const copiedView = copiedViews.find((view) => view.name === originalView.name)!;
      expect(ref.getAttribute("pageId")).toBe(copiedDatabase.id);
      expect(ref.getAttribute("viewId")).toBe(copiedView.id);
      expect(copiedView.id).not.toBe(originalView.id);
      doc.destroy();
    }
    const copiedStatus = listProperties(db, copiedDatabase.id).find((property) => property.name === "Status")!;
    expect(copiedStatus.config.options).toEqual(status.config.options);
    const filteredView = copiedViews.find((view) => view.name === views[0]!.name)!;
    expect(filteredView.config.filter).toEqual({ op: "and", rules: [{ propertyId: copiedStatus.id, operator: "is", value: viewId }] });
    expect(queryDatabase(db, copiedDatabase.id, filteredView.id).rows.map((row) => row.title)).toEqual(["Visible"]);
  });

  it("leaves an inline database and its view outside the copied subtree untouched", () => {
    const parent = createPage(db, { title: "Linked tasks" });
    const { id, viewId } = newDatabase("Outside tasks");
    storeBody(db, parent.id, bodyWithRef(id, viewId));

    const copy = duplicatePage(db, parent.id);
    const doc = new Y.Doc();
    loadBody(db, copy.id, doc);
    const ref = doc.getXmlFragment(BODY_FIELD).get(0) as Y.XmlElement;
    expect(ref.getAttributes()).toEqual({ pageId: id, viewId });
    expect(projectBody(doc).links).toEqual([id]);
    expect(listViews(db, id).map((view) => view.id)).toEqual([viewId]);
    doc.destroy();
  });

  it("copies a subtree beside the original, pointing its cards at the copies and skipping trashed pages", () => {
    const parent = createPage(db, { title: "Trip", icon: "🚲" });
    const after = createPage(db, { title: "Next" });
    const child = createPage(db, { parent_id: parent.id, title: "Packing" });
    const gone = createPage(db, { parent_id: parent.id, title: "Old" });
    trashPage(db, gone.id);
    storeBody(db, parent.id, bodyWithRef(child.id));

    const copy = duplicatePage(db, parent.id);

    expect(copy.title).toBe("Trip (copy)");
    expect(copy.icon).toBe("🚲");
    expect(copy.position).toBeGreaterThan(parent.position);
    expect(copy.position).toBeLessThan(after.position);
    const kids = listPages(db).filter((page) => page.parent_id === copy.id);
    expect(kids.map((page) => page.title)).toEqual(["Packing"]);
    const doc = new Y.Doc();
    loadBody(db, copy.id, doc);
    expect(projectBody(doc).links).toEqual([kids[0]!.id]);
    expect(backlinks(db, kids[0]!.id).map((page) => page.id)).toEqual([copy.id]);
    expect(backlinks(db, child.id).map((page) => page.id)).toEqual([parent.id]);
    expect(searchPages(db, "Trip").map((result) => result.id)).toContain(copy.id);
  });

  it("copies a database that works on its own and leaves databases outside it alone", () => {
    const { id: outsideId } = newDatabase("Outside");
    const outsideRow = createRow(db, outsideId, { title: "Far" });
    const { id, viewId } = newDatabase("Original");
    const status = createProperty(db, id, { name: "Status", type: "select", config: { options: [{ id: "a", name: "Open" }] } });
    const self = createProperty(db, id, { name: "Self", type: "relation", config: { databaseId: id } });
    const away = createProperty(db, id, { name: "Away", type: "relation", config: { databaseId: outsideId, twoWay: true } });
    const nested: FilterGroup = { op: "and", rules: [{ op: "or", rules: [{ propertyId: status.id, operator: "is", value: "a" }] }] };
    updateView(db, viewId, { config: { filter: nested, visibleProperties: [status.id], widths: { [status.id]: 99 } } });
    const first = createRow(db, id, { title: "First", cells: { [status.id]: "a" } });
    const second = createRow(db, id, { title: "Second", cells: { [status.id]: "a", [self.id]: [first.id], [away.id]: [outsideRow.id] } });
    const outsideColumns = listProperties(db, outsideId).length;

    const copy = duplicatePage(db, id);

    expect(getPage(db, copy.id)?.is_database).toBe(1);
    const properties = listProperties(db, copy.id);
    const by = (name: string) => properties.find((property) => property.name === name)!;
    expect(by("Status").id).not.toBe(status.id);
    expect(by("Away").config.syncedPropertyId).toBeNull();
    expect(by("Self").config.databaseId).toBe(copy.id);

    const [view] = listViews(db, copy.id);
    const group = view!.config.filter!.rules[0] as FilterGroup;
    expect((group.rules[0] as { propertyId: string }).propertyId).toBe(by("Status").id);
    expect(view!.config.visibleProperties).toEqual([by("Status").id]);
    expect(view!.config.widths).toEqual({ [by("Status").id]: 99 });

    const rows = queryDatabase(db, copy.id, view!.id).rows;
    expect(rows.map((row) => row.title)).toEqual(["First", "Second"]);
    const copiedFirst = rows[0]!;
    const copiedSecond = rows[1]!;
    expect(copiedFirst.id).not.toBe(first.id);
    expect(copiedSecond.cells[by("Self").id]).toEqual([copiedFirst.id]);
    expect(copiedSecond.cells[by("Away").id]).toEqual([outsideRow.id]);

    expect(listProperties(db, outsideId)).toHaveLength(outsideColumns);
    const inverse = listProperties(db, outsideId).find((property) => property.type === "relation")!;
    expect(cell(outsideRow.id, inverse.id)).toEqual([second.id]);
    expect(queryDatabase(db, id, viewId).rows).toHaveLength(2);
  });

  it("keeps a row's links to rows that were never imported, and links to its own database", () => {
    const { id: otherId } = newDatabase("Other");
    const other = createRow(db, otherId, { title: "Linked" });
    const { id } = newDatabase("Rows");
    const away = createProperty(db, id, { name: "Away", type: "relation", config: { databaseId: otherId, twoWay: true } });
    const row = createRow(db, id, { title: "One", cells: { [away.id]: [other.id] } });
    db.prepare("UPDATE cell SET value = ? WHERE page_id = ? AND property_id = ?").run(JSON.stringify([other.id, "never-imported"]), row.id, away.id);

    const copy = duplicatePage(db, row.id);

    expect(cell(copy.id, away.id)).toEqual([other.id, "never-imported"]);
  });

  it("copies a row linked to itself without touching the original's links, and adds it to a target only once", () => {
    const { id } = newDatabase("Rows");
    const self = createProperty(db, id, { name: "Self", type: "relation", config: { databaseId: id, twoWay: true } });
    const inverse = listProperties(db, id).find((property) => property.type === "relation" && property.id !== self.id)!;
    const other = createRow(db, id, { title: "Other" });
    const row = createRow(db, id, { title: "One" });
    setCell(db, row.id, self.id, [row.id, other.id]);
    db.prepare("UPDATE cell SET value = ? WHERE page_id = ? AND property_id = ?").run(JSON.stringify([row.id, other.id, other.id]), row.id, self.id);
    const before = cell(row.id, inverse.id);

    const copy = duplicatePage(db, row.id);

    expect(cell(copy.id, self.id)).toEqual([copy.id, other.id, other.id]);
    expect(cell(copy.id, inverse.id)).toEqual([copy.id]);
    expect(cell(row.id, inverse.id)).toEqual(before);
    expect(cell(other.id, inverse.id)).toEqual([row.id, copy.id]);
  });

  it("points relation filters at the copied rows, whether they hold one id or a list", () => {
    const host = createPage(db, { title: "Host" });
    const { database: left, views } = createDatabase(db, { parent_id: host.id, title: "Left" });
    const { database: right } = createDatabase(db, { parent_id: host.id, title: "Right" });
    const link = createProperty(db, left.id, { name: "Link", type: "relation", config: { databaseId: right.id, twoWay: true } });
    const target = createRow(db, right.id, { title: "Target" });
    const row = createRow(db, left.id, { title: "Matches", cells: { [link.id]: [target.id] } });
    createRow(db, left.id, { title: "Doesn't" });
    updateView(db, views[0]!.id, { config: { filter: { op: "and", rules: [{ propertyId: link.id, operator: "contains", value: [target.id] }] } } });

    const copy = duplicatePage(db, host.id);

    const copiedLeft = listPages(db).find((page) => page.parent_id === copy.id && page.title === "Left")!;
    const copiedRight = listPages(db).find((page) => page.parent_id === copy.id && page.title === "Right")!;
    const [view] = listViews(db, copiedLeft.id);
    const rows = queryDatabase(db, copiedLeft.id, view!.id).rows;
    expect(rows.map((r) => r.title)).toEqual(["Matches"]);
    expect(rows[0]!.id).not.toBe(row.id);
    const copiedLink = listProperties(db, copiedLeft.id).find((property) => property.name === "Link")!;
    const copiedInverse = listProperties(db, copiedRight.id).find((property) => property.type === "relation")!;
    const [copiedTarget] = queryDatabase(db, copiedRight.id).rows;
    expect(rows[0]!.cells[copiedLink.id]).toEqual([copiedTarget!.id]);
    expect(copiedTarget!.cells[copiedInverse.id]).toEqual([rows[0]!.id]);
    expect(copiedLink.config.syncedPropertyId).toBe(copiedInverse.id);
  });

  it("changes only fields that hold ids, and keeps rollups and auto numbers working", () => {
    const { id: outsideId } = newDatabase("Outside");
    const amount = createProperty(db, outsideId, { name: "Amount", type: "number" });
    const far = createRow(db, outsideId, { title: "Far", cells: { [amount.id]: 7 } });
    const { id } = newDatabase("Original");
    const first = createRow(db, id, { title: "First" });
    // An option whose id matches a page in the copy has to stay as it is, along with the cells using it.
    const status = createProperty(db, id, { name: "Status", type: "select", config: { options: [{ id: first.id, name: "Odd" }] } });
    const link = createProperty(db, id, { name: "Link", type: "relation", config: { databaseId: outsideId } });
    const total = createProperty(db, id, { name: "Total", type: "rollup", config: { relationPropertyId: link.id, targetPropertyId: amount.id, aggregation: "sum" } });
    const number = createProperty(db, id, { name: "Number", type: "auto_increment_id" });
    setCell(db, first.id, status.id, first.id);
    setCell(db, first.id, link.id, [far.id]);

    const copy = duplicatePage(db, id);

    const properties = listProperties(db, copy.id);
    const by = (name: string) => properties.find((property) => property.name === name)!;
    expect(by("Status").config.options?.[0]?.id).toBe(first.id);
    const [copied] = queryDatabase(db, copy.id).rows;
    expect(copied!.cells[by("Status").id]).toBe(first.id);
    expect(by("Total").config.relationPropertyId).toBe(by("Link").id);
    expect(by("Total").config.targetPropertyId).toBe(amount.id);
    expect(copied!.computed[by("Total").id]?.value).toBe(computed(first.id, total.id)?.value);
    expect(copied!.cells[by("Number").id]).toBe(cell(first.id, number.id));
    expect(cell(createRow(db, copy.id, { title: "Next" }).id, by("Number").id)).toBe(2);
  });

  it("points inline links at the copies, leaves links outside alone, and copies what's open in an editor", () => {
    const outside = createPage(db, { title: "Outside" });
    const parent = createPage(db, { title: "Parent" });
    const child = createPage(db, { parent_id: parent.id, title: "Child" });
    const live = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    live.getXmlFragment(BODY_FIELD).insert(0, [paragraph]);
    paragraph.insert(0, [text]);
    text.insert(0, "inside", { link: { href: `/p/${child.id}`, target: "_blank" } });
    text.insert(6, " outside", { link: { href: `/p/${outside.id}` } });
    storeBody(db, parent.id, new Y.Doc());

    const copy = duplicatePage(db, parent.id, { openDocument: (id) => (id === parent.id ? live : undefined) });

    const copiedChild = listPages(db).find((page) => page.parent_id === copy.id)!;
    const doc = new Y.Doc();
    loadBody(db, copy.id, doc);
    expect(projectBody(doc).text).toContain("inside outside");
    expect(new Set(projectBody(doc).links)).toEqual(new Set([copiedChild.id, outside.id]));
    expect(child.id).not.toBe(copiedChild.id);
  });

  it("refuses a copy that's too large, leaving nothing behind", () => {
    const parent = createPage(db, { title: "Big" });
    createPage(db, { parent_id: parent.id, title: "One" });
    const before = listPages(db).length;
    expect(() => duplicatePage(db, parent.id, { maxPages: 1 })).toThrow(DatabaseError);
    expect(listPages(db)).toHaveLength(before);
  });

  it("copies one row inside its database, updating two-way relations and auto numbers", () => {
    const { id: otherId } = newDatabase("Other");
    const other = createRow(db, otherId, { title: "Linked" });
    const { id, viewId } = newDatabase("Rows");
    const number = createProperty(db, id, { name: "Number", type: "auto_increment_id" });
    const link = createProperty(db, id, { name: "Link", type: "relation", config: { databaseId: otherId, twoWay: true } });
    const row = createRow(db, id, { title: "One", cells: { [link.id]: [other.id] } });

    const copy = duplicatePage(db, row.id);

    expect(copy.database_id).toBe(id);
    expect(copy.parent_id).toBe(id);
    expect(cell(copy.id, number.id)).toBe(2);
    expect(cell(copy.id, link.id)).toEqual([other.id]);
    const inverse = listProperties(db, otherId).find((property) => property.type === "relation")!;
    expect(cell(other.id, inverse.id)).toEqual([row.id, copy.id]);
    expect(queryDatabase(db, id, viewId).rows.map((r) => r.title)).toEqual(["One", "One (copy)"]);
  });
});

describe("home, favorites and trash", () => {
  const owner = () => {
    const id = "owner-id";
    db.prepare("INSERT OR IGNORE INTO user (id, email, password_hash, created_at) VALUES (?, 'o@example.test', 'x', 0)").run(id);
    return id;
  };

  it("lists favorites and recent visits for a person, newest visit first, leaving out trashed pages", () => {
    const user = owner();
    const a = createPage(db, { title: "A" });
    const b = createPage(db, { parent_id: a.id, title: "B" });
    const c = createPage(db, { title: "C" });

    expect(homeFor(db, user).recent.map((page) => page.id)).toContain(c.id);

    recordVisit(db, user, b.id);
    db.prepare("UPDATE page_visit SET visited_at = 1 WHERE page_id = ?").run(b.id);
    recordVisit(db, user, c.id);
    setFavorite(db, user, b.id, true);
    setFavorite(db, user, b.id, true);

    const home = homeFor(db, user);
    expect(home.recent.map((page) => page.title)).toEqual(["C", "B"]);
    expect(home.favorites.map((page) => page.title)).toEqual(["B"]);
    expect(home.favorites[0]!.path).toEqual(["A"]);

    trashPage(db, a.id);
    expect(homeFor(db, user).favorites).toEqual([]);
    expect(homeFor(db, user).recent.map((page) => page.title)).toEqual(["C"]);

    setFavorite(db, user, b.id, false);
    restorePage(db, a.id);
    expect(homeFor(db, user).favorites).toEqual([]);
  });

  it("keeps only the newest visits", () => {
    const user = owner();
    const pages = Array.from({ length: 53 }, (_, index) => createPage(db, { title: `P${index}` }));
    for (const [index, page] of pages.entries()) {
      recordVisit(db, user, page.id);
      db.prepare("UPDATE page_visit SET visited_at = ? WHERE page_id = ?").run(index, page.id);
    }
    expect((db.prepare("SELECT COUNT(*) AS n FROM page_visit").get() as { n: number }).n).toBe(50);
  });

  it("gives search results and trash items their location, and counts what was trashed together", () => {
    const top = createPage(db, { title: "Top" });
    const middle = createPage(db, { parent_id: top.id, title: "Middle" });
    const leaf = createPage(db, { parent_id: middle.id, title: "Findable leaf" });
    const earlier = createPage(db, { parent_id: middle.id, title: "Earlier" });

    expect(searchPages(db, "findable")[0]!.path).toEqual(["Top", "Middle"]);

    trashPage(db, earlier.id);
    db.prepare("UPDATE page SET trashed_at = 5 WHERE id = ?").run(earlier.id);
    trashPage(db, middle.id);
    const trash = listTrash(db);
    expect(trash.find((page) => page.id === middle.id)).toMatchObject({ count: 2, path: ["Top"] });
    expect(trash.find((page) => page.id === earlier.id)).toMatchObject({ count: 1, path: ["Top", "Middle"] });
    expect(getPage(db, leaf.id)?.trashed_at).not.toBeNull();
  });
});
