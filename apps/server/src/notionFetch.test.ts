import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchNotion } from "./notionFetch.js";

const TOKEN = "test-token-value";
const STORAGE = "https://storage.example.test";

type Reply = { status?: number; headers?: Record<string, string>; json?: unknown; body?: string };
type Route = Reply | Reply[];

let cacheDir: string;
let calls: { url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }[];
let routes: Map<string, Route>;

const list = (results: unknown[], extra: Record<string, unknown> = {}): Reply => ({ json: { results, has_more: false, next_cursor: null, ...extra } });
const page = (id: string, extra: Record<string, unknown> = {}) => ({ object: "page", id, parent: { type: "workspace", workspace: true }, properties: {}, ...extra });
const block = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ object: "block", id, type, has_children: false, [type]: {}, ...extra });

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string> | undefined) ?? {}));
  calls.push({ url, method: init?.method ?? "GET", headers, ...(init?.body ? { body: JSON.parse(init.body as string) as Record<string, unknown> } : {}) });
  const parsed = new URL(url);
  parsed.searchParams.delete("page_size");
  parsed.searchParams.delete("start_cursor");
  const key = url.startsWith(STORAGE) ? `${parsed.origin}${parsed.pathname}` : `${parsed.pathname.replace("/v1", "")}${parsed.search}`;
  const route = routes.get(key);
  const reply = (Array.isArray(route) ? route.shift() : route) ?? (key.includes("/children") || key.startsWith("/comments") ? list([]) : { status: 404, json: { code: "object_not_found" } });
  return new Response(reply.body ?? JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200, headers: reply.headers ?? {} });
}) as typeof fetch;

const run = () => fetchNotion({ token: TOKEN, cacheDir, fetchImpl: fakeFetch, gapMs: 0, sleep: async () => undefined });
const open = () => new Database(join(cacheDir, "notion-api.db"), { readonly: true });

