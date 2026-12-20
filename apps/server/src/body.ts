import * as Y from "yjs";
import { firstLocalImage, type Db } from "./db.js";
import { insertRevision, snapshotIfDue, syncFts } from "./pages.js";

// TipTap's Collaboration extension stores the document in this fragment by default.
export const BODY_FIELD = "default";

const INTERNAL_LINK = /^(?:https?:\/\/[^/?#]+)?\/p\/([\w-]+)\/?(?:[?#].*)?$/;

// "Copy link" makes a full address. Stored links only count once the id is confirmed to be a real page, so an outside
// site's /p/ address can't pass for one of ours.
export function internalLinkTarget(href: unknown): string | undefined {
  return typeof href === "string" ? INTERNAL_LINK.exec(href)?.[1] : undefined;
}

export function projectBody(doc: Y.Doc): { text: string; links: string[] } {
  const parts: string[] = [];
  const links = new Set<string>();
  const walk = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText) => {
    if (node instanceof Y.XmlText) {
      for (const op of node.toDelta() as { insert?: unknown; attributes?: { link?: { href?: unknown } } }[]) {
        if (typeof op.insert === "string") parts.push(op.insert);
        const mentioned = internalLinkTarget(op.attributes?.link?.href);
        if (mentioned) links.add(mentioned);
      }
      return;
    }
    if (node instanceof Y.XmlElement) {
      const target = node.getAttribute("pageId");
      if (typeof target === "string") links.add(target);
    }
    for (const child of node.toArray()) {
      walk(child as Y.XmlElement | Y.XmlText);
    }
    if (node instanceof Y.XmlElement) parts.push("\n");
  };
  walk(doc.getXmlFragment(BODY_FIELD));
  return { text: parts.join("").trim(), links: [...links] };
}

export function appendParagraphs(doc: Y.Doc, lines: string[]): void {
  const fragment = doc.getXmlFragment(BODY_FIELD);
  const paragraphs = lines.map((line) => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(line)]);
    return paragraph;
  });
  doc.transact(() => fragment.insert(fragment.length, paragraphs));
}

export function loadBody(db: Db, pageId: string, doc: Y.Doc): void {
  const row = db.prepare("SELECT state FROM page_body WHERE page_id = ?").get(pageId) as { state: Buffer } | undefined;
  if (row) Y.applyUpdate(doc, row.state);
}

// State, search text and backlinks commit together so they can never disagree after a crash.
export function storeBody(db: Db, pageId: string, doc: Y.Doc, now = Date.now()): void {
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));
  const { text, links } = projectBody(doc);
  const image = firstLocalImage(doc.getXmlFragment(BODY_FIELD));
  db.transaction(() => {
    db.prepare(
      `INSERT INTO page_body (page_id, state, text, updated_at, first_image) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(page_id) DO UPDATE SET state = excluded.state, text = excluded.text, updated_at = excluded.updated_at, first_image = excluded.first_image`,
    ).run(pageId, state, text, now, image);
    db.prepare("DELETE FROM page_link WHERE from_page = ?").run(pageId);
    const insertLink = db.prepare("INSERT OR IGNORE INTO page_link (from_page, to_page) SELECT ?, id FROM page WHERE id = ?");
    for (const target of links) insertLink.run(pageId, target);
    db.prepare("UPDATE page SET updated_at = ? WHERE id = ?").run(now, pageId);
    syncFts(db, pageId);
    snapshotIfDue(db, pageId, state, now);
  })();
}

// Interval snapshots can lag by minutes, so this keeps recent edits recoverable across a restore.
export function snapshotRevision(db: Db, pageId: string, doc: Y.Doc, now = Date.now()): void {
  insertRevision(db, pageId, Buffer.from(Y.encodeStateAsUpdate(doc)), now);
}

export function listRevisions(db: Db, pageId: string): { id: number; title: string; created_at: number }[] {
  return db
    .prepare("SELECT id, title, created_at FROM page_revision WHERE page_id = ? ORDER BY created_at DESC, id DESC LIMIT 200")
    .all(pageId) as { id: number; title: string; created_at: number }[];
}

export interface StoredRevision {
  state: Buffer;
  title: string;
  cells: string | null;
  cells_database: string | null;
}

export function getRevision(db: Db, pageId: string, revisionId: number): StoredRevision | undefined {
  return db.prepare("SELECT state, title, cells, cells_database FROM page_revision WHERE id = ? AND page_id = ?").get(revisionId, pageId) as StoredRevision | undefined;
}

// Restoring replaces content through a normal edit, so clients holding older state merge
// forward onto the restored version instead of resurrecting what it replaced.
export function applyRevision(target: Y.Doc, state: Uint8Array): void {
  const source = new Y.Doc();
  Y.applyUpdate(source, state);
  const from = source.getXmlFragment(BODY_FIELD);
  const to = target.getXmlFragment(BODY_FIELD);
  target.transact(() => {
    if (to.length > 0) to.delete(0, to.length);
    to.insert(0, from.toArray().map((n) => (n as Y.XmlElement).clone()));
  });
  source.destroy();
}
