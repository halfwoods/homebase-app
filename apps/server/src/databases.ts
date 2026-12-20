import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { BODY_FIELD, internalLinkTarget, storeBody } from "./body.js";
import type { Db } from "./db.js";
import { FormulaError, display, evaluateFormula, parseFormula, type FormulaValue, type ParsedFormula } from "./formula.js";
import { createPage, getPage, isDescendant, snapshotBeforeChange, syncFts, updatePage, type Page } from "./pages.js";

export const PROPERTY_TYPES = [
  "title",
  "text",
  "number",
  "select",
  "status",
  "multi_select",
  "date",
  "checkbox",
  "url",
  "email",
  "phone",
  "person",
  "file",
  "relation",
  "rollup",
  "formula",
  "location",
  "created_time",
  "last_edited_time",
  "created_by",
  "last_edited_by",
  "auto_increment_id",
] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const VIEW_TYPES = ["table", "board", "list", "gallery", "calendar", "timeline"] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

const COMPUTED = new Set<PropertyType>(["formula", "rollup", "created_time", "last_edited_time"]);
const READ_ONLY = new Set<PropertyType>([...COMPUTED, "created_by", "last_edited_by", "auto_increment_id"]);
const TEXT_TYPES = new Set<PropertyType>(["text", "url", "email", "phone", "location"]);
const OPTION_TYPES = new Set<PropertyType>(["select", "status", "multi_select"]);
const QUERY_BUDGET_STEPS = 2_000_000;

export class DatabaseError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface Option {
  id: string;
  name: string;
  color?: string;
}

export interface PropertyConfig {
  // In a change, options are added or updated by id. Only removeOptionIds deletes, so a tab
  // working from an older list can't erase options another tab has since added.
  options?: Option[];
  removeOptionIds?: string[];
  groups?: { id: string; name: string; color?: string; optionIds: string[] }[];
  numberFormat?: string;
  description?: string;
  databaseId?: string;
  syncedPropertyId?: string | null;
  twoWay?: boolean;
  expression?: string;
  relationPropertyId?: string;
  targetPropertyId?: string;
  aggregation?: string;
}

export interface Property {
  id: string;
  database_id: string;
  name: string;
  type: PropertyType;
  config: PropertyConfig;
  position: number;
}

export interface FilterRule {
  propertyId: string;
  operator: string;
  value?: unknown;
}

export interface FilterGroup {
  op: "and" | "or";
  rules: (FilterRule | FilterGroup)[];
}

export interface ViewConfig {
  filter?: FilterGroup | null;
  sort?: { propertyId: string; direction: "ascending" | "descending" }[];
  groupBy?: string | null;
  visibleProperties?: string[];
  widths?: Record<string, number>;
  dateProperty?: string | null;
  footer?: Record<string, string>;
  rowLimit?: number | null;
}

export interface View {
  id: string;
  database_id: string;
  name: string;
  type: ViewType;
  config: ViewConfig;
  position: number;
}

export interface DatabaseInfo {
  database: Page;
  properties: Property[];
  views: View[];
}

interface PropertyRecord extends Omit<Property, "config"> {
  config: string;
}

interface ViewRecord extends Omit<View, "config"> {
  config: string;
}

const parseProperty = (row: PropertyRecord): Property => ({ ...row, config: JSON.parse(row.config) as PropertyConfig });
const parseView = (row: ViewRecord): View => ({ ...row, config: JSON.parse(row.config) as ViewConfig });

export function listProperties(db: Db, databaseId: string): Property[] {
  return (db.prepare("SELECT * FROM property WHERE database_id = ? ORDER BY position").all(databaseId) as PropertyRecord[]).map(parseProperty);
}

export function getProperty(db: Db, id: string): Property {
  const row = db.prepare("SELECT * FROM property WHERE id = ?").get(id) as PropertyRecord | undefined;
  if (!row) throw new DatabaseError("Property not found", 404);
  return parseProperty(row);
}

export function listViews(db: Db, databaseId: string): View[] {
  return (db.prepare("SELECT * FROM view WHERE database_id = ? ORDER BY position").all(databaseId) as ViewRecord[]).map(parseView);
}

function getView(db: Db, id: string): View {
  const row = db.prepare("SELECT * FROM view WHERE id = ?").get(id) as ViewRecord | undefined;
  if (!row) throw new DatabaseError("View not found", 404);
  return parseView(row);
}

function nextPosition(db: Db, table: "property" | "view", databaseId: string): number {
  const { next } = db.prepare(`SELECT COALESCE(MAX(position), 0) + 1 AS next FROM ${table} WHERE database_id = ?`).get(databaseId) as { next: number };
  return next;
}

export function requireDatabase(db: Db, id: string): Page {
  const page = getPage(db, id);
  if (!page) throw new DatabaseError("Database not found", 404);
  if (page.linked_database_id) return requireDatabase(db, page.linked_database_id);
  if (!page.is_database) throw new DatabaseError("That page isn't a database", 404);
  return page;
}

export function getDatabase(db: Db, id: string): DatabaseInfo {
  const database = requireDatabase(db, id);
  return { database, properties: listProperties(db, database.id), views: listViews(db, database.id) };
}

export function createDatabase(db: Db, input: { parent_id?: string | null; title?: string; icon?: string | null }): DatabaseInfo {
  if (input.parent_id && getPage(db, input.parent_id)?.is_database) throw new DatabaseError("A database can't go inside another database");
  return db.transaction(() => {
    const page = createPage(db, { parent_id: input.parent_id, title: input.title ?? "", icon: input.icon, is_database: true });
    insertProperty(db, { database_id: page.id, name: "Name", type: "title", config: {} });
    createView(db, page.id, { type: "table", name: "Table" });
    return getDatabase(db, page.id);
  })();
}

function insertProperty(db: Db, input: { id?: string; database_id: string; name: string; type: PropertyType; config: PropertyConfig; position?: number }): Property {
  const id = input.id ?? randomUUID();
  db.prepare("INSERT INTO property (id, database_id, name, type, config, position) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    input.database_id,
    input.name,
    input.type,
    JSON.stringify(input.config),
    input.position ?? nextPosition(db, "property", input.database_id),
  );
  return getProperty(db, id);
}

function assertNameFree(db: Db, databaseId: string, name: string, exceptId?: string): void {
  // Formulas refer to properties by name, so two with the same name would be ambiguous.
  const clash = listProperties(db, databaseId).find((p) => p.name.toLowerCase() === name.toLowerCase() && p.id !== exceptId);
  if (clash) throw new DatabaseError(`There's already a property called “${name}”`);
}

