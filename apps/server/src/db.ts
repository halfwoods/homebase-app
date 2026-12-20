import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import * as Y from "yjs";

export type Db = Database.Database;

// What search finds in a row's cells. Option ids and page ids mean nothing to a person, so options are looked up by
// name, and relations are left out because the row at the other end is searchable itself.
// The first picture on a page that's stored here, which is what a gallery shows if a row has no cover of its own.
// Pictures on other sites don't count, because a gallery opening shouldn't reach out to them.
export function firstLocalImage(node: Y.XmlFragment | Y.XmlElement): string | null {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (child.nodeName === "image") {
      const src = child.getAttribute("src");
      if (typeof src === "string" && /^\/hb\/api\/files\/[0-9a-f]{64}$/.test(src)) return src;
    }
    const inside = firstLocalImage(child);
    if (inside) return inside;
  }
  return null;
}

export function cellSearchText(db: Db, pageId: string): string {
  const cells = db
    .prepare("SELECT c.value, p.type, p.config FROM cell c JOIN property p ON p.id = c.property_id WHERE c.page_id = ?")
    .all(pageId) as { value: string; type: string; config: string }[];
  const parts: string[] = [];
  for (const cell of cells) {
    const value = JSON.parse(cell.value) as unknown;
    if (["text", "url", "email", "phone", "location"].includes(cell.type) && typeof value === "string") parts.push(value);
    else if (cell.type === "number" && typeof value === "number") parts.push(String(value));
    else if (["select", "status", "multi_select"].includes(cell.type)) {
      const options = (JSON.parse(cell.config) as { options?: { id: string; name: string }[] }).options ?? [];
      for (const id of Array.isArray(value) ? value : [value]) parts.push(options.find((option) => option.id === id)?.name ?? "");
    } else if (cell.type === "date") parts.push((value as { start?: string }).start ?? "");
    else if (["person", "file", "created_by", "last_edited_by"].includes(cell.type) && Array.isArray(value)) parts.push(...(value as { name?: string }[]).map((item) => item.name ?? ""));
  }
  return parts.filter(Boolean).join("\n");
}

