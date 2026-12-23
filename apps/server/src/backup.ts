import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import Database from "better-sqlite3";
import { keepAccess } from "./auth.js";
import { openDb } from "./db.js";

const DB_FILE = "homebase.db";
const SNAPSHOT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

export interface BackupResult {
  path: string;
  pages: number;
  files: number;
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

const listSnapshots = (dest: string) =>
  existsSync(dest)
    ? readdirSync(dest)
        .filter((name) => SNAPSHOT_NAME.test(name))
        .sort()
    : [];

export const snapshotName = (now: Date) => now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");

const snapshotDate = (name: string) => new Date(name.replace(/T(\d{2})-(\d{2})-(\d{2})Z$/, "T$1:$2:$3Z"));

export interface RotationPolicy {
  daily: number;
  weekly: number;
}

// The newest snapshot of each of the last `daily` days that have one, and of each of the last `weekly` weeks,
// counted separately as restic does. Days and weeks are in UTC, which is how snapshots are named. The newest
// snapshot always stays. Returns what can go, oldest first.
export function planRotation(names: string[], policy: RotationPolicy): string[] {
  const newestFirst = names.filter((name) => SNAPSHOT_NAME.test(name)).sort().reverse();
  const keep = new Set<string>(newestFirst.slice(0, 1));
  const keepNewestPer = (limit: number, period: (name: string) => string) => {
    const seen = new Set<string>();
    for (const name of newestFirst) {
      const key = period(name);
      if (seen.has(key)) continue;
      if (seen.size >= limit) break;
      seen.add(key);
      keep.add(name);
    }
  };
  keepNewestPer(policy.daily, (name) => name.slice(0, 10));
  // Weeks start on Monday.
  keepNewestPer(policy.weekly, (name) => {
    const date = snapshotDate(name);
    const monday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - ((date.getUTCDay() + 6) % 7)));
    return monday.toISOString().slice(0, 10);
  });
  return newestFirst.filter((name) => !keep.has(name)).reverse();
}

export interface BackupInfo {
  name: string;
  path: string;
  createdAt: string;
  pages: number | null;
  bytes: number;
}

// Newest first. A snapshot that can't be read still shows, with no page count, so it isn't silently hidden.
export function listBackups(dest: string): BackupInfo[] {
  return listSnapshots(dest)
    .reverse()
    .map((name) => {
      const path = join(dest, name);
      let pages: number | null = null;
      try {
        const db = new Database(join(path, DB_FILE), { readonly: true, fileMustExist: true });
        try {
          pages = (db.prepare("SELECT COUNT(*) AS pages FROM page WHERE trashed_at IS NULL").get() as { pages: number }).pages;
        } finally {
          db.close();
        }
      } catch {
        pages = null;
      }
      const bytes = existsSync(join(path, DB_FILE)) ? statSync(join(path, DB_FILE)).size : 0;
      return { name, path, createdAt: snapshotDate(name).toISOString(), pages, bytes };
    });
}

// Stored files are shared by every snapshot and never change, so one is only safe to remove once no snapshot left
// refers to it. Run only after rotation, never while a backup is being written.
export function pruneBackupFiles(dest: string): number {
  const referenced = new Set<string>();
  for (const name of listSnapshots(dest)) {
    const db = new Database(join(dest, name, DB_FILE), { readonly: true, fileMustExist: true });
    try {
      for (const { hash } of db.prepare("SELECT hash FROM file").all() as { hash: string }[]) referenced.add(hash);
    } finally {
      db.close();
    }
  }
  let removed = 0;
  for (const path of walk(join(dest, "files"))) {
    const name = basename(path);
    if (name.endsWith(".partial") || referenced.has(name)) continue;
    rmSync(path, { force: true });
    removed += 1;
  }
  return removed;
}

// Read in parts because a stored file can be far larger than this machine has free memory.
function* chunks(path: string, size: number): Generator<Buffer> {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(size);
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) yield buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function sha256(path: string): string {
  const hash = createHash("sha256");
  for (const chunk of chunks(path, 1024 * 1024)) hash.update(chunk);
  return hash.digest("hex");
}

function listBlobs(dataDir: string): string[] {
  const filesDir = join(dataDir, "files");
  return walk(filesDir)
    .map((path) => relative(filesDir, path))
    .filter((path) => !path.startsWith("tmp"));
}

