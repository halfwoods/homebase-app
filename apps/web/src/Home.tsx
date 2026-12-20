import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { api, type Home, type Page, type PageWithPath, type Today, type TodayItem, type TrashItem } from "./api";
import { onReturn, useServerReachable } from "./build";
import { formatDay } from "./database/cells";
import { Modal } from "./QuickFind";

const TODAY_REFRESH_MS = 30_000;

function PageCard({ page, onOpenPage }: { page: PageWithPath; onOpenPage: (id: string) => void }) {
  return (
    <a
      className="home-card"
      href={`/p/${page.id}`}
      onClick={(event) => {
        event.preventDefault();
        onOpenPage(page.id);
      }}
    >
      <strong>
        {page.icon ? `${page.icon} ` : ""}
        {page.title || "Untitled"}
      </strong>
      {page.path.length > 0 && <small>{page.path.join(" / ")}</small>}
    </a>
  );
}

// A page with no editor has no save of its own to report, so it says whether it can reach the server. "Synced" stays
// reserved for an edit that's in the database.
export function ConnectionStatus() {
  const reachable = useServerReachable();
  return (
    <span className={reachable ? "sync-status sync-connection" : "sync-status sync-connection sync-offline"} role="status">
      {reachable ? "Connected" : "Offline"}
    </span>
  );
}

function ToggleBar({ title, onToggleSidebar }: { title: string; onToggleSidebar: () => void }) {
  return (
    <header className="page-bar">
      <button type="button" className="sidebar-toggle" aria-label="Toggle page list" onClick={onToggleSidebar}>
        ☰
      </button>
      <span className="page-bar-title">{title}</span>
      <ConnectionStatus />
    </header>
  );
}

interface HomeViewProps {
  home: Home | null;
  onOpenPage: (id: string) => void;
  onCreate: () => void;
  onCreateDatabase: () => void;
  onToggleSidebar: () => void;
  onError: (message: string) => void;
  onNotice: (message: string, undo?: () => void) => void;
}