function uniqueName(db: Db, databaseId: string, wanted: string): string {
  const taken = new Set(listProperties(db, databaseId).map((p) => p.name.toLowerCase()));
  if (!taken.has(wanted.toLowerCase())) return wanted;
  for (let n = 2; ; n++) {
    const candidate = `${wanted} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function createProperty(db: Db, databaseId: string, input: { name?: string; type: string; config?: PropertyConfig }): Property {
  const database = requireDatabase(db, databaseId);
  const type = input.type as PropertyType;
  if (!PROPERTY_TYPES.includes(type)) throw new DatabaseError("Unknown property type");
  if (type === "title") throw new DatabaseError("A database has exactly one title property");
  const name = input.name?.trim() || uniqueName(db, database.id, "Property");
  assertNameFree(db, database.id, name);
  const config: PropertyConfig = { ...input.config };
  return db.transaction(() => {
    if (type === "relation") {
      if (!config.databaseId) throw new DatabaseError("Choose a database to relate to");
      const target = requireDatabase(db, config.databaseId);
      config.databaseId = target.id;
      const wantsInverse = config.twoWay === true;
      delete config.twoWay;
      const property = insertProperty(db, { database_id: database.id, name, type, config: { ...config, syncedPropertyId: null } });
      if (wantsInverse) {
        const inverse = insertProperty(db, {
          database_id: target.id,
          name: uniqueName(db, target.id, `Related to ${database.title || "Untitled"}`),
          type: "relation",
          config: { databaseId: database.id, syncedPropertyId: property.id },
        });
        writePropertyConfig(db, property.id, { ...config, syncedPropertyId: inverse.id });
      }
      return getProperty(db, property.id);
    }
    const property = insertProperty(db, { database_id: database.id, name, type, config: normalizeConfig(type, config) });
    if (type === "auto_increment_id") backfillAutoIds(db, property);
    return property;
  })();
}

function normalizeConfig(type: PropertyType, config: PropertyConfig): PropertyConfig {
  if (OPTION_TYPES.has(type)) return { ...config, options: config.options ?? [] };
  return config;
}

function backfillAutoIds(db: Db, property: Property): void {
  const rows = db.prepare("SELECT id FROM page WHERE database_id = ? ORDER BY created_at, seq").all(property.database_id) as { id: string }[];
  rows.forEach((row, index) => writeCell(db, row.id, property.id, index + 1));
}

function writePropertyConfig(db: Db, id: string, config: PropertyConfig): void {
  db.prepare("UPDATE property SET config = ? WHERE id = ?").run(JSON.stringify(config), id);
}

function writeCell(db: Db, pageId: string, propertyId: string, value: unknown): void {
  const isEmpty = value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
  if (isEmpty) {
    db.prepare("DELETE FROM cell WHERE page_id = ? AND property_id = ?").run(pageId, propertyId);
    return;
  }
  db.prepare("INSERT INTO cell (page_id, property_id, value) VALUES (?, ?, ?) ON CONFLICT(page_id, property_id) DO UPDATE SET value = excluded.value").run(
    pageId,
    propertyId,
    JSON.stringify(value),
  );
}

function readCell(db: Db, pageId: string, propertyId: string): unknown {
  const row = db.prepare("SELECT value FROM cell WHERE page_id = ? AND property_id = ?").get(pageId, propertyId) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : null;
}

function cellsOf(db: Db, propertyId: string): { page_id: string; value: unknown }[] {
  return (db.prepare("SELECT page_id, value FROM cell WHERE property_id = ?").all(propertyId) as { page_id: string; value: string }[]).map((row) => ({
    page_id: row.page_id,
    value: JSON.parse(row.value) as unknown,
  }));
}

// Taken before anything destructive, so deleted values can still be recovered by hand.
function snapshot(db: Db, property: Property, reason: string): void {
  db.prepare("INSERT INTO schema_snapshot (database_id, reason, data, created_at) VALUES (?, ?, ?, ?)").run(
    property.database_id,
    reason,
    JSON.stringify({ property, cells: cellsOf(db, property.id) }),
    Date.now(),
  );
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value) && !Number.isNaN(new Date(value).getTime());
}

function normalizeValue(property: Property, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const { type, config } = property;
  if (TEXT_TYPES.has(type)) {
    if (typeof value !== "string") throw new DatabaseError(`“${property.name}” needs text`);
    return value;
  }
  switch (type) {
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) throw new DatabaseError(`“${property.name}” needs a number`);
      return value;
    case "checkbox":
      if (typeof value !== "boolean") throw new DatabaseError(`“${property.name}” needs true or false`);
      return value || null;
    case "select":
    case "status":
      if (!config.options?.some((option) => option.id === value)) throw new DatabaseError(`That isn't an option of “${property.name}”`);
      return value;
    case "multi_select": {
      if (!Array.isArray(value) || value.some((id) => !config.options?.some((option) => option.id === id))) {
        throw new DatabaseError(`Those aren't all options of “${property.name}”`);
      }
      return [...new Set(value)];
    }
    case "date": {
      const date = value as { start?: unknown; end?: unknown };
      if (!isIsoDate(date.start) || (date.end !== undefined && date.end !== null && !isIsoDate(date.end))) {
        throw new DatabaseError(`“${property.name}” needs a valid date`);
      }
      return date.end ? { start: date.start, end: date.end } : { start: date.start };
    }
    case "person": {
      if (!Array.isArray(value)) throw new DatabaseError(`“${property.name}” needs a list of people`);
      return value.map((person: { id?: unknown; name?: unknown }) => {
        if (typeof person?.name !== "string" || !person.name) throw new DatabaseError("Each person needs a name");
        return typeof person.id === "string" ? { id: person.id, name: person.name } : { name: person.name };
      });
    }
    case "file": {
      if (!Array.isArray(value)) throw new DatabaseError(`“${property.name}” needs a list of files`);
      return value.map((file: { name?: unknown; hash?: unknown; url?: unknown }) => {
        if (typeof file?.name !== "string") throw new DatabaseError("Each file needs a name");
        if (typeof file.hash === "string" && /^[0-9a-f]{64}$/.test(file.hash)) return { name: file.name, hash: file.hash };
        if (typeof file.url === "string" && /^https?:\/\//.test(file.url)) return { name: file.name, url: file.url };
        throw new DatabaseError("Each file needs an uploaded file or a web link");
      });
    }
    default:
      throw new DatabaseError(`“${property.name}” can't be edited`);
  }
}

function requireRow(db: Db, pageId: string): Page & { database_id: string } {
  const page = getPage(db, pageId);
  if (!page?.database_id) throw new DatabaseError("Row not found", 404);
  return page as Page & { database_id: string };
}

export function setCell(db: Db, pageId: string, propertyId: string, value: unknown, options: { snapshot?: boolean; repeat?: boolean } = {}): void {
  const page = requireRow(db, pageId);
  const property = getProperty(db, propertyId);
  if (property.database_id !== page.database_id) throw new DatabaseError("That property belongs to another database");
  if (READ_ONLY.has(property.type)) throw new DatabaseError(`“${property.name}” is calculated and can't be edited`);
  db.transaction(() => {
    if (options.snapshot !== false && property.type !== "title") snapshotBeforeChange(db, pageId);
    if (options.repeat !== false && repeatInstead(db, page, property, value)) return;
    if (property.type === "title") {
      if (typeof value !== "string") throw new DatabaseError("A title needs text");
      updatePage(db, pageId, { title: value });
      return;
    }
    if (property.type === "relation") writeRelation(db, page, property, value);
    else writeCell(db, pageId, propertyId, normalizeValue(property, value));
    db.prepare("UPDATE page SET updated_at = ? WHERE id = ?").run(Date.now(), pageId);
    syncFts(db, pageId);
  })();
}

const DONE_NAME = /^(done|complete|completed)\b/i;
const DUE_NAME = /^due\b/i;
const REPEAT_DAYS: Record<string, number> = { daily: 1, weekly: 7, "every 2 weeks": 14 };
const REPEAT_MONTHS: Record<string, number> = { monthly: 1, "every 3 months": 3, yearly: 12 };

const WITH_ZONE = /(Z|[+-]\d{2}:\d{2})$/;

// The date a value falls on here, for working out how far to move it.
function localDate(value: string): Date {
  if (value.length > 10 && WITH_ZONE.test(value)) {
    const parsed = new Date(value);
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  }
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return new Date(year!, month! - 1, day!);
}

// Moves a value by whole local days, keeping any time it has.
function shiftDate(value: string, days: number): string {
  if (value.length > 10 && WITH_ZONE.test(value)) {
    const moved = new Date(value);
    moved.setDate(moved.getDate() + days);
    return moved.toISOString();
  }
  const start = localDate(value);
  return `${localDay(new Date(start.getFullYear(), start.getMonth(), start.getDate() + days))}${value.slice(10)}`;
}

function nextOccurrence(from: Date, rule: string): Date | null {
  const days = REPEAT_DAYS[rule];
  if (days) return new Date(from.getFullYear(), from.getMonth(), from.getDate() + days);
  const months = REPEAT_MONTHS[rule];
  if (!months) return null;
  const target = new Date(from.getFullYear(), from.getMonth() + months, 1);
  // The 31st moves to the last day of a shorter month, rather than spilling into the one after.
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return new Date(target.getFullYear(), target.getMonth(), Math.min(from.getDate(), last));
}

// Finishing a repeating task moves it to its next date and leaves it open, so it never has to be typed again.
// Returns true if that happened, in place of marking it done.
function repeatInstead(db: Db, page: Page & { database_id: string }, property: Property, value: unknown): boolean {
  const doneOption = (id: unknown) => property.config.options?.some((option) => option.id === id && DONE_NAME.test(option.name)) === true;
  const isOption = property.type === "select" || property.type === "status";
  const finishing = (property.type === "checkbox" && property.name.toLowerCase() === "done" && value === true) || (isOption && doneOption(value));
  if (!finishing) return false;
  // Only the moment it becomes done counts, so saving Done over Done doesn't move the date again.
  const before = readCell(db, page.id, property.id);
  if (before === true || (isOption && doneOption(before))) return false;
  const properties = listProperties(db, page.database_id);
  const repeat = properties.find((candidate) => candidate.name.toLowerCase() === "repeat" && candidate.type === "select");
  const due = properties.find((candidate) => candidate.type === "date" && DUE_NAME.test(candidate.name));
  if (!repeat || !due) return false;
  const rule = repeat.config.options?.find((option) => option.id === readCell(db, page.id, repeat.id))?.name.toLowerCase();
  if (!rule) return false;
  const current = readCell(db, page.id, due.id) as { start: string; end?: string } | null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // Counted from the later of its date and today, so a task finished late doesn't come back already overdue.
  const scheduled = current ? localDate(current.start) : today;
  const next = nextOccurrence(scheduled > today ? scheduled : today, rule);
  if (!next) return false;
  const days = Math.round((next.getTime() - scheduled.getTime()) / 86_400_000);
  writeCell(db, page.id, due.id, current ? { start: shiftDate(current.start, days), ...(current.end ? { end: shiftDate(current.end, days) } : {}) } : { start: localDay(next) });
  const lastDone = properties.find((candidate) => candidate.type === "date" && candidate.name.toLowerCase() === "last done");
  if (lastDone) writeCell(db, page.id, lastDone.id, { start: localDay(today) });
  db.prepare("UPDATE page SET updated_at = ? WHERE id = ?").run(Date.now(), page.id);
  syncFts(db, page.id);
  return true;
}

// Finishes a row and says what to put back to undo it, because a repeating task changes its date instead of its status.
export function completeRow(db: Db, rowId: string, propertyId: string, value: unknown): { undo: { propertyId: string; value: unknown }[] } {
  return db.transaction(() => {
    const row = requireRow(db, rowId);
    const before = new Map(storedCells(db, rowId).map((cell) => [cell.property.id, cell.value]));
    setCell(db, rowId, propertyId, value);
    const after = new Map(storedCells(db, rowId).map((cell) => [cell.property.id, cell.value]));
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((id) => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)));
    void row;
    return { undo: changed.map((id) => ({ propertyId: id, value: before.get(id) ?? null })) };
  })();
}

