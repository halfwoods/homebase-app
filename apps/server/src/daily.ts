import { randomBytes, randomUUID } from "node:crypto";
import * as Y from "yjs";
import { hashToken } from "./auth.js";
import { BODY_FIELD, storeBody } from "./body.js";
import { createDatabase, createProperty, createRow, createView, duplicatePage, listProperties, listViews, pageToRow, queryDatabase, type Option, type Property } from "./databases.js";
import type { Db } from "./db.js";
import { getPage, listPages, pageAncestors, updatePage, type Page } from "./pages.js";

const DONE_NAME = /^(done|complete|completed)\b/i;
const DUE_NAME = /^due\b/i;
const WEEK_AHEAD_DAYS = 7;
const SHOWN_DUE = 30;

// --- Tokens, for things that can't sign in: a phone shortcut, a calendar subscription, a connector.

export type TokenScope = "capture" | "calendar" | "api";
const SCOPES = new Set<string>(["capture", "calendar", "api"]);

export interface TokenInfo {
  id: string;
  name: string;
  scope: TokenScope;
  created_at: number;
  last_used_at: number | null;
}

export function createToken(db: Db, scope: string, name: string): TokenInfo & { token: string } {
  if (!SCOPES.has(scope)) throw new Error("Unknown kind of token");
  const token = `hb_${scope}_${randomBytes(24).toString("base64url")}`;
  const id = randomUUID();
  const now = Date.now();
  db.prepare("INSERT INTO api_token (id, name, scope, token_hash, created_at) VALUES (?, ?, ?, ?, ?)").run(id, name.trim() || scope, scope, hashToken(token), now);
  return { id, name: name.trim() || scope, scope: scope as TokenScope, created_at: now, last_used_at: null, token };
}

export function listTokens(db: Db): TokenInfo[] {
  return db.prepare("SELECT id, name, scope, created_at, last_used_at FROM api_token WHERE revoked_at IS NULL ORDER BY created_at DESC").all() as TokenInfo[];
}

