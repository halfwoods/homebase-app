import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The parts of the desktop app that don't need Electron, so they can be tested on their own.

export interface AppPaths {
  // The workspace itself: the database and stored files.
  dataDir: string;
  // Where backups go unless another folder is chosen in Settings.
  backups: string;
  settings: string;
  desktopSettings: string;
  importWork: string;
}

// Everything lives in the operating system's folder for app data, such as ~/Library/Application Support/Homebase on a
// Mac, next to the files Electron keeps there itself.
export function appPaths(userData: string): AppPaths {
  return {
    dataDir: join(userData, "Data"),
    backups: join(userData, "Backups"),
    settings: join(userData, "settings.json"),
    desktopSettings: join(userData, "desktop.json"),
    importWork: join(userData, "Import"),
  };
}

// The port tried first on a new install. Kept afterwards, so addresses on other devices keep working.
export const FIRST_PORT = 41_100;

export interface DesktopSettings {
  automaticUpdates: boolean;
  lastCheckedAt: string | null;
}

export function loadDesktopSettings(path: string): DesktopSettings {
  let raw: Record<string, unknown> = {};
  try {
    if (existsSync(path)) raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    raw = {};
  }
  return {
    automaticUpdates: raw.automaticUpdates !== false,
    lastCheckedAt: typeof raw.lastCheckedAt === "string" && !Number.isNaN(Date.parse(raw.lastCheckedAt)) ? raw.lastCheckedAt : null,
  };
}

export function saveDesktopSettings(path: string, settings: DesktopSettings): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.partial`, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(`${path}.partial`, path);
}

export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

// Checked on launch and then once a day, counting from the last check, so reopening the app often doesn't ask GitHub
// each time, and a Mac that sleeps through the night still checks when it wakes.
export function updateCheckDue(settings: DesktopSettings, now: Date, launching: boolean): boolean {
  if (!settings.automaticUpdates) return false;
  if (launching || settings.lastCheckedAt === null) return true;
  return now.getTime() - Date.parse(settings.lastCheckedAt) >= CHECK_EVERY_MS;
}

export interface SaveWaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

// Resolves true once nothing is waiting to be saved, or false if that hasn't happened in time. An answer that can't
// be had, such as from a window that's still loading, counts as still saving, never as saved.
export async function waitUntilSaved(isPending: () => Promise<boolean>, options: SaveWaitOptions = {}): Promise<boolean> {
  const { timeoutMs = 60_000, pollMs = 250, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now = Date.now } = options;
  const giveUpAt = now() + timeoutMs;
  for (;;) {
    let pending = true;
    try {
      pending = await isPending();
    } catch {
      pending = true;
    }
    if (!pending) return true;
    if (now() >= giveUpAt) return false;
    await sleep(pollMs);
  }
}

// Links in pages open in the browser. Only the app's own pages load in its window.
export function isOwnPage(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

export function opensInBrowser(url: string): boolean {
  return /^(https?|mailto):/i.test(url);
}