export function undoCompletion(db: Db, rowId: string, undo: { propertyId: string; value: unknown }[]): void {
  db.transaction(() => {
    for (const { propertyId, value } of undo) setCell(db, rowId, propertyId, value, { repeat: false });
  })();
}

function syncDatabaseFts(db: Db, databaseId: string): void {
  for (const { id } of db.prepare("SELECT id FROM page WHERE database_id = ?").all(databaseId) as { id: string }[]) syncFts(db, id);
}

function readIds(db: Db, pageId: string, propertyId: string): string[] {
  const value = readCell(db, pageId, propertyId);
  return Array.isArray(value) ? (value as string[]) : [];
}

function writeRelation(db: Db, page: Page, property: Property, value: unknown): void {
  const wanted = value === null || value === undefined ? [] : value;
  if (!Array.isArray(wanted) || wanted.some((id) => typeof id !== "string")) throw new DatabaseError(`“${property.name}” needs a list of pages`);
  const next = [...new Set(wanted as string[])];
  const previous = readIds(db, page.id, property.id);
  const added = next.filter((id) => !previous.includes(id));
  const removed = previous.filter((id) => !next.includes(id));
  for (const id of added) {
    const target = getPage(db, id);
    if (!target || target.database_id !== property.config.databaseId) throw new DatabaseError("That page isn't in the related database");
  }
  writeCell(db, page.id, property.id, next);
  const inverseId = property.config.syncedPropertyId;
  if (!inverseId || !db.prepare("SELECT 1 FROM property WHERE id = ?").get(inverseId)) return;
  for (const id of added) {
    const ids = readIds(db, id, inverseId);
    if (!ids.includes(page.id)) writeCell(db, id, inverseId, [...ids, page.id]);
  }
  // A target may be missing from a partial import, which is why this tolerates absent cells.
  for (const id of removed) {
    if (getPage(db, id)) writeCell(db, id, inverseId, readIds(db, id, inverseId).filter((other) => other !== page.id));
  }
}

export function createRow(db: Db, databaseId: string, input: { title?: string; cells?: Record<string, unknown> } = {}): Page {
  const database = requireDatabase(db, databaseId);
  return db.transaction(() => {
    const page = createPage(db, { parent_id: database.id, database_id: database.id, title: input.title ?? "" });
    for (const property of listProperties(db, database.id)) {
      if (property.type === "auto_increment_id") {
        const { top } = db
          .prepare("SELECT COALESCE(MAX(CAST(value AS INTEGER)), 0) AS top FROM cell WHERE property_id = ?")
          .get(property.id) as { top: number };
        writeCell(db, page.id, property.id, top + 1);
      }
    }
    // What a brand new row starts with isn't worth a version of its own.
    for (const [propertyId, value] of Object.entries(input.cells ?? {})) setCell(db, page.id, propertyId, value, { snapshot: false });
    return getPage(db, page.id)!;
  })();
}

export function updateProperty(db: Db, id: string, patch: { name?: string; config?: PropertyConfig; type?: string; position?: number }): Property {
  const property = getProperty(db, id);
  return db.transaction(() => {
    if (patch.position !== undefined) db.prepare("UPDATE property SET position = ? WHERE id = ?").run(patch.position, id);
    if (patch.name !== undefined && patch.name.trim() !== property.name) renameProperty(db, property, patch.name.trim());
    if (patch.config) applyConfig(db, property, patch.config);
    if (patch.type !== undefined && patch.type !== property.type) changeType(db, getProperty(db, id), patch.type as PropertyType);
    // Search holds option names and values as text, so changes to either have to reach it.
    if (patch.type !== undefined || patch.config?.options || patch.config?.removeOptionIds) syncDatabaseFts(db, property.database_id);
    return getProperty(db, id);
  })();
}

function renameProperty(db: Db, property: Property, name: string): void {
  if (!name) throw new DatabaseError("A property needs a name");
  assertNameFree(db, property.database_id, name, property.id);
  db.prepare("UPDATE property SET name = ? WHERE id = ?").run(name, property.id);
  for (const formula of listProperties(db, property.database_id).filter((p) => p.type === "formula" && p.config.expression)) {
    const expression = renameInFormula(formula.config.expression!, property.name, name);
    if (expression !== formula.config.expression) writePropertyConfig(db, formula.id, { ...formula.config, expression });
  }
}

// Formulas name properties in their text, in any of the quotes the parser accepts, so they have to follow a rename. The
// plain strings at the end of this match first wherever one starts, so text that only looks like a reference is left alone.
const PROP_REFERENCE = /\bprop\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|“((?:[^”\\]|\\.)*)”)\s*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|“(?:[^”\\]|\\.)*”/g;

function renameInFormula(expression: string, from: string, to: string): string {
  const escaped = to.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return expression.replace(PROP_REFERENCE, (reference: string, double?: string, single?: string, curly?: string) => {
    if (double === undefined && single === undefined && curly === undefined) return reference;
    const written = (double ?? single ?? curly)!.replace(/\\(.)/g, "$1");
    return written === from ? `prop("${escaped}")` : reference;
  });
}

function applyConfig(db: Db, property: Property, config: PropertyConfig): void {
  const { databaseId: _databaseId, syncedPropertyId: _syncedPropertyId, twoWay: _twoWay, options, removeOptionIds, ...editable } = config;
  const next: PropertyConfig = { ...property.config, ...editable };
  if (OPTION_TYPES.has(property.type) && (options || removeOptionIds)) {
    const current = property.config.options ?? [];
    const removing = new Set(removeOptionIds ?? []);
    const merged = current.filter((option) => !removing.has(option.id)).map((option) => options?.find((changed) => changed.id === option.id) ?? option);
    for (const option of options ?? []) {
      if (!removing.has(option.id) && !merged.some((other) => other.id === option.id)) merged.push(option);
    }
    next.options = merged;
    if (current.some((option) => removing.has(option.id))) {
      snapshot(db, property, "options removed");
      for (const { page_id, value } of cellsOf(db, property.id)) {
        if (Array.isArray(value)) writeCell(db, page_id, property.id, value.filter((id) => !removing.has(id as string)));
        else if (removing.has(value as string)) writeCell(db, page_id, property.id, null);
      }
    }
  }
  writePropertyConfig(db, property.id, next);
}

function textOf(property: Property, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" && !OPTION_TYPES.has(property.type)) return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const optionName = (id: unknown) => property.config.options?.find((option) => option.id === id)?.name ?? "";
  if (property.type === "select" || property.type === "status") return optionName(value);
  if (property.type === "multi_select") return (value as unknown[]).map(optionName).join(", ");
  if (property.type === "date") {
    const { start, end } = value as { start: string; end?: string };
    return end ? `${start} → ${end}` : start;
  }
  if (property.type === "person" || property.type === "created_by" || property.type === "last_edited_by") return (value as { name: string }[]).map((item) => item.name).join(", ");
  if (property.type === "file") return (value as { name: string; url?: string; hash?: string }[]).map((file) => (file.hash ? `${file.name} (/hb/api/files/${file.hash})` : file.url ? `${file.name} (${file.url})` : file.name)).join(", ");
  return "";
}

