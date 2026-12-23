import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ServiceError, type RemoteApi, type RemoteStatus } from "./services.js";

// Gives Homebase a private HTTPS address on the person's own Tailscale network, by running Tailscale's own command.
// Homebase keeps nothing about it: whether it's on is always read back from Tailscale.

export interface CommandResult {
  code: number | null;
  stdout: string;
  // Everything it printed, warnings and errors included.
  output: string;
}

// Runs Tailscale's command, or answers null when Tailscale isn't installed. Stops early once `enough` says so.
export type RunTailscale = (args: string[], enough?: (output: string) => boolean) => Promise<CommandResult | null>;

const TIMEOUT_MS = 20_000;
// The usual HTTPS port, then one to fall back on when something else on this computer already has it.
const HTTPS_PORTS = [443, 8443];
// Where Tailscale asks its owner to allow HTTPS. Nothing else its command prints is ever offered as a link.
const CONSENT_URL = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/;

// Fixed places rather than the PATH, which an app opened from the Dock or Start menu doesn't get.
function commandPaths(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (env.HOMEBASE_TAILSCALE) return [env.HOMEBASE_TAILSCALE];
  if (platform === "darwin") return ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale"];
  if (platform === "win32") return [join(env.ProgramFiles ?? "C:\\Program Files", "Tailscale", "tailscale.exe")];
  return ["/usr/bin/tailscale", "/usr/local/bin/tailscale", "/snap/bin/tailscale", "/run/current-system/sw/bin/tailscale"];
}

export function tailscaleCommand(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): RunTailscale {
  return (args, enough) => {
    const path = commandPaths(platform, env).find((candidate) => existsSync(candidate));
    if (!path) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      // The Mac app and its command are one program, and this is how it's told to be the command.
      const child = spawn(path, args, { env: { ...env, TAILSCALE_BE_CLI: "1" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let output = "";
      const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
      const collect = (chunk: Buffer) => {
        output += chunk.toString();
        if (enough?.(output)) child.kill();
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        collect(chunk);
      });
      child.stderr.on("data", collect);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, output });
      });
    });
  };
}

interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  // Addresses opened to the whole internet with Tailscale Funnel, which otherwise look just like private ones.
  AllowFunnel?: Record<string, boolean>;
  Foreground?: Record<string, ServeConfig>;
}

interface TailscaleStatus {
  BackendState?: string;
  Self?: { DNSName?: string; UserID?: number };
  Peer?: Record<string, { OS?: string; UserID?: number }> | null;
}

function parse<T>(result: CommandResult): T | null {
  try {
    return result.code === 0 ? ((JSON.parse(result.stdout) as T | null) ?? null) : null;
  } catch {
    return null;
  }
}

const addressOf = (name: string, httpsPort: number) => `https://${name}${httpsPort === 443 ? "" : `:${httpsPort}`}`;

// The HTTPS ports that lead to one of these ports on this computer, including any set up by hand.
const servedOn = (config: ServeConfig, name: string, ports: number[]): number[] =>
  Object.keys(config.TCP ?? {})
    .map(Number)
    .filter((httpsPort) => {
      const proxy = config.Web?.[`${name}:${httpsPort}`]?.Handlers?.["/"]?.Proxy;
      return config.TCP?.[httpsPort]?.HTTPS === true && ports.some((port) => proxy === `http://127.0.0.1:${port}` || proxy === `http://localhost:${port}`);
    })
    .sort((a, b) => a - b);

const inUse = (config: ServeConfig, httpsPort: number): boolean =>
  config.TCP?.[httpsPort] !== undefined ||
  Object.keys(config.Web ?? {}).some((address) => address.endsWith(`:${httpsPort}`)) ||
  Object.values(config.Foreground ?? {}).some((other) => inUse(other, httpsPort));

interface Remote extends RemoteApi {
  // Points whatever still leads to a former port at the current one. False when Tailscale isn't there to ask.
  follow(): Promise<boolean>;
}

