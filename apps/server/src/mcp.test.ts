import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildApp } from "./app.js";
import { BODY_FIELD, storeBody } from "./body.js";
import { createDatabase, createProperty, createRow, getRow, setCell } from "./databases.js";
import { markdownToBlocks } from "./mcp.js";
import { createPage, getPage, trashPage } from "./pages.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
let dir: string;
let built: Built;
let headers: Record<string, string>;
let address: string;
let client: Client;

const db = () => built.db;

async function connect(token: string): Promise<Client> {
  const connection = new Client({ name: "test", version: "1.0.0" });
  await connection.connect(new StreamableHTTPClientTransport(new URL(`${address}/hb/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return connection;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ data: Record<string, unknown> & unknown[]; isError: boolean }> {
  const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = result.content[0]!.text;
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { data: data as Record<string, unknown> & unknown[], isError: result.isError === true };
}

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement("paragraph");
  element.insert(0, [new Y.XmlText(text)]);
  return element;
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "homebase-mcp-"));
  built = await buildApp({ dataDir: dir });
  const res = await built.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "owner@example.test", password: "correct horse battery" } });
  headers = { cookie: `${res.cookies[0]!.name}=${res.cookies[0]!.value}` };
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  address = `http://127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const made = await built.app.inject({ method: "POST", url: "/hb/api/tokens", headers, payload: { scope: "api", name: "Claude" } });
  client = await connect((made.json() as { token: string }).token);
});

afterEach(async () => {
  await client.close();
  await built.app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the connector", () => {
  it("needs a token made for it", async () => {
    const post = (authorization?: string) =>
      fetch(`${address}/hb/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization ? { authorization } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).then((response) => response.status);
    expect(await post()).toBe(401);
    expect(await post("Bearer nonsense")).toBe(401);
    const capture = await built.app.inject({ method: "POST", url: "/hb/api/tokens", headers, payload: { scope: "capture", name: "Phone" } });
    expect(await post(`Bearer ${(capture.json() as { token: string }).token}`)).toBe(401);
    expect((await fetch(`${address}/hb/mcp`, { headers: {} })).status).toBe(405);
  });

  it("refuses a request from a web page, which could otherwise reach it from inside the network", async () => {
    const made = await built.app.inject({ method: "POST", url: "/hb/api/tokens", headers, payload: { scope: "api", name: "x" } });
    const response = await fetch(`${address}/hb/mcp`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", authorization: `Bearer ${(made.json() as { token: string }).token}` }, body: "{}" });
    expect(response.status).toBe(403);
  });

  it("offers reading and writing, and nothing that deletes", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["search", "read_page", "list_pages", "query_table", "create_page", "create_row", "update_row", "update_page", "append_to_page", "add_to_inbox"]));
    expect(names.filter((name) => /delete|trash|remove|destroy/i.test(name))).toEqual([]);
  });

  it("reads pages, rows and tables, and searches", async () => {
    const page = createPage(db(), { title: "Findable page" });
    const doc = new Y.Doc();
    doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("Some pelican facts")]);
    storeBody(db(), page.id, doc);
    const table = createDatabase(db(), { title: "Tracker", parent_id: page.id }).database.id;
    const stage = createProperty(db(), table, { name: "Stage", type: "select", config: { options: [{ id: "o", name: "Open" }] } });
    const row = createRow(db(), table, { title: "A row", cells: { [stage.id]: "o" } });

    const found = (await call("search", { query: "pelican" })).data;
    expect(found[0]).toMatchObject({ id: page.id, title: "Findable page" });

    const read = (await call("read_page", { id: page.id })).data;
    expect(read).toMatchObject({ kind: "page", title: "Findable page" });
    expect(read.text).toContain("Some pelican facts");
    expect(read.web_address).toContain(`/p/${page.id}`);

    expect((await call("read_page", { id: table })).data).toMatchObject({ kind: "table", rows: 1, columns: expect.arrayContaining([{ name: "Stage", type: "select", options: ["Open"] }]) });
    expect((await call("read_page", { id: row.id })).data).toMatchObject({ kind: "row", values: { Stage: "Open" } });
    expect((await call("query_table", { table_id: table })).data).toMatchObject({ total: 1, rows: [{ title: "A row", values: { Stage: "Open" } }] });
    expect((await call("list_pages", { parent_id: page.id })).data).toEqual([{ id: table, title: "Tracker", kind: "table" }]);
  });

  it("creates pages and rows, with values written plainly", async () => {
    const parent = createPage(db(), { title: "Parent" });
    const made = (await call("create_page", { title: "New note", parent_id: parent.id, text: "# A heading\n\nA line with [a link](https://example.com).\n\n- one\n- two\n- [x] done" })).data;
    expect(getPage(db(), made.id as string)).toMatchObject({ title: "New note", parent_id: parent.id });
    const text = (db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(made.id) as { text: string }).text;
    expect(text).toContain("A heading");
    expect(text).toContain("A line with a link.");

    const table = createDatabase(db(), { title: "Tracker" }).database.id;
    createProperty(db(), table, { name: "Stage", type: "select", config: { options: [{ id: "o", name: "Open" }] } });
    createProperty(db(), table, { name: "Count", type: "number" });
    createProperty(db(), table, { name: "Done", type: "checkbox" });
    createProperty(db(), table, { name: "When", type: "date" });
    createProperty(db(), table, { name: "Tags", type: "multi_select", config: { options: [] } });
    const row = (await call("create_row", { table_id: table, title: "From Claude", values: { Stage: "open", Count: 3, Done: true, When: "2026-05-01", Tags: ["New tag", "Another"] }, text: "Body words" })).data;
    const read = (await call("read_page", { id: row.id })).data;
    expect(read.values).toEqual({ Stage: "Open", Count: 3, Done: true, When: { start: "2026-05-01" }, Tags: ["New tag", "Another"] });
    expect(read.text).toBe("Body words");

    const updated = (await call("update_row", { row_id: row.id, values: { Stage: "Waiting", Count: null } })).data;
    expect(updated.values).toMatchObject({ Stage: "Waiting" });
    expect((updated.values as unknown as Record<string, unknown>).Count).toBeUndefined();
    // The earlier values are in its history.
    expect(db().prepare("SELECT COUNT(*) AS n FROM page_revision WHERE page_id = ?").get(row.id)).toEqual({ n: 1 });
  });

  it("says plainly what's wrong, without changing anything", async () => {
    const table = createDatabase(db(), { title: "Tracker" }).database.id;
    const missing = await call("create_row", { table_id: table, title: "Row", values: { Nope: 1 } });
    expect(missing.isError).toBe(true);
    expect(missing.data).toContain('no column called "Nope"');
    expect(db().prepare("SELECT COUNT(*) AS n FROM page WHERE database_id = ?").get(table)).toEqual({ n: 0 });
    expect((await call("read_page", { id: "missing" })).isError).toBe(true);
    const gone = createPage(db(), { title: "Trashed" });
    trashPage(db(), gone.id);
    expect((await call("read_page", { id: gone.id })).isError).toBe(true);
    expect((await call("append_to_page", { id: table, text: "x" })).isError).toBe(true);
    expect((await call("update_page", { id: "missing", title: "x" })).isError).toBe(true);
  });

  it("keeps the Trash out of reach, through a table or a link to a row", async () => {
    const table = createDatabase(db(), { title: "Trashed table" }).database.id;
    trashPage(db(), table);
    expect((await call("query_table", { table_id: table })).isError).toBe(true);
    expect((await call("create_row", { table_id: table, title: "Row" })).isError).toBe(true);
    expect(db().prepare("SELECT COUNT(*) AS n FROM page WHERE database_id = ?").get(table)).toEqual({ n: 0 });

    const people = createDatabase(db(), { title: "People" }).database.id;
    const jobs = createDatabase(db(), { title: "Jobs" }).database.id;
    const who = createProperty(db(), jobs, { name: "Who", type: "relation", config: { databaseId: people } });
    const kept = createRow(db(), people, { title: "Kept person" });
    const gone = createRow(db(), people, { title: "Trashed person" });
    const job = createRow(db(), jobs, { title: "Job" });
    setCell(db(), job.id, who.id, [kept.id, gone.id]);
    trashPage(db(), gone.id);
    const { data } = await call("query_table", { table_id: jobs });
    expect(JSON.stringify(data)).toContain("Kept person");
    expect(JSON.stringify(data)).not.toContain("Trashed person");
  });

  it("takes one request at a time, because a batch could leave its answer waiting forever", async () => {
    const made = await built.app.inject({ method: "POST", url: "/hb/api/tokens", headers, payload: { scope: "api", name: "Batcher" } });
    const response = await fetch(`${address}/hb/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${(made.json() as { token: string }).token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }]),
    });
    expect(response.status).toBe(400);
  });

  it("adds to a page, reaching anyone with it open and leaving what's there", async () => {
    const page = createPage(db(), { title: "Open page" });
    const doc = new Y.Doc();
    doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("Already here")]);
    storeBody(db(), page.id, doc);
    const open = await built.collab.openDirectConnection(page.id);
    const result = await call("append_to_page", { id: page.id, text: "Added by Claude" });
    expect(result.data).toMatchObject({ added_blocks: 1 });
    const live = built.collab.documents.get(page.id)!;
    expect(live.getXmlFragment(BODY_FIELD).length).toBe(2);
    await open.disconnect();
    const text = (db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(page.id) as { text: string }).text;
    expect(text).toContain("Already here");
    expect(text).toContain("Added by Claude");
    expect((await call("read_page", { id: page.id })).data.text).toContain("Added by Claude");
  });

  it("renames, moves and captures", async () => {
    const page = createPage(db(), { title: "Old name" });
    const home = createPage(db(), { title: "Home for it" });
    expect((await call("update_page", { id: page.id, title: "New name", icon: "📝", parent_id: home.id })).data).toMatchObject({ title: "New name", icon: "📝", parent_id: home.id });
    const captured = (await call("add_to_inbox", { text: "Remember this" })).data;
    expect(getPage(db(), captured.id as string)!.title).toBe("Remember this");
    expect(getRow(db(), captured.id as string).row.title).toBe("Remember this");
  });
});

describe("writing Markdown", () => {
  it("keeps every line, as whatever block it reads as", async () => {
    // Let the connection finish starting up, since this test doesn't otherwise use it.
    await client.listTools();
    const doc = new Y.Doc();
    const blocks = markdownToBlocks("## Title\nPlain line\n- bullet\n* other\n- [ ] to do\n- [x] did\n1. first\n> quoted\n```\nnot code here\n```");
    doc.getXmlFragment(BODY_FIELD).insert(0, blocks);
    expect(doc.getXmlFragment(BODY_FIELD).toArray().map((node) => (node as Y.XmlElement).nodeName)).toEqual(["heading", "paragraph", "bulletList", "taskList", "orderedList", "blockquote", "paragraph", "paragraph", "paragraph"]);
    expect(doc.getXmlFragment(BODY_FIELD).toString()).toContain("not code here");
  });
});
