import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "./db.js";
import { createImportService, notionCachePaths, type ImportService } from "./imports.js";
import { listPages, searchPages } from "./pages.js";

let root: string;
let db: Db;
let service: ImportService;

// A Notion desktop cache with one page holding one paragraph. Everything in it is made up.
function makeCache(path: string): void {
  const source = new Database(path);
  source.exec(`
    CREATE TABLE block (id TEXT, type TEXT, properties TEXT, content TEXT, format TEXT, collection_id TEXT, parent_id TEXT, parent_table TEXT, alive INTEGER, moved_to_trash_time INTEGER, created_time INTEGER, last_edited_time INTEGER, created_by_id TEXT, last_edited_by_id TEXT);
    CREATE TABLE collection (id TEXT, name TEXT, schema TEXT, alive INTEGER);
    CREATE TABLE collection_view (id TEXT, type TEXT, name TEXT, parent_id TEXT, format TEXT, query2 TEXT, alive INTEGER);
    CREATE TABLE notion_user (id TEXT, name TEXT, given_name TEXT, family_name TEXT);
  `);
  const insert = source.prepare("INSERT INTO block VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 1, NULL, 1, 2, 'user-1', 'user-1')");
  insert.run("aaaaaaaa-0000-4000-8000-000000000001", "page", JSON.stringify({ title: [["Garden plans"]] }), JSON.stringify(["aaaaaaaa-0000-4000-8000-000000000002"]), "space-1", "space");
  insert.run("aaaaaaaa-0000-4000-8000-000000000002", "text", JSON.stringify({ title: [["Plant the tomatoes in May"]] }), null, "aaaaaaaa-0000-4000-8000-000000000001", "block");
  source.close();
}

type Reply = { status?: number; json?: unknown };
function fakeNotion(routes: Record<string, Reply>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const key = url.pathname.replace("/v1", "");
    const reply = routes[key] ?? (key.includes("/children") || key.startsWith("/comments") ? { json: { results: [], has_more: false, next_cursor: null } } : { status: 404, json: { code: "object_not_found" } });
    return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200 });
  }) as typeof fetch;
}

const API_PAGE = {
  object: "page",
  id: "bbbbbbbb-0000-4000-8000-000000000001",
  parent: { type: "workspace", workspace: true },
  created_time: "2026-01-01T00:00:00.000Z",
  last_edited_time: "2026-01-01T00:00:00.000Z",
  properties: { title: { id: "title", type: "title", title: [{ type: "text", plain_text: "Reading list", annotations: {} }] } },
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "homebase-imports-"));
  db = openDb(join(root, "data"));
});

afterEach(async () => {
  await service?.wait();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const make = (fetchImpl?: typeof fetch, cachePaths: string[] = []) =>
  (service = createImportService({ db: () => db, dataDir: join(root, "data"), workDir: join(root, "work"), cachePaths, ...(fetchImpl ? { fetchImpl } : {}), gapMs: 0 }));

describe("importing from the app", () => {
  it("knows where the Notion app keeps its cache on each system", () => {
    expect(notionCachePaths("darwin", "/home/someone", {})[0]).toBe("/home/someone/Library/Application Support/Notion/notion.db");
    expect(notionCachePaths("win32", "C:\\Users\\someone", { APPDATA: "C:\\Users\\someone\\AppData\\Roaming" })[0]).toContain("Notion");
    expect(notionCachePaths("linux", "/home/someone", {})[0]).toBe("/home/someone/.config/Notion/notion.db");
  });

  it("finds a cache only where one exists", () => {
    const cache = join(root, "notion.db");
    expect(make(undefined, [cache]).findCache()).toBeNull();
    makeCache(cache);
    expect(make(undefined, [join(root, "missing.db"), cache]).findCache()).toBe(cache);
  });

  it("imports the Notion app's cache, reports what came in, and leaves no copy behind", async () => {
    const cache = join(root, "notion.db");
    makeCache(cache);
    make();
    expect(service.start({ cachePath: cache }).state).toBe("running");
    await service.wait();
    const status = service.status();
    expect(status.state).toBe("done");
    expect(status.summary?.pages).toBe(1);
    expect(listPages(db).map((page) => page.title)).toEqual(["Garden plans"]);
    expect(searchPages(db, "tomatoes")).toHaveLength(1);
    expect(existsSync(join(root, "work")) ? readdirSync(join(root, "work")) : []).toEqual([]);
  });

  it("downloads with a token and adds what Notion sent", async () => {
    make(fakeNotion({ "/search": { json: { results: [API_PAGE], has_more: false, next_cursor: null } }, [`/pages/${API_PAGE.id}`]: { json: API_PAGE } }));
    service.start({ token: "a-made-up-token" });
    await service.wait();
    expect(service.status()).toMatchObject({ state: "done", error: null });
    expect(listPages(db).map((page) => page.title)).toContain("Reading list");
  });

  it("says plainly when Notion refuses the token", async () => {
    make(fakeNotion({ "/search": { status: 401, json: { code: "unauthorized" } } }));
    service.start({ token: "a-revoked-token" });
    await service.wait();
    expect(service.status()).toMatchObject({ state: "failed" });
    expect(service.status().error).toMatch(/refused the token/);
  });

  it("refuses to start with nothing to import, a missing file, or while one is running", async () => {
    const cache = join(root, "notion.db");
    makeCache(cache);
    make();
    expect(() => service.start({})).toThrow(/Choose/);
    expect(() => service.start({ cachePath: join(root, "nope.db") })).toThrow(/no file/);
    service.start({ cachePath: cache });
    expect(() => service.start({ cachePath: cache })).toThrow(/already running/);
    await service.wait();
  });
});
