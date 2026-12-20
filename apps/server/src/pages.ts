import { randomUUID } from "node:crypto";
import * as Y from "yjs";
import { cellSearchText, type Db } from "./db.js";

export interface Page {
  id: string;
  parent_id: string | null;
  position: number;
  title: string;
  icon: string | null;
  cover: string | null;
  trashed_at: number | null;
  created_at: number;
  updated_at: number;
  is_database: number;
  database_id: string | null;
  linked_database_id: string | null;
}

const PAGE_COLUMNS = "id, parent_id, position, title, icon, cover, trashed_at, created_at, updated_at, is_database, database_id, linked_database_id";

// Rows belong to their database's views, so they stay out of the page tree. The trash lists only
// what was trashed directly: a subtree trashed together shows as its top page, not every row.
export function listPages(db: Db, trashed = false): Page[] {
  if (trashed) {
    return db
      .prepare(
        `SELECT ${PAGE_COLUMNS} FROM page p WHERE trashed_at IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM page parent WHERE parent.id = p.parent_id AND parent.trashed_at = p.trashed_at
         ) ORDER BY trashed_at DESC`,
      )
      .all() as Page[];
  }
  return db.prepare(`SELECT ${PAGE_COLUMNS} FROM page WHERE trashed_at IS NULL AND database_id IS NULL ORDER BY position`).all() as Page[];
}

