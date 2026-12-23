import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { ApiError, api, type RemoteStatus, type SharingStatus } from "./api";
import { docUrl } from "./links";

const MIN_PASSWORD = 12;
const RESTART_POLL_MS = 500;
const REMOTE_POLL_MS = 4000;
const TAILSCALE_DOWNLOAD = "https://tailscale.com/download";

// After a restore or a change of sharing, the server restarts. Until it's back it refuses everything.
export async function untilBack(before: string | null): Promise<void> {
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

// A change that restarts the server is only done once it's back, so the next one isn't refused.
async function saveSharing(enabled: boolean, password?: string, port?: number): Promise<SharingStatus> {
  const { instance } = await api.appInfo();
  const next = await api.setSharing(enabled, password, port);
  if (next.restarting) await untilBack(instance);
  return next;
}

function SharingAddresses({ addresses }: { addresses: SharingStatus["addresses"] }) {
  const [shown, setShown] = useState(0);
  const address = addresses[shown] ?? addresses[0];
  return (
    <div className="sharing-on">
      {address && <QrCode text={address.url} />}
      <ul className="sharing-addresses">
        {addresses.map((item, index) => (
          <li key={item.url}>
            <button type="button" className={item === address ? "link-button current" : "link-button"} onClick={() => setShown(index)}>
              <code>{item.url}</code>
            </button>
            <small>{item.label}</small>
          </li>
        ))}
        {addresses.length === 0 && <li>This computer doesn't seem to be on a network right now.</li>}
      </ul>
    </div>
  );
}

function Step({ done, title, children }: { done: boolean; title: string; children?: ReactNode }) {
  return (
    <li className={done ? "setup-step done" : "setup-step"}>
      <strong>
        {title}
        {done && <span className="setup-done"> Done</span>}
      </strong>
      {children}
    </li>
  );
}

// Walks through giving Homebase a private HTTPS address with Tailscale, checking each part as it's done.
function AwayFromHome({ hasPassword, remote, onChange }: { hasPassword: boolean; remote: RemoteStatus | null; onChange: (status: RemoteStatus) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [allowUrl, setAllowUrl] = useState<string | null>(null);
  // Kept apart, so the next look doesn't wipe away why a change failed.
  const [lookError, setLookError] = useState<string | null>(null);
  const [changeError, setChangeError] = useState<string | null>(null);
  const error = changeError ?? lookError;
  const on = remote?.state === "on";

  // Someone partway through goes off to install or sign in to something, so the steps keep themselves up to date.
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      if (document.visibilityState === "visible") {
        try {
          const next = await api.remote();
          if (!current) return;
          onChange(next);
          setLookError(null);
        } catch (failure) {
          if (current) setLookError((failure as Error).message);
        }
      }
      if (current && open && !on) timer = setTimeout(() => void look(), REMOTE_POLL_MS);
    };
    if (!busy) void look();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, on, busy, onChange]);

  const change = (enabled: boolean) => {
    setBusy(true);
    setChangeError(null);
    api
      .setRemote(enabled)
      .then(
        ({ allowUrl: allow, ...next }) => {
          onChange(next);
          setAllowUrl(allow);
        },
        (failure: Error) => setChangeError(failure.message),
      )
      .finally(() => setBusy(false));
  };

  const problem = error && (
    <p className="auth-error" role="alert">
      {error}
    </p>
  );

  return (
    <section className="away" aria-label="Away from home">
      <h3>Away from home</h3>
      {on && remote.url ? (
        <>
          {remote.public ? (
            <p className="auth-error" role="alert">
              On, and open to the whole internet, because Tailscale Funnel is on for this address. Anyone who finds it can reach the sign-in page. To make it private, turn it off here, then turn it on again.
            </p>
          ) : (
            <p className="connection-status connected">On. This address works from anywhere, on devices signed in to your Tailscale account:</p>
          )}
          <div className="sharing-on">
            <QrCode text={remote.url} />
            <ol className="setup-next">
              <li>
                Connect Tailscale on your phone, then scan the code, or open <code>{remote.url}</code>
              </li>
              <li>Sign in with your Homebase password</li>
              <li>On an iPhone, press Share in Safari, then Add to Home Screen. On Android, open Chrome's menu, then Add to Home screen</li>
            </ol>
          </div>
          <p className="settings-note">The first visit can take a minute while Tailscale sets up the secure connection. If your browser gives up, try again. This computer still has to be awake with Homebase open.</p>
          {problem}
          <div className="settings-buttons">
            <button type="button" className="secondary" disabled={busy} onClick={() => change(false)}>
              {busy ? "Turning off…" : "Turn off away from home"}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="settings-note">Reach Homebase from anywhere, keep pages on your phone when there's no signal, and put it on your Home Screen. This uses Tailscale, a separate app that privately connects your own devices. It's free for personal use.</p>
          {!open ? (
            <div className="settings-buttons">
              <button type="button" className="secondary" onClick={() => setOpen(true)}>
                Set up away from home…
              </button>
            </div>
          ) : (
            <ol className="setup-steps">
              {!hasPassword && (
                <Step done={false} title="Set a password">
                  <p>Use the form above. Your phone signs in with it.</p>
                </Step>
              )}
              <Step done={remote?.state === "ready"} title="Get Tailscale on this computer">
                {remote?.state === "missing" && (
                  <p>
                    <a href={TAILSCALE_DOWNLOAD} target="_blank" rel="noreferrer">
                      Download Tailscale
                    </a>
                    , open it and sign in. This step ticks itself off.
                  </p>
                )}
                {remote?.state === "stopped" && <p>It's installed. Open Tailscale, sign in and make sure it's connected.</p>}
              </Step>
              <Step done={remote?.phoneSeen === true} title="Get Tailscale on your phone">
                {!remote?.phoneSeen && (
                  <div className="setup-phone">
                    <QrCode text={TAILSCALE_DOWNLOAD} />
                    <p>Scan this with your phone, or find Tailscale in its app store. Sign in to the same account as on this computer.</p>
                  </div>
                )}
              </Step>
              <Step done={false} title="Turn on your private address">
                <p>
                  Only devices on your Tailscale network can open it.{" "}
                  {remote?.name && (
                    <>
                      The name <code>{remote.name}</code> goes on a public list of secure addresses, so rename this computer in Tailscale first if that gives away too much.
                    </>
                  )}
                </p>
                {allowUrl && (
                  <p role="status">
                    Tailscale wants you to allow this once.{" "}
                    <a href={allowUrl} target="_blank" rel="noreferrer">
                      Allow it on Tailscale's site
                    </a>
                    , then press Turn on again.
                  </p>
                )}
                {problem}
                <button type="button" className="primary" disabled={busy || !hasPassword || remote?.state !== "ready"} onClick={() => change(true)}>
                  {busy ? "Turning on…" : "Turn on"}
                </button>
              </Step>
            </ol>
          )}
          {!open && problem}
        </>
      )}
      <p className="settings-note">
        <a href={docUrl("self-hosting")} target="_blank" rel="noreferrer">
          Read the guide
        </a>{" "}
        for more, including using your own domain or server.
      </p>
    </section>
  );
}

