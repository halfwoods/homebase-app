import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import * as Y from "yjs";
import Database from "better-sqlite3";
import { buildApp } from "./app.js";
import { setPassword } from "./auth.js";
import { BODY_FIELD, applyRevision, loadBody, projectBody, storeBody } from "./body.js";
import { createDatabase, createProperty, createRow, getRow, setCell } from "./databases.js";
import { parseRange } from "./files.js";
import { backlinks, createPage, getPage, searchPages, updatePage } from "./pages.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
let dataDir: string;
let built: Built;

function paragraph(text: string): Y.XmlElement {
  const el = new Y.XmlElement("paragraph");
  el.insert(0, [new Y.XmlText(text)]);
  return el;
}

function docWith(...nodes: Y.XmlElement[]): Y.Doc {
  const doc = new Y.Doc();
  doc.getXmlFragment(BODY_FIELD).insert(0, nodes);
  return doc;
}

async function signIn(): Promise<Record<string, string>> {
  const res = await built.app.inject({
    method: "POST",
    url: "/hb/api/setup",
    payload: { email: "owner@example.test", password: "correct horse battery" },
  });
  const cookie = res.cookies[0]!;
  return { cookie: `${cookie.name}=${cookie.value}` };
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "homebase-"));
  built = await buildApp({ dataDir });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await built.app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("auth", () => {
  it("rejects anonymous API calls and a second setup", async () => {
    expect((await built.app.inject({ url: "/hb/api/pages" })).statusCode).toBe(401);
    await signIn();
    const again = await built.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "x@y.z", password: "another long password" } });
    expect(again.statusCode).toBe(409);
  });

  it("rejects a wrong password and invalidates the session on logout", async () => {
    const headers = await signIn();
    const bad = await built.app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "owner@example.test", password: "wrong" } });
    expect(bad.statusCode).toBe(401);
    await built.app.inject({ method: "POST", url: "/hb/api/logout", headers });
    expect((await built.app.inject({ url: "/hb/api/pages", headers })).statusCode).toBe(401);
  });

  it("scopes the session cookie so other apps on this hostname never receive it", async () => {
    await built.app.close();
    built = await buildApp({ dataDir, secureCookies: true });
    const res = await built.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "owner@example.test", password: "correct horse battery" } });
    expect(res.cookies[0]).toMatchObject({ path: "/hb", httpOnly: true, secure: true, sameSite: "Strict" });
  });

  it("refuses state changes from other origins, including other ports on the same hostname", async () => {
    const headers = await signIn();
    const page = createPage(built.db, { title: "Target" });
    const trash = (extra: Record<string, string>) =>
      built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/trash`, headers: { ...headers, host: "home.example.test:8443", ...extra } }).then((r) => r.statusCode);
    expect(await trash({ origin: "https://home.example.test" })).toBe(403);
    expect(await trash({ origin: "https://home.example.test:9000" })).toBe(403);
    expect(await trash({ origin: "https://evil.example" })).toBe(403);
    expect(getPage(built.db, page.id)?.trashed_at).toBeNull();
    expect(await trash({ origin: "https://home.example.test:8443" })).toBe(200);
  });

  it("signs in with a password set from the command line, and refuses an unknown email", async () => {
    await signIn();
    expect(await setPassword(built.db, "owner@example.test", "a brand new password")).toBe(true);
    expect(await setPassword(built.db, "Owner@example.test", "a brand new password")).toBe(false);
    const login = (password: string) =>
      built.app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "owner@example.test", password } }).then((r) => r.statusCode);
    expect(await login("correct horse battery")).toBe(401);
    expect(await login("a brand new password")).toBe(200);
  });

  it("signs out every device when the password changes", async () => {
    const headers = await signIn();
    expect((await built.app.inject({ url: "/hb/api/pages", headers })).statusCode).toBe(200);
    await setPassword(built.db, "owner@example.test", "a brand new password");
    expect((await built.app.inject({ url: "/hb/api/pages", headers })).statusCode).toBe(401);
  });

  it("refuses a sign-in whose password was changed while it was being checked", async () => {
    await signIn();
    const prepare = built.db.prepare.bind(built.db);
    vi.spyOn(built.db, "prepare").mockImplementation((sql: string) => {
      // Runs once the sign-in has read the old password and is waiting on the check.
      if (sql.startsWith("SELECT id, password_hash")) queueMicrotask(() => prepare("UPDATE user SET password_hash = 'changed:meanwhile'").run());
      return prepare(sql);
    });
    const res = await built.app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "owner@example.test", password: "correct horse battery" } });
    expect(res.statusCode).toBe(401);
    expect(res.cookies).toEqual([]);
  });

  it("checks only a few guesses when many arrive at once", async () => {
    await signIn();
    const guesses = [...Array.from({ length: 30 }, (_, n) => `wrong password ${n}`), "correct horse battery"];
    const answers = await Promise.all(
      guesses.map((password) => built.app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "owner@example.test", password } }).then((r) => r.statusCode)),
    );
    expect(answers.filter((status) => status === 401)).toHaveLength(5);
    expect(answers.filter((status) => status === 429)).toHaveLength(26);
  });

  it("makes the account only from this computer, not for a website borrowing its address or through a proxy", async () => {
    const setup = (headers: Record<string, string>) =>
      built.app.inject({ method: "POST", url: "/hb/api/setup", headers, payload: { email: "owner@example.test", password: "correct horse battery" } }).then((r) => r.statusCode);
    expect(await setup({ host: "rebind.example:3100", origin: "http://rebind.example:3100" })).toBe(403);
    expect(await setup({ host: "127.0.0.1.rebind.example:3100" })).toBe(403);
    expect(await setup({ host: "127.0.0.1:3100", "x-forwarded-for": "203.0.113.9" })).toBe(403);
    expect(await setup({ host: "127.0.0.1:3100", origin: "http://127.0.0.1:3100" })).toBe(200);
  });

  it("locks sign-in after repeated failures, even for the right password, then recovers", async () => {
    await signIn();
    const attempt = (password: string) =>
      built.app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "owner@example.test", password } }).then((r) => r.statusCode);
    for (let i = 0; i < 5; i++) expect(await attempt("wrong password")).toBe(401);
    expect(await attempt("correct horse battery")).toBe(429);

    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 16 * 60 * 1000);
    expect(await attempt("correct horse battery")).toBe(200);
    clock.mockRestore();
  });

  // Anything that can reach the port can send this, a web page included, and nobody has signed in yet.
  it.each(["//", "///", "http://[", "//hb/collab"])("refuses a WebSocket asked for at %s, and keeps running", async (target) => {
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };
    const answer = await new Promise<string>((resolve, reject) => {
      let text = "";
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      socket.setTimeout(1000, () => socket.destroy(new Error("The server never answered")));
      socket.on("data", (chunk) => (text += chunk.toString()));
      socket.on("error", reject);
      socket.on("close", () => resolve(text));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
    expect((await fetch(`http://127.0.0.1:${port}/hb/api/app`)).status).toBe(200);
  });

  it("only upgrades WebSockets with a session and a matching origin", async () => {
    const headers = await signIn();
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };
    const attempt = (extra: Record<string, string>) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/hb/collab`, { headers: extra });
        ws.on("open", () => {
          ws.close();
          resolve("open");
        });
        ws.on("error", () => resolve("refused"));
      });
    expect(await attempt({})).toBe("refused");
    expect(await attempt({ ...headers, origin: "https://evil.example" })).toBe("refused");
    expect(await attempt({ ...headers, origin: `http://127.0.0.1:${port}` })).toBe("open");
  });
});

