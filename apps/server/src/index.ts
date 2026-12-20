import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./app.js";

const here = dirname(fileURLToPath(import.meta.url));
const production = process.env.NODE_ENV === "production";

const { app } = await buildApp({
  dataDir: resolve(process.env.HOMEBASE_DATA ?? resolve(here, "../../../data")),
  webDir: resolve(here, "../../web/dist"),
  secureCookies: production,
  // `pnpm dev` runs the browser code from source, so there's no build for a tab to fall behind.
  ...(process.env.HOMEBASE_NO_BUILD_GUARD ? { buildId: null } : {}),
});

// Loopback only by default: reach it from other devices through a reverse proxy or a private network, which adds HTTPS.
console.log(`Homebase listening on ${await app.listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 3100) })}`);

// Service managers kill a process some seconds after asking it to stop, and a stuck close mustn't leave them to do that silently.
const SHUTDOWN_LIMIT_MS = 15_000;
let stopping = false;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => {
      console.error(`Homebase didn't finish closing within ${SHUTDOWN_LIMIT_MS / 1000} seconds, so it's stopping anyway`);
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS);
    app.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error("Homebase couldn't close cleanly:", error);
        process.exit(1);
      },
    );
  });
}
