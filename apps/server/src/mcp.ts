import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as Y from "yjs";
import { z } from "zod";
import { BODY_FIELD, loadBody, storeBody } from "./body.js";
import { capture } from "./daily.js";
import { createRow, getRow, listProperties, listViews, queryDatabase, requireDatabase, setCell, type Property } from "./databases.js";
import type { Db } from "./db.js";
import { bodyToMarkdown } from "./markdown.js";
import { createPage, getPage, listPages, pageAncestors, searchPages, updatePage, type Page } from "./pages.js";

export type EditBody = (pageId: string, edit: (doc: Y.Doc) => void) => Promise<void>;

const MAX_ROWS = 200;
const textResult = (value: unknown) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failure = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

class ToolError extends Error {}

function requireLivePage(db: Db, id: string): Page {
  const page = getPage(db, id);
  if (!page || page.trashed_at) throw new ToolError(`There's no page with the id ${id}`);
  return page;
}

function namedCells(properties: Property[], cells: Record<string, unknown>, titleOf: (id: string) => string | null): Record<string, unknown> {
  const named: Record<string, unknown> = {};
  for (const property of properties) {
    const value = cells[property.id];
    if (value === undefined || value === null) continue;
    const optionName = (id: unknown) => property.config.options?.find((option) => option.id === id)?.name ?? null;
    if (property.type === "select" || property.type === "status") named[property.name] = optionName(value);
    else if (property.type === "multi_select") named[property.name] = (value as unknown[]).map(optionName);
    else if (property.type === "relation") named[property.name] = (value as string[]).flatMap((id) => {
      const title = titleOf(id);
      return title === null ? [] : [{ id, title }];
    });
    else named[property.name] = value;
  }
  return named;
}

// Values arrive the way a person would write them, so options go by name and are added if they're new.
function writeNamedCells(db: Db, rowId: string, databaseId: string, values: Record<string, unknown>): void {
  const properties = listProperties(db, databaseId);
  for (const [name, value] of Object.entries(values)) {
    const property = properties.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!property) throw new ToolError(`This table has no column called "${name}". Its columns are: ${properties.map((candidate) => candidate.name).join(", ")}`);
    if (property.type === "title") {
      if (typeof value !== "string") throw new ToolError("A title has to be text");
      updatePage(db, rowId, { title: value });
      continue;
    }
    setCell(db, rowId, property.id, toStored(db, property, value));
  }
}

function toStored(db: Db, property: Property, value: unknown): unknown {
  if (value === null) return null;
  if (property.type === "select" || property.type === "status" || property.type === "multi_select") {
    const names = Array.isArray(value) ? value.map(String) : [String(value)];
    const options = [...(property.config.options ?? [])];
    const ids = names.map((name) => {
      const found = options.find((option) => option.name.toLowerCase() === name.toLowerCase());
      if (found) return found.id;
      const created = { id: crypto.randomUUID(), name };
      options.push(created);
      return created.id;
    });
    if (options.length !== (property.config.options ?? []).length) {
      db.prepare("UPDATE property SET config = ? WHERE id = ?").run(JSON.stringify({ ...property.config, options }), property.id);
    }
    return property.type === "multi_select" ? ids : ids[0];
  }
  if (property.type === "date" && typeof value === "string") return { start: value };
  if (property.type === "person" && typeof value === "string") return [{ name: value }];
  return value;
}

function inlineNodes(line: string): Y.XmlText {
  const text = new Y.XmlText();
  const link = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let at = 0;
  let offset = 0;
  for (let match = link.exec(line); match; match = link.exec(line)) {
    const before = line.slice(at, match.index);
    if (before) {
      text.insert(offset, before);
      offset += before.length;
    }
    text.insert(offset, match[1]!, { link: { href: match[2]! } });
    offset += match[1]!.length;
    at = match.index + match[0].length;
  }
  const rest = line.slice(at);
  if (rest) text.insert(offset, rest);
  return text;
}

// Enough Markdown to write a note: headings, lists, to-dos, quotes and links. Anything else is kept as plain text.
export function markdownToBlocks(markdown: string): Y.XmlElement[] {
  const blocks: Y.XmlElement[] = [];
  const paragraph = (line: string) => {
    const node = new Y.XmlElement("paragraph");
    node.insert(0, [inlineNodes(line)]);
    return node;
  };
  let list: { name: string; node: Y.XmlElement } | null = null;
  const addItem = (name: string, itemName: string, line: string, attrs: Record<string, unknown> = {}) => {
    if (list?.name !== name) {
      list = { name, node: new Y.XmlElement(name) };
      blocks.push(list.node);
    }
    const item = new Y.XmlElement(itemName);
    for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, value as string);
    item.insert(0, [paragraph(line)]);
    list.node.push([item]);
  };
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const task = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    if (task) addItem("taskList", "taskItem", task[2]!, { checked: task[1] !== " " });
    else if (bullet) addItem("bulletList", "listItem", bullet[1]!);
    else if (numbered) addItem("orderedList", "listItem", numbered[1]!);
    else {
      list = null;
      if (!line.trim()) continue;
      if (heading) {
        const node = new Y.XmlElement("heading");
        node.setAttribute("level", heading[1]!.length as unknown as string);
        node.insert(0, [inlineNodes(heading[2]!)]);
        blocks.push(node);
      } else if (quote) {
        const node = new Y.XmlElement("blockquote");
        node.insert(0, [paragraph(quote[1]!)]);
        blocks.push(node);
      } else blocks.push(paragraph(line));
    }
  }
  return blocks;
}

