import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRemote, tailscaleCommand, type CommandResult, type RunTailscale } from "./tailscale.js";

const said = (output: string, code: number | null = 0): CommandResult => ({ code, stdout: code === 0 ? output : "", output });

const NAME = "garden.example.ts.net";
const PORT = 41100;
const RUNNING = { BackendState: "Running", Self: { DNSName: `${NAME}.`, UserID: 1 }, Peer: null as unknown };

const served = (httpsPort: number, proxy: string) => ({ TCP: { [httpsPort]: { HTTPS: true } }, Web: { [`${NAME}:${httpsPort}`]: { Handlers: { "/": { Proxy: proxy } } } } });

// Answers like Tailscale's command does, and remembers what it was asked to change.
function pretend({ status = RUNNING as object, config = {} as object, former = [] as number[], change }: { status?: object; config?: object; former?: number[]; change?: CommandResult } = {}) {
  const changes: string[] = [];
  let current = config;
  const run: RunTailscale = async (args) => {
    if (args[0] === "status") return said(JSON.stringify(status));
    if (args[1] === "status") return said(JSON.stringify(current));
    changes.push(args.join(" "));
    if (change) return change;
    const httpsPort = Number(/--https=(\d+)/.exec(args.join(" "))![1]);
    const { TCP = {}, Web = {}, ...rest } = current as Partial<ReturnType<typeof served>>;
    const { [httpsPort]: _tcp, ...otherTcp } = TCP;
    const { [`${NAME}:${httpsPort}`]: _web, ...otherWeb } = Web;
    const added = args.at(-1) === "off" ? null : served(httpsPort, `http://127.0.0.1:${args.at(-1)}`);
    current = { ...rest, TCP: { ...otherTcp, ...added?.TCP }, Web: { ...otherWeb, ...added?.Web } };
    return said("Serve started and running in the background.");
  };
  return { remote: createRemote({ port: () => PORT, former: () => former, run }), changes };
}