// Values convert where the meaning carries over and are dropped otherwise. The snapshot keeps the originals.
function changeType(db: Db, property: Property, type: PropertyType): void {
  if (!PROPERTY_TYPES.includes(type)) throw new DatabaseError("Unknown property type");
  if (property.type === "title" || type === "title") throw new DatabaseError("The title property can't change type");
  if (type === "relation") throw new DatabaseError("Create a new relation property instead");
  snapshot(db, property, `type changed to ${type}`);
  if (property.type === "relation" && property.config.syncedPropertyId) deleteInverse(db, property);

  const cells = cellsOf(db, property.id);
  const config: PropertyConfig = { description: property.config.description };
  if (OPTION_TYPES.has(type)) {
    const carried = OPTION_TYPES.has(property.type) ? (property.config.options ?? []) : [];
    const options = [...carried];
    if (!OPTION_TYPES.has(property.type)) {
      for (const { value } of cells) {
        const text = textOf(property, value).trim();
        if (text && !options.some((option) => option.name === text)) options.push({ id: randomUUID(), name: text });
      }
    }
    config.options = options;
  }
  const converted = (value: unknown): unknown => {
    if (COMPUTED.has(type) || READ_ONLY.has(type)) return null;
    if (OPTION_TYPES.has(property.type) && OPTION_TYPES.has(type)) {
      const ids = Array.isArray(value) ? value : [value];
      return type === "multi_select" ? ids : (ids[0] ?? null);
    }
    const text = textOf(property, value);
    if (TEXT_TYPES.has(type)) return text;
    if (type === "number") {
      const parsed = Number(text.replace(/,/g, ""));
      return text.trim() !== "" && Number.isFinite(parsed) ? parsed : null;
    }
    if (type === "checkbox") return text === "true" || text === "Yes" ? true : null;
    if (type === "date") return isIsoDate(text) ? { start: text } : null;
    if (type === "select" || type === "status") return config.options?.find((option) => option.name === text.trim())?.id ?? null;
    if (type === "multi_select") {
      const id = config.options?.find((option) => option.name === text.trim())?.id;
      return id ? [id] : null;
    }
    return null;
  };
  for (const { page_id, value } of cells) writeCell(db, page_id, property.id, converted(value));
  db.prepare("UPDATE property SET type = ?, config = ? WHERE id = ?").run(type, JSON.stringify(config), property.id);
  if (type === "auto_increment_id") backfillAutoIds(db, getProperty(db, property.id));
}

function deleteInverse(db: Db, property: Property): void {
  const inverseId = property.config.syncedPropertyId;
  if (!inverseId) return;
  const row = db.prepare("SELECT 1 FROM property WHERE id = ?").get(inverseId);
  if (!row) return;
  const inverse = getProperty(db, inverseId);
  snapshot(db, inverse, "inverse relation removed");
  removePropertyRow(db, inverse);
}

function removePropertyRow(db: Db, property: Property): void {
  db.prepare("DELETE FROM property WHERE id = ?").run(property.id);
  for (const view of listViews(db, property.database_id)) {
    const config = withoutProperty(view.config, property.id);
    db.prepare("UPDATE view SET config = ? WHERE id = ?").run(JSON.stringify(config), view.id);
  }
}

function withoutProperty(config: ViewConfig, propertyId: string): ViewConfig {
  const clean = (group: FilterGroup): FilterGroup => ({
    op: group.op,
    rules: group.rules
      .map((rule) => ("rules" in rule ? clean(rule) : rule))
      .filter((rule) => ("rules" in rule ? rule.rules.length > 0 : rule.propertyId !== propertyId)),
  });
  const next: ViewConfig = { ...config };
  if (next.filter) next.filter = clean(next.filter);
  if (next.sort) next.sort = next.sort.filter((rule) => rule.propertyId !== propertyId);
  if (next.groupBy === propertyId) next.groupBy = null;
  if (next.dateProperty === propertyId) next.dateProperty = null;
  if (next.visibleProperties) next.visibleProperties = next.visibleProperties.filter((id) => id !== propertyId);
  if (next.footer) {
    const { [propertyId]: _removed, ...rest } = next.footer;
    next.footer = rest;
  }
  return next;
}

export function deleteProperty(db: Db, id: string): void {
  const property = getProperty(db, id);
  if (property.type === "title") throw new DatabaseError("The title property can't be deleted");
  db.transaction(() => {
    snapshot(db, property, "property deleted");
    if (property.type === "relation") deleteInverse(db, property);
    removePropertyRow(db, property);
    syncDatabaseFts(db, property.database_id);
  })();
}

export function createView(db: Db, databaseId: string, input: { type: string; name?: string; config?: ViewConfig }): View {
  const database = requireDatabase(db, databaseId);
  const type = input.type as ViewType;
  if (!VIEW_TYPES.includes(type)) throw new DatabaseError("Unknown view type");
  const properties = listProperties(db, database.id);
  const config: ViewConfig = { ...input.config };
  if (type === "board" && config.groupBy === undefined) {
    config.groupBy = properties.find((p) => p.type === "status" || p.type === "select")?.id ?? null;
  }
  if ((type === "calendar" || type === "timeline") && config.dateProperty === undefined) {
    config.dateProperty = properties.find((p) => p.type === "date")?.id ?? null;
  }
  const id = randomUUID();
  const name = input.name?.trim() || type[0]!.toUpperCase() + type.slice(1);
  db.prepare("INSERT INTO view (id, database_id, name, type, config, position) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    database.id,
    name,
    type,
    JSON.stringify(config),
    nextPosition(db, "view", database.id),
  );
  return getView(db, id);
}

export function updateView(db: Db, id: string, patch: { name?: string; type?: string; config?: ViewConfig; position?: number }): View {
  const view = getView(db, id);
  if (patch.type !== undefined && !VIEW_TYPES.includes(patch.type as ViewType)) throw new DatabaseError("Unknown view type");
  db.prepare("UPDATE view SET name = ?, type = ?, config = ?, position = ? WHERE id = ?").run(
    patch.name?.trim() || view.name,
    patch.type ?? view.type,
    JSON.stringify({ ...view.config, ...patch.config }),
    patch.position ?? view.position,
    id,
  );
  return getView(db, id);
}

export function deleteView(db: Db, id: string): void {
  const view = getView(db, id);
  if (listViews(db, view.database_id).length <= 1) throw new DatabaseError("A database needs at least one view");
  db.prepare("DELETE FROM view WHERE id = ?").run(id);
}

// Brings a page's title and, for a row, its cells back to a saved version. A value the database can no longer hold,
// such as an option that has since been removed, stays as it is now rather than failing the rest of the restore.
export function restoreFields(db: Db, pageId: string, saved: { title: string; cells: string | null; cells_database: string | null }): void {
  db.transaction(() => {
    updatePage(db, pageId, { title: saved.title });
    const page = getPage(db, pageId)!;
    // A version from before a row moved names columns it no longer has. Its values stay in the version.
    if (!page.database_id || saved.cells === null || saved.cells_database !== page.database_id) return;
    const cells = JSON.parse(saved.cells) as Record<string, unknown>;
    for (const property of listProperties(db, page.database_id)) {
      if (READ_ONLY.has(property.type) || property.type === "title") continue;
      const value = cells[property.id] ?? null;
      if (JSON.stringify(readCell(db, pageId, property.id)) === JSON.stringify(value)) continue;
      try {
        db.transaction(() => setCell(db, pageId, property.id, value, { snapshot: false, repeat: false }))();
      } catch (error) {
        if (!(error instanceof DatabaseError)) throw error;
      }
    }
  })();
}

// Moving rows between databases. A row keeps its id, so its links, cards and history all stay. Each of its values goes
// to a column with the same name that can hold it, or else into the row's body as a labelled line, so nothing is lost.

export interface RowMovePlan {
  mapped: string[];
  toBody: { name: string; text: string }[];
  // Other rows link to this one through a relation that only reaches the database it's leaving.
  incomingLinks: number;
}

// Whether this value fits this column with nothing lost. Several choices won't go into a single-choice column.
function canHold(source: Property, target: Property, value: unknown): boolean {
  if (READ_ONLY.has(source.type) || READ_ONLY.has(target.type) || target.type === "title") return false;
  if (source.type === "relation" || target.type === "relation") return source.type === target.type && Boolean(source.config.databaseId) && source.config.databaseId === target.config.databaseId;
  if (source.type === target.type) return true;
  if (target.type === "text") return true;
  if (!OPTION_TYPES.has(target.type) || !(TEXT_TYPES.has(source.type) || OPTION_TYPES.has(source.type))) return false;
  return target.type === "multi_select" || !Array.isArray(value) || value.length <= 1;
}

function storedCells(db: Db, pageId: string): { property: Property; value: unknown }[] {
  return (db.prepare("SELECT property_id, value FROM cell WHERE page_id = ?").all(pageId) as { property_id: string; value: string }[]).map(({ property_id, value }) => ({
    property: getProperty(db, property_id),
    value: JSON.parse(value) as unknown,
  }));
}

function readableCell(db: Db, property: Property, value: unknown): string {
  if (property.type === "relation") return (value as string[]).map((id) => getPage(db, id)?.title || "Untitled").join(", ");
  return textOf(property, value);
}

function incomingLinkCount(db: Db, page: Page & { database_id: string }): number {
  const links = db
    .prepare(
      `SELECT c.page_id, p.config FROM cell c JOIN property p ON p.id = c.property_id
       WHERE p.type = 'relation' AND json_extract(p.config, '$.databaseId') = ?
         AND EXISTS (SELECT 1 FROM json_each(c.value) WHERE json_each.value = ?)`,
    )
    .all(page.database_id, page.id) as { page_id: string; config: string }[];
  // The far side of the row's own two-way relation gets rewritten with the row, so that isn't a link left behind.
  return links.filter(({ page_id, config }) => {
    const inverse = (JSON.parse(config) as PropertyConfig).syncedPropertyId;
    return !(inverse && readIds(db, page.id, inverse).includes(page_id));
  }).length;
}

