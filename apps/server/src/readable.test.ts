import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { BODY_FIELD, storeBody } from "./body.js";
import { createDatabase, createProperty, createRow, setCell } from "./databases.js";
import { openDb, type Db } from "./db.js";
import { bodyToMarkdown } from "./markdown.js";
import { createPage, trashPage } from "./pages.js";
import { writeReadableCopy } from "./readable.js";

let root: string;
let dataDir: string;
let dest: string;
let db: Db;

const element = (name: string, attrs: Record<string, unknown>, ...children: (Y.XmlElement | Y.XmlText)[]) => {
  const node = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value as string);
  if (children.length) node.insert(0, children);
  return node;
};
const text = (value: string, attributes?: Record<string, unknown>) => {
  const node = new Y.XmlText();
  node.insert(0, value, attributes);
  return node;
};
const paragraph = (value: string) => element("paragraph", {}, text(value));

function store(pageId: string, ...nodes: Y.XmlElement[]) {
  const doc = new Y.Doc();
  doc.getXmlFragment(BODY_FIELD).insert(0, nodes);
  storeBody(db, pageId, doc);
  doc.destroy();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "homebase-readable-"));
  dataDir = join(root, "data");
  dest = join(root, "disk", "Homebase-readable");
  mkdirSync(join(root, "disk"));
  db = openDb(dataDir);
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("Markdown", () => {
  it("covers every kind of block, keeps formatting, and escapes what would be read as formatting", () => {
    const doc = new Y.Doc();
    doc.getXmlFragment(BODY_FIELD).insert(0, [
      element("heading", { level: 2 }, text("A heading")),
      element("paragraph", {}, text("bold", { bold: {} }), text(" and "), text("link", { link: { href: "https://example.com" } }), text(" with *stars*")),
      element("bulletList", {}, element("listItem", {}, paragraph("One"), element("bulletList", {}, element("listItem", {}, paragraph("Nested"))))),
      element("taskList", {}, element("taskItem", { checked: true }, paragraph("Done")), element("taskItem", { checked: false }, paragraph("Not done"))),
      element("orderedList", {}, element("listItem", {}, paragraph("First"))),
      element("blockquote", {}, paragraph("Quoted")),
      element("codeBlock", { language: "js" }, text("let a = 1;")),
      element("horizontalRule", {}),
      element("table", {}, element("tableRow", {}, element("tableHeader", {}, paragraph("H1")), element("tableHeader", {}, paragraph("H2"))), element("tableRow", {}, element("tableCell", {}, paragraph("a|b")), element("tableCell", {}, paragraph("c")))),
      element("callout", { icon: "💡" }, paragraph("Note")),
      element("details", {}, element("detailsSummary", {}, text("Toggle")), element("detailsContent", {}, paragraph("Inside"))),
      element("columns", {}, element("column", {}, paragraph("Left")), element("column", {}, paragraph("Right"))),
      element("image", { src: "/hb/api/files/abc", alt: "A picture" }),
      element("bookmark", { url: "https://example.com/saved" }),
      element("attachment", { url: "/hb/api/files/def", name: "report.pdf" }),
      element("pageRef", { pageId: "target" }),
      element("pageRef", { pageId: "gone" }),
      paragraph(""),
    ]);
    const out = bodyToMarkdown(doc, { page: (id) => (id === "target" ? { title: "Target page", href: "target.md" } : null), file: (url) => `files${url}` });
    for (const expected of ["## A heading", "**bold** and [link](https://example.com) with \\*stars\\*", "- One\n\n  - Nested", "- [x] Done\n- [ ] Not done", "1. First", "> Quoted", "```js\nlet a = 1;\n```", "---", "| H1 | H2 |\n| --- | --- |\n| a\\|b | c |", "> 💡 Note", "**Toggle**", "Inside", "Left\n\nRight", "![A picture](files/hb/api/files/abc)", "https://example.com/saved", "[report.pdf](files/hb/api/files/def)", "[Target page](target.md)"]) {
      expect(out).toContain(expected);
    }
  });
});