export function pageAncestors(db: Db, id: string): { id: string; title: string; icon: string | null }[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE up(id, parent_id, title, icon, depth) AS (
         SELECT p.id, p.parent_id, p.title, p.icon, 0 FROM page p JOIN page child ON child.parent_id = p.id WHERE child.id = ?
         UNION ALL SELECT p.id, p.parent_id, p.title, p.icon, up.depth + 1 FROM page p JOIN up ON p.id = up.parent_id WHERE up.depth < 100
       ) SELECT id, title, icon FROM up ORDER BY depth DESC`,
    )
    .all(id) as { id: string; title: string; icon: string | null }[];
  return rows;
}

export function getPage(db: Db, id: string): Page | undefined {
  return db.prepare(`SELECT ${PAGE_COLUMNS} FROM page WHERE id = ?`).get(id) as Page | undefined;
}

export interface NewPage {
  id?: string;
  parent_id?: string | null;
  title?: string;
  icon?: string | null;
  is_database?: boolean;
  database_id?: string | null;
}

export function createPage(db: Db, input: NewPage): Page {
  const id = input.id ?? randomUUID();
  const parent = input.parent_id ?? null;
  const title = input.title ?? "";
  const now = Date.now();
  db.transaction(() => {
    const { next } = db
      .prepare("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM page WHERE parent_id IS ?")
      .get(parent) as { next: number };
    const { lastInsertRowid } = db
      .prepare("INSERT INTO page (id, parent_id, position, title, icon, created_at, updated_at, is_database, database_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, parent, next, title, input.icon ?? null, now, now, input.is_database ? 1 : 0, input.database_id ?? null);
    db.prepare("INSERT INTO page_fts (rowid, title, body, cells) VALUES (?, ?, '', '')").run(lastInsertRowid, title);
  })();
  return getPage(db, id)!;
}

export function isDescendant(db: Db, candidate: string, ancestor: string): boolean {
  const row = db
    .prepare(
      `WITH RECURSIVE up(id, parent_id) AS (
         SELECT id, parent_id FROM page WHERE id = ?
         UNION ALL SELECT p.id, p.parent_id FROM page p JOIN up ON p.id = up.parent_id
       ) SELECT 1 FROM up WHERE id = ? LIMIT 1`,
    )
    .get(candidate, ancestor);
  return row !== undefined;
}

const REVISION_INTERVAL_MS = 10 * 60 * 1000;
const EMPTY_BODY = Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()));

export function insertRevision(db: Db, pageId: string, state: Buffer, now: number): void {
  const page = getPage(db, pageId)!;
  let cells: string | null = null;
  if (page.database_id) {
    const stored = db.prepare("SELECT property_id, value FROM cell WHERE page_id = ?").all(pageId) as { property_id: string; value: string }[];
    cells = JSON.stringify(Object.fromEntries(stored.map(({ property_id, value }) => [property_id, JSON.parse(value) as unknown])));
  }
  db.prepare("INSERT INTO page_revision (page_id, title, state, cells, cells_database, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(pageId, page.title, state, cells, cells === null ? null : page.database_id, now);
}

// One version per page per ten minutes, shared with body edits.
function revisionIsDue(db: Db, pageId: string, now: number): boolean {
  const last = db.prepare("SELECT MAX(created_at) AS at FROM page_revision WHERE page_id = ?").get(pageId) as { at: number | null };
  return last.at === null || now - last.at >= REVISION_INTERVAL_MS;
}

export function snapshotIfDue(db: Db, pageId: string, state: Buffer, now: number): void {
  if (revisionIsDue(db, pageId, now)) insertRevision(db, pageId, state, now);
}

// Taken before a title or cell is overwritten, so the old value is what the version records.
export function snapshotBeforeChange(db: Db, pageId: string, now = Date.now()): void {
  if (!revisionIsDue(db, pageId, now)) return;
  const body = db.prepare("SELECT state FROM page_body WHERE page_id = ?").get(pageId) as { state: Buffer } | undefined;
  insertRevision(db, pageId, body?.state ?? EMPTY_BODY, now);
}

export class MoveCycleError extends Error {}
export class PageRuleError extends Error {}

export function updatePage(
  db: Db,
  id: string,
  patch: { title?: string; icon?: string | null; cover?: string | null; parent_id?: string | null; position?: number },
): Page {
  db.transaction(() => {
    if (patch.parent_id && isDescendant(db, patch.parent_id, id)) throw new MoveCycleError();
    const page = getPage(db, id)!;
    if (patch.parent_id !== undefined && patch.parent_id !== page.parent_id) {
      if (page.database_id) throw new PageRuleError("A row can't be moved out of its database");
      if (patch.parent_id && getPage(db, patch.parent_id)?.is_database) throw new PageRuleError("A page can't be moved into a database");
      if (patch.parent_id && getPage(db, patch.parent_id)?.trashed_at) throw new PageRuleError("That page is in the trash");
    }
    if (patch.title !== undefined && patch.title !== page.title) snapshotBeforeChange(db, id);
    db.prepare("UPDATE page SET title = ?, icon = ?, cover = ?, parent_id = ?, position = ?, updated_at = ? WHERE id = ?").run(
      patch.title ?? page.title,
      patch.icon === undefined ? page.icon : patch.icon,
      patch.cover === undefined ? page.cover : patch.cover,
      patch.parent_id === undefined ? page.parent_id : patch.parent_id,
      patch.position ?? page.position,
      Date.now(),
      id,
    );
    if (patch.title !== undefined) syncFts(db, id);
  })();
  return getPage(db, id)!;
}

// A shared timestamp marks everything trashed together, so restoring a page brings back
// its subtree without reviving children that were trashed separately beforehand.
export function trashPage(db: Db, id: string): void {
  db.prepare(
    `WITH RECURSIVE tree(id) AS (
       SELECT id FROM page WHERE id = ?
       UNION ALL SELECT p.id FROM page p JOIN tree ON p.parent_id = tree.id WHERE p.trashed_at IS NULL
     ) UPDATE page SET trashed_at = ? WHERE id IN tree`,
  ).run(id, Date.now());
}

export function restorePage(db: Db, id: string): void {
  db.transaction(() => {
    const page = getPage(db, id)!;
    if (page.database_id && getPage(db, page.database_id)?.trashed_at) throw new PageRuleError("Restore the database first");
    db.prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM page WHERE id = ?
         UNION ALL SELECT p.id FROM page p JOIN tree ON p.parent_id = tree.id WHERE p.trashed_at = ?
       ) UPDATE page SET trashed_at = NULL WHERE id IN tree`,
    ).run(id, page.trashed_at);
    // The old parent may still be in the trash; surface the page at the top level instead of hiding it.
    if (!page.database_id && page.parent_id && getPage(db, page.parent_id)?.trashed_at) {
      db.prepare("UPDATE page SET parent_id = NULL WHERE id = ?").run(id);
    }
  })();
}

export class TrashConflictError extends Error {}

