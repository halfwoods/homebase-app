// The licences of the open-source packages that ship inside Homebase. Most of them ask for their notice to travel with
// every copy, and bundling strips it, so the web build writes them all to one file, which Settings shows.
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const APPS = ["web", "server", "desktop"];
const LICENCE_FILE = /^(licen[cs]e|copying|notice)/i;

const mitText = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const readManifest = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

// Looks where Node would: in node_modules beside the package, then in each folder above it.
function find(name, from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(dir) === dir) return null;
  }
}

function termsOf(dir, manifest) {
  const files = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && LICENCE_FILE.test(entry.name));
  if (files.length > 0) return files.map((entry) => readFileSync(join(dir, entry.name), "utf8").trim()).join("\n\n");
  // A few packages name the MIT licence without including it.
  const author = typeof manifest.author === "string" ? manifest.author : manifest.author?.name;
  if (manifest.license === "MIT") return mitText(author ?? `the ${manifest.name} authors`);
  throw new Error(`${manifest.name} ${manifest.version} comes with no licence text (it says "${manifest.license}"). Add its terms to scripts/third-party-licences.mjs.`);
}

export function shippedPackages(root) {
  const found = new Map();
  const visit = (dir, manifest) => {
    const optional = { ...manifest.optionalDependencies, ...manifest.peerDependencies };
    for (const name of Object.keys({ ...manifest.dependencies, ...optional })) {
      const next = find(name, dir);
      if (!next) {
        if (name in optional) continue;
        throw new Error(`${name}, which ${manifest.name} needs, isn't installed`);
      }
      if (found.has(next)) continue;
      const details = readManifest(next);
      found.set(next, { name: details.name, version: details.version, licence: details.license, text: termsOf(next, details) });
      visit(next, details);
    }
  };
  for (const app of APPS) {
    const dir = join(root, "apps", app);
    // The Docker image is built without the desktop app.
    if (existsSync(join(dir, "package.json"))) visit(realpathSync(dir), readManifest(dir));
  }
  const unique = new Map([...found.values()].map((entry) => [`${entry.name}@${entry.version}`, entry]));
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

export function thirdPartyLicences(root) {
  const line = "-".repeat(80);
  const packages = shippedPackages(root).map(({ name, version, licence, text }) => `${line}\n${name} ${version} (${licence})\n${line}\n\n${text}\n`);
  const own = readFileSync(join(root, "LICENSE"), "utf8").replace(/^\n+/, "").trimEnd();
  return `Homebase's own licence comes first, then those of the open-source packages it includes.\nThe desktop app is also built on Electron and Chromium, whose licences come with it as separate files.\n\n${line}\nHomebase (GPL-3.0-or-later)\n${line}\n\n${own}\n\n${packages.join("\n")}`;
}
