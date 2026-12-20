import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import Database from "better-sqlite3";
import * as Y from "yjs";
import { listProperties, queryDatabase, type Property, type RowResult } from "./databases.js";
import type { Db } from "./db.js";
import { bodyToMarkdown } from "./markdown.js";

interface Page {
  id: string;
  parent_id: string | null;
  title: string;
  is_database: number;
  database_id: string | null;
  linked_database_id: string | null;
  position: number;
}

const MAX_NAME = 80;
// exFAT on macOS can briefly report a folder as not empty while it tidies up after itself.
const REMOVE_RETRIES = { recursive: true, force: true, maxRetries: 10, retryDelay: 300 };

function setAside(folder: string): void {
  rmSync(folder, REMOVE_RETRIES);
}

// exFAT refuses these, and trailing dots or spaces make a name hard to reach on any system. Accents go too: on an exFAT disk
// macOS lists an accented name in a form it then can't find, so such a file can't be opened or deleted by its listed name.
// The page's real title is the first line inside the file.
function safeName(title: string): string {
  const plain = title.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
  const cleaned = plain.replace(/[\x00-\x1f"*/:<>?\\|]/g, " ").replace(/\s+/g, " ").trim();
  return cleaned.slice(0, MAX_NAME).replace(/[. ]+$/, "") || "Untitled";
}

function csvCell(raw: string): string {
  // A spreadsheet runs anything starting like this as a formula, so text from a note is marked as text. Plain numbers stay numbers.
  const value = /^[=+\-@\t\r]/.test(raw) && !/^[-+]?\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function cellText(property: Property, row: RowResult, titleOf: (id: string) => string): string {
  if (property.type === "title") return row.title;
  const computed = row.computed[property.id];
  if (computed) return computed.error ? `Error: ${computed.error}` : computed.display;
  const value = row.cells[property.id];
  if (value === undefined || value === null) return "";
  const optionName = (id: unknown) => property.config.options?.find((option) => option.id === id)?.name ?? "";
  switch (property.type) {
    case "select":
    case "status":
      return optionName(value);
    case "multi_select":
      return (value as unknown[]).map(optionName).join(", ");
    case "date": {
      const { start, end } = value as { start: string; end?: string };
      return end ? `${start} to ${end}` : start;
    }
    case "checkbox":
      return value === true ? "Yes" : "";
    case "relation":
      return (value as string[]).map(titleOf).join(", ");
    case "person":
    case "created_by":
    case "last_edited_by":
      return (value as { name: string }[]).map((person) => person.name).join(", ");
    case "file":
      return (value as { name: string; url?: string; hash?: string }[]).map((file) => (file.url ? `${file.name} (${file.url})` : file.name)).join(", ");
    default:
      return String(value);
  }
}

export interface ReadableResult {
  pages: number;
  tables: number;
}

// A plain copy of everything live, as Markdown and CSV, so nothing depends on this app to be read. Written whole and
// swapped in at the end, so a failure partway leaves the last good copy in place.
export function writeReadableCopy(dataDir: string, dest: string, filesRoot?: string, now = new Date()): ReadableResult {
  if (!existsSync(dirname(dest))) throw new Error(`${dirname(dest)} is missing. Is the backup disk mounted?`);
  // An earlier run stopped between its two renames, so the last good copy is under the old name. Back in place first,
  // so nothing below can clear it as a leftover.
  if (!existsSync(dest) && existsSync(`${dest}.old`)) renameSync(`${dest}.old`, dest);
  const db = new Database(join(dataDir, "homebase.db"), { readonly: true, fileMustExist: true }) as unknown as Db;
  const work = `${dest}.partial`;
  setAside(work);
  mkdirSync(work, { recursive: true });
  try {
    const pages = db.prepare("SELECT id, parent_id, title, is_database, database_id, linked_database_id, position FROM page WHERE trashed_at IS NULL ORDER BY position").all() as Page[];
    const byId = new Map(pages.map((page) => [page.id, page]));
    const children = new Map<string | null, Page[]>();
    for (const page of pages) children.set(page.parent_id, [...(children.get(page.parent_id) ?? []), page]);

    // Every path is worked out first, because pages link to each other in both directions.
    const paths = new Map<string, string>();
    const folders = new Map<string, string>();
    const place = (parentFolder: string, page: Page, taken: Set<string>) => {
      const base = safeName(page.title);
      // Two pages can share a name, and on exFAT names that differ only by case collide too.
      let name = base;
      if (taken.has(name.toLowerCase())) name = `${base} (${page.id.slice(0, 6)})`;
      taken.add(name.toLowerCase());
      const extension = page.is_database || page.linked_database_id ? "csv" : "md";
      paths.set(page.id, join(parentFolder, `${name}.${extension}`));
      const folder = join(parentFolder, name);
      folders.set(page.id, folder);
      const inside = new Set<string>();
      for (const child of children.get(page.id) ?? []) place(folder, child, inside);
    };
    // Kept free for the note written at the top of the copy.
    const top = new Set(["readme"]);
    for (const page of children.get(null) ?? []) place(work, page, top);

    const titleOf = (id: string) => byId.get(id)?.title || "Unavailable";
    const relativeTo = (from: string, to: string) => relative(dirname(from), to).split(sep).map(encodeURIComponent).join("/");
    const stateOf = db.prepare("SELECT state FROM page_body WHERE page_id = ?");
    let written = 0;
    let tables = 0;

    for (const page of pages) {
      const path = paths.get(page.id)!;
      mkdirSync(dirname(path), { recursive: true });
      if (page.is_database) {
        const properties = listProperties(db, page.id);
        const { rows } = queryDatabase(db, page.id);
        const header = [...properties.map((property) => property.name), "Page"];
        const lines = [header.map(csvCell).join(",")];
        for (const row of rows) {
          const rowPath = paths.get(row.id);
          lines.push([...properties.map((property) => cellText(property, row, titleOf)), rowPath ? relativeTo(path, rowPath) : ""].map(csvCell).join(","));
        }
        writeFileSync(path, `${lines.join("\r\n")}\r\n`);
        tables += 1;
        written += 1;
        continue;
      }
      if (page.linked_database_id) {
        const target = paths.get(page.linked_database_id);
        writeFileSync(path.replace(/\.csv$/, ".md"), `# ${page.title || "Untitled"}\n\nThis shows the table ${target ? `[${titleOf(page.linked_database_id)}](${relativeTo(path, target)})` : "that isn't available"}.\n`);
        written += 1;
        continue;
      }
      const state = (stateOf.get(page.id) as { state: Buffer } | undefined)?.state;
      const doc = new Y.Doc();
      if (state) Y.applyUpdate(doc, state);
      const body = bodyToMarkdown(doc, {
        page: (id) => {
          const target = paths.get(id);
          return target ? { title: titleOf(id), href: relativeTo(path, target) } : null;
        },
        file: (url) => {
          const hash = /^\/hb\/api\/files\/([0-9a-f]{64})$/.exec(url)?.[1];
          return hash && filesRoot ? relativeTo(path, join(filesRoot, hash.slice(0, 2), hash)) : url;
        },
      });
      doc.destroy();
      writeFileSync(path, `# ${page.title || "Untitled"}\n\n${body}\n`);
      written += 1;
    }

    writeFileSync(join(work, "README.md"), `# Homebase, readable copy\n\nA plain copy of everything live in Homebase, written ${now.toISOString().slice(0, 10)}. Pages are Markdown and tables are CSV, and anything inside a page is in a folder of the same name. It's replaced each night, and what's in the Trash isn't here.\n`);
    // A leftover from a run that couldn't finish tidying gets a name of its own, rather than stopping this one.
    let old = `${dest}.old`;
    try {
      setAside(old);
    } catch {
      old = `${dest}.old-${now.getTime()}`;
    }
    if (existsSync(dest)) renameSync(dest, old);
    renameSync(work, dest);
    // The new copy is in place by now, so trouble clearing the old one isn't a failure.
    for (const leftover of readdirSync(dirname(dest)).filter((name) => name.startsWith(`${basename(dest)}.old`))) {
      try {
        setAside(join(dirname(dest), leftover));
      } catch (error) {
        console.error(`The old readable copy ${leftover} couldn't be removed yet:`, (error as Error).message);
      }
    }
    return { pages: written, tables };
  } finally {
    try {
      setAside(work);
    } catch {
      // Cleared at the start of the next run.
    }
    (db as unknown as Database.Database).close();
  }
}
