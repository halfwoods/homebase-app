import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, type PageWithPath } from "./api";
import { useSearch } from "./Sidebar";

interface Item {
  id: string;
  title: string;
  icon: string | null;
  path: string[];
}

// While open, everything behind it is out of reach of the keyboard and screen readers, and closing puts focus back.
export function Modal({ label, className, returnFocus, onClose, children }: { label: string; className: string; returnFocus?: HTMLElement; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => returnFocus ?? (document.activeElement as HTMLElement | null));

  useEffect(() => {
    const root = document.getElementById("root");
    if (root) root.inert = true;
    return () => {
      if (root) root.inert = false;
      if (opener?.isConnected) opener.focus();
    };
  }, [opener]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !panel.current) return;
    const stops = [...panel.current.querySelectorAll<HTMLElement>("input, button:not(:disabled), a[href]")];
    const first = stops[0];
    const last = stops.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div className="dialog-scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={panel} className={className} role="dialog" aria-modal="true" aria-label={label} onKeyDown={onKeyDown}>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function QuickFind({ recent, onOpenPage, onClose }: { recent: PageWithPath[]; onOpenPage: (id: string) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const { results, settled } = useSearch(query);
  const list = useRef<HTMLUListElement>(null);
  const searching = query.trim() !== "";
  const items: Item[] = searching ? (results ?? []) : recent;

  useEffect(() => setIndex(0), [query, results]);
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const choose = (id: string) => {
    onClose();
    onOpenPage(id);
  };

  return (
    <Modal label="Quick find" className="quick-find" onClose={onClose}>
      <input
        autoFocus
        type="search"
        role="combobox"
        aria-expanded="true"
        aria-controls="quick-find-results"
        aria-activedescendant={items[index] ? `quick-find-${items[index].id}` : undefined}
        aria-label="Find a page"
        placeholder="Find a page"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setIndex((value) => Math.min(value + 1, items.length - 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setIndex((value) => Math.max(value - 1, 0));
          } else if (event.key === "Enter") {
            event.preventDefault();
            // What's listed may still answer the previous search, and Enter means the current one.
            if (items[index] && (!searching || settled)) choose(items[index].id);
          }
        }}
      />
      {!searching && recent.length > 0 && <p className="quick-find-note">Recent</p>}
      {searching && settled && results?.length === 0 && <p className="quick-find-note">No matches</p>}
      <ul id="quick-find-results" role="listbox" aria-label="Pages" ref={list}>
        {items.map((item, position) => (
          <li key={item.id} id={`quick-find-${item.id}`} role="option" aria-selected={position === index} className={position === index ? "selected" : undefined} onMouseEnter={() => setIndex(position)} onClick={() => choose(item.id)}>
            <strong>
              {item.icon ? `${item.icon} ` : ""}
              {item.title || "Untitled"}
            </strong>
            {item.path.length > 0 && <small>{item.path.join(" / ")}</small>}
          </li>
        ))}
      </ul>
    </Modal>
  );
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl";
const ALT = isMac ? "⌥" : "Alt";

const SHORTCUTS: [string, string][] = [
  [`${MOD} K`, "Find a page"],
  [`${MOD} ⇧ E`, "Add to your inbox"],
  [`${MOD} ${ALT} N`, "New page"],
  [`${MOD} \\`, "Show or hide the page list"],
  [`${MOD} /`, "Show these shortcuts"],
  ["/", "Add a block, in a page"],
  [`${MOD} B`, "Bold"],
  [`${MOD} I`, "Italic"],
  [`${MOD} Z`, "Undo"],
];

export function QuickCapture({ onSaved, onClose, onError }: { onSaved: () => void; onClose: () => void; onError: (message: string) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal label="Add to your inbox" className="quick-find" onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const value = text.trim();
          if (!value || busy) return;
          setBusy(true);
          api.capture({ text: value }).then(
            () => {
              onClose();
              onSaved();
            },
            (error: Error) => {
              setBusy(false);
              onError(`Couldn't add that: ${error.message}`);
            },
          );
        }}
      >
        <input autoFocus type="text" aria-label="Add to your inbox" placeholder="A thought, a task or a link, then press Return" value={text} onChange={(event) => setText(event.target.value)} />
      </form>
      <p className="quick-find-note">Goes to your inbox</p>
    </Modal>
  );
}

export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  return (
    <Modal label="Keyboard shortcuts" className="dialog-panel" onClose={onClose}>
      <h2>Keyboard shortcuts</h2>
      <dl className="shortcut-list">
        {SHORTCUTS.map(([keys, label]) => (
          <div key={keys}>
            <dt>{label}</dt>
            <dd>
              <kbd>{keys}</kbd>
            </dd>
          </div>
        ))}
      </dl>
      <button type="button" className="secondary" autoFocus onClick={onClose}>
        Close
      </button>
    </Modal>
  );
}