const MIGRATIONS: (string | ((db: Db) => void))[] = [
  `
  CREATE TABLE user (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE session (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE page (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    parent_id TEXT REFERENCES page(id),
    position REAL NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    icon TEXT,
    trashed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX page_parent ON page(parent_id, position);
  CREATE TABLE page_body (
    page_id TEXT PRIMARY KEY REFERENCES page(id),
    state BLOB NOT NULL,
    text TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE page_link (
    from_page TEXT NOT NULL REFERENCES page(id),
    to_page TEXT NOT NULL REFERENCES page(id),
    PRIMARY KEY (from_page, to_page)
  );
  CREATE INDEX page_link_to ON page_link(to_page);
  CREATE TABLE page_revision (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id TEXT NOT NULL REFERENCES page(id),
    title TEXT NOT NULL,
    state BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX page_revision_page ON page_revision(page_id, created_at);
  CREATE TABLE file (
    hash TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE VIRTUAL TABLE page_fts USING fts5(title, body, tokenize = 'porter unicode61');
  `,
  `
  ALTER TABLE page ADD COLUMN is_database INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE page ADD COLUMN database_id TEXT REFERENCES page(id);
  ALTER TABLE page ADD COLUMN linked_database_id TEXT REFERENCES page(id);
  CREATE INDEX page_database ON page(database_id, position);
  CREATE TRIGGER page_row_insert BEFORE INSERT ON page
    WHEN NEW.database_id IS NOT NULL AND NEW.parent_id IS NOT NEW.database_id
    BEGIN SELECT RAISE(ABORT, 'A row must stay inside its database'); END;
  CREATE TRIGGER page_row_update BEFORE UPDATE OF parent_id, database_id ON page
    WHEN NEW.database_id IS NOT NULL AND NEW.parent_id IS NOT NEW.database_id
    BEGIN SELECT RAISE(ABORT, 'A row must stay inside its database'); END;
  CREATE TABLE property (
    id TEXT PRIMARY KEY,
    database_id TEXT NOT NULL REFERENCES page(id),
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    position REAL NOT NULL
  );
  CREATE INDEX property_database ON property(database_id, position);
  CREATE TABLE cell (
    page_id TEXT NOT NULL REFERENCES page(id),
    property_id TEXT NOT NULL REFERENCES property(id) ON DELETE CASCADE,
    value TEXT NOT NULL,
    PRIMARY KEY (page_id, property_id)
  ) WITHOUT ROWID;
  CREATE INDEX cell_property ON cell(property_id);
  CREATE TABLE view (
    id TEXT PRIMARY KEY,
    database_id TEXT NOT NULL REFERENCES page(id),
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    position REAL NOT NULL
  );
  CREATE INDEX view_database ON view(database_id, position);
  CREATE TABLE schema_snapshot (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    database_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE import_source (
    source_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    page_id TEXT NOT NULL REFERENCES page(id),
    completed_at INTEGER
  );
  `,
  // What each page looked like when Notion last wrote it, which is how a later import tells a local edit
  // from content it put there itself. Before the first such write, the page's first revision serves.
  `
  CREATE TABLE import_baseline (
    page_id TEXT PRIMARY KEY REFERENCES page(id),
    body_hash TEXT NOT NULL,
    title TEXT NOT NULL
  );
  CREATE TABLE import_row_baseline (
    page_id TEXT PRIMARY KEY REFERENCES page(id),
    updated_at INTEGER NOT NULL
  );
  `,
  // Favorites and visits belong to a person, so they stay correct once guests exist.
  `
  ALTER TABLE page ADD COLUMN cover TEXT;
  CREATE TABLE favorite (
    user_id TEXT NOT NULL REFERENCES user(id),
    page_id TEXT NOT NULL REFERENCES page(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, page_id)
  ) WITHOUT ROWID;
  CREATE TABLE page_visit (
    user_id TEXT NOT NULL REFERENCES user(id),
    page_id TEXT NOT NULL REFERENCES page(id),
    visited_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, page_id)
  ) WITHOUT ROWID;
  CREATE INDEX page_visit_recent ON page_visit(user_id, visited_at);
  `,
  // A version of a row also records its cells, so an overwritten value can be brought back. Null on older
  // versions and on pages that aren't rows, where restoring leaves cells alone.
  `
  ALTER TABLE page_revision ADD COLUMN cells TEXT;
  `,
  // Rebuilt rather than altered, since a search table can't gain a column. Each row keeps its page's number, which is
  // how search finds its way back to the page. A version's cells also record which table they came from, because
  // a row can now move, and its old columns mean nothing in its new table.
  (db) => {
    db.exec("ALTER TABLE page_revision ADD COLUMN cells_database TEXT; UPDATE page_revision SET cells_database = (SELECT database_id FROM page WHERE page.id = page_revision.page_id) WHERE cells IS NOT NULL;");
    db.exec("DROP TABLE page_fts; CREATE VIRTUAL TABLE page_fts USING fts5(title, body, cells, tokenize = 'porter unicode61');");
    const insert = db.prepare("INSERT INTO page_fts (rowid, title, body, cells) VALUES (?, ?, ?, ?)");
    const pages = db.prepare("SELECT p.seq, p.id, p.title, COALESCE(b.text, '') AS body FROM page p LEFT JOIN page_body b ON b.page_id = p.id").all() as { seq: number; id: string; title: string; body: string }[];
    for (const page of pages) insert.run(page.seq, page.title, page.body, cellSearchText(db, page.id));
  },
  // Tokens are stored only as hashes, so a copy of the database can't be used to get in. Settings hold small per-person
  // choices, like how the sidebar is grouped.
  `
  CREATE TABLE api_token (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE user_setting (
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  ) WITHOUT ROWID;
  `,
  // What a link's page said about itself, kept here so a page full of bookmarks doesn't ask every site each time it opens.
  (db) => {
    db.exec(`
      CREATE TABLE link_preview (
        url TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        site TEXT NOT NULL DEFAULT '',
        image_hash TEXT,
        status TEXT NOT NULL,
        detail TEXT,
        fetched_at INTEGER NOT NULL,
        copy_hash TEXT,
        copy_at INTEGER,
        copy_refused TEXT
      ) WITHOUT ROWID;
      ALTER TABLE page_body ADD COLUMN first_image TEXT;
    `);
    const setImage = db.prepare("UPDATE page_body SET first_image = ? WHERE page_id = ?");
    for (const { page_id, state } of db.prepare("SELECT page_id, state FROM page_body").all() as { page_id: string; state: Buffer }[]) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, state);
      const image = firstLocalImage(doc.getXmlFragment("default"));
      if (image) setImage.run(image, page_id);
      doc.destroy();
    }
  },
  // Facts about this install rather than one person, like whether the first-run welcome has been seen.
  `
  CREATE TABLE IF NOT EXISTS app_setting (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) WITHOUT ROWID;
  `,
];

export function openDb(dataDir: string): Db {
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(join(dataDir, "homebase.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");
  const version = db.pragma("user_version", { simple: true }) as number;
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      const migration = MIGRATIONS[i]!;
      if (typeof migration === "string") db.exec(migration);
      else migration(db);
      db.pragma(`user_version = ${i + 1}`);
    })();
  }
  return db;
}