describe("page tree", () => {
  it("blocks moving a page inside its own descendant", async () => {
    const headers = await signIn();
    const parent = createPage(built.db, { title: "Parent" });
    const child = createPage(built.db, { title: "Child", parent_id: parent.id });
    const res = await built.app.inject({ method: "PATCH", url: `/hb/api/pages/${parent.id}`, headers, payload: { parent_id: child.id } });
    expect(res.statusCode).toBe(400);
  });

  it("trashes a subtree together and restores only that group", async () => {
    const headers = await signIn();
    const parent = createPage(built.db, { title: "Parent" });
    const kept = createPage(built.db, { title: "Kept", parent_id: parent.id });
    const separate = createPage(built.db, { title: "Separate", parent_id: parent.id });
    await built.app.inject({ method: "POST", url: `/hb/api/pages/${separate.id}/trash`, headers });
    await new Promise((r) => setTimeout(r, 5));
    await built.app.inject({ method: "POST", url: `/hb/api/pages/${parent.id}/trash`, headers });
    const live = () => built.app.inject({ url: "/hb/api/pages", headers }).then((r) => r.json().map((p: { title: string }) => p.title));
    expect(await live()).toEqual([]);
    await built.app.inject({ method: "POST", url: `/hb/api/pages/${parent.id}/restore`, headers });
    expect((await live()).sort()).toEqual(["Kept", "Parent"]);
    expect(kept.id).toBeTruthy();
  });
});