// Each column takes one value. A second that would land in it goes to the body instead of replacing the first.
function matchCells(db: Db, rowId: string, targetId: string): { property: Property; value: unknown; target: Property | null }[] {
  const byName = new Map(listProperties(db, targetId).map((property) => [property.name.toLowerCase(), property]));
  const taken = new Set<string>();
  return storedCells(db, rowId).map(({ property, value }) => {
    const match = byName.get(property.name.toLowerCase());
    if (!match || taken.has(match.id) || !canHold(property, match, value)) return { property, value, target: null };
    taken.add(match.id);
    return { property, value, target: match };
  });
}

export function planRowMove(db: Db, rowId: string, targetId: string): RowMovePlan {
  const page = requireRow(db, rowId);
  const target = requireDatabase(db, targetId);
  if (target.id === page.database_id) throw new DatabaseError("This row is already in that database");
  if (isDescendant(db, target.id, rowId)) throw new DatabaseError("That table is inside this row");
  const plan: RowMovePlan = { mapped: [], toBody: [], incomingLinks: incomingLinkCount(db, page) };
  for (const { property, value, target: match } of matchCells(db, rowId, target.id)) {
    if (match) plan.mapped.push(property.name);
    else {
      const text = readableCell(db, property, value);
      if (text) plan.toBody.push({ name: property.name, text });
    }
  }
  return plan;
}

// Options come across by name, and are added to the column if it doesn't have them yet.
function optionIdsFor(db: Db, target: Property, wanted: { name: string; color?: string }[]): string[] {
  const options = [...(getProperty(db, target.id).config.options ?? [])];
  const ids = wanted.map(({ name, color }) => {
    const found = options.find((option) => option.name.toLowerCase() === name.toLowerCase());
    if (found) return found.id;
    const option: Option = { id: randomUUID(), name, ...(color ? { color } : {}) };
    options.push(option);
    return option.id;
  });
  writePropertyConfig(db, target.id, { ...getProperty(db, target.id).config, options });
  return ids;
}

function convertedCell(db: Db, source: Property, target: Property, value: unknown): unknown {
  if (OPTION_TYPES.has(target.type)) {
    const named = OPTION_TYPES.has(source.type)
      ? (Array.isArray(value) ? value : [value]).flatMap((id) => source.config.options?.find((option) => option.id === id) ?? [])
      : [{ name: textOf(source, value).trim() }];
    const ids = optionIdsFor(db, target, named.filter((option) => option.name));
    return target.type === "multi_select" ? ids : (ids[0] ?? null);
  }
  return source.type === target.type ? value : readableCell(db, source, value);
}

// The SQL half of a move. Returns the lines that belong in the row's body, for the caller to add in the same transaction.
export function moveRowCells(db: Db, rowId: string, targetId: string): string[] {
  const plan = planRowMove(db, rowId, targetId);
  if (plan.incomingLinks > 0) throw new DatabaseError(`${plan.incomingLinks} ${plan.incomingLinks === 1 ? "row links" : "rows link"} to this row from a table that can only reach its current database. Remove those links first.`, 409);
  const page = requireRow(db, rowId);
  const target = requireDatabase(db, targetId);
  const cells = matchCells(db, rowId, target.id);
  db.prepare("INSERT INTO schema_snapshot (database_id, reason, data, created_at) VALUES (?, ?, ?, ?)").run(
    page.database_id,
    `row moved to ${target.id}`,
    JSON.stringify({ rowId, position: page.position, cells: cells.map(({ property, value }) => ({ propertyId: property.id, name: property.name, type: property.type, value })) }),
    Date.now(),
  );
  // Links on the far side are unwound first, while the row still belongs where they expect it.
  for (const { property } of cells) {
    if (property.type === "relation") writeRelation(db, page, property, []);
    else writeCell(db, rowId, property.id, null);
  }
  const { next } = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM page WHERE database_id = ?").get(target.id) as { next: number };
  db.prepare("UPDATE page SET parent_id = ?, database_id = ?, position = ?, updated_at = ? WHERE id = ?").run(target.id, target.id, next, Date.now(), rowId);
  const moved = getPage(db, rowId)!;
  for (const { property, value, target: match } of cells) {
    if (!match) continue;
    if (match.type === "relation") writeRelation(db, moved, match, value);
    else writeCell(db, rowId, match.id, convertedCell(db, property, match, value));
  }
  assignAutoIds(db, moved);
  syncFts(db, rowId);
  return plan.toBody.map(({ name, text }) => `${name}: ${text}`);
}

function assignAutoIds(db: Db, page: Page): void {
  for (const property of listProperties(db, page.database_id!)) {
    if (property.type !== "auto_increment_id") continue;
    const { top } = db.prepare("SELECT COALESCE(MAX(CAST(value AS INTEGER)), 0) AS top FROM cell WHERE property_id = ?").get(property.id) as { top: number };
    writeCell(db, page.id, property.id, top + 1);
  }
}

// A plain page becoming a row. Anything inside it stays inside it, and a card to it elsewhere keeps working.
export function pageToRow(db: Db, pageId: string, targetId: string): void {
  const page = getPage(db, pageId);
  if (!page || page.trashed_at) throw new DatabaseError("Page not found", 404);
  if (page.database_id) throw new DatabaseError("That's already a row");
  if (page.is_database || page.linked_database_id) throw new DatabaseError("A database can't become a row");
  const target = requireDatabase(db, targetId);
  if (target.trashed_at) throw new DatabaseError("That database is in the trash");
  if (isDescendant(db, target.id, pageId)) throw new DatabaseError("That database is inside this page");
  db.transaction(() => {
    const { next } = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM page WHERE database_id = ?").get(target.id) as { next: number };
    db.prepare("UPDATE page SET parent_id = ?, database_id = ?, position = ?, updated_at = ? WHERE id = ?").run(target.id, target.id, next, Date.now(), pageId);
    assignAutoIds(db, getPage(db, pageId)!);
    syncFts(db, pageId);
  })();
}

export interface Computed {
  value: string | number | boolean | null | (string | number | boolean | null)[];
  display: string;
  error?: string;
}

export interface RowResult {
  id: string;
  title: string;
  icon: string | null;
  // The row's own cover, or the first picture on its page.
  cover: string | null;
  position: number;
  created_at: number;
  updated_at: number;
  cells: Record<string, unknown>;
  computed: Record<string, Computed>;
}

export interface PageReference {
  title: string;
  icon: string | null;
  available: boolean;
}

export interface QueryResult {
  rows: RowResult[];
  references: Record<string, PageReference>;
}

interface LoadedRow {
  page: Page;
  cells: Map<string, unknown>;
  firstImage: string | null;
}

interface LoadedDatabase {
  properties: Map<string, Property>;
  byName: Map<string, Property>;
  rows: Map<string, LoadedRow>;
}

function jsonSafe(value: FormulaValue): Computed["value"] {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => (Array.isArray(item) ? display(item) : (jsonSafe(item) as string | number | boolean | null)));
  return value;
}

// One per request. Memoizing by (page, property) means each value is worked out once however
// many formulas and rollups depend on it, and the shared budget bounds the whole request.
class QueryContext {
  private readonly databases = new Map<string, LoadedDatabase>();
  private readonly memo = new Map<string, { value: FormulaValue } | { error: string }>();
  private readonly inProgress = new Set<string>();
  private readonly formulas = new Map<string, ParsedFormula | FormulaError>();
  private readonly budget = { steps: QUERY_BUDGET_STEPS };
  private readonly now = new Date();

  constructor(private readonly db: Db) {}

  load(databaseId: string): LoadedDatabase {
    const cached = this.databases.get(databaseId);
    if (cached) return cached;
    const properties = new Map(listProperties(this.db, databaseId).map((p) => [p.id, p]));
    const byName = new Map([...properties.values()].map((p) => [p.name, p]));
    const rows = new Map<string, LoadedRow>();
    const pages = this.db
      .prepare("SELECT p.*, b.first_image FROM page p LEFT JOIN page_body b ON b.page_id = p.id WHERE p.database_id = ? AND p.trashed_at IS NULL ORDER BY p.position")
      .all(databaseId) as (Page & { first_image: string | null })[];
    for (const page of pages) rows.set(page.id, { page, cells: new Map(), firstImage: page.first_image });
    const cells = this.db
      .prepare("SELECT c.page_id, c.property_id, c.value FROM cell c JOIN property p ON p.id = c.property_id WHERE p.database_id = ?")
      .all(databaseId) as { page_id: string; property_id: string; value: string }[];
    for (const cell of cells) rows.get(cell.page_id)?.cells.set(cell.property_id, JSON.parse(cell.value));
    const loaded = { properties, byName, rows };
    this.databases.set(databaseId, loaded);
    return loaded;
  }

