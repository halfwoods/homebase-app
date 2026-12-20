import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { Annotation, RichText } from "./importNotionDatabases.js";

export const HOSTED_FILE_PREFIX = "/hb/api/files/";

type Json = Record<string, unknown>;

interface HostedFile {
  hash: string;
  name: string;
  mime: string;
  size: number;
}

export interface TranslateReport {
  pages: number;
  blocks: number;
  collections: number;
  views: number;
  users: number;
  hostedFiles: number;
  incompletePages: number;
  unsupportedBlocks: Record<string, number>;
  unsupportedProperties: Record<string, number>;
  filterRulesDropped: number;
  sortsDropped: number;
}

const BLOCK_TYPES: Record<string, string> = {
  paragraph: "text",
  heading_1: "header",
  heading_2: "sub_header",
  heading_3: "sub_sub_header",
  heading_4: "sub_sub_header",
  bulleted_list_item: "bulleted_list",
  numbered_list_item: "numbered_list",
  to_do: "to_do",
  toggle: "toggle",
  quote: "quote",
  code: "code",
  divider: "divider",
  callout: "callout",
  column_list: "column_list",
  column: "column",
  table: "table",
  table_row: "table_row",
  synced_block: "transclusion_container",
  // Tabs and meeting notes have no equivalent yet, so their contents stay in place without the wrapper.
  tab: "transclusion_container",
  meeting_notes: "transclusion_container",
  template: "text",
  equation: "text",
  table_of_contents: "table_of_contents",
  breadcrumb: "breadcrumb",
  image: "image",
  video: "video",
  file: "file",
  pdf: "pdf",
  audio: "audio",
  embed: "embed",
  bookmark: "bookmark",
  link_preview: "bookmark",
  link_to_page: "page_link",
};

const PROPERTY_TYPES: Record<string, string> = {
  title: "title",
  rich_text: "text",
  number: "number",
  select: "select",
  status: "status",
  multi_select: "multi_select",
  date: "date",
  checkbox: "checkbox",
  url: "url",
  email: "email",
  phone_number: "phone_number",
  people: "person",
  files: "file",
  relation: "relation",
  rollup: "rollup",
  formula: "formula",
  place: "place",
  location: "location",
  created_time: "created_time",
  last_edited_time: "last_edited_time",
  last_visited_time: "last_visited_time",
  created_by: "created_by",
  last_edited_by: "last_edited_by",
  unique_id: "auto_increment_id",
};

// Only the names that differ. Showing unique values has no equivalent, and showing them all is closest.
const ROLLUP_FUNCTIONS: Record<string, string> = { earliest_date: "earliest", latest_date: "latest", date_range: "range", show_unique: "show_original" };

