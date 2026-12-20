// Puts together apps/desktop/app: the folder electron-builder packs, and the one `pnpm --filter @homebase/desktop start`
// runs. It holds the bundled main process, preload and server, the built web app, and a package.json whose only
// dependency is better-sqlite3. That one ships ready-made Node-API binaries for every platform, which Electron loads
// as they are, so nothing needs compiling.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const desktop = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(desktop, "..", "..");
const out = join(desktop, "app");
const web = join(root, "apps", "web", "dist");
const config = JSON.parse(readFileSync(join(root, "homebase.config.json"), "utf8"));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const serverRequire = createRequire(join(root, "apps", "server", "package.json"));
const sqliteVersion = JSON.parse(readFileSync(serverRequire.resolve("better-sqlite3/package.json"), "utf8")).version;
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });

if (!process.argv.includes("--skip-web") || !existsSync(join(web, "index.html"))) {
  run("pnpm", ["--filter", "@homebase/web", "build"], root);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const common = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: "linked",
  logLevel: "warning",
  external: ["electron", "better-sqlite3"],
  define: { __HOMEBASE_VERSION__: JSON.stringify(version) },
};
await build({ ...common, entryPoints: { main: join(desktop, "src", "main.ts") }, outExtension: { ".js": ".cjs" }, outdir: out });
await build({ ...common, entryPoints: { preload: join(desktop, "src", "preload.ts") }, outExtension: { ".js": ".cjs" }, outdir: out, sourcemap: false });
await build({ ...common, entryPoints: { server: join(desktop, "src", "server-process.ts") }, outExtension: { ".js": ".cjs" }, outdir: out });

cpSync(web, join(out, "web"), { recursive: true });
cpSync(join(desktop, "build", "icon.png"), join(out, "icon.png"));

writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: "homebase",
      productName: config.productName,
      version,
      description: "Your notes, pages and databases, on your own computer.",
      main: "main.cjs",
      author: config.publisher,
      license: "GPL-3.0-or-later",
      homepage: `https://github.com/${config.repository}`,
      private: true,
      dependencies: { "better-sqlite3": sqliteVersion },
    },
    null,
    2,
  )}\n`,
);

run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], out);
console.log(`Staged Homebase ${version} in ${out}`);