// Permanently removes everything in the trash. Files stay on disk, since other pages and old versions can share them.
export function emptyTrash(db: Db): { pages: number } {
  return db.transaction(() => {
    const doomed = db.prepare("SELECT id, seq FROM page WHERE trashed_at IS NOT NULL").all() as { id: string; seq: number }[];
    if (doomed.length === 0) return { pages: 0 };
    db.exec("CREATE TEMP TABLE doomed_page (id TEXT PRIMARY KEY)");
    try {
      const add = db.prepare("INSERT INTO doomed_page (id) VALUES (?)");
      for (const { id } of doomed) add.run(id);
      // A live row can't outlive its database, and nothing can decide that for the person emptying the trash.
      const stranded = db.prepare("SELECT COUNT(*) AS n FROM page WHERE trashed_at IS NULL AND database_id IN doomed_page").get() as { n: number };
      if (stranded.n > 0) throw new TrashConflictError(`${stranded.n} live rows belong to a table in the trash. Restore it or trash them first.`);
      // Anything else still live under a trashed page moves up to the top level, where it can be found.
      db.exec(`
        UPDATE page SET parent_id = NULL WHERE trashed_at IS NULL AND parent_id IN doomed_page;
        UPDATE page SET linked_database_id = NULL WHERE trashed_at IS NULL AND linked_database_id IN doomed_page;
        DELETE FROM page_link WHERE from_page IN doomed_page OR to_page IN doomed_page;
        DELETE FROM page_revision WHERE page_id IN doomed_page;
        DELETE FROM page_body WHERE page_id IN doomed_page;
        DELETE FROM cell WHERE page_id IN doomed_page;
        DELETE FROM property WHERE database_id IN doomed_page;
        DELETE FROM view WHERE database_id IN doomed_page;
        DELETE FROM schema_snapshot WHERE database_id IN doomed_page;
        DELETE FROM favorite WHERE page_id IN doomed_page;
        DELETE FROM page_visit WHERE page_id IN doomed_page;
        DELETE FROM import_source WHERE page_id IN doomed_page;
        DELETE FROM import_baseline WHERE page_id IN doomed_page;
        DELETE FROM import_row_baseline WHERE page_id IN doomed_page;
      `);
      // A link to something gone for good can never come back, unlike one to a page that's only in the trash.
      const relations = db.prepare("SELECT c.page_id, c.property_id, c.value FROM cell c JOIN property p ON p.id = c.property_id WHERE p.type = 'relation'").all() as { page_id: string; property_id: string; value: string }[];
      const gone = new Set(doomed.map(({ id }) => id));
      const setCellValue = db.prepare("UPDATE cell SET value = ? WHERE page_id = ? AND property_id = ?");
      const dropCell = db.prepare("DELETE FROM cell WHERE page_id = ? AND property_id = ?");
      for (const { page_id, property_id, value } of relations) {
        const ids = JSON.parse(value) as string[];
        const kept = ids.filter((id) => !gone.has(id));
        if (kept.length === ids.length) continue;
        if (kept.length === 0) dropCell.run(page_id, property_id);
        else setCellValue.run(JSON.stringify(kept), page_id, property_id);
      }
      const dropSearch = db.prepare("DELETE FROM page_fts WHERE rowid = ?");
      for (const { seq } of doomed) dropSearch.run(seq);
      db.exec("DELETE FROM page WHERE id IN doomed_page");
    } finally {
      db.exec("DROP TABLE doomed_page");
    }
    return { pages: doomed.length };
  })();
}

export function syncFts(db: Db, id: string): void {
  const row = db
    .prepare("SELECT p.seq, p.title, COALESCE(b.text, '') AS body FROM page p LEFT JOIN page_body b ON b.page_id = p.id WHERE p.id = ?")
    .get(id) as { seq: number; title: string; body: string };
  db.prepare("DELETE FROM page_fts WHERE rowid = ?").run(row.seq);
  db.prepare("INSERT INTO page_fts (rowid, title, body, cells) VALUES (?, ?, ?, ?)").run(row.seq, row.title, row.body, cellSearchText(db, id));
}

export type PageWithPath = Page & { path: string[] };

const pathOf = (db: Db, id: string): string[] => pageAncestors(db, id).map((ancestor) => ancestor.title || "Untitled");

