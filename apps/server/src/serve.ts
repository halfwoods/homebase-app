import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, readServerConfig } from "./config.js";
import { startHost } from "./host.js";
import { VERSION } from "./version.js";

// The headless server, for running Homebase on another computer so phones and laptops can reach it. See
// docs/self-hosting.md. It listens on loopback unless HOMEBASE_HOST says otherwise.

const here = dirname(fileURLToPath(import.meta.url));

let config;
try {
  config = readServerConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const webDir = resolve(process.env.HOMEBASE_WEB ?? resolve(here, "../../web/dist"));
if (!existsSync(webDir)) console.warn(`No web app at ${webDir}. Build it with \`pnpm build\`, or set HOMEBASE_WEB.`);

const host = await startHost({
  mode: "server",
  dataDir: config.dataDir,
  webDir,
  settingsPath: config.settingsPath,
  workDir: join(config.dataDir, "import-work"),
  defaultBackupFolder: config.backupsDir,
  fixedBackupFolder: config.backupsDir,
  port: config.port,
  host: config.host,
  secureCookies: config.secureCookies,
  version: VERSION,
  account: config.account,
  notionCachePaths: [],
  // `pnpm dev` runs the browser code from source, so there's no build for a tab to fall behind.
  ...(process.env.HOMEBASE_NO_BUILD_GUARD ? { buildId: null } : {}),
});

console.log(`Homebase ${VERSION} listening on http://${config.host}:${host.port}, data in ${config.dataDir}, backups in ${config.backupsDir}`);
if (config.host !== "127.0.0.1" && config.host !== "localhost" && !config.account) {
  console.warn("Listening beyond this computer with no HOMEBASE_PASSWORD: whoever opens it first creates the account. Open it now, or set HOMEBASE_EMAIL and HOMEBASE_PASSWORD.");
}

// Service managers and Docker kill a process some seconds after asking it to stop, and a stuck close mustn't leave
// them to do that silently.
const SHUTDOWN_LIMIT_MS = 15_000;
let stopping = false;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => {
      console.error(`Homebase didn't finish closing within ${SHUTDOWN_LIMIT_MS / 1000} seconds, so it's stopping anyway`);
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS).unref();
    host.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error("Homebase couldn't close cleanly:", error);
        process.exit(1);
      },
    );
  });
}
