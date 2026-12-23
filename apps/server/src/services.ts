import type { BackupRun, BackupStatus } from "./backups.js";
import type { ImportInput, ImportStatus } from "./imports.js";

// What the app's routes can ask of whatever is running it: the desktop app, or a headless server. Kept apart from the
// routes so a restart, which replaces the routes' database, leaves these in place.

// The cookie the desktop app's window carries its per-launch key in.
export const LOCAL_COOKIE = "homebase_local";

// The ports Settings accepts for the desktop app: above the ones the system keeps for itself.
export const MIN_PORT = 1024;
export const MAX_PORT = 65535;

export class ServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RestoreResult {
  at: string;
  ok: boolean;
  message: string;
}

export interface BackupsApi {
  status(): BackupStatus & { lastRestore: RestoreResult | null; canChooseFolder: boolean };
  runNow(): Promise<BackupRun>;
  setFolder(folder: string | null): void;
  restore(name: string): Promise<void>;
}

export interface ImportsApi {
  status(): ImportStatus & { cacheFound: string | null; canChooseFile: boolean };
  start(input: ImportInput): ImportStatus;
}

export interface SharingAddress {
  label: string;
  url: string;
}

export interface SharingStatus {
  enabled: boolean;
  hasPassword: boolean;
  port: number;
  addresses: SharingAddress[];
}

// A change that turns sharing on or off, or moves the port, restarts the server just after answering.
export interface SharingChange extends SharingStatus {
  restarting: boolean;
}

export interface SharingApi {
  status(): SharingStatus;
  set(input: { enabled: boolean; password?: string; port?: number }): Promise<SharingChange>;
}

export interface RemoteStatus {
  // missing: Tailscale isn't installed here. stopped: it's not running, or nobody has signed in to it.
  state: "missing" | "stopped" | "ready" | "on";
  // This computer's name on the person's Tailscale network.
  name: string | null;
  url: string | null;
  // Whether its owner has opened that address to the whole internet, with Tailscale Funnel.
  public: boolean;
  // Whether a phone or tablet is signed in to the same Tailscale account.
  phoneSeen: boolean;
}

// Tailscale asks once, on its own site, before it gives a network HTTPS addresses. That's where allowUrl leads.
export interface RemoteChange extends RemoteStatus {
  allowUrl: string | null;
}

export interface RemoteApi {
  status(): Promise<RemoteStatus>;
  set(enabled: boolean): Promise<RemoteChange>;
}

export interface AppServices {
  mode: "desktop" | "server";
  version: string;
  // Changes each time the server starts, so a page can tell it came back from a restart or a restore.
  instance: () => string;
  backups?: BackupsApi;
  imports?: ImportsApi;
  sharing?: SharingApi;
  remote?: RemoteApi;
}
