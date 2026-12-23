import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, readServerConfig } from "./config.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, updateSettings } from "./settings.js";

describe("server config", () => {
  it("defaults to a data folder here, loopback, port 3100 and backups inside the data folder", () => {
    const config = readServerConfig({}, "/srv/homebase");
    expect(config).toEqual({
      dataDir: "/srv/homebase/data",
      host: "127.0.0.1",
      port: 3100,
      backupsDir: "/srv/homebase/data/backups",
      settingsPath: "/srv/homebase/data/settings.json",
      secureCookies: false,
      account: null,
    });
  });

  it("reads every setting from the environment", () => {
    const config = readServerConfig({ HOMEBASE_DATA: "/data", HOMEBASE_HOST: "0.0.0.0", HOMEBASE_PORT: "8080", HOMEBASE_BACKUPS: "/backups", HOMEBASE_SECURE_COOKIES: "true", HOMEBASE_EMAIL: "me@example.test", HOMEBASE_PASSWORD: "a long enough password" }, "/");
    expect(config).toMatchObject({ dataDir: "/data", host: "0.0.0.0", port: 8080, backupsDir: "/backups", secureCookies: true, account: { email: "me@example.test", password: "a long enough password" } });
  });

  it("still takes PORT, as many hosts set it", () => {
    expect(readServerConfig({ PORT: "4000" }, "/").port).toBe(4000);
  });

  it("reads the password from a file, so it can be a Docker secret", () => {
    const dir = mkdtempSync(join(tmpdir(), "homebase-config-"));
    try {
      writeFileSync(join(dir, "password"), "from a file, long enough\n");
      expect(readServerConfig({ HOMEBASE_EMAIL: "me@example.test", HOMEBASE_PASSWORD_FILE: join(dir, "password") }, "/").account?.password).toBe("from a file, long enough");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("refuses a bad port, a short password, a password with no email, and an unclear flag", () => {
    expect(() => readServerConfig({ HOMEBASE_PORT: "eighty" })).toThrow(ConfigError);
    expect(() => readServerConfig({ HOMEBASE_PORT: "70000" })).toThrow(ConfigError);
    expect(() => readServerConfig({ HOMEBASE_EMAIL: "me@example.test", HOMEBASE_PASSWORD: "short" })).toThrow(/12 characters/);
    expect(() => readServerConfig({ HOMEBASE_PASSWORD: "a long enough password" })).toThrow(/HOMEBASE_EMAIL/);
    expect(() => readServerConfig({ HOMEBASE_SECURE_COOKIES: "maybe" })).toThrow(ConfigError);
  });
});

describe("settings", () => {
  it("falls back to the defaults for a missing or damaged file, and for each bad field", () => {
    const dir = mkdtempSync(join(tmpdir(), "homebase-settings-"));
    try {
      const path = join(dir, "settings.json");
      expect(loadSettings(path)).toEqual(DEFAULT_SETTINGS);
      writeFileSync(path, "{ not json");
      expect(loadSettings(path)).toEqual(DEFAULT_SETTINGS);
      writeFileSync(path, JSON.stringify({ backupFolder: 7, port: 80, sharing: "yes" }));
      expect(loadSettings(path)).toEqual(DEFAULT_SETTINGS);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("saves and updates, refusing a port it can't use", () => {
    const dir = mkdtempSync(join(tmpdir(), "homebase-settings-"));
    try {
      const path = join(dir, "nested", "settings.json");
      saveSettings(path, { backupFolder: "/backups", port: 41100, sharing: false, formerPorts: [] });
      expect(updateSettings(path, { sharing: true })).toEqual({ backupFolder: "/backups", port: 41100, sharing: true, formerPorts: [] });
      expect(loadSettings(path).sharing).toBe(true);
      expect(() => updateSettings(path, { port: 22 })).toThrow(RangeError);
      expect(loadSettings(path).port).toBe(41100);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
