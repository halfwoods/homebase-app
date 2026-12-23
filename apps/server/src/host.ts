import { randomUUID } from "node:crypto";
import { hostname as osHostname, networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { buildApp } from "./app.js";
import { MIN_PASSWORD_LENGTH, createUser, ensureLocalUser, hasPassword, setPassword, setPasswordFor, verifyPassword } from "./auth.js";
import { RESTORE_SCRATCH, removeBackupScratch, restoreInPlace } from "./backup.js";
import { createBackupService } from "./backups.js";
import { ConfigError } from "./config.js";
import { createImportService } from "./imports.js";
import { ServiceError, type AppServices, type RestoreResult, type SharingAddress, type SharingStatus } from "./services.js";
import { loadSettings, updateSettings } from "./settings.js";
import { createRemote, tailscaleCommand, type RunTailscale } from "./tailscale.js";

// Runs the app and everything around it: the port, the backup schedule, the Notion import, sharing with other devices,
// and the restarts a restore or a change of sharing needs. The desktop app and a headless server both use this.

export interface HostOptions {
  mode: "desktop" | "server";
  dataDir: string;
  webDir?: string;
  settingsPath: string;
  // Scratch space for imports.
  workDir: string;
  defaultBackupFolder: string;
  // A server's backup folder comes from its environment and can't be changed from the app.
  fixedBackupFolder?: string;
  // The port to use. On the desktop, the first one tried before a saved choice exists, and 0 means any free one.
  port: number;
  // A server's listening address. The desktop app works its own out from the sharing setting.
  host?: string;
  localKey?: string;
  secureCookies?: boolean;
  // Null when running from source, where there's no build for a tab to fall behind.
  buildId?: string | null;
  version: string;
  account?: { email: string; password: string } | null;
  notionCachePaths?: string[];
  backupTiming?: { firstCheckMs?: number; checkEveryMs?: number };
  log?: (line: string) => void;
  // Told the port each time the server starts listening, including after a restart moves it.
  onListening?: (port: number) => void;
  // Lets tests stand in for the computer's network.
  network?: { hostname: () => string; interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]> };
  // Lets tests stand in for Tailscale.
  tailscale?: RunTailscale;
}

export const LOOPBACK = "127.0.0.1";
const isLoopbackAddress = (address: string) => address === "localhost" || address === "::1" || address.startsWith("127.");
export const EVERY_ADDRESS = "0.0.0.0";
const CLOSE_GRACE_MS = 2000;
const FOLLOW_RETRY_MS = 60_000;

// How a phone on the same network, or on the same Tailscale network, can reach this computer.
export function sharingAddresses(port: number, hostname: string, interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): SharingAddress[] {
  const addresses: SharingAddress[] = [];
  const name = hostname.replace(/\.local$/i, "").trim();
  if (name && /^[a-z0-9-]+$/i.test(name)) addresses.push({ label: "This computer's name", url: `http://${name}.local:${port}` });
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal || entry.address.startsWith("169.254.")) continue;
      const [first, second] = entry.address.split(".").map(Number) as [number, number];
      const tailscale = first === 100 && second >= 64 && second <= 127;
      addresses.push({ label: tailscale ? "Tailscale address" : "Network address", url: `http://${entry.address}:${port}` });
    }
  }
  return addresses;
}

const isAddressInUse = (error: unknown) => (error as { code?: string }).code === "EADDRINUSE";

