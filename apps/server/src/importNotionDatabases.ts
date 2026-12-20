import type Database from "better-sqlite3";
import type { Db } from "./db.js";
import { parseFormula } from "./formula.js";
import type { FilterGroup, FilterRule, Option, PropertyConfig, PropertyType, ViewConfig, ViewType } from "./databases.js";
import { HOSTED_FILE_PREFIX } from "./notionTranslate.js";
import { syncFts } from "./pages.js";

export type Annotation = [string, unknown?];
export type RichText = [string, Annotation[]?][];

export function parseJson<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

export function plainText(rich: RichText | null | undefined): string {
  return (rich ?? []).map(([text]) => text).join("");
}

export interface DatabaseImportReport {
  databasesConverted: number;
  databasesAlreadyImported: number;
  databasesWithoutDefinition: number;
  databasesWithoutHome: number;
  rowsConverted: number;
  rowsLeftAsPages: number;
  cellsConverted: number;
  viewsConverted: number;
  viewsSkipped: number;
  filterRulesDropped: number;
  formulasConverted: number;
  formulasWithErrors: number;
  rollupsNeedingSetup: number;
  relationsToMissingDatabases: number;
  relationLinksRepaired: number;
  rowsAddedToFinishedDatabases: number;
  linkedPages: number;
  rowsRefreshed: number;
  rowsKeptEdited: number;
  relationsWired: number;
  rollupsWired: number;
  propertiesNotAdded: number;
  databasesIdentityMismatch: number;
}

interface SchemaProperty {
  name?: string;
  type?: string;
  options?: { id: string; value: string; color?: string }[];
  groups?: { id: string; name: string; color?: string; optionIds: string[] }[];
  number_format?: string;
  description?: string;
  collection_id?: string;
  collection_pointer?: { id?: string };
  property?: string;
  relation_property?: string;
  target_property?: string;
  aggregation?: string;
  formula2?: { code?: RichText };
}

type Schema = Record<string, SchemaProperty>;

interface SourceReference {
  id: string;
  type: string;
  collection: string;
}

interface SourceRow {
  id: string;
  properties: string | null;
  created_time: number | null;
  last_edited_time: number | null;
  created_by_id: string | null;
  last_edited_by_id: string | null;
}

interface MappedProperty {
  id: string;
  sourceKey: string;
  name: string;
  type: PropertyType;
  config: PropertyConfig;
}

interface DatabaseSource {
  collection: string;
  schema: Schema;
  home: string;
  linked: string[];
}

const TYPE_MAP: Record<string, PropertyType> = {
  title: "title",
  text: "text",
  number: "number",
  select: "select",
  status: "status",
  multi_select: "multi_select",
  date: "date",
  checkbox: "checkbox",
  url: "url",
  email: "email",
  phone_number: "phone",
  person: "person",
  file: "file",
  relation: "relation",
  rollup: "rollup",
  formula: "formula",
  location: "location",
  place: "location",
  created_time: "created_time",
  last_edited_time: "last_edited_time",
  last_visited_time: "last_edited_time",
  created_by: "created_by",
  last_edited_by: "last_edited_by",
  auto_increment_id: "auto_increment_id",
};

const COMPUTED_TYPES = new Set<PropertyType>(["title", "formula", "rollup", "created_time", "last_edited_time"]);
const VIEW_TYPES = new Set<string>(["table", "board", "list", "gallery", "calendar", "timeline"]);

const FILTER_OPERATORS: Record<string, string> = {
  enum_is: "is",
  enum_is_not: "is_not",
  enum_contains: "contains",
  enum_does_not_contain: "not_contains",
  string_is: "is",
  string_is_not: "is_not",
  string_contains: "contains",
  string_does_not_contain: "not_contains",
  string_starts_with: "starts_with",
  string_ends_with: "ends_with",
  number_equals: "is",
  number_does_not_equal: "is_not",
  number_greater_than: "gt",
  number_less_than: "lt",
  number_greater_than_or_equal_to: "gte",
  number_less_than_or_equal_to: "lte",
  checkbox_is: "is",
  checkbox_is_not: "is_not",
  date_is: "is",
  date_is_before: "lt",
  date_is_after: "gt",
  date_is_on_or_before: "lte",
  date_is_on_or_after: "gte",
  relation_contains: "contains",
  relation_does_not_contain: "not_contains",
  is_empty: "empty",
  is_not_empty: "not_empty",
};

