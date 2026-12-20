import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import Database from "better-sqlite3";

const API = "https://api.notion.com/v1";
const API_VERSION = "2026-03-11";
// Notion allows 180 requests a minute on most plans, across a fixed one-minute window.
const MIN_GAP_MS = 340;
const MAX_ATTEMPTS = 8;
const PAGE_SIZE = 100;
// The page object leaves out people and relations past this many, and doesn't always flag it.
const INLINE_LIMIT = 25;
const READ_ONLY_POSTS = /^\/(?:search|data_sources\/[^/]+\/query)$/;

type Json = Record<string, unknown>;
type Fetch = typeof fetch;

export interface FetchOptions {
  token: string;
  cacheDir: string;
  fetchImpl?: Fetch;
  gapMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface FetchReport {
  queue: Record<string, { done: number; failed: number }>;
  blocks: number;
  files: number;
  filesFailed: number;
  bytes: number;
  incompleteQueries: number;
}

class NotionAuthError extends Error {}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export const openCache = (cacheDir: string) => {
  mkdirSync(cacheDir, { recursive: true });
  const db = new Database(join(cacheDir, "notion-api.db"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS queue (kind TEXT NOT NULL, id TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, failure TEXT, PRIMARY KEY (kind, id));
    CREATE INDEX IF NOT EXISTS queue_next ON queue (done, priority);
    CREATE TABLE IF NOT EXISTS object (kind TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (kind, id));
    CREATE TABLE IF NOT EXISTS block (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, position INTEGER NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS block_parent ON block (parent_id, position);
    CREATE TABLE IF NOT EXISTS property_item (page_id TEXT NOT NULL, property_id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (page_id, property_id));
    CREATE TABLE IF NOT EXISTS comment (id TEXT PRIMARY KEY, page_id TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS blob (url_path TEXT PRIMARY KEY, hash TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS file_use (owner_id TEXT NOT NULL, path TEXT NOT NULL, url_path TEXT NOT NULL, PRIMARY KEY (owner_id, path));
    CREATE TABLE IF NOT EXISTS file_failure (owner_id TEXT NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (owner_id, path));
    CREATE TABLE IF NOT EXISTS note (key TEXT PRIMARY KEY, count INTEGER NOT NULL);
  `);
  return db;
};

// Reads everything the token can see into a local folder, and changes nothing in Notion.
// Progress is kept in the cache, so an interrupted run carries on where it stopped.
export async function fetchNotion(options: FetchOptions): Promise<FetchReport> {
  const { token, cacheDir, fetchImpl = fetch, gapMs = MIN_GAP_MS, log = () => undefined } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const db = openCache(cacheDir);

  const enqueueStatement = db.prepare("INSERT OR IGNORE INTO queue (kind, id, priority) VALUES (?, ?, ?)");
  const enqueue = (kind: string, id: unknown, priority = 0) => {
    if (typeof id === "string" && id) enqueueStatement.run(kind, id, priority);
  };
  const settle = db.prepare("INSERT INTO queue (kind, id, done, failure) VALUES (?, ?, 1, ?) ON CONFLICT (kind, id) DO UPDATE SET done = 1, failure = excluded.failure");
  const storeObject = db.prepare("INSERT OR REPLACE INTO object (kind, id, json) VALUES (?, ?, ?)");
  const storeBlock = db.prepare("INSERT OR REPLACE INTO block (id, parent_id, position, json) VALUES (?, ?, ?, ?)");
  const bump = db.prepare("INSERT INTO note (key, count) VALUES (?, 1) ON CONFLICT (key) DO UPDATE SET count = count + 1");

  let lastCall = 0;
  const pace = async () => {
    const wait = lastCall + gapMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
  };

  // Returns null for what the token can't read, which is recorded on the queue item rather than stopping the run.
  let lastFailure: string | null = null;
  const call = async (path: string, body?: Json): Promise<Json | null> => {
    if (body && !READ_ONLY_POSTS.test(path)) throw new Error(`Refusing a write to Notion: ${path}`);
    lastFailure = null;
    for (let attempt = 1; ; attempt++) {
      await pace();
      let retryAfter = 0;
      try {
        const response = await fetchImpl(`${API}${path}`, {
          method: body ? "POST" : "GET",
          headers: { Authorization: `Bearer ${token}`, "Notion-Version": API_VERSION, ...(body ? { "Content-Type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (response.ok) return (await response.json()) as Json;
        if (response.status === 401) throw new NotionAuthError("Notion refused the token. It may have expired or been revoked.");
        if (response.status !== 429 && response.status < 500) {
          lastFailure = `HTTP ${response.status}`;
          return null;
        }
        lastFailure = `HTTP ${response.status}`;
        retryAfter = Number(response.headers.get("retry-after")) || 0;
      } catch (error) {
        if (error instanceof NotionAuthError) throw error;
        lastFailure = "network error";
      }
      if (attempt >= MAX_ATTEMPTS) return null;
      await sleep(Math.max(retryAfter * 1000, 2 ** attempt * 500));
    }
  };

  const paged = async (path: string, body: Json | undefined, each: (item: Json) => void | Promise<void>, onPage?: (page: Json) => void): Promise<boolean> => {
    let cursor: unknown = undefined;
    do {
      const separator = path.includes("?") ? "&" : "?";
      const page = body
        ? await call(path, { ...body, page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) })
        : await call(`${path}${separator}page_size=${PAGE_SIZE}${cursor ? `&start_cursor=${encodeURIComponent(String(cursor))}` : ""}`);
      if (!page) return false;
      onPage?.(page);
      for (const item of (page.results as Json[] | undefined) ?? []) await each(item);
      cursor = page.has_more ? page.next_cursor : undefined;
    } while (cursor);
    return true;
  };

  const blobDir = (hash: string) => join(cacheDir, "files", hash.slice(0, 2));

  const download = async (ownerId: string, path: string, url: string, declaredName: unknown): Promise<void> => {
    const parsed = new URL(url);
    const urlPath = `${parsed.host}${parsed.pathname}`;
    const known = db.prepare("SELECT 1 FROM blob WHERE url_path = ?").get(urlPath);
    if (!known) {
      const tmp = join(cacheDir, "files", "tmp", randomUUID());
      mkdirSync(dirname(tmp), { recursive: true });
      try {
        // No headers at all: these are signed storage links, and the Notion token must never reach that host.
        const response = await fetchImpl(url);
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        const hasher = createHash("sha256");
        let size = 0;
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            hasher.update(chunk);
            size += chunk.length;
            done(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(response.body as WebReadableStream), counter, createWriteStream(tmp));
        const hash = hasher.digest("hex");
        mkdirSync(blobDir(hash), { recursive: true });
        renameSync(tmp, join(blobDir(hash), hash));
        const fallback = decodeURIComponent(parsed.pathname.split("/").at(-1) ?? "") || "file";
        const name = typeof declaredName === "string" && declaredName ? declaredName : fallback;
        db.prepare("INSERT OR REPLACE INTO blob (url_path, hash, name, mime, size) VALUES (?, ?, ?, ?, ?)").run(urlPath, hash, name, response.headers.get("content-type") ?? "application/octet-stream", size);
      } catch (error) {
        rmSync(tmp, { force: true });
        db.prepare("INSERT OR REPLACE INTO file_failure (owner_id, path, reason) VALUES (?, ?, ?)").run(ownerId, path, (error as Error).message);
        return;
      }
    }
    db.prepare("DELETE FROM file_failure WHERE owner_id = ? AND path = ?").run(ownerId, path);
    db.prepare("INSERT OR REPLACE INTO file_use (owner_id, path, url_path) VALUES (?, ?, ?)").run(ownerId, path, urlPath);
  };

  // One walk finds every reference, because mentions, people and files can sit inside any block or property.
  const scan = async (ownerId: string, value: unknown, path: string): Promise<void> => {
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) await scan(ownerId, item, `${path}[${index}]`);
      return;
    }
    if (!isObject(value)) return;
    if (value.object === "user") enqueue("user", value.id);
    if (value.type === "file" && isObject(value.file) && typeof value.file.url === "string") {
      await download(ownerId, path, value.file.url, value.name);
      return;
    }
    if (value.type === "mention" && isObject(value.mention)) {
      const mention = value.mention;
      if (isObject(mention.page)) enqueue("page", mention.page.id);
      if (isObject(mention.database)) enqueue("database", mention.database.id);
    }
    for (const [key, child] of Object.entries(value)) await scan(ownerId, child, path ? `${path}.${key}` : key);
  };

  const followParent = (parent: unknown) => {
    if (!isObject(parent)) return;
    enqueue("page", parent.page_id);
    enqueue("database", parent.database_id);
    enqueue("data_source", parent.data_source_id);
  };

  const storePage = async (page: Json): Promise<void> => {
    const id = page.id as string;
    storeObject.run("page", id, JSON.stringify(page));
    settle.run("page", id, null);
    enqueue("children", id);
    enqueue("comments", id, 1);
    followParent(page.parent);
    await scan(id, { icon: page.icon, cover: page.cover, created_by: page.created_by, last_edited_by: page.last_edited_by, properties: page.properties }, "");
    for (const [, property] of Object.entries((page.properties as Record<string, Json> | undefined) ?? {})) {
      if (property.type === "relation") for (const target of (property.relation as { id: string }[] | undefined) ?? []) enqueue("page", target.id);
      const inline = (property[property.type as string] as unknown[] | undefined)?.length ?? 0;
      const mayBeCut = (property.type === "relation" || property.type === "people") && inline >= INLINE_LIMIT;
      if (property.has_more === true || mayBeCut) enqueue("property", `${id}|${property.id as string}`);
    }
  };

  const storeBlockTree = async (block: Json, parentId: string, position: number): Promise<void> => {
    const id = block.id as string;
    storeBlock.run(id, parentId, position, JSON.stringify(block));
    bump.run(`block:${String(block.type)}`);
    const type = block.type as string;
    await scan(id, { [type]: block[type], created_by: block.created_by, last_edited_by: block.last_edited_by }, "");
    if (type === "child_page") enqueue("page", id);
    else if (type === "child_database") enqueue("database", id);
    else if (block.has_children) enqueue("children", id);
    if (type === "link_to_page" && isObject(block.link_to_page)) {
      enqueue("page", block.link_to_page.page_id);
      enqueue("database", block.link_to_page.database_id);
    }
  };

  const handlers: Record<string, (id: string) => Promise<boolean>> = {
    search: () => paged("/search", {}, async (item) => {
      if (item.object === "page") await storePage(item);
      else enqueue("data_source", item.id);
    }),
    page: async (id) => {
      const page = await call(`/pages/${id}`);
      if (!page) return false;
      await storePage(page);
      return true;
    },
    block: async (id) => {
      const place = db.prepare("SELECT parent_id, position FROM block WHERE id = ?").get(id) as { parent_id: string; position: number } | undefined;
      const block = place ? await call(`/blocks/${id}`) : null;
      if (!place || !block) return false;
      await storeBlockTree(block, place.parent_id, place.position);
      return true;
    },
    children: async (id) => {
      let position = 0;
      return paged(`/blocks/${id}/children`, undefined, (block) => storeBlockTree(block, id, position++));
    },
    database: async (id) => {
      const database = await call(`/databases/${id}`);
      if (!database) return false;
      storeObject.run("database", id, JSON.stringify(database));
      followParent(database.parent);
      for (const source of (database.data_sources as { id: string }[] | undefined) ?? []) enqueue("data_source", source.id);
      enqueue("database_views", id);
      return true;
    },
    data_source: async (id) => {
      const source = await call(`/data_sources/${id}`);
      if (!source) return false;
      storeObject.run("data_source", id, JSON.stringify(source));
      followParent(source.parent);
      followParent(source.database_parent);
      enqueue("rows", id);
      enqueue("source_views", id);
      for (const property of Object.values((source.properties as Record<string, Json> | undefined) ?? {})) {
        if (property.type === "relation" && isObject(property.relation)) enqueue("data_source", property.relation.data_source_id);
      }
      return true;
    },
    rows: (id) => paged(`/data_sources/${id}/query`, {}, storePage, (page) => {
      if (isObject(page.request_status) && page.request_status.type === "incomplete") bump.run("incomplete_query");
    }),
    source_views: (id) => paged(`/views?data_source_id=${id}`, undefined, (view) => enqueue("view", view.id)),
    database_views: (id) => paged(`/views?database_id=${id}`, undefined, (view) => enqueue("view", view.id)),
    view: async (id) => {
      const view = await call(`/views/${id}`);
      if (!view) return false;
      storeObject.run("view", id, JSON.stringify(view));
      return true;
    },
    user: async (id) => {
      const user = await call(`/users/${id}`);
      if (!user) return false;
      storeObject.run("user", id, JSON.stringify(user));
      return true;
    },
    property: async (key) => {
      const [pageId, propertyId] = key.split("|") as [string, string];
      const items: Json[] = [];
      const ok = await paged(`/pages/${pageId}/properties/${propertyId}`, undefined, (item) => void items.push(item));
      if (!ok) return false;
      db.prepare("INSERT OR REPLACE INTO property_item (page_id, property_id, json) VALUES (?, ?, ?)").run(pageId, decodeURIComponent(propertyId), JSON.stringify(items));
      for (const item of items) {
        if (item.type === "relation" && isObject(item.relation)) enqueue("page", item.relation.id);
        await scan(pageId, item, `property_item.${propertyId}`);
      }
      return true;
    },
    comments: (id) => paged(`/comments?block_id=${id}`, undefined, async (comment) => {
      db.prepare("INSERT OR REPLACE INTO comment (id, page_id, json) VALUES (?, ?, ?)").run(comment.id, id, JSON.stringify(comment));
      await scan(id, comment, `comment.${comment.id as string}`);
    }),
  };

  // What failed last time gets another chance, because the merge won't replace a page it only partly read.
  db.prepare("UPDATE queue SET done = 0, failure = NULL WHERE failure IS NOT NULL").run();
  // A file's signed link has long expired by the next run, so its owner is read again for a fresh one.
  const requeue = db.prepare("INSERT INTO queue (kind, id) VALUES (?, ?) ON CONFLICT (kind, id) DO UPDATE SET done = 0, failure = NULL");
  for (const { owner_id: owner } of db.prepare("SELECT DISTINCT owner_id FROM file_failure").all() as { owner_id: string }[]) {
    requeue.run(db.prepare("SELECT 1 FROM object WHERE kind = 'page' AND id = ?").get(owner) ? "page" : "block", owner);
  }
  enqueue("search", "all");
  const next = db.prepare("SELECT kind, id FROM queue WHERE done = 0 ORDER BY priority, rowid LIMIT 1");
  const pending = db.prepare("SELECT COUNT(*) AS n FROM queue WHERE done = 0");
  let handled = 0;
  try {
    for (let item = next.get() as { kind: string; id: string } | undefined; item; item = next.get() as typeof item) {
      const ok = await handlers[item.kind]!(item.id);
      settle.run(item.kind, item.id, ok ? null : (lastFailure ?? "unreadable"));
      handled += 1;
      if (handled % 250 === 0) log(`${new Date().toISOString()} handled ${handled}, ${(pending.get() as { n: number }).n} waiting`);
    }

    const queue: FetchReport["queue"] = {};
    for (const row of db.prepare("SELECT kind, SUM(failure IS NULL) AS done, SUM(failure IS NOT NULL) AS failed FROM queue GROUP BY kind").all() as { kind: string; done: number; failed: number }[]) {
      queue[row.kind] = { done: row.done, failed: row.failed };
    }
    const count = (sql: string) => (db.prepare(sql).get() as { n: number | null } | undefined)?.n ?? 0;
    return {
      queue,
      blocks: count("SELECT COUNT(*) AS n FROM block"),
      files: count("SELECT COUNT(DISTINCT hash) AS n FROM blob"),
      filesFailed: count("SELECT COUNT(*) AS n FROM file_failure"),
      bytes: count("SELECT SUM(size) AS n FROM (SELECT DISTINCT hash, size FROM blob)"),
      incompleteQueries: count("SELECT count AS n FROM note WHERE key = 'incomplete_query'"),
    };
  } finally {
    db.close();
  }
}