export function revokeToken(db: Db, id: string): void {
  db.prepare("UPDATE api_token SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(Date.now(), id);
}

const USE_RECORD_MS = 60_000;

export function tokenAllows(db: Db, token: string | undefined, scope: TokenScope): boolean {
  if (!token) return false;
  const found = db.prepare("SELECT id, last_used_at FROM api_token WHERE token_hash = ? AND scope = ? AND revoked_at IS NULL").get(hashToken(token), scope) as { id: string; last_used_at: number | null } | undefined;
  if (!found) return false;
  const now = Date.now();
  if (!found.last_used_at || now - found.last_used_at > USE_RECORD_MS) db.prepare("UPDATE api_token SET last_used_at = ? WHERE id = ?").run(now, found.id);
  return true;
}

// --- The task table.

export interface TaskSetup {
  databaseId: string;
  status: Property;
  inbox: Option;
  done: Option | null;
  active: Option[];
  due: Property | null;
  link: Property | null;
}

const option = (property: Property, name: string) => property.config.options?.find((candidate) => candidate.name.toLowerCase() === name);

function setupFor(db: Db, databaseId: string): TaskSetup | null {
  const properties = listProperties(db, databaseId);
  const status = properties.find((property) => (property.type === "select" || property.type === "status") && property.name.toLowerCase() === "status");
  const inbox = status && option(status, "inbox");
  if (!status || !inbox) return null;
  return {
    databaseId,
    status,
    inbox,
    done: status.config.options?.find((candidate) => DONE_NAME.test(candidate.name)) ?? null,
    active: ["doing", "next"].flatMap((name) => option(status, name) ?? []),
    due: properties.find((property) => property.type === "date" && DUE_NAME.test(property.name)) ?? null,
    link: properties.find((property) => property.type === "url") ?? null,
  };
}

// The task table is whichever one has a Status column with an Inbox in it, so it keeps working if it's moved or renamed.
export function findTaskSetup(db: Db): TaskSetup | null {
  const databases = db.prepare("SELECT id FROM page WHERE is_database = 1 AND trashed_at IS NULL ORDER BY (title = 'Tasks') DESC, seq").all() as { id: string }[];
  for (const { id } of databases) {
    const setup = setupFor(db, id);
    if (setup) return setup;
  }
  return null;
}

// Someone with no task table yet gets one the first time they capture something.
export function ensureTaskSetup(db: Db): TaskSetup {
  const found = findTaskSetup(db);
  if (found) return found;
  return db.transaction(() => {
    const info = createDatabase(db, { title: "Tasks", icon: "✅" });
    const names = ["Inbox", "Next", "Doing", "Done"];
    const colors = ["gray", "blue", "yellow", "green"];
    const status = createProperty(db, info.database.id, { name: "Status", type: "select", config: { options: names.map((name, index) => ({ id: randomUUID(), name, color: colors[index]! })) } });
    createProperty(db, info.database.id, { name: "Due date", type: "date" });
    createProperty(db, info.database.id, { name: "Link", type: "url" });
    createProperty(db, info.database.id, { name: "Repeat", type: "select", config: { options: ["Daily", "Weekly", "Every 2 weeks", "Monthly", "Every 3 months", "Yearly"].map((name) => ({ id: randomUUID(), name })) } });
    const inboxOption = status.config.options![0]!;
    createView(db, info.database.id, { type: "table", name: "Inbox", config: { filter: { op: "and", rules: [{ propertyId: status.id, operator: "is", value: inboxOption.id }] } } });
    return setupFor(db, info.database.id)!;
  })();
}

const URL_ONLY = /^https?:\/\/\S+$/i;
const MAX_TITLE = 500;

export interface Capture {
  title?: string;
  url?: string;
  text?: string;
}

// Whatever arrives goes to the inbox: a line typed here, or a link and its title from a phone's share sheet.
export function capture(db: Db, input: Capture): { id: string; title: string } {
  const text = input.text?.trim() ?? "";
  const typedUrl = URL_ONLY.test(text) ? text : undefined;
  const url = input.url?.trim() || typedUrl;
  const firstLine = typedUrl ? "" : (text.split(/\r?\n/)[0] ?? "");
  const wholeTitle = input.title?.trim() || firstLine || url || "";
  const title = wholeTitle.slice(0, MAX_TITLE);
  if (!title) throw new CaptureError("Nothing to capture");
  if (url && !/^https?:\/\//i.test(url)) throw new CaptureError("A link needs to start with http or https");
  return db.transaction(() => {
    const setup = ensureTaskSetup(db);
    const row = createRow(db, setup.databaseId, { title, cells: { [setup.status.id]: setup.inbox.id, ...(url && setup.link ? { [setup.link.id]: url } : {}) } });
    // Anything beyond the title goes in the row's own page, including a link if the table has nowhere to put it, and
    // the whole of a title too long to keep.
    const usedFirstLine = !input.title?.trim() && !typedUrl;
    const rest = [...(wholeTitle.length > MAX_TITLE && !usedFirstLine ? [wholeTitle] : []), ...(usedFirstLine && wholeTitle.length <= MAX_TITLE ? text.split(/\r?\n/).slice(1) : text.split(/\r?\n/)), ...(url && !setup.link ? [url] : [])].map((line) => line.trim()).filter(Boolean);
    if (rest.length > 0) {
      const doc = new Y.Doc();
      doc.getXmlFragment(BODY_FIELD).insert(0, rest.map((line) => {
        const paragraph = new Y.XmlElement("paragraph");
        paragraph.insert(0, [new Y.XmlText(line)]);
        return paragraph;
      }));
      storeBody(db, row.id, doc);
      doc.destroy();
    }
    return { id: row.id, title };
  })();
}

export class CaptureError extends Error {}

// --- Today.

export interface TodayItem {
  id: string;
  title: string;
  icon: string | null;
  due: string | null;
  status: string | null;
  statusColor: string | null;
  table: string;
  // What ticking it off writes, when the row has a way to be done.
  tick: { propertyId: string; value: unknown } | null;
}

export interface Today {
  focus: TodayItem[];
  due: TodayItem[];
  inbox: { count: number; databaseId: string; viewId: string | null } | null;
}

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function localDayOf(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const time = Date.parse(value);
  return Number.isNaN(time) ? value.slice(0, 10) : dayKey(new Date(time));
}

function tickOf(properties: Property[]): TodayItem["tick"] {
  const status = properties.find((property) => (property.type === "select" || property.type === "status") && property.name.toLowerCase() === "status");
  const done = status?.config.options?.find((candidate) => DONE_NAME.test(candidate.name));
  if (status && done) return { propertyId: status.id, value: done.id };
  const box = properties.find((property) => property.type === "checkbox" && property.name.toLowerCase() === "done");
  return box ? { propertyId: box.id, value: true } : null;
}

export function today(db: Db, now = new Date()): Today {
  const setup = findTaskSetup(db);
  const describe = (row: { id: string; title: string; icon: string | null; cells: Record<string, unknown> }, properties: Property[], table: string): TodayItem => {
    const status = properties.find((property) => (property.type === "select" || property.type === "status") && property.name.toLowerCase() === "status");
    const chosen = status?.config.options?.find((candidate) => candidate.id === row.cells[status.id]);
    const dueProperty = properties.find((property) => property.type === "date" && DUE_NAME.test(property.name));
    const due = dueProperty ? ((row.cells[dueProperty.id] as { start?: string } | undefined)?.start ?? null) : null;
    return { id: row.id, title: row.title, icon: row.icon, due: due ? localDayOf(due) : null, status: chosen?.name ?? null, statusColor: chosen?.color ?? null, table, tick: tickOf(properties) };
  };

  const focus: TodayItem[] = [];
  let inbox: Today["inbox"] = null;
  if (setup) {
    const properties = listProperties(db, setup.databaseId);
    const table = getPage(db, setup.databaseId)!.title;
    const rows = queryDatabase(db, setup.databaseId).rows;
    // Doing comes before Next, and otherwise they keep the table's own order.
    for (const active of setup.active) {
      for (const row of rows) if (row.cells[setup.status.id] === active.id) focus.push(describe(row, properties, table));
    }
    const inboxView = listViews(db, setup.databaseId).find((view) => view.name.toLowerCase() === "inbox");
    inbox = { count: rows.filter((row) => row.cells[setup.status.id] === setup.inbox.id).length, databaseId: setup.databaseId, viewId: inboxView?.id ?? null };
  }

  // Anything with a due date soon, wherever it lives, unless it's already done.
  const limit = new Date(now.getFullYear(), now.getMonth(), now.getDate() + WEEK_AHEAD_DAYS);
  const due: TodayItem[] = [];
  const databases = db.prepare("SELECT DISTINCT p.database_id AS id, g.title FROM property p JOIN page g ON g.id = p.database_id WHERE p.type = 'date' AND g.trashed_at IS NULL").all() as { id: string; title: string }[];
  for (const { id, title } of databases) {
    const properties = listProperties(db, id);
    if (!properties.some((property) => property.type === "date" && DUE_NAME.test(property.name))) continue;
    const status = properties.find((property) => (property.type === "select" || property.type === "status") && property.name.toLowerCase() === "status");
    const doneIds = new Set(status?.config.options?.filter((candidate) => DONE_NAME.test(candidate.name)).map((candidate) => candidate.id));
    const box = properties.find((property) => property.type === "checkbox" && property.name.toLowerCase() === "done");
    for (const row of queryDatabase(db, id).rows) {
      const item = describe(row, properties, title);
      if (!item.due || item.due > dayKey(limit)) continue;
      if ((status && doneIds.has(row.cells[status.id] as string)) || (box && row.cells[box.id] === true)) continue;
      due.push(item);
    }
  }
  due.sort((a, b) => (a.due! < b.due! ? -1 : a.due! > b.due! ? 1 : 0));
  return { focus, due: due.slice(0, SHOWN_DUE), inbox };
}

// --- A read-only calendar feed.

const escapeText = (text: string) => text.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

// Lines over 75 bytes have to be folded, and without splitting a character in two.
function fold(line: string): string {
  const parts: string[] = [];
  let current = "";
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 73) {
      parts.push(current);
      current = "";
      bytes = 0;
    }
    current += character;
    bytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
const allDay = (day: string) => day.replace(/-/g, "");

function plusOneDay(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return allDay(dayKey(new Date(year!, month! - 1, date! + 1)));
}

// Dated rows from every table with a due date, except what's done. Apple Calendar reads this and can't change anything.
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/;

function wallClock(when: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}T${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
}

export function calendarFeed(db: Db, origin: string): string {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Homebase//Tasks//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:Homebase", "X-PUBLISHED-TTL:PT1H"];
  const databases = db.prepare("SELECT DISTINCT p.database_id AS id, g.title FROM property p JOIN page g ON g.id = p.database_id WHERE p.type = 'date' AND g.trashed_at IS NULL").all() as { id: string; title: string }[];
  for (const { id, title } of databases) {
    const properties = listProperties(db, id);
    const dueProperty = properties.find((property) => property.type === "date" && DUE_NAME.test(property.name));
    if (!dueProperty) continue;
    const status = properties.find((property) => (property.type === "select" || property.type === "status") && property.name.toLowerCase() === "status");
    const doneIds = new Set(status?.config.options?.filter((candidate) => DONE_NAME.test(candidate.name)).map((candidate) => candidate.id));
    const box = properties.find((property) => property.type === "checkbox" && property.name.toLowerCase() === "done");
    for (const row of queryDatabase(db, id).rows) {
      const date = row.cells[dueProperty.id] as { start: string; end?: string } | undefined;
      if (!date) continue;
      if ((status && doneIds.has(row.cells[status.id] as string)) || (box && row.cells[box.id] === true)) continue;
      lines.push("BEGIN:VEVENT", `UID:${row.id}@homebase`, `DTSTAMP:${stamp(new Date(row.updated_at))}`, fold(`SUMMARY:${escapeText(row.title || "Untitled")}`), fold(`DESCRIPTION:${escapeText(title)}`), fold(`URL:${origin}/p/${row.id}`));
      if (date.start.length > 10) {
        // A time picked here is a time of day rather than a moment. Written with no Z, a calendar shows it as it was
        // written wherever it is. Times imported from Notion are moments, and stay that way.
        const write = HAS_ZONE.test(date.start) ? stamp : wallClock;
        const start = new Date(date.start);
        lines.push(`DTSTART:${write(start)}`);
        // An end with no time runs to the end of that day, which is what a date picker's end date means.
        const end = !date.end ? new Date(start.getTime() + 60 * 60 * 1000) : date.end.length > 10 ? new Date(date.end) : new Date(`${date.end}T23:59:59`);
        lines.push(`DTEND:${write(end)}`);
      } else {
        lines.push(`DTSTART;VALUE=DATE:${allDay(date.start)}`);
        lines.push(`DTEND;VALUE=DATE:${plusOneDay((date.end ?? date.start).slice(0, 10))}`);
      }
      lines.push("END:VEVENT");
    }
  }
  lines.push("END:VCALENDAR");
  return `${lines.join("\r\n")}\r\n`;
}

// --- Templates.

const TEMPLATE_FOLDER = /^templates?$/i;

export function listTemplates(db: Db): { id: string; title: string; icon: string | null; path: string[] }[] {
  const folders = listPages(db).filter((page) => TEMPLATE_FOLDER.test(page.title.trim()) && !page.is_database);
  const found = folders.flatMap((folder) => listPages(db).filter((page) => page.parent_id === folder.id && !page.is_database && !page.linked_database_id));
  return found.map((page) => ({ id: page.id, title: page.title, icon: page.icon, path: pageAncestors(db, page.id).map((ancestor) => ancestor.title || "Untitled") }));
}

// A template is copied whole, with an empty title so the new page asks for one. "Skeleton" is the template's name, not the new page's.
export function newFromTemplate(db: Db, templateId: string, target: { parentId?: string | null; databaseId?: string }, openDocument?: (pageId: string) => Y.Doc | undefined): Page {
  if (!listTemplates(db).some((template) => template.id === templateId)) throw new CaptureError("That page isn't a template");
  return db.transaction(() => {
    const copy = duplicatePage(db, templateId, { openDocument });
    if (target.databaseId) {
      updatePage(db, copy.id, { title: "" });
      pageToRow(db, copy.id, target.databaseId);
    } else {
      const { next } = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM page WHERE parent_id IS ?").get(target.parentId ?? null) as { next: number };
      updatePage(db, copy.id, { title: "", parent_id: target.parentId ?? null, position: next });
    }
    return getPage(db, copy.id)!;
  })();
}

// --- Per-person settings.

export interface SidebarSection {
  name: string;
  pageIds: string[];
}

export function readSetting<T>(db: Db, userId: string, key: string, fallback: T): T {
  const row = db.prepare("SELECT value FROM user_setting WHERE user_id = ? AND key = ?").get(userId, key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : fallback;
}

export function writeSetting(db: Db, userId: string, key: string, value: unknown): void {
  db.prepare("INSERT INTO user_setting (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value").run(userId, key, JSON.stringify(value));
}
