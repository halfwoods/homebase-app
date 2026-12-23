import { useEffect, useState, type FormEvent } from "react";
import { api, type ImportStatus } from "./api";
import { desktop } from "./desktop";
import { PhoneSetup } from "./Devices";

const POLL_MS = 1000;
const INTEGRATIONS_URL = "https://www.notion.so/profile/integrations";

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

function ImportReport({ status }: { status: ImportStatus }) {
  const summary = status.summary;
  if (!summary) return null;
  const counts = [
    plural(summary.pages, "new page"),
    summary.pagesUpdated > 0 ? plural(summary.pagesUpdated, "page updated", "pages updated") : null,
    plural(summary.databases, "table"),
    plural(summary.rows, "row"),
    plural(summary.views, "view"),
    summary.files > 0 ? plural(summary.files, "file") : null,
  ].filter(Boolean);
  return (
    <div className="import-report" role="status">
      <strong>Imported: {counts.join(", ")}.</strong>
      {summary.notes.length > 0 && (
        <ul>
          {summary.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Used on the first-run screen and in Settings. Reads Notion's data and adds it here. It never changes anything in Notion.
export function ImportNotion({ onFinished, finishLabel }: { onFinished: () => void; finishLabel: string }) {
  const [status, setStatus] = useState<ImportStatus | null>(null);
  const [useCache, setUseCache] = useState(true);
  const [cachePath, setCachePath] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    let current = true;
    const look = () =>
      api.importStatus().then(
        (next) => {
          if (!current) return;
          setStatus(next);
          setCachePath((chosen) => chosen ?? next.cacheFound);
        },
        (failure: Error) => current && setError(failure.message),
      );
    void look();
    const timer = setInterval(() => {
      if (status?.state === "running") void look();
    }, POLL_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [status?.state]);

  if (!status) return <p className="settings-note">{error ?? "Loading…"}</p>;

  if (status.state === "running") {
    return (
      <div className="import-progress" role="status" aria-live="polite">
        <div className="spinner" aria-hidden="true" />
        <div>
          <strong>{status.phase}…</strong>
          {status.detail && <p className="settings-note">{status.detail}</p>}
          <p className="settings-note">Keep Homebase open until this finishes.</p>
        </div>
      </div>
    );
  }

  if (status.state === "done") {
    return (
      <div className="import-done">
        <ImportReport status={status} />
        <button type="button" className="primary" onClick={onFinished}>
          {finishLabel}
        </button>
      </div>
    );
  }

  const chooseFile = async () => {
    const chosen = await desktop?.chooseFile("Choose Notion's notion.db", ["db"]);
    if (chosen) {
      setCachePath(chosen);
      setUseCache(true);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setStarting(true);
    setError(null);
    api
      .startImport({ cachePath: useCache ? cachePath : null, token: token.trim() || null })
      .then(
        (next) => {
          setToken("");
          setStatus({ ...status, ...next });
        },
        (failure: Error) => setError(failure.message),
      )
      .finally(() => setStarting(false));
  };

  const canUseCache = status.canChooseFile || status.cacheFound !== null;
  const ready = (useCache && cachePath !== null) || token.trim() !== "";

  return (
    <form className="import-form" onSubmit={submit}>
      {status.state === "failed" && (
        <p className="auth-error" role="alert">
          The import stopped: {status.error}. Nothing was half-added: each step is saved whole or not at all.
        </p>
      )}
      {canUseCache && (
        <fieldset>
          <legend>From the Notion app on this computer</legend>
          {cachePath ? (
            <label className="import-choice">
              <input type="checkbox" checked={useCache} onChange={(event) => setUseCache(event.target.checked)} />
              <span>
                Use Notion's data at <code>{cachePath}</code>
              </span>
            </label>
          ) : (
            <p className="settings-note">The Notion app's data wasn't found here. If you use the Notion app, choose its notion.db file.</p>
          )}
          <p className="settings-note">No sign-in needed. Quit Notion first. Its app only keeps what it has shown on this computer, so pages you've never opened there, and files, may be missing. A token fills those gaps.</p>
          {status.canChooseFile && desktop && (
            <button type="button" className="secondary" onClick={() => void chooseFile()}>
              Choose a file…
            </button>
          )}
        </fieldset>
      )}
      <fieldset>
        <legend>With a Notion token</legend>
        <p className="settings-note">
          Brings in files and pages the Notion app hasn't kept. Make an internal integration at{" "}
          <a href={INTEGRATIONS_URL} target="_blank" rel="noreferrer">
            notion.so/profile/integrations
          </a>
          , copy its secret, then in Notion open each top-level page's ••• menu and add the integration under Connections. Homebase only reads from Notion and doesn't keep the token.
        </p>
        <label>
          Token
          <input type="password" autoComplete="off" spellCheck={false} placeholder="ntn_…" value={token} onChange={(event) => setToken(event.target.value)} />
        </label>
      </fieldset>
      {error && (
        <p className="auth-error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="primary" disabled={!ready || starting}>
        {starting ? "Starting…" : "Import"}
      </button>
    </form>
  );
}

// Shown once, on a new workspace: start fresh or bring things over from Notion. In the desktop app's own window
// (`local`), it then offers to set up a phone.
export function Welcome({ local, onDone }: { local: boolean; onDone: (starterId: string | null) => void }) {
  const [importing, setImporting] = useState(false);
  const [finished, setFinished] = useState<{ starterId: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const finish = () => {
    api.finishWelcome().then(
      ({ starterId }) => (local ? setFinished({ starterId }) : onDone(starterId)),
      (failure: Error) => setError(failure.message),
    );
  };

  if (finished) {
    return (
      <main className="welcome">
        <div className="welcome-card">
          <PhoneSetup onDone={() => onDone(finished.starterId)} />
        </div>
      </main>
    );
  }

  return (
    <main className="welcome">
      <div className="welcome-card">
        <img className="welcome-icon" src="/favicon.svg" alt="" width={56} height={56} />
        <h1>Welcome to Homebase</h1>
        <p>Pages, notes and tables that stay with you. Start with an empty workspace, or bring everything over from Notion.</p>
        {!importing ? (
          <div className="welcome-choices">
            <button type="button" className="primary" onClick={finish}>
              Start fresh
            </button>
            <button type="button" className="secondary" onClick={() => setImporting(true)}>
              Import from Notion
            </button>
          </div>
        ) : (
          <>
            <ImportNotion onFinished={finish} finishLabel="Open Homebase" />
            <button type="button" className="link-button" onClick={finish}>
              Skip, and start fresh
            </button>
          </>
        )}
        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </main>
  );
}
