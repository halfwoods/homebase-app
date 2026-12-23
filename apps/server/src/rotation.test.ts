import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createSession, createUser, ensureLocalUser, onlyUser, sessionUser, setPassword, verifyPassword } from "./auth.js";
import { createBackup, listBackups, planRotation, pruneBackupFiles, restoreBackup, restoreInPlace, snapshotName } from "./backup.js";
import { createToken, revokeToken, tokenAllows } from "./daily.js";
import { openDb } from "./db.js";
import { saveFile } from "./files.js";
import { createPage, getPage } from "./pages.js";

const day = (n: number, hour = 3) => new Date(Date.UTC(2026, 0, 1 + n, hour, 0, 0));
const names = (dates: Date[]) => dates.map(snapshotName);

describe("rotation", () => {
  it("keeps everything while there are fewer days than the daily limit", () => {
    const all = names([day(0), day(1), day(2)]);
    expect(planRotation(all, { daily: 14, weekly: 8 })).toEqual([]);
  });

  it("keeps the newest snapshot of each of the last 14 days", () => {
    const all = names(Array.from({ length: 20 }, (_, n) => day(n)));
    const removed = planRotation(all, { daily: 14, weekly: 0 });
    expect(removed).toEqual(all.slice(0, 6));
  });

  it("keeps only the newest snapshot of a day that has several", () => {
    const all = names([day(0, 3), day(0, 10), day(0, 18), day(1, 3)]);
    expect(planRotation(all, { daily: 14, weekly: 0 })).toEqual(names([day(0, 3), day(0, 10)]));
  });

  it("keeps one a week for 8 weeks beyond the daily ones", () => {
    // 100 days of daily backups, from Thursday 1 January 2026.
    const all = names(Array.from({ length: 100 }, (_, n) => day(n)));
    const kept = all.filter((name) => !planRotation(all, { daily: 14, weekly: 8 }).includes(name));
    // The last 14 days, plus the newest of each of the 8 newest weeks. Those weeks overlap the daily ones.
    expect(kept.slice(-14)).toEqual(all.slice(-14));
    const older = kept.slice(0, -14);
    expect(older.length).toBeGreaterThanOrEqual(5);
    expect(older.length).toBeLessThanOrEqual(6);
    // Each older one is a Sunday, the last day of its week.
    for (const name of older) expect(new Date(`${name.slice(0, 10)}T00:00:00Z`).getUTCDay()).toBe(0);
    expect(kept.length).toBeLessThanOrEqual(22);
  });

  it("always keeps the newest snapshot, even with nothing else allowed", () => {
    const all = names([day(0), day(1)]);
    expect(planRotation(all, { daily: 0, weekly: 0 })).toEqual(names([day(0)]));
  });
});

