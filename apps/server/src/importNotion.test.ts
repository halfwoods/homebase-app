import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { BODY_FIELD, loadBody, projectBody } from "./body.js";
import { openDb, type Db } from "./db.js";
import { getDatabase, getRow, listProperties, listViews, queryDatabase, setCell } from "./databases.js";
import { NotionCacheImporter, type ImportReport } from "./importNotion.js";
import { backlinks, getPage, listPages, trashPage } from "./pages.js";

interface Fixture {
  id: string;
  type: string;
  properties?: unknown;
  content?: string[];
  format?: unknown;
  collection_id?: string;
  parent_id?: string;
  parent_table?: string;
  alive?: number;
  trashed?: boolean;
}

let dir: string;
let db: Db;

interface CollectionFixture {
  id: string;
  name: unknown;
  schema?: unknown;
}

interface ViewFixture {
  id: string;
  type: string;
  name?: string;
  parent_id: string;
  format?: unknown;
  query2?: unknown;
}

function run(blocks: Fixture[], collections: CollectionFixture[] = [], views: ViewFixture[] = [], users: { id: string; name: string }[] = []): ImportReport {
  const sourcePath = join(dir, "notion.db");
  rmSync(sourcePath, { force: true });
  const source = new Database(sourcePath);
  source.exec(`
    CREATE TABLE block (id TEXT, type TEXT, properties TEXT, content TEXT, format TEXT, collection_id TEXT, parent_id TEXT, parent_table TEXT, alive INTEGER, moved_to_trash_time INTEGER, created_time INTEGER, last_edited_time INTEGER, created_by_id TEXT, last_edited_by_id TEXT);
    CREATE TABLE collection (id TEXT, name TEXT, schema TEXT, alive INTEGER);
    CREATE TABLE collection_view (id TEXT, type TEXT, name TEXT, parent_id TEXT, format TEXT, query2 TEXT, alive INTEGER);
    CREATE TABLE notion_user (id TEXT, name TEXT, given_name TEXT, family_name TEXT);
  `);
  const insert = source.prepare("INSERT INTO block VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  blocks.forEach((b, index) =>
    insert.run(
      b.id,
      b.type,
      b.properties ? JSON.stringify(b.properties) : null,
      b.content ? JSON.stringify(b.content) : null,
      b.format ? JSON.stringify(b.format) : null,
      b.collection_id ?? null,
      b.parent_id ?? "space-1",
      b.parent_table ?? "space",
      b.alive ?? 1,
      b.trashed ? 1 : null,
      index,
      index + 1000,
      "user-1",
      "user-1",
    ),
  );
  for (const c of collections) source.prepare("INSERT INTO collection VALUES (?, ?, ?, 1)").run(c.id, JSON.stringify(c.name), c.schema ? JSON.stringify(c.schema) : null);
  for (const v of views) {
    source.prepare("INSERT INTO collection_view VALUES (?, ?, ?, ?, ?, ?, 1)").run(v.id, v.type, v.name ?? null, v.parent_id, v.format ? JSON.stringify(v.format) : null, v.query2 ? JSON.stringify(v.query2) : null);
  }
  for (const u of users) source.prepare("INSERT INTO notion_user VALUES (?, ?, NULL, NULL)").run(u.id, u.name);
  source.close();
  return new NotionCacheImporter(db, sourcePath).run();
}

function body(pageId: string): string {
  const doc = new Y.Doc();
  loadBody(db, pageId, doc);
  return doc.getXmlFragment(BODY_FIELD).toString();
}

