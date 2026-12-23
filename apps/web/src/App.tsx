import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { ApiError, api, type Home, type OpenedPage, type Page, type PagePatch, type Session, type SidebarSection } from "./api";
import { pageDirectory } from "./blocks";
import { onReturn, useBuildStale, watchBuild } from "./build";
import { PHONE_QUERY, useIsPhone } from "./database/cells";
import { titleDrafts } from "./drafts";
import { HomeView, TrashView } from "./Home";
import { TemplateDialog } from "./PageMenu";
import { PageView } from "./PageView";
import { QuickCapture, QuickFind, ShortcutHelp } from "./QuickFind";
import { SettingsView } from "./Settings";
import { Sidebar, type DropZone } from "./Sidebar";
import { UpdateBanner } from "./SettingsApp";
import { Welcome } from "./Welcome";

const pageIdFromPath = () => /^\/p\/([\w-]+)/.exec(location.pathname)?.[1] ?? null;
const isTrashPath = () => location.pathname === "/trash";
const isSettingsPath = () => location.pathname === "/settings";
const NOTICE_MS = 6000;
const COLLAPSED_KEY = "homebase.sidebarCollapsed";
const TREE_REFRESH_MS = 30_000;

// What's still on its way to the server beats what the server last said.
const withDraft = <T extends Page>(page: T): T => {
  const title = titleDrafts.title(page.id);
  return title === undefined ? page : { ...page, title };
};

// Sent again later, because the problem may be the connection and not the edit. A page that's gone can't take it.
const worthRetrying = (failure: unknown) => !(failure instanceof ApiError) || (failure.status !== 400 && failure.status !== 404);

function loadCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const stale = useBuildStale();

  useEffect(() => {
    api.session().then(setSession, () => setLoadFailed(true));
    return watchBuild();
  }, []);

  useEffect(() => {
    const root = document.getElementById("root");
    if (root) root.inert = stale;
  }, [stale]);

  if (stale) return <ReloadGuard />;
  if (loadFailed) return <p className="center-message">Couldn't reach the server. Check your connection and reload. Homebase opens with no signal once it's been opened here before.</p>;
  if (!session) return null;
  if (!session.signedIn) {
    return <AuthScreen
        setup={session.needsSetup}
        passwordOnly={session.passwordOnly === true}
        onDone={() => {
          setSession({ ...session, needsSetup: false, signedIn: true });
          // The offline copy of this answer still says signed out until something asks again.
          void api.session().catch(() => undefined);
        }}
      />;
  }
  return <WelcomeOrWorkspace local={session.local === true} onSignedOut={() => setSession({ ...session, needsSetup: false, signedIn: false })} />;
}

// A new workspace first asks whether to start fresh or import. With no answer from the server (no signal), it goes
// straight to the workspace, which works offline.
function WelcomeOrWorkspace({ local, onSignedOut }: { local: boolean; onSignedOut: () => void }) {
  const [welcome, setWelcome] = useState<boolean | null>(null);
  useEffect(() => {
    api.welcome().then((state) => setWelcome(state.show), () => setWelcome(false));
  }, []);
  if (welcome === null) return null;
  if (welcome) {
    return (
      <Welcome
        local={local}
        onDone={(starterId) => {
          if (starterId) history.replaceState(null, "", `/p/${starterId}`);
          setWelcome(false);
        }}
      />
    );
  }
  // The desktop app's own window can't sign out: it never signed in.
  return <Workspace onSignedOut={local ? null : onSignedOut} />;
}

// Everything else is out of reach behind this, because this tab's editor can't safely open what the new build writes.
function ReloadGuard() {
  return createPortal(
    <div className="dialog-scrim reload-guard" role="alertdialog" aria-modal="true" aria-label="Homebase was updated">
      <div className="dialog-panel">
        <h2>Homebase was updated</h2>
        <p>Reload to keep editing. Anything you typed here is safe and comes back with the page.</p>
        <button type="button" className="primary" autoFocus onClick={() => location.reload()}>
          Reload
        </button>
      </div>
    </div>,
    document.body,
  );
}

