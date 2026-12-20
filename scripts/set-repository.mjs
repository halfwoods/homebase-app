// Moves the project to another GitHub repository: `node scripts/set-repository.mjs owner/name`. Updates
// homebase.config.json, which the build, updater, release workflow and app read, and the links in the README and docs.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const next = process.argv[2];
if (!next || !/^[\w.-]+\/[\w.-]+$/.test(next)) {
  console.error("Usage: node scripts/set-repository.mjs owner/name");
  process.exit(1);
}

const configPath = join(root, "homebase.config.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));
const previous = config.repository;
config.repository = next;
writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

const documents = ["README.md", ...readdirSync(join(root, "docs")).filter((name) => name.endsWith(".md")).map((name) => join("docs", name))];
for (const document of documents) {
  const path = join(root, document);
  const text = readFileSync(path, "utf8");
  const changed = text.split(`github.com/${previous}`).join(`github.com/${next}`);
  if (changed !== text) {
    writeFileSync(path, changed);
    console.log(`Updated ${document}`);
  }
}
console.log(`The repository is now ${next}.`);