describe("body storage", () => {
  it("round-trips state and keeps search and backlinks consistent", () => {
    const target = createPage(built.db, { title: "Target" });
    const source = createPage(built.db, { title: "Source" });
    const ref = new Y.XmlElement("pageRef");
    ref.setAttribute("pageId", target.id);
    storeBody(built.db, source.id, docWith(paragraph("quarterly zebra review"), ref));

    expect(searchPages(built.db, "zebra").map((r) => r.id)).toEqual([source.id]);
    expect(backlinks(built.db, target.id).map((r) => r.id)).toEqual([source.id]);

    const loaded = new Y.Doc();
    loadBody(built.db, source.id, loaded);
    expect(projectBody(loaded).text).toContain("quarterly zebra review");

    storeBody(built.db, source.id, docWith(paragraph("nothing else here")));
    expect(searchPages(built.db, "zebra")).toEqual([]);
    expect(backlinks(built.db, target.id)).toEqual([]);
  });

  it("treats FTS syntax in a query as plain text", () => {
    const page = createPage(built.db, { title: "Plain" });
    storeBody(built.db, page.id, docWith(paragraph("alpha beta")));
    expect(() => searchPages(built.db, 'alpha" OR NEAR(')).not.toThrow();
    expect(searchPages(built.db, '"***')).toEqual([]);
  });

  it("restores a revision as an edit that an older client merges onto", () => {
    const server = docWith(paragraph("version one"));
    const snapshot = Y.encodeStateAsUpdate(server);
    const oldClient = new Y.Doc();
    Y.applyUpdate(oldClient, snapshot);

    server.getXmlFragment(BODY_FIELD).insert(1, [paragraph("version two")]);
    Y.applyUpdate(oldClient, Y.encodeStateAsUpdate(server));
    applyRevision(server, snapshot);

    Y.applyUpdate(oldClient, Y.encodeStateAsUpdate(server));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(oldClient));
    expect(projectBody(server).text).toBe("version one");
    expect(projectBody(oldClient).text).toBe("version one");
  });

  it("converges when duplicate and reordered updates arrive", () => {
    const a = new Y.Doc();
    const updates: Uint8Array[] = [];
    a.on("update", (u: Uint8Array) => updates.push(u));
    const fragment = a.getXmlFragment(BODY_FIELD);
    fragment.insert(0, [paragraph("one")]);
    fragment.insert(1, [paragraph("two")]);
    const b = new Y.Doc();
    for (const u of [updates[1]!, updates[0]!, updates[1]!]) Y.applyUpdate(b, u);
    expect(projectBody(b).text).toBe(projectBody(a).text);
  });
});

