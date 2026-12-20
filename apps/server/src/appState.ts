import type { Db } from "./db.js";

export function readAppSetting(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM app_setting WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function writeAppSetting(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO app_setting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

// The first-run choice between starting fresh and importing. Shown until it's been answered, and never over a
// workspace that already has pages, such as one restored from a backup.
export function welcomeState(db: Db): { show: boolean } {
  if (readAppSetting(db, "welcome_done") === "1") return { show: false };
  const { pages } = db.prepare("SELECT COUNT(*) AS pages FROM page").get() as { pages: number };
  return { show: pages === 0 };
}

export function finishWelcome(db: Db): void {
  writeAppSetting(db, "welcome_done", "1");
}
