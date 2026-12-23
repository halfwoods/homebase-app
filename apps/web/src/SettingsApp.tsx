import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { ApiError, api, type BackupInfo, type BackupStatus, type SharingStatus } from "./api";
import { desktop, type UpdateState } from "./desktop";
import { docUrl } from "./links";
import { ImportNotion } from "./Welcome";

const whenExactly = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const MIN_PASSWORD = 12;
const RESTART_POLL_MS = 500;

const sizeOf = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

// After a restore or a change of sharing, the server restarts. Until it's back it refuses everything.
async function untilBack(before: string | null): Promise<void> {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, RESTART_POLL_MS));
    try {
      const { instance } = await api.appInfo();
      if (instance && instance !== before) return;
    } catch {
      // Still restarting.
    }
  }
}

// The page reloads once it's back.
async function reloadWhenBack(before: string | null): Promise<void> {
  await untilBack(before);
  location.reload();
}

function ImportSection() {
  const [open, setOpen] = useState(false);
  return (
    <section className="home-section" aria-label="Import from Notion">
      <h2>Import from Notion</h2>
      <p className="settings-note">Brings in pages, tables and views from Notion, next to what's here. Running it again updates what came from Notion, and leaves anything you've changed here alone.</p>
      {open ? (
        <ImportNotion finishLabel="Done" onFinished={() => location.reload()} />
      ) : (
        <button type="button" className="secondary" onClick={() => setOpen(true)}>
          Import from Notion…
        </button>
      )}
    </section>
  );
}

