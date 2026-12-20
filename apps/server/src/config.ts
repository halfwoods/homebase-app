import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MIN_PASSWORD_LENGTH } from "./auth.js";

// How a headless server (self-hosting, Docker) is set up. Everything comes from the environment, so the same
// build runs anywhere. The desktop app doesn't use this: it works its paths out from the operating system.
export interface ServerConfig {
  dataDir: string;
  host: string;
  port: number;
  backupsDir: string;
  settingsPath: string;
  secureCookies: boolean;
  account: { email: string; password: string } | null;
}

export class ConfigError extends Error {}

const DEFAULT_PORT = 3100;

function readPort(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`HOMEBASE_PORT must be a whole number from 0 to 65535, not "${raw}"`);
  return port;
}

function readFlag(name: string, raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new ConfigError(`${name} must be true or false, not "${raw}"`);
}

export function readServerConfig(env: Record<string, string | undefined>, cwd = process.cwd(), readFile: (path: string) => string = (path) => readFileSync(path, "utf8")): ServerConfig {
  const dataDir = resolve(cwd, env.HOMEBASE_DATA || "data");
  const passwordFile = env.HOMEBASE_PASSWORD_FILE;
  const password = passwordFile ? readFile(resolve(cwd, passwordFile)).trim() : env.HOMEBASE_PASSWORD;
  const email = env.HOMEBASE_EMAIL?.trim();
  if (password !== undefined && password !== "") {
    if (!email) throw new ConfigError("HOMEBASE_PASSWORD needs HOMEBASE_EMAIL too: it's the name you sign in with");
    if (password.length < MIN_PASSWORD_LENGTH) throw new ConfigError(`HOMEBASE_PASSWORD needs at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  return {
    dataDir,
    host: env.HOMEBASE_HOST || "127.0.0.1",
    port: readPort(env.HOMEBASE_PORT ?? env.PORT),
    backupsDir: resolve(cwd, env.HOMEBASE_BACKUPS || join(dataDir, "backups")),
    settingsPath: join(dataDir, "settings.json"),
    secureCookies: readFlag("HOMEBASE_SECURE_COOKIES", env.HOMEBASE_SECURE_COOKIES),
    account: email && password ? { email, password } : null,
  };
}
