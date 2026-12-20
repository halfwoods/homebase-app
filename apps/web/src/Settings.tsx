import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Page, type SidebarSection, type TokenInfo, type TokenScope } from "./api";
import { ConnectionStatus } from "./Home";
import { docUrl } from "./links";
import { AppSettings } from "./SettingsApp";

const KINDS: { scope: TokenScope; label: string; about: string; guide?: string }[] = [
  { scope: "capture", label: "Quick capture", about: "Lets a phone shortcut or other tool add to your inbox, and do nothing else.", guide: docUrl("quick-capture") },
  { scope: "calendar", label: "Calendar feed", about: "A read-only address Apple Calendar can subscribe to, showing everything with a due date." },
  { scope: "api", label: "Claude connector", about: "Lets Claude Code or another MCP client that can reach this address read, search, create and update pages and rows. It can't delete anything for good.", guide: docUrl("claude-connector") },
];

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const whenExactly = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const IDLE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

function NewSecret({ scope, token, onClose }: { scope: TokenScope; token: string; onClose: () => void }) {
  const address = scope === "calendar" ? `${location.origin}/hb/calendar/${token}.ics` : scope === "capture" ? `${location.origin}/hb/capture` : `${location.origin}/hb/mcp`;
  const [copied, setCopied] = useState<string | null>(null);
  const secret = scope === "calendar" ? address : token;
  // User scope, because the default only reaches the folder it was run in.
  const command = `claude mcp add --transport http --scope user homebase ${address} --header "Authorization: Bearer ${token}"`;
  const copy = (text: string) => {
    navigator.clipboard.writeText(text).then(() => setCopied(text), () => undefined);
  };
  const box = useRef<HTMLDivElement>(null);
  // The box lands under the list, which can be below the window, and it's only shown once. Braces matter: newer
  // Chrome returns a promise from this, and React would try to call a returned value as the cleanup.
  useEffect(() => {
    box.current?.scrollIntoView({ block: "nearest" });
  }, [token]);
  return (
    <div ref={box} className="new-secret" role="status">
      <strong>Copy this now. It won't be shown again.</strong>
      <code>{secret}</code>
      {scope !== "calendar" && (
        <p>
          Address: <code>{address}</code>
        </p>
      )}
      {scope === "api" && (
        <>
          <p>
            To connect Claude Code, run this in Terminal.{" "}
            <a href={docUrl("claude-connector")} target="_blank" rel="noreferrer">
              More steps
            </a>
          </p>
          <code>{command}</code>
        </>
      )}
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={() => copy(secret)}>
          {copied === secret ? "Copied" : "Copy"}
        </button>
        {scope === "api" && (
          <button type="button" className="secondary" onClick={() => copy(command)}>
            {copied === command ? "Copied" : "Copy command"}
          </button>
        )}
        <button type="button" className="secondary" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

// Making a token connects nothing, so Connected means something has really used it, and lately.
function TokenStatus({ lastUsed, neverUsed }: { lastUsed: number | null; neverUsed: string }) {
  if (!lastUsed) return <small className="connection-status">{neverUsed}</small>;
  const connected = Date.now() - lastUsed <= IDLE_AFTER_MS;
  return (
    <small className={connected ? "connection-status connected" : "connection-status"}>
      {connected ? "Connected" : "Idle"}. Last used {whenExactly.format(lastUsed)}
    </small>
  );
}

function KindStatus({ tokens }: { tokens: TokenInfo[] }) {
  if (tokens.length === 0) return <small className="connection-status">Not connected</small>;
  const lastUsed = Math.max(0, ...tokens.map((token) => token.last_used_at ?? 0));
  return <TokenStatus lastUsed={lastUsed || null} neverUsed="Not connected yet. This changes to Connected the first time it's used." />;
}

function Connections({ onError }: { onError: (message: string) => void }) {
  const [tokens, setTokens] = useState<TokenInfo[] | null>(null);
  const [fresh, setFresh] = useState<{ scope: TokenScope; token: string } | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [making, setMaking] = useState<TokenScope | null>(null);

  const load = () => api.tokens().then(setTokens, (error: Error) => onError(`Couldn't load your connections: ${error.message}`));
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A token's first use happens in another window, so look again on coming back, and often while a new secret is showing.
  useEffect(() => {
    const look = () => void api.tokens().then(setTokens, () => undefined);
    window.addEventListener("focus", look);
    const timer = fresh ? setInterval(look, 5000) : undefined;
    return () => {
      window.removeEventListener("focus", look);
      clearInterval(timer);
    };
  }, [fresh]);

  const create = (scope: TokenScope, label: string) => {
    setMaking(scope);
    api
      .createToken(scope, `${label}, ${when.format(new Date())}`)
      .then(
        (created) => {
          setFresh({ scope, token: created.token });
          void load();
        },
        (error: Error) => onError(`Couldn't make that: ${error.message}`),
      )
      .finally(() => setMaking(null));
  };

  const revoke = (id: string) => {
    if (revoking !== id) {
      setRevoking(id);
      return;
    }
    setRevoking(null);
    api.revokeToken(id).then(load, (error: Error) => onError(`Couldn't revoke that: ${error.message}`));
  };

  return (
    <section className="home-section" aria-label="Connections">
      <h2>Connections</h2>
      <p className="settings-note">Each of these works only from devices that can reach this address. They don't expire: each one works until you revoke it, which stops it straight away.</p>
      <ul className="settings-kinds">
        {KINDS.map(({ scope, label, about, guide }) => (
          <li key={scope}>
            <div>
              <strong>{label}</strong>
              <small>
                {about}
                {guide && (
                  <>
                    {" "}
                    <a href={guide} target="_blank" rel="noreferrer">
                      How to set it up
                    </a>
                  </>
                )}
              </small>
              {tokens && <KindStatus tokens={tokens.filter((token) => token.scope === scope)} />}
            </div>
            <button type="button" className="secondary" disabled={making !== null} onClick={() => create(scope, label)}>
              {making === scope ? "Making…" : "New"}
            </button>
          </li>
        ))}
      </ul>
      {fresh && <NewSecret scope={fresh.scope} token={fresh.token} onClose={() => setFresh(null)} />}
      {tokens !== null && tokens.length > 0 && (
        <ul className="trash-page-list" aria-label="Your connections">
          {tokens.map((token) => (
            <li key={token.id}>
              <div>
                <strong>{token.name}</strong>
                <TokenStatus lastUsed={token.last_used_at} neverUsed="Not used yet" />
              </div>
              <button type="button" className="secondary" aria-label={revoking === token.id ? `Click again to revoke ${token.name}` : `Revoke ${token.name}`} onClick={() => revoke(token.id)} onBlur={() => setRevoking(null)}>
                {revoking === token.id ? "Click again to revoke" : "Revoke"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SidebarSections({ pages, sections, onSave }: { pages: Page[]; sections: SidebarSection[]; onSave: (sections: SidebarSection[]) => void }) {
  const [draft, setDraft] = useState("");
  const top = useMemo(() => pages.filter((page) => !page.parent_id).sort((a, b) => a.position - b.position), [pages]);
  const sectionOf = (id: string) => sections.findIndex((section) => section.pageIds.includes(id));

  const assign = (pageId: string, index: number) => {
    onSave(sections.map((section, position) => ({ ...section, pageIds: position === index ? [...section.pageIds.filter((id) => id !== pageId), pageId] : section.pageIds.filter((id) => id !== pageId) })));
  };

  return (
    <section className="home-section" aria-label="Sidebar sections">
      <h2>Sidebar sections</h2>
      <p className="settings-note">Group your top-level pages under headings in the sidebar. Anything not in a section stays under Pages.</p>
      <ul className="settings-sections">
        {sections.map((section, index) => (
          <li key={index}>
            <input
              type="text"
              aria-label={`Name of section ${index + 1}`}
              defaultValue={section.name}
              onBlur={(event) => {
                const name = event.target.value.trim();
                if (name && name !== section.name) onSave(sections.map((other, position) => (position === index ? { ...other, name } : other)));
              }}
            />
            <button type="button" className="secondary" aria-label={`Remove the section ${section.name}`} onClick={() => onSave(sections.filter((_, position) => position !== index))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      <form
        className="today-add"
        onSubmit={(event) => {
          event.preventDefault();
          const name = draft.trim();
          if (!name) return;
          setDraft("");
          onSave([...sections, { name, pageIds: [] }]);
        }}
      >
        <input type="text" aria-label="New section name" placeholder="New section, such as Daily or Work" value={draft} onChange={(event) => setDraft(event.target.value)} />
        <button type="submit" className="secondary" disabled={!draft.trim()}>
          Add
        </button>
      </form>
      {sections.length > 0 && (
        <ul className="settings-pages">
          {top.map((page) => (
            <li key={page.id}>
              <span>
                {page.icon ? `${page.icon} ` : ""}
                {page.title || "Untitled"}
              </span>
              <select aria-label={`Section for ${page.title || "Untitled"}`} value={sectionOf(page.id)} onChange={(event) => assign(page.id, Number(event.target.value))}>
                <option value={-1}>Pages</option>
                {sections.map((section, index) => (
                  <option key={index} value={index}>
                    {section.name}
                  </option>
                ))}
              </select>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function SettingsView({ pages, sections, onSaveSections, onError, onToggleSidebar }: { pages: Page[]; sections: SidebarSection[] | null; onSaveSections: (sections: SidebarSection[]) => void; onError: (message: string) => void; onToggleSidebar: () => void }) {
  return (
    <main className="page">
      <header className="page-bar">
        <button type="button" className="sidebar-toggle" aria-label="Toggle page list" onClick={onToggleSidebar}>
          ☰
        </button>
        <span className="page-bar-title">Settings</span>
        <ConnectionStatus />
      </header>
      <div className="page-content">
        <h1 className="home-title">Settings</h1>
        <AppSettings onError={onError} />
        {/* Not until the saved sections are here, or adding one would save over them. */}
        {sections && <SidebarSections pages={pages} sections={sections} onSave={onSaveSections} />}
        <Connections onError={onError} />
      </div>
    </main>
  );
}