// Part of setting up a new workspace, in the desktop app's own window. The same choices stay in Settings.
export function PhoneSetup({ onDone }: { onDone: () => void }) {
  const [status, setStatus] = useState<SharingStatus | null>(null);
  const [remote, setRemote] = useState<RemoteStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const turnOn = (password: string) => {
    setBusy(true);
    setError(null);
    saveSharing(true, password)
      .then(setStatus, (failure: Error) => setError(failure.message))
      .finally(() => setBusy(false));
  };

  if (!status) {
    return (
      <>
        <h1>Use Homebase on your phone?</h1>
        <p>Choose a password, then scan a code with your phone. Your pages stay on this computer, and your phone opens them from here.</p>
        <p className="settings-note">Do this on your own Wi-Fi, not a shared one: what's sent between them isn't encrypted. The next step has a way that is.</p>
        <PasswordFields label={busy ? "Turning on…" : "Set password and turn on"} busy={busy} onSubmit={turnOn} />
        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        <button type="button" className="link-button" disabled={busy} onClick={onDone}>
          Not now
        </button>
        <p className="settings-note">You can do this later in Settings.</p>
      </>
    );
  }
  return (
    <>
      <h1>Scan this with your phone</h1>
      <p>Your phone needs to be on the same Wi-Fi. Sign in with the password you just chose. If this computer asks whether Homebase can accept connections, choose Allow.</p>
      <p className="settings-note">These addresses aren't encrypted, so only use them on your own Wi-Fi. For one that is, and that works from anywhere, set up Away from home below.</p>
      <SharingAddresses addresses={status.addresses} />
      <AwayFromHome hasPassword={status.hasPassword} remote={remote} onChange={setRemote} />
      <button type="button" className="primary" onClick={onDone}>
        Open Homebase
      </button>
    </>
  );
}

export function Devices({ onError }: { onError: (message: string) => void }) {
  const [status, setStatus] = useState<SharingStatus | null>(null);
  const [local, setLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changing, setChanging] = useState(false);
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [remote, setRemote] = useState<RemoteStatus | null>(null);

  useEffect(() => {
    api.sharing().then(setStatus, (failure: unknown) => {
      // A headless server has no such switch: it's reached however it was set up.
      if (!(failure instanceof ApiError && failure.status === 404)) onError(`Couldn't load sharing: ${(failure as Error).message}`);
    });
    api.session().then((session) => setLocal(session.local === true), () => undefined);
  }, [onError]);

  if (!status) return null;

  const change = (enabled: boolean, password?: string) => {
    setBusy(true);
    saveSharing(enabled, password)
      .then(
        (next) => {
          setStatus(next);
          setChanging(false);
        },
        (failure: Error) => onError(failure.message),
      )
      .finally(() => setBusy(false));
  };

  // The window moves to the new port by itself; other devices need the new address.
  const savePort = (event: FormEvent) => {
    event.preventDefault();
    const port = Number(portDraft);
    setBusy(true);
    saveSharing(status.enabled, undefined, port)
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
          <SharingAddresses addresses={status.addresses} />
          <div className="settings-notes">
            <p>
              <strong>On your own Wi-Fi only.</strong> What's sent to these addresses isn't encrypted, so anyone else on the same Wi-Fi could read it, and a phone can't keep pages offline or install Homebase.{" "}
              {local ? "The Tailscale address below fixes both." : "For an address that fixes both and works from anywhere, open Settings on the computer Homebase runs on."}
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
            <p className="connection-status">{remote?.state === "on" ? "Off for this Wi-Fi. Devices on your Tailscale account can still use the address below." : "Off. Homebase only answers this computer."}</p>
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
      {local && <AwayFromHome hasPassword={status.hasPassword} remote={remote} onChange={setRemote} />}
    </section>
  );
}