function pageAsText(db: Db, origin: string, page: Page, openDocument: (id: string) => Y.Doc | undefined): string {
  const open = openDocument(page.id);
  const doc = new Y.Doc();
  if (open) Y.applyUpdate(doc, Y.encodeStateAsUpdate(open));
  else loadBody(db, page.id, doc);
  const body = bodyToMarkdown(doc, {
    page: (id) => {
      const target = getPage(db, id);
      return target && !target.trashed_at ? { title: target.title || "Untitled", href: `${origin}/p/${id}` } : null;
    },
    file: (url) => (url.startsWith("/") ? `${origin}${url}` : url),
  });
  doc.destroy();
  return body;
}

export function buildMcpServer(db: Db, editBody: EditBody, openDocument: (id: string) => Y.Doc | undefined, origin: string): McpServer {
  const server = new McpServer({ name: "homebase", version: "1.0.0" }, { instructions: "Homebase is the owner's notes and tasks. Pages hold text; tables hold rows, and each row is also a page. Nothing here can permanently delete anything." });
  const guarded = <A>(run: (args: A) => Promise<unknown> | unknown) => async (args: A) => {
    try {
      return textResult(await run(args));
    } catch (error) {
      return failure((error as Error).message);
    }
  };
  const liveTitle = (id: string) => {
    const page = getPage(db, id);
    return page && !page.trashed_at ? page.title : null;
  };
  // A table in the Trash stays out of reach, including through a linked view of it.
  const liveTable = (id: string) => {
    requireLivePage(db, id);
    const table = requireDatabase(db, id);
    requireLivePage(db, table.id);
    return table;
  };
  const pathOf = (id: string) => pageAncestors(db, id).map((ancestor) => ancestor.title || "Untitled");

  server.registerTool("search", { description: "Search page titles, page text and table cells. Returns ids to use with the other tools.", inputSchema: { query: z.string() } }, guarded(({ query }: { query: string }) => searchPages(db, query)));

  server.registerTool(
    "list_pages",
    { description: "List pages and tables inside a page, or the top level if no parent is given. Table rows aren't listed here: use query_table.", inputSchema: { parent_id: z.string().optional() } },
    guarded(({ parent_id }: { parent_id?: string }) =>
      listPages(db)
        .filter((page) => page.parent_id === (parent_id ?? null))
        .map((page) => ({ id: page.id, title: page.title, kind: page.is_database ? "table" : "page" })),
    ),
  );

  server.registerTool(
    "read_page",
    { description: "Read a page or a row: its title, where it is, its text as Markdown, and its values if it's a row. For a table, lists its columns and views.", inputSchema: { id: z.string() } },
    guarded(({ id }: { id: string }) => {
      const page = requireLivePage(db, id);
      const base = { id: page.id, title: page.title, icon: page.icon, path: pathOf(page.id), web_address: `${origin}/p/${page.id}` };
      if (page.is_database || page.linked_database_id) {
        const table = liveTable(page.id);
        const { n } = db.prepare("SELECT COUNT(*) AS n FROM page WHERE database_id = ? AND trashed_at IS NULL").get(table.id) as { n: number };
        return {
          ...base,
          kind: "table",
          rows: n,
          columns: listProperties(db, table.id).map((property) => ({ name: property.name, type: property.type, ...(property.config.options ? { options: property.config.options.map((option) => option.name) } : {}) })),
          views: listViews(db, table.id).map((view) => ({ id: view.id, name: view.name, type: view.type })),
        };
      }
      const values = page.database_id ? namedCells(listProperties(db, page.database_id), getRow(db, page.id).row.cells, liveTitle) : undefined;
      return { ...base, kind: page.database_id ? "row" : "page", ...(page.database_id ? { table_id: page.database_id, values } : {}), text: pageAsText(db, origin, page, openDocument) };
    }),
  );

  server.registerTool(
    "query_table",
    {
      description: `Read rows from a table, using a saved view's filter and sort if a view is named. At most ${MAX_ROWS} rows at a time: use offset for more.`,
      inputSchema: { table_id: z.string(), view_id: z.string().optional(), offset: z.number().int().min(0).optional() },
    },
    guarded(({ table_id, view_id, offset = 0 }: { table_id: string; view_id?: string; offset?: number }) => {
      const table = liveTable(table_id);
      const properties = listProperties(db, table.id);
      const { rows } = queryDatabase(db, table.id, view_id);
      return {
        total: rows.length,
        offset,
        rows: rows.slice(offset, offset + MAX_ROWS).map((row) => ({
          id: row.id,
          title: row.title,
          values: { ...namedCells(properties, row.cells, liveTitle), ...Object.fromEntries(Object.entries(row.computed).flatMap(([id, result]) => {
            const property = properties.find((candidate) => candidate.id === id);
            return property && result.display ? [[property.name, result.display]] : [];
          })) },
        })),
      };
    }),
  );

  server.registerTool(
    "create_page",
    { description: "Create a page, optionally with Markdown text. Without a parent it goes to the top level of the sidebar.", inputSchema: { title: z.string(), parent_id: z.string().optional(), text: z.string().optional() } },
    guarded(({ title, parent_id, text }: { title: string; parent_id?: string; text?: string }) => {
      if (parent_id) {
        const parent = requireLivePage(db, parent_id);
        if (parent.is_database) throw new ToolError("That's a table. Use create_row to add to it.");
      }
      return db.transaction(() => {
        const page = createPage(db, { title, parent_id: parent_id ?? null });
        if (text?.trim()) {
          const doc = new Y.Doc();
          doc.getXmlFragment(BODY_FIELD).insert(0, markdownToBlocks(text));
          storeBody(db, page.id, doc);
          doc.destroy();
        }
        return { id: page.id, title: page.title, web_address: `${origin}/p/${page.id}` };
      })();
    }),
  );

  server.registerTool(
    "create_row",
    {
      description: "Add a row to a table. Values go by column name, written plainly: text, numbers, true or false, a date as YYYY-MM-DD, an option's name, or a list of names. New option names are added to the column.",
      inputSchema: { table_id: z.string(), title: z.string(), values: z.record(z.string(), z.unknown()).optional(), text: z.string().optional() },
    },
    guarded(({ table_id, title, values, text }: { table_id: string; title: string; values?: Record<string, unknown>; text?: string }) => {
      const table = liveTable(table_id);
      return db.transaction(() => {
        const row = createRow(db, table.id, { title });
        if (values) writeNamedCells(db, row.id, table.id, values);
        if (text?.trim()) {
          const doc = new Y.Doc();
          doc.getXmlFragment(BODY_FIELD).insert(0, markdownToBlocks(text));
          storeBody(db, row.id, doc);
          doc.destroy();
        }
        return { id: row.id, title, web_address: `${origin}/p/${row.id}` };
      })();
    }),
  );

  server.registerTool(
    "update_row",
    { description: "Change a row's values by column name, written the same way as create_row. Use null to clear one. Earlier values stay in the row's history.", inputSchema: { row_id: z.string(), values: z.record(z.string(), z.unknown()) } },
    guarded(({ row_id, values }: { row_id: string; values: Record<string, unknown> }) => {
      const row = requireLivePage(db, row_id);
      if (!row.database_id) throw new ToolError("That page isn't a table row");
      db.transaction(() => writeNamedCells(db, row.id, row.database_id!, values))();
      return { id: row.id, values: namedCells(listProperties(db, row.database_id), getRow(db, row.id).row.cells, liveTitle) };
    }),
  );

  server.registerTool(
    "update_page",
    { description: "Rename a page, change its icon, or move it inside another page. Moving keeps its links working.", inputSchema: { id: z.string(), title: z.string().optional(), icon: z.string().nullable().optional(), parent_id: z.string().nullable().optional() } },
    guarded(({ id, title, icon, parent_id }: { id: string; title?: string; icon?: string | null; parent_id?: string | null }) => {
      requireLivePage(db, id);
      if (parent_id) requireLivePage(db, parent_id);
      const page = updatePage(db, id, { ...(title !== undefined ? { title } : {}), ...(icon !== undefined ? { icon } : {}), ...(parent_id !== undefined ? { parent_id } : {}) });
      return { id: page.id, title: page.title, icon: page.icon, parent_id: page.parent_id };
    }),
  );

  server.registerTool(
    "append_to_page",
    { description: "Add Markdown text to the end of a page or row. Existing text isn't touched, and anyone with the page open sees it arrive.", inputSchema: { id: z.string(), text: z.string() } },
    guarded(async ({ id, text }: { id: string; text: string }) => {
      const page = requireLivePage(db, id);
      if (page.is_database) throw new ToolError("That's a table. Use create_row to add to it.");
      const blocks = markdownToBlocks(text);
      if (blocks.length === 0) throw new ToolError("There's nothing to add");
      await editBody(id, (doc) => {
        const fragment = doc.getXmlFragment(BODY_FIELD);
        fragment.insert(fragment.length, blocks);
      });
      return { id, added_blocks: blocks.length };
    }),
  );

  server.registerTool(
    "add_to_inbox",
    { description: "Capture a thought, task or link to the owner's inbox.", inputSchema: { text: z.string().optional(), title: z.string().optional(), url: z.string().optional() } },
    guarded((input: { text?: string; title?: string; url?: string }) => capture(db, input)),
  );

  return server;
}

// A new server for each request, since a request carries everything it needs and nothing has to be kept between them.
export async function handleMcpRequest(server: McpServer, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