const RELATIVE_DAYS = new Set(["today", "tomorrow", "yesterday", "one_week_ago", "one_week_from_now", "one_month_ago", "one_month_from_now"]);

// A page edited after the import has moved well past the moment it was created.
const IMPORT_SETTLE_MS = 5 * 60 * 1000;

const quoted = (name: string) => `prop("${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}")`;

function dateValue(rich: RichText): { start: string; end?: string } | null {
  for (const [, annotations] of rich) {
    for (const [code, value] of annotations ?? []) {
      if (code !== "d" || !value || typeof value !== "object") continue;
      const date = value as { start_date?: string; start_time?: string; end_date?: string; end_time?: string };
      if (!date.start_date) continue;
      const stamp = (day: string, time?: string) => (time ? `${day}T${time}` : day);
      const result: { start: string; end?: string } = { start: stamp(date.start_date, date.start_time) };
      if (date.end_date) result.end = stamp(date.end_date, date.end_time);
      return result;
    }
  }
  return null;
}

function annotatedIds(rich: RichText, code: string): string[] {
  return rich.flatMap(([, annotations]) => (annotations ?? []).flatMap(([c, value]) => (c === code && typeof value === "string" ? [value] : [])));
}

export interface DatabaseImportOptions {
  // The source is newer than what's here. Maps each existing row to its edit time before this run.
  rowTimes?: Map<string, number>;
  // From the tree repair: the folder it made for each database with no other home. Using only these keeps a
  // page someone made here from turning into a database just because rows ended up beneath it.
  repairFolders?: Map<string, string>;
}