export function searchPages(db: Db, query: string): { id: string; title: string; icon: string | null; snippet: string; path: string[] }[] {
  const terms = query.match(/[\p{L}\p{N}_]+/gu);
  if (!terms) return [];
  // Quoting each term stops user input being parsed as FTS5 query syntax.
  const match = terms.map((t) => `"${t}"*`).join(" ");
  const found = db
    .prepare(
      `SELECT p.id, p.title, p.icon, snippet(page_fts, -1, '', '', ' … ', 16) AS snippet
       FROM page_fts JOIN page p ON p.seq = page_fts.rowid
       WHERE page_fts MATCH ? AND p.trashed_at IS NULL
       ORDER BY bm25(page_fts, 5.0, 1.0, 1.0) LIMIT 30`,
    )
    .all(match) as { id: string; title: string; icon: string | null; snippet: string }[];
  // The title's already showing, so a match that's only in the title has nothing more to say.
  return found.map((result) => ({ ...result, snippet: result.snippet === result.title ? "" : result.snippet, path: pathOf(db, result.id) }));
}

export function listTrash(db: Db): (PageWithPath & { count: number })[] {
  const count = db.prepare(
    `WITH RECURSIVE tree(id) AS (
       SELECT id FROM page WHERE id = ?
       UNION ALL SELECT p.id FROM page p JOIN tree ON p.parent_id = tree.id WHERE p.trashed_at = ?
     ) SELECT COUNT(*) AS n FROM tree`,
  );
  return listPages(db, true).map((page) => ({ ...page, path: pathOf(db, page.id), count: (count.get(page.id, page.trashed_at) as { n: number }).n }));
}

const KEPT_VISITS = 50;
const HOME_RECENTS = 12;

export function recordVisit(db: Db, userId: string, pageId: string): void {
  db.transaction(() => {
    db.prepare(
      "INSERT INTO page_visit (user_id, page_id, visited_at) VALUES (?, ?, ?) ON CONFLICT(user_id, page_id) DO UPDATE SET visited_at = excluded.visited_at",
    ).run(userId, pageId, Date.now());
    db.prepare(
      `DELETE FROM page_visit WHERE user_id = ? AND page_id NOT IN (
         SELECT page_id FROM page_visit WHERE user_id = ? ORDER BY visited_at DESC LIMIT ?
       )`,
    ).run(userId, userId, KEPT_VISITS);
  })();
}

export function setFavorite(db: Db, userId: string, pageId: string, favorite: boolean): void {
  if (favorite) db.prepare("INSERT OR IGNORE INTO favorite (user_id, page_id, created_at) VALUES (?, ?, ?)").run(userId, pageId, Date.now());
  else db.prepare("DELETE FROM favorite WHERE user_id = ? AND page_id = ?").run(userId, pageId);
}

export function homeFor(db: Db, userId: string): { favorites: PageWithPath[]; recent: PageWithPath[] } {
  const columns = PAGE_COLUMNS.split(", ").map((column) => `p.${column}`).join(", ");
  const withPath = (pages: Page[]) => pages.map((page) => ({ ...page, path: pathOf(db, page.id) }));
  const favorites = db
    .prepare(`SELECT ${columns} FROM favorite f JOIN page p ON p.id = f.page_id WHERE f.user_id = ? AND p.trashed_at IS NULL ORDER BY f.created_at`)
    .all(userId) as Page[];
  const visited = db
    .prepare(`SELECT ${columns} FROM page_visit v JOIN page p ON p.id = v.page_id WHERE v.user_id = ? AND p.trashed_at IS NULL ORDER BY v.visited_at DESC LIMIT ?`)
    .all(userId, HOME_RECENTS) as Page[];
  // Before anything has been opened, what was last edited is the best guess at what matters.
  const recent = visited.length > 0 ? visited : (db.prepare(`SELECT ${PAGE_COLUMNS} FROM page WHERE trashed_at IS NULL ORDER BY updated_at DESC LIMIT ?`).all(HOME_RECENTS) as Page[]);
  return { favorites: withPath(favorites), recent: withPath(recent) };
}

export function backlinks(db: Db, id: string): { id: string; title: string }[] {
  return db
    .prepare(
      `SELECT p.id, p.title FROM page_link l JOIN page p ON p.id = l.from_page
       WHERE l.to_page = ? AND p.trashed_at IS NULL ORDER BY p.title`,
    )
    .all(id) as { id: string; title: string }[];
}