export async function startHost(options: HostOptions) {
  const { mode, dataDir, settingsPath, log = (line: string) => console.log(line) } = options;
  const network = options.network ?? { hostname: osHostname, interfaces: osNetworkInterfaces };
  let settings = loadSettings(settingsPath);
  let built: Awaited<ReturnType<typeof buildApp>>;
  let instance = randomUUID();
  let lastRestore: RestoreResult | null = null;
  let port = mode === "desktop" ? (settings.port ?? options.port) : options.port;
  let remoteChain: Promise<unknown> = Promise.resolve();
  let followTimer: NodeJS.Timeout | undefined;
  let bound = LOOPBACK;
  let chain: Promise<unknown> = Promise.resolve();
  let stopped = false;

  const folder = () => options.fixedBackupFolder ?? settings.backupFolder ?? options.defaultBackupFolder;
  const localUser = () => ensureLocalUser(built.db);
  // Never beyond this computer without a password: the desktop app's own window needs none, but everything else does.
  const bindAddress = () => {
    if (mode === "server") return options.host ?? LOOPBACK;
    return settings.sharing && hasPassword(built.db, localUser()) ? EVERY_ADDRESS : LOOPBACK;
  };

  const backups = createBackupService({
    dataDir,
    folder,
    defaultFolder: options.defaultBackupFolder,
    beforeBackup: () => built.drain(),
    log,
    ...options.backupTiming,
  });

  const imports = createImportService({
    db: () => built.db,
    dataDir,
    workDir: options.workDir,
    cachePaths: options.notionCachePaths ?? [],
    beforeImport: () => built.drain(),
    log,
  });

  const remote = createRemote({ port: () => port, former: () => settings.formerPorts, run: options.tailscale ?? tailscaleCommand() });

  // One at a time, so turning the address on or off never overlaps pointing it at a new port.
  const remotely = <T>(work: () => Promise<T>): Promise<T> => {
    const next = remoteChain.then(work, work);
    remoteChain = next.catch(() => undefined);
    return next;
  };

  // The new port and the one being left are saved together, so a crash part way can't lose track of the old one.
  const movingTo = (next: number, from: number | null) => ({ port: next, formerPorts: from === null ? settings.formerPorts : [...new Set([...settings.formerPorts, from])] });

  // Points the Tailscale address at the current port. Former ports are remembered, across launches too, until Tailscale
  // confirms nothing leads to them, because something else could start using one.
  async function followPort(): Promise<void> {
    clearTimeout(followTimer);
    const checked = settings.formerPorts;
    // Between saving a new port and opening on it, the old one still looks current. Opening on the new one runs this again.
    if (checked.length === 0 || settings.port !== port) return;
    const to = port;
    try {
      // A move while this ran adds to the list and queues another go, so only a settled answer clears it.
      if ((await remote.follow()) && port === to && settings.formerPorts === checked) settings = updateSettings(settingsPath, { formerPorts: [] });
    } catch (error) {
      log(`The Tailscale address still leads to an old port: ${(error as Error).message}`);
    }
    if (settings.formerPorts.length > 0 && !stopped) followTimer = setTimeout(() => void remotely(followPort), FOLLOW_RETRY_MS).unref();
  }

  const sharingStatus = (): SharingStatus => ({
    enabled: bound === EVERY_ADDRESS,
    hasPassword: hasPassword(built.db, localUser()),
    port,
    addresses: bound === EVERY_ADDRESS ? sharingAddresses(port, network.hostname(), network.interfaces()) : [],
  });

  // One at a time: a restore and a change of sharing mustn't overlap, and nothing may start after stop.
  const serially = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  const services: AppServices = {
    mode,
    version: options.version,
    instance: () => instance,
    backups: {
      status: () => ({ ...backups.status(), lastRestore, canChooseFolder: mode === "desktop" && !options.fixedBackupFolder }),
      runNow: () => backups.runNow(),
      setFolder(chosen) {
        if (options.fixedBackupFolder) throw new ServiceError(409, "This server's backup folder is set by HOMEBASE_BACKUPS");
        settings = updateSettings(settingsPath, { backupFolder: chosen });
      },
      async restore(name) {
        if (imports.running()) throw new ServiceError(409, "Wait for the import to finish first");
        const path = backups.path(name);
        if (!path) throw new ServiceError(404, "That backup isn't there any more");
        // A restore replaces everything, so what's there now is backed up first, and nothing happens if that fails.
        const safety = await backups.runNow([name]);
        if (!safety.ok) throw new ServiceError(500, `Couldn't back up what's here first, so nothing was restored: ${safety.message}`);
        // After answering, because the restart closes the connection this request came on.
        setTimeout(() => {
          void restart(() => {
            try {
              restoreInPlace(path, dataDir);
              lastRestore = { at: new Date().toISOString(), ok: true, message: `Restored the backup from ${backups.status().backups.find((backup) => backup.name === name)?.createdAt ?? name}` };
            } catch (error) {
              lastRestore = { at: new Date().toISOString(), ok: false, message: `The restore didn't finish, and nothing changed: ${(error as Error).message}` };
              log(lastRestore.message);
            }
          });
        }, 50);
      },
    },
    imports: {
      status: () => ({ ...imports.status(), cacheFound: imports.findCache(), canChooseFile: mode === "desktop" }),
      start: (input) => imports.start(input),
    },
    ...(mode === "desktop"
      ? {
          sharing: {
            status: sharingStatus,
            async set({ enabled, password, port: wanted }) {
              if (password !== undefined) {
                if (password.length < MIN_PASSWORD_LENGTH) throw new ServiceError(400, `The password needs at least ${MIN_PASSWORD_LENGTH} characters`);
                await setPasswordFor(built.db, localUser(), password);
              }
              if (enabled && !hasPassword(built.db, localUser())) throw new ServiceError(400, "Set a password first. Other devices sign in with it.");
              const moving = wanted !== undefined && wanted !== port;
              settings = updateSettings(settingsPath, { sharing: enabled, ...(moving ? movingTo(wanted, port) : {}) });
              const target = bindAddress();
              const next = moving ? wanted : port;
              const restarting = target !== bound || moving;
              // After answering, because the restart closes the connection this request came on, and waits for it.
              if (restarting) {
                setTimeout(
                  () =>
                    void restart(() => {
                      port = next;
                    }),
                  50,
                );
              }
              return { ...sharingStatus(), enabled: target === EVERY_ADDRESS, port: next, addresses: target === EVERY_ADDRESS ? sharingAddresses(next, network.hostname(), network.interfaces()) : [], restarting };
            },
          },
          remote: {
            status: () =>
              remotely(async () => {
                await followPort();
                return remote.status();
              }),
            async set(enabled) {
              if (enabled && !hasPassword(built.db, localUser())) throw new ServiceError(400, "Set a password first. Other devices sign in with it.");
              return remotely(async () => {
                await followPort();
                return remote.set(enabled);
              });
            },
          },
        }
      : {}),
  };

  async function ensureAccount(): Promise<void> {
    const account = options.account;
    if (mode !== "server" || !account) return;
    const existing = built.db.prepare("SELECT password_hash FROM user WHERE email = ?").get(account.email) as { password_hash: string } | undefined;
    if (existing) {
      // The environment is where the password lives, so changing it there and restarting changes it here.
      if (!(await verifyPassword(account.password, existing.password_hash))) await setPassword(built.db, account.email, account.password);
    } else if (built.db.prepare("SELECT 1 FROM user LIMIT 1").get()) {
      log(`An account already exists, so HOMEBASE_EMAIL (${account.email}) wasn't added. Sign in with the existing one.`);
    } else {
      await createUser(built.db, account.email, account.password);
    }
  }

  const anyPassword = () => (built.db.prepare("SELECT password_hash FROM user").all() as { password_hash: string }[]).some((user) => user.password_hash.includes(":"));

  async function listen(): Promise<void> {
    built = await buildApp({
      dataDir,
      ...(options.webDir ? { webDir: options.webDir } : {}),
      secureCookies: options.secureCookies ?? false,
      ...(options.localKey ? { localKey: options.localKey } : {}),
      ...(options.buildId !== undefined ? { buildId: options.buildId } : {}),
      services,
    });
    await ensureAccount();
    const address = bindAddress();
    // A server open to the network with no account yet would let whoever finds it first make one.
    if (mode === "server" && !isLoopbackAddress(address) && !anyPassword()) {
      await built.app.close();
      throw new ConfigError(
        `Homebase won't listen on ${address} until there's an account with a password. Set HOMEBASE_EMAIL and HOMEBASE_PASSWORD (or HOMEBASE_PASSWORD_FILE), or make the account first with HOMEBASE_HOST=127.0.0.1.`,
      );
    }
    try {
      await built.app.listen({ host: address, port });
    } catch (error) {
      // The desktop app keeps its port so addresses on other devices keep working, but a port taken by something
      // else shouldn't stop it opening. It moves to a free one and keeps that.
      if (mode !== "desktop" || !isAddressInUse(error)) throw error;
      log(`Port ${port} is in use, so Homebase is moving to another one`);
      await built.app.close();
      built = await buildApp({ dataDir, ...(options.webDir ? { webDir: options.webDir } : {}), secureCookies: options.secureCookies ?? false, ...(options.localKey ? { localKey: options.localKey } : {}),
      ...(options.buildId !== undefined ? { buildId: options.buildId } : {}), services });
      await built.app.listen({ host: address, port: 0 });
    }
    const info = built.app.server.address();
    port = typeof info === "object" && info ? info.port : port;
    bound = address;
    if (mode === "desktop") {
      if (settings.port !== port) settings = updateSettings(settingsPath, movingTo(port, settings.port));
      void remotely(followPort);
    }
    instance = randomUUID();
    options.onListening?.(port);
  }

  // Closing saves everything waiting first. A request still being answered gets a moment to finish; then every
  // connection is cut, because Node waits for one a browser opened ahead of time, with no request on it yet, for
  // most of a minute.
  async function close(): Promise<void> {
    const closing = built.app.close();
    const cut = setTimeout(() => built.app.server.closeAllConnections(), CLOSE_GRACE_MS);
    try {
      await closing;
    } finally {
      clearTimeout(cut);
    }
  }

  // Closing saves everything waiting first, so a restart loses nothing.
  function restart(between?: () => void): Promise<void> {
    return serially(async () => {
      if (stopped) return;
      await close();
      between?.();
      await listen();
    });
  }

  await listen();
  removeBackupScratch(dataDir, RESTORE_SCRATCH);
  backups.start();

  return {
    get port() {
      return port;
    },
    get url() {
      return `http://${LOOPBACK}:${port}`;
    },
    bound: () => bound,
    current: () => built,
    services,
    pendingSaves: () => built.pending(),
    restart,
    async stop(): Promise<void> {
      await serially(async () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(followTimer);
        await backups.stop();
        // A running import isn't waited for: its writes are transactions, so stopping part way loses nothing.
        await close();
      });
    },
  };
}

export type Host = Awaited<ReturnType<typeof startHost>>;
