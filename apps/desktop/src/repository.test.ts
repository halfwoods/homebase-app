import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..", "..");
const config = JSON.parse(readFileSync(join(root, "homebase.config.json"), "utf8")) as { repository: string; appId: string; productName: string };
const documents = ["README.md", ...readdirSync(join(root, "docs")).filter((name) => name.endsWith(".md")).map((name) => join("docs", name))];

describe("the repository named in homebase.config.json", () => {
  it("is the one every GitHub link in the README and docs points to", () => {
    for (const document of documents) {
      const text = readFileSync(join(root, document), "utf8");
      for (const [, repository] of text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?=[/)\s"'`#]|$)/g)) {
        expect(`${document}: ${repository}`).toBe(`${document}: ${config.repository}`);
      }
    }
  });

  it("is where the packed app looks for updates", async () => {
    const { default: builder } = (await import(join(import.meta.dirname, "..", "electron-builder.config.cjs"))) as {
      default: { appId: string; productName: string; publish: { provider: string; owner: string; repo: string }[] };
    };
    expect(builder.publish).toEqual([expect.objectContaining({ provider: "github", owner: config.repository.split("/")[0], repo: config.repository.split("/")[1] })]);
    expect(builder.appId).toBe(config.appId);
    expect(builder.productName).toBe(config.productName);
  });
});
