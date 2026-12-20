import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { BrowserWindow, Menu, app, dialog, ipcMain, nativeTheme, session, shell, utilityProcess, type IpcMainEvent, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type UtilityProcess } from "electron";
import config from "../../../homebase.config.json";
import { LOCAL_COOKIE } from "../../server/src/services.js";
import { FIRST_PORT, appPaths, isOwnPage, opensInBrowser, waitUntilSaved } from "./logic.js";
import type { FromServer, ToServer } from "./server-process.js";
import { createUpdates } from "./updates.js";

// The desktop app: one window onto the Homebase server, which runs in a utility process bound to this computer.

const PRODUCT = config.productName;
const REPOSITORY_URL = `https://github.com/${config.repository}`;
const SHUTDOWN_LIMIT_MS = 20_000;
const isMac = process.platform === "darwin";

app.setName(PRODUCT);
// Lets tests, or someone keeping a second workspace, point the app at another folder.
if (process.env.HOMEBASE_USER_DATA) app.setPath("userData", process.env.HOMEBASE_USER_DATA);
app.setAppLogsPath();

const paths = appPaths(app.getPath("userData"));
// Made fresh at each launch and only ever handed to this app's own window, so nothing else on the computer can use it.
const localKey = randomBytes(32).toString("base64url");

let server: UtilityProcess | null = null;
let origin: string | null = null;
let window: BrowserWindow | null = null;
let phase: "running" | "stopping" | "stopped" = "running";
let updates: ReturnType<typeof createUpdates> | null = null;

function log(line: string): void {
  console.log(line);
  try {
    const dir = app.getPath("logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "homebase.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging must never stop the app.
  }
}

// ---- The server process ----

let questions = 0;
const answers = new Map<number, (count: number) => void>();

function startServer(): Promise<number> {
  return new Promise((resolve, reject) => {
    let ready = false;
    const child = utilityProcess.fork(join(__dirname, "server.cjs"), [], { serviceName: `${PRODUCT} server`, stdio: "pipe" });
    server = child;
    child.stdout?.on("data", (chunk: Buffer) => log(chunk.toString().trimEnd()));
    child.stderr?.on("data", (chunk: Buffer) => log(chunk.toString().trimEnd()));
    child.on("message", (message: FromServer) => {
      if (message.type === "ready") {
        ready = true;
        resolve(message.port);
      } else if (message.type === "failed") reject(new Error(message.message));
      else if (message.type === "pending") {
        answers.get(message.id)?.(message.count);
        answers.delete(message.id);
      } else if (message.type === "listening") {
        log(`[debug] server listening on ${message.port}, window on ${origin}`);
        void moved(message.port).then(
          () => log(`[debug] window now at ${window?.webContents.getURL()}`),
          (error: unknown) => log(`[debug] moving failed: ${(error as Error).stack}`),
        );
      }
      else if (message.type === "log") log(message.line);
    });
    child.on("exit", (code) => {
      server = null;
      if (!ready) reject(new Error(`The server stopped as it started (code ${code})`));
      else if (phase === "running") void serverCrashed(code);
    });
    const start: ToServer = {
      type: "start",
      options: {
        dataDir: paths.dataDir,
        webDir: join(__dirname, "web"),
        settingsPath: paths.settings,
        workDir: paths.importWork,
        defaultBackupFolder: paths.backups,
        port: FIRST_PORT,
        localKey,
        version: app.getVersion(),
      },
    };
    child.postMessage(start);
  });
}

// The port can change while the app is open, when it's chosen in Settings. The window follows it to the same page.
async function moved(port: number): Promise<void> {
  const previous = origin;
  const next = `http://127.0.0.1:${port}`;
  if (!previous || previous === next) return;
  origin = next;
  log(`Moved to ${next}`);
  await session.defaultSession.cookies.set({ url: next, name: LOCAL_COOKIE, value: localKey, path: "/hb", httpOnly: true, sameSite: "strict" });
  if (!window || window.isDestroyed()) return;
  const current = window.webContents.getURL();
  await window.loadURL(`${next}${current.startsWith(previous) ? current.slice(previous.length) : "/"}`);
}

async function serverCrashed(code: number): Promise<void> {
  log(`The server stopped unexpectedly (code ${code})`);
  const { response } = await dialog.showMessageBox({
    type: "error",
    message: `${PRODUCT} stopped unexpectedly`,
    detail: "Your pages are safe: everything saved before this is on disk, and what's open in the window comes back when it reopens.",
    buttons: ["Reopen", "Quit"],
    defaultId: 0,
  });
  phase = "stopped";
  if (response === 0) app.relaunch();
  app.exit(0);
}

function serverPending(): Promise<number> {
  const child = server;
  if (!child) return Promise.resolve(0);
  return new Promise((resolve, reject) => {
    const id = ++questions;
    const timer = setTimeout(() => {
      answers.delete(id);
      reject(new Error("The server didn't answer"));
    }, 3000);
    answers.set(id, (count) => {
      clearTimeout(timer);
      resolve(count);
    });
    const ask: ToServer = { type: "pending", id };
    child.postMessage(ask);
  });
}

async function pagePending(): Promise<boolean> {
  if (!window || window.isDestroyed()) return false;
  return Boolean(await window.webContents.executeJavaScript("Boolean(window.homebasePendingSaves && window.homebasePendingSaves())", true));
}

const anythingPending = async () => (await pagePending()) || (await serverPending()) > 0;

function stopServer(): Promise<void> {
  const child = server;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      log("The server didn't stop in time, so it was ended");
      child.kill();
      resolve();
    }, SHUTDOWN_LIMIT_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    const stop: ToServer = { type: "stop" };
    child.postMessage(stop);
  });
}