describe("live sync", () => {
  async function waitFor(check: () => boolean, label: string) {
    const deadline = Date.now() + 5000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  function connect(port: number, cookie: string, name: string) {
    class SessionSocket extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: { cookie } });
      }
    }
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${port}/hb/collab`, WebSocketPolyfill: SessionSocket });
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({ websocketProvider: socket, name, document: doc });
    provider.attach();
    return {
      doc,
      provider,
      close() {
        provider.destroy();
        socket.destroy();
      },
    };
  }

  const storedText = (pageId: string) =>
    (built.db.prepare("SELECT text FROM page_body WHERE page_id = ?").get(pageId) as { text: string } | undefined)?.text;

  it("carries an edit to a second client, to storage, and across a restart", async () => {
    const { cookie } = await signIn();
    const page = createPage(built.db, { title: "Shared" });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };

    const alice = connect(port, cookie!, page.id);
    const bob = connect(port, cookie!, page.id);
    await waitFor(() => alice.provider.isSynced && bob.provider.isSynced, "initial sync");

    alice.doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("hello from alice")]);
    await waitFor(() => projectBody(bob.doc).text === "hello from alice", "second client");
    await waitFor(() => !alice.provider.hasUnsyncedChanges, "server acknowledgement");
    await waitFor(() => storedText(page.id) === "hello from alice", "storage");
    expect(searchPages(built.db, "alice").map((r) => r.id)).toEqual([page.id]);

    alice.close();
    bob.close();
    await built.app.close();

    built = await buildApp({ dataDir });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const restarted = built.app.server.address() as { port: number };
    const returning = connect(restarted.port, cookie!, page.id);
    await waitFor(() => projectBody(returning.doc).text === "hello from alice", "reload after restart");
    returning.close();
  });

  it("saves what's still waiting when the server closes with a browser connected", async () => {
    const { cookie } = await signIn();
    const page = createPage(built.db, { title: "Last words" });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };
    const client = connect(port, cookie!, page.id);
    await waitFor(() => client.provider.isSynced, "initial sync");

    client.doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("typed just before the restart")]);
    await waitFor(() => !client.provider.hasUnsyncedChanges, "server acknowledgement");
    // Well inside the save delay, which is the moment a restart used to lose.
    expect(storedText(page.id)).toBeUndefined();
    await built.app.close();
    client.close();

    const reopened = new Database(join(dataDir, "homebase.db"), { readonly: true });
    const stored = reopened.prepare("SELECT text FROM page_body WHERE page_id = ?").get(page.id) as { text: string } | undefined;
    reopened.close();
    expect(stored?.text).toBe("typed just before the restart");
    built = await buildApp({ dataDir });
  });

  it("cuts off an open page soon after its device is signed out", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { cookie } = await signIn();
      const page = createPage(built.db, { title: "Left open" });
      await built.app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = built.app.server.address() as { port: number };
      const socket = new WebSocket(`ws://127.0.0.1:${port}/hb/collab?page=${page.id}`, { headers: { cookie: cookie! } });
      await new Promise((resolve) => socket.once("open", resolve));
      let closed = false;
      socket.once("close", () => (closed = true));
      const beat = async () => {
        const pinged = new Promise((resolve) => socket.once("ping", resolve));
        vi.advanceTimersByTime(15_000);
        await Promise.race([pinged, new Promise((resolve) => socket.once("close", resolve))]);
      };
      await beat();
      expect(closed).toBe(false);
      await setPassword(built.db, "owner@example.test", "a brand new password");
      await beat();
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("exits cleanly on a stop signal with a browser connected, and keeps the last edit", async () => {
    const data = mkdtempSync(join(tmpdir(), "homebase-signal-"));
    const server = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "serve.ts")], {
      env: { ...process.env, HOMEBASE_DATA: data, PORT: "0", HOMEBASE_NO_BUILD_GUARD: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      const address = await new Promise<string>((resolve, reject) => {
        server.stdout!.on("data", (chunk: Buffer) => {
          const found = /listening on (http:\/\/[\d.:]+)/.exec(chunk.toString())?.[1];
          if (found) resolve(found);
        });
        server.once("exit", () => reject(new Error("server exited early")));
      });
      const port = Number(new URL(address).port);
      // Only this user can read the notes, except on Windows, which has no such permissions.
      if (process.platform !== "win32") expect(statSync(join(data, "homebase.db")).mode & 0o077).toBe(0);
      const setup = await fetch(`${address}/hb/api/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "owner@example.test", password: "correct horse battery" }) });
      const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
      const created = await fetch(`${address}/hb/api/pages`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ title: "Signal" }) });
      const { id } = (await created.json()) as { id: string };

      const client = connect(port, cookie, id);
      await waitFor(() => client.provider.isSynced, "initial sync");
      client.doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("typed before the signal")]);
      await waitFor(() => !client.provider.hasUnsyncedChanges, "server acknowledgement");

      const exited = new Promise<number | null>((resolve) => server.once("exit", (code) => resolve(code)));
      server.kill("SIGTERM");
      expect(await exited).toBe(0);
      client.close();

      const reopened = new Database(join(data, "homebase.db"), { readonly: true });
      const stored = reopened.prepare("SELECT text FROM page_body WHERE page_id = ?").get(id) as { text: string } | undefined;
      reopened.close();
      expect(stored?.text).toBe("typed before the signal");
    } finally {
      server.kill("SIGKILL");
      rmSync(data, { recursive: true, force: true });
    }
  }, 20_000);

  describe("a save that fails", () => {
    const refuseBodies = () => {
      built.db.exec("CREATE TRIGGER refuse_insert BEFORE INSERT ON page_body BEGIN SELECT RAISE(ABORT, 'disk full, for this test'); END;");
      built.db.exec("CREATE TRIGGER refuse_update BEFORE UPDATE ON page_body BEGIN SELECT RAISE(ABORT, 'disk full, for this test'); END;");
    };
    const allowBodies = () => built.db.exec("DROP TRIGGER refuse_insert; DROP TRIGGER refuse_update;");

    function notices(client: ReturnType<typeof connect>) {
      const heard: { type: string; seq?: number }[] = [];
      client.provider.on("stateless", ({ payload }: { payload: string }) => heard.push(JSON.parse(payload) as { type: string; seq?: number }));
      return heard;
    }

    it("is retried until it works, with the page kept in memory and browsers told, even once they've all left", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await built.app.close();
      built = await buildApp({ dataDir, saveRetryMs: 50 });
      const { cookie } = await signIn();
      const page = createPage(built.db, { title: "Disk full" });
      await built.app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = built.app.server.address() as { port: number };
      const client = connect(port, cookie!, page.id);
      const heard = notices(client);
      await waitFor(() => client.provider.isSynced, "initial sync");

      refuseBodies();
      client.doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("nowhere to go yet")]);
      await waitFor(() => heard.some((notice) => notice.type === "save-failed"), "failure notice");
      expect(storedText(page.id)).toBeUndefined();

      // Someone arriving now hears about it too.
      const late = connect(port, cookie!, page.id);
      const lateHeard = notices(late);
      await waitFor(() => lateHeard.some((notice) => notice.type === "save-failed"), "failure notice on connecting");
      late.close();

      client.close();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(built.collab.documents.has(page.id)).toBe(true);

      allowBodies();
      await waitFor(() => storedText(page.id) === "nowhere to go yet", "the retry");
      await waitFor(() => !built.collab.documents.has(page.id), "unloading once it's safe");
    });

    it("says it's back once saving works again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await built.app.close();
      built = await buildApp({ dataDir, saveRetryMs: 50 });
      const { cookie } = await signIn();
      const page = createPage(built.db, { title: "Recovering" });
      await built.app.listen({ host: "127.0.0.1", port: 0 });
      const { port } = built.app.server.address() as { port: number };
      const client = connect(port, cookie!, page.id);
      const heard = notices(client);
      await waitFor(() => client.provider.isSynced, "initial sync");

      refuseBodies();
      client.doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("back soon")]);
      await waitFor(() => heard.some((notice) => notice.type === "save-failed"), "failure notice");
      allowBodies();
      await waitFor(() => heard.some((notice) => notice.type === "save-ok"), "recovery notice");
      client.close();
    });
  });

  it("only answers that a page is saved once it's in the database", async () => {
    const { cookie } = await signIn();
    const page = createPage(built.db, { title: "Receipts" });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };
    const client = connect(port, cookie!, page.id);
    const answers: number[] = [];
    client.provider.on("stateless", ({ payload }: { payload: string }) => {
      const notice = JSON.parse(payload) as { type: string; seq: number };
      if (notice.type === "saved") answers.push(notice.seq);
    });
    await waitFor(() => client.provider.isSynced, "initial sync");

    // Nothing changed yet, so the answer comes straight back.
    client.provider.sendStateless(JSON.stringify({ type: "saved?", seq: 1 }));
    await waitFor(() => answers.includes(1), "an immediate answer");

    client.doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("wait for me")]);
    await waitFor(() => !client.provider.hasUnsyncedChanges, "server acknowledgement");
    client.provider.sendStateless(JSON.stringify({ type: "saved?", seq: 2 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answers).not.toContain(2);
    await waitFor(() => answers.includes(2), "the answer after storing");
    expect(storedText(page.id)).toBe("wait for me");

    // A deletion moves no clock, so a check of state vectors would call this saved already.
    client.doc.getXmlFragment(BODY_FIELD).delete(0, 1);
    await waitFor(() => !client.provider.hasUnsyncedChanges, "server acknowledgement");
    client.provider.sendStateless(JSON.stringify({ type: "saved?", seq: 3 }));
    await waitFor(() => answers.includes(3), "the answer after a deletion");
    expect(storedText(page.id)).toBe("");
    client.close();
  });

  it("merges edits made while a client was disconnected", async () => {
    const { cookie } = await signIn();
    const page = createPage(built.db, { title: "Offline" });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };

    const online = connect(port, cookie!, page.id);
    await waitFor(() => online.provider.isSynced, "initial sync");
    online.doc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("online edit")]);
    await waitFor(() => !online.provider.hasUnsyncedChanges, "server acknowledgement");

    const offlineDoc = new Y.Doc();
    offlineDoc.getXmlFragment(BODY_FIELD).insert(0, [paragraph("offline edit")]);
    const reconnecting = connect(port, cookie!, page.id);
    Y.applyUpdate(reconnecting.doc, Y.encodeStateAsUpdate(offlineDoc));

    await waitFor(() => projectBody(online.doc).text.includes("offline edit"), "offline edit reaching others");
    await waitFor(() => projectBody(reconnecting.doc).text.includes("online edit"), "online edit reaching reconnected client");
    expect(projectBody(reconnecting.doc).text).toBe(projectBody(online.doc).text);
    online.close();
    reconnecting.close();
  });

  it("refuses to serve a trashed page's body", async () => {
    const { cookie } = await signIn();
    const page = createPage(built.db, { title: "Gone" });
    storeBody(built.db, page.id, docWith(paragraph("secret text")));
    await built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/trash`, headers: { cookie: cookie! } });
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };

    const client = connect(port, cookie!, page.id);
    await new Promise((r) => setTimeout(r, 400));
    expect(projectBody(client.doc).text).toBe("");
    client.close();
  });
});