const text = (value: string) => ({ title: [[value]] });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "homebase-import-"));
  db = openDb(join(dir, "data"));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Notion cache import", () => {
  it("groups adjacent list items and keeps nesting and to-do state", () => {
    run([
      { id: "p", type: "page", properties: text("Lists"), content: ["a", "b", "n", "t1", "t2"] },
      { id: "a", type: "bulleted_list", properties: text("One"), content: ["a1"], parent_table: "block", parent_id: "p" },
      { id: "a1", type: "bulleted_list", properties: text("Nested"), parent_table: "block", parent_id: "a" },
      { id: "b", type: "bulleted_list", properties: text("Two"), parent_table: "block", parent_id: "p" },
      { id: "n", type: "numbered_list", properties: text("First"), parent_table: "block", parent_id: "p" },
      { id: "t1", type: "to_do", properties: { title: [["Done"]], checked: [["Yes"]] }, parent_table: "block", parent_id: "p" },
      { id: "t2", type: "to_do", properties: text("Open"), parent_table: "block", parent_id: "p" },
    ]);
    const xml = body("p");
    expect(xml.match(/<bulletlist>/g)).toHaveLength(2);
    expect(xml).toMatch(/<bulletlist><listitem><paragraph>One<\/paragraph><bulletlist><listitem><paragraph>Nested/);
    expect(xml.match(/<orderedlist>/g)).toHaveLength(1);
    expect(xml.match(/<tasklist>/g)).toHaveLength(1);
    expect(xml).toContain('checked="true"');
    expect(xml).toContain('checked="false"');
  });

  it("converts formatting, line breaks, links and page mentions", () => {
    const report = run([
      {
        id: "p",
        type: "page",
        properties: text("Rich"),
        content: ["r"],
      },
      {
        id: "r",
        type: "text",
        parent_table: "block",
        parent_id: "p",
        properties: {
          title: [["bold", [["b"]]], [" plain "], ["link", [["a", "https://example.test"]]], ["line one\nline two"], ["‣", [["p", "other"]]], ["‣", [["d", { start_date: "2026-01-02" }]]]],
        },
      },
      { id: "other", type: "page", properties: text("Other page") },
    ]);
    const doc = new Y.Doc();
    loadBody(db, "p", doc);
    const para = doc.getXmlFragment(BODY_FIELD).get(0) as Y.XmlElement;
    const first = para.get(0) as Y.XmlText;
    const delta = first.toDelta() as { insert: string; attributes?: Record<string, unknown> }[];
    expect(delta[0]).toEqual({ insert: "bold", attributes: { bold: {} } });
    expect(delta.find((op) => op.insert === "link")?.attributes).toEqual({ link: { href: "https://example.test" } });
    expect(para.toArray().filter((n) => n instanceof Y.XmlElement).map((n) => (n as Y.XmlElement).nodeName)).toEqual(["hardBreak"]);
    expect(projectBody(doc).text).toContain("Other page");
    expect(projectBody(doc).text).toContain("2026-01-02");
    expect(backlinks(db, "other").map((p) => p.id)).toEqual(["p"]);
    expect(report.pagesCreated).toBe(2);
  });

  it("nests pages, links them in the body, and imports database rows beneath the database", () => {
    const report = run(
      [
        { id: "root", type: "page", properties: text("Root"), content: ["child", "inline"] },
        { id: "child", type: "page", properties: text("Child"), parent_table: "block", parent_id: "root" },
        { id: "inline", type: "collection_view", collection_id: "c1", parent_table: "block", parent_id: "root" },
        { id: "row", type: "page", properties: text("A row"), parent_table: "collection", parent_id: "c1" },
      ],
      [{ id: "c1", name: [["Tasks"]] }],
    );
    expect(getPage(db, "child")?.parent_id).toBe("root");
    expect(getPage(db, "inline")?.title).toBe("Tasks");
    expect(getPage(db, "row")?.parent_id).toBe("inline");
    expect(body("root").match(/<pageref/g)).toHaveLength(2);
    expect(backlinks(db, "child").map((p) => p.id)).toEqual(["root"]);
    expect(report.databasesAsPageLists).toBe(1);
  });

  it("converts callouts, toggles, columns, tables, and code", () => {
    run([
      { id: "p", type: "page", properties: text("Blocks"), content: ["call", "tog", "cols", "tbl", "code"] },
      { id: "call", type: "callout", properties: text("Note"), format: { page_icon: "🔥" }, parent_table: "block", parent_id: "p" },
      { id: "tog", type: "toggle", properties: text("More"), content: ["in"], parent_table: "block", parent_id: "p" },
      { id: "in", type: "text", properties: text("Hidden"), parent_table: "block", parent_id: "tog" },
      { id: "cols", type: "column_list", content: ["c1", "c2"], parent_table: "block", parent_id: "p" },
      { id: "c1", type: "column", content: ["ct"], parent_table: "block", parent_id: "cols" },
      { id: "ct", type: "text", properties: text("Left"), parent_table: "block", parent_id: "c1" },
      { id: "c2", type: "column", parent_table: "block", parent_id: "cols" },
      { id: "tbl", type: "table", content: ["r1", "r2"], format: { table_block_column_order: ["x", "y"], table_block_column_header: true }, parent_table: "block", parent_id: "p" },
      { id: "r1", type: "table_row", properties: { x: [["H1"]], y: [["H2"]] }, parent_table: "block", parent_id: "tbl" },
      { id: "r2", type: "table_row", properties: { x: [["A"]] }, parent_table: "block", parent_id: "tbl" },
      { id: "code", type: "code", properties: { title: [["a\nb"]], language: [["TypeScript"]] }, parent_table: "block", parent_id: "p" },
    ]);
    const xml = body("p");
    expect(xml).toContain('icon="🔥"');
    expect(xml).toMatch(/<details[^>]*><detailssummary>More<\/detailssummary><detailscontent><paragraph>Hidden/);
    expect(xml).toMatch(/<columns><column><paragraph>Left<\/paragraph><\/column><column><paragraph><\/paragraph><\/column><\/columns>/);
    expect(xml.match(/<tableheader/g)).toHaveLength(2);
    expect(xml.match(/<tablecell/g)).toHaveLength(2);
    expect(xml).toContain('language="typescript"');
    expect(xml).toContain("a\nb");
  });

  it("leaves a visible notice for Notion-hosted files and keeps public images", () => {
    const report = run([
      { id: "p", type: "page", properties: text("Files"), content: ["hosted", "public", "doc"] },
      { id: "hosted", type: "image", properties: { source: [["https://prod-files-secure.s3.amazonaws.com/x?y"]] }, format: { display_source: "https://file.notion.so/f/secret" }, parent_table: "block", parent_id: "p" },
      { id: "public", type: "image", properties: { source: [["https://example.test/a.png"]] }, parent_table: "block", parent_id: "p" },
      { id: "doc", type: "file", properties: { source: [["attachment:abc"]], title: [["Plan.pdf"]] }, parent_table: "block", parent_id: "p" },
    ]);
    const xml = body("p");
    expect(report.filesNotImported).toBe(2);
    expect(xml).toContain("https://example.test/a.png");
    expect(xml).toContain("Plan.pdf");
    expect(xml).not.toContain("file.notion.so");
  });

  it("counts children missing from the cache, ignores trashed blocks and reports unknown types", () => {
    const report = run([
      { id: "p", type: "page", properties: text("Partial"), content: ["gone", "dead", "weird", "binned"] },
      { id: "dead", type: "text", properties: text("Deleted"), alive: 0, parent_table: "block", parent_id: "p" },
      { id: "binned", type: "text", properties: text("Binned"), trashed: true, parent_table: "block", parent_id: "p" },
      { id: "weird", type: "hologram", properties: text("Kept text"), parent_table: "block", parent_id: "p" },
    ]);
    expect(report.blocksMissingFromCache).toBe(3);
    expect(report.unsupported).toEqual({ hologram: 1 });
    expect(body("p")).toContain("Kept text");
    expect(body("p")).not.toContain("Deleted");
    expect(body("p")).not.toContain("Binned");
  });

  it("is safe to repeat and never overwrites edits made since", () => {
    const blocks: Fixture[] = [
      { id: "p", type: "page", properties: text("Again"), content: ["t"] },
      { id: "t", type: "text", properties: text("Original"), parent_table: "block", parent_id: "p" },
    ];
    run(blocks);
    db.prepare("UPDATE page SET title = 'Edited here' WHERE id = 'p'").run();
    const second = run(blocks);
    expect(second.pagesCreated).toBe(0);
    expect(second.pagesSkipped).toBe(1);
    expect(getPage(db, "p")?.title).toBe("Edited here");
    expect(listPages(db)).toHaveLength(1);
  });

  it("survives a parent-child cycle in the source", () => {
    const report = run([
      { id: "a", type: "page", properties: text("A"), content: ["b"], parent_table: "block", parent_id: "b" },
      { id: "b", type: "page", properties: text("B"), content: ["a"], parent_table: "block", parent_id: "a" },
    ]);
    expect(report.pagesCreated).toBe(2);
  });
});

