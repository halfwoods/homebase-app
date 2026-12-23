import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_COOKIE } from "./app.js";
import { EVERY_ADDRESS, LOOPBACK, sharingAddresses, startHost, type Host, type HostOptions } from "./host.js";
import { createPage, getPage } from "./pages.js";
import { loadSettings } from "./settings.js";

const KEY = "a-local-key-for-tests";
let root: string;
let host: Host | null;

const network = {
  hostname: () => "Garden-Laptop.local",
  interfaces: () => ({
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00", cidr: "127.0.0.1/8" }],
    en0: [{ address: "192.168.1.20", family: "IPv4", internal: false, netmask: "255.255.255.0", mac: "00:00:00:00:00:01", cidr: "192.168.1.20/24" }],
  }) as NodeJS.Dict<import("node:os").NetworkInterfaceInfo[]>,
};

const start = async (extra: Partial<HostOptions> = {}) =>
  (host = await startHost({
    mode: "desktop",
    dataDir: join(root, "data"),
    settingsPath: join(root, "settings.json"),
    workDir: join(root, "work"),
    defaultBackupFolder: join(root, "Backups"),
    port: 0,
    localKey: KEY,
    version: "1.2.3",
    log: () => undefined,
    backupTiming: { firstCheckMs: 60 * 60 * 1000 },
    network,
    tailscale: () => Promise.resolve(null),
    ...extra,
  }));

const local = { cookie: `${LOCAL_COOKIE}=${KEY}` };

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 100; tries++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// A port nothing is using right now, from the range Settings accepts.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "homebase-host-"));
  host = null;
});

