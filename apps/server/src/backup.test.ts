import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { buildApp } from "./app.js";
import { createBackup, latestBackup, removeBackupScratch, restoreBackup, verifyBackup } from "./backup.js";
import { BODY_FIELD, loadBody, projectBody, storeBody } from "./body.js";
import { saveFile } from "./files.js";
import { createPage, getPage, searchPages } from "./pages.js";

let root: string;
let dataDir: string;
let dest: string;
type Built = Awaited<ReturnType<typeof buildApp>>;
let built: Built;

function docWith(text: string): Y.Doc {
  const doc = new Y.Doc();
  const el = new Y.XmlElement("paragraph");
  el.insert(0, [new Y.XmlText(text)]);
  doc.getXmlFragment(BODY_FIELD).insert(0, [el]);
  return doc;
}

const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 3, minute, 0));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "homebase-backup-"));
  dataDir = join(root, "data");
  dest = join(root, "backups");
  built = await buildApp({ dataDir });
});

afterEach(async () => {
  await built.app.close();
  rmSync(root, { recursive: true, force: true });
});

describe("backups", () => {
  it("restores pages, bodies, search and files into a working app, taken while the app is live", async () => {
    const page = createPage(built.db, { title: "Keep me" });
    storeBody(built.db, page.id, docWith("the backup narwhal"));
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("file contents")]), "note.txt", "text/plain");

    const result = createBackup(dataDir, dest, 14, at(0));
    expect(result).toMatchObject({ pages: 1, files: 1 });

    const restored = join(root, "restored");
    restoreBackup(latestBackup(dest)!, restored);
    const second = await buildApp({ dataDir: restored });
    try {
      expect(getPage(second.db, page.id)?.title).toBe("Keep me");
      expect(searchPages(second.db, "narwhal").map((r) => r.id)).toEqual([page.id]);
      const doc = new Y.Doc();
      loadBody(second.db, page.id, doc);
      expect(projectBody(doc).text).toBe("the backup narwhal");

      const setup = await second.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "a@b.test", password: "long enough password" } });
      const cookie = setup.cookies[0]!;
      const served = await second.app.inject({ url: `/hb/api/files/${file.hash}`, headers: { cookie: `${cookie.name}=${cookie.value}` } });
      expect(served.body).toBe("file contents");
    } finally {
      await second.app.close();
    }
  });

  it("stores each file once across backups, and doesn't copy it again", async () => {
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("same bytes")]), "a.txt", "text/plain");
    createPage(built.db, { title: "x" });
    createBackup(dataDir, dest, 14, at(0));
    const stored = join(dest, "files", file.hash.slice(0, 2), file.hash);
    const firstWrite = statSync(stored).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    createBackup(dataDir, dest, 14, at(1));
    expect(statSync(stored).mtimeMs).toBe(firstWrite);
  });

  it("keeps only the newest snapshots, and pruning leaves files restorable", async () => {
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("shared")]), "a.txt", "text/plain");
    for (let minute = 0; minute < 4; minute++) createBackup(dataDir, dest, 2, at(minute));
    expect(readdirSync(dest).filter((name) => name !== "files")).toHaveLength(2);
    const latest = latestBackup(dest)!;
    expect(latest).toContain("03-03-00Z");

    const restored = join(root, "after-prune");
    restoreBackup(latest, restored);
    expect(existsSync(join(restored, "files", file.hash.slice(0, 2), file.hash))).toBe(true);
  });

  it("leaves no scratch files behind in the data folder", () => {
    createBackup(dataDir, dest, 14, at(0));
    expect(readdirSync(dataDir).filter((name) => name.startsWith(".backup-"))).toEqual([]);
  });

  it("ignores an interrupted backup", () => {
    createBackup(dataDir, dest, 14, at(0));
    const interrupted = join(dest, "2026-11-01T09-00-00Z.partial");
    mkdirSync(interrupted);
    writeFileSync(join(interrupted, "homebase.db"), "half written");
    expect(latestBackup(dest)).toContain("03-00-00Z");
  });

  it("clears scratch folders left by a stopped backup, and nothing else", () => {
    mkdirSync(join(dataDir, ".backup-left-behind"));
    writeFileSync(join(dataDir, ".backup-left-behind", "homebase.db"), "copy");
    removeBackupScratch(dataDir);
    expect(readdirSync(dataDir).filter((name) => name.startsWith(".backup-"))).toEqual([]);
    expect(existsSync(join(dataDir, "homebase.db"))).toBe(true);
  });

  it("skips files still being uploaded", () => {
    mkdirSync(join(dataDir, "files", "tmp"), { recursive: true });
    writeFileSync(join(dataDir, "files", "tmp", "upload"), "partial");
    expect(createBackup(dataDir, dest, 14, at(0)).files).toBe(0);
  });

  it("verifies a good backup and catches a missing file or a damaged database", async () => {
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("verify me")]), "a.txt", "text/plain");
    createPage(built.db, { title: "x" });
    const { path } = createBackup(dataDir, dest, 14, at(0));
    expect(verifyBackup(path)).toEqual({ pages: 1, files: 1 });

    const blob = join(dest, "files", file.hash.slice(0, 2), file.hash);
    rmSync(blob);
    expect(() => verifyBackup(path)).toThrow(/missing file/);
    // The same size as the original, which is what a check of sizes alone would miss.
    writeFileSync(blob, "verify ME");
    expect(() => verifyBackup(path)).toThrow(/damaged copy/);
    writeFileSync(blob, "verify me");

    writeFileSync(join(path, "homebase.db"), "this is not a database at all");
    expect(() => verifyBackup(path)).toThrow();
  });

  it("replaces a damaged backup copy from the original on the next run", async () => {
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("keep me safe")]), "a.txt", "text/plain");
    const blob = join(dest, "files", file.hash.slice(0, 2), file.hash);
    createBackup(dataDir, dest, 14, at(0));
    writeFileSync(blob, "keep me SAFE");
    const { path } = createBackup(dataDir, dest, 14, at(1));
    expect(readFileSync(blob, "utf8")).toBe("keep me safe");
    expect(verifyBackup(path).files).toBe(1);
  });

  it("never overwrites a good backup copy with a damaged original, and says so", async () => {
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("keep me safe")]), "a.txt", "text/plain");
    const blob = join(dest, "files", file.hash.slice(0, 2), file.hash);
    createBackup(dataDir, dest, 14, at(0));
    writeFileSync(join(dataDir, "files", file.hash.slice(0, 2), file.hash), "keep me SAFE");
    expect(createBackup(dataDir, dest, 14, at(1)).files).toBe(1);
    expect(readFileSync(blob, "utf8")).toBe("keep me safe");

    rmSync(blob);
    expect(() => createBackup(dataDir, dest, 14, at(2))).toThrow(/damaged/);
    // The database snapshot is still taken, because that's worth more than one file.
    expect(latestBackup(dest)).toMatch(/03-02-00Z$/);
  });

  it("still saves the database when a file is gone from the disk and the backup, and keeps older backups", async () => {
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("soon gone")]), "a.txt", "text/plain");
    createBackup(dataDir, dest, 1, at(0));
    rmSync(join(dest, "files", file.hash.slice(0, 2), file.hash));
    rmSync(join(dataDir, "files", file.hash.slice(0, 2), file.hash));
    expect(() => createBackup(dataDir, dest, 1, at(1))).toThrow(/damaged/);
    expect(latestBackup(dest)).toMatch(/03-01-00Z$/);
    // A limit of one would normally have removed the first, but nothing goes while a file is in doubt.
    expect(existsSync(join(dest, at(0).toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-")))).toBe(true);
  });

  it("refuses to restore over existing data", () => {
    createBackup(dataDir, dest, 14, at(0));
    expect(() => restoreBackup(latestBackup(dest)!, dataDir)).toThrow(/already has a database/);
  });

  it("fails when there is no database to back up", () => {
    expect(() => createBackup(join(root, "missing"), dest)).toThrow(/No database/);
  });
});
