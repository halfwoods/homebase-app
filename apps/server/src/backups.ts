import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createBackup, listBackups, pruneBackupFiles, snapshotName, verifyBackup, type BackupInfo, type RotationPolicy } from "./backup.js";

export const BACKUP_POLICY: RotationPolicy = { daily: 14, weekly: 8 };
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface BackupRun {
  at: string;
  ok: boolean;
  message: string;
}

export interface BackupStatus {
  folder: string;
  defaultFolder: string;
  running: boolean;
  last: BackupRun | null;
  nextDueAt: string | null;
  backups: Omit<BackupInfo, "path">[];
}

export interface BackupServiceOptions {
  dataDir: string;
  folder: () => string;
  defaultFolder: string;
  now?: () => Date;
  intervalMs?: number;
  checkEveryMs?: number;
  // A computer that's just woken shouldn't start copying straight away.
  firstCheckMs?: number;
  // Saves edits still in memory, so a backup holds everything typed so far.
  beforeBackup?: () => Promise<void>;
  log?: (line: string) => void;
}

// Daily backups for an app that isn't always running: on start and every hour, a backup is taken if the newest is a
// day old or more. Only one runs at a time, and a manual one waits for a scheduled one to finish.
export function createBackupService(options: BackupServiceOptions) {
  const { dataDir, now = () => new Date(), intervalMs = DAY_MS, checkEveryMs = HOUR_MS, firstCheckMs = 60_000, log = () => undefined } = options;
  let last: BackupRun | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let running = false;
  let timers: ReturnType<typeof setTimeout>[] = [];

  const newest = () => listBackups(options.folder())[0] ?? null;

  const nextDueAt = (): Date | null => {
    const latest = newest();
    return latest ? new Date(Date.parse(latest.createdAt) + intervalMs) : null;
  };

  const isDue = () => {
    if (!existsSync(join(dataDir, "homebase.db"))) return false;
    const due = nextDueAt();
    return due === null || due.getTime() <= now().getTime();
  };

  const backUp = async (protect: readonly string[]): Promise<BackupRun> => {
    running = true;
    const folder = options.folder();
    // Two backups asked for in the same second would otherwise share a name.
    let at = now();
    while (existsSync(join(folder, snapshotName(at)))) at = new Date(at.getTime() + 1000);
    try {
      // A missing parent usually means a disk isn't connected or a synced folder was moved. Creating the path would
      // quietly put backups on the same disk as the data, so it's an error instead.
      if (!existsSync(dirname(folder))) throw new Error(`${dirname(folder)} is missing. Is the disk or synced folder connected?`);
      await options.beforeBackup?.();
      const { path } = createBackup(dataDir, folder, BACKUP_POLICY, at, protect);
      const { pages, files } = verifyBackup(path);
      pruneBackupFiles(folder);
      last = { at: at.toISOString(), ok: true, message: `Backed up and checked: ${pages} pages and ${files} files` };
    } catch (error) {
      last = { at: at.toISOString(), ok: false, message: (error as Error).message };
      log(`Backup failed: ${last.message}`);
    } finally {
      running = false;
    }
    return last;
  };

  // Protected backups survive this run's rotation, such as the one about to be restored.
  const runNow = (protect: readonly string[] = []): Promise<BackupRun> => {
    const run = queue.then(() => backUp(protect), () => backUp(protect));
    queue = run;
    return run;
  };

  const check = () => {
    if (!running && isDue()) void runNow();
  };

  return {
    isDue,
    runNow,
    status: (): BackupStatus => ({
      folder: options.folder(),
      defaultFolder: options.defaultFolder,
      running,
      last,
      nextDueAt: nextDueAt()?.toISOString() ?? null,
      backups: listBackups(options.folder()).map(({ path: _path, ...info }) => info),
    }),
    path: (name: string) => {
      const found = listBackups(options.folder()).find((backup) => backup.name === name);
      return found?.path ?? null;
    },
    start() {
      timers.push(setTimeout(check, firstCheckMs));
      timers.push(setInterval(check, checkEveryMs));
      for (const timer of timers) timer.unref?.();
    },
    async stop() {
      for (const timer of timers) clearTimeout(timer);
      timers = [];
      await queue.catch(() => undefined);
    },
  };
}

export type BackupService = ReturnType<typeof createBackupService>;