// Lets the page send what was just typed, then stops the server, which saves everything still waiting.
async function shutdown(): Promise<void> {
  if (phase !== "running") return;
  phase = "stopping";
  updates?.stop();
  await waitUntilSaved(pagePending, { timeoutMs: 5000, pollMs: 100 });
  await stopServer();
  phase = "stopped";
}

// ---- The window ----

function openSettings(): void {
  if (!window) return;
  window.show();
  void window.webContents.executeJavaScript("history.pushState(null, '', '/settings'); window.dispatchEvent(new PopStateEvent('popstate'));", true);
}

async function createWindow(): Promise<void> {
  if (!origin) return;
  const isHome = (url: string) => origin !== null && isOwnPage(url, origin);
  const win = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 380,
    minHeight: 480,
    show: false,
    title: PRODUCT,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#191a18" : "#fbfaf6",
    ...(process.platform === "linux" ? { icon: join(__dirname, "icon.png") } : {}),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // macOS checks spelling itself. Elsewhere Electron would download dictionaries from Google, and Homebase
      // doesn't contact anyone but GitHub for updates, so spell check is off there.
      spellcheck: isMac,
    },
  });
  window = win;
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isHome(url)) void win.loadURL(url);
    else if (opensInBrowser(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (isHome(url)) return;
    event.preventDefault();
    if (opensInBrowser(url)) void shell.openExternal(url);
  });
  win.once("ready-to-show", () => win.show());
  // Closing the window waits a moment for anything just typed to reach the server.
  let saved = false;
  win.on("close", (event) => {
    if (saved || phase !== "running") return;
    event.preventDefault();
    void waitUntilSaved(pagePending, { timeoutMs: 5000, pollMs: 100 }).finally(() => {
      saved = true;
      if (!win.isDestroyed()) win.close();
    });
  });
  win.on("closed", () => {
    if (window === win) window = null;
  });
  await win.loadURL(`${origin}/`);
}

function buildMenu(): Menu {
  const help: MenuItemConstructorOptions[] = [
    { label: `${PRODUCT} on GitHub`, click: () => void shell.openExternal(REPOSITORY_URL) },
    { label: "Release Notes", click: () => void shell.openExternal(`${REPOSITORY_URL}/releases`) },
    { label: "Using Homebase on Other Devices", click: () => void shell.openExternal(`${REPOSITORY_URL}/blob/main/docs/self-hosting.md`) },
    { type: "separator" },
    { label: "Show Data Folder", click: () => void shell.openPath(app.getPath("userData")) },
  ];
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: PRODUCT,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { label: "Settings…", accelerator: "Cmd+,", click: openSettings },
              {
                label: "Check for Updates…",
                click: () => {
                  void updates?.check();
                  openSettings();
                },
              },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    { label: "File", submenu: isMac ? [{ role: "close" }] : [{ label: "Settings", accelerator: "Ctrl+,", click: openSettings }, { type: "separator" }, { role: "quit" }] },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }],
    },
    { role: "windowMenu" },
    { role: "help", submenu: help },
  ];
  return Menu.buildFromTemplate(template);
}

