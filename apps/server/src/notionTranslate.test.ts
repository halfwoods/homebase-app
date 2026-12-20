import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { BODY_FIELD, loadBody, storeBody } from "./body.js";
import { listProperties, setCell } from "./databases.js";
import { openDb, type Db } from "./db.js";
import { saveFile } from "./files.js";
import { NotionCacheImporter, bodyToDoc, type ImportReport } from "./importNotion.js";
import { openCache } from "./notionFetch.js";
import { translateNotionCache } from "./notionTranslate.js";
import { backlinks, getPage, searchPages, trashPage } from "./pages.js";

type Json = Record<string, unknown>;

let root: string;
let cacheDir: string;
let dataDir: string;
let raw: Database.Database;
let db: Db;

const OLD = "2026-01-01T00:00:00.000Z";
const NEWER = "2026-06-01T00:00:00.000Z";

const text = (content: string, extra: Json = {}): Json => ({ type: "text", plain_text: content, annotations: {}, ...extra });
const title = (content: string): Json => ({ id: "title", type: "title", title: [text(content)] });

function object(kind: string, id: string, value: Json): void {
  raw.prepare("INSERT OR REPLACE INTO object (kind, id, json) VALUES (?, ?, ?)").run(kind, id, JSON.stringify({ id, ...value }));
}

function childrenRead(id: string, failure: string | null = null): void {
  raw.prepare("INSERT OR REPLACE INTO queue (kind, id, done, failure) VALUES ('children', ?, 1, ?)").run(id, failure);
}

function page(id: string, name: string, extra: Json = {}): void {
  object("page", id, { object: "page", parent: { type: "workspace", workspace: true }, last_edited_time: OLD, created_time: OLD, properties: { title: title(name) }, ...extra });
  childrenRead(id);
}

function row(id: string, source: string, properties: Json, extra: Json = {}): void {
  page(id, "", { parent: { type: "data_source_id", data_source_id: source, database_id: "unused" }, properties, ...extra });
}

function block(id: string, parent: string, position: number, type: string, data: Json = {}, extra: Json = {}): void {
  raw.prepare("INSERT OR REPLACE INTO block (id, parent_id, position, json) VALUES (?, ?, ?, ?)").run(id, parent, position, JSON.stringify({ object: "block", id, type, has_children: false, [type]: data, last_edited_time: OLD, ...extra }));
  childrenRead(id);
}

const paragraph = (id: string, parent: string, position: number, content: string) => block(id, parent, position, "paragraph", { rich_text: [text(content)] });

function storedFile(owner: string, path: string, contents: string, name: string, mime: string): string {
  const hash = createHashOf(contents);
  mkdirSync(join(cacheDir, "files", hash.slice(0, 2)), { recursive: true });
  writeFileSync(join(cacheDir, "files", hash.slice(0, 2), hash), contents);
  const urlPath = `storage.test/${hash}`;
  raw.prepare("INSERT OR REPLACE INTO blob (url_path, hash, name, mime, size) VALUES (?, ?, ?, ?, ?)").run(urlPath, hash, name, mime, contents.length);
  raw.prepare("INSERT OR REPLACE INTO file_use (owner_id, path, url_path) VALUES (?, ?, ?)").run(owner, path, urlPath);
  return hash;
}

async function merge(): Promise<ImportReport> {
  raw.close();
  const sourcePath = join(cacheDir, "source.db");
  translateNotionCache(cacheDir, sourcePath);
  const source = new Database(sourcePath, { readonly: true });
  for (const file of source.prepare("SELECT hash, name, mime FROM hosted_file").all() as { hash: string; name: string; mime: string }[]) {
    await saveFile(db, dataDir, createReadStream(join(cacheDir, "files", file.hash.slice(0, 2), file.hash)), file.name, file.mime);
  }
  source.close();
  const report = new NotionCacheImporter(db, sourcePath, { refresh: true }).run();
  raw = openCache(cacheDir);
  return report;
}

function bodyOf(id: string): string {
  const doc = new Y.Doc();
  loadBody(db, id, doc);
  return doc.getXmlFragment(BODY_FIELD).toString();
}

function editBody(id: string, words: string): void {
  const doc = new Y.Doc();
  loadBody(db, id, doc);
  const element = new Y.XmlElement("paragraph");
  element.insert(0, [new Y.XmlText(words)]);
  doc.getXmlFragment(BODY_FIELD).insert(0, [element]);
  storeBody(db, id, doc);
}

const cell = (pageId: string, propertyId: string) => {
  const found = db.prepare("SELECT value FROM cell WHERE page_id = ? AND property_id = ?").get(pageId, propertyId) as { value: string } | undefined;
  return found ? (JSON.parse(found.value) as unknown) : undefined;
};
const revisions = (id: string) => (db.prepare("SELECT COUNT(*) AS n FROM page_revision WHERE page_id = ?").get(id) as { n: number }).n;