function RestoreDialog({ backup, onCancel, onError }: { backup: BackupInfo; onCancel: () => void; onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const restore = async () => {
    setBusy(true);
    try {
      const { instance } = await api.appInfo();
      await api.restoreBackup(backup.name);
      await reloadWhenBack(instance);
    } catch (failure) {
      setBusy(false);
      onError(`Couldn't restore: ${(failure as Error).message}`);
      onCancel();
    }
  };
  return createPortal(
    <div className="dialog-scrim" role="alertdialog" aria-modal="true" aria-label="Restore from a backup">
      <div className="dialog-panel">
        <h2>Restore the backup from {whenExactly.format(new Date(backup.createdAt))}?</h2>
        <p>Everything goes back to how it was then, on every device. What's here now is backed up first, so you can come back to it by restoring that backup.</p>
        {busy && <p role="status">Backing up what's here, then restoring. Homebase reloads when it's done…</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="primary danger" disabled={busy} onClick={() => void restore()} autoFocus>
            {busy ? "Restoring…" : "Restore"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Backups({ onError }: { onError: (message: string) => void }) {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState<BackupInfo | null>(null);

  const load = () => api.backups().then(setStatus, (failure: Error) => onError(`Couldn't load backups: ${failure.message}`));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!status) return null;

  const backUp = () => {
    setBusy(true);
    api
      .backUpNow()
      .then(load, (failure: Error) => onError(`Couldn't back up: ${failure.message}`))
      .finally(() => setBusy(false));
  };

  const chooseFolder = async () => {
    const folder = await desktop?.chooseFolder("Choose where backups go");
    if (folder) api.setBackupFolder(folder).then(setStatus, (failure: Error) => onError(`Couldn't use that folder: ${failure.message}`));
  };

  return (
    <section className="home-section" aria-label="Backups">
      <h2>Backups</h2>
      <p className="settings-note">
        Homebase backs itself up once a day while it's open, and checks each backup by reading it back. It keeps one for each of the last 14 days and one for each of the last 8 weeks.
        {status.canChooseFolder && " Backups are on this computer to start with. Choosing a folder in iCloud Drive, Dropbox or on another disk keeps a copy somewhere else too."}
      </p>
      <dl className="settings-facts">
        <dt>Folder</dt>
        <dd>
          <code>{status.folder}</code>
        </dd>
        <dt>Last backup</dt>
        <dd>
          {status.last ? (
            <span className={status.last.ok ? undefined : "auth-error"}>
              {whenExactly.format(new Date(status.last.at))}: {status.last.message}
            </span>
          ) : status.backups[0] ? (
            whenExactly.format(new Date(status.backups[0].createdAt))
          ) : (
            "None yet"
          )}
        </dd>
        {status.nextDueAt && (
          <>
            <dt>Next</dt>
            <dd>{new Date(status.nextDueAt) <= new Date() ? "Within the hour" : whenExactly.format(new Date(status.nextDueAt))}</dd>
          </>
        )}
      </dl>
      {status.lastRestore && <p className={status.lastRestore.ok ? "settings-note" : "auth-error"}>{status.lastRestore.message}.</p>}
      <div className="settings-buttons">
        <button type="button" className="secondary" disabled={busy || status.running} onClick={backUp}>
          {busy || status.running ? "Backing up…" : "Back up now"}
        </button>
        {status.canChooseFolder && desktop && (
          <>
            <button type="button" className="secondary" onClick={() => void chooseFolder()}>
              Choose folder…
            </button>
            {status.folder !== status.defaultFolder && (
              <button type="button" className="secondary" onClick={() => api.setBackupFolder(null).then(setStatus, (failure: Error) => onError(failure.message))}>
                Use the default folder
              </button>
            )}
            <button type="button" className="secondary" onClick={() => void desktop?.showInFolder(status.folder)}>
              Show in {desktop.platform === "darwin" ? "Finder" : "folder"}
            </button>
          </>
        )}
      </div>
      {status.backups.length > 0 && (
        <>
          <h3>Restore from a backup</h3>
          <ul className="trash-page-list" aria-label="Backups">
            {status.backups.map((backup) => (
              <li key={backup.name}>
                <div>
                  <strong>{whenExactly.format(new Date(backup.createdAt))}</strong>
                  <small className="connection-status">
                    {backup.pages === null ? "Can't be read" : `${backup.pages.toLocaleString()} pages`}, {sizeOf(backup.bytes)}
                  </small>
                </div>
                <button type="button" className="secondary" disabled={backup.pages === null} onClick={() => setRestoring(backup)}>
                  Restore…
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {restoring && <RestoreDialog backup={restoring} onCancel={() => setRestoring(null)} onError={onError} />}
    </section>
  );
}

function QrCode({ text }: { text: string }) {
  const cells = useMemo(() => {
    const code = qrcode(0, "M");
    code.addData(text);
    code.make();
    const size = code.getModuleCount();
    const dark: string[] = [];
    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) if (code.isDark(row, col)) dark.push(`M${col + 2},${row + 2}h1v1h-1z`);
    }
    return { size: size + 4, path: dark.join("") };
  }, [text]);
  return (
    <svg className="qr-code" viewBox={`0 0 ${cells.size} ${cells.size}`} role="img" aria-label={`QR code for ${text}`} shapeRendering="crispEdges">
      <rect width={cells.size} height={cells.size} fill="#fff" />
      <path d={cells.path} fill="#000" />
    </svg>
  );
}

function PasswordFields({ onSubmit, label, busy, replacing = false }: { onSubmit: (password: string) => void; label: string; busy: boolean; replacing?: boolean }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const problem = password.length > 0 && password.length < MIN_PASSWORD ? `At least ${MIN_PASSWORD} characters` : again.length > 0 && again !== password ? "The two don't match" : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!problem && password && again === password) onSubmit(password);
  };
  return (
    <form className="settings-password" onSubmit={submit}>
      {replacing && <p className="settings-note">This signs out every other device. They'll need the new password.</p>}
      <label>
        Password for other devices
        <input type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />
      </label>
      <label>
        Type it again
        <input type="password" autoComplete="new-password" value={again} onChange={(event) => setAgain(event.target.value)} />
      </label>
      {problem && <small className="auth-error">{problem}</small>}
      <button type="submit" className="primary" disabled={busy || !password || again !== password || problem !== null}>
        {label}
      </button>
    </form>
  );
}

function Devices({ onError }: { onError: (message: string) => void }) {
  const [status, setStatus] = useState<SharingStatus | null>(null);
  const [local, setLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changing, setChanging] = useState(false);
  const [shown, setShown] = useState(0);
  const [portDraft, setPortDraft] = useState<string | null>(null);

  useEffect(() => {
    api.sharing().then(setStatus, (failure: unknown) => {
      // A headless server has no such switch: it's reached however it was set up.
      if (!(failure instanceof ApiError && failure.status === 404)) onError(`Couldn't load sharing: ${(failure as Error).message}`);
    });
    api.session().then((session) => setLocal(session.local === true), () => undefined);
  }, [onError]);

  if (!status) return null;

  // A change that restarts the server is only done once it's back, so the next one isn't refused.
  const save = async (enabled: boolean, password?: string, port?: number): Promise<SharingStatus> => {
    const { instance } = await api.appInfo();
    const next = await api.setSharing(enabled, password, port);
    if (next.restarting) await untilBack(instance);
    return next;
  };

  const change = (enabled: boolean, password?: string) => {
    setBusy(true);
    save(enabled, password)
      .then(
        (next) => {
          setStatus(next);
          setChanging(false);
          setShown(0);
        },
        (failure: Error) => onError(failure.message),
      )
      .finally(() => setBusy(false));
  };

  const address = status.addresses[shown] ?? status.addresses[0];

  // The window moves to the new port by itself; other devices need the new address.
  const savePort = (event: FormEvent) => {
    event.preventDefault();
    const port = Number(portDraft);
    setBusy(true);
    save(status.enabled, undefined, port)
      .then(
        (next) => {
          setStatus(next);
          setPortDraft(null);
        },
        (failure: Error) => onError(failure.message),
      )
      .finally(() => setBusy(false));
  };

  const portSetting = local && (
    <div className="sharing-port">
      {portDraft === null ? (
        <p className="settings-note">
          Port {status.port}. It stays the same each time Homebase opens, so saved addresses and bookmarks keep working.{" "}
          <button type="button" className="link-button" onClick={() => setPortDraft(String(status.port))}>
            Change port
          </button>
        </p>
      ) : (
        <form className="settings-password" onSubmit={savePort}>
          <label>
            Port, from 1024 to 65535
            <input type="number" min={1024} max={65535} required value={portDraft} onChange={(event) => setPortDraft(event.target.value)} />
          </label>
          <div className="settings-buttons">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Moving…" : "Use this port"}
            </button>
            <button type="button" className="secondary" onClick={() => setPortDraft(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );

  return (
    <section className="home-section" aria-label="Other devices">
      <h2>Use Homebase on your phone and other devices</h2>
      <p className="settings-note">
        Turn this on to open Homebase in the browser of a phone, tablet or another computer. It's free: this computer does the serving. Other devices sign in with a password you set here. Homebase must be open and this computer awake for them to reach it.
      </p>
      {!local && <p className="settings-note">This can only be changed on the computer Homebase runs on.</p>}
      {status.enabled ? (
        <>
          <p className="connection-status connected">On. Open one of these on a device on the same Wi-Fi:</p>
          <div className="sharing-on">
            {address && <QrCode text={address.url} />}
            <ul className="sharing-addresses">
              {status.addresses.map((item, index) => (
                <li key={item.url}>
                  <button type="button" className={index === shown ? "link-button current" : "link-button"} onClick={() => setShown(index)}>
                    <code>{item.url}</code>
                  </button>
                  <small>{item.label}</small>
                </li>
              ))}
              {status.addresses.length === 0 && <li>This computer doesn't seem to be on a network right now.</li>}
            </ul>
          </div>
          <div className="settings-notes">
            <p>
              <strong>Away from home:</strong> install Tailscale (free for personal use) on this computer and on your phone, signed in to the same account. The Tailscale address above then works from anywhere. Running <code>tailscale serve --bg {status.port}</code> on this computer also gives Homebase a private HTTPS address.
            </p>
            <p>
              <strong>Over plain http</strong>, as these addresses are, a phone can't keep Homebase for offline use or add it to its Home Screen as an app, and anyone else on the same Wi-Fi could read what's sent. Tailscale's HTTPS address fixes both. A domain of your own with HTTPS, or a small server, also works.{" "}
              <a href={docUrl("self-hosting")} target="_blank" rel="noreferrer">
                The guide
              </a>{" "}
              has the steps.
            </p>
          </div>
          {local && (
            <div className="settings-buttons">
              <button type="button" className="secondary" disabled={busy} onClick={() => change(false)}>
                {busy ? "Turning off…" : "Turn off"}
              </button>
              <button type="button" className="secondary" onClick={() => setChanging(!changing)}>
                Change password
              </button>
            </div>
          )}
          {local && changing && <PasswordFields label="Save password" busy={busy} replacing onSubmit={(password) => change(true, password)} />}
          {portSetting}
        </>
      ) : (
        local && (
          <>
            <p className="connection-status">Off. Homebase only answers this computer.</p>
            {status.hasPassword && !changing ? (
              <div className="settings-buttons">
                <button type="button" className="primary" disabled={busy} onClick={() => change(true)}>
                  {busy ? "Turning on…" : "Turn on"}
                </button>
                <button type="button" className="secondary" onClick={() => setChanging(true)}>
                  Change password
                </button>
              </div>
            ) : (
              <PasswordFields label={busy ? "Turning on…" : "Set password and turn on"} busy={busy} replacing={status.hasPassword} onSubmit={(password) => change(true, password)} />
            )}
            {portSetting}
          </>
        )
      )}
    </section>
  );
}

const UPDATE_LABEL: Record<UpdateState["status"], string> = {
  idle: "",
  checking: "Checking for updates…",
  available: "An update is available and downloading.",
  downloading: "Downloading the update…",
  ready: "An update is ready.",
  none: "Homebase is up to date.",
  error: "Couldn't check for updates.",
  unsupported: "This copy of Homebase can't update itself. Download new versions from the releases page.",
};

function Updates() {
  const bridge = desktop;
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    void bridge.updates.state().then(setState);
    return bridge.updates.onChange(setState);
  }, [bridge]);
  if (!bridge || !state) return null;
  return (
    <section className="home-section" aria-label="Updates">
      <h2>Updates</h2>
      <p className="settings-note">
        You have Homebase {bridge.version}. Updates come from Homebase's GitHub releases, and checking for one is the only thing Homebase sends over the internet by itself. A restart for an update waits until everything you've typed is saved.
      </p>
      <p role="status" className={state.status === "error" ? "auth-error" : "connection-status"}>
        {state.waitingForSaves ? "Waiting for your edits to save, then restarting…" : UPDATE_LABEL[state.status]}
        {state.status === "downloading" && state.progress !== null && ` ${Math.round(state.progress)}%`}
        {state.status === "ready" && state.version && ` Version ${state.version}.`}
        {state.status === "error" && state.message && ` ${state.message}`}
        {state.checkedAt && state.status !== "checking" && ` Last checked ${whenExactly.format(new Date(state.checkedAt))}.`}
      </p>
      <label className="import-choice">
        <input type="checkbox" checked={state.automatic} disabled={state.status === "unsupported"} onChange={(event) => void bridge.updates.setAutomatic(event.target.checked).then(setState)} />
        <span>Check for updates automatically, when Homebase opens and once a day</span>
      </label>
      <div className="settings-buttons">
        {state.status === "ready" ? (
          <button type="button" className="primary" disabled={state.waitingForSaves} onClick={() => void bridge.updates.restart().then(setState)}>
            Restart to update
          </button>
        ) : (
          <button type="button" className="secondary" disabled={state.status === "checking" || state.status === "unsupported"} onClick={() => void bridge.updates.check().then(setState)}>
            Check now
          </button>
        )}
      </div>
    </section>
  );
}

function About() {
  const [licences, setLicences] = useState<string | null>(null);
  const [problem, setProblem] = useState(false);
  const show = () => {
    setProblem(false);
    fetch("/third-party-licences.txt")
      .then((response) => (response.ok ? response.text() : Promise.reject(new Error())))
      .then(setLicences)
      .catch(() => setProblem(true));
  };
  return (
    <section className="home-section" aria-label="About">
      <h2>About</h2>
      <p className="settings-note">Homebase is free software from Halfwoods, under the GNU General Public License, version 3 or later. It's built with other people's open-source software.</p>
      {licences === null ? (
        <button type="button" className="secondary" onClick={show}>
          Show open-source licences
        </button>
      ) : (
        <pre className="settings-licences" tabIndex={0} aria-label="Open-source licences">
          {licences}
        </pre>
      )}
      {problem && <p className="auth-error">Couldn't load the licences.</p>}
    </section>
  );
}

// The parts of Settings about this install rather than the notes in it.
export function AppSettings({ onError }: { onError: (message: string) => void }) {
  return (
    <>
      <Devices onError={onError} />
      <Backups onError={onError} />
      <ImportSection />
      <Updates />
      <About />
    </>
  );
}

// Shown on every page of the desktop app once an update has downloaded, so it isn't missed.
export function UpdateBanner() {
  const bridge = desktop;
  const [state, setState] = useState<UpdateState | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    if (!bridge) return;
    void bridge.updates.state().then(setState);
    return bridge.updates.onChange(setState);
  }, [bridge]);
  if (!bridge || !state || state.status !== "ready" || dismissed === state.version) return null;
  return (
    <div className="update-banner" role="status">
      <span>{state.waitingForSaves ? "Saving your edits, then restarting…" : `Homebase ${state.version ?? ""} is ready.`}</span>
      <button type="button" className="primary" disabled={state.waitingForSaves} onClick={() => void bridge.updates.restart().then(setState)}>
        Restart to update
      </button>
      <button type="button" className="secondary" onClick={() => setDismissed(state.version)}>
        Later
      </button>
    </div>
  );
}