  // The value formulas see: options as their names, dates as dates, relations as titles.
  formulaValue(row: LoadedRow, property: Property): FormulaValue {
    const stored = row.cells.get(property.id);
    switch (property.type) {
      case "title":
        return row.page.title;
      case "created_time":
        return new Date(row.page.created_at);
      case "last_edited_time":
        return new Date(row.page.updated_at);
      case "formula":
      case "rollup":
        return this.computed(row, property);
      case "select":
      case "status":
        return property.config.options?.find((option) => option.id === stored)?.name ?? null;
      case "multi_select":
        return ((stored as string[] | undefined) ?? []).map((id) => property.config.options?.find((option) => option.id === id)?.name ?? "");
      case "date": {
        if (!stored) return null;
        const date = new Date((stored as { start: string }).start);
        return Number.isNaN(date.getTime()) ? null : date;
      }
      case "checkbox":
        return stored === true;
      case "person":
      case "created_by":
      case "last_edited_by":
      case "file":
        return ((stored as { name: string }[] | undefined) ?? []).map((item) => item.name);
      case "relation": {
        const target = property.config.databaseId ? this.load(property.config.databaseId) : null;
        return ((stored as string[] | undefined) ?? []).flatMap((id) => {
          const related = target?.rows.get(id);
          return related ? [related.page.title] : [];
        });
      }
      default:
        return (stored as string | number | undefined) ?? null;
    }
  }

  private computed(row: LoadedRow, property: Property): FormulaValue {
    const key = `${row.page.id}:${property.id}`;
    const known = this.memo.get(key);
    if (known) {
      if ("error" in known) throw new FormulaError(known.error);
      return known.value;
    }
    if (this.inProgress.has(key)) throw new FormulaError("This property depends on itself");
    this.inProgress.add(key);
    try {
      const value = property.type === "formula" ? this.runFormula(row, property) : this.runRollup(row, property);
      this.memo.set(key, { value });
      return value;
    } catch (error) {
      // Anything unexpected still stays in this one cell, so the rest of the database loads.
      const failure = error instanceof FormulaError ? error : new FormulaError("This couldn't be calculated");
      this.memo.set(key, { error: failure.message });
      throw failure;
    } finally {
      this.inProgress.delete(key);
    }
  }

  private runFormula(row: LoadedRow, property: Property): FormulaValue {
    const expression = property.config.expression;
    if (!expression) throw new FormulaError("This formula is empty");
    let parsed = this.formulas.get(property.id);
    if (!parsed) {
      try {
        parsed = parseFormula(expression);
      } catch (error) {
        if (!(error instanceof FormulaError)) throw error;
        parsed = error;
      }
      this.formulas.set(property.id, parsed);
    }
    if (parsed instanceof FormulaError) throw parsed;
    const database = this.load(property.database_id);
    return evaluateFormula(parsed, {
      now: this.now,
      budget: this.budget,
      prop: (name) => {
        const target = database.byName.get(name);
        if (!target) throw new FormulaError(`There's no property called “${name}”`);
        return this.formulaValue(row, target);
      },
    });
  }

  private runRollup(row: LoadedRow, property: Property): FormulaValue {
    const { relationPropertyId, targetPropertyId, aggregation = "show_original" } = property.config;
    const database = this.load(property.database_id);
    const relation = relationPropertyId ? database.properties.get(relationPropertyId) : undefined;
    if (!relation || relation.type !== "relation" || !relation.config.databaseId) throw new FormulaError("This rollup needs setting up");
    const targetDatabase = this.load(relation.config.databaseId);
    const target = targetPropertyId ? targetDatabase.properties.get(targetPropertyId) : undefined;
    if (!target) throw new FormulaError("This rollup needs setting up");
    const related = ((row.cells.get(relation.id) as string[] | undefined) ?? []).flatMap((id) => {
      const found = targetDatabase.rows.get(id);
      return found ? [found] : [];
    });
    this.budget.steps -= related.length;
    if (this.budget.steps < 0) throw new FormulaError("Formula took too long");
    const perRow = related.map((item) => this.formulaValue(item, target));
    return aggregate(aggregation, perRow);
  }

  result(row: LoadedRow, property: Property): Computed {
    try {
      const value = this.formulaValue(row, property);
      return { value: jsonSafe(value), display: display(value) };
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      return { value: null, display: "", error: error.message };
    }
  }

  // A value in a form that filters and sorts can compare directly.
  comparable(row: LoadedRow, property: Property): string | number | boolean | string[] | null {
    if (property.type === "select" || property.type === "status") return (row.cells.get(property.id) as string | undefined) ?? null;
    if (property.type === "multi_select" || property.type === "relation") return (row.cells.get(property.id) as string[] | undefined) ?? [];
    if (property.type === "date") return (row.cells.get(property.id) as { start: string } | undefined)?.start ?? null;
    try {
      const value = this.formulaValue(row, property);
      if (value instanceof Date) return value.toISOString();
      if (Array.isArray(value)) return value.map(display);
      return value;
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      return null;
    }
  }
}

function aggregate(aggregation: string, perRow: FormulaValue[]): FormulaValue {
  const flat = perRow.flatMap((value) => (Array.isArray(value) ? value : [value]));
  const present = flat.filter((value) => value !== null && value !== "" && value !== false);
  const numbers = present.flatMap((value) => {
    const number = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(number) ? [number] : [];
  });
  const dates = present.filter((value): value is Date => value instanceof Date).sort((a, b) => a.getTime() - b.getTime());
  const percent = (count: number) => (perRow.length === 0 ? 0 : Math.round((count / perRow.length) * 100));
  switch (aggregation) {
    case "show_original":
      return flat;
    case "count":
      return perRow.length;
    case "count_values":
    case "not_empty":
      return perRow.filter((value) => (Array.isArray(value) ? value.length > 0 : value !== null && value !== "")).length;
    case "empty":
      return perRow.filter((value) => (Array.isArray(value) ? value.length === 0 : value === null || value === "")).length;
    case "unique":
      return new Set(present.map(display)).size;
    case "sum":
      return numbers.reduce((total, n) => total + n, 0);
    case "average":
      return numbers.length ? numbers.reduce((total, n) => total + n, 0) / numbers.length : null;
    case "median": {
      if (!numbers.length) return null;
      const sorted = [...numbers].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    }
    case "min":
      return numbers.length ? Math.min(...numbers) : null;
    case "max":
      return numbers.length ? Math.max(...numbers) : null;
    case "range":
      return numbers.length ? Math.max(...numbers) - Math.min(...numbers) : null;
    case "checked":
      return perRow.filter((value) => value === true).length;
    case "unchecked":
      return perRow.filter((value) => value !== true).length;
    case "percent_checked":
      return percent(perRow.filter((value) => value === true).length);
    case "percent_empty":
      return percent(perRow.filter((value) => value === null || value === "").length);
    case "percent_not_empty":
      return percent(perRow.filter((value) => value !== null && value !== "").length);
    case "earliest":
      return dates[0] ?? null;
    case "latest":
      return dates.at(-1) ?? null;
    default:
      throw new FormulaError(`Unknown rollup calculation “${aggregation}”`);
  }
}

const pad = (n: number) => String(n).padStart(2, "0");
const localDay = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function relativeDay(token: string): string | null {
  const date = new Date();
  switch (token) {
    case "today":
      return localDay(date);
    case "tomorrow":
      date.setDate(date.getDate() + 1);
      return localDay(date);
    case "yesterday":
      date.setDate(date.getDate() - 1);
      return localDay(date);
    case "one_week_ago":
      date.setDate(date.getDate() - 7);
      return localDay(date);
    case "one_week_from_now":
      date.setDate(date.getDate() + 7);
      return localDay(date);
    case "one_month_ago":
      date.setMonth(date.getMonth() - 1);
      return localDay(date);
    case "one_month_from_now":
      date.setMonth(date.getMonth() + 1);
      return localDay(date);
    default:
      return null;
  }
}

const VALUELESS_OPERATORS = new Set(["empty", "not_empty"]);

// A timed value belongs to the day it falls on here. Its first ten characters are the day somewhere else,
// which for a stored instant in UTC is tomorrow for part of every evening.
function dayOf(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const time = Date.parse(value);
  return Number.isNaN(time) ? value.slice(0, 10) : localDay(new Date(time));
}

// A date with no time means that day locally. Parsed directly, JavaScript would read it as
// midnight UTC and sort it among timed values in the wrong place.
function instant(value: string): number | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const time = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])).getTime() : Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