function database(): void {
  page("home", "Workspace home");
  block("db1", "home", 0, "child_database", { title: "Tasks" });
  object("database", "db1", { object: "database", title: [text("Tasks")], is_inline: false, parent: { type: "page_id", page_id: "home" }, data_sources: [{ id: "ds1" }] });
  object("data_source", "ds1", {
    object: "data_source",
    title: [text("Tasks")],
    properties: {
      Name: { id: "title", name: "Name", type: "title", title: {} },
      Stage: { id: "s%3At", name: "Stage", type: "select", select: { options: [{ id: "o1", name: "Doing", color: "blue" }] } },
      Status: { id: "st", name: "Status", type: "status", status: { options: [{ id: "g1", name: "Open", color: "red" }], groups: [{ id: "gr", name: "To-do", color: "gray", option_ids: ["g1"] }] } },
      Tags: { id: "tg", name: "Tags", type: "multi_select", multi_select: { options: [{ id: "t1", name: "Red", color: "red" }] } },
      Hours: { id: "hr", name: "Hours", type: "number", number: { format: "dollar" } },
      Due: { id: "du", name: "Due", type: "date", date: {} },
      Done: { id: "dn", name: "Done", type: "checkbox", checkbox: {} },
      Site: { id: "ur", name: "Site", type: "url", url: {} },
      Note: { id: "nt", name: "Note", type: "rich_text", rich_text: {} },
      Owner: { id: "ow", name: "Owner", type: "people", people: {} },
      Files: { id: "fl", name: "Files", type: "files", files: {} },
      Other: { id: "rl", name: "Other", type: "relation", relation: { data_source_id: "ds2", type: "dual_property", dual_property: { synced_property_id: "bk", synced_property_name: "Back" } } },
      Total: { id: "rp", name: "Total", type: "rollup", rollup: { relation_property_id: "rl", rollup_property_id: "am", function: "sum" } },
      Double: { id: "fm", name: "Double", type: "formula", formula: { expression: 'prop("Hours") * 2' } },
      Ref: { id: "rf", name: "Ref", type: "formula", formula: { expression: "{{notion:block_property:hr:00000000:abc}} + 1" } },
      Pressed: { id: "bt", name: "Pressed", type: "button", button: {} },
    },
  });
  block("db2", "home", 1, "child_database", { title: "Others" });
  object("database", "db2", { object: "database", title: [text("Others")], is_inline: true, parent: { type: "page_id", page_id: "home" }, data_sources: [{ id: "ds2" }] });
  object("data_source", "ds2", {
    object: "data_source",
    title: [text("Others")],
    properties: {
      Name: { id: "title", name: "Name", type: "title", title: {} },
      Back: { id: "bk", name: "Back", type: "relation", relation: { data_source_id: "ds1", type: "dual_property", dual_property: { synced_property_id: "rl", synced_property_name: "Other" } } },
      Amount: { id: "am", name: "Amount", type: "number", number: { format: "number" } },
    },
  });
  row("r1", "ds1", {
    Name: title("First"),
    Stage: { id: "s%3At", type: "select", select: { name: "Doing" } },
    Status: { id: "st", type: "status", status: { name: "Open" } },
    Tags: { id: "tg", type: "multi_select", multi_select: [{ name: "Red" }, { name: "Blue" }] },
    Hours: { id: "hr", type: "number", number: 3.5 },
    Due: { id: "du", type: "date", date: { start: "2026-03-01T10:00:00.000+00:00", end: "2026-03-02" } },
    Done: { id: "dn", type: "checkbox", checkbox: true },
    Site: { id: "ur", type: "url", url: "https://example.test/a" },
    Note: { id: "nt", type: "rich_text", rich_text: [text("hello "), { type: "mention", plain_text: "Project Mercury", annotations: {}, mention: { type: "page", page: { id: "elsewhere" } } }] },
    Owner: { id: "ow", type: "people", people: [{ object: "user", id: "u1" }, { object: "user", id: "u2", name: "Named In Value" }] },
    Files: { id: "fl", type: "files", files: [] },
    Other: { id: "rl", type: "relation", relation: [{ id: "x1" }] },
  });
  row("x1", "ds2", { Name: title("Linked"), Back: { id: "bk", type: "relation", relation: [] }, Amount: { id: "am", type: "number", number: 5 } });
  object("user", "u1", { object: "user", name: "Sample Person" });
  object("view", "v1", {
    object: "view",
    type: "board",
    name: "By stage",
    data_source_id: "ds1",
    parent: { type: "database_id", database_id: "db1" },
    sorts: [{ property: "Hours", direction: "descending" }, { timestamp: "created_time", direction: "ascending" }],
    filter: { and: [{ property: "Hours", number: { greater_than: 1 } }, { property: "Due", date: { past_week: {} } }, { property: "Stage", select: { equals: "Doing" } }] },
    configuration: { type: "board", group_by: { type: "select", property_id: "s%3At", sort: { type: "manual" } }, properties: [{ property_id: "title", visible: true }, { property_id: "Hours", visible: true, width: 200 }, { property_id: "nt", visible: false }] },
  });
  object("view", "v2", { object: "view", type: "calendar", name: "When", data_source_id: "ds1", parent: { type: "database_id", database_id: "db1" }, sorts: null, filter: null, configuration: { type: "calendar", date_property_id: "du" } });
  object("view", "v3", { object: "view", type: "chart", name: "Graph", data_source_id: "ds1", parent: { type: "database_id", database_id: "db1" }, configuration: null });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "homebase-translate-"));
  cacheDir = join(root, "cache");
  dataDir = join(root, "data");
  raw = openCache(cacheDir);
  db = openDb(dataDir);
});