// ---- What the page may ask for ----

function fromApp(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const url = event.senderFrame?.url;
  return origin !== null && url !== undefined && isOwnPage(url, origin);
}

function listen(): void {
  ipcMain.on("homebase:version", (event) => {
    event.returnValue = app.getVersion();
  });
  ipcMain.handle("homebase:choose-folder", async (event, title: string) => {
    if (!fromApp(event) || !window) return null;
    const result = await dialog.showOpenDialog(window, { title: String(title), properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  ipcMain.handle("homebase:choose-file", async (event, title: string, extensions: string[]) => {
    if (!fromApp(event) || !window) return null;
    const result = await dialog.showOpenDialog(window, {
      title: String(title),
      properties: ["openFile", "showHiddenFiles"],
      filters: [{ name: "Notion data", extensions: Array.isArray(extensions) ? extensions.map(String) : [] }],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  // Folders only: opening a file would run it if it were a program.
  ipcMain.handle("homebase:show-in-folder", async (event, path: string) => {
    if (!fromApp(event)) return;
    try {
      if (statSync(String(path)).isDirectory()) await shell.openPath(String(path));
    } catch {
      // A folder that isn't there yet has nothing to show.
    }
  });
  ipcMain.handle("homebase:updates", async (event, action: string, value?: unknown) => {
    if (!fromApp(event) || !updates) return null;
    if (action === "check") return updates.check();
    if (action === "restart") return updates.restart();
    if (action === "automatic") return updates.setAutomatic(value === true);
    return updates.state();
  });
}

// ---- Start and stop ----

if (!app.requestSingleInstanceLock()) {
  phase = "stopped";
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!window) return void createWindow();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });

  app.on("before-quit", (event) => {
    if (phase === "stopped") return;
    event.preventDefault();
    void shutdown().finally(() => app.quit());
  });

  app.on("window-all-closed", () => {
    if (!isMac) app.quit();
  });

  app.on("activate", () => {
    if (!window) void createWindow();
  });

  void app.whenReady().then(async () => {
    app.setAboutPanelOptions({ applicationName: PRODUCT, applicationVersion: app.getVersion(), copyright: `${config.publisher}. Free software under the GNU GPL, version 3 or later.`, website: REPOSITORY_URL });
    Menu.setApplicationMenu(buildMenu());
    listen();
    // Off for the whole session too, not just the window, or Electron still downloads dictionaries at startup.
    session.defaultSession.setSpellCheckerEnabled(isMac);
    // Clipboard writes for copy buttons, and nothing else: no camera, microphone, location or notifications.
    session.defaultSession.setPermissionRequestHandler((_contents, permission, done) => done(permission === "clipboard-sanitized-write" || permission === "fullscreen"));
    try {
      const port = await startServer();
      origin = `http://127.0.0.1:${port}`;
      log(`${PRODUCT} ${app.getVersion()} started on ${origin}`);
      await session.defaultSession.cookies.set({ url: origin, name: LOCAL_COOKIE, value: localKey, path: "/hb", httpOnly: true, sameSite: "strict" });
      updates = createUpdates({
        // A build run from source, or a Linux build that isn't an AppImage, has nothing to update.
        supported: app.isPackaged && (process.platform !== "linux" || Boolean(process.env.APPIMAGE)) && process.env.HOMEBASE_NO_UPDATES !== "1",
        settingsPath: paths.desktopSettings,
        isPending: anythingPending,
        beforeRestart: shutdown,
        onChange: (state) => {
          if (window && !window.isDestroyed()) window.webContents.send("homebase:update-state", state);
        },
        log,
      });
      updates.start();
      await createWindow();
      log("Opened the window");
    } catch (error) {
      const message = (error as Error).stack ?? String(error);
      log(`Couldn't start: ${message}`);
      dialog.showErrorBox(`${PRODUCT} couldn't start`, `${(error as Error).message}\n\nThere's more in the log, in ${app.getPath("logs")}.`);
      await stopServer();
      phase = "stopped";
      app.quit();
    }
  });
}