function ruleMatches(rule: FilterRule, row: LoadedRow, database: LoadedDatabase, context: QueryContext): boolean {
  const property = database.properties.get(rule.propertyId);
  if (!property) return true;
  const value = context.comparable(row, property);
  const isEmpty = value === null || value === "" || (Array.isArray(value) && value.length === 0);
  if (rule.operator === "empty") return isEmpty;
  if (rule.operator === "not_empty") return !isEmpty;
  // A rule still being filled in doesn't hide anything yet.
  if (!VALUELESS_OPERATORS.has(rule.operator) && (rule.value === undefined || rule.value === null || rule.value === "")) return true;

  const isDay = property.type === "date" || property.type === "created_time" || property.type === "last_edited_time";
  const normalize = (candidate: unknown): string | number | boolean => {
    if (isDay && typeof candidate === "string") return dayOf(relativeDay(candidate) ?? candidate);
    return typeof candidate === "string" ? candidate.toLowerCase() : (candidate as number | boolean);
  };
  const actual = (candidate: string | number | boolean | null) => {
    if (candidate === null) return null;
    if (isDay && typeof candidate === "string") return dayOf(candidate);
    return typeof candidate === "string" ? candidate.toLowerCase() : candidate;
  };
  const list = Array.isArray(value) ? value.map(actual) : null;
  const scalar = Array.isArray(value) ? null : actual(value);
  // A formula's type is only known once it runs, and the filter box always sends text.
  const matchType = (target: string | number | boolean) => {
    if (typeof target !== "string") return target;
    if (typeof scalar === "number" && target.trim() !== "" && Number.isFinite(Number(target))) return Number(target);
    if (typeof scalar === "boolean" && (target === "true" || target === "false")) return target === "true";
    return target;
  };
  const targets = (Array.isArray(rule.value) ? rule.value : [rule.value]).map(normalize).map(matchType);
  const compare = (test: (a: string | number | boolean, b: string | number | boolean) => boolean) =>
    scalar !== null && targets.some((target) => test(scalar, target));

  switch (rule.operator) {
    case "is":
      return list ? targets.some((target) => list.includes(target)) : targets.some((target) => (scalar ?? false) === target);
    case "is_not":
      return list ? !targets.some((target) => list.includes(target)) : !targets.some((target) => (scalar ?? false) === target);
    case "contains":
      return list ? targets.some((target) => list.includes(target)) : targets.some((target) => String(scalar ?? "").includes(String(target)));
    case "not_contains":
      return list ? !targets.some((target) => list.includes(target)) : !targets.some((target) => String(scalar ?? "").includes(String(target)));
    case "starts_with":
      return compare((a, b) => String(a).startsWith(String(b)));
    case "ends_with":
      return compare((a, b) => String(a).endsWith(String(b)));
    case "gt":
      return compare((a, b) => a > b);
    case "gte":
      return compare((a, b) => a >= b);
    case "lt":
      return compare((a, b) => a < b);
    case "lte":
      return compare((a, b) => a <= b);
    default:
      return true;
  }
}

function groupMatches(group: FilterGroup, row: LoadedRow, database: LoadedDatabase, context: QueryContext): boolean {
  if (group.rules.length === 0) return true;
  const check = (rule: FilterRule | FilterGroup) => ("rules" in rule ? groupMatches(rule, row, database, context) : ruleMatches(rule, row, database, context));
  return group.op === "or" ? group.rules.some(check) : group.rules.every(check);
}

function sortRows(rows: LoadedRow[], sort: NonNullable<ViewConfig["sort"]>, database: LoadedDatabase, context: QueryContext): LoadedRow[] {
  const rules = sort.flatMap((rule) => {
    const property = database.properties.get(rule.propertyId);
    return property ? [{ property, sign: rule.direction === "descending" ? -1 : 1 }] : [];
  });
  const key = (row: LoadedRow, property: Property): string | number | null => {
    const value = context.comparable(row, property);
    if (OPTION_TYPES.has(property.type)) {
      const first = Array.isArray(value) ? value[0] : value;
      const index = property.config.options?.findIndex((option) => option.id === first) ?? -1;
      return index === -1 ? null : index;
    }
    if (value === null || value === "" || (Array.isArray(value) && value.length === 0)) return null;
    if (typeof value === "string" && (property.type === "date" || property.type === "created_time" || property.type === "last_edited_time")) return instant(value);
    if (typeof value === "boolean") return value ? 1 : 0;
    if (Array.isArray(value)) return value.join(", ").toLowerCase();
    return typeof value === "string" ? value.toLowerCase() : value;
  };
  const keyed = rows.map((row) => ({ row, keys: rules.map((rule) => key(row, rule.property)) }));
  keyed.sort((a, b) => {
    for (const [index, rule] of rules.entries()) {
      const left = a.keys[index]!;
      const right = b.keys[index]!;
      // Empty values go last in both directions, so reversing a sort doesn't bury the real ones.
      if (left === null || right === null) {
        if (left === right) continue;
        return left === null ? 1 : -1;
      }
      const order = typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
      if (order !== 0) return order * rule.sign;
    }
    return a.row.page.position - b.row.page.position;
  });
  return keyed.map((entry) => entry.row);
}

function toResult(row: LoadedRow, database: LoadedDatabase, context: QueryContext): RowResult {
  const computed: Record<string, Computed> = {};
  for (const property of database.properties.values()) {
    if (COMPUTED.has(property.type)) computed[property.id] = context.result(row, property);
  }
  return {
    id: row.page.id,
    title: row.page.title,
    icon: row.page.icon,
    cover: row.page.cover ?? row.firstImage,
    position: row.page.position,
    created_at: row.page.created_at,
    updated_at: row.page.updated_at,
    cells: Object.fromEntries(row.cells),
    computed,
  };
}

function collectReferences(db: Db, rows: RowResult[], database: LoadedDatabase): Record<string, PageReference> {
  const ids = new Set<string>();
  for (const property of database.properties.values()) {
    if (property.type !== "relation") continue;
    for (const row of rows) {
      for (const id of (row.cells[property.id] as string[] | undefined) ?? []) ids.add(id);
    }
  }
  const references: Record<string, PageReference> = {};
  const lookup = db.prepare("SELECT title, icon, trashed_at FROM page WHERE id = ?");
  for (const id of ids) {
    const found = lookup.get(id) as { title: string; icon: string | null; trashed_at: number | null } | undefined;
    // Kept rather than dropped: the target may be trashed for now, or not imported yet.
    references[id] = found ? { title: found.title, icon: found.icon, available: found.trashed_at === null } : { title: "", icon: null, available: false };
  }
  return references;
}

// With no view named, every row comes back: a relation picker has to be able to find a row that no view shows.
export function queryDatabase(db: Db, databaseId: string, viewId?: string): QueryResult {
  const { id } = requireDatabase(db, databaseId);
  const view = viewId ? getView(db, viewId) : undefined;
  if (view && view.database_id !== id) throw new DatabaseError("That view belongs to another database");
  const context = new QueryContext(db);
  const database = context.load(id);
  let rows = [...database.rows.values()];
  if (view?.config.filter) rows = rows.filter((row) => groupMatches(view.config.filter!, row, database, context));
  if (view?.config.sort?.length) rows = sortRows(rows, view.config.sort, database, context);
  const results = rows.map((row) => toResult(row, database, context));
  return { rows: results, references: collectReferences(db, results, database) };
}

export function getRow(db: Db, pageId: string): { row: RowResult; references: Record<string, PageReference>; databaseId: string } {
  const page = requireRow(db, pageId);
  const context = new QueryContext(db);
  const database = context.load(page.database_id);
  const loaded = database.rows.get(pageId);
  if (!loaded) throw new DatabaseError("Row not found", 404);
  const row = toResult(loaded, database, context);
  return { row, references: collectReferences(db, [row], database), databaseId: page.database_id };
}

export interface RowUse {
  id: string;
  title: string;
  table: string;
  column: string;
}

// Which rows link to this one through a relation. Cards and links in page text are the separate list of backlinks.
export function rowUsedIn(db: Db, pageId: string): RowUse[] {
  return db
    .prepare(
      `SELECT g.id, g.title, t.title AS "table", p.name AS "column"
       FROM cell c
       JOIN property p ON p.id = c.property_id AND p.type = 'relation'
       JOIN page g ON g.id = c.page_id AND g.trashed_at IS NULL
       JOIN page t ON t.id = p.database_id
       WHERE EXISTS (SELECT 1 FROM json_each(c.value) WHERE json_each.value = ?)
       ORDER BY t.title, g.title`,
    )
    .all(pageId) as RowUse[];
}

const MAX_DUPLICATE_PAGES = 2000;
const swap = (ids: Map<string, string>, id: string) => ids.get(id) ?? id;

// Only fields that hold ids change, because a select option's id could match a copied page's by coincidence.
function copyPropertyConfig(property: Property, ids: Map<string, string>): PropertyConfig {
  const config = { ...property.config };
  if (config.databaseId) config.databaseId = swap(ids, config.databaseId);
  if (config.relationPropertyId) config.relationPropertyId = swap(ids, config.relationPropertyId);
  if (config.targetPropertyId) config.targetPropertyId = swap(ids, config.targetPropertyId);
  // The far side of a two-way relation may be outside the copy, and copying must not add a column to that database.
  if (config.syncedPropertyId) config.syncedPropertyId = ids.get(config.syncedPropertyId) ?? null;
  return config;
}