afterEach(() => {
  raw.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("pages from the Notion API", () => {
  it("turns blocks into the same page bodies the desktop cache gives", async () => {
    page("p1", "Main", { icon: { type: "emoji", emoji: "📘" } });
    page("target", "Target page");
    page("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "Linked by URL");
    block("h", "p1", 0, "heading_2", { rich_text: [text("Section")] });
    block("t", "p1", 1, "paragraph", {
      rich_text: [
        text("bold", { annotations: { bold: true } }),
        text("site", { href: "https://example.test/" }),
        text("inner", { href: "https://www.notion.so/workspace/Target-aaaaaaaabbbbccccddddeeeeeeeeeeee" }),
        { type: "mention", plain_text: "Target page", annotations: {}, mention: { type: "page", page: { id: "target" } } },
      ],
    });
    block("l1", "p1", 2, "bulleted_list_item", { rich_text: [text("one")] });
    block("l2", "p1", 3, "bulleted_list_item", { rich_text: [text("two")] });
    block("td", "p1", 4, "to_do", { rich_text: [text("task")], checked: true });
    block("cd", "p1", 5, "code", { rich_text: [text("x = 1")], language: "Python" });
    block("cl", "p1", 6, "callout", { rich_text: [text("note")], icon: { type: "emoji", emoji: "🔥" } });
    block("tg", "p1", 7, "toggle", { rich_text: [text("more")] }, { has_children: true });
    paragraph("tgc", "tg", 0, "inside toggle");
    block("eq", "p1", 8, "equation", { expression: "E=mc^2" });
    block("ln", "p1", 9, "link_to_page", { type: "page_id", page_id: "target" });
    block("tb", "p1", 10, "table", { table_width: 2, has_column_header: true });
    block("r0", "tb", 0, "table_row", { cells: [[text("A")], [text("B")]] });
    block("r1", "tb", 1, "table_row", { cells: [[text("1")], [text("2")]] });
    block("sub", "p1", 11, "child_page", { title: "Nested" });
    page("sub", "Nested", { parent: { type: "page_id", page_id: "p1" } });
    block("odd", "p1", 12, "unsupported", { block_type: "ai_block" });

    const report = await merge();

    expect(report.pagesCreated).toBe(4);
    expect(getPage(db, "p1")).toMatchObject({ title: "Main", icon: "📘", parent_id: null });
    expect(getPage(db, "sub")?.parent_id).toBe("p1");
    const body = bodyOf("p1");
    expect(body).toContain("<heading level=\"2\">Section</heading>");
    expect(body).toContain("<bold>bold</bold>");
    expect(body).toContain('href="https://example.test/"');
    expect(body).toContain('href="/p/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"');
    expect(body.match(/<bulletlist>/g)).toHaveLength(1);
    expect(body).toContain('<taskitem checked="true">');
    expect(body).toContain('language="python"');
    expect(body).toContain('icon="🔥"');
    expect(body).toContain("inside toggle");
    expect(body).toContain("<code>E=mc^2</code>");
    expect(body).toContain('<pageref pageId="target">');
    expect(body).toContain('<pageref pageId="sub">');
    expect(body).toContain("<tableheader");
    expect(report.unsupported).toEqual({ unsupported: 1 });
    expect(backlinks(db, "target").map((link) => link.id)).toEqual(["p1"]);
  });

  it("keeps Notion's wording for mentions it can't resolve, and a link preview's title", async () => {
    page("p1", "Mentions");
    block("t", "p1", 0, "paragraph", {
      rich_text: [
        { type: "mention", plain_text: "Page Out Of Reach", annotations: {}, mention: { type: "page", page: { id: "unreadable" } } },
        { type: "mention", plain_text: "@Sample Person", annotations: {}, mention: { type: "user", user: { object: "user", id: "u9" } } },
        { type: "mention", plain_text: "https://example.test/long", href: "https://example.test/long", annotations: {}, mention: { type: "link_mention", link_mention: { href: "https://example.test/long", title: "A Nice Title" } } },
      ],
    });
    await merge();
    const body = bodyOf("p1");
    expect(body).toContain("Page Out Of Reach");
    expect(body).toContain("@Sample Person");
    expect(body).toContain("A Nice Title");
    expect(body).toContain('href="https://example.test/long"');
  });

  it("turns an image stored inside its address into an ordinary stored file", async () => {
    page("p1", "Inline");
    const bytes = Buffer.from("fake png bytes");
    block("i1", "p1", 0, "image", { type: "external", external: { url: `data:image/png;base64,${bytes.toString("base64")}` }, caption: [] });
    block("i2", "p1", 1, "image", { type: "external", external: { url: "data:image/svg+xml,%3Csvg%3E" }, caption: [] });

    const report = await merge();

    const hash = createHash("sha256").update(bytes).digest("hex");
    expect(bodyOf("p1")).toContain(`src="/hb/api/files/${hash}"`);
    expect(db.prepare("SELECT name, mime FROM file WHERE hash = ?").get(hash)).toEqual({ name: "image.png", mime: "image/png" });
    expect(report.filesNotImported).toBe(1);
  });

  it("brings in files, keeps outside images as links, and shows a gap for one that failed", async () => {
    page("p1", "Files");
    block("i1", "p1", 0, "image", { type: "file", file: { url: "https://storage.test/expired?sig=1" }, caption: [text("A cat")] });
    const image = storedFile("i1", "image", "image bytes", "cat.png", "image/png");
    block("f1", "p1", 1, "file", { type: "file", file: { url: "https://storage.test/expired?sig=2" }, name: "report.pdf", caption: [] });
    const attachment = storedFile("f1", "file", "pdf bytes", "report.pdf", "application/pdf");
    block("s1", "p1", 2, "image", { type: "file", file: { url: "https://storage.test/expired?sig=3" }, caption: [] });
    const svg = storedFile("s1", "image", "<svg></svg>", "logo.svg", "image/svg+xml");
    block("e1", "p1", 3, "image", { type: "external", external: { url: "https://example.test/photo.png" }, caption: [] });
    block("x1", "p1", 4, "image", { type: "file", file: { url: "https://storage.test/expired?sig=4" }, caption: [] });

    const report = await merge();

    const body = bodyOf("p1");
    expect(body).toContain(`src="/hb/api/files/${image}"`);
    expect(body).toContain('alt="A cat"');
    expect(body).toContain(`url="/hb/api/files/${attachment}"`);
    expect(body).toContain('mime="application/pdf"');
    expect(body).toContain(`url="/hb/api/files/${svg}"`);
    expect(body).toContain('src="https://example.test/photo.png"');
    expect(body).toContain("not imported yet");
    expect(body).not.toContain("storage.test");
    expect(report.filesNotImported).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM file").get()).toEqual({ n: 3 });
  });
});

describe("databases from the Notion API", () => {
  it("converts schema, values and views", async () => {
    database();
    const report = await merge();

    expect(report).toMatchObject({ databasesConverted: 2, rowsConverted: 2, viewsConverted: 2, viewsSkipped: 1, formulasConverted: 2, rollupsNeedingSetup: 0, relationsToMissingDatabases: 0 });
    expect(getPage(db, "db1")?.is_database).toBe(1);
    expect(getPage(db, "r1")).toMatchObject({ database_id: "db1", parent_id: "db1", title: "First" });

    const properties = listProperties(db, "db1");
    const byName = new Map(properties.map((property) => [property.name, property]));
    expect(byName.get("Stage")?.id).toBe("db1:s:t");
    expect(byName.has("Pressed")).toBe(false);
    expect(byName.get("Hours")?.config.numberFormat).toBe("dollar");
    expect(byName.get("Other")?.config).toMatchObject({ databaseId: "db2", syncedPropertyId: "db2:bk" });
    expect(byName.get("Total")?.config).toMatchObject({ relationPropertyId: "db1:rl", targetPropertyId: "db2:am", aggregation: "sum" });
    expect(byName.get("Double")?.config.expression).toBe('prop("Hours") * 2');
    expect(byName.get("Ref")?.config.expression).toBe('prop("Hours") + 1');
    expect(byName.get("Status")?.config.groups).toEqual([{ id: "gr", name: "To-do", color: "gray", optionIds: ["g1"] }]);

    expect(cell("r1", "db1:s:t")).toBe("o1");
    expect(cell("r1", "db1:tg")).toEqual(["t1", "Blue"]);
    expect(cell("r1", "db1:hr")).toBe(3.5);
    expect(cell("r1", "db1:du")).toEqual({ start: "2026-03-01T10:00:00.000+00:00", end: "2026-03-02" });
    expect(cell("r1", "db1:dn")).toBe(true);
    expect(cell("r1", "db1:ur")).toBe("https://example.test/a");
    expect(cell("r1", "db1:nt")).toBe("hello Project Mercury");
    expect(cell("r1", "db1:ow")).toEqual([{ id: "u1", name: "Sample Person" }, { id: "u2", name: "Named In Value" }]);
    expect(cell("r1", "db1:rl")).toEqual(["x1"]);
    expect(cell("x1", "db2:bk")).toEqual(["r1"]);

    const views = db.prepare("SELECT id, name, type, config FROM view WHERE database_id = 'db1' ORDER BY position").all() as { id: string; name: string; type: string; config: string }[];
    expect(views.map((view) => view.id)).toEqual(["v1", "v2"]);
    const board = JSON.parse(views[0]!.config) as Json;
    expect(board).toMatchObject({ groupBy: "db1:s:t", visibleProperties: ["db1:title", "db1:hr"], widths: { "db1:hr": 200 }, sort: [{ propertyId: "db1:hr", direction: "descending" }] });
    expect((board.filter as { rules: { propertyId: string }[] }).rules.map((rule) => rule.propertyId)).toEqual(["db1:hr", "db1:s:t"]);
    expect(JSON.parse(views[1]!.config)).toMatchObject({ dateProperty: "db1:du" });
  });

  it("stores file cells by hash, so they're served from here", async () => {
    database();
    row("r2", "ds1", { Name: title("With file"), Files: { id: "fl", type: "files", files: [{ name: "a.txt", type: "file", file: { url: "https://storage.test/a?sig=1" } }, { name: "b", type: "external", external: { url: "https://example.test/b" } }] } });
    const hash = storedFile("r2", "properties.Files.files[0]", "cell file", "a.txt", "text/plain");
    await merge();
    expect(cell("r2", "db1:fl")).toEqual([{ name: "a.txt", hash }, { name: "b", url: "https://example.test/b" }]);
  });

  it("gives a linked view its source's rows without taking them from the real database", async () => {
    database();
    block("lv", "home", 2, "child_database", { title: "Linked view" });
    object("view", "v9", { object: "view", type: "table", name: "Linked", data_source_id: "ds1", parent: { type: "database_id", database_id: "lv" }, configuration: { type: "table" } });
    await merge();
    expect(getPage(db, "lv")).toMatchObject({ is_database: 0, linked_database_id: "db1" });
    expect(getPage(db, "r1")?.parent_id).toBe("db1");
  });
});

describe("merging into what's already here", () => {
  it("updates an unedited page as an edit, so a browser's stale copy doesn't duplicate content", async () => {
    page("p1", "Page");
    paragraph("a", "p1", 0, "old words");
    await merge();
    const stale = new Y.Doc();
    loadBody(db, "p1", stale);

    paragraph("a", "p1", 0, "new words");
    const report = await merge();
    expect(report.pagesRefreshed).toBe(1);

    const stored = db.prepare("SELECT state FROM page_body WHERE page_id = 'p1'").get() as { state: Buffer };
    Y.applyUpdate(stale, stored.state);
    expect(stale.getXmlFragment(BODY_FIELD).toString()).toBe("<paragraph>new words</paragraph>");
    expect(searchPages(db, "new").map((result) => result.id)).toEqual(["p1"]);
    expect(searchPages(db, "old")).toEqual([]);
  });

  it("keeps a page edited here, and doesn't touch it on later runs", async () => {
    page("p1", "Page");
    paragraph("a", "p1", 0, "from notion");
    await merge();
    editBody("p1", "my own words");
    const edited = bodyOf("p1");

    paragraph("a", "p1", 0, "changed in notion");
    const report = await merge();

    expect(report).toMatchObject({ pagesKeptEdited: 1, pagesRefreshed: 0 });
    expect(bodyOf("p1")).toBe(edited);
  });

  it("can refresh repeatedly, leaves no extra revisions when nothing changed, and then respects a local edit", async () => {
    page("p1", "Page");
    paragraph("a", "p1", 0, "one");
    await merge();
    const firstCount = revisions("p1");

    expect(await merge()).toMatchObject({ pagesUnchanged: 1, pagesRefreshed: 0 });
    expect(revisions("p1")).toBe(firstCount);

    paragraph("a", "p1", 0, "two");
    expect(await merge()).toMatchObject({ pagesRefreshed: 1 });
    paragraph("a", "p1", 0, "three");
    expect(await merge()).toMatchObject({ pagesRefreshed: 1, pagesKeptEdited: 0 });
    expect(bodyOf("p1")).toBe("<paragraph>three</paragraph>");

    editBody("p1", "mine");
    paragraph("a", "p1", 0, "four");
    expect(await merge()).toMatchObject({ pagesKeptEdited: 1 });
    expect(bodyOf("p1")).toContain("mine");
  });

  it("updates a title only if it hasn't been changed here", async () => {
    page("p1", "First title");
    page("p2", "Second title");
    await merge();
    db.prepare("UPDATE page SET title = 'Renamed here' WHERE id = 'p2'").run();
    page("p1", "New first");
    page("p2", "New second");
    await merge();
    expect(getPage(db, "p1")?.title).toBe("New first");
    expect(getPage(db, "p2")?.title).toBe("Renamed here");
  });

  it("never replaces a page it only partly read", async () => {
    page("nested", "Failed deep down");
    block("tg", "nested", 0, "toggle", { rich_text: [text("t")] }, { has_children: true });
    paragraph("kept", "tg", 0, "good content");
    page("direct", "Failed at the top");
    paragraph("d1", "direct", 0, "good content too");
    await merge();
    const nestedBefore = bodyOf("nested");
    const directBefore = bodyOf("direct");

    raw.prepare("DELETE FROM block WHERE id IN ('kept', 'd1')").run();
    childrenRead("tg", "HTTP 500");
    childrenRead("direct", "HTTP 500");
    const report = await merge();

    expect(report.pagesKeptIncomplete).toBe(2);
    expect(bodyOf("nested")).toBe(nestedBefore);
    expect(bodyOf("direct")).toBe(directBefore);
  });

  it("treats a download that stopped partway the same as one that failed", async () => {
    page("p1", "Page");
    block("tg", "p1", 0, "toggle", { rich_text: [text("t")] }, { has_children: true });
    paragraph("kept", "tg", 0, "good content");
    await merge();
    const before = bodyOf("p1");

    raw.prepare("DELETE FROM block WHERE id = 'kept'").run();
    raw.prepare("UPDATE queue SET done = 0 WHERE kind = 'children' AND id = 'tg'").run();
    expect(await merge()).toMatchObject({ pagesKeptIncomplete: 1 });
    expect(bodyOf("p1")).toBe(before);
  });

  it("keeps a body when a child page's own record couldn't be read", async () => {
    page("parent", "Parent");
    block("kid", "parent", 0, "child_page", { title: "Kid" });
    page("kid", "Kid", { parent: { type: "page_id", page_id: "parent" } });
    paragraph("k1", "kid", 0, "kid content");
    await merge();

    raw.prepare("DELETE FROM object WHERE kind = 'page' AND id = 'kid'").run();
    raw.prepare("DELETE FROM block WHERE id = 'k1'").run();
    raw.prepare("DELETE FROM queue WHERE kind = 'children' AND id = 'kid'").run();
    await merge();

    expect(bodyOf("kid")).toBe("<paragraph>kid content</paragraph>");
  });

  it("doesn't wipe a page with content when Notion reports none", async () => {
    page("p1", "Page");
    paragraph("a", "p1", 0, "content");
    await merge();
    raw.prepare("DELETE FROM block WHERE id = 'a'").run();
    expect(await merge()).toMatchObject({ pagesKeptIncomplete: 1 });
    expect(bodyOf("p1")).toBe("<paragraph>content</paragraph>");
  });

  it("leaves what's trashed here in the trash, and keeps new children of it there too", async () => {
    page("p1", "Trashed here");
    paragraph("a", "p1", 0, "old");
    await merge();
    trashPage(db, "p1");
    const trashedAt = getPage(db, "p1")!.trashed_at;

    paragraph("a", "p1", 0, "new");
    block("kid", "p1", 1, "child_page", { title: "New child" });
    page("kid", "New child", { parent: { type: "page_id", page_id: "p1" } });
    const report = await merge();

    expect(report).toMatchObject({ pagesKeptTrashed: 1, pagesCreatedInTrash: 1 });
    expect(bodyOf("p1")).toBe("<paragraph>old</paragraph>");
    expect(getPage(db, "p1")?.trashed_at).toBe(trashedAt);
    expect(getPage(db, "kid")?.trashed_at).toBe(trashedAt);
  });

  it("leaves a page alone when it's trashed in Notion or missing from it", async () => {
    page("p1", "Trashed in Notion");
    page("p2", "Gone from Notion");
    await merge();
    page("p1", "Trashed in Notion", { in_trash: true });
    raw.prepare("DELETE FROM object WHERE kind = 'page' AND id = 'p2'").run();

    const report = await merge();

    expect(getPage(db, "p1")?.trashed_at).toBeNull();
    expect(getPage(db, "p2")?.trashed_at).toBeNull();
    expect(report.pagesNotInSource).toBe(2);
  });

  it("turns plain child pages into rows when their database finally has a definition", async () => {
    createPageViaBody("home", null, "Home");
    createPageViaBody("db1", "home", "Tasks");
    createPageViaBody("r1", "db1", "Old row");
    createPageViaBody("x1", null, "Stray");
    database();

    const report = await merge();

    expect(report.databasesConverted).toBe(2);
    expect(getPage(db, "r1")).toMatchObject({ database_id: "db1" });
    expect(cell("r1", "db1:hr")).toBe(3.5);
    expect(getPage(db, "x1")?.database_id).toBeNull();
    expect(report.rowsLeftAsPages).toBe(1);
  });

  it("refuses to convert over a database whose ids don't match", async () => {
    createPageViaBody("db1", null, "Tasks");
    db.prepare("UPDATE page SET is_database = 1 WHERE id = 'db1'").run();
    db.prepare("INSERT INTO property (id, database_id, name, type, config, position) VALUES ('db1:local', 'db1', 'Mine', 'text', '{}', 1)").run();
    database();

    const report = await merge();

    expect(report.databasesIdentityMismatch).toBe(1);
    expect(listProperties(db, "db1").map((property) => property.id)).toEqual(["db1:local"]);
    expect(getPage(db, "r1")).toMatchObject({ database_id: null, title: "First" });
  });

  function createPageViaBody(id: string, parent: string | null, name: string): void {
    db.prepare("INSERT INTO page (id, parent_id, position, title, created_at, updated_at) VALUES (?, ?, 1, ?, 1, 1)").run(id, parent, name);
    storeBody(db, id, bodyToDoc([]), 1);
  }

  describe("in a finished database", () => {
    const changeRow = (id: string, source: string, properties: Json) => row(id, source, properties, { last_edited_time: NEWER });
    const hours = (value: number) => ({ id: "hr", type: "number", number: value });
    const pastImport = (id: string) => db.prepare("UPDATE page SET updated_at = (SELECT MAX(completed_at) + 1000 FROM import_source) WHERE id = ?").run(id);

    it("adds new rows and takes Notion's values for rows only it changed", async () => {
      database();
      await merge();
      changeRow("r1", "ds1", { Name: title("First"), Hours: hours(9), Note: { id: "nt", type: "rich_text", rich_text: [] } });
      row("r3", "ds1", { Name: title("Brand new"), Hours: hours(1) });

      const report = await merge();

      expect(report).toMatchObject({ rowsRefreshed: 1, rowsAddedToFinishedDatabases: 1, databasesConverted: 0, databasesAlreadyImported: 2 });
      expect(cell("r1", "db1:hr")).toBe(9);
      expect(cell("r1", "db1:nt")).toBeUndefined();
      expect(getPage(db, "r3")).toMatchObject({ database_id: "db1" });
      expect(cell("r3", "db1:hr")).toBe(1);
    });

    it("keeps a row edited here", async () => {
      database();
      await merge();
      const hoursProperty = listProperties(db, "db1").find((property) => property.name === "Hours")!;
      setCell(db, "r1", hoursProperty.id, 42);
      pastImport("r1");
      changeRow("r1", "ds1", { Name: title("First"), Hours: hours(9) });

      const report = await merge();

      expect(report).toMatchObject({ rowsKeptEdited: 1, rowsRefreshed: 0 });
      expect(cell("r1", "db1:hr")).toBe(42);
    });

    it("keeps a row edited here through later merges too, even when its body refreshes", async () => {
      database();
      await merge();
      const hoursProperty = listProperties(db, "db1").find((property) => property.name === "Hours")!;
      setCell(db, "r1", hoursProperty.id, 42);
      pastImport("r1");
      paragraph("rb", "r1", 0, "row body from Notion");
      changeRow("r1", "ds1", { Name: title("First"), Hours: hours(9) });
      expect(await merge()).toMatchObject({ rowsKeptEdited: 1, rowsRefreshed: 0 });

      row("r1", "ds1", { Name: title("First"), Hours: hours(10) }, { last_edited_time: "2030-01-01T00:00:00.000Z" });
      expect(await merge()).toMatchObject({ rowsKeptEdited: 1, rowsRefreshed: 0 });
      expect(cell("r1", "db1:hr")).toBe(42);
    });

    it("can refresh a row again after refreshing it once, then respects a later edit", async () => {
      database();
      await merge();
      row("r1", "ds1", { Name: title("First"), Hours: hours(9) }, { last_edited_time: "2030-01-01T00:00:00.000Z" });
      expect(await merge()).toMatchObject({ rowsRefreshed: 1 });
      row("r1", "ds1", { Name: title("First"), Hours: hours(10) }, { last_edited_time: "2030-02-01T00:00:00.000Z" });
      expect(await merge()).toMatchObject({ rowsRefreshed: 1, rowsKeptEdited: 0 });
      expect(cell("r1", "db1:hr")).toBe(10);

      const hoursProperty = listProperties(db, "db1").find((property) => property.name === "Hours")!;
      setCell(db, "r1", hoursProperty.id, 42);
      row("r1", "ds1", { Name: title("First"), Hours: hours(11) }, { last_edited_time: "2030-03-01T00:00:00.000Z" });
      expect(await merge()).toMatchObject({ rowsKeptEdited: 1 });
      expect(cell("r1", "db1:hr")).toBe(42);
    });

    it("doesn't replace a complete value with one Notion only partly returned", async () => {
      database();
      row("r5", "ds1", { Name: title("Crew"), Owner: { id: "ow", type: "people", people: [{ object: "user", id: "u1" }, { object: "user", id: "u2", name: "Two" }] }, Hours: hours(1) });
      await merge();

      changeRow("r5", "ds1", { Name: title("Crew"), Owner: { id: "ow", type: "people", people: [{ object: "user", id: "u1" }] }, Hours: hours(2) });
      raw.prepare("INSERT OR REPLACE INTO queue (kind, id, done, failure) VALUES ('property', 'r5|ow', 1, 'HTTP 500')").run();
      await merge();

      expect(cell("r5", "db1:hr")).toBe(2);
      expect(cell("r5", "db1:ow")).toHaveLength(2);
    });

    it("fills each missing setting on its own when others are already there", async () => {
      database();
      await merge();
      db.prepare("UPDATE property SET config = ? WHERE id = 'db1:rl'").run(JSON.stringify({ databaseId: "db2", syncedPropertyId: null }));
      db.prepare("UPDATE property SET config = ? WHERE id = 'db1:rp'").run(JSON.stringify({ relationPropertyId: "db1:rl", aggregation: "count" }));

      expect(await merge()).toMatchObject({ relationsWired: 1, rollupsWired: 1 });

      const properties = new Map(listProperties(db, "db1").map((property) => [property.id, property]));
      expect(properties.get("db1:rl")?.config).toMatchObject({ databaseId: "db2", syncedPropertyId: "db2:bk" });
      expect(properties.get("db1:rp")?.config).toMatchObject({ relationPropertyId: "db1:rl", targetPropertyId: "db2:am", aggregation: "count" });
    });

    it("doesn't mistake its own body update for a local edit of the same row", async () => {
      database();
      await merge();
      paragraph("rb", "r1", 0, "row body from Notion");
      changeRow("r1", "ds1", { Name: title("First"), Hours: hours(9) });

      const report = await merge();

      expect(report).toMatchObject({ rowsRefreshed: 1, rowsKeptEdited: 0 });
      expect(cell("r1", "db1:hr")).toBe(9);
      expect(bodyOf("r1")).toContain("row body from Notion");
    });

    it("only adds relation links, so one made here survives", async () => {
      database();
      row("x2", "ds2", { Name: title("Second"), Back: { id: "bk", type: "relation", relation: [] } });
      await merge();
      db.prepare("UPDATE cell SET value = ? WHERE page_id = 'r1' AND property_id = 'db1:rl'").run(JSON.stringify(["x1", "x2"]));

      changeRow("r1", "ds1", { Name: title("First"), Other: { id: "rl", type: "relation", relation: [{ id: "x1" }] } });
      await merge();

      expect(cell("r1", "db1:rl")).toEqual(["x1", "x2"]);
    });

    it("leaves a row trashed here alone", async () => {
      database();
      await merge();
      db.prepare("UPDATE page SET trashed_at = 5 WHERE id = 'r1'").run();
      changeRow("r1", "ds1", { Name: title("First"), Hours: hours(9) });

      const report = await merge();

      expect(report.rowsRefreshed).toBe(0);
      expect(cell("r1", "db1:hr")).toBe(3.5);
    });

    it("fills in relation and rollup wiring that was missing, and counts properties it won't add", async () => {
      database();
      await merge();
      db.prepare("UPDATE property SET config = '{}' WHERE id IN ('db1:rl', 'db1:rp')").run();
      const source = JSON.parse((raw.prepare("SELECT json FROM object WHERE id = 'ds1' AND kind = 'data_source'").get() as { json: string }).json) as { properties: Record<string, Json> };
      source.properties.Later = { id: "lt", name: "Later", type: "rich_text", rich_text: {} };
      object("data_source", "ds1", source as unknown as Json);

      const report = await merge();

      expect(report).toMatchObject({ relationsWired: 1, rollupsWired: 1, propertiesNotAdded: 1 });
      const properties = new Map(listProperties(db, "db1").map((property) => [property.id, property]));
      expect(properties.get("db1:rl")?.config).toMatchObject({ databaseId: "db2", syncedPropertyId: "db2:bk" });
      expect(properties.get("db1:rp")?.config).toMatchObject({ relationPropertyId: "db1:rl", targetPropertyId: "db2:am" });
      expect(properties.has("db1:lt")).toBe(false);
    });

    it("rolls everything back if the database step fails, so a retry still sees its new rows as new", async () => {
      database();
      await merge();
      row("r3", "ds1", { Name: title("New"), Hours: hours(1) });
      page("p9", "New page");
      db.prepare("CREATE TRIGGER fail_cells BEFORE INSERT ON cell WHEN NEW.page_id = 'r3' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END").run();

      await expect(merge()).rejects.toThrow(/simulated failure/);
      expect(getPage(db, "r3")).toBeUndefined();
      expect(getPage(db, "p9")).toBeUndefined();

      db.prepare("DROP TRIGGER fail_cells").run();
      raw = openCache(cacheDir);
      expect(await merge()).toMatchObject({ rowsAddedToFinishedDatabases: 1 });
      expect(cell("r3", "db1:hr")).toBe(1);
    });
  });
});

function createHashOf(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}