describe("Notion database import", () => {
  const schema = {
    title: { name: "Task", type: "title" },
    stat: { name: "Stage", type: "select", options: [{ id: "o1", value: "Doing", color: "blue" }, { id: "o2", value: "Done", color: "green" }] },
    tags: { name: "Tags", type: "multi_select", options: [{ id: "t1", value: "Red" }] },
    numb: { name: "Hours", type: "number", number_format: "dollar" },
    chk1: { name: "Finished", type: "checkbox" },
    when: { name: "Due", type: "date" },
    link: { name: "Site", type: "url" },
    note: { name: "Note", type: "text" },
    ppl1: { name: "Owner", type: "person" },
    made: { name: "Made", type: "created_time" },
    auth: { name: "Author", type: "created_by" },
    calc: {
      name: "Double",
      type: "formula",
      formula2: { code: [["‣", [["fpp", { property: "numb", name: "Old name", collection: "c1" }]]], [" * 2"]] },
    },
    roll: { name: "Roll", type: "rollup", rollup_type: "person" },
    rel1: { name: "Other", type: "relation", collection_id: "c2", property: "back" },
    dead: { name: "Gone", type: "relation", collection_id: "never-cached" },
  };
  const otherSchema = {
    title: { name: "Name", type: "title" },
    back: { name: "Back", type: "relation", collection_id: "c1", property: "rel1" },
  };

  function fixture(extraBlocks: Fixture[] = [], extraViews: ViewFixture[] = []) {
    const blocks: Fixture[] = [
      { id: "root", type: "page", properties: text("Root"), content: ["db1", "db2", "copy"] },
      { id: "db1", type: "collection_view_page", collection_id: "c1", parent_table: "block", parent_id: "root" },
      { id: "copy", type: "collection_view", collection_id: "c1", parent_table: "block", parent_id: "root" },
      { id: "db2", type: "collection_view", collection_id: "c2", parent_table: "block", parent_id: "root" },
      {
        id: "row1",
        type: "page",
        parent_table: "collection",
        parent_id: "c1",
        properties: {
          title: [["First row"]],
          stat: [["Done"]],
          tags: [["Red,Unlisted"]],
          numb: [["1,200"]],
          chk1: [["Yes"]],
          when: [["‣", [["d", { type: "daterange", start_date: "2026-01-02", start_time: "09:30", end_date: "2026-01-05" }]]]],
          link: [["site", [["a", "https://example.test"]]]],
          note: [["Some text"]],
          ppl1: [["‣", [["u", "user-1"]]]],
          rel1: [["‣", [["p", "other1"]]], [","], ["‣", [["p", "uncached-row"]]]],
          roll: [["ignored"]],
        },
      },
      { id: "row2", type: "page", parent_table: "collection", parent_id: "c1", properties: { title: [["Second row"]] } },
      { id: "other1", type: "page", parent_table: "collection", parent_id: "c2", properties: { title: [["Linked"]], back: [["‣", [["p", "row1"]]]] } },
      ...extraBlocks,
    ];
    const collections: CollectionFixture[] = [
      { id: "c1", name: [["Tasks"]], schema },
      { id: "c2", name: [["Others"]], schema: otherSchema },
    ];
    const views: ViewFixture[] = [
      {
        id: "v1",
        type: "table",
        name: "All",
        parent_id: "db1",
        format: { table_properties: [{ property: "numb", visible: true, width: 120 }, { property: "title", visible: true }, { property: "note", visible: false }] },
        query2: {
          sort: [{ property: "numb", direction: "descending" }],
          aggregations: [{ property: "title", aggregator: "count" }],
          filter: {
            operator: "and",
            filters: [
              { property: "stat", filter: { operator: "enum_is", value: { type: "exact", value: "Done" } } },
              { property: "chk1", filter: { operator: "checkbox_is", value: { type: "exact", value: true } } },
              { property: "when", filter: { operator: "date_is_on_or_after", value: { type: "exact", value: { type: "date", start_date: "2026-01-01" } } } },
              { property: "ppl1", filter: { operator: "person_contains", value: { type: "exact", value: "me" } } },
            ],
          },
        },
      },
      { id: "v2", type: "board", name: "Board", parent_id: "db1", format: { board_columns_by: { property: "stat", type: "select" } } },
      { id: "v3", type: "calendar", parent_id: "copy", query2: { calendar_by: "when" } },
      { id: "v4", type: "form_editor", parent_id: "db1" },
      ...extraViews,
    ];
    return { blocks, collections, views, users: [{ id: "user-1", name: "Sam Example" }] };
  }

  function runFixture(extraBlocks: Fixture[] = [], extraViews: ViewFixture[] = []) {
    const { blocks, collections, views, users } = fixture(extraBlocks, extraViews);
    return run(blocks, collections, views, users);
  }

  it("turns pages into a real database, keeping rows out of the page tree", () => {
    const report = runFixture();
    expect(report).toMatchObject({ databasesConverted: 2, rowsConverted: 3, rowsLeftAsPages: 0, linkedPages: 1 });
    expect(getPage(db, "db1")?.is_database).toBe(1);
    expect(getPage(db, "row1")?.database_id).toBe("db1");
    expect(getPage(db, "copy")?.linked_database_id).toBe("db1");
    expect(listPages(db).map((p) => p.id).sort()).toEqual(["copy", "db1", "db2", "root"]);
    expect(getDatabase(db, "copy").database.id).toBe("db1");
  });

  it("converts every kind of value", () => {
    runFixture();
    const { row, references } = getRow(db, "row1");
    const cell = (key: string) => row.cells[`db1:${key}`];
    expect(row.title).toBe("First row");
    expect(cell("stat")).toBe("o2");
    expect(cell("numb")).toBe(1200);
    expect(cell("chk1")).toBe(true);
    expect(cell("when")).toEqual({ start: "2026-01-02T09:30", end: "2026-01-05" });
    expect(cell("link")).toBe("https://example.test");
    expect(cell("note")).toBe("Some text");
    expect(cell("ppl1")).toEqual([{ id: "user-1", name: "Sam Example" }]);
    expect(cell("auth")).toEqual([{ id: "user-1", name: "Sam Example" }]);
    expect(cell("rel1")).toEqual(["other1", "uncached-row"]);
    expect(references.other1).toMatchObject({ title: "Linked", available: true });
    expect(references["uncached-row"]).toMatchObject({ available: false });
    expect(row.cells).not.toHaveProperty("db1:roll");
  });

  it("adds an option a cell uses but the definition no longer lists", () => {
    runFixture();
    const tags = listProperties(db, "db1").find((p) => p.name === "Tags")!;
    expect(tags.config.options?.map((o) => o.name)).toEqual(["Red", "Unlisted"]);
    const unlisted = tags.config.options!.find((o) => o.name === "Unlisted")!;
    expect(getRow(db, "row1").row.cells["db1:tags"]).toEqual(["t1", unlisted.id]);
  });

  it("converts formulas by property id, even if the stored name has gone stale", () => {
    const report = runFixture();
    const formula = listProperties(db, "db1").find((p) => p.name === "Double")!;
    expect(formula.config.expression).toBe('prop("Hours") * 2');
    expect(getRow(db, "row1").row.computed[formula.id]?.value).toBe(2400);
    expect(report.formulasConverted).toBe(1);
  });

  it("flags what can't be converted instead of guessing", () => {
    const report = runFixture();
    expect(report).toMatchObject({ rollupsNeedingSetup: 1, relationsToMissingDatabases: 1, filterRulesDropped: 1, viewsSkipped: 1 });
    const roll = listProperties(db, "db1").find((p) => p.name === "Roll")!;
    expect(getRow(db, "row1").row.computed[roll.id]?.error).toMatch(/needs setting up/);
    const gone = listProperties(db, "db1").find((p) => p.name === "Gone")!;
    expect(gone.config.databaseId).toBeUndefined();
  });

  it("links two-way relations on both sides, and edits keep them in step", () => {
    runFixture();
    const forward = listProperties(db, "db1").find((p) => p.name === "Other")!;
    const backward = listProperties(db, "db2").find((p) => p.name === "Back")!;
    expect(forward.config).toMatchObject({ databaseId: "db2", syncedPropertyId: backward.id });
    expect(backward.config).toMatchObject({ databaseId: "db1", syncedPropertyId: forward.id });
    setCell(db, "row1", forward.id, []);
    expect(getRow(db, "other1").row.cells[backward.id]).toBeUndefined();
  });

  it("converts views, attaching a linked page's views to the one database", () => {
    runFixture();
    const views = listViews(db, "db1");
    expect(views.map((v) => [v.name, v.type])).toEqual([["All", "table"], ["Board", "board"], ["Calendar", "calendar"]]);
    const [all, board, calendar] = views;
    expect(all!.config.visibleProperties).toEqual(["db1:numb", "db1:title"]);
    expect(all!.config.widths).toEqual({ "db1:numb": 120 });
    expect(all!.config.sort).toEqual([{ propertyId: "db1:numb", direction: "descending" }]);
    expect(all!.config.footer).toEqual({ "db1:title": "count" });
    expect(all!.config.filter?.rules).toEqual([
      { propertyId: "db1:stat", operator: "is", value: "o2" },
      { propertyId: "db1:chk1", operator: "is", value: true },
      { propertyId: "db1:when", operator: "gte", value: "2026-01-01" },
    ]);
    expect(board!.config.groupBy).toBe("db1:stat");
    expect(calendar!.config.dateProperty).toBe("db1:when");
    expect(queryDatabase(db, "db1", all!.id).rows.map((r) => r.title)).toEqual(["First row"]);
    expect(listViews(db, "db2").map((v) => v.name)).toEqual(["Table"]);
  });

  it("keeps Notion's created and edited times on rows", () => {
    runFixture();
    const row = getPage(db, "row1")!;
    expect(row.created_at).toBeLessThan(100);
    expect(row.updated_at).toBeLessThan(5000);
  });

  it("keeps a row's newer local edit time instead of Notion's", () => {
    const { blocks, collections, views, users } = fixture();
    run(blocks, collections.map(({ id, name }) => ({ id, name })), [], users);
    const edited = Date.now() + 60 * 60 * 1000;
    db.prepare("UPDATE page SET updated_at = ? WHERE id = 'row1'").run(edited);
    run(blocks, collections, views, users);
    expect(getPage(db, "row1")?.updated_at).toBe(edited);
    expect(getPage(db, "row2")!.updated_at).toBeLessThan(5000);
  });

  it("gives an empty database a home, preferring a full page over an inline view", () => {
    const report = run(
      [
        { id: "root", type: "page", properties: text("Root"), content: ["inline", "full"] },
        { id: "inline", type: "collection_view", collection_id: "e1", parent_table: "block", parent_id: "root" },
        { id: "full", type: "collection_view_page", collection_id: "e1", parent_table: "block", parent_id: "root" },
      ],
      [{ id: "e1", name: [["Empty"]], schema: { title: { name: "Name", type: "title" } } }],
    );
    expect(report.databasesConverted).toBe(1);
    expect(getPage(db, "full")?.is_database).toBe(1);
    expect(getPage(db, "inline")?.linked_database_id).toBe("full");
  });

  it("leaves a database with no cached definition as a list of pages", () => {
    const report = run(
      [
        { id: "root", type: "page", properties: text("Root"), content: ["dbx"] },
        { id: "dbx", type: "collection_view", collection_id: "uncached", parent_table: "block", parent_id: "root" },
        { id: "rowx", type: "page", properties: text("Row"), parent_table: "collection", parent_id: "uncached" },
      ],
    );
    expect(report).toMatchObject({ databasesConverted: 0, databasesWithoutDefinition: 1 });
    expect(getPage(db, "dbx")?.is_database).toBe(0);
    expect(getPage(db, "rowx")?.database_id).toBeNull();
    expect(getPage(db, "rowx")?.parent_id).toBe("dbx");
  });

  it("upgrades pages imported before databases existed", () => {
    const { blocks, collections, views, users } = fixture();
    const noDefinitions = collections.map(({ id, name }) => ({ id, name }));
    run(blocks, noDefinitions, [], users);
    expect(getPage(db, "row1")?.database_id).toBeNull();
    const second = run(blocks, collections, views, users);
    expect(second).toMatchObject({ pagesCreated: 0, databasesConverted: 2, rowsConverted: 3 });
    expect(getPage(db, "row1")?.database_id).toBe("db1");
  });

  it("never re-imports a finished database, so local edits and deletions stay", () => {
    const { blocks, collections, views, users } = fixture();
    run(blocks, collections, views, users);
    const note = listProperties(db, "db1").find((p) => p.name === "Note")!;
    setCell(db, "row1", note.id, "Edited here");
    trashPage(db, "row2");
    db.prepare("UPDATE property SET name = 'Renamed' WHERE id = ?").run(note.id);

    const second = run(blocks, collections, views, users);
    expect(second).toMatchObject({ databasesConverted: 0, databasesAlreadyImported: 2, pagesCreated: 0 });
    expect(getRow(db, "row1").row.cells[note.id]).toBe("Edited here");
    expect(getPage(db, "row2")?.trashed_at).not.toBeNull();
    expect(listProperties(db, "db1").find((p) => p.id === note.id)?.name).toBe("Renamed");
  });

  it("leaves a row the owner moved elsewhere as an ordinary page, and still converts the rest", () => {
    const { blocks, collections, views, users } = fixture();
    const noDefinitions = collections.map(({ id, name }) => ({ id, name }));
    run(blocks, noDefinitions, [], users);
    db.prepare("UPDATE page SET parent_id = 'root' WHERE id = 'row2'").run();
    const second = run(blocks, collections, views, users);
    expect(second).toMatchObject({ rowsConverted: 2, rowsLeftAsPages: 1 });
    expect(getPage(db, "row2")).toMatchObject({ parent_id: "root", database_id: null });
  });

  it("leaves nothing half-finished when a database fails, because rows only get their values in that step", () => {
    const { blocks, collections, views, users } = fixture();
    db.prepare("INSERT INTO page (id, position, title, created_at, updated_at) VALUES ('blocker', 1, '', 1, 1)").run();
    db.prepare("INSERT INTO property (id, database_id, name, type, config, position) VALUES ('db1:stat', 'blocker', 'Clash', 'text', '{}', 1)").run();
    expect(() => run(blocks, collections, views, users)).toThrow();
    expect(getPage(db, "db1")).toBeUndefined();
    expect(getPage(db, "row1")).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM cell").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT source_id FROM import_source").all()).toEqual([]);
  });

  it("gives rows added after a finished import their values, and leaves existing rows alone", () => {
    const { blocks, collections, views, users } = fixture();
    run(blocks, collections, views, users);
    const note = listProperties(db, "db1").find((p) => p.name === "Note")!;
    setCell(db, "row1", note.id, "Edited here");
    const newer: Fixture = {
      id: "row3",
      type: "page",
      parent_table: "collection",
      parent_id: "c1",
      properties: { title: [["Added later"]], numb: [["7"]], stat: [["Brand new option"]], when: [["‣", [["d", { start_date: "2026-03-01" }]]]], rel1: [["‣", [["p", "other1"]]]] },
    };
    const second = run([...blocks, newer], collections, views, users);
    expect(second).toMatchObject({ rowsAddedToFinishedDatabases: 1, databasesConverted: 0 });
    expect(getPage(db, "row3")).toMatchObject({ database_id: "db1", parent_id: "db1" });
    const { row } = getRow(db, "row3");
    expect(row.cells["db1:numb"]).toBe(7);
    expect(row.cells["db1:when"]).toEqual({ start: "2026-03-01" });
    expect(listProperties(db, "db1").find((p) => p.name === "Stage")!.config.options?.map((o) => o.name)).toContain("Brand new option");
    expect(getRow(db, "other1").row.cells["db2:back"]).toEqual(expect.arrayContaining(["row3"]));
    expect(getRow(db, "row1").row.cells[note.id]).toBe("Edited here");
  });

  it("repairs a two-way link the cache only held on one side, keeping unavailable ids", () => {
    const { blocks, collections, views, users } = fixture();
    const oneSided = blocks.map((block) => (block.id === "other1" ? { ...block, properties: { title: [["Linked"]] } } : block));
    const report = run(oneSided, collections, views, users);
    expect(report.relationLinksRepaired).toBe(1);
    expect(getRow(db, "other1").row.cells["db2:back"]).toEqual(["row1"]);
    expect(getRow(db, "row1").row.cells["db1:rel1"]).toEqual(["other1", "uncached-row"]);
    // Now a normal edit behaves, because both sides agree.
    setCell(db, "row1", "db1:rel1", ["uncached-row"]);
    expect(getRow(db, "other1").row.cells["db2:back"]).toBeUndefined();
  });

  it("drops a whole OR filter it can't fully convert, because dropping one branch would hide rows", () => {
    const orFilter = (filters: unknown[]) => ({ operator: "or", filters });
    const done = { property: "stat", filter: { operator: "enum_is", value: { type: "exact", value: "Done" } } };
    const unsupported = { property: "ppl1", filter: { operator: "person_contains", value: { type: "exact", value: "me" } } };
    const report = runFixture([], [
      { id: "or-bad", type: "table", name: "Or bad", parent_id: "db1", query2: { filter: orFilter([done, unsupported]) } },
      { id: "or-good", type: "table", name: "Or good", parent_id: "db1", query2: { filter: orFilter([done, { property: "chk1", filter: { operator: "checkbox_is", value: { type: "exact", value: true } } }]) } },
      { id: "and-nested", type: "table", name: "Nested", parent_id: "db1", query2: { filter: { operator: "and", filters: [done, orFilter([done, unsupported])] } } },
    ]);
    const byName = (name: string) => listViews(db, "db1").find((v) => v.name === name)!;
    expect(byName("Or bad").config.filter).toBeUndefined();
    expect(queryDatabase(db, "db1", byName("Or bad").id).rows).toHaveLength(2);
    expect(byName("Or good").config.filter?.rules).toHaveLength(2);
    expect(byName("Nested").config.filter?.rules).toEqual([{ propertyId: "db1:stat", operator: "is", value: "o2" }]);
    expect(report.filterRulesDropped).toBeGreaterThanOrEqual(3);
  });
});