function copyFilter(group: FilterGroup, ids: Map<string, string>, relations: Set<string>): FilterGroup {
  return {
    ...group,
    rules: group.rules.map((rule) => {
      if ("rules" in rule) return copyFilter(rule, ids, relations);
      const copyValue = (value: unknown) => (typeof value === "string" ? swap(ids, value) : value);
      const value = !relations.has(rule.propertyId) ? rule.value : Array.isArray(rule.value) ? rule.value.map(copyValue) : copyValue(rule.value);
      return { ...rule, propertyId: swap(ids, rule.propertyId), value };
    }),
  };
}

function copyKeys<T>(record: Record<string, T>, ids: Map<string, string>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [swap(ids, key), value]));
}

function copyViewConfig(config: ViewConfig, ids: Map<string, string>, relations: Set<string>): ViewConfig {
  const next = { ...config };
  if (config.filter) next.filter = copyFilter(config.filter, ids, relations);
  if (config.sort) next.sort = config.sort.map((rule) => ({ ...rule, propertyId: swap(ids, rule.propertyId) }));
  if (config.groupBy) next.groupBy = swap(ids, config.groupBy);
  if (config.dateProperty) next.dateProperty = swap(ids, config.dateProperty);
  if (config.visibleProperties) next.visibleProperties = config.visibleProperties.map((id) => swap(ids, id));
  if (config.widths) next.widths = copyKeys(config.widths, ids);
  if (config.footer) next.footer = copyKeys(config.footer, ids);
  return next;
}

// Cards and inline links to pages inside the copy point at their copies, so opening one stays inside it.
function copyBodyLinks(node: Y.XmlFragment | Y.XmlElement | Y.XmlText, ids: Map<string, string>): void {
  if (node instanceof Y.XmlText) {
    let index = 0;
    for (const op of node.toDelta() as { insert?: unknown; attributes?: { link?: { href?: unknown } } }[]) {
      const length = typeof op.insert === "string" ? op.insert.length : 1;
      const href = op.attributes?.link?.href;
      const target = internalLinkTarget(href);
      const copy = target ? ids.get(target) : undefined;
      if (copy) node.format(index, length, { link: { ...op.attributes!.link, href: `/p/${copy}` } });
      index += length;
    }
    return;
  }
  if (node instanceof Y.XmlElement) {
    const target = node.getAttribute("pageId");
    const copy = typeof target === "string" ? ids.get(target) : undefined;
    if (copy) {
      node.setAttribute("pageId", copy);
      const viewId = node.getAttribute("viewId");
      if (typeof viewId === "string") node.setAttribute("viewId", swap(ids, viewId));
    }
  }
  for (const child of node.toArray()) copyBodyLinks(child as Y.XmlElement | Y.XmlText, ids);
}

interface DuplicateOptions {
  // A page open in an editor can be ahead of what's stored, and the copy should match what's on screen.
  openDocument?: (pageId: string) => Y.Doc | undefined;
  maxPages?: number;
}

// Copies a page with everything live inside it, so the copy works on its own. Nothing outside the copy changes,
// except that a copied row joins its database and shows up on the far side of its two-way relations, as any new row would.
export function duplicatePage(db: Db, id: string, options: DuplicateOptions = {}): Page {
  const source = getPage(db, id);
  if (!source || source.trashed_at) throw new DatabaseError("Page not found", 404);
  const { openDocument, maxPages = MAX_DUPLICATE_PAGES } = options;
  return db.transaction(() => {
    const tree = db
      .prepare(
        `WITH RECURSIVE tree(id, depth) AS (
           SELECT id, 0 FROM page WHERE id = ?
           UNION ALL SELECT p.id, tree.depth + 1 FROM page p JOIN tree ON p.parent_id = tree.id WHERE p.trashed_at IS NULL
         ) SELECT id FROM tree ORDER BY depth`,
      )
      .all(id) as { id: string }[];
    // Copying runs in one go, so a huge section would stop every open page from saving while it did.
    if (tree.length > maxPages) throw new DatabaseError(`That's ${tree.length.toLocaleString()} pages, and the limit for one copy is ${maxPages.toLocaleString()}. Try a smaller section.`, 413);
    const ids = new Map(tree.map((page) => [page.id, randomUUID()]));
    const pages = tree.map((page) => getPage(db, page.id)!);
    const databases = pages.filter((page) => page.is_database);
    const copiedProperties = new Map<string, Property[]>(databases.map((database) => [database.id, listProperties(db, database.id)]));
    const relations = new Set<string>();
    for (const properties of copiedProperties.values()) {
      for (const property of properties) {
        ids.set(property.id, randomUUID());
        if (property.type === "relation") relations.add(property.id);
      }
    }
    const views = databases.flatMap((database) => listViews(db, database.id));
    for (const view of views) ids.set(view.id, randomUUID());

    for (const page of pages) {
      const isRoot = page.id === id;
      const databaseId = page.database_id ? swap(ids, page.database_id) : null;
      const parentId = isRoot ? page.parent_id : swap(ids, page.parent_id!);
      createPage(db, { id: ids.get(page.id)!, parent_id: parentId, title: isRoot && page.title ? `${page.title} (copy)` : page.title, icon: page.icon, is_database: page.is_database === 1, database_id: databaseId });
      db.prepare("UPDATE page SET cover = ?, linked_database_id = ?, position = ? WHERE id = ?").run(
        page.cover,
        page.linked_database_id ? swap(ids, page.linked_database_id) : null,
        page.position,
        ids.get(page.id)!,
      );
    }
    const following = db
      .prepare("SELECT MIN(position) AS next FROM page WHERE parent_id IS ? AND position > ? AND id != ?")
      .get(source.parent_id, source.position, ids.get(id)!) as { next: number | null };
    db.prepare("UPDATE page SET position = ? WHERE id = ?").run(following.next === null ? source.position + 1 : (source.position + following.next) / 2, ids.get(id)!);

    const addProperty = db.prepare("INSERT INTO property (id, database_id, name, type, config, position) VALUES (?, ?, ?, ?, ?, ?)");
    for (const [databaseId, properties] of copiedProperties) {
      for (const property of properties) {
        addProperty.run(ids.get(property.id)!, ids.get(databaseId)!, property.name, property.type, JSON.stringify(copyPropertyConfig(property, ids)), property.position);
      }
    }
    const addView = db.prepare("INSERT INTO view (id, database_id, name, type, config, position) VALUES (?, ?, ?, ?, ?, ?)");
    for (const view of views) {
      addView.run(ids.get(view.id)!, ids.get(view.database_id)!, view.name, view.type, JSON.stringify(copyViewConfig(view.config, ids, relations)), view.position);
    }

    const cellsOf = db.prepare("SELECT property_id, value FROM cell WHERE page_id = ?");
    for (const page of pages) {
      if (!page.database_id) continue;
      const copy = ids.get(page.id)!;
      const staysInDatabase = !ids.has(page.database_id);
      for (const { property_id, value } of cellsOf.all(page.id) as { property_id: string; value: string }[]) {
        const property = getProperty(db, property_id);
        const parsed: unknown = JSON.parse(value);
        if (property.type === "auto_increment_id" && staysInDatabase) continue;
        if (property.type !== "relation") {
          writeCell(db, copy, swap(ids, property_id), parsed);
          continue;
        }
        const targets = parsed as string[];
        writeCell(db, copy, swap(ids, property_id), targets.map((target) => swap(ids, target)));
        // An imported relation can point at a row that was never imported, so this keeps those links as they are.
        const inverse = property.config.syncedPropertyId;
        if (!staysInDatabase || !inverse || !db.prepare("SELECT 1 FROM property WHERE id = ?").get(inverse)) continue;
        for (const target of new Set(targets)) {
          // A row linked to itself now links to its copy, whose own far side is written when its cells are copied.
          if (ids.has(target) || !getPage(db, target)) continue;
          const existing = readIds(db, target, inverse);
          if (!existing.includes(copy)) writeCell(db, target, inverse, [...existing, copy]);
        }
      }
      if (staysInDatabase) {
        for (const property of listProperties(db, page.database_id)) {
          if (property.type !== "auto_increment_id") continue;
          const { top } = db.prepare("SELECT COALESCE(MAX(CAST(value AS INTEGER)), 0) AS top FROM cell WHERE property_id = ?").get(property.id) as { top: number };
          writeCell(db, copy, property.id, top + 1);
        }
      }
      syncFts(db, copy);
    }

    const stateOf = db.prepare("SELECT state FROM page_body WHERE page_id = ?");
    for (const page of pages) {
      const open = openDocument?.(page.id);
      const state = open ? Y.encodeStateAsUpdate(open) : (stateOf.get(page.id) as { state: Buffer } | undefined)?.state;
      if (!state) continue;
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      copyBodyLinks(doc.getXmlFragment(BODY_FIELD), ids);
      storeBody(db, ids.get(page.id)!, doc);
      doc.destroy();
    }
    return getPage(db, ids.get(id)!)!;
  })();
}
