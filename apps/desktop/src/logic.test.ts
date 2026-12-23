import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECK_EVERY_MS, appPaths, isOwnPage, loadDesktopSettings, opensInBrowser, saveDesktopSettings, updateCheckDue, waitUntilSaved } from "./logic.js";

describe("paths", () => {
  it("keeps everything inside the app-data folder", () => {
    const folder = join("data", "Homebase");
    const paths = appPaths(folder);
    expect(paths).toEqual({
      dataDir: join(folder, "Data"),
      backups: join(folder, "Backups"),
      settings: join(folder, "settings.json"),
      desktopSettings: join(folder, "desktop.json"),
      importWork: join(folder, "Import"),
    });
  });
});

describe("desktop settings", () => {
  it("checks for updates automatically unless turned off, and survives a damaged file", () => {
    const dir = mkdtempSync(join(tmpdir(), "homebase-desktop-"));
    try {
      const path = join(dir, "desktop.json");
      expect(loadDesktopSettings(path)).toEqual({ automaticUpdates: true, lastCheckedAt: null });
      writeFileSync(path, "nonsense");
      expect(loadDesktopSettings(path)).toEqual({ automaticUpdates: true, lastCheckedAt: null });
      saveDesktopSettings(path, { automaticUpdates: false, lastCheckedAt: "2026-06-01T00:00:00.000Z" });
      expect(loadDesktopSettings(path)).toEqual({ automaticUpdates: false, lastCheckedAt: "2026-06-01T00:00:00.000Z" });
      writeFileSync(path, JSON.stringify({ automaticUpdates: "no", lastCheckedAt: "yesterday" }));
      expect(loadDesktopSettings(path)).toEqual({ automaticUpdates: true, lastCheckedAt: null });
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe("when to check for updates", () => {
  const now = new Date("2026-06-02T12:00:00.000Z");
  const checked = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 60 * 60 * 1000).toISOString();

  it("checks on launch and when it never has", () => {
    expect(updateCheckDue({ automaticUpdates: true, lastCheckedAt: checked(1) }, now, true)).toBe(true);
    expect(updateCheckDue({ automaticUpdates: true, lastCheckedAt: null }, now, false)).toBe(true);
  });

  it("checks again once a day has passed since the last check", () => {
    expect(updateCheckDue({ automaticUpdates: true, lastCheckedAt: checked(23) }, now, false)).toBe(false);
    expect(updateCheckDue({ automaticUpdates: true, lastCheckedAt: new Date(now.getTime() - CHECK_EVERY_MS).toISOString() }, now, false)).toBe(true);
  });

  it("never checks by itself when turned off", () => {
    expect(updateCheckDue({ automaticUpdates: false, lastCheckedAt: null }, now, true)).toBe(false);
    expect(updateCheckDue({ automaticUpdates: false, lastCheckedAt: checked(100) }, now, false)).toBe(false);
  });
});

describe("restarting for an update", () => {
  const clock = () => {
    let time = 0;
    return { now: () => time, sleep: async (ms: number) => void (time += ms) };
  };

  it("restarts straight away when nothing is waiting", async () => {
    expect(await waitUntilSaved(async () => false, clock())).toBe(true);
  });

  it("waits while a save is pending, then goes", async () => {
    const answers = [true, true, false];
    let asked = 0;
    expect(await waitUntilSaved(async () => answers[asked++]!, clock())).toBe(true);
    expect(asked).toBe(3);
  });

  it("gives up rather than restart over an edit that never saves", async () => {
    expect(await waitUntilSaved(async () => true, { ...clock(), timeoutMs: 5000, pollMs: 1000 })).toBe(false);
  });

  it("treats an unanswerable question as still saving", async () => {
    let asked = 0;
    const flaky = async () => {
      asked += 1;
      if (asked === 1) throw new Error("window still loading");
      return false;
    };
    expect(await waitUntilSaved(flaky, clock())).toBe(true);
    expect(asked).toBe(2);
    expect(await waitUntilSaved(async () => Promise.reject(new Error("gone")), { ...clock(), timeoutMs: 1000 })).toBe(false);
  });
});

describe("links", () => {
  it("keeps the app's own pages in its window, and sends web links to the browser", () => {
    expect(isOwnPage("http://127.0.0.1:41100/p/abc", "http://127.0.0.1:41100")).toBe(true);
    expect(isOwnPage("http://127.0.0.1:41101/p/abc", "http://127.0.0.1:41100")).toBe(false);
    expect(isOwnPage("not a url", "http://127.0.0.1:41100")).toBe(false);
    expect(opensInBrowser("https://example.com")).toBe(true);
    expect(opensInBrowser("mailto:someone@example.com")).toBe(true);
    expect(opensInBrowser("file:///etc/passwd")).toBe(false);
    expect(opensInBrowser("javascript:alert(1)")).toBe(false);
  });
});
