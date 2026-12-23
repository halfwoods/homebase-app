import { createReadStream, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { openDb } from "./db.js";
import { saveFile } from "./files.js";
import { NotionCacheImporter } from "./importNotion.js";
import { fetchNotion } from "./notionFetch.js";
import { translateNotionCache } from "./notionTranslate.js";

// Notes and the password's hash are for this user's eyes, whatever the system's default for new files is.
process.umask(0o077);

const USAGE = `Usage:
  HOMEBASE_DATA=<data folder> pnpm import:notion <path to notion.db>
  HOMEBASE_NOTION_TOKEN_FILE=<file> pnpm import:notion fetch <cache folder>
  HOMEBASE_DATA=<data folder> pnpm import:notion merge <cache folder>
  HOMEBASE_DATA=<data folder> pnpm import:notion repair-tree <path to notion.db> <path to the merge's source.db>`;

const [first, second, third] = process.argv.slice(2);
const dataDir = process.env.HOMEBASE_DATA;

if (first === "fetch") {
  const tokenFile = process.env.HOMEBASE_NOTION_TOKEN_FILE;
  if (!second || !tokenFile) {
    console.error(USAGE);
    process.exit(1);
  }
  const report = await fetchNotion({ token: readFileSync(resolve(tokenFile), "utf8").trim(), cacheDir: resolve(second), log: console.log });
  console.log(JSON.stringify(report, null, 2));
} else if (first === "merge") {
  // No default for the target: an import must never land in a database by accident.
  if (!second || !dataDir) {
    console.error(USAGE);
    process.exit(1);
  }
  const cacheDir = resolve(second);
  const sourcePath = join(cacheDir, "source.db");
  const translation = translateNotionCache(cacheDir, sourcePath);
  const db = openDb(resolve(dataDir));
  // Files first, because the rows that refer to them commit together in the import that follows.
  const source = new Database(sourcePath, { readonly: true });
  for (const file of source.prepare("SELECT hash, name, mime FROM hosted_file").all() as { hash: string; name: string; mime: string }[]) {
    await saveFile(db, resolve(dataDir), createReadStream(join(cacheDir, "files", file.hash.slice(0, 2), file.hash)), file.name, file.mime);
  }
  source.close();
  const report = new NotionCacheImporter(db, sourcePath, { refresh: true }).run();
  db.close();
  console.log(JSON.stringify({ translation, report }, null, 2));
} else if (first === "repair-tree") {
  if (!second || !third || !dataDir) {
    console.error(USAGE);
    process.exit(1);
  }
  const db = openDb(resolve(dataDir));
  const report = new NotionCacheImporter(db, resolve(second)).repairTree(resolve(third));
  db.close();
  console.log(JSON.stringify(report, null, 2));
} else {
  if (!first || !dataDir) {
    console.error(USAGE);
    process.exit(1);
  }
  const db = openDb(resolve(dataDir));
  const report = new NotionCacheImporter(db, resolve(first)).run();
  db.close();
  console.log(JSON.stringify(report, null, 2));
}
