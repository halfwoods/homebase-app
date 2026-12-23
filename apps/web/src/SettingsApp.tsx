import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api, type BackupInfo, type BackupStatus } from "./api";
import { desktop, type UpdateState } from "./desktop";
import { Devices, untilBack } from "./Devices";
import { ImportNotion } from "./Welcome";

const whenExactly = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const sizeOf = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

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