beforeEach(() => {
  cacheDir = mkdtempSync(join(tmpdir(), "homebase-fetch-"));
  calls = [];
  routes = new Map();
});

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("downloading from Notion", () => {
  it("follows pagination and nested blocks, keeping their order", async () => {
    routes.set("/search", [
      { json: { results: [page("p1")], has_more: true, next_cursor: "next one" } },
      { json: { results: [page("p2")], has_more: false, next_cursor: null } },
    ]);
    routes.set("/blocks/p1/children", [
      { json: { results: [block("b1", "paragraph"), block("b2", "toggle", { has_children: true })], has_more: true, next_cursor: "c2" } },
      { json: { results: [block("b3", "paragraph")], has_more: false, next_cursor: null } },
    ]);
    routes.set("/blocks/b2/children", list([block("b4", "paragraph")]));

    const report = await run();

    expect(report.queue.page).toEqual({ done: 2, failed: 0 });
    expect(report.blocks).toBe(4);
    expect(calls.filter((call) => call.url.endsWith("/search")).map((call) => call.body?.start_cursor)).toEqual([undefined, "next one"]);
    const db = open();
    expect(db.prepare("SELECT id FROM block WHERE parent_id = 'p1' ORDER BY position").all()).toEqual([{ id: "b1" }, { id: "b2" }, { id: "b3" }]);
    expect(db.prepare("SELECT parent_id FROM block WHERE id = 'b4'").get()).toEqual({ parent_id: "b2" });
    db.close();
  });

  it("finds pages and people only reachable through references", async () => {
    routes.set("/search", list([page("p1", { created_by: { object: "user", id: "u1" } })]));
    routes.set("/blocks/p1/children", list([
      block("c1", "child_page"),
      block("b1", "paragraph", { paragraph: { rich_text: [{ type: "mention", mention: { type: "page", page: { id: "m1" } } }] } }),
      block("l1", "link_to_page", { link_to_page: { type: "page_id", page_id: "l2" } }),
    ]));
    for (const id of ["c1", "m1", "l2"]) routes.set(`/pages/${id}`, { json: page(id) });
    routes.set("/users/u1", { json: { object: "user", id: "u1", name: "Sample Person" } });

    await run();

    const db = open();
    expect((db.prepare("SELECT id FROM object WHERE kind = 'page' ORDER BY id").all() as { id: string }[]).map((row) => row.id)).toEqual(["c1", "l2", "m1", "p1"]);
    expect(db.prepare("SELECT id FROM object WHERE kind = 'user'").all()).toEqual([{ id: "u1" }]);
    db.close();
  });

  it("reads databases, their rows and views, and complete relations", async () => {
    const relation = { id: "r%3Aid", type: "relation", relation: [{ id: "row2" }], has_more: true };
    routes.set("/search", list([{ object: "data_source", id: "ds1" }]));
    routes.set("/data_sources/ds1", { json: { object: "data_source", id: "ds1", parent: { type: "database_id", database_id: "db1" }, properties: { Other: { id: "r", type: "relation", relation: { data_source_id: "ds2" } } } } });
    routes.set("/data_sources/ds2", { json: { object: "data_source", id: "ds2", properties: {} } });
    routes.set("/databases/db1", { json: { object: "database", id: "db1", data_sources: [{ id: "ds1" }] } });
    routes.set("/data_sources/ds1/query", list([page("row1", { properties: { Other: relation } })], { request_status: { type: "complete" } }));
    routes.set("/data_sources/ds2/query", list([]));
    routes.set("/views?data_source_id=ds1", list([{ object: "view", id: "v1" }]));
    routes.set("/views?data_source_id=ds2", list([]));
    routes.set("/views?database_id=db1", list([{ object: "view", id: "v1" }]));
    routes.set("/views/v1", { json: { object: "view", id: "v1", type: "table" } });
    routes.set("/pages/row1/properties/r%3Aid", list([{ object: "property_item", type: "relation", relation: { id: "row2" } }, { object: "property_item", type: "relation", relation: { id: "row3" } }]));
    routes.set("/pages/row2", { json: page("row2") });
    routes.set("/pages/row3", { json: page("row3") });

    const report = await run();

    expect(report.queue.data_source).toEqual({ done: 2, failed: 0 });
    expect(report.queue.view).toEqual({ done: 1, failed: 0 });
    const db = open();
    expect(db.prepare("SELECT id FROM object WHERE kind = 'database'").all()).toEqual([{ id: "db1" }]);
    expect(db.prepare("SELECT id FROM object WHERE kind = 'page' AND id = 'row3'").get()).toEqual({ id: "row3" });
    expect((db.prepare("SELECT property_id, json FROM property_item").get() as { property_id: string }).property_id).toBe("r:id");
    db.close();
  });

  it("downloads files without sending the token to the storage host, and only once per stored file", async () => {
    const file = { type: "file", file: { url: `${STORAGE}/space/photo%20one.png?signature=abc`, expiry_time: "2026-11-02T10:00:00Z" } };
    routes.set("/search", list([page("p1")]));
    routes.set("/blocks/p1/children", list([block("i1", "image", { image: file }), block("i2", "image", { image: { ...file, file: { ...file.file, url: `${STORAGE}/space/photo%20one.png?signature=def` } } })]));
    routes.set(`${STORAGE}/space/photo%20one.png`, { body: "image bytes", headers: { "content-type": "image/png" } });

    const report = await run();

    expect(report.files).toBe(1);
    const storageCalls = calls.filter((call) => call.url.startsWith(STORAGE));
    expect(storageCalls).toHaveLength(1);
    expect(storageCalls[0]!.headers).toEqual({});
    const db = open();
    const blob = db.prepare("SELECT hash, name, mime, size FROM blob").get() as { hash: string; name: string; mime: string; size: number };
    expect(blob).toMatchObject({ name: "photo one.png", mime: "image/png", size: 11 });
    expect(readFileSync(join(cacheDir, "files", blob.hash.slice(0, 2), blob.hash), "utf8")).toBe("image bytes");
    expect(db.prepare("SELECT owner_id, path FROM file_use ORDER BY owner_id").all()).toEqual([{ owner_id: "i1", path: "image" }, { owner_id: "i2", path: "image" }]);
    db.close();
  });

  it("records a file that won't download and carries on", async () => {
    routes.set("/search", list([page("p1")]));
    routes.set("/blocks/p1/children", list([block("i1", "image", { image: { type: "file", file: { url: `${STORAGE}/gone.png?sig=1` } } }), block("b2", "paragraph")]));
    routes.set(`${STORAGE}/gone.png`, { status: 403 });

    const report = await run();

    expect(report).toMatchObject({ filesFailed: 1, files: 0, blocks: 2 });
    expect(existsSync(join(cacheDir, "files", "tmp"))).toBe(true);
    const db = open();
    expect(db.prepare("SELECT owner_id, reason FROM file_failure").all()).toEqual([{ owner_id: "i1", reason: "HTTP 403" }]);
    db.close();
  });

  it("reads a block again next run for a fresh link when its file failed", async () => {
    routes.set("/search", list([page("p1")]));
    routes.set("/blocks/p1/children", list([block("i1", "image", { image: { type: "file", file: { url: `${STORAGE}/old.png?sig=1` } } })]));
    routes.set(`${STORAGE}/old.png`, { status: 403 });
    expect((await run()).filesFailed).toBe(1);

    routes.set("/blocks/i1", { json: block("i1", "image", { image: { type: "file", file: { url: `${STORAGE}/fresh.png?sig=2` } } }) });
    routes.set(`${STORAGE}/fresh.png`, { body: "bytes", headers: { "content-type": "image/png" } });
    expect(await run()).toMatchObject({ filesFailed: 0, files: 1, blocks: 1 });
  });

  it("waits and retries when rate limited or Notion is overloaded", async () => {
    const waits: number[] = [];
    routes.set("/search", [{ status: 429, headers: { "retry-after": "7" } }, { status: 529 }, list([page("p1")])]);
    const report = await fetchNotion({ token: TOKEN, cacheDir, fetchImpl: fakeFetch, gapMs: 0, sleep: async (ms) => void waits.push(ms) });
    expect(report.queue.page).toEqual({ done: 1, failed: 0 });
    expect(waits[0]).toBe(7000);
  });

  it("records what the token can't read, and keeps going", async () => {
    routes.set("/search", list([page("p1")]));
    routes.set("/blocks/p1/children", list([block("c1", "child_page"), block("d1", "child_database")]));
    routes.set("/pages/c1", { status: 404 });
    routes.set("/databases/d1", { status: 400 });

    const report = await run();

    expect(report.queue.page).toEqual({ done: 1, failed: 1 });
    expect(report.queue.database).toEqual({ done: 0, failed: 1 });
  });

  it("stops on a rejected token, then resumes without repeating finished work", async () => {
    routes.set("/search", list([page("p1"), page("p2")]));
    routes.set("/blocks/p1/children", list([block("b1", "paragraph")]));
    routes.set("/comments?block_id=p1", list([]));
    routes.set("/blocks/p2/children", { status: 401 });

    await expect(run()).rejects.toThrow(/refused the token/);
    expect(calls.map((call) => call.url).join(" ")).not.toContain(TOKEN);

    calls = [];
    routes.set("/blocks/p2/children", list([block("b2", "paragraph")]));
    const report = await run();

    expect(report.blocks).toBe(2);
    expect(calls.some((call) => call.url.includes("/blocks/p1/children"))).toBe(false);
    expect(calls.some((call) => call.url.includes("/blocks/p2/children"))).toBe(true);
  });

  it("only ever writes to read-only query endpoints", async () => {
    routes.set("/search", list([{ object: "data_source", id: "ds1" }, page("p1")]));
    routes.set("/data_sources/ds1", { json: { object: "data_source", id: "ds1", properties: {} } });
    routes.set("/data_sources/ds1/query", list([]));
    routes.set("/views?data_source_id=ds1", list([]));
    await run();
    for (const call of calls.filter((c) => c.method !== "GET")) {
      expect(call.method).toBe("POST");
      expect(new URL(call.url).pathname).toMatch(/^\/v1\/(search|data_sources\/[^/]+\/query)$/);
    }
    expect(calls.filter((c) => c.method !== "GET").length).toBeGreaterThan(0);
  });

  it("keeps comments", async () => {
    routes.set("/search", list([page("p1")]));
    routes.set("/comments?block_id=p1", list([{ object: "comment", id: "cm1", rich_text: [] }]));
    await run();
    const db = open();
    expect(db.prepare("SELECT id, page_id FROM comment").all()).toEqual([{ id: "cm1", page_id: "p1" }]);
    db.close();
  });
});