const pad = (n: number) => String(n).padStart(2, "0");
const localToday = () => {
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

function TaskRow({ item, onOpenPage, onTick }: { item: TodayItem; onOpenPage: (id: string) => void; onTick: (item: TodayItem) => void }) {
  const overdue = item.due !== null && item.due < localToday();
  return (
    <li className="today-row">
      {item.tick && <button type="button" className="row-tick" aria-label={`Mark ${item.title || "Untitled"} done`} onClick={() => onTick(item)} />}
      <a
        href={`/p/${item.id}`}
        onClick={(event) => {
          event.preventDefault();
          onOpenPage(item.id);
        }}
      >
        {item.icon ? `${item.icon} ` : ""}
        {item.title || "Untitled"}
      </a>
      {item.due && <span className={overdue ? "today-due overdue" : "today-due"}>{formatDay(item.due)}</span>}
      {item.status && (
        <span className="tag" data-color={item.statusColor ?? "default"}>
          {item.status}
        </span>
      )}
    </li>
  );
}

export function HomeView({ home, onOpenPage, onCreate, onCreateDatabase, onToggleSidebar, onError, onNotice }: HomeViewProps) {
  const [today, setToday] = useState<Today | null>(null);
  const [draft, setDraft] = useState("");

  const load = useCallback(() => {
    api.today().then(setToday, (error: Error) => {
      // With no signal, Today just shows less. That isn't an error worth saying.
      if (navigator.onLine) onError(`Couldn't load today: ${error.message}`);
    });
  }, [onError]);

  useEffect(() => {
    load();
    // Another device's changes show up here on this timer too. A missed look isn't worth a message, since the next one follows.
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") api.today().then(setToday, () => undefined);
    }, TODAY_REFRESH_MS);
    const stopOnReturn = onReturn(load);
    return () => {
      clearInterval(timer);
      stopOnReturn();
    };
  }, [load]);

  const quickAdd = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    api.capture({ text }).then(
      () => {
        onNotice("Added to your inbox");
        load();
      },
      (error: Error) => {
        // Something typed since then stays, and the failed text isn't lost: it goes back if the box is still empty.
        setDraft((current) => (current === "" ? text : current));
        onError(`Couldn't add “${text}”: ${error.message}`);
      },
    );
  };

  const tick = (item: TodayItem) => {
    if (!item.tick) return;
    const { propertyId, value } = item.tick;
    setToday((current) => current && { ...current, focus: current.focus.filter((other) => other.id !== item.id), due: current.due.filter((other) => other.id !== item.id) });
    api.completeRow(item.id, propertyId, value).then(
      ({ undo }) => {
        load();
        onNotice(`Done: ${item.title || "Untitled"}`, () => {
          api.undoComplete(item.id, undo).then(load, (error: Error) => onError(`Couldn't undo that: ${error.message}`));
        });
      },
      (error: Error) => {
        load();
        onError(`Couldn't tick that off: ${error.message}`);
      },
    );
  };

  const dateLine = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });

  return (
    <main className="page">
      <ToggleBar title="Today" onToggleSidebar={onToggleSidebar} />
      <div className="page-content">
        <h1 className="home-title">Today</h1>
        <p className="today-date">{dateLine}</p>
        <form className="today-add" onSubmit={quickAdd}>
          <input type="text" aria-label="Add to your inbox" placeholder="Add to your inbox: a thought, a task or a link" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <button type="submit" className="primary" disabled={!draft.trim()}>
            Add
          </button>
        </form>
        {today?.inbox && today.inbox.count > 0 && (
          <p className="today-inbox">
            <a
              href={`/p/${today.inbox.databaseId}`}
              onClick={(event) => {
                event.preventDefault();
                onOpenPage(today.inbox!.databaseId);
              }}
            >
              {today.inbox.count} in your inbox
            </a>
          </p>
        )}
        {today && (
          <>
            <section className="home-section" aria-label="Focus">
              <h2>Focus</h2>
              {today.focus.length === 0 ? (
                <p className="home-empty">Nothing here yet. Set a task's Status to Next or Doing and it shows up here.</p>
              ) : (
                <ul className="today-list">
                  {today.focus.map((item) => (
                    <TaskRow key={item.id} item={item} onOpenPage={onOpenPage} onTick={tick} />
                  ))}
                </ul>
              )}
            </section>
            {today.due.length > 0 && (
              <section className="home-section" aria-label="Due soon">
                <h2>Due soon</h2>
                <ul className="today-list">
                  {today.due.map((item) => (
                    <TaskRow key={item.id} item={item} onOpenPage={onOpenPage} onTick={tick} />
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
        {home && (
          <>
            <section className="home-section" aria-label="Favorites">
              <h2>Favorites</h2>
              {home.favorites.length === 0 ? (
                <p className="home-empty">Pages you star show up here. The star is at the top right of every page.</p>
              ) : (
                <div className="home-grid">
                  {home.favorites.map((page) => (
                    <PageCard key={page.id} page={page} onOpenPage={onOpenPage} />
                  ))}
                </div>
              )}
            </section>
            <section className="home-section" aria-label="Recent">
              <h2>Recent</h2>
              {home.recent.length === 0 ? (
                <p className="home-empty">Pages you open show up here.</p>
              ) : (
                <div className="home-grid">
                  {home.recent.map((page) => (
                    <PageCard key={page.id} page={page} onOpenPage={onOpenPage} />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
        <div className="home-actions">
          <button type="button" className="secondary" onClick={onCreate}>
            New page
          </button>
          <button type="button" className="secondary" onClick={onCreateDatabase}>
            New database
          </button>
        </div>
      </div>
    </main>
  );
}

interface TrashViewProps {
  onRestored: () => void;
  onError: (message: string) => void;
  onToggleSidebar: () => void;
}

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const EMPTY_PHRASE = "empty trash";

function EmptyTrashDialog({ items, onDone, onClose }: { items: TrashItem[]; onDone: (error?: string) => void; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const pages = items.reduce((total, item) => total + item.count, 0);
  const matches = typed.trim().toLowerCase() === EMPTY_PHRASE;
  return (
    <Modal label="Empty the trash" className="dialog-panel" onClose={onClose}>
      <h2>Empty the trash</h2>
      <p className="dialog-note">
        This permanently deletes {pages.toLocaleString()} {pages === 1 ? "page" : "pages"} and every saved version of them. There's no undo, and the only way back would be a backup.
      </p>
      <form
        className="menu-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!matches || busy) return;
          setBusy(true);
          api.emptyTrash(EMPTY_PHRASE).then(() => onDone(), (error: Error) => onDone(error.message));
        }}
      >
        <label>
          Type “{EMPTY_PHRASE}” to confirm
          <input autoFocus type="text" autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />
        </label>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="danger" disabled={!matches || busy}>
            Delete forever
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function TrashView({ onRestored, onError, onToggleSidebar }: TrashViewProps) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [query, setQuery] = useState("");
  const [emptying, setEmptying] = useState(false);

  const load = () =>
    api.trash().then(setItems, (error: Error) => onError(`Couldn't load the trash: ${error.message}`));

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items?.filter((item: Page) => (item.title || "Untitled").toLowerCase().includes(q)) ?? null;
  }, [items, query]);

  const restore = (id: string) => {
    api.restorePage(id).then(
      () => {
        // Restoring a parent also brings back its children, so the list has to be re-read.
        onRestored();
        void load();
      },
      (error: Error) => onError(`Couldn't restore that page: ${error.message}`),
    );
  };

  return (
    <main className="page">
      <ToggleBar title="Trash" onToggleSidebar={onToggleSidebar} />
      <div className="page-content">
        <h1 className="home-title">Trash</h1>
        <p className="trash-note">Nothing here is deleted. Restoring a page brings back everything that was trashed with it.</p>
        <div className="trash-tools">
          <input className="trash-search" type="search" placeholder="Search the trash" aria-label="Search the trash" value={query} onChange={(event) => setQuery(event.target.value)} />
          {items !== null && items.length > 0 && (
            <button type="button" className="secondary trash-empty" onClick={() => setEmptying(true)}>
              Empty trash
            </button>
          )}
        </div>
        {items !== null && items.length === 0 && <p className="home-empty">Trash is empty.</p>}
        {items !== null && items.length > 0 && shown?.length === 0 && <p className="home-empty">No matches.</p>}
        <ul className="trash-page-list">
          {shown?.map((item) => (
            <li key={item.id}>
              <div>
                <strong>
                  {item.icon ? `${item.icon} ` : ""}
                  {item.title || "Untitled"}
                </strong>
                <small>
                  {item.count > 1 ? `${item.count.toLocaleString()} pages · ` : ""}
                  {item.path.length > 0 ? `from ${item.path.join(" / ")} · ` : ""}
                  {item.trashed_at ? when.format(item.trashed_at) : ""}
                </small>
              </div>
              <button type="button" className="secondary" aria-label={`Restore ${item.title || "Untitled"}`} onClick={() => restore(item.id)}>
                Restore
              </button>
            </li>
          ))}
        </ul>
      </div>
      {emptying && items && (
        <EmptyTrashDialog
          items={items}
          onClose={() => setEmptying(false)}
          onDone={(error) => {
            setEmptying(false);
            if (error) onError(`Couldn't empty the trash: ${error}`);
            onRestored();
            void load();
          }}
        />
      )}
    </main>
  );
}
