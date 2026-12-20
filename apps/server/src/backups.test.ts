import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBackup } from "./backup.js";
import { createBackupService, type BackupService } from "./backups.js";
import { openDb, type Db } from "./db.js";
import { createPage } from "./pages.js";

let root: string;
let dataDir: string;
let folder: string;
let db: Db;
let clock: Date;
let service: BackupService;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "homebase-schedule-"));
  dataDir = join(root, "data");
  folder = join(root, "Backups");
  db = openDb(dataDir);
  createPage(db, { title: "Something to keep" });
  clock = new Date(Date.UTC(2026, 5, 1, 9));
});

afterEach(async () => {
  await service?.stop();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const make = (extra: Partial<Parameters<typeof createBackupService>[0]> = {}) =>
  (service = createBackupService({ dataDir, folder: () => folder, defaultFolder: folder, now: () => clock, ...extra }));

describe("scheduled backups", () => {
  it("is due with no backup, not due a few hours after one, and due again a day later", () => {
    make();
    expect(service.isDue()).toBe(true);
    createBackup(dataDir, folder, 14, clock);
    clock = new Date(clock.getTime() + 5 * 60 * 60 * 1000);
    expect(service.isDue()).toBe(false);
    clock = new Date(clock.getTime() + 19 * 60 * 60 * 1000);
    expect(service.isDue()).toBe(true);
  });

  it("isn't due before there's a database at all", () => {
    service = createBackupService({ dataDir: join(root, "empty"), folder: () => folder, defaultFolder: folder });
    expect(service.isDue()).toBe(false);
  });

  it("backs up on start when one is due, and saves pending edits first", async () => {
    const order: string[] = [];
    make({ firstCheckMs: 5, beforeBackup: async () => void order.push("saved") });
    service.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await service.stop();
    expect(order).toEqual(["saved"]);
    const status = service.status();
    expect(status.backups).toHaveLength(1);
    expect(status.last).toMatchObject({ ok: true });
    expect(status.last?.message).toMatch(/1 pages/);
    expect(status.nextDueAt).toBe(new Date(clock.getTime() + 24 * 60 * 60 * 1000).toISOString());
  });

  it("doesn't back up on start when the newest is recent", async () => {
    createBackup(dataDir, folder, 14, clock);
    make({ firstCheckMs: 5 });
    service.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.status().backups).toHaveLength(1);
    expect(service.status().last).toBeNull();
  });

  it("runs one at a time when asked twice", async () => {
    make();
    const [first, second] = await Promise.all([service.runNow(), (() => {
      clock = new Date(clock.getTime() + 1000);
      return service.runNow();
    })()]);
    expect(first.ok && second.ok).toBe(true);
    // Same day, so the rotation keeps only the newer one.
    expect(service.status().backups).toHaveLength(1);
  });

  it("reports a folder whose disk isn't there, without creating it", async () => {
    folder = join(root, "Unplugged disk", "Backups");
    make();
    const run = await service.runNow();
    expect(run.ok).toBe(false);
    expect(run.message).toMatch(/is missing/);
    expect(service.status().last?.ok).toBe(false);
  });

  it("finds a backup by name, and nothing else", async () => {
    make();
    await service.runNow();
    const [backup] = service.status().backups;
    expect(service.path(backup!.name)).toBe(join(folder, backup!.name));
    expect(service.path("../../etc")).toBeNull();
  });
});