describe("backup folders", () => {
  let root: string;
  let dataDir: string;
  let dest: string;
  let built: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "homebase-rotation-"));
    dataDir = join(root, "data");
    dest = join(root, "backups");
    built = await buildApp({ dataDir });
  });

  afterEach(async () => {
    await built.app.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  });

  it("rotates daily and weekly when given a policy", () => {
    createPage(built.db, { title: "Kept" });
    for (let n = 0; n < 20; n++) createBackup(dataDir, dest, { daily: 14, weekly: 0 }, day(n));
    expect(listBackups(dest)).toHaveLength(14);
  });

  it("lists backups newest first, with their time and page count", () => {
    createPage(built.db, { title: "One" });
    createBackup(dataDir, dest, 14, day(0));
    createPage(built.db, { title: "Two" });
    createBackup(dataDir, dest, 14, day(1));
    const list = listBackups(dest);
    expect(list.map((backup) => backup.createdAt)).toEqual([day(1).toISOString(), day(0).toISOString()]);
    expect(list.map((backup) => backup.pages)).toEqual([2, 1]);
    expect(list[0]!.bytes).toBeGreaterThan(0);
    expect(listBackups(join(root, "nothing-here"))).toEqual([]);
  });

  it("removes stored files no kept backup refers to, and nothing else", async () => {
    const page = createPage(built.db, { title: "Has a file" });
    const gone = await saveFile(built.db, dataDir, Readable.from([Buffer.from("only in old backups")]), "old.txt", "text/plain");
    createBackup(dataDir, dest, 14, day(0));
    // The file leaves the database, as emptying the trash would leave it.
    built.db.prepare("DELETE FROM file WHERE hash = ?").run(gone.hash);
    const kept = await saveFile(built.db, dataDir, Readable.from([Buffer.from("still used")]), "new.txt", "text/plain");
    createBackup(dataDir, dest, 1, day(1));
    expect(pruneBackupFiles(dest)).toBe(1);
    expect(existsSync(join(dest, "files", gone.hash.slice(0, 2), gone.hash))).toBe(false);
    expect(existsSync(join(dest, "files", kept.hash.slice(0, 2), kept.hash))).toBe(true);
    expect(getPage(built.db, page.id)).toBeDefined();
  });

  it("restores in place, keeping the replaced database aside", async () => {
    const file = await saveFile(built.db, dataDir, Readable.from([Buffer.from("picture")]), "a.png", "image/png");
    const before = createPage(built.db, { title: "Before the backup" });
    createBackup(dataDir, dest, 14, day(0));
    const after = createPage(built.db, { title: "After the backup" });
    await built.app.close();
    rmSync(join(dataDir, "files", file.hash.slice(0, 2)), { recursive: true });

    const { setAside } = restoreInPlace(listBackups(dest)[0]!.path, dataDir, day(2));
    expect(existsSync(join(setAside, "homebase.db"))).toBe(true);
    expect(readFileSync(join(dataDir, "files", file.hash.slice(0, 2), file.hash), "utf8")).toBe("picture");
    const db = openDb(dataDir);
    expect(getPage(db, before.id)?.title).toBe("Before the backup");
    expect(getPage(db, after.id)).toBeUndefined();
    db.close();
    // Only the newest set-aside copy is kept.
    restoreInPlace(listBackups(dest)[0]!.path, dataDir, day(3));
    expect(readdirSync(join(dataDir, "before-restore"))).toHaveLength(1);
  });

  it("keeps who can get in as it was before the restore, not as it was in the backup", async () => {
    const user = await createUser(built.db, "owner@example.test", "the old password");
    const lost = createSession(built.db, user);
    const revoked = createToken(built.db, "api", "Revoked later");
    createBackup(dataDir, dest, 14, day(0));
    await setPassword(built.db, "owner@example.test", "the new password");
    revokeToken(built.db, revoked.id);
    const current = createSession(built.db, user);
    const added = createToken(built.db, "capture", "Added later");
    await built.app.close();

    restoreInPlace(listBackups(dest)[0]!.path, dataDir, day(1));
    const db = openDb(dataDir);
    expect(sessionUser(db, lost)).toBeNull();
    expect(sessionUser(db, current)).toBe(user);
    expect(tokenAllows(db, revoked.token, "api")).toBe(false);
    expect(tokenAllows(db, added.token, "capture")).toBe(true);
    const { password_hash } = onlyUser(db)!;
    expect(await verifyPassword("the old password", password_hash)).toBe(false);
    expect(await verifyPassword("the new password", password_hash)).toBe(true);
    db.close();
  });

  it("brings the password and tokens along from another copy's backup, but no sign-ins", async () => {
    const user = await createUser(built.db, "owner@example.test", "the old computer's password");
    const session = createSession(built.db, user);
    const token = createToken(built.db, "capture", "Phone");
    createBackup(dataDir, dest, 14, day(0));
    const moved = join(root, "new-computer");
    const fresh = openDb(moved);
    ensureLocalUser(fresh);
    fresh.close();
    const empty = join(root, "empty-folder");

    chmodSync(join(listBackups(dest)[0]!.path, "homebase.db"), 0o644);
    restoreInPlace(listBackups(dest)[0]!.path, moved, day(1));
    restoreBackup(listBackups(dest)[0]!.path, empty);
    for (const folder of [moved, empty]) {
      if (process.platform !== "win32") expect(statSync(join(folder, "homebase.db")).mode & 0o077).toBe(0);
      expect(readdirSync(folder).filter((name) => name.startsWith(".backup-"))).toEqual([]);
      const db = openDb(folder);
      expect(sessionUser(db, session)).toBeNull();
      expect(tokenAllows(db, token.token, "capture")).toBe(true);
      expect(await verifyPassword("the old computer's password", onlyUser(db)!.password_hash)).toBe(true);
      db.close();
    }
  });

  it("refuses to swap the database while something still has it open", async () => {
    const page = createPage(built.db, { title: "Still open" });
    createBackup(dataDir, dest, 14, day(0));
    expect(() => restoreInPlace(listBackups(dest)[0]!.path, dataDir, day(1))).toThrow(/still has the database open/);
    expect(getPage(built.db, page.id)?.title).toBe("Still open");
    expect(existsSync(join(dataDir, "before-restore"))).toBe(false);
  });

  it("leaves the old database in place if the restore can't finish", async () => {
    const page = createPage(built.db, { title: "Still here" });
    createBackup(dataDir, dest, 14, day(0));
    await built.app.close();
    const snapshot = listBackups(dest)[0]!.path;
    writeFileSync(join(snapshot, "homebase.db"), "not a database");
    expect(() => restoreInPlace(snapshot, dataDir, day(1))).toThrow();
    expect(readdirSync(dataDir).filter((name) => name.startsWith(".backup-"))).toEqual([]);
    const db = openDb(dataDir);
    expect(getPage(db, page.id)?.title).toBe("Still here");
    db.close();
  });

  it("refuses a folder that isn't a backup", () => {
    mkdirSync(join(root, "random"));
    expect(() => restoreInPlace(join(root, "random"), dataDir, day(0))).toThrow(/isn't a backup/);
  });
});