describe("database API", () => {
  it("requires a session, and works from creating a database through to a filtered query", async () => {
    expect((await built.app.inject({ method: "POST", url: "/hb/api/databases", payload: {} })).statusCode).toBe(401);
    const headers = await signIn();
    const post = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, headers, payload: payload as object }).then((r) => ({ status: r.statusCode, body: r.json() }));
    const patch = (url: string, payload: unknown) => built.app.inject({ method: "PATCH", url, headers, payload: payload as object }).then((r) => ({ status: r.statusCode, body: r.json() }));
    const get = (url: string) => built.app.inject({ url, headers }).then((r) => ({ status: r.statusCode, body: r.json() }));

    const { body: info } = await post("/hb/api/databases", { title: "Tasks" });
    const id = info.database.id as string;
    const viewId = info.views[0].id as string;
    const { body: hours } = await post(`/hb/api/databases/${id}/properties`, { name: "Hours", type: "number" });
    const { body: created } = await post(`/hb/api/databases/${id}/rows`, { title: "One", cells: { [hours.id]: 3 } });
    const rowId = created.row.id as string;
    await post(`/hb/api/databases/${id}/rows`, { title: "Two", cells: { [hours.id]: 9 } });

    expect((await patch(`/hb/api/rows/${rowId}/cells/${hours.id}`, { value: "nope" })).status).toBe(400);
    expect((await patch(`/hb/api/rows/${rowId}/cells/${hours.id}`, { value: 4 })).body.row.cells[hours.id]).toBe(4);

    await patch(`/hb/api/views/${viewId}`, { config: { filter: { op: "and", rules: [{ propertyId: hours.id, operator: "gt", value: 5 }] } } });
    const query = await get(`/hb/api/databases/${id}/rows?view=${viewId}`);
    expect(query.body.rows.map((r: { title: string }) => r.title)).toEqual(["Two"]);

    const page = await get(`/hb/api/pages/${rowId}`);
    expect(page.body.ancestors.map((a: { title: string }) => a.title)).toEqual(["Tasks"]);

    const asChild = await post("/hb/api/pages", { parent_id: id, title: "Via page" });
    expect(asChild.body.database_id).toBe(id);
    expect((await get("/hb/api/pages")).body.map((p: { id: string }) => p.id)).toEqual([id]);
  });

  it("returns clear errors for rule breaks and missing things", async () => {
    const headers = await signIn();
    const { json } = await built.app.inject({ method: "POST", url: "/hb/api/databases", headers, payload: { title: "D" } });
    const info = json();
    const row = await built.app.inject({ method: "POST", url: `/hb/api/databases/${info.database.id}/rows`, headers, payload: {} });
    const other = createPage(built.db, { title: "Other" });
    const move = await built.app.inject({ method: "PATCH", url: `/hb/api/pages/${row.json().row.id}`, headers, payload: { parent_id: other.id } });
    expect(move.statusCode).toBe(409);
    expect(move.json().error).toMatch(/can't be moved out/);
    expect((await built.app.inject({ url: "/hb/api/databases/missing", headers })).statusCode).toBe(404);
    expect((await built.app.inject({ url: `/hb/api/databases/${other.id}`, headers })).statusCode).toBe(404);
    expect((await built.app.inject({ url: "/hb/api/rows/missing", headers })).statusCode).toBe(404);
    expect((await built.app.inject({ method: "DELETE", url: `/hb/api/views/${info.views[0].id}`, headers })).statusCode).toBe(400);
  });
});

