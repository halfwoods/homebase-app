import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";

const desktop = join(import.meta.dirname, "..");

export interface Running {
  child: ChildProcess;
  browser: Browser;
  page: Page;
  output: () => string;
  exited: Promise<number | null>;
}

function command(): { file: string; args: string[] } {
  const packed = process.env.HOMEBASE_APP_EXECUTABLE;
  // Electron's sandbox needs a setuid helper or user namespaces. Neither is there when running as root in a container,
  // and recent Ubuntu, as on GitHub's runners, blocks the namespaces.
  const sandbox = process.getuid?.() === 0 || process.env.CI ? ["--no-sandbox"] : [];
  if (packed) return { file: packed, args: sandbox };
  const electron = createRequire(join(desktop, "package.json"))("electron") as unknown as string;
  return { file: electron, args: [join(desktop, "app"), ...sandbox] };
}

// What every app started in this run printed, so a failing test can show it.
export const started: (() => string)[] = [];

// The real Tailscale is never asked anything: a test that wants one gives its own stand-in.
const NO_TAILSCALE = join(desktop, "e2e", "no-tailscale-here");

export function start(userData: string, extra: string[] = [], tailscale = NO_TAILSCALE): { child: ChildProcess; output: () => string; exited: Promise<number | null> } {
  const { file, args } = command();
  const env: NodeJS.ProcessEnv = { ...process.env, HOMEBASE_USER_DATA: userData, HOMEBASE_NO_UPDATES: "1", HOMEBASE_TAILSCALE: tailscale };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(file, [...args, "--remote-debugging-port=0", ...extra], { env, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  child.stdout?.on("data", (chunk: Buffer) => (text += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (text += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  started.push(() => text);
  return { child, output: () => text, exited };
}

// Starts the app and connects to its window through the remote debugging port, which works the same for the staged
// app and a packed one.
export async function launch(userData: string, extra: string[] = [], tailscale?: string): Promise<Running> {
  rmSync(join(userData, "DevToolsActivePort"), { force: true });
  const { child, output, exited } = start(userData, extra, tailscale);
  const portFile = join(userData, "DevToolsActivePort");
  const deadline = Date.now() + 60_000;
  // Connecting while the window is still being made can leave it paused for a debugger, so wait until it has loaded.
  while (!output().includes("Opened the window") || !existsSync(portFile)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`The app didn't start:\n${output()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const port = readFileSync(portFile, "utf8").split("\n")[0];
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  let page: Page | undefined;
  while (!page) {
    if (Date.now() > deadline) {
      const urls = browser.contexts().flatMap((context) => context.pages().map((candidate) => candidate.url()));
      throw new Error(`The window didn't open (pages: ${urls.join(", ") || "none"}):\n${output()}`);
    }
    page = browser
      .contexts()
      .flatMap((context) => context.pages())
      .find((candidate) => candidate.url().startsWith("http://127.0.0.1:"));
    if (!page) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { child, browser, page, output, exited };
}

// Waits for a copy of the app to close by itself. Says what it printed if it doesn't, rather than waiting forever.
export async function closes(app: { exited: Promise<number | null>; output: () => string; child: ChildProcess }, what: string): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      app.child.kill("SIGKILL");
      reject(new Error(`${what} didn't close within 30 seconds:\n${app.output()}`));
    }, 30_000);
  });
  return Promise.race([app.exited, tooLong]).finally(() => clearTimeout(timer));
}

// Quits the way the system asks an app to, then waits for it to finish saving and close.
export async function quit(running: Running): Promise<number | null> {
  // Only lets go of the window. If that stalls, the app is still asked to quit, and says so below if it can't.
  const letGo = await Promise.race([running.browser.close().then(() => true, () => true), new Promise<false>((resolve) => setTimeout(resolve, 10_000, false))]);
  if (!letGo) console.log("Playwright couldn't let go of the window within 10 seconds");
  // Windows has no such signal, and Node ends the process outright instead. Without /F, taskkill asks the window to close.
  if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(running.child.pid)]);
  else running.child.kill("SIGTERM");
  return closes(running, "The app");
}
