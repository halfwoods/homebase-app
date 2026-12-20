import { readFileSync } from "node:fs";
import { build } from "esbuild";

// The server's commands, for self-hosting. Dependencies stay in node_modules, as `pnpm install --prod` leaves them.
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

await build({
  entryPoints: ["src/serve.ts", "src/import-notion.ts", "src/backup-cli.ts", "src/password-cli.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  outdir: "dist",
  define: { __HOMEBASE_VERSION__: JSON.stringify(version) },
  logLevel: "warning",
});