afterEach(async () => {
  await host?.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("the desktop app's server", () => {
  it("gets a Tailscale address only with a password, from its own window, and keeps it through a change of port", async () => {
    let proxy: string | null = null;
    let running = true;
    const tailscale: HostOptions["tailscale"] = async (args) => {
      const said = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), output: "" });
      if (args[0] === "status") return said({ BackendState: running ? "Running" : "Stopped", Self: { DNSName: "garden.example.ts.net.", UserID: 1 }, Peer: null });
      if (args[1] === "status") return said(proxy ? { TCP: { 443: { HTTPS: true } }, Web: { "garden.example.ts.net:443": { Handlers: { "/": { Proxy: proxy } } } } } : {});
      proxy = `http://127.0.0.1:${args.at(-1)}`;
      return said({});
    };
    await start({ tailscale });
    const put = (payload: object, headers: Record<string, string> = local) => host!.current().app.inject({ method: "PUT", url: "/hb/api/remote", headers, payload });
    expect((await put({ enabled: true })).statusCode).toBe(400);
    expect(proxy).toBeNull();

    const sharing = (payload: object) => host!.current().app.inject({ method: "PUT", url: "/hb/api/sharing", headers: local, payload });
    await sharing({ enabled: false, password: "a long enough password" });
    const signIn = await host!.current().app.inject({ method: "POST", url: "/hb/api/login", payload: { password: "a long enough password" } });
    expect(signIn.statusCode).toBe(200);
    expect(signIn.cookies[0]!.secure).toBeUndefined();
    // Signing in at the HTTPS address keeps the session off plain http.
    const secure = await host!.current().app.inject({ method: "POST", url: "/hb/api/login", headers: { "x-forwarded-proto": "https" }, payload: { password: "a long enough password" } });
    expect(secure.cookies[0]!.secure).toBe(true);
    const phone = { cookie: `${signIn.cookies[0]!.name}=${signIn.cookies[0]!.value}` };
    expect((await put({ enabled: true }, phone)).statusCode).toBe(403);
    expect((await host!.current().app.inject({ url: "/hb/api/remote", headers: phone })).statusCode).toBe(403);
    expect((await put({ enabled: true })).json()).toMatchObject({ state: "on", url: "https://garden.example.ts.net" });
    expect(proxy).toBe(`http://127.0.0.1:${host!.port}`);

    const wanted = await freePort();
    await sharing({ enabled: false, port: wanted });
    // Settings asks again before the port has moved, which mustn't pass for the move being settled.
    await host!.current().app.inject({ url: "/hb/api/remote", headers: local });
    expect(loadSettings(join(root, "settings.json")).formerPorts).toHaveLength(1);
    await until(() => proxy === `http://127.0.0.1:${wanted}`, "the address to follow the port");
    await until(() => loadSettings(join(root, "settings.json")).formerPorts.length === 0, "the move to be settled");

    // With Tailscale off, the old port is remembered, even across a launch, until Tailscale can be told.
    running = false;
    const later = await freePort();
    await sharing({ enabled: false, port: later });
    // Saved with the new port, before anything moves.
    expect(loadSettings(join(root, "settings.json"))).toMatchObject({ port: later, formerPorts: [wanted] });
    await until(() => host!.port === later && loadSettings(join(root, "settings.json")).formerPorts.includes(wanted), "the old port to be remembered");
    await host!.stop();
    await start({ tailscale });
    expect(proxy).toBe(`http://127.0.0.1:${wanted}`);
    running = true;
    expect((await host!.current().app.inject({ url: "/hb/api/remote", headers: local })).json()).toMatchObject({ state: "on" });
    expect(proxy).toBe(`http://127.0.0.1:${later}`);
    expect(loadSettings(join(root, "settings.json")).formerPorts).toEqual([]);
  });

  it("opens without signing in from its own window, and nothing else does", async () => {
    await start();
    const app = host!.current().app;
    expect((await app.inject({ url: "/hb/api/pages", headers: local })).statusCode).toBe(200);
    expect((await app.inject({ url: "/hb/api/pages" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/hb/api/pages", headers: { cookie: `${LOCAL_COOKIE}=wrong-key-same-size!` } })).statusCode).toBe(401);
    // Another device that somehow had the key still isn't let in.
    expect((await app.inject({ url: "/hb/api/pages", headers: local, remoteAddress: "192.168.1.30" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/hb/api/session", headers: local })).json()).toMatchObject({ needsSetup: false, signedIn: true, passwordOnly: true, local: true });
    expect((await app.inject({ url: "/hb/api/app" })).json()).toMatchObject({ mode: "desktop", version: "1.2.3" });
  });

  it("listens only on this computer, and keeps its port for next time", async () => {
    await start();
    expect(host!.bound()).toBe(LOOPBACK);
    const port = host!.port;
    expect(loadSettings(join(root, "settings.json")).port).toBe(port);
    await host!.stop();
    await start({ port: 1 });
    expect(host!.port).toBe(port);
  });

  it("moves to a free port when its own is taken, and remembers the new one", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, LOOPBACK, resolve));
    const taken = (blocker.address() as { port: number }).port;
    try {
      await start({ port: taken });
      expect(host!.port).not.toBe(taken);
      expect(loadSettings(join(root, "settings.json")).port).toBe(host!.port);
    } finally {
      blocker.close();
    }
  });
  it("closes promptly even when a browser has opened a connection it hasn't used yet", async () => {
    await start();
    // Browsers open spare connections ahead of time. Node waits for them to send a request before it counts them
    // idle, which held a restart or a quit up for most of a minute.
    const spare = connect(host!.port, "127.0.0.1");
    await new Promise((resolve) => spare.once("connect", resolve));
    const began = Date.now();
    await host!.stop();
    host = null;
    expect(Date.now() - began).toBeLessThan(5000);
    spare.destroy();
  });
});

describe("sharing with other devices", () => {
  it("refuses to turn on without a password, and stays on this computer", async () => {
    await start();
    const res = await host!.current().app.inject({ method: "PUT", url: "/hb/api/sharing", headers: local, payload: { enabled: true } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/password/);
    const short = await host!.current().app.inject({ method: "PUT", url: "/hb/api/sharing", headers: local, payload: { enabled: true, password: "short" } });
    expect(short.statusCode).toBe(400);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host!.bound()).toBe(LOOPBACK);
    expect(loadSettings(join(root, "settings.json")).sharing).toBe(false);
  });

  it("listens on the network once on, needs a password from there, and goes back to this computer when off", async () => {
    await start();
    const port = host!.port;
    const on = await host!.current().app.inject({ method: "PUT", url: "/hb/api/sharing", headers: local, payload: { enabled: true, password: "a long enough password" } });
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ enabled: true, hasPassword: true, port, restarting: true });
    expect(on.json().addresses.map((address: { url: string }) => address.url)).toEqual([`http://Garden-Laptop.local:${port}`, `http://192.168.1.20:${port}`]);
    await until(() => host!.bound() === EVERY_ADDRESS, "the server to listen on the network");
    expect(host!.port).toBe(port);

    // Over the real socket: without the window's key, a request needs a session.
    const url = `http://127.0.0.1:${port}`;
    expect((await fetch(`${url}/hb/api/pages`)).status).toBe(401);
    const app = host!.current().app;
    const phone = { remoteAddress: "192.168.1.30", headers: { host: `192.168.1.20:${port}` } };
    expect((await app.inject({ url: "/hb/api/pages", ...phone })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/hb/api/login", ...phone, payload: { password: "wrong password here" } })).statusCode).toBe(401);
    const login = await app.inject({ method: "POST", url: "/hb/api/login", ...phone, payload: { password: "a long enough password" } });
    expect(login.statusCode).toBe(200);
    const cookie = `${login.cookies[0]!.name}=${login.cookies[0]!.value}`;
    expect(login.cookies[0]).toMatchObject({ httpOnly: true, sameSite: "Strict" });
    const signedIn = { remoteAddress: "192.168.1.30", headers: { host: `192.168.1.20:${port}`, cookie } };
    expect((await app.inject({ url: "/hb/api/pages", ...signedIn })).statusCode).toBe(200);

    // Changes keep their origin check, on the address it's served at.
    const page = createPage(host!.current().db, { title: "Shared" });
    const trash = (origin: string) => app.inject({ method: "POST", url: `/hb/api/pages/${page.id}/trash`, remoteAddress: "192.168.1.30", headers: { ...signedIn.headers, origin } });
    expect((await trash("http://evil.example")).statusCode).toBe(403);
    expect((await trash(`http://192.168.1.20:${port + 1}`)).statusCode).toBe(403);
    expect((await trash(`http://192.168.1.20:${port}`)).statusCode).toBe(200);

    // Only the computer itself can change sharing.
    expect((await app.inject({ method: "PUT", url: "/hb/api/sharing", ...signedIn, payload: { enabled: false } })).statusCode).toBe(403);

    const off = await host!.current().app.inject({ method: "PUT", url: "/hb/api/sharing", headers: local, payload: { enabled: false } });
    expect(off.json()).toMatchObject({ enabled: false, addresses: [], restarting: true });
    await until(() => host!.bound() === LOOPBACK, "the server to go back to this computer");
    expect(host!.port).toBe(port);
    expect(loadSettings(join(root, "settings.json")).sharing).toBe(false);
  });

  it("comes back sharing after a restart, but only with a password", async () => {
    await start();
    await host!.current().app.inject({ method: "PUT", url: "/hb/api/sharing", headers: local, payload: { enabled: true, password: "a long enough password" } });
    await until(() => host!.bound() === EVERY_ADDRESS, "sharing");
    await host!.stop();
    await start();
    expect(host!.bound()).toBe(EVERY_ADDRESS);
    // A password taken away by hand (a restored backup from before it was set, say) turns sharing off.
    host!.current().db.prepare("UPDATE user SET password_hash = ''").run();
    await host!.restart();
    expect(host!.bound()).toBe(LOOPBACK);
  });

  it("moves to a port chosen in Settings, only one from 1024 to 65535, and says where it went", async () => {
    const heard: number[] = [];
    await start({ onListening: (port) => heard.push(port) });
    const before = host!.port;
    expect(heard).toEqual([before]);
    const change = (port: unknown) => host!.current().app.inject({ method: "PUT", url: "/hb/api/sharing", headers: local, payload: { enabled: false, port } });
    expect((await change(80)).statusCode).toBe(400);
    expect((await change(70000)).statusCode).toBe(400);
    expect((await change("41200")).statusCode).toBe(400);
    // The port it's on already needs no restart.
    expect((await change(before)).json()).toMatchObject({ port: before, restarting: false });
    const wanted = await freePort();
    const moved = await change(wanted);
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ port: wanted, restarting: true });
    await until(() => host!.port === wanted, "the server to move");
    expect(heard).toEqual([before, wanted]);
    expect(loadSettings(join(root, "settings.json")).port).toBe(wanted);
    expect(host!.bound()).toBe(LOOPBACK);
  });

  it("lists the computer's name and network addresses, marking a Tailscale one", () => {
    const interfaces = {
      en0: [{ address: "10.0.0.5", family: "IPv4", internal: false }, { address: "fe80::1", family: "IPv6", internal: false }],
      utun4: [{ address: "100.101.102.103", family: "IPv4", internal: false }],
      awdl: [{ address: "169.254.10.10", family: "IPv4", internal: false }],
    } as unknown as NodeJS.Dict<import("node:os").NetworkInterfaceInfo[]>;
    expect(sharingAddresses(41100, "studio", interfaces)).toEqual([
      { label: "This computer's name", url: "http://studio.local:41100" },
      { label: "Network address", url: "http://10.0.0.5:41100" },
      { label: "Tailscale address", url: "http://100.101.102.103:41100" },
    ]);
    expect(sharingAddresses(1, "name with spaces", {})).toEqual([]);
  });
});

describe("backups and restore", () => {
  it("backs up on request and restores a chosen backup, backing up what's there first", async () => {
    await start();
    const app = () => host!.current().app;
    const kept = createPage(host!.current().db, { title: "In the backup" });
    const made = await app().inject({ method: "POST", url: "/hb/api/backups", headers: local });
    expect(made.json()).toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const later = createPage(host!.current().db, { title: "Made after the backup" });
    const status = (await app().inject({ url: "/hb/api/backups", headers: local })).json();
    expect(status.backups).toHaveLength(1);
    expect(status.canChooseFolder).toBe(true);
    const name = status.backups[0].name as string;

    expect((await app().inject({ method: "POST", url: "/hb/api/backups/restore", headers: local, payload: { name } })).statusCode).toBe(400);
    expect((await app().inject({ method: "POST", url: "/hb/api/backups/restore", headers: local, payload: { name: "nope", confirm: "restore" } })).statusCode).toBe(404);
    const before = (await app().inject({ url: "/hb/api/app" })).json().instance;
    expect((await app().inject({ method: "POST", url: "/hb/api/backups/restore", headers: local, payload: { name, confirm: "restore" } })).statusCode).toBe(200);
    await until(async () => (await host!.current().app.inject({ url: "/hb/api/app" })).json().instance !== before, "the restart after restoring");

    expect(getPage(host!.current().db, kept.id)?.title).toBe("In the backup");
    expect(getPage(host!.current().db, later.id)).toBeUndefined();
    const after = (await app().inject({ url: "/hb/api/backups", headers: local })).json();
    expect(after.lastRestore).toMatchObject({ ok: true });
    // The safety backup taken first is there to go back to, and the restored one stays until the next rotation.
    expect(after.backups).toHaveLength(2);
    expect(after.backups[1].name).toBe(name);
    // Still signed in from the window after the restore.
    expect((await app().inject({ url: "/hb/api/pages", headers: local })).statusCode).toBe(200);
  });

  it("clears what an interrupted restore left when it starts, and leaves a backup being made alone", async () => {
    mkdirSync(join(root, "data", ".backup-restore-abc123"), { recursive: true });
    mkdirSync(join(root, "data", ".backup-def456"));
    await start();
    expect(readdirSync(join(root, "data")).filter((name) => name.startsWith(".backup-"))).toEqual([".backup-def456"]);
  });

  it("changes the backup folder only from the computer itself, and only to a full path", async () => {
    await start();
    const app = host!.current().app;
    const chosen = join(root, "Cloud Drive", "Homebase Backups");
    expect((await app.inject({ method: "PUT", url: "/hb/api/backups/folder", headers: local, payload: { folder: "relative/path" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url: "/hb/api/backups/folder", headers: local, payload: { folder: chosen } })).json().folder).toBe(chosen);
    expect(loadSettings(join(root, "settings.json")).backupFolder).toBe(chosen);
    expect((await app.inject({ method: "PUT", url: "/hb/api/backups/folder", headers: local, payload: { folder: null } })).json().folder).toBe(join(root, "Backups"));
  });
});

describe("a headless server", () => {
  const server = (extra: Partial<HostOptions> = {}) =>
    start({ mode: "server", localKey: undefined, port: 0, fixedBackupFolder: join(root, "server-backups"), account: { email: "me@example.test", password: "first password, long" }, ...extra });

  it("creates the account from its environment, and takes a changed password from there", async () => {
    await server();
    const app = () => host!.current().app;
    const login = (password: string) => app().inject({ method: "POST", url: "/hb/api/login", payload: { email: "me@example.test", password } });
    expect((await app().inject({ url: "/hb/api/session" })).json()).toMatchObject({ needsSetup: false, signedIn: false, passwordOnly: false });
    expect((await login("first password, long")).statusCode).toBe(200);
    await host!.stop();
    await server({ account: { email: "me@example.test", password: "second password, long" } });
    expect((await login("first password, long")).statusCode).toBe(401);
    expect((await login("second password, long")).statusCode).toBe(200);
  });

  it("won't listen beyond this computer until there's a password to sign in with", async () => {
    await expect(server({ host: EVERY_ADDRESS, account: null })).rejects.toThrow(/HOMEBASE_PASSWORD/);
    // On this computer only, the account can be made in the browser first.
    await server({ account: null });
    expect((await host!.current().app.inject({ url: "/hb/api/session" })).json()).toMatchObject({ needsSetup: true });
    await host!.stop();
    host = null;
    await server({ host: EVERY_ADDRESS });
    expect(host!.bound()).toBe(EVERY_ADDRESS);
    await host!.stop();
    // Once an account with a password exists, the environment needn't repeat it.
    await server({ host: EVERY_ADDRESS, account: null });
    expect(host!.bound()).toBe(EVERY_ADDRESS);
  });

  it("has no sharing switch, and keeps its backup folder", async () => {
    await server();
    const signIn = await host!.current().app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "me@example.test", password: "first password, long" } });
    const cookie = { cookie: `${signIn.cookies[0]!.name}=${signIn.cookies[0]!.value}` };
    expect((await host!.current().app.inject({ url: "/hb/api/sharing", headers: cookie })).statusCode).toBe(404);
    const status = (await host!.current().app.inject({ url: "/hb/api/backups", headers: cookie })).json();
    expect(status).toMatchObject({ folder: join(root, "server-backups"), canChooseFolder: false });
  });

  it("shows the welcome until it's answered, and never over existing pages", async () => {
    await server();
    const signIn = await host!.current().app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "me@example.test", password: "first password, long" } });
    const headers = { cookie: `${signIn.cookies[0]!.name}=${signIn.cookies[0]!.value}` };
    const app = host!.current().app;
    expect((await app.inject({ url: "/hb/api/welcome", headers })).json()).toEqual({ show: true });
    const { show, starterId } = (await app.inject({ method: "POST", url: "/hb/api/welcome", headers })).json();
    expect(show).toBe(false);
    // Someone who has never used Homebase starts on a page that shows them around.
    expect(getPage(host!.current().db, starterId)).toMatchObject({ title: "Getting started" });
    const { text } = host!.current().db.prepare("SELECT text FROM page_body WHERE page_id = ?").get(starterId) as { text: string };
    expect(text).toContain("Press + New page in the sidebar");
    expect(text).not.toContain("backup folder");
    // Answering twice, or over a workspace that has pages, doesn't add another.
    expect((await app.inject({ method: "POST", url: "/hb/api/welcome", headers })).json()).toEqual({ show: false, starterId: null });
    host!.current().db.prepare("DELETE FROM app_setting").run();
    expect((await app.inject({ url: "/hb/api/welcome", headers })).json()).toEqual({ show: false });
  });

  it("reads only a Notion cache it found itself when asked from a browser", async () => {
    await server();
    const signIn = await host!.current().app.inject({ method: "POST", url: "/hb/api/login", payload: { email: "me@example.test", password: "first password, long" } });
    const headers = { cookie: `${signIn.cookies[0]!.name}=${signIn.cookies[0]!.value}` };
    const res = await host!.current().app.inject({ method: "POST", url: "/hb/api/import", headers, payload: { cachePath: "/etc/passwd" } });
    expect(res.statusCode).toBe(403);
    expect((await host!.current().app.inject({ url: "/hb/api/import", headers })).json()).toMatchObject({ state: "idle", cacheFound: null, canChooseFile: false });
  });
});