// `former` lists ports Homebase has moved away from, which an address may still lead to.
export function createRemote({ port, former, run }: { port: () => number; former: () => number[]; run: RunTailscale }): Remote {
  const missing: RemoteStatus = { state: "missing", name: null, url: null, public: false, phoneSeen: false };

  async function look(): Promise<{ status: RemoteStatus; config: ServeConfig; stale: number[]; ours: number[] }> {
    const nothing = { config: {}, stale: [], ours: [] };
    const found = await run(["status", "--json"]);
    if (!found) return { status: missing, ...nothing };
    const network = parse<TailscaleStatus>(found);
    const name = network?.Self?.DNSName?.replace(/\.$/, "") ?? "";
    if (network?.BackendState !== "Running" || !name) return { status: { ...missing, state: "stopped" }, ...nothing };
    const phoneSeen = Object.values(network.Peer ?? {}).some((peer) => peer.UserID === network.Self?.UserID && /^(ios|android)$/i.test(peer.OS ?? ""));
    const served = await run(["serve", "status", "--json"]);
    const config = served && parse<ServeConfig>(served);
    // Without knowing what's already there, turning it on could replace something else.
    if (!config) throw new ServiceError(502, "Tailscale didn't say what it's already serving. Update Tailscale, then try again.");
    const current = servedOn(config, name, [port()]);
    const stale = servedOn(config, name, former().filter((old) => old !== port()));
    const ours = [...current, ...stale];
    // One left on a former port still counts as on, so it can be turned off.
    // With several, one open to the whole internet is the one to say something about.
    const open = ours.find((candidate) => config.AllowFunnel?.[`${name}:${candidate}`] === true);
    const httpsPort = open ?? ours[0];
    if (httpsPort === undefined) return { status: { state: "ready", name, url: null, public: false, phoneSeen }, config, stale, ours };
    return { status: { state: "on", name, url: addressOf(name, httpsPort), public: open !== undefined, phoneSeen }, config, stale, ours };
  }

  function failed(output: string): ServiceError {
    if (/access denied/i.test(output)) {
      return new ServiceError(409, "Tailscale doesn't let your account change this yet. In a terminal, run: sudo tailscale set --operator=$USER. Then try again.");
    }
    const reason = output.trim().split("\n")[0]?.trim();
    return new ServiceError(502, `Tailscale couldn't do that${reason ? `: ${reason}` : ". Try again in a moment."}`);
  }

  const serve = (httpsPort: number) => run(["serve", "--bg", "--yes", `--https=${httpsPort}`, String(port())], (output) => CONSENT_URL.test(output));

  return {
    status: async () => (await look()).status,

    async set(enabled) {
      const { status, config, ours } = await look();
      if (status.state === "missing") throw new ServiceError(409, "Install Tailscale on this computer first");
      if (status.state === "stopped") throw new ServiceError(409, "Open Tailscale on this computer and sign in first");
      if (!enabled) {
        for (const httpsPort of ours) {
          const result = await run(["serve", `--https=${httpsPort}`, "--set-path=/", "off"]);
          if (result?.code !== 0) throw failed(result?.output ?? "");
        }
        const after = (await look()).status;
        if (after.state === "on") throw failed("");
        return { ...after, allowUrl: null };
      }
      if (status.state === "on") return { ...status, allowUrl: null };
      const free = HTTPS_PORTS.find((candidate) => !inUse(config, candidate));
      if (free === undefined) throw new ServiceError(409, `Tailscale is already using ports ${HTTPS_PORTS.join(" and ")} on this computer for something else, so Homebase left them alone.`);
      const result = await serve(free);
      const allowUrl = CONSENT_URL.exec(result?.output ?? "")?.[0] ?? null;
      const after = (await look()).status;
      if (after.state !== "on" && !allowUrl) throw failed(result?.output ?? "");
      return { ...after, allowUrl: after.state === "on" ? null : allowUrl };
    },

    async follow() {
      const { status, stale } = await look();
      if (status.state === "missing" || status.state === "stopped") return false;
      if (stale.length === 0) return true;
      for (const httpsPort of stale) {
        const result = await serve(httpsPort);
        if (result?.code !== 0) throw failed(result?.output ?? "");
      }
      return (await look()).stale.length === 0;
    },
  };
}