describe("an address from anywhere, through Tailscale", () => {
  it("says what's missing before it can be turned on", async () => {
    const none = createRemote({ port: () => PORT, former: () => [], run: async () => null });
    expect(await none.status()).toEqual({ state: "missing", name: null, url: null, public: false, phoneSeen: false });
    await expect(none.set(true)).rejects.toThrow("Install Tailscale");
    const signedOut = pretend({ status: { BackendState: "NeedsLogin", Self: { DNSName: "" } } });
    expect(await signedOut.remote.status()).toMatchObject({ state: "stopped" });
    await expect(signedOut.remote.set(true)).rejects.toThrow("sign in first");
    // With the app closed, the command prints an error and no JSON.
    const closed = createRemote({ port: () => PORT, former: () => [], run: async () => (said("failed to connect to local tailscaled", 1)) });
    expect(await closed.status()).toMatchObject({ state: "stopped" });
  });

  it("turns on and off, and only counts a phone on the same account", async () => {
    const { remote, changes } = pretend({ status: { ...RUNNING, Peer: { a: { OS: "iOS", UserID: 2 }, b: { OS: "macOS", UserID: 1 } } } });
    expect(await remote.status()).toEqual({ state: "ready", name: NAME, url: null, public: false, phoneSeen: false });
    expect(await remote.set(true)).toEqual({ state: "on", name: NAME, url: `https://${NAME}`, public: false, phoneSeen: false, allowUrl: null });
    // Already on, so nothing is run again.
    await remote.set(true);
    expect(await remote.set(false)).toMatchObject({ state: "ready", url: null });
    expect(changes).toEqual(["serve --bg --yes --https=443 41100", "serve --https=443 --set-path=/ off"]);
    const withPhone = pretend({ status: { ...RUNNING, Peer: { a: { OS: "android", UserID: 1 } } } });
    expect(await withPhone.remote.status()).toMatchObject({ phoneSeen: true });
  });

  it("never replaces something else Tailscale is serving", async () => {
    const other = served(443, "http://127.0.0.1:3000");
    const beside = pretend({ config: other });
    expect(await beside.remote.status()).toMatchObject({ state: "ready" });
    expect(await beside.remote.set(true)).toMatchObject({ state: "on", url: `https://${NAME}:8443` });
    const full = pretend({ config: { ...other, Foreground: { session: served(8443, "http://127.0.0.1:3001") } } });
    await expect(full.remote.set(true)).rejects.toThrow("left them alone");
    expect(full.changes).toEqual([]);
    const unreadable = createRemote({ port: () => PORT, former: () => [], run: async (args) => (args[0] === "status" ? said(JSON.stringify(RUNNING)) : said("", 1)) });
    await expect(unreadable.set(true)).rejects.toThrow("didn't say");
  });

  it("moves an address left on any former port, and can still turn it off", async () => {
    const left = { config: served(8443, "http://127.0.0.1:40002"), former: [40001, 40002] };
    const moved = pretend(left);
    expect(await moved.remote.follow()).toBe(true);
    expect(moved.changes).toEqual(["serve --bg --yes --https=8443 41100"]);
    const off = pretend(left);
    expect(await off.remote.status()).toMatchObject({ state: "on" });
    expect(await off.remote.set(false)).toMatchObject({ state: "ready" });
    // Off isn't believed until Tailscale stops listing it.
    await expect(pretend({ ...left, change: said("") }).remote.set(false)).rejects.toThrow("couldn't do that");
    const away = pretend({ ...left, status: { BackendState: "Stopped" } });
    expect(await away.remote.follow()).toBe(false);
  });

  it("says when an address is open to the whole internet", async () => {
    const funnel = pretend({ config: { ...served(443, `http://127.0.0.1:${PORT}`), AllowFunnel: { [`${NAME}:443`]: true } } });
    expect(await funnel.remote.status()).toMatchObject({ state: "on", public: true });
    // Also when it's a second address, on a port Homebase wouldn't have picked, and turning off closes both.
    const [usual, byHand] = [served(443, `http://127.0.0.1:${PORT}`), served(10000, `http://localhost:${PORT}`)];
    const second = pretend({ config: { TCP: { ...usual.TCP, ...byHand.TCP }, Web: { ...usual.Web, ...byHand.Web }, AllowFunnel: { [`${NAME}:10000`]: true } } });
    expect(await second.remote.status()).toMatchObject({ state: "on", public: true, url: `https://${NAME}:10000` });
    expect(await second.remote.set(false)).toMatchObject({ state: "ready", public: false });
    expect(second.changes).toEqual(["serve --https=443 --set-path=/ off", "serve --https=10000 --set-path=/ off"]);
  });

  it("passes on Tailscale's page for allowing HTTPS, and no other link", async () => {
    const ask = pretend({ change: said("\nServe is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=abc\n\n", null) });
    expect(await ask.remote.set(true)).toMatchObject({ state: "ready", allowUrl: "https://login.tailscale.com/f/serve?node=abc" });
    const elsewhere = pretend({ change: said("Visit https://login.tailscale.com.evil.example/f/serve", 1) });
    await expect(elsewhere.remote.set(true)).rejects.toThrow("Tailscale couldn't do that");
    const denied = pretend({ change: said("sending serve config: Access denied: serve config denied", 1) });
    await expect(denied.remote.set(true)).rejects.toThrow("sudo tailscale set --operator=$USER");
  });
});

describe.skipIf(process.platform === "win32")("running Tailscale's command", () => {
  it("runs the program at a fixed place, and stops one that waits once it has said enough", async () => {
    const dir = mkdtempSync(join(tmpdir(), "homebase-tailscale-"));
    try {
      const path = join(dir, "tailscale");
      writeFileSync(path, '#!/bin/sh\necho "$TAILSCALE_BE_CLI $*"\necho "Warning: versions differ" >&2\nif [ "$1" = wait ]; then exec sleep 60; fi\n');
      chmodSync(path, 0o755);
      const run = tailscaleCommand(process.platform, { ...process.env, HOMEBASE_TAILSCALE: path });
      expect(await run(["status", "--json"])).toMatchObject({ code: 0, stdout: "1 status --json\n" });
      const before = Date.now();
      expect(await run(["wait"], (output) => output.includes("wait"))).toMatchObject({ code: null });
      expect(Date.now() - before).toBeLessThan(5000);
      expect(await tailscaleCommand(process.platform, { HOMEBASE_TAILSCALE: join(dir, "absent") })(["status"])).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