describe("the readable copy", () => {
  it("writes pages and tables in folders, with links between them, and leaves out the trash", () => {
    const parent = createPage(db, { title: "Personal: stuff/here?" });
    const child = createPage(db, { title: "A sub page", parent_id: parent.id });
    const same = createPage(db, { title: "a sub page", parent_id: parent.id });
    store(parent.id, element("pageRef", { pageId: child.id }), paragraph("Parent text"));
    store(child.id, paragraph("Child text"));
    store(same.id, paragraph("Same name, different page"));
    const table = createDatabase(db, { title: "Things", parent_id: parent.id }).database.id;
    const stage = createProperty(db, table, { name: "Stage", type: "select", config: { options: [{ id: "o", name: "Open" }] } });
    const note = createProperty(db, table, { name: "Note", type: "text" });
    const when = createProperty(db, table, { name: "When", type: "date" });
    const row = createRow(db, table, { title: 'Row, with "quotes"', cells: { [stage.id]: "o", [note.id]: "line one\nline two", [when.id]: { start: "2026-05-01", end: "2026-05-02" } } });
    store(row.id, paragraph("A row's own page"));
    const gone = createPage(db, { title: "Trashed page" });
    trashPage(db, gone.id);
    db.close();

    const result = writeReadableCopy(dataDir, dest);
    db = openDb(dataDir);
    expect(result.tables).toBe(1);
    const folder = "Personal stuff here";
    expect(readFileSync(join(dest, `${folder}.md`), "utf8")).toContain("# Personal: stuff/here?");
    expect(readFileSync(join(dest, `${folder}.md`), "utf8")).toContain("Parent text");
    expect(readFileSync(join(dest, `${folder}.md`), "utf8")).toContain(`[A sub page](${encodeURIComponent(folder)}/A%20sub%20page.md)`);
    expect(readFileSync(join(dest, folder, "A sub page.md"), "utf8")).toContain("Child text");
    // Two names that differ only by case can't both exist on the backup disk.
    const inside = readdirSync(join(dest, folder));
    expect(inside.filter((name) => name.toLowerCase().startsWith("a sub page")).length).toBe(2);
    const csv = readFileSync(join(dest, folder, "Things.csv"), "utf8");
    expect(csv.split("\r\n")[0]).toBe("Name,Stage,Note,When,Page");
    expect(csv).toContain('"Row, with ""quotes""",Open,"line one\nline two",2026-05-01 to 2026-05-02,');
    expect(existsSync(join(dest, folder, "Things", 'Row, with quotes.md'))).toBe(true);
    expect(JSON.stringify(readdirSync(dest))).not.toContain("Trashed");
    expect(readFileSync(join(dest, "README.md"), "utf8")).toContain("readable copy");
  });

  it("keeps the last good copy if a run fails, and doesn't write to a disk that isn't there", () => {
    const page = createPage(db, { title: "Stays" });
    store(page.id, paragraph("Words"));
    db.close();
    writeReadableCopy(dataDir, dest);
    expect(() => writeReadableCopy(join(root, "no-such-data"), dest)).toThrow();
    expect(readFileSync(join(dest, "Stays.md"), "utf8")).toContain("Words");
    expect(() => writeReadableCopy(dataDir, join(root, "unplugged", "Homebase-readable"))).toThrow(/mounted/);
    expect(existsSync(join(root, "unplugged"))).toBe(false);
    db = openDb(dataDir);
  });

  it("clears up what an interrupted run left behind", () => {
    const page = createPage(db, { title: "Stays" });
    store(page.id, paragraph("Words"));
    db.close();
    mkdirSync(join(`${dest}.old`, "inside"), { recursive: true });
    mkdirSync(join(`${dest}.partial`, "half"), { recursive: true });
    writeReadableCopy(dataDir, dest);
    writeReadableCopy(dataDir, dest);
    expect(readFileSync(join(dest, "Stays.md"), "utf8")).toContain("Words");
    expect(existsSync(`${dest}.old`)).toBe(false);
    expect(existsSync(`${dest}.partial`)).toBe(false);
    db = openDb(dataDir);
  });

  it("brings back a copy left under the old name, before anything could clear it", () => {
    const page = createPage(db, { title: "Fresh" });
    store(page.id, paragraph("Words"));
    db.close();
    mkdirSync(`${dest}.old`, { recursive: true });
    writeFileSync(join(`${dest}.old`, "Last good.md"), "Kept");
    expect(() => writeReadableCopy(join(root, "no-such-data"), dest)).toThrow();
    expect(readFileSync(join(dest, "Last good.md"), "utf8")).toBe("Kept");
    expect(existsSync(`${dest}.old`)).toBe(false);
    db = openDb(dataDir);
  });

  it("clears older leftovers once a new copy is in place", () => {
    db.close();
    mkdirSync(`${dest}.old-123`, { recursive: true });
    writeReadableCopy(dataDir, dest);
    expect(existsSync(`${dest}.old-123`)).toBe(false);
    db = openDb(dataDir);
  });

  it("marks formulas in a table as text, and leaves numbers as they are", () => {
    const table = createDatabase(db, { title: "Sums" }).database.id;
    const notes = createProperty(db, table, { name: "Notes", type: "text" });
    const amount = createProperty(db, table, { name: "=Amount", type: "number" });
    const row = createRow(db, table, { title: "=1+1" });
    setCell(db, row.id, notes.id, "@risky");
    setCell(db, row.id, amount.id, -5);
    db.close();
    writeReadableCopy(dataDir, dest);
    const csv = readFileSync(join(dest, "Sums.csv"), "utf8");
    expect(csv).toContain("'=Amount");
    expect(csv).toContain("'=1+1");
    expect(csv).toContain("'@risky");
    expect(csv).toMatch(/,-5,/);
    db = openDb(dataDir);
  });

  it("keeps the page called README, and any long name is one the disk accepts", () => {
    const readme = createPage(db, { title: "README" });
    store(readme.id, paragraph("Mine"));
    const long = createPage(db, { title: `${"a".repeat(79)}. and more` });
    createPage(db, { title: "Inside", parent_id: long.id });
    db.close();
    writeReadableCopy(dataDir, dest);
    expect(readFileSync(join(dest, "README.md"), "utf8")).toContain("readable copy");
    expect(readdirSync(dest).some((name) => name.startsWith("README (") && readFileSync(join(dest, name), "utf8").includes("Mine"))).toBe(true);
    expect(existsSync(join(dest, "a".repeat(79), "Inside.md"))).toBe(true);
    db = openDb(dataDir);
  });

  it("leaves accents out of file names, and keeps them in the title inside", () => {
    const page = createPage(db, { title: "Résumé à côté" });
    store(page.id, paragraph("Words"));
    db.close();
    writeReadableCopy(dataDir, dest);
    expect(readFileSync(join(dest, "Resume a cote.md"), "utf8")).toContain("# Résumé à côté");
    db = openDb(dataDir);
  });

  it("writes a copy from the command line, with files linked from the data folder", () => {
    const page = createPage(db, { title: "Exported" });
    store(page.id, paragraph("Words"));
    db.close();
    const out = join(root, "export");
    const result = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "backup-cli.ts"), "export", out], {
      env: { ...process.env, HOMEBASE_DATA: dataDir },
      encoding: "utf8",
    });
    db = openDb(dataDir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Readable copy written");
    expect(readFileSync(join(out, "Exported.md"), "utf8")).toContain("Words");
  });
});