describe("repairing the page tree", () => {
  const MAIN = "space-main";
  const OTHER = "space-other";
  let cachePath: string;
  let apiPath: string;
  let cache: Database.Database;

  type CachedBlock = { id: string; type?: string; parent_id?: string | null; parent_table?: string; space_id?: string; collection_id?: string | null; properties?: unknown; created?: boolean };

  function cached(block: CachedBlock): void {
    cache
      .prepare("INSERT INTO block (id, type, properties, content, format, collection_id, parent_id, parent_table, alive, moved_to_trash_time, created_time, last_edited_time, created_by_id, last_edited_by_id, space_id) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 1, NULL, NULL, NULL, NULL, NULL, ?)")
      .run(block.id, block.type ?? "page", JSON.stringify(block.properties ?? { title: [[block.id]] }), block.collection_id ?? null, block.parent_id ?? null, block.parent_table ?? "space", block.space_id ?? MAIN);
    if (block.created !== false) {
      db.prepare("INSERT INTO page (id, parent_id, position, title, created_at, updated_at) VALUES (?, NULL, 1, ?, 100, 200)").run(block.id, block.id);
    }
  }

  function repair(): ReturnType<NotionCacheImporter["repairTree"]> {
    cache.close();
    const report = new NotionCacheImporter(db, cachePath).repairTree(apiPath);
    cache = new Database(cachePath);
    return report;
  }

  const parentTitle = (id: string) => {
    const parent = getPage(db, id)?.parent_id;
    return parent ? getPage(db, parent)?.title : null;
  };
  const inApi = (ids: string[]) => {
    const api = new Database(apiPath);
    api.exec("CREATE TABLE IF NOT EXISTS block (id TEXT, alive INTEGER)");
    for (const id of ids) api.prepare("INSERT INTO block VALUES (?, 1)").run(id);
    api.close();
  };
  const topLevelTitles = () => (db.prepare("SELECT title FROM page WHERE parent_id IS NULL AND database_id IS NULL AND trashed_at IS NULL ORDER BY title").all() as { title: string }[]).map((row) => row.title);

  beforeEach(() => {
    cachePath = join(dir, "repair-cache.db");
    apiPath = join(dir, "repair-api.db");
    cache = new Database(cachePath);
    cache.exec(`
      CREATE TABLE block (id TEXT, type TEXT, properties TEXT, content TEXT, format TEXT, collection_id TEXT, parent_id TEXT, parent_table TEXT, alive INTEGER, moved_to_trash_time INTEGER, created_time INTEGER, last_edited_time INTEGER, created_by_id TEXT, last_edited_by_id TEXT, space_id TEXT);
      CREATE TABLE collection (id TEXT, name TEXT, schema TEXT, alive INTEGER);
      CREATE TABLE collection_view (id TEXT, type TEXT, name TEXT, parent_id TEXT, format TEXT, query2 TEXT, alive INTEGER);
      CREATE TABLE notion_user (id TEXT, name TEXT, given_name TEXT, family_name TEXT);
      CREATE TABLE space (id TEXT, name TEXT);
    `);
    cache.prepare("INSERT INTO space VALUES (?, ?), (?, ?)").run(MAIN, "Main", OTHER, "Side Project");
    inApi([]);
  });

  afterEach(() => {
    cache.close();
  });

  it("keeps real top-level pages and gives everything else a place", () => {
    inApi(["real"]);
    cached({ id: "real" });
    cached({ id: "gone-root" });
    cached({ id: "home-system", type: "personal_home_page" });
    cached({ id: "workflow-page", parent_table: "workflow", parent_id: "w1" });
    cached({ id: "parent" });
    cached({ id: "kid", parent_table: "block", parent_id: "parent" });
    cached({ id: "m1", parent_table: "block", parent_id: "lost" });
    cached({ id: "m2", parent_table: "block", parent_id: "lost" });
    cached({ id: "lone", parent_table: "block", parent_id: "lost-too" });
    cached({ id: "side-root", space_id: OTHER });
    cached({ id: "side-lost", parent_table: "block", parent_id: "lost-3", space_id: OTHER });
    for (let n = 0; n < 200; n++) cached({ id: `crowd${n}`, parent_table: "block", parent_id: "lost" });

    const report = repair();

    expect(topLevelTitles()).toEqual(["Not found in Notion", "Side Project", "real"]);
    expect(report.topLevelBefore).toBeGreaterThan(200);
    expect(report.topLevelAfter).toBe(3);
    expect(parentTitle("kid")).toBe("parent");
    expect(parentTitle("gone-root")).toBe("Not found in Notion");
    expect(parentTitle("home-system")).toBe("Not found in Notion");
    expect(parentTitle("workflow-page")).toBe("Not found in Notion");
    expect(parentTitle("parent")).toBe("Not found in Notion");
    expect(parentTitle("m1")).toBe("Pages from a missing parent");
    expect(parentTitle("crowd7")).toBe("Pages from a missing parent");
    expect(parentTitle("lone")).toBe("Not found in Notion");
    expect(parentTitle("side-root")).toBe("Side Project");
    expect(parentTitle("side-lost")).toBe("Side Project");
  });

  it("groups each database's stranded rows in a folder named after it, listing them in its body", () => {
    cache.prepare("INSERT INTO collection VALUES ('c1', ?, NULL, 1)").run(JSON.stringify([["Books"]]));
    cached({ id: "r1", parent_table: "collection", parent_id: "c1" });
    cached({ id: "r2", parent_table: "collection", parent_id: "c1" });
    cached({ id: "r3", parent_table: "collection", parent_id: "c-unnamed" });

    repair();

    expect(parentTitle("r1")).toBe("Books");
    expect(parentTitle("r3")).toBe("Untitled database");
    expect(parentTitle(getPage(db, "r1")!.parent_id!)).toBe("Not found in Notion");
    const folder = getPage(db, "r1")!.parent_id!;
    const doc = new Y.Doc();
    loadBody(db, folder, doc);
    expect(doc.getXmlFragment(BODY_FIELD).toString()).toBe('<pageref pageId="r1"></pageref><pageref pageId="r2"></pageref>');
    expect(backlinks(db, "r1").map((link) => link.id)).toEqual([folder]);
  });

  it("puts rows under their view's page when that page is here, but never inside another database", () => {
    cached({ id: "view-page", type: "collection_view", collection_id: "c1", parent_table: "block", parent_id: "lost" });
    cached({ id: "r1", parent_table: "collection", parent_id: "c1" });
    cached({ id: "other-db", type: "collection_view", collection_id: "c2", parent_table: "block", parent_id: "lost" });
    db.prepare("UPDATE page SET is_database = 1 WHERE id = 'other-db'").run();
    cached({ id: "r2", parent_table: "collection", parent_id: "c2" });

    repair();

    expect(parentTitle("r1")).toBe("view-page");
    expect(getPage(db, "r2")?.database_id).toBeNull();
    expect(parentTitle("r2")).toBe("Untitled database");
  });

  it("turns stranded rows into a real database when their definition is known", () => {
    cache.prepare("INSERT INTO collection VALUES ('c1', ?, ?, 1)").run(JSON.stringify([["Tasks"]]), JSON.stringify({ title: { name: "Name", type: "title" }, hrs: { name: "Hours", type: "number" } }));
    cached({ id: "r1", parent_table: "collection", parent_id: "c1", properties: { title: [["One"]], hrs: [["4"]] } });
    cached({ id: "r2", parent_table: "collection", parent_id: "c1", properties: { title: [["Two"]], hrs: [["5"]] } });

    const report = repair();

    expect(report.databasesConverted).toBe(1);
    const home = getPage(db, "r1")!.parent_id!;
    expect(getPage(db, home)).toMatchObject({ is_database: 1, title: "Tasks" });
    expect(getPage(db, "r1")?.database_id).toBe(home);
    expect((db.prepare("SELECT value FROM cell WHERE page_id = 'r2' AND property_id = ?").get(`${home}:hrs`) as { value: string }).value).toBe("5");
    expect(topLevelTitles()).toEqual(["Not found in Notion"]);
  });

  it("leaves alone what's made here, what's trashed, and any page's edit time", () => {
    db.prepare("INSERT INTO page (id, parent_id, position, title, created_at, updated_at) VALUES ('mine', NULL, 1, 'Made here', 100, 200)").run();
    cached({ id: "binned", parent_table: "block", parent_id: "lost" });
    db.prepare("UPDATE page SET trashed_at = 5 WHERE id = 'binned'").run();
    cached({ id: "stranded", parent_table: "block", parent_id: "lost-2" });

    repair();

    expect(getPage(db, "mine")?.parent_id).toBeNull();
    expect(getPage(db, "binned")).toMatchObject({ parent_id: null, trashed_at: 5 });
    expect(getPage(db, "stranded")?.updated_at).toBe(200);
  });

  it("changes nothing the second time", () => {
    cached({ id: "m1", parent_table: "block", parent_id: "lost" });
    cached({ id: "m2", parent_table: "block", parent_id: "lost" });
    cached({ id: "side", space_id: OTHER });
    repair();
    const pages = db.prepare("SELECT id, parent_id, position FROM page ORDER BY id").all();
    const revisions = db.prepare("SELECT COUNT(*) AS n FROM page_revision").get();

    const second = repair();

    expect(second).toMatchObject({ foldersCreated: 0, movedUnderParent: 0, movedIntoNotFound: 0, movedIntoWorkspace: 0, databasesConverted: 0 });
    expect(db.prepare("SELECT id, parent_id, position FROM page ORDER BY id").all()).toEqual(pages);
    expect(db.prepare("SELECT COUNT(*) AS n FROM page_revision").get()).toEqual(revisions);
  });

  it("never moves a row under a view that sits inside that same row", () => {
    cached({ id: "row", parent_table: "collection", parent_id: "c1" });
    cached({ id: "inner-view", type: "collection_view", collection_id: "c1", parent_table: "block", parent_id: "row" });
    db.prepare("UPDATE page SET parent_id = 'row' WHERE id = 'inner-view'").run();

    repair();

    expect(parentTitle("row")).toBe("Untitled database");
    expect(parentTitle("inner-view")).toBe("row");
    const reachable = db.prepare("WITH RECURSIVE t(id) AS (SELECT id FROM page WHERE parent_id IS NULL UNION ALL SELECT p.id FROM page p JOIN t ON p.parent_id = t.id) SELECT COUNT(*) AS n FROM t").get();
    expect(reachable).toEqual(db.prepare("SELECT COUNT(*) AS n FROM page").get());
  });

  it("doesn't turn a page made here into a database because rows ended up beneath it", () => {
    db.prepare("INSERT INTO page (id, parent_id, position, title, created_at, updated_at) VALUES ('mine', NULL, 1, 'My page', 100, 200)").run();
    cache.prepare("INSERT INTO collection VALUES ('c1', ?, ?, 1)").run(JSON.stringify([["Tasks"]]), JSON.stringify({ title: { name: "Name", type: "title" } }));
    cached({ id: "r1", parent_table: "collection", parent_id: "c1" });
    db.prepare("UPDATE page SET parent_id = 'mine' WHERE id = 'r1'").run();

    const report = repair();

    expect(getPage(db, "mine")?.is_database).toBe(0);
    expect(getPage(db, "r1")?.database_id).toBeNull();
    expect(report.databasesConverted).toBe(0);
  });

  it("keeps a restored page visible instead of returning it to a trashed parent or folder", () => {
    cached({ id: "binned-parent" });
    db.prepare("UPDATE page SET trashed_at = 5 WHERE id = 'binned-parent'").run();
    cached({ id: "restored", parent_table: "block", parent_id: "binned-parent" });
    cached({ id: "binned-view", type: "collection_view", collection_id: "c1", parent_table: "block", parent_id: "lost" });
    db.prepare("UPDATE page SET trashed_at = 5 WHERE id = 'binned-view'").run();
    cached({ id: "row", parent_table: "collection", parent_id: "c1" });
    repair();
    expect(parentTitle("restored")).toBe("Not found in Notion");
    expect(parentTitle("row")).toBe("Untitled database");

    db.prepare("UPDATE page SET trashed_at = 9 WHERE title = 'Not found in Notion'").run();
    cached({ id: "later", parent_table: "block", parent_id: "lost-2" });
    const second = repair();
    expect(getPage(db, "later")).toMatchObject({ parent_id: null, trashed_at: null });
    expect(second.movedIntoNotFound).toBe(0);
  });

  it("leaves edit times alone when rows become a database", () => {
    cache.prepare("INSERT INTO collection VALUES ('c1', ?, ?, 1)").run(JSON.stringify([["Tasks"]]), JSON.stringify({ title: { name: "Name", type: "title" } }));
    cached({ id: "r1", parent_table: "collection", parent_id: "c1" });
    cache.prepare("UPDATE block SET last_edited_time = 150 WHERE id = 'r1'").run();

    expect(repair().databasesConverted).toBe(1);
    expect(getPage(db, "r1")).toMatchObject({ updated_at: 200 });
    expect(getPage(db, "r1")?.database_id).not.toBeNull();
  });

  it("shows a database in its original page if a later merge finds that page", () => {
    const schema = JSON.stringify({ title: { name: "Name", type: "title" } });
    cache.prepare("INSERT INTO collection VALUES ('c1', ?, ?, 1)").run(JSON.stringify([["Tasks"]]), schema);
    cached({ id: "r1", parent_table: "collection", parent_id: "c1" });
    repair();
    const home = getPage(db, "r1")!.parent_id!;

    const laterPath = join(dir, "later-source.db");
    const later = new Database(laterPath);
    later.exec(`
      CREATE TABLE block (id TEXT, type TEXT, properties TEXT, content TEXT, format TEXT, collection_id TEXT, parent_id TEXT, parent_table TEXT, alive INTEGER, moved_to_trash_time INTEGER, created_time INTEGER, last_edited_time INTEGER, created_by_id TEXT, last_edited_by_id TEXT);
      CREATE TABLE collection (id TEXT, name TEXT, schema TEXT, alive INTEGER);
      CREATE TABLE collection_view (id TEXT, type TEXT, name TEXT, parent_id TEXT, format TEXT, query2 TEXT, alive INTEGER);
      CREATE TABLE notion_user (id TEXT, name TEXT, given_name TEXT, family_name TEXT);
      CREATE TABLE incomplete_page (id TEXT);
      CREATE TABLE incomplete_property (page_id TEXT, property_key TEXT);
    `);
    later.prepare("INSERT INTO collection VALUES ('c1', ?, ?, 1)").run(JSON.stringify([["Tasks"]]), schema);
    later.prepare("INSERT INTO block (id, type, properties, content, format, collection_id, parent_id, parent_table, alive) VALUES ('original', 'collection_view_page', ?, '[]', ?, 'c1', NULL, 'space', 1)").run(JSON.stringify({ title: [["Tasks"]] }), JSON.stringify({ collection_pointer: { id: "c1" } }));
    later.close();

    const report = new NotionCacheImporter(db, laterPath, { refresh: true }).run();

    expect(report.databasesAlreadyImported).toBe(1);
    expect(getPage(db, "original")).toMatchObject({ is_database: 0, linked_database_id: home });
    expect(getPage(db, "r1")?.database_id).toBe(home);
  });

  it("nests a page under a parent that's here even when the parent doesn't list it", () => {
    const { blocks } = { blocks: [{ id: "p1", type: "page", properties: { title: [["Parent"]] }, content: [] }, { id: "k1", type: "page", properties: { title: [["Kid"]] }, parent_table: "block", parent_id: "p1" }] as Fixture[] };
    run(blocks);
    expect(getPage(db, "k1")?.parent_id).toBe("p1");
  });
});