export function importDatabases(db: Db, source: Database.Database, report: DatabaseImportReport, newRows: Set<string>, options: DatabaseImportOptions = {}): void {
  const { rowTimes, repairFolders } = options;
  const users = new Map<string, string>();
  for (const user of source.prepare("SELECT id, name, given_name, family_name FROM notion_user").all() as {
    id: string;
    name: string | null;
    given_name: string | null;
    family_name: string | null;
  }[]) {
    users.set(user.id, user.name || [user.given_name, user.family_name].filter(Boolean).join(" ") || "Unknown person");
  }

  const references = new Map<string, SourceReference[]>();
  for (const block of source
    .prepare("SELECT id, type, collection_id, format FROM block WHERE alive = 1 AND moved_to_trash_time IS NULL AND type IN ('collection_view', 'collection_view_page')")
    .all() as { id: string; type: string; collection_id: string | null; format: string | null }[]) {
    const collection = block.collection_id ?? parseJson<{ collection_pointer?: { id?: string } }>(block.format)?.collection_pointer?.id;
    if (!collection) continue;
    references.set(collection, [...(references.get(collection) ?? []), { id: block.id, type: block.type, collection }]);
  }

  const definitions = new Map<string, Schema>();
  for (const row of source.prepare("SELECT id, schema FROM collection WHERE alive = 1").all() as { id: string; schema: string | null }[]) {
    const schema = parseJson<Schema>(row.schema);
    if (schema && Object.keys(schema).length > 0) definitions.set(row.id, schema);
  }
  report.databasesWithoutDefinition = [...references.keys()].filter((collection) => !definitions.has(collection)).length;

  const rowsOf = source.prepare(
    `SELECT id, properties, created_time, last_edited_time, created_by_id, last_edited_by_id FROM block
     WHERE parent_id = ? AND parent_table = 'collection' AND alive = 1 AND moved_to_trash_time IS NULL`,
  );
  const pageExists = db.prepare("SELECT parent_id, is_database, database_id FROM page WHERE id = ?");
  const known = db.prepare("SELECT page_id, completed_at FROM import_source WHERE source_id = ?");

  // Homes are worked out for every database first, because relations need to name each other's.
  const sources = new Map<string, DatabaseSource>();
  for (const [collection, schema] of definitions) {
    const recorded = known.get(collection) as { page_id: string; completed_at: number | null } | undefined;
    const refs = (references.get(collection) ?? []).filter((ref) => pageExists.get(ref.id));
    let home = recorded?.page_id;
    if (!home) {
      // Rows were imported beneath whichever view claimed them, so the majority of their current
      // parents identifies it. An empty database has no rows to ask, so it prefers a full page.
      const votes = new Map<string, number>();
      for (const row of rowsOf.all(collection) as SourceRow[]) {
        const parent = (pageExists.get(row.id) as { parent_id: string | null } | undefined)?.parent_id;
        if (parent) votes.set(parent, (votes.get(parent) ?? 0) + 1);
      }
      const majority = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      home = refs.find((ref) => ref.id === majority)?.id ?? refs.find((ref) => ref.type === "collection_view_page")?.id ?? refs[0]?.id;
      home ??= repairFolders?.get(collection);
    }
    if (!home) {
      report.databasesWithoutHome += 1;
      continue;
    }
    sources.set(collection, { collection, schema, home, linked: refs.map((ref) => ref.id).filter((id) => id !== home) });
  }

  const propertyId = (home: string, key: string) => `${home}:${key}`;

  const person = (id: string | null) => (id ? [{ id, name: users.get(id) ?? "Unknown person" }] : null);
  const convertValue = (property: MappedProperty, rich: RichText): unknown => {
    const text = plainText(rich);
    const optionId = (name: string) => {
      const options = (property.config.options ??= []);
      let option = options.find((candidate) => candidate.name === name);
      if (!option) {
        // Cells can hold a value that's no longer listed. Adding it keeps the data visible.
        option = { id: name, name };
        options.push(option);
      }
      return option.id;
    };
    switch (property.type) {
      case "text":
      case "email":
      case "phone":
      case "location":
        return text;
      case "url":
        return (rich[0]?.[1]?.find(([code]) => code === "a")?.[1] as string | undefined) ?? text;
      case "number": {
        const number = Number(text.replace(/,/g, ""));
        return text.trim() !== "" && Number.isFinite(number) ? number : null;
      }
      case "checkbox":
        return text === "Yes" ? true : null;
      case "select":
      case "status":
        return text ? optionId(text) : null;
      case "multi_select":
        return text
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
          .map(optionId);
      case "date":
        return dateValue(rich);
      case "person":
        return annotatedIds(rich, "u").map((id) => ({ id, name: users.get(id) ?? "Unknown person" }));
      case "relation":
        return annotatedIds(rich, "p");
      case "file":
        return rich.flatMap(([name, annotations]): { name: string; hash?: string; url?: string }[] => {
          const url = annotations?.find(([code]) => code === "a")?.[1];
          if (typeof url !== "string") return [];
          if (url.startsWith(HOSTED_FILE_PREFIX)) return [{ name, hash: url.slice(HOSTED_FILE_PREFIX.length) }];
          return /^https?:\/\//.test(url) ? [{ name, url }] : [];
        });
      case "auto_increment_id": {
        const number = Number(text);
        return Number.isFinite(number) && text ? number : null;
      }
      default:
        return null;
    }
  };

  const isBlank = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
  const rowCells = (row: SourceRow, mapped: MappedProperty[]): [string, string, string][] => {
    const values = parseJson<Record<string, RichText>>(row.properties) ?? {};
    return mapped.flatMap((property): [string, string, string][] => {
      if (COMPUTED_TYPES.has(property.type)) return [];
      const value =
        property.type === "created_by" ? person(row.created_by_id) : property.type === "last_edited_by" ? person(row.last_edited_by_id) : values[property.sourceKey] ? convertValue(property, values[property.sourceKey]!) : null;
      return isBlank(value) ? [] : [[row.id, property.id, JSON.stringify(value)]];
    });
  };
  const insertCell = db.prepare("INSERT OR REPLACE INTO cell (page_id, property_id, value) VALUES (?, ?, ?)");
  const adoptRow = db.prepare("UPDATE page SET database_id = ?, created_at = COALESCE(?, created_at) WHERE id = ? AND parent_id = ?");
  const adoptEditTime = db.prepare("UPDATE page SET updated_at = ? WHERE id = ? AND updated_at - created_at < ?");
  // The edit time this import left a row with. If it later differs, someone edited the row here.
  const rememberRow = db.prepare("INSERT OR REPLACE INTO import_row_baseline (page_id, updated_at) SELECT id, updated_at FROM page WHERE id = ?");

  // Relation values come from whatever the cache held, so one side can know a link the other
  // lacks. Links are only ever added here, and ids of pages that aren't available are left as they are.
  const repairRelations = (databaseIds: Iterable<string>, onlyPages?: Set<string>) => {
    const readProperties = db.prepare("SELECT id, config FROM property WHERE database_id = ? AND type = 'relation'");
    const relations = new Map<string, PropertyConfig>();
    for (const databaseId of databaseIds) {
      for (const row of readProperties.all(databaseId) as { id: string; config: string }[]) {
        const config = JSON.parse(row.config) as PropertyConfig;
        if (!config.syncedPropertyId) continue;
        relations.set(row.id, config);
        const inverse = db.prepare("SELECT id, config FROM property WHERE id = ?").get(config.syncedPropertyId) as { id: string; config: string } | undefined;
        if (inverse && !onlyPages) relations.set(inverse.id, JSON.parse(inverse.config) as PropertyConfig);
      }
    }
    const cellsOf = db.prepare("SELECT page_id, value FROM cell WHERE property_id = ?");
    const readCell = db.prepare("SELECT value FROM cell WHERE page_id = ? AND property_id = ?");
    const target = db.prepare("SELECT database_id FROM page WHERE id = ?");
    for (const [id, config] of relations) {
      const inverseId = config.syncedPropertyId!;
      if (!db.prepare("SELECT 1 FROM property WHERE id = ?").get(inverseId)) continue;
      for (const cell of cellsOf.all(id) as { page_id: string; value: string }[]) {
        if (onlyPages && !onlyPages.has(cell.page_id)) continue;
        for (const linked of JSON.parse(cell.value) as string[]) {
          if ((target.get(linked) as { database_id: string | null } | undefined)?.database_id !== config.databaseId) continue;
          const existing = readCell.get(linked, inverseId) as { value: string } | undefined;
          const ids = existing ? (JSON.parse(existing.value) as string[]) : [];
          if (ids.includes(cell.page_id)) continue;
          insertCell.run(linked, inverseId, JSON.stringify([...ids, cell.page_id]));
          report.relationLinksRepaired += 1;
        }
      }
    }
  };

  // A finished database is never re-imported, but rows added to it since are new data, so they
  // get their values through the schema as it stands now, including any local changes to it.
  const addNewRows = (item: DatabaseSource): string[] => {
    const added = (rowsOf.all(item.collection) as SourceRow[]).filter((row) => newRows.has(row.id));
    if (added.length === 0) return [];
    const prefix = `${item.home}:`;
    const mapped = (db.prepare("SELECT id, name, type, config FROM property WHERE database_id = ?").all(item.home) as { id: string; name: string; type: PropertyType; config: string }[])
      .filter((property) => property.id.startsWith(prefix))
      .map((property): MappedProperty => ({ id: property.id, sourceKey: property.id.slice(prefix.length), name: property.name, type: property.type, config: JSON.parse(property.config) as PropertyConfig }));
    const updateConfig = db.prepare("UPDATE property SET config = ? WHERE id = ?");
    for (const row of added) {
      if (row.last_edited_time) adoptEditTime.run(row.last_edited_time, row.id, IMPORT_SETTLE_MS);
      // Nothing stops a cell landing on a page outside this database, so adoption has to be seen to work first.
      if (adoptRow.run(item.home, row.created_time, row.id, item.home).changes === 0) {
        report.rowsLeftAsPages += 1;
        continue;
      }
      rememberRow.run(row.id);
      for (const [pageId, id, value] of rowCells(row, mapped)) {
        insertCell.run(pageId, id, value);
        report.cellsConverted += 1;
      }
      report.rowsAddedToFinishedDatabases += 1;
    }
    for (const property of mapped) updateConfig.run(JSON.stringify(property.config), property.id);
    return added.map((row) => row.id);
  };

  // For a source newer than what's here. Only rows Notion changed since they were read take its values, and
  // only if not edited here. Relations only gain links, because a local link edit can change another row's
  // cell without touching that row's edit time. The schema's only changes are gaps being filled.
  const refreshFinished = (item: DatabaseSource, completedAt: number, times: Map<string, number>): string[] => {
    const prefix = `${item.home}:`;
    const properties = (db.prepare("SELECT id, name, type, config FROM property WHERE database_id = ?").all(item.home) as { id: string; name: string; type: PropertyType; config: string }[]).filter((property) => property.id.startsWith(prefix));
    const mapped = properties.map((property): MappedProperty => ({ id: property.id, sourceKey: property.id.slice(prefix.length), name: property.name, type: property.type, config: JSON.parse(property.config) as PropertyConfig }));
    const present = new Set(mapped.map((property) => property.sourceKey));
    report.propertiesNotAdded += Object.keys(item.schema).filter((key) => !present.has(key)).length;

    for (const property of mapped) {
      const def = item.schema[property.sourceKey];
      if (!def) continue;
      // Each setting is filled on its own, so one that's present can't keep a missing one missing.
      const config = property.config;
      if (property.type === "relation") {
        const target = sources.get(def.collection_pointer?.id ?? def.collection_id ?? "");
        if (!target) continue;
        let wired = false;
        if (!config.databaseId) {
          config.databaseId = target.home;
          wired = true;
        }
        if (config.databaseId === target.home && !config.syncedPropertyId && def.property && target.schema[def.property]) {
          config.syncedPropertyId = propertyId(target.home, def.property);
          wired = true;
        }
        if (wired) report.relationsWired += 1;
      }
      if (property.type === "rollup" && def.relation_property) {
        const relation = item.schema[def.relation_property];
        const target = sources.get(relation?.collection_pointer?.id ?? relation?.collection_id ?? "");
        let wired = false;
        if (!config.relationPropertyId && relation) {
          config.relationPropertyId = propertyId(item.home, def.relation_property);
          wired = true;
        }
        if (!config.targetPropertyId && target && def.target_property) {
          config.targetPropertyId = propertyId(target.home, def.target_property);
          wired = true;
        }
        if (!config.aggregation && def.aggregation) {
          config.aggregation = def.aggregation;
          wired = true;
        }
        if (wired) report.rollupsWired += 1;
      }
    }

    // Never advanced by a refresh, because each row keeps its own record of what the import last left there.
    const baselineOf = db.prepare("SELECT updated_at FROM import_row_baseline WHERE page_id = ?");
    const partlyRead = new Set((source.prepare("SELECT page_id, property_key FROM incomplete_property").all() as { page_id: string; property_key: string }[]).map((entry) => `${entry.page_id}|${entry.property_key}`));
    const current = db.prepare("SELECT trashed_at FROM page WHERE id = ? AND database_id = ?");
    const clearCell = db.prepare("DELETE FROM cell WHERE page_id = ? AND property_id = ?");
    const readCell = db.prepare("SELECT value FROM cell WHERE page_id = ? AND property_id = ?");
    const stampRow = db.prepare("UPDATE page SET updated_at = ? WHERE id = ?");
    const refreshable = mapped.filter((property) => item.schema[property.sourceKey] && !COMPUTED_TYPES.has(property.type));
    const relationIds = new Set(refreshable.filter((property) => property.type === "relation").map((property) => property.id));
    const refreshed: string[] = [];
    for (const row of rowsOf.all(item.collection) as SourceRow[]) {
      const lastRead = times.get(row.id);
      const page = current.get(row.id, item.home) as { trashed_at: number | null } | undefined;
      if (lastRead === undefined || !page || page.trashed_at !== null) continue;
      const baseline = baselineOf.get(row.id) as { updated_at: number } | undefined;
      if (baseline ? lastRead !== baseline.updated_at : lastRead > completedAt) {
        report.rowsKeptEdited += 1;
        continue;
      }
      if (row.last_edited_time && row.last_edited_time > lastRead) {
        // A value Notion only partly returned must not replace a complete one already here.
        const complete = refreshable.filter((property) => !partlyRead.has(`${row.id}|${property.sourceKey}`));
        for (const property of complete) {
          if (!relationIds.has(property.id)) clearCell.run(row.id, property.id);
        }
        for (const [pageId, id, value] of rowCells(row, complete)) {
          const existing = relationIds.has(id) ? (readCell.get(pageId, id) as { value: string } | undefined) : undefined;
          insertCell.run(pageId, id, existing ? JSON.stringify([...new Set([...(JSON.parse(existing.value) as string[]), ...(JSON.parse(value) as string[])])]) : value);
        }
        stampRow.run(row.last_edited_time, row.id);
        report.rowsRefreshed += 1;
        refreshed.push(row.id);
      }
      rememberRow.run(row.id);
    }
    const updateConfig = db.prepare("UPDATE property SET config = ? WHERE id = ?");
    for (const property of mapped) updateConfig.run(JSON.stringify(property.config), property.id);

    // A page for this database found only now, such as its original once a repair chose another home, shows it too.
    for (const page of item.linked) {
      if (db.prepare("UPDATE page SET linked_database_id = ? WHERE id = ? AND is_database = 0 AND linked_database_id IS NULL").run(item.home, page).changes === 0) continue;
      db.prepare("INSERT OR REPLACE INTO import_source (source_id, kind, page_id, completed_at) VALUES (?, 'linked', ?, ?)").run(page, page, Date.now());
      report.linkedPages += 1;
    }
    return refreshed;
  };

  const convertOne = (item: DatabaseSource) => {
    const { collection, schema, home, linked } = item;
    const now = Date.now();
    db.prepare("UPDATE page SET is_database = 1 WHERE id = ?").run(home);

    const views = (references.get(collection) ?? []).flatMap((ref) => {
      const hostViews = source
        .prepare("SELECT id, type, name, format, query2 FROM collection_view WHERE parent_id = ? AND alive = 1")
        .all(ref.id) as { id: string; type: string; name: string | null; format: string | null; query2: string | null }[];
      return hostViews.filter((view) => {
        const pointer = parseJson<{ collection_pointer?: { id?: string } }>(view.format)?.collection_pointer?.id;
        return !pointer || pointer === collection;
      });
    });

    // Properties take their order from the first view that lists them, as they appear in Notion.
    const firstFormat = views.map((view) => parseJson<Record<string, { property: string }[]>>(view.format)).find((format) => format?.[`${views[0]!.type}_properties`]);
    const listed = (firstFormat?.[`${views[0]?.type}_properties`] ?? []).map((entry) => entry.property);
    const keys = Object.keys(schema).sort((a, b) => {
      const rank = (key: string) => {
        if (schema[key]!.type === "title") return -1;
        const index = listed.indexOf(key);
        return index === -1 ? listed.length : index;
      };
      return rank(a) - rank(b);
    });

    const taken = new Set<string>();
    const nameOf = new Map<string, string>();
    for (const key of keys) {
      const wanted = schema[key]!.name?.trim() || "Property";
      let name = wanted;
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wanted} ${n}`;
      taken.add(name.toLowerCase());
      nameOf.set(key, name);
    }

    const mapped: MappedProperty[] = keys.map((key) => {
      const def = schema[key]!;
      const type = TYPE_MAP[def.type ?? ""] ?? "text";
      const config: PropertyConfig = {};
      if (def.description) config.description = def.description;
      if (def.options) config.options = def.options.map((option): Option => ({ id: option.id, name: option.value, color: option.color }));
      if (def.groups) config.groups = def.groups;
      if (def.number_format) config.numberFormat = def.number_format;
      if (type === "relation") {
        const targetCollection = def.collection_pointer?.id ?? def.collection_id;
        const target = targetCollection ? sources.get(targetCollection) : undefined;
        if (target) {
          config.databaseId = target.home;
          config.syncedPropertyId = def.property && target.schema[def.property] ? propertyId(target.home, def.property) : null;
        } else {
          report.relationsToMissingDatabases += 1;
        }
      }
      if (type === "rollup") {
        const relation = def.relation_property ? schema[def.relation_property] : undefined;
        const targetCollection = relation?.collection_pointer?.id ?? relation?.collection_id;
        const target = targetCollection ? sources.get(targetCollection) : undefined;
        if (relation && target && def.target_property) {
          config.relationPropertyId = propertyId(home, def.relation_property!);
          config.targetPropertyId = propertyId(target.home, def.target_property);
          config.aggregation = def.aggregation ?? "show_original";
        } else {
          report.rollupsNeedingSetup += 1;
        }
      }
      if (type === "formula") {
        const expression = (def.formula2?.code ?? [])
          .map(([text, annotations]) => {
            const reference = annotations?.find(([code]) => code === "fpp")?.[1] as { property?: string; name?: string } | undefined;
            if (!reference) return text;
            return quoted((reference.property && nameOf.get(reference.property)) || reference.name || text);
          })
          .join("");
        config.expression = expression;
        try {
          parseFormula(expression);
          report.formulasConverted += 1;
        } catch {
          // Kept as written, so the cell shows the error and the original can still be fixed by hand.
          report.formulasWithErrors += 1;
        }
      }
      return { id: propertyId(home, key), sourceKey: key, name: nameOf.get(key)!, type, config };
    });

    // Rows are adopted before cells go in, so every cell lands on a row of this database.
    const rows = rowsOf.all(collection) as SourceRow[];
    const adopted: SourceRow[] = [];
    for (const row of rows) {
      const current = pageExists.get(row.id) as { parent_id: string | null } | undefined;
      if (current?.parent_id !== home) {
        report.rowsLeftAsPages += 1;
        continue;
      }
      // In this order: the check needs the time the row was imported, which adopting overwrites.
      // A repair only tidies what's already here, so it leaves edit times as they are.
      if (row.last_edited_time && !repairFolders) adoptEditTime.run(row.last_edited_time, row.id, IMPORT_SETTLE_MS);
      adoptRow.run(home, row.created_time, row.id, home);
      adopted.push(row);
      report.rowsConverted += 1;
    }

    const pendingCells = adopted.flatMap((row) => rowCells(row, mapped));

    // Values are worked out first because they can add options missing from the definition,
    // while the rows themselves need their properties to exist before they can be written.
    const insertProperty = db.prepare("INSERT INTO property (id, database_id, name, type, config, position) VALUES (?, ?, ?, ?, ?, ?)");
    mapped.forEach((property, index) => insertProperty.run(property.id, home, property.name, property.type, JSON.stringify(property.config), index + 1));
    for (const [pageId, id, value] of pendingCells) insertCell.run(pageId, id, value);
    report.cellsConverted += pendingCells.length;

    const propertyByKey = new Map(mapped.map((property) => [property.sourceKey, property]));
    let viewPosition = 1;
    for (const view of views) {
      if (!VIEW_TYPES.has(view.type)) {
        report.viewsSkipped += 1;
        continue;
      }
      const config = convertView(view.type as ViewType, parseJson(view.format) ?? {}, parseJson(view.query2) ?? {}, propertyByKey, home, propertyId, report);
      db.prepare("INSERT INTO view (id, database_id, name, type, config, position) VALUES (?, ?, ?, ?, ?, ?)").run(
        view.id,
        home,
        view.name?.trim() || view.type[0]!.toUpperCase() + view.type.slice(1),
        view.type,
        JSON.stringify(config),
        viewPosition++,
      );
      report.viewsConverted += 1;
    }
    if (viewPosition === 1) {
      db.prepare("INSERT INTO view (id, database_id, name, type, config, position) VALUES (?, ?, 'Table', 'table', '{}', 1)").run(`${home}:default-view`, home);
    }

    for (const page of linked) {
      db.prepare("UPDATE page SET linked_database_id = ? WHERE id = ? AND is_database = 0").run(home, page);
      db.prepare("INSERT OR REPLACE INTO import_source (source_id, kind, page_id, completed_at) VALUES (?, 'linked', ?, ?)").run(page, page, now);
      report.linkedPages += 1;
    }
    db.prepare("INSERT OR REPLACE INTO import_source (source_id, kind, page_id, completed_at) VALUES (?, 'collection', ?, ?)").run(collection, home, now);
    report.databasesConverted += 1;
  };

  const converted: string[] = [];
  const addedRows = new Set<string>();
  const addedTo: string[] = [];
  for (const item of sources.values()) {
    const recorded = known.get(item.collection) as { completed_at: number | null } | undefined;
    if (recorded?.completed_at) {
      report.databasesAlreadyImported += 1;
      const added = db.transaction(addNewRows)(item);
      const refreshed = rowTimes ? db.transaction(refreshFinished)(item, recorded.completed_at, rowTimes) : [];
      if (added.length > 0 || refreshed.length > 0) addedTo.push(item.home);
      for (const id of [...added, ...refreshed]) addedRows.add(id);
      continue;
    }
    // A page already holding a database that isn't this source's means the two sides don't share ids.
    // Converting would collide with what's there, so it's counted for a person to look at.
    if ((pageExists.get(item.home) as { is_database: number } | undefined)?.is_database === 1) {
      report.databasesIdentityMismatch += 1;
      continue;
    }
    // A failure leaves this database untouched and unmarked, ready for the next run.
    db.transaction(convertOne)(item);
    converted.push(item.home);
  }
  db.transaction(() => {
    repairRelations(converted);
    if (addedRows.size > 0) repairRelations(addedTo, addedRows);
    // Search holds what's in cells and everything above writes them directly, so it catches up here.
    const rowsOf = db.prepare("SELECT id FROM page WHERE database_id = ?");
    for (const home of [...converted, ...addedTo]) {
      for (const { id } of rowsOf.all(home) as { id: string }[]) syncFts(db, id);
    }
  })();
}

function convertView(
  type: ViewType,
  format: Record<string, unknown>,
  query: Record<string, unknown>,
  properties: Map<string, MappedProperty>,
  home: string,
  propertyId: (home: string, key: string) => string,
  report: DatabaseImportReport,
): ViewConfig {
  const config: ViewConfig = {};
  const idOf = (key: unknown) => (typeof key === "string" && properties.has(key) ? propertyId(home, key) : null);

  const listed = format[`${type}_properties`] as { property: string; visible?: boolean; width?: number }[] | undefined;
  if (listed) {
    config.visibleProperties = listed.filter((entry) => entry.visible !== false).flatMap((entry) => idOf(entry.property) ?? []);
    const widths = listed.flatMap((entry) => {
      const id = idOf(entry.property);
      return id && entry.width ? [[id, entry.width] as const] : [];
    });
    if (widths.length) config.widths = Object.fromEntries(widths);
  }

  const sort = (query.sort as { property: string; direction?: string }[] | undefined)?.flatMap((rule) => {
    const id = idOf(rule.property);
    return id ? [{ propertyId: id, direction: rule.direction === "descending" ? ("descending" as const) : ("ascending" as const) }] : [];
  });
  if (sort?.length) config.sort = sort;

  const groupKey = (format.board_columns_by as { property?: string } | undefined)?.property ?? query.group_by ?? (format.collection_group_by as { property?: string } | undefined)?.property;
  const groupBy = idOf(groupKey);
  if (groupBy) config.groupBy = groupBy;

  const dateProperty = idOf(type === "calendar" ? query.calendar_by : type === "timeline" ? query.timeline_by : undefined);
  if (dateProperty) config.dateProperty = dateProperty;

  const footer = (query.aggregations as { property: string; aggregator: string }[] | undefined)?.flatMap((entry) => {
    const id = idOf(entry.property);
    return id ? [[id, entry.aggregator] as const] : [];
  });
  if (footer?.length) config.footer = Object.fromEntries(footer);

  if (query.filter) {
    const filter = convertFilter(query.filter, properties, home, propertyId, report);
    if (filter && "rules" in filter && filter.rules.length) config.filter = filter;
    else if (filter && !("rules" in filter)) config.filter = { op: "and", rules: [filter] };
  }
  return config;
}

// A rule that can't be converted is dropped and counted. That shows more rows rather than hiding any.
function convertFilter(
  node: unknown,
  properties: Map<string, MappedProperty>,
  home: string,
  propertyId: (home: string, key: string) => string,
  report: DatabaseImportReport,
): FilterGroup | FilterRule | null {
  if (!node || typeof node !== "object") return null;
  const candidate = node as { operator?: string; filters?: unknown[]; property?: string; filter?: { operator?: string; value?: unknown } };
  if (candidate.filters) {
    const children = candidate.filters.map((child) => convertFilter(child, properties, home, propertyId, report));
    const op = candidate.operator === "or" ? "or" : "and";
    // Dropping a branch of "A or B" would hide B's rows. Dropping the whole group can only show more.
    if (op === "or" && children.some((child) => child === null || ("rules" in child && child.rules.length === 0))) {
      report.filterRulesDropped += children.filter(Boolean).length;
      return null;
    }
    return { op, rules: children.flatMap((child) => child ?? []) };
  }
  const property = candidate.property ? properties.get(candidate.property) : undefined;
  const operator = candidate.filter?.operator ? FILTER_OPERATORS[candidate.filter.operator] : undefined;
  if (!property || !operator) {
    report.filterRulesDropped += 1;
    return null;
  }
  const rule: FilterRule = { propertyId: propertyId(home, property.sourceKey), operator };
  if (operator === "empty" || operator === "not_empty") return rule;

  const single = (entry: unknown): unknown => {
    const wrapped = entry as { type?: string; value?: unknown };
    if (wrapped?.type === "relative") return RELATIVE_DAYS.has(wrapped.value as string) ? wrapped.value : undefined;
    const raw = wrapped?.type === "exact" ? wrapped.value : entry;
    if (property.type === "select" || property.type === "status" || property.type === "multi_select") {
      return property.config.options?.find((option) => option.name === raw)?.id ?? raw;
    }
    if (property.type === "checkbox") return raw === true || raw === "Yes";
    if (property.type === "number") return Number(raw);
    if (property.type === "date") return (raw as { start_date?: string })?.start_date;
    if (property.type === "relation") return (raw as { id?: string })?.id;
    if (property.type === "person") return undefined;
    return raw;
  };
  const value = candidate.filter?.value;
  const converted = Array.isArray(value) ? value.map(single) : single(value);
  if (converted === undefined || (Array.isArray(converted) && converted.some((entry) => entry === undefined))) {
    report.filterRulesDropped += 1;
    return null;
  }
  rule.value = converted;
  return rule;
}