describe("after a new build goes live", () => {
  const BUILD = "build-two";

  beforeEach(async () => {
    await built.app.close();
    built = await buildApp({ dataDir, buildId: BUILD });
  });

  it("says which build is current, to anyone", async () => {
    expect((await built.app.inject({ url: "/hb/api/build" })).json()).toEqual({ build: BUILD });
  });

  it("refuses writes from an out-of-date tab or one with no build at all, and lets sign-in through", async () => {
    const res = await built.app.inject({ method: "POST", url: "/hb/api/setup", headers: { "x-homebase-build": "build-one" }, payload: { email: "owner@example.test", password: "correct horse battery" } });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies[0]!;
    const headers = { cookie: `${cookie.name}=${cookie.value}` };
    const create = (extra: Record<string, string>) => built.app.inject({ method: "POST", url: "/hb/api/pages", headers: { ...headers, ...extra }, payload: { title: "x" } });
    const stale = await create({ "x-homebase-build": "build-one" });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "stale_build" });
    expect((await create({})).statusCode).toBe(409);
    expect((await create({ "x-homebase-build": BUILD })).statusCode).toBe(200);
    // Reading is harmless.
    expect((await built.app.inject({ url: "/hb/api/pages", headers })).statusCode).toBe(200);
  });

  it("refuses a sync connection from any other build", async () => {
    const res = await built.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "owner@example.test", password: "correct horse battery" } });
    const cookie = `${res.cookies[0]!.name}=${res.cookies[0]!.value}`;
    await built.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = built.app.server.address() as { port: number };
    const opens = (query: string) =>
      new Promise<boolean>((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/hb/collab${query}`, { headers: { cookie } });
        socket.on("open", () => {
          socket.close();
          resolve(true);
        });
        socket.on("error", () => resolve(false));
      });
    expect(await opens("")).toBe(false);
    expect(await opens("?build=build-one")).toBe(false);
    expect(await opens(`?build=${BUILD}`)).toBe(true);
  });
});

describe("full addresses to a page", () => {
  it("count as backlinks, and an outside site's lookalike doesn't", async () => {
    const target = createPage(built.db, { title: "Target" });
    const source = createPage(built.db, { title: "Source" });
    const doc = new Y.Doc();
    const line = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    text.insert(0, "full", { link: { href: `https://home.example.test:8443/p/${target.id}` } });
    text.insert(4, " outside", { link: { href: "https://example.com/p/not-a-page-here" } });
    line.insert(0, [text]);
    doc.getXmlFragment(BODY_FIELD).insert(0, [line]);
    storeBody(built.db, source.id, doc);
    expect(backlinks(built.db, target.id).map((link) => link.id)).toEqual([source.id]);
    expect(built.db.prepare("SELECT COUNT(*) AS n FROM page_link WHERE from_page = ?").get(source.id)).toEqual({ n: 1 });
  });
});

