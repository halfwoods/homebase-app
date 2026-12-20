import electronUpdater from "electron-updater";
import { loadDesktopSettings, saveDesktopSettings, updateCheckDue, waitUntilSaved } from "./logic.js";

const { autoUpdater } = electronUpdater;

// Same shape as UpdateState in apps/web/src/desktop.ts.
export interface UpdateState {
  status: "idle" | "checking" | "available" | "downloading" | "ready" | "none" | "error" | "unsupported";
  version: string | null;
  progress: number | null;
  message: string | null;
  checkedAt: string | null;
  automatic: boolean;
  waitingForSaves: boolean;
}

const TICK_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 10_000;

export interface UpdatesOptions {
  // False for a build that can't replace itself, such as one run from source.
  supported: boolean;
  settingsPath: string;
  isPending: () => Promise<boolean>;
  // Stops the server cleanly. Runs only once nothing is waiting to be saved.
  beforeRestart: () => Promise<void>;
  onChange: (state: UpdateState) => void;
  log: (line: string) => void;
}

// Updates come from the GitHub releases named in homebase.config.json, which electron-builder writes into the app.
// They download in the background and install on the next restart, which never happens while an edit is unsaved.
export function createUpdates(options: UpdatesOptions) {
  let settings = loadDesktopSettings(options.settingsPath);
  let state: UpdateState = {
    status: options.supported ? "idle" : "unsupported",
    version: null,
    progress: null,
    message: null,
    checkedAt: settings.lastCheckedAt,
    automatic: settings.automaticUpdates,
    waitingForSaves: false,
  };
  const set = (change: Partial<UpdateState>) => {
    state = { ...state, ...change };
    options.onChange(state);
  };

  if (options.supported) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = { info: () => undefined, warn: (line: unknown) => options.log(String(line)), error: (line: unknown) => options.log(String(line)), debug: () => undefined };
    autoUpdater.on("checking-for-update", () => set({ status: "checking", message: null }));
    autoUpdater.on("update-available", (info) => set({ status: "downloading", version: info.version, progress: 0 }));
    autoUpdater.on("download-progress", (progress) => set({ status: "downloading", progress: progress.percent }));
    autoUpdater.on("update-not-available", () => set({ status: "none", progress: null }));
    autoUpdater.on("update-downloaded", (info) => set({ status: "ready", version: info.version, progress: null }));
    autoUpdater.on("error", (error) => set({ status: state.status === "ready" ? "ready" : "error", message: error.message }));
  }

  const check = async (): Promise<UpdateState> => {
    if (!options.supported || state.status === "checking" || state.status === "downloading" || state.status === "ready") return state;
    settings = { ...settings, lastCheckedAt: new Date().toISOString() };
    saveDesktopSettings(options.settingsPath, settings);
    set({ checkedAt: settings.lastCheckedAt });
    try {
      await autoUpdater.checkForUpdates();
    } catch (error) {
      set({ status: "error", message: (error as Error).message });
    }
    return state;
  };

  const tick = (launching: boolean) => {
    if (updateCheckDue(settings, new Date(), launching)) void check();
  };

  let timers: ReturnType<typeof setTimeout>[] = [];

  return {
    state: () => state,
    check,
    start() {
      if (!options.supported) return;
      timers = [setTimeout(() => tick(true), FIRST_CHECK_MS), setInterval(() => tick(false), TICK_MS)];
    },
    stop() {
      for (const timer of timers) clearTimeout(timer);
    },
    setAutomatic(on: boolean): UpdateState {
      settings = { ...settings, automaticUpdates: on };
      saveDesktopSettings(options.settingsPath, settings);
      set({ automatic: on });
      return state;
    },
    async restart(): Promise<UpdateState> {
      if (state.status !== "ready" || state.waitingForSaves) return state;
      set({ waitingForSaves: true, message: null });
      const saved = await waitUntilSaved(options.isPending);
      if (!saved) {
        set({ waitingForSaves: false, message: "Some edits are still saving, so Homebase didn't restart. Try again in a moment." });
        return state;
      }
      await options.beforeRestart();
      // isSilent false shows the installer on Windows; forceRunAfter reopens Homebase once it's done.
      autoUpdater.quitAndInstall(false, true);
      return state;
    },
  };
}
