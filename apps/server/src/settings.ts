import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Choices about this install rather than the notes in it, so they stay put when a backup is restored.
export interface AppSettings {
  // Where backups go. Null means the default for this install.
  backupFolder: string | null;
  // The port the desktop app keeps using, so addresses on other devices keep working. Null until first chosen.
  port: number | null;
  // Whether the desktop app also listens on the local network.
  sharing: boolean;
  // Ports Homebase has moved away from that a Tailscale address may still lead to, until Tailscale says otherwise.
  formerPorts: number[];
}

export const DEFAULT_SETTINGS: AppSettings = { backupFolder: null, port: null, sharing: false, formerPorts: [] };

const isPort = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1024 && value <= 65535;

// A missing or damaged file falls back to the defaults, field by field, so one bad value can't stop the app opening.
export function loadSettings(path: string): AppSettings {
  let raw: Record<string, unknown> = {};
  try {
    if (existsSync(path)) raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    raw = {};
  }
  return {
    backupFolder: typeof raw.backupFolder === "string" && raw.backupFolder.trim() !== "" ? raw.backupFolder : null,
    port: isPort(raw.port) ? raw.port : null,
    sharing: raw.sharing === true,
    formerPorts: Array.isArray(raw.formerPorts) ? raw.formerPorts.filter(isPort) : [],
  };
}

// Written whole under another name and moved into place, so a crash mid-write can't leave half a file.
export function saveSettings(path: string, settings: AppSettings): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.partial`, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(`${path}.partial`, path);
}

export function updateSettings(path: string, change: Partial<AppSettings>): AppSettings {
  const next = { ...loadSettings(path), ...change };
  if (next.port !== null && !isPort(next.port)) throw new RangeError("The port must be a whole number from 1024 to 65535");
  saveSettings(path, next);
  return next;
}