describe("revision restore", () => {
  it("brings back the title and overwritten cells, with the current state still recoverable", async () => {
    const headers = await signIn();
    const info = createDatabase(built.db, { title: "Things" });
    const notes = createProperty(built.db, info.database.id, { name: "Notes", type: "text" });
    const row = createRow(built.db, info.database.id, { title: "Original title", cells: { [notes.id]: "original note" } });

    setCell(built.db, row.id, notes.id, "overwritten note");
    updatePage(built.db, row.id, { title: "Later title" });
    const revisions = (await built.app.inject({ url: `/hb/api/pages/${row.id}/revisions`, headers })).json() as { id: number; title: string }[];
    expect(revisions).toHaveLength(1);
    expect(revisions[0]!.title).toBe("Original title");

    const restored = await built.app.inject({ method: "POST", url: `/hb/api/pages/${row.id}/revisions/${revisions[0]!.id}/restore`, headers });
    expect(restored.statusCode).toBe(200);
    expect(getPage(built.db, row.id)!.title).toBe("Original title");
    expect(getRow(built.db, row.id).row.cells[notes.id]).toBe("original note");

    const after = (await built.app.inject({ url: `/hb/api/pages/${row.id}/revisions`, headers })).json() as { id: number; title: string }[];
    const saved = built.db.prepare("SELECT title, cells FROM page_revision WHERE id = ?").get(after[0]!.id) as { title: string; cells: string };
    expect(saved.title).toBe("Later title");
    expect(JSON.parse(saved.cells)[notes.id]).toBe("overwritten note");
  });

  it("leaves cells alone when restoring a version from before they were recorded", async () => {
    const headers = await signIn();
    const info = createDatabase(built.db, { title: "Things" });
    const notes = createProperty(built.db, info.database.id, { name: "Notes", type: "text" });
    const row = createRow(built.db, info.database.id, { title: "Row", cells: { [notes.id]: "current" } });
    storeBody(built.db, row.id, docWith(paragraph("body")));
    built.db.prepare("UPDATE page_revision SET cells = NULL, cells_database = NULL WHERE page_id = ?").run(row.id);
    const { id } = built.db.prepare("SELECT id FROM page_revision WHERE page_id = ?").get(row.id) as { id: number };
    expect((await built.app.inject({ method: "POST", url: `/hb/api/pages/${row.id}/revisions/${id}/restore`, headers })).statusCode).toBe(200);
    expect(getRow(built.db, row.id).row.cells[notes.id]).toBe("current");
  });

  it("restores a page's title too", async () => {
    const headers = await signIn();
    const page = createPage(built.db, { title: "First name" });
    storeBody(built.db, page.id, docWith(paragraph("words")));
    updatePage(built.db, page.id, { title: "Second name" });
    const { id } = built.db.prepare("SELECT id FROM page_revision WHERE page_id = ? ORDER BY id LIMIT 1").get(page.id) as { id: number };
    await built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/revisions/${id}/restore`, headers });
    expect(getPage(built.db, page.id)!.title).toBe("First name");
  });

  it("changes nothing at all if a restore fails partway, and tells open browsers nothing", async () => {
    const headers = await signIn();
    const page = createPage(built.db, { title: "Solid" });
    storeBody(built.db, page.id, docWith(paragraph("before")));
    const live = await built.collab.openDirectConnection(page.id);
    const { id } = built.db.prepare("SELECT id FROM page_revision WHERE page_id = ? ORDER BY id LIMIT 1").get(page.id) as { id: number };
    await live.transact((doc) => doc.getXmlFragment(BODY_FIELD).insert(1, [paragraph("after")]));
    const revisionCount = () => (built.db.prepare("SELECT COUNT(*) AS n FROM page_revision WHERE page_id = ?").get(page.id) as { n: number }).n;
    const countBefore = revisionCount();

    built.db.exec("CREATE TRIGGER refuse_restore BEFORE UPDATE ON page_body BEGIN SELECT RAISE(ABORT, 'no room'); END;");
    const failed = await built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/revisions/${id}/restore`, headers });
    expect(failed.statusCode).toBe(500);
    built.db.exec("DROP TRIGGER refuse_restore");

    expect(revisionCount()).toBe(countBefore);
    expect(projectBody(built.collab.documents.get(page.id)!).text).toContain("after");
    await live.disconnect();
  });

  it("keeps edits made since the last snapshot recoverable", async () => {
    const headers = await signIn();
    const page = createPage(built.db, { title: "Doc" });
    storeBody(built.db, page.id, docWith(paragraph("original")));

    const connection = await built.collab.openDirectConnection(page.id);
    await connection.transact((doc) => doc.getXmlFragment(BODY_FIELD).insert(1, [paragraph("recent edit")]));
    await connection.disconnect();

    const revisions = () => built.app.inject({ url: `/hb/api/pages/${page.id}/revisions`, headers }).then((r) => r.json());
    const [first] = await revisions();
    const restored = await built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/revisions/${first.id}/restore`, headers });
    expect(restored.statusCode).toBe(200);
    await built.collab.flushPendingStores();

    const body = () => (built.db.prepare("SELECT text FROM page_body WHERE page_id = ?").get(page.id) as { text: string }).text;
    expect(body()).toBe("original");

    const state = (built.db.prepare("SELECT state FROM page_revision WHERE page_id = ? ORDER BY id DESC LIMIT 1").get(page.id) as { state: Buffer }).state;
    const recovered = new Y.Doc();
    Y.applyUpdate(recovered, state);
    expect(projectBody(recovered).text).toContain("recent edit");
  });
});

describe("files", () => {
  it("rejects an oversized upload and keeps nothing", async () => {
    await built.app.close();
    built = await buildApp({ dataDir, maxUploadBytes: 8 });
    const res = await built.app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "none", password: "none" } });
    expect(res.statusCode).toBe(401);
    const headers = await signIn();
    const boundary = "testboundary";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n0123456789abcdef\r\n--${boundary}--\r\n`;
    const upload = await built.app.inject({
      method: "POST",
      url: "/hb/api/files",
      headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(upload.statusCode).toBe(413);
    expect(built.db.prepare("SELECT COUNT(*) AS n FROM file").get()).toEqual({ n: 0 });
  });

  it("reads out a part of a file when asked, which video on a phone needs", () => {
    expect(parseRange("bytes=0-3", 10)).toEqual({ start: 0, end: 3 });
    expect(parseRange("bytes=4-", 10)).toEqual({ start: 4, end: 9 });
    expect(parseRange("bytes=4-999", 10)).toEqual({ start: 4, end: 9 });
    expect(parseRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange("bytes=-999", 10)).toEqual({ start: 0, end: 9 });
    for (const nonsense of ["bytes=10-", "bytes=5-2", "bytes=-0", "bytes=-", "bytes=0-1,3-4", "items=0-1", ""]) expect(parseRange(nonsense, 10)).toBeNull();
    expect(parseRange("bytes=0-", 0)).toBeNull();
    expect(parseRange("bytes=-5", 0)).toBeNull();
  });

  it("serves uploads by hash, forcing scriptable types to download", async () => {
    const headers = await signIn();
    const boundary = "testboundary";
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.html"\r\nContent-Type: text/html\r\n\r\n<script>alert(1)</script>\r\n--${boundary}--\r\n`;
    const upload = await built.app.inject({
      method: "POST",
      url: "/hb/api/files",
      headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(upload.statusCode).toBe(200);
    const { url } = upload.json();

    expect((await built.app.inject({ url })).statusCode).toBe(401);
    const served = await built.app.inject({ url, headers });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("application/octet-stream");
    expect(served.headers["content-disposition"]).toContain("attachment");
    expect(served.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("page extras", () => {
  it("accepts only uploaded images and presets as covers", async () => {
    const headers = await signIn();
    const page = (await built.app.inject({ method: "POST", url: "/hb/api/pages", headers, payload: { title: "Covered" } })).json<{ id: string }>();
    const patch = (cover: unknown) => built.app.inject({ method: "PATCH", url: `/hb/api/pages/${page.id}`, headers, payload: { cover } });
    const upload = async (name: string, type: string) => {
      const boundary = "cover-test-boundary";
      const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n${name} contents\r\n--${boundary}--\r\n`;
      const res = await built.app.inject({ method: "POST", url: "/hb/api/files", headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
      return res.json<{ url: string }>().url;
    };

    expect((await patch("https://elsewhere.example/tracker.png")).statusCode).toBe(400);
    expect((await patch("/hb/api/files/../secrets")).statusCode).toBe(400);
    expect((await patch("gradient:unknown")).statusCode).toBe(400);
    expect((await patch(["gradient:sage"])).statusCode).toBe(400);
    expect((await patch(`/hb/api/files/${"a".repeat(64)}`)).statusCode).toBe(400);
    expect((await patch(await upload("notes.pdf", "application/pdf"))).statusCode).toBe(400);
    expect((await patch("gradient:sage")).json<{ cover: string }>().cover).toBe("gradient:sage");
    const image = await upload("cover.png", "image/png");
    expect((await patch(image)).json<{ cover: string }>().cover).toBe(image);
    expect((await patch(null)).json<{ cover: string | null }>().cover).toBeNull();
  });

  it("records visits and favorites per person, and duplicates through the API", async () => {
    const headers = await signIn();
    const page = (await built.app.inject({ method: "POST", url: "/hb/api/pages", headers, payload: { title: "Visited" } })).json<{ id: string }>();

    expect((await built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/visit` })).statusCode).toBe(401);
    expect((await built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/visit`, headers })).statusCode).toBe(200);
    expect((await built.app.inject({ method: "PUT", url: `/hb/api/pages/${page.id}/favorite`, headers })).statusCode).toBe(200);
    expect((await built.app.inject({ method: "PUT", url: "/hb/api/pages/missing/favorite", headers })).statusCode).toBe(404);

    const home = (await built.app.inject({ url: "/hb/api/home", headers })).json<{ favorites: { id: string }[]; recent: { id: string }[] }>();
    expect(home.favorites.map((item) => item.id)).toEqual([page.id]);
    expect(home.recent.map((item) => item.id)).toEqual([page.id]);

    await built.app.inject({ method: "DELETE", url: `/hb/api/pages/${page.id}/favorite`, headers });
    const after = (await built.app.inject({ url: "/hb/api/home", headers })).json<{ favorites: unknown[] }>();
    expect(after.favorites).toEqual([]);

    const copy = await built.app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/duplicate`, headers });
    expect(copy.json<{ title: string }>().title).toBe("Visited (copy)");
    expect((await built.app.inject({ method: "POST", url: "/hb/api/pages/missing/duplicate", headers })).statusCode).toBe(404);
  });
});