function AuthScreen({ setup, passwordOnly, onDone }: { setup: boolean; passwordOnly: boolean; onDone: () => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    (setup ? api.setup(email, password) : api.login(passwordOnly ? "" : email, password)).then(onDone, (failure: Error) => {
      setError(failure.message);
      setBusy(false);
    });
  };

  return (
    <main className="auth">
      <form className="auth-card" onSubmit={submit}>
        <h1>{setup ? "Set up Homebase" : "Sign in"}</h1>
        {setup && <p>This creates the owner account. Passwords need at least 12 characters.</p>}
        {passwordOnly && <p>Use the password set in Homebase's Settings, on the computer it runs on.</p>}
        {!passwordOnly && (
          <label>
            Email
            <input type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
        )}
        <label>
          Password
          <input
            type="password"
            autoComplete={setup ? "new-password" : "current-password"}
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {error && (
          <p className="auth-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="primary" disabled={busy}>
          {setup ? "Create account" : "Sign in"}
        </button>
      </form>
    </main>
  );
}

function Workspace({ onSignedOut }: { onSignedOut: (() => void) | null }) {
  const [pages, setPages] = useState<Page[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [currentId, setCurrentId] = useState(pageIdFromPath);
  const [trashOpen, setTrashOpen] = useState(isTrashPath);
  const [settingsOpen, setSettingsOpen] = useState(isSettingsPath);
  const [sections, setSections] = useState<SidebarSection[]>([]);
  const [sectionsLoaded, setSectionsLoaded] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [choosingTemplate, setChoosingTemplate] = useState(false);
  const [notice, setNotice] = useState<{ message: string; undo?: () => void } | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  const [error, setError] = useState<string | null>(null);
  // Rows and the pages inside them aren't in the tree, so opening one fetches it separately.
  const [opened, setOpened] = useState<OpenedPage | null>(null);
  // Not knowing yet isn't failing. A row takes as long to arrive as the connection does, and it mustn't look missing meanwhile.
  const [openFailure, setOpenFailure] = useState<{ id: string; missing: boolean } | null>(null);
  const [openTry, setOpenTry] = useState(0);
  const [home, setHome] = useState<Home | null>(null);
  const [quickFind, setQuickFind] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const phone = useIsPhone();

  const fail = useCallback(
    (failure: unknown, fallback: string) => {
      // The desktop app's window is never signed out, so a 401 there means the app restarted under it.
      if (failure instanceof ApiError && failure.status === 401) {
        if (onSignedOut) onSignedOut();
        else location.reload();
      }
      else if (!navigator.onLine) setError("You're offline, so this needs a connection.");
      else setError(failure instanceof Error ? `${fallback}: ${failure.message}` : fallback);
    },
    [onSignedOut],
  );

  const refresh = useCallback(() => {
    return api.pages().then(
      (found) => {
        setPages(found.map(withDraft));
        setLoaded(true);
      },
      (failure) => fail(failure, "Couldn't load your pages"),
    );
  }, [fail]);

  const refreshHome = useCallback(() => {
    return api.home().then(setHome, (failure) => fail(failure, "Couldn't load your home page"));
  }, [fail]);

  // One title request per page at a time, always carrying the newest text. Sent side by side, a slow retry of an old
  // title could land after a newer one and replace it.
  const sendingTitles = useRef(new Set<string>());
  const sendTitle = useCallback(
    (id: string) => {
      const title = titleDrafts.title(id);
      if (title === undefined || sendingTitles.current.has(id)) return;
      sendingTitles.current.add(id);
      api.updatePage(id, { title }).then(
        () => {
          sendingTitles.current.delete(id);
          titleDrafts.settle(id, title);
          sendTitle(id);
        },
        (failure) => {
          sendingTitles.current.delete(id);
          if (worthRetrying(failure)) {
            titleDrafts.fail(id);
            if (failure instanceof ApiError && failure.status === 401) fail(failure, "Couldn't save that change");
            return;
          }
          titleDrafts.settle(id, title);
          fail(failure, "Couldn't save that change");
          sendTitle(id);
        },
      );
    },
    [fail],
  );

  const flushTitles = useCallback(() => {
    for (const id of titleDrafts.all()) sendTitle(id);
  }, [sendTitle]);

  const showNotice = useCallback((message: string, undo?: () => void) => setNotice({ message, undo }), []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const saveSections = useCallback(
    (next: SidebarSection[]) => {
      setSections(next);
      api.saveSidebar(next).catch((failure) => fail(failure, "Couldn't save your sections"));
    },
    [fail],
  );

  useEffect(() => {
    void refresh();
    void refreshHome();
    flushTitles();
    api.sidebar().then(
      (saved) => {
        setSections(saved);
        setSectionsLoaded(true);
      },
      () => undefined,
    );
    const onPop = () => {
      setOpenFailure(null);
      setCurrentId(pageIdFromPath());
      setTrashOpen(isTrashPath());
      setSettingsOpen(isSettingsPath());
    };
    // Another device's changes show up here, and anything that couldn't be sent gets another try.
    const catchUp = () => {
      if (document.visibilityState !== "visible") return;
      flushTitles();
      void refresh();
    };
    const timer = setInterval(catchUp, TREE_REFRESH_MS);
    const stopOnReturn = onReturn(catchUp);
    window.addEventListener("popstate", onPop);
    window.addEventListener("online", catchUp);
    return () => {
      clearInterval(timer);
      stopOnReturn();
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("online", catchUp);
    };
  }, [refresh, refreshHome, flushTitles]);

  const openPage = useCallback((id: string | null) => {
    history.pushState(null, "", id ? `/p/${id}` : "/");
    setOpenFailure(null);
    setCurrentId(id);
    setTrashOpen(false);
    setSettingsOpen(false);
    setSidebarOpen(false);
  }, []);

  const openTrash = useCallback(() => {
    history.pushState(null, "", "/trash");
    setCurrentId(null);
    setTrashOpen(true);
    setSettingsOpen(false);
    setSidebarOpen(false);
  }, []);

  const openSettings = useCallback(() => {
    history.pushState(null, "", "/settings");
    setCurrentId(null);
    setTrashOpen(false);
    setSettingsOpen(true);
    setSidebarOpen(false);
  }, []);

  const place = settingsOpen ? "settings" : trashOpen ? "trash" : currentId ? "page" : "home";

  useEffect(() => {
    pageDirectory.open = openPage;
    pageDirectory.onError = setError;
    pageDirectory.update(pages);
  }, [pages, openPage]);

  const byId = useMemo(() => new Map(pages.map((page) => [page.id, page])), [pages]);
  const fromTree = currentId ? byId.get(currentId) : undefined;
  const current = fromTree ?? (opened?.id === currentId ? opened : undefined);

  useEffect(() => {
    if (!loaded || !currentId || byId.has(currentId) || opened?.id === currentId) return;
    let stale = false;
    api.page(currentId).then(
      (page) => {
        if (stale) return;
        setOpened(withDraft(page));
        setOpenFailure(null);
      },
      (failure) => {
        if (stale) return;
        setOpened(null);
        setOpenFailure({ id: currentId, missing: !worthRetrying(failure) });
      },
    );
    return () => {
      stale = true;
    };
  }, [loaded, currentId, byId, opened, openTry]);

  const ancestors = useMemo(() => {
    let cursor = current?.parent_id ? byId.get(current.parent_id) : undefined;
    // A row's database is in the tree, so its place stays current after a move. Only pages inside a row need the fetched chain.
    if (!fromTree && !cursor && opened?.id === currentId) return opened?.ancestors ?? [];
    const chain: Page[] = [];
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      chain.unshift(cursor);
      cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined;
    }
    return chain;
  }, [current, byId, fromTree, opened, currentId]);

  useEffect(() => {
    const label = current ? current.title || "Untitled" : trashOpen ? "Trash" : settingsOpen ? "Settings" : null;
    document.title = label ? `${label} · Homebase` : "Homebase";
  }, [current, trashOpen, settingsOpen]);

  // Reaching this keeps Recent up to date. Losing one to a bad connection doesn't matter.
  const visitedId = current?.id;
  useEffect(() => {
    if (visitedId) api.visit(visitedId).catch(() => undefined);
  }, [visitedId]);

  useEffect(() => {
    if (place === "home" || quickFind) void refreshHome();
  }, [place, quickFind, refreshHome]);

  const createPage = useCallback(
    async (parentId: string | null) => {
      const page = await api.createPage({ parent_id: parentId });
      if (!page.database_id) setPages((previous) => [...previous, page]);
      return page.id;
    },
    [],
  );

  const createDatabase = useCallback(async (parentId: string | null) => {
    const info = await api.createDatabase({ parent_id: parentId });
    setPages((previous) => [...previous, info.database]);
    return info;
  }, []);

  const createAndOpen = useCallback(
    (parentId: string | null) => {
      createPage(parentId).then(openPage, (failure) => fail(failure, "Couldn't create the page"));
    },
    [createPage, openPage, fail],
  );

  const createDatabaseAndOpen = () => createDatabase(null).then((info) => openPage(info.database.id), (failure) => fail(failure, "Couldn't create the database"));

  const toggleSidebar = useCallback(() => {
    if (window.matchMedia(PHONE_QUERY).matches) {
      setSidebarOpen((open) => !open);
      return;
    }
    setCollapsed((previous) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, previous ? "0" : "1");
      } catch {
        // Only a convenience: without it, the list is showing next visit.
      }
      return !previous;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      // event.code, because Option changes what event.key reports on a Mac.
      if (event.code === "KeyK" && !event.altKey && !event.shiftKey) setQuickFind((open) => !open);
      else if (event.code === "KeyE" && event.shiftKey && !event.altKey) setCapturing((open) => !open);
      else if (event.code === "Backslash") toggleSidebar();
      else if (event.code === "KeyN" && event.altKey) createAndOpen(null);
      else if (event.code === "Slash") setShortcuts((open) => !open);
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar, createAndOpen]);

  const refreshOpened = useCallback(() => {
    void refresh();
    const id = pageIdFromPath();
    if (id) api.page(id).then((page) => setOpened(withDraft(page)), () => undefined);
  }, [refresh]);

  // A row isn't in the tree, so the tree's refresh doesn't cover it.
  useEffect(() => {
    if (!opened) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && opened.id === pageIdFromPath()) refreshOpened();
    }, TREE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [opened, refreshOpened]);

  const patchPage = useCallback(
    (id: string, patch: PagePatch) => {
      if (patch.title !== undefined) titleDrafts.set(id, patch.title);
      setPages((previous) => previous.map((page) => (page.id === id ? { ...page, ...patch } : page)));
      setOpened((previous) => (previous?.id === id ? { ...previous, ...patch } : previous));
      setHome((previous) => {
        if (!previous) return previous;
        const update = <T extends Page>(list: T[]) => list.map((page) => (page.id === id ? { ...page, ...patch } : page));
        return { favorites: update(previous.favorites), recent: update(previous.recent) };
      });
      const { title, ...rest } = patch;
      if (title !== undefined) sendTitle(id);
      if (Object.keys(rest).length === 0) return;
      api.updatePage(id, rest).catch((failure) => {
        fail(failure, "Couldn't save that change");
        void refresh();
      });
    },
    [fail, refresh, sendTitle],
  );

  const trashPage = (id: string) => {
    api.trashPage(id).then(
      () => {
        void refresh();
        void refreshHome();
        // A row's home is its database, so trashing one goes back there.
        if (id === currentId && current?.database_id) openPage(current.database_id);
        else if (id === currentId || ancestorsInclude(byId, currentId, id)) openPage(null);
      },
      (failure) => fail(failure, "Couldn't move that page to trash"),
    );
  };

  const toggleFavorite = (page: Page) => {
    const favorite = !home?.favorites.some((item) => item.id === page.id);
    setHome((previous) => {
      if (!previous) return previous;
      const path = ancestors.map((ancestor) => ancestor.title || "Untitled");
      return { ...previous, favorites: favorite ? [...previous.favorites, { ...page, path }] : previous.favorites.filter((item) => item.id !== page.id) };
    });
    api.setFavorite(page.id, favorite).then(refreshHome, (failure) => {
      fail(failure, "Couldn't change that favorite");
      void refreshHome();
    });
  };

  const duplicatePage = (id: string) => {
    api.duplicatePage(id).then(
      (copy) => {
        void refresh();
        openPage(copy.id);
      },
      (failure) => fail(failure, "Couldn't duplicate that page"),
    );
  };

  const movePage = (id: string, targetId: string | null, zone: DropZone) => {
    const positions = (parent: string | null) =>
      pages.filter((page) => page.parent_id === parent && page.id !== id).sort((a, b) => a.position - b.position);
    if (targetId === null || zone === "inside") {
      const siblings = positions(targetId);
      patchPage(id, { parent_id: targetId, position: (siblings.at(-1)?.position ?? 0) + 1 });
      return;
    }
    const target = byId.get(targetId);
    if (!target) return;
    const siblings = positions(target.parent_id);
    const index = siblings.findIndex((page) => page.id === targetId);
    const neighbor = siblings[zone === "before" ? index - 1 : index + 1];
    const position = neighbor ? (neighbor.position + target.position) / 2 : target.position + (zone === "before" ? -1 : 1);
    patchPage(id, { parent_id: target.parent_id, position });
  };

  const ancestorIds = useMemo(() => ancestors.map((ancestor) => ancestor.id), [ancestors]);

  const signOut = onSignedOut
    ? () => {
        api.logout().then(() => {
          // The pages stored for editing stay, because they can hold edits that haven't reached the server yet.
          navigator.serviceWorker?.controller?.postMessage("signed-out");
          onSignedOut();
        }, (failure) => fail(failure, "Couldn't sign out"));
      }
    : undefined;

  return (
    <div className={collapsed && !phone ? "workspace collapsed" : "workspace"}>
      <Sidebar
        pages={pages}
        favorites={home?.favorites ?? []}
        currentId={currentId}
        ancestorIds={ancestorIds}
        sections={sections}
        place={place}
        open={sidebarOpen}
        onOpenHome={() => openPage(null)}
        onOpenTrash={openTrash}
        onOpenSettings={openSettings}
        onCapture={() => setCapturing(true)}
        onFromTemplate={() => setChoosingTemplate(true)}
        onOpenPage={openPage}
        onCreate={createAndOpen}
        onCreateDatabase={() => void createDatabaseAndOpen()}
        onTrash={trashPage}
        onMove={movePage}
        onCollapse={toggleSidebar}
        onShowShortcuts={() => setShortcuts(true)}
        onSignOut={signOut}
      />
      {sidebarOpen && <div className="sidebar-scrim" onClick={() => setSidebarOpen(false)} />}
      <UpdateBanner />
      {place === "settings" ? (
        <SettingsView pages={pages} sections={sectionsLoaded ? sections : null} onSaveSections={saveSections} onError={setError} onToggleSidebar={toggleSidebar} />
      ) : place === "trash" ? (
        <TrashView
          onRestored={() => {
            void refresh();
            void refreshHome();
          }}
          onError={setError}
          onToggleSidebar={toggleSidebar}
        />
      ) : current ? (
        <PageView
          key={current.id}
          page={current}
          pages={pages}
          ancestors={ancestors}
          favorite={home?.favorites.some((item) => item.id === current.id) ?? false}
          onPatch={patchPage}
          onOpenPage={openPage}
          onCreateChild={createPage}
          onCreateDatabase={createDatabase}
          onToggleFavorite={toggleFavorite}
          onDuplicate={duplicatePage}
          onMove={(id, targetId) => movePage(id, targetId, "inside")}
          onTrash={trashPage}
          onError={setError}
          onToggleSidebar={toggleSidebar}
          onRefreshPage={refreshOpened}
        />
      ) : currentId ? (
        <main className="page empty-state">
          <button type="button" className="sidebar-toggle" aria-label="Toggle page list" onClick={toggleSidebar}>
            ☰
          </button>
          {loaded && openFailure?.id !== currentId && <p className="page-opening">Opening…</p>}
          {openFailure?.id === currentId && (
            <div>
              <h1>{openFailure.missing ? "This page isn't available" : "Couldn't open this page"}</h1>
              {!openFailure.missing && <p>Homebase couldn't be reached. Check your connection and try again.</p>}
              <div className="open-failure-actions">
                {!openFailure.missing && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => {
                      setOpenFailure(null);
                      setOpenTry((tries) => tries + 1);
                    }}
                  >
                    Try again
                  </button>
                )}
                <button type="button" className={openFailure.missing ? "primary" : "secondary"} onClick={() => openPage(null)}>
                  Go home
                </button>
              </div>
            </div>
          )}
        </main>
      ) : (
        <HomeView home={home} onOpenPage={openPage} onCreate={() => createAndOpen(null)} onCreateDatabase={() => void createDatabaseAndOpen()} onToggleSidebar={toggleSidebar} onError={setError} onNotice={showNotice} />
      )}
      {quickFind && <QuickFind recent={home?.recent ?? []} onOpenPage={openPage} onClose={() => setQuickFind(false)} />}
      {shortcuts && <ShortcutHelp onClose={() => setShortcuts(false)} />}
      {capturing && <QuickCapture onClose={() => setCapturing(false)} onSaved={() => showNotice("Added to your inbox")} onError={setError} />}
      {choosingTemplate && (
        <TemplateDialog
          title="New page from a template"
          onClose={() => setChoosingTemplate(false)}
          onError={setError}
          onChoose={(templateId) => {
            setChoosingTemplate(false);
            api.newFromTemplate(templateId, { parentId: null }).then(
              (page) => {
                void refresh();
                openPage(page.id);
              },
              (failure) => fail(failure, "Couldn't use that template"),
            );
          }}
        />
      )}
      {notice && (
        <div className="toast toast-notice" role="status">
          <span>{notice.message}</span>
          {notice.undo && (
            <button
              type="button"
              className="toast-action"
              onClick={() => {
                notice.undo?.();
                setNotice(null);
              }}
            >
              Undo
            </button>
          )}
          <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)}>
            ×
          </button>
        </div>
      )}
      {error && (
        <div className="toast" role="alert">
          <span>{error}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setError(null)}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}

function ancestorsInclude(byId: Map<string, Page>, startId: string | null, ancestorId: string): boolean {
  let cursor = startId ? byId.get(startId) : undefined;
  while (cursor?.parent_id) {
    if (cursor.parent_id === ancestorId) return true;
    cursor = byId.get(cursor.parent_id);
  }
  return false;
}
