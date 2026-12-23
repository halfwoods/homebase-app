import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { shippedPackages, thirdPartyLicences } from "../../../scripts/third-party-licences.mjs";

const root = join(import.meta.dirname, "..", "..", "..");

describe("the licences that ship with Homebase", () => {
  it("covers what the web app, the server and the desktop app use, and what those use in turn", () => {
    const names = shippedPackages(root).map((entry) => entry.name);
    // prosemirror-model comes in through TipTap, and builder-util-runtime through the updater.
    expect(names).toEqual(expect.arrayContaining(["react", "yjs", "prosemirror-model", "fastify", "better-sqlite3", "electron-updater", "builder-util-runtime"]));
  });

  it("leaves out tools that only build and test it", () => {
    const names = shippedPackages(root).map((entry) => entry.name);
    for (const tool of ["vite", "vitest", "typescript", "electron-builder", "@playwright/test"]) expect(names).not.toContain(tool);
  });

  it("gives every one of them its terms", () => {
    for (const { name, version, text } of shippedPackages(root)) expect(text.length, `${name} ${version}`).toBeGreaterThan(100);
  });

  it("puts each package's name, version and terms in one file", () => {
    const { name, version, text } = shippedPackages(root).find((entry) => entry.name === "yjs")!;
    const file = thirdPartyLicences(root);
    expect(file).toContain(`${name} ${version}`);
    expect(file).toContain(text);
  });

  it("includes Homebase's own, which has to come with every copy", () => {
    expect(thirdPartyLicences(root)).toContain(readFileSync(join(root, "LICENSE"), "utf8").trim());
  });
});