const TEXT_FILTERS: Record<string, string> = {
  equals: "string_is",
  does_not_equal: "string_is_not",
  contains: "string_contains",
  does_not_contain: "string_does_not_contain",
  starts_with: "string_starts_with",
  ends_with: "string_ends_with",
};
const FILTERS_BY_TYPE: Record<string, Record<string, string>> = {
  title: TEXT_FILTERS,
  rich_text: TEXT_FILTERS,
  url: TEXT_FILTERS,
  email: TEXT_FILTERS,
  phone_number: TEXT_FILTERS,
  number: {
    equals: "number_equals",
    does_not_equal: "number_does_not_equal",
    greater_than: "number_greater_than",
    less_than: "number_less_than",
    greater_than_or_equal_to: "number_greater_than_or_equal_to",
    less_than_or_equal_to: "number_less_than_or_equal_to",
  },
  select: { equals: "enum_is", does_not_equal: "enum_is_not" },
  status: { equals: "enum_is", does_not_equal: "enum_is_not" },
  multi_select: { contains: "enum_contains", does_not_contain: "enum_does_not_contain" },
  checkbox: { equals: "checkbox_is", does_not_equal: "checkbox_is_not" },
  date: { equals: "date_is", before: "date_is_before", after: "date_is_after", on_or_before: "date_is_on_or_before", on_or_after: "date_is_on_or_after" },
  relation: { contains: "relation_contains", does_not_contain: "relation_does_not_contain" },
};
const RELATIVE_DATES = new Set(["today", "tomorrow", "yesterday", "one_week_ago", "one_week_from_now", "one_month_ago", "one_month_from_now"]);
const NOTION_PAGE_LINK = /^https:\/\/(?:www\.|app\.)?notion\.(?:so|com)\/(?:[^?#]*?)([0-9a-f]{32})(?:[?#].*)?$/;

export const propertyKey = (id: unknown) => decodeURIComponent(String(id));
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const millis = (value: unknown) => (typeof value === "string" ? Date.parse(value) : null);
const dashed = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;

function dateAnnotation(date: Json): Annotation {
  const part = (stamp: unknown) => {
    const [day, time] = String(stamp).split("T");
    return { day, time };
  };
  const start = part(date.start);
  const value: Json = { start_date: start.day };
  if (start.time) value.start_time = start.time;
  if (date.end) {
    const end = part(date.end);
    value.end_date = end.day;
    if (end.time) value.end_time = end.time;
  }
  return ["d", value];
}

// Writes a SQLite file with the tables the desktop app's cache has, so one importer reads both.
export function translateNotionCache(cacheDir: string, outPath: string): TranslateReport {
  const raw = new Database(join(cacheDir, "notion-api.db"), { readonly: true, fileMustExist: true });
  const out = new Database(outPath);
  const report: TranslateReport = { pages: 0, blocks: 0, collections: 0, views: 0, users: 0, hostedFiles: 0, incompletePages: 0, unsupportedBlocks: {}, unsupportedProperties: {}, filterRulesDropped: 0, sortsDropped: 0 };

  out.exec(`
    DROP TABLE IF EXISTS block; DROP TABLE IF EXISTS collection; DROP TABLE IF EXISTS collection_view; DROP TABLE IF EXISTS notion_user; DROP TABLE IF EXISTS hosted_file; DROP TABLE IF EXISTS incomplete_page; DROP TABLE IF EXISTS incomplete_property;
    CREATE TABLE incomplete_page (id TEXT PRIMARY KEY);
    CREATE TABLE incomplete_property (page_id TEXT, property_key TEXT, PRIMARY KEY (page_id, property_key));
    CREATE TABLE block (id TEXT PRIMARY KEY, type TEXT, properties TEXT, content TEXT, format TEXT, collection_id TEXT, parent_id TEXT, parent_table TEXT, alive INTEGER, moved_to_trash_time INTEGER, created_time INTEGER, last_edited_time INTEGER, created_by_id TEXT, last_edited_by_id TEXT);
    CREATE INDEX block_parent ON block (parent_id, parent_table);
    CREATE TABLE collection (id TEXT PRIMARY KEY, name TEXT, schema TEXT, alive INTEGER);
    CREATE TABLE collection_view (id TEXT PRIMARY KEY, type TEXT, name TEXT, format TEXT, query2 TEXT, parent_id TEXT, alive INTEGER);
    CREATE TABLE notion_user (id TEXT PRIMARY KEY, name TEXT, given_name TEXT, family_name TEXT);
    CREATE TABLE hosted_file (hash TEXT PRIMARY KEY, name TEXT, mime TEXT, size INTEGER);
  `);

  const objects = (kind: string) => (raw.prepare("SELECT id, json FROM object WHERE kind = ?").all(kind) as { id: string; json: string }[]).map((row) => ({ id: row.id, value: JSON.parse(row.json) as Json }));
  const pages = objects("page");
  const pageIds = new Set(pages.map((page) => page.id));
  const sources = new Map(objects("data_source").map((source) => [source.id, source.value]));
  const databases = new Map(objects("database").map((database) => [database.id, database.value]));
  const views = objects("view");

  const hosted = new Map<string, HostedFile>();
  const fileAt = raw.prepare("SELECT b.hash, b.name, b.mime, b.size FROM file_use u JOIN blob b ON b.url_path = u.url_path WHERE u.owner_id = ? AND u.path = ?");
  const hostedFile = (ownerId: string, path: string): HostedFile | undefined => {
    const file = fileAt.get(ownerId, path) as HostedFile | undefined;
    if (file) hosted.set(file.hash, file);
    return file;
  };

  // Some images are stored as data right inside the address, so they become ordinary stored files.
  const inlineFile = (url: string): HostedFile | undefined => {
    const match = /^data:([\w.+-]+\/[\w.+-]+)(?:;[\w=.-]+)*;base64,(.+)$/s.exec(url);
    if (!match) return undefined;
    const mime = match[1]!;
    const bytes = Buffer.from(match[2]!, "base64");
    const hash = createHash("sha256").update(bytes).digest("hex");
    mkdirSync(join(cacheDir, "files", hash.slice(0, 2)), { recursive: true });
    writeFileSync(join(cacheDir, "files", hash.slice(0, 2), hash), bytes);
    const file = { hash, name: `image.${mime.split("/")[1]!.split("+")[0]!}`, mime, size: bytes.length };
    hosted.set(hash, file);
    return file;
  };

  const linkTarget = (href: string): string => {
    const id = NOTION_PAGE_LINK.exec(href)?.[1];
    return id && pageIds.has(dashed(id)) ? `/${id}` : href;
  };

  const richText = (items: unknown): RichText =>
    ((items as Json[] | undefined) ?? []).map((item): [string, Annotation[]?] => {
      const annotations: Annotation[] = [];
      const style = (item.annotations as Json | undefined) ?? {};
      if (style.bold) annotations.push(["b"]);
      if (style.italic) annotations.push(["i"]);
      if (style.strikethrough) annotations.push(["s"]);
      if (style.underline) annotations.push(["_"]);
      if (style.code || item.type === "equation") annotations.push(["c"]);
      const mention = isObject(item.mention) ? item.mention : null;
      const reference = mention && (isObject(mention.page) ? mention.page : isObject(mention.database) ? mention.database : null);
      // Notion's own wording comes along, because the page or person named may not be one this import can read.
      const shown = String(item.plain_text ?? "") || "‣";
      if (reference) return [shown, [...annotations, ["p", reference.id]]];
      if (mention && isObject(mention.user)) return [shown, [...annotations, ["u", mention.user.id]]];
      if (mention && isObject(mention.date)) return ["‣", [...annotations, dateAnnotation(mention.date)]];
      if (typeof item.href === "string") annotations.push(["a", linkTarget(item.href)]);
      const linkTitle = mention && isObject(mention.link_mention) ? mention.link_mention.title : undefined;
      const text = typeof linkTitle === "string" && linkTitle ? linkTitle : String(item.plain_text ?? "");
      return annotations.length ? [text, annotations] : [text];
    });

  // The first data source stands for the whole database, because Homebase has one table per database.
  const sourceOfDatabase = (databaseId: string): string | null => {
    const database = databases.get(databaseId);
    const first = (database?.data_sources as { id: string }[] | undefined)?.[0]?.id;
    if (first) return first;
    const viewOf = views.find((view) => (view.value.parent as Json | undefined)?.database_id === databaseId);
    return (viewOf?.value.data_source_id as string | undefined) ?? null;
  };

  const placement = (parent: unknown): { parentId: string | null; parentTable: string } => {
    if (!isObject(parent)) return { parentId: null, parentTable: "space" };
    if (parent.type === "data_source_id") return { parentId: parent.data_source_id as string, parentTable: "collection" };
    if (parent.type === "database_id") return { parentId: sourceOfDatabase(parent.database_id as string), parentTable: "collection" };
    if (parent.type === "page_id") return { parentId: parent.page_id as string, parentTable: "block" };
    if (parent.type === "block_id") return { parentId: parent.block_id as string, parentTable: "block" };
    return { parentId: null, parentTable: "space" };
  };

  const childrenOf = raw.prepare("SELECT id FROM block WHERE parent_id = ? ORDER BY position");
  const contentOf = (id: string, fallback?: unknown): string => {
    let children = childrenOf.all(id) as { id: string }[];
    if (children.length === 0 && typeof fallback === "string") children = childrenOf.all(fallback) as { id: string }[];
    return JSON.stringify(children.map((child) => child.id));
  };

  const insertBlock = out.prepare(
    `INSERT OR REPLACE INTO block (id, type, properties, content, format, collection_id, parent_id, parent_table, alive, moved_to_trash_time, created_time, last_edited_time, created_by_id, last_edited_by_id)
     VALUES (@id, @type, @properties, @content, @format, @collection_id, @parent_id, @parent_table, @alive, NULL, @created_time, @last_edited_time, @created_by_id, @last_edited_by_id)`,
  );
  const stamps = (value: Json) => ({
    alive: value.in_trash === true || value.archived === true ? 0 : 1,
    created_time: millis(value.created_time),
    last_edited_time: millis(value.last_edited_time),
    created_by_id: ((value.created_by as Json | undefined)?.id as string | undefined) ?? null,
    last_edited_by_id: ((value.last_edited_by as Json | undefined)?.id as string | undefined) ?? null,
  });

  const propertyItems = raw.prepare("SELECT json FROM property_item WHERE page_id = ? AND property_id = ?");

  // Notion refuses a token most lookups of other people, but gives their names wherever a value names them.
  const peopleNames = new Map<string, string>();
  const notePerson = (person: unknown) => {
    if (isObject(person) && typeof person.id === "string" && typeof person.name === "string") peopleNames.set(person.id, person.name);
  };

  const propertyValue = (pageId: string, name: string, property: Json): RichText | null => {
    const type = property.type as string;
    const stored = propertyItems.get(pageId, propertyKey(property.id)) as { json: string } | undefined;
    const items = stored ? (JSON.parse(stored.json) as Json[]) : null;
    const all = (field: string): unknown[] => (items ? items.map((item) => item[field]) : ((property[field] as unknown[] | undefined) ?? []));
    switch (type) {
      case "title":
      case "rich_text":
        // Plain text is all these hold here, so a mention keeps its name rather than a placeholder.
        return (all(type) as Json[]).map((item): [string] => [String(item.plain_text ?? "")]);
      case "number":
        return property.number === null ? null : [[String(property.number)]];
      case "select":
      case "status": {
        const option = property[type] as Json | null;
        return option ? [[String(option.name)]] : null;
      }
      case "multi_select":
        return [[(property.multi_select as Json[]).map((option) => option.name).join(",")]];
      case "date":
        return isObject(property.date) ? [["‣", [dateAnnotation(property.date)]]] : null;
      case "checkbox":
        return property.checkbox ? [["Yes"]] : null;
      case "url":
      case "email":
      case "phone_number": {
        const text = property[type] as string | null;
        if (!text) return null;
        return type === "url" ? [[text, [["a", text]]]] : [[text]];
      }
      case "people":
        return (all("people") as Json[]).map((person): [string, Annotation[]] => {
          notePerson(person);
          return ["‣", [["u", person.id]]];
        });
      case "created_by":
      case "last_edited_by":
        notePerson(property[type]);
        return null;
      case "relation":
        return (all("relation") as Json[]).map((target): [string, Annotation[]] => ["‣", [["p", target.id]]]);
      case "files":
        return (property.files as Json[]).flatMap((file, index): [string, Annotation[]][] => {
          const fileName = String(file.name ?? "File");
          if (isObject(file.external)) return [[fileName, [["a", file.external.url]]]];
          const stored = hostedFile(pageId, `properties.${name}.files[${index}]`);
          return stored ? [[fileName, [["a", `${HOSTED_FILE_PREFIX}${stored.hash}`]]]] : [];
        });
      case "unique_id":
        return isObject(property.unique_id) && property.unique_id.number !== null ? [[String(property.unique_id.number)]] : null;
      case "place":
        return isObject(property.place) ? [[String(property.place.address ?? property.place.name ?? "")]] : null;
      default:
        return null;
    }
  };

  const pageProperties = (id: string, page: Json) => {
    const values: Record<string, RichText> = {};
    let title: RichText = [];
    for (const [name, property] of Object.entries((page.properties as Record<string, Json> | undefined) ?? {})) {
      const value = propertyValue(id, name, property);
      if (property.type === "title") title = value ?? [];
      else if (value) values[propertyKey(property.id)] = value;
    }
    return { ...values, title };
  };

  const emojiOf = (icon: unknown) => (isObject(icon) && icon.type === "emoji" ? icon.emoji : undefined);

  const mediaFormat = (block: Json, type: string, owner: string): { properties: Json; format: Json; targetType?: string } => {
    const media = block[type] as Json;
    const caption = richText(media.caption);
    const properties: Json = {};
    const format: Json = {};
    const name = typeof media.name === "string" ? media.name : undefined;
    const inline = isObject(media.external) ? inlineFile(String(media.external.url)) : undefined;
    if (isObject(media.external) && !inline) {
      properties.source = [[media.external.url]];
      if (type === "image") format.display_source = media.external.url;
      if (type === "image" && caption.length) properties.alt_text = caption;
      if (name) properties.title = [[name]];
      return { properties, format };
    }
    const file = inline ?? hostedFile(owner, type);
    if (!file) {
      // A signed link that failed to download has expired, so it's left out and the page shows the gap.
      if (name) properties.title = [[name]];
      return { properties, format };
    }
    const url = `${HOSTED_FILE_PREFIX}${file.hash}`;
    properties.source = [[url]];
    properties.title = [[name ?? file.name]];
    format.file_meta = { name: name ?? file.name, mime: file.mime, size: file.size };
    if (type === "image") {
      // An SVG can carry scripts, so it stays a download like any other uploaded one.
      if (file.mime === "image/svg+xml") return { properties, format, targetType: "file" };
      format.display_source = url;
      if (caption.length) properties.alt_text = caption;
    }
    return { properties, format };
  };

  const translateBlock = (id: string, parentId: string, block: Json): void => {
    const apiType = block.type as string;
    if (apiType === "child_page") {
      const child = block.child_page as Json;
      insertBlock.run({ id, type: "page", properties: JSON.stringify({ title: [[String(child.title ?? "")]] }), content: contentOf(id), format: null, collection_id: null, parent_id: parentId, parent_table: "block", ...stamps(block) });
      return;
    }
    if (apiType === "child_database") {
      const collection = sourceOfDatabase(id);
      const title = (block.child_database as Json).title;
      // A database Notion won't return by this id is a linked view of one that lives elsewhere.
      const format = collection ? { collection_pointer: { id: collection }, ...(databases.has(id) ? {} : { linked: true }) } : null;
      insertBlock.run({ id, type: "collection_view", properties: JSON.stringify({ title: [[String(title ?? "")]] }), content: "[]", format: format && JSON.stringify(format), collection_id: collection, parent_id: parentId, parent_table: "block", ...stamps(block) });
      return;
    }

    let type = BLOCK_TYPES[apiType];
    if (!type) {
      const label = apiType === "unsupported" ? `unsupported:${String((block.unsupported as Json | undefined)?.block_type ?? "unknown")}` : apiType;
      report.unsupportedBlocks[label] = (report.unsupportedBlocks[label] ?? 0) + 1;
      type = apiType;
    }
    const data = (block[apiType] as Json | undefined) ?? {};
    let properties: Json = {};
    let format: Json = {};
    const content = contentOf(id, isObject(data.synced_from) ? data.synced_from.block_id : undefined);

    if (["image", "video", "file", "pdf", "audio"].includes(apiType)) {
      const media = mediaFormat(block, apiType, id);
      properties = media.properties;
      format = media.format;
      if (media.targetType) type = media.targetType;
    } else if (apiType === "embed" || apiType === "bookmark" || apiType === "link_preview") {
      properties = { source: [[data.url]], link: [[data.url]] };
    } else if (apiType === "equation") {
      properties = { title: [[String(data.expression ?? ""), [["c"]]]] };
    } else if (apiType === "link_to_page") {
      format = { target_page: data.page_id ?? data.database_id ?? null };
    } else if (apiType === "table_row") {
      const cells = (data.cells as unknown[][] | undefined) ?? [];
      properties = Object.fromEntries(cells.map((cell, index) => [`c${index}`, richText(cell)]));
    } else {
      if (data.rich_text) properties.title = richText(data.rich_text);
      if (apiType === "to_do" && data.checked) properties.checked = [["Yes"]];
      if (apiType === "code" && data.language) properties.language = [[data.language]];
      if (apiType === "callout" && emojiOf(data.icon)) format.page_icon = emojiOf(data.icon);
      if (apiType === "table") {
        format.table_block_column_order = Array.from({ length: Number(data.table_width ?? 0) }, (_, index) => `c${index}`);
        format.table_block_column_header = data.has_column_header === true;
      }
    }
    insertBlock.run({ id, type, properties: JSON.stringify(properties), content, format: JSON.stringify(format), collection_id: null, parent_id: parentId, parent_table: "block", ...stamps(block) });
    report.blocks += 1;
  };

  const schemaOf = (source: Json): Record<string, Json> => {
    const schema: Record<string, Json> = {};
    for (const [name, property] of Object.entries((source.properties as Record<string, Json> | undefined) ?? {})) {
      const type = PROPERTY_TYPES[property.type as string];
      if (!type) {
        report.unsupportedProperties[property.type as string] = (report.unsupportedProperties[property.type as string] ?? 0) + 1;
        continue;
      }
      const data = (property[property.type as string] as Json | undefined) ?? {};
      const definition: Json = { name, type };
      if (typeof property.description === "string" && property.description) definition.description = property.description;
      if (Array.isArray(data.options)) definition.options = (data.options as Json[]).map((option) => ({ id: option.id, value: option.name, color: option.color }));
      if (Array.isArray(data.groups)) definition.groups = (data.groups as Json[]).map((group) => ({ id: group.id, name: group.name, color: group.color, optionIds: group.option_ids }));
      if (typeof data.format === "string") definition.number_format = data.format;
      if (type === "relation") {
        definition.collection_id = data.data_source_id;
        if (isObject(data.dual_property) && data.dual_property.synced_property_id) definition.property = propertyKey(data.dual_property.synced_property_id);
      }
      if (type === "rollup") {
        if (data.relation_property_id) definition.relation_property = propertyKey(data.relation_property_id);
        if (data.rollup_property_id) definition.target_property = propertyKey(data.rollup_property_id);
        definition.aggregation = ROLLUP_FUNCTIONS[data.function as string] ?? data.function;
      }
      if (type === "formula") definition.formula2 = { code: formulaCode(String(data.expression ?? "")) };
      schema[propertyKey(property.id)] = definition;
    }
    return schema;
  };

  // Notion writes a reference it can't express by name as {{notion:block_property:id:...}}.
  const formulaCode = (expression: string): RichText => {
    const parts: RichText = [];
    let last = 0;
    for (const match of expression.matchAll(/\{\{notion:block_property:([^:}]+)[^}]*\}\}/g)) {
      if (match.index > last) parts.push([expression.slice(last, match.index)]);
      parts.push(["prop", [["fpp", { property: propertyKey(match[1]) }]]]);
      last = match.index + match[0].length;
    }
    if (last < expression.length) parts.push([expression.slice(last)]);
    return parts;
  };

  const translateFilter = (node: unknown, source: Json): unknown => {
    if (!isObject(node)) return null;
    if (Array.isArray(node.and) || Array.isArray(node.or)) {
      const op = node.or ? "or" : "and";
      const children = (node[op] as unknown[]).map((child) => translateFilter(child, source));
      return { operator: op, filters: children };
    }
    const schema = (source.properties as Record<string, Json> | undefined) ?? {};
    const named = typeof node.property === "string" ? (schema[node.property] ?? Object.values(schema).find((property) => property.id === node.property || propertyKey(property.id) === node.property)) : undefined;
    if (!named) {
      report.filterRulesDropped += 1;
      return null;
    }
    const type = named.type as string;
    const condition = node[type] as Json | undefined;
    const [operator, value] = (condition ? Object.entries(condition)[0] : undefined) ?? [];
    if (operator === "is_empty" || operator === "is_not_empty") return { property: propertyKey(named.id), filter: { operator } };
    const mapped = operator ? FILTERS_BY_TYPE[type]?.[operator] : undefined;
    if (!mapped) {
      report.filterRulesDropped += 1;
      return null;
    }
    let filterValue: unknown = { type: "exact", value };
    if (type === "date") {
      if (typeof value !== "string") {
        report.filterRulesDropped += 1;
        return null;
      }
      filterValue = RELATIVE_DATES.has(value) ? { type: "relative", value } : { type: "exact", value: { start_date: value.split("T")[0] } };
    } else if (type === "relation") {
      filterValue = { type: "exact", value: { id: value } };
    }
    return { property: propertyKey(named.id), filter: { operator: mapped, value: filterValue } };
  };

  const translateView = (id: string, view: Json): void => {
    const type = view.type as string;
    const source = sources.get(view.data_source_id as string);
    if (!source) return;
    const schema = (source.properties as Record<string, Json> | undefined) ?? {};
    const keyOf = (reference: unknown): string | null => {
      if (typeof reference !== "string") return null;
      const match = schema[reference] ?? Object.values(schema).find((property) => property.id === reference || propertyKey(property.id) === reference);
      return match ? propertyKey(match.id) : null;
    };
    const config = (view.configuration as Json | null) ?? {};
    const format: Json = { collection_pointer: { id: view.data_source_id } };
    const query: Json = {};
    if (Array.isArray(config.properties)) {
      format[`${type}_properties`] = (config.properties as Json[]).flatMap((entry) => {
        const property = keyOf(entry.property_id);
        return property ? [{ property, visible: entry.visible !== false, ...(typeof entry.width === "number" ? { width: entry.width } : {}) }] : [];
      });
    }
    const groupBy = isObject(config.group_by) ? keyOf(config.group_by.property_id) : null;
    if (groupBy) {
      if (type === "board") format.board_columns_by = { property: groupBy };
      else format.collection_group_by = { property: groupBy };
    }
    const dateProperty = keyOf(config.date_property_id);
    if (dateProperty && type === "calendar") query.calendar_by = dateProperty;
    if (dateProperty && type === "timeline") query.timeline_by = dateProperty;
    if (Array.isArray(view.sorts)) {
      query.sort = (view.sorts as Json[]).flatMap((sort) => {
        const property = keyOf(sort.property);
        if (!property) {
          report.sortsDropped += 1;
          return [];
        }
        return [{ property, direction: sort.direction }];
      });
    }
    if (view.filter) query.filter = translateFilter(view.filter, source);
    const parentId = (view.parent as Json | undefined)?.database_id as string | undefined;
    out.prepare("INSERT OR REPLACE INTO collection_view (id, type, name, format, query2, parent_id, alive) VALUES (?, ?, ?, ?, ?, ?, 1)").run(id, type, view.name as string | null, JSON.stringify(format), JSON.stringify(query), parentId ?? null);
    report.views += 1;
  };

  // A page's body is complete only if its own children and every nested block's children were read. A page
  // that fell short must never replace what's already here, so it's named for the importer to leave alone.
  const markIncompletePages = () => {
    const parentOf = raw.prepare("SELECT parent_id FROM block WHERE id = ?");
    const mark = out.prepare("INSERT OR IGNORE INTO incomplete_page (id) VALUES (?)");
    const readChildren = raw.prepare("SELECT done, failure FROM queue WHERE kind = 'children' AND id = ?");
    const isRead = (id: string) => {
      const queued = readChildren.get(id) as { done: number; failure: string | null } | undefined;
      return queued !== undefined && queued.done === 1 && queued.failure === null;
    };
    for (const { id } of pages) {
      if (!isRead(id)) mark.run(id);
    }
    for (const row of raw.prepare("SELECT id FROM block WHERE json LIKE '%\"type\":\"child_page\"%'").all() as { id: string }[]) {
      if (!isRead(row.id)) mark.run(row.id);
    }
    // Waiting counts the same as failed, because an interrupted download also leaves a page only partly read.
    for (const { id } of raw.prepare("SELECT id FROM queue WHERE kind = 'children' AND (done = 0 OR failure IS NOT NULL)").all() as { id: string }[]) {
      let current = id;
      for (let parent = parentOf.get(current) as { parent_id: string } | undefined; parent && !pageIds.has(current); parent = parentOf.get(current) as { parent_id: string } | undefined) current = parent.parent_id;
      mark.run(current);
    }
    report.incompletePages = (out.prepare("SELECT COUNT(*) AS n FROM incomplete_page").get() as { n: number }).n;

    const markProperty = out.prepare("INSERT OR IGNORE INTO incomplete_property (page_id, property_key) VALUES (?, ?)");
    for (const { id } of raw.prepare("SELECT id FROM queue WHERE kind = 'property' AND (done = 0 OR failure IS NOT NULL)").all() as { id: string }[]) {
      const [pageId, propertyId] = id.split("|") as [string, string];
      markProperty.run(pageId, propertyKey(propertyId));
    }
  };

  try {
    out.transaction(() => {
      markIncompletePages();
      for (const row of raw.prepare("SELECT id, parent_id, json FROM block").all() as { id: string; parent_id: string; json: string }[]) {
        translateBlock(row.id, row.parent_id, JSON.parse(row.json) as Json);
      }
      // A page object has more than the block that points at it, so it replaces that row.
      for (const { id, value } of pages) {
        const { parentId, parentTable } = placement(value.parent);
        const icon = emojiOf(value.icon);
        insertBlock.run({ id, type: "page", properties: JSON.stringify(pageProperties(id, value)), content: contentOf(id), format: JSON.stringify(icon ? { page_icon: icon } : {}), collection_id: null, parent_id: parentId, parent_table: parentTable, ...stamps(value) });
        report.pages += 1;
      }
      for (const [id, database] of databases) {
        const collection = sourceOfDatabase(id);
        const { parentId, parentTable } = placement(database.parent);
        const existing = out.prepare("SELECT parent_id, parent_table FROM block WHERE id = ?").get(id) as { parent_id: string | null; parent_table: string } | undefined;
        insertBlock.run({
          id,
          type: database.is_inline === true ? "collection_view" : "collection_view_page",
          properties: JSON.stringify({ title: richText(database.title) }),
          content: "[]",
          format: JSON.stringify({ collection_pointer: collection ? { id: collection } : undefined, ...(emojiOf(database.icon) ? { page_icon: emojiOf(database.icon) } : {}) }),
          collection_id: collection,
          // The block that holds a database knows its real place, which a block parent may refine.
          parent_id: existing?.parent_id ?? parentId,
          parent_table: existing?.parent_table ?? parentTable,
          ...stamps(database),
        });
      }
      for (const [id, source] of sources) {
        out.prepare("INSERT OR REPLACE INTO collection (id, name, schema, alive) VALUES (?, ?, ?, ?)").run(id, JSON.stringify(richText(source.title)), JSON.stringify(schemaOf(source)), source.in_trash === true ? 0 : 1);
        report.collections += 1;
      }
      for (const { id, value } of views) translateView(id, value);
      for (const { id, value } of objects("user")) notePerson({ id, name: value.name });
      for (const [id, name] of peopleNames) {
        out.prepare("INSERT OR REPLACE INTO notion_user (id, name, given_name, family_name) VALUES (?, ?, NULL, NULL)").run(id, name);
      }
      report.users = peopleNames.size;
      for (const file of hosted.values()) {
        out.prepare("INSERT OR REPLACE INTO hosted_file (hash, name, mime, size) VALUES (?, ?, ?, ?)").run(file.hash, file.name, file.mime, file.size);
      }
      report.hostedFiles = hosted.size;
    })();
    return report;
  } finally {
    raw.close();
    out.close();
  }
}
