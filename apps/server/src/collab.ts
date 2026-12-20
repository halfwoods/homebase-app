import { Hocuspocus, type Connection, type Document } from "@hocuspocus/server";
import * as Y from "yjs";
import { loadBody, storeBody } from "./body.js";
import type { Db } from "./db.js";
import { getPage } from "./pages.js";

const RETRY_CHECK_MS = 500;
const RETRY_MAX_MS = 60_000;
const DRAIN_ROUNDS = 5;
const storeId = (name: string) => `onStoreDocument-${name}`;

export type SaveNotice = { type: "save-failed" } | { type: "save-ok" } | { type: "saved"; seq: number };

const say = (notice: SaveNotice) => JSON.stringify(notice);

function askedSeq(payload: string): number | null {
  try {
    const message = JSON.parse(payload) as { type?: unknown; seq?: unknown };
    return message.type === "saved?" && typeof message.seq === "number" ? message.seq : null;
  } catch {
    return null;
  }
}

// Hocuspocus acknowledges an edit when it arrives, not when it's on disk, and it never retries a store that failed.
// So this tracks what the database doesn't hold yet, keeps those documents in memory, retries them, and only tells
// a browser "saved" once that's true.
export function createCollab(db: Db, options: { retryFirstMs?: number } = {}) {
  const { retryFirstMs = 2000 } = options;
  const unstored = new Set<string>();
  const retries = new Map<string, { attempts: number; nextAt: number }>();
  const waiting = new Map<string, Map<Connection, number>>();

  const answer = (name: string) => {
    for (const [connection, seq] of waiting.get(name) ?? []) {
      // The socket may have gone since it asked, and the browser asks again when it reconnects.
      try {
        connection.sendStateless(say({ type: "saved", seq }));
      } catch {
        continue;
      }
    }
    waiting.delete(name);
  };

  const save = (document: Document) => {
    const { name } = document;
    // A last message can still be working its way through after shutdown. Its browser sends it again on reconnecting.
    if (!db.open) return;
    // Emptied from the trash while still in memory, so there's nowhere for it to go and nothing to keep trying.
    if (!getPage(db, name)) {
      unstored.delete(name);
      retries.delete(name);
      answer(name);
      return;
    }
    try {
      storeBody(db, name, document);
    } catch (error) {
      const attempts = (retries.get(name)?.attempts ?? 0) + 1;
      if (attempts === 1) console.error(`Couldn't save page ${name}, and will keep trying:`, error);
      retries.set(name, { attempts, nextAt: Date.now() + Math.min(retryFirstMs * 2 ** (attempts - 1), RETRY_MAX_MS) });
      document.broadcastStateless(say({ type: "save-failed" }));
      throw error;
    }
    unstored.delete(name);
    if (retries.delete(name)) {
      console.log(`Saved page ${name} after retrying`);
      document.broadcastStateless(say({ type: "save-ok" }));
    }
    answer(name);
  };

  const collab = new Hocuspocus({
    debounce: 500,
    maxDebounce: 2000,
    async onLoadDocument({ documentName, document }) {
      const page = getPage(db, documentName);
      if (!page || page.trashed_at) throw new Error("Page unavailable");
      loadBody(db, documentName, document);
    },
    async onChange({ documentName }) {
      unstored.add(documentName);
    },
    async onStoreDocument({ document }) {
      save(document);
    },
    // Without this, Hocuspocus drops a document whose store failed as soon as its last browser leaves, because
    // no store is pending any more. An empty message because refusing here is routine, not worth a log line.
    async beforeUnloadDocument({ documentName }) {
      if (unstored.has(documentName)) throw new Error();
    },
    async connected({ connection, documentName }) {
      if (retries.has(documentName)) connection.sendStateless(say({ type: "save-failed" }));
    },
    async onStateless({ payload, connection, document }) {
      const seq = askedSeq(payload);
      if (seq === null) return;
      if (!unstored.has(document.name)) {
        connection.sendStateless(say({ type: "saved", seq }));
        return;
      }
      const asked = waiting.get(document.name) ?? new Map<Connection, number>();
      asked.set(connection, seq);
      waiting.set(document.name, asked);
    },
  });

  const retryTimer = setInterval(() => {
    for (const [name, retry] of retries) {
      if (Date.now() < retry.nextAt) continue;
      const document = collab.documents.get(name);
      if (!document) {
        retries.delete(name);
        continue;
      }
      document.saveMutex.runExclusive(() => save(document)).then(
        () => void collab.unloadDocument(document),
        () => undefined,
      );
    }
  }, RETRY_CHECK_MS);
  retryTimer.unref();

  // Runs every store that's waiting and waits for all of them. Hocuspocus's own flushPendingStores returns before
  // they finish, so a database closed straight after it loses them. More than one round, because closing a socket
  // can still deliver the messages queued behind it.
  const drain = async () => {
    for (let round = 0; round < DRAIN_ROUNDS; round++) {
      const documents = [...collab.documents.values()].filter((document) => !document.isLoading);
      await Promise.allSettled(documents.map((document) => collab.debouncer.executeNow(storeId(document.name))));
      await Promise.allSettled(documents.map((document) => document.saveMutex.waitForUnlock()));
      for (const document of documents) {
        if (!unstored.has(document.name)) continue;
        try {
          save(document);
        } catch {
          console.error(`Page ${document.name} wasn't saved before shutting down. An open browser still holds it.`);
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  const stop = () => clearInterval(retryTimer);

  // Edits a page's body together with any SQL that belongs with it. SQLite can roll back but a live Yjs document can't,
  // so the edit is made on a copy, everything commits at once, and open browsers only hear about it once that's done.
  const editBody = async (pageId: string, edit: (doc: Y.Doc) => void) => {
    for (let waited = 0; collab.documents.get(pageId)?.isLoading && waited < 100; waited++) await new Promise((resolve) => setTimeout(resolve, 50));
    const live = collab.documents.get(pageId);
    const draft = new Y.Doc();
    try {
      if (live && !live.isLoading) Y.applyUpdate(draft, Y.encodeStateAsUpdate(live));
      else loadBody(db, pageId, draft);
      const before = Y.encodeStateVector(draft);
      db.transaction(() => {
        edit(draft);
        storeBody(db, pageId, draft);
      })();
      if (live && !live.isLoading) Y.applyUpdate(live, Y.encodeStateAsUpdate(draft, before));
    } finally {
      draft.destroy();
    }
  };

  // Pages whose latest edits aren't in the database yet. An update must not restart the app while there are any.
  const pending = () => unstored.size;

  return { collab, drain, stop, editBody, pending };
}