function snapshotDatabase(source: string, target: string): number {
  const db = new Database(source, { fileMustExist: true });
  try {
    db.prepare("VACUUM INTO ?").run(target);
  } finally {
    db.close();
  }
  return checkDatabase(target);
}

function checkDatabase(path: string): number {
  const db = new Database(path, { readonly: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`Backup failed its integrity check: ${String(integrity)}`);
    return (db.prepare("SELECT COUNT(*) AS pages FROM page").get() as { pages: number }).pages;
  } finally {
    db.close();
  }
}

// Written under a temporary name, so an interrupted copy can never pass for a complete file.
function copyAtomic(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  const partial = `${to}.partial`;
  copyFileSync(from, partial);
  renameSync(partial, to);
}

// Layout: one <dest>/files store shared by every snapshot, because blobs are named by content
// and never change. Each snapshot is just a database. This suits exFAT, which has no hard links.
//
// The database is captured before the files. Blobs reach disk before their rows commit,
// so every file the snapshot refers to is guaranteed to exist when the copy starts.
export function createBackup(dataDir: string, dest: string, keep: number | RotationPolicy = 14, now = new Date(), protect: readonly string[] = []): BackupResult {
  const source = join(dataDir, DB_FILE);
  if (!existsSync(source)) throw new Error(`No database at ${source}`);
  mkdirSync(dest, { recursive: true });

  const name = snapshotName(now);
  const finalPath = join(dest, name);
  const workPath = `${finalPath}.partial`;
  rmSync(workPath, { recursive: true, force: true });

  // SQLite relies on file locks that exFAT handles poorly, so the snapshot is built and checked
  // on the data disk and only copied across as a finished file.
  const scratch = mkdtempSync(join(dataDir, ".backup-"));
  try {
    const local = join(scratch, DB_FILE);
    const pages = snapshotDatabase(source, local);

    const blobs = listBlobs(dataDir);
    const damaged: string[] = [];
    for (const blob of blobs) {
      const from = join(dataDir, "files", blob);
      const target = join(dest, "files", blob);
      // Every snapshot shares this store, so one damaged copy would damage them all. A file can rot and keep its size.
      if (existsSync(target) && sha256(target) === basename(blob)) continue;
      // A good backup must never be replaced by a damaged original.
      if (sha256(from) !== basename(blob)) {
        damaged.push(blob);
        continue;
      }
      copyAtomic(from, target);
      if (sha256(target) !== basename(blob)) damaged.push(blob);
    }
    // Walking the disk can't notice a file that's gone, but the snapshot knows which ones should exist.
    const snapshot = new Database(local, { readonly: true });
    const referenced = snapshot.prepare("SELECT hash FROM file").all() as { hash: string }[];
    snapshot.close();
    for (const { hash } of referenced) {
      const blob = join(hash.slice(0, 2), hash);
      if (!existsSync(join(dest, "files", blob)) && !damaged.includes(blob)) damaged.push(blob);
    }

    mkdirSync(workPath);
    copyFileSync(local, join(workPath, DB_FILE));
    if (sha256(local) !== sha256(join(workPath, DB_FILE))) throw new Error("Backup copy doesn't match the snapshot");
    // Read back before it can count as a backup, because the next step can remove an older good one.
    verifyBackup(workPath, new Set(damaged.map((blob) => basename(blob))));

    // Only a finished backup gets a name that restore and retention will recognise.
    renameSync(workPath, finalPath);
    // A new database without one file beats no new database, but with a file in doubt nothing old gets thrown away.
    if (damaged.length > 0) throw new Error(`These files are damaged, so they aren't safely backed up: ${damaged.join(", ")}`);
    const old = typeof keep === "number" ? listSnapshots(dest).slice(0, -keep) : planRotation(listSnapshots(dest), keep);
    for (const name of old.filter((name) => !protect.includes(name))) rmSync(join(dest, name), { recursive: true });
    return { path: finalPath, pages, files: blobs.length };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// A backup stopped from outside can't clean up after itself, and each scratch folder holds a full database.
export function removeBackupScratch(dataDir: string, prefix = ".backup-"): void {
  for (const name of readdirSync(dataDir)) {
    if (name.startsWith(prefix)) rmSync(join(dataDir, name), { recursive: true, force: true });
  }
}

export function latestBackup(dest: string): string | null {
  const latest = listSnapshots(dest).at(-1);
  return latest ? join(dest, latest) : null;
}

// Run after every backup, because a backup that has never been read back can't be trusted.
export function verifyBackup(snapshotPath: string, knownDamaged: ReadonlySet<string> = new Set()): { pages: number; files: number } {
  const scratch = mkdtempSync(join(tmpdir(), "homebase-verify-"));
  try {
    const local = join(scratch, DB_FILE);
    copyFileSync(join(snapshotPath, DB_FILE), local);
    const db = new Database(local, { readonly: true });
    try {
      const integrity = db.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") throw new Error(`Snapshot failed its integrity check: ${String(integrity)}`);
      const { pages } = db.prepare("SELECT COUNT(*) AS pages FROM page").get() as { pages: number };
      const files = db.prepare("SELECT hash FROM file").all() as { hash: string }[];
      for (const { hash } of files) {
        if (knownDamaged.has(hash)) continue;
        const blob = join(dirname(snapshotPath), "files", hash.slice(0, 2), hash);
        if (!existsSync(blob)) throw new Error(`Backup is missing file ${hash}`);
        if (sha256(blob) !== hash) throw new Error(`Backup has a damaged copy of file ${hash}`);
      }
      return { pages, files: files.length };
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// Gets a backup's database ready beside the live one, so nothing can open it, even after a power cut, while it still
// holds the sign-ins of its day. What an interrupted one leaves is cleared when the server next starts.
export const RESTORE_SCRATCH = ".backup-restore-";

function stageDatabase(snapshotPath: string, dataDir: string, previousPath: string | null): { staged: string; discard: () => void } {
  const staging = mkdtempSync(join(dataDir, RESTORE_SCRATCH));
  const discard = () => rmSync(staging, { recursive: true, force: true });
  const staged = join(staging, DB_FILE);
  try {
    copyAtomic(join(snapshotPath, DB_FILE), staged);
    // A copy takes the original's permissions, and an older backup may be readable by everyone on the computer.
    chmodSync(staged, 0o600);
    checkDatabase(staged);
    const db = openDb(staging);
    try {
      keepAccess(db, previousPath);
    } finally {
      db.close();
    }
    return { staged, discard };
  } catch (error) {
    discard();
    throw error;
  }
}

// Refuses to touch an existing database, so a mistaken restore can't overwrite live data.
export function restoreBackup(snapshotPath: string, dataDir: string): void {
  if (existsSync(join(dataDir, DB_FILE))) throw new Error(`${dataDir} already has a database. Restore into an empty folder.`);
  mkdirSync(dataDir, { recursive: true });
  const filesDir = join(dirname(snapshotPath), "files");
  for (const blob of walk(filesDir).filter((path) => !path.endsWith(".partial"))) {
    copyAtomic(blob, join(dataDir, "files", relative(filesDir, blob)));
  }
  const { staged, discard } = stageDatabase(snapshotPath, dataDir, null);
  renameSync(staged, join(dataDir, DB_FILE));
  discard();
}

// For a running install, where restoring into an empty folder isn't possible. The app must be stopped first. The
// database being replaced is kept in before-restore/, newest only, and stays in place if the restore can't finish.
// Stored files are only ever added, because they're named by their content and the old database may still use them.
export function restoreInPlace(snapshotPath: string, dataDir: string, now = new Date()): { setAside: string } {
  if (!existsSync(join(snapshotPath, DB_FILE))) throw new Error(`${snapshotPath} isn't a backup`);
  const live = join(dataDir, DB_FILE);
  const asideRoot = join(dataDir, "before-restore");
  const aside = join(asideRoot, snapshotName(now));
  const filesDir = join(dirname(snapshotPath), "files");
  for (const blob of walk(filesDir).filter((path) => !path.endsWith(".partial"))) {
    const target = join(dataDir, "files", relative(filesDir, blob));
    if (!existsSync(target)) copyAtomic(blob, target);
  }
  const { staged, discard } = stageDatabase(snapshotPath, dataDir, live);
  try {
    // SQLite clears this when the last thing using a database closes it. Swapping the file under something that hasn't
    // would mix the two databases.
    if (existsSync(`${live}-wal`)) throw new Error("Something else still has the database open");
    mkdirSync(aside, { recursive: true });
    copyAtomic(live, join(aside, DB_FILE));
    // One step, so even a power cut leaves the old database or the new one, never neither.
    renameSync(staged, live);
  } finally {
    discard();
  }
  for (const older of readdirSync(asideRoot)) {
    if (older !== basename(aside)) rmSync(join(asideRoot, older), { recursive: true, force: true });
  }
  return { setAside: aside };
}
