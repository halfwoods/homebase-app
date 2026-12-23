import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, type DatabaseInfo, type Page, type PagePatch, type Revision, type RevisionPreview, type RowUse } from "./api";
import { DatabaseView } from "./database/DatabaseView";
import { RowProperties } from "./database/RowProperties";
import { Popover } from "./database/cells";
import { useTitleUnsaved } from "./drafts";
import { Editor, type EditorHandle, type SyncStatus } from "./Editor";
import { ConnectionStatus } from "./Home";
import { ChooseDatabaseDialog, CoverPicker, IconPicker, MoveDialog, TemplateDialog } from "./PageMenu";
import { Modal } from "./QuickFind";

interface PageViewProps {
  page: Page;
  pages: Page[];
  ancestors: { id: string; title: string }[];
  favorite: boolean;
  onPatch: (id: string, patch: PagePatch) => void;
  onOpenPage: (id: string) => void;
  onCreateChild: (parentId: string) => Promise<string>;
  onCreateDatabase: (parentId: string) => Promise<DatabaseInfo>;
  onToggleFavorite: (page: Page) => void;
  onDuplicate: (id: string) => void;
  onMove: (id: string, targetId: string | null) => void;
  onTrash: (id: string) => void;
  onError: (message: string) => void;
  onToggleSidebar: () => void;
  onRefreshPage: () => void;
}

const STATUS_LABEL: Record<SyncStatus, string> = {
  connecting: "Connecting",
  offline: "Offline, edits kept on this device",
  saving: "Saving",
  saved: "Synced",
  unsaved: "Not saved yet, still trying. Keep this tab open.",
};

type Open = { kind: "menu" | "icon" | "cover" | "move" | "moveRow" | "toRow" | "template"; anchor: HTMLElement };

function Cover({ cover }: { cover: string }) {
  if (cover.startsWith("gradient:")) return <div className={`page-cover-art cover-gradient-${cover.slice("gradient:".length)}`} />;
  return <img className="page-cover-art" src={cover} alt="" />;
}

export function PageView({ page, pages, ancestors, favorite, onPatch, onOpenPage, onCreateChild, onCreateDatabase, onToggleFavorite, onDuplicate, onMove, onTrash, onError, onToggleSidebar, onRefreshPage }: PageViewProps) {
  const [title, setTitle] = useState(page.title);
  const [status, setStatus] = useState<SyncStatus>("connecting");
  const [focusRequest, setFocusRequest] = useState(0);
  const [backlinks, setBacklinks] = useState<{ id: string; title: string }[]>([]);
  const [revisions, setRevisions] = useState<Revision[] | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [refs, setRefs] = useState<string[] | null>(null);
  const [restored, setRestored] = useState(0);
  const [previewing, setPreviewing] = useState<{ revision: Revision; preview: RevisionPreview } | null>(null);
  const [usedIn, setUsedIn] = useState<RowUse[]>([]);
  const titleUnsaved = useTitleUnsaved(page.id);
  const titleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const titleInput = useRef<HTMLTextAreaElement>(null);
  const editorHandle = useRef<EditorHandle | null>(null);

  useEffect(() => {
    let current = true;
    api.backlinks(page.id).then((found) => current && setBacklinks(found), () => current && setBacklinks([]));
    if (page.database_id) api.usedIn(page.id).then((found) => current && setUsedIn(found), () => current && setUsedIn([]));
    else setUsedIn([]);
    return () => {
      current = false;
    };
    // Each page gets a view of its own (its key in App), so the title and history start out right. Setting the title
    // again here would wipe a letter typed as soon as the page opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page.id]);

  // A rename from another device shows up here, except while typing in this one, which wins.
  useEffect(() => {
    if (document.activeElement !== titleInput.current) setTitle(page.title);
  }, [page.title]);

  useLayoutEffect(() => {
    const input = titleInput.current;
    if (!input) return;
    const fit = () => {
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    };
    fit();
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      // Only a change of width can rewrap the text, and reacting to height would feed back into itself.
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      fit();
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [title]);

  const changeTitle = (value: string) => {
    // A title stays one paragraph, even when pasted text brings line breaks with it.
    const single = value.replace(/\s*[\r\n]+\s*/g, " ");
    setTitle(single);
    clearTimeout(titleTimer.current);
    titleTimer.current = setTimeout(() => onPatch(page.id, { title: single }), 300);
  };

  const flushTitle = () => {
    clearTimeout(titleTimer.current);
    if (title !== page.title) onPatch(page.id, { title });
  };

  const addRef = (id: string) => {
    setRefs((previous) => (previous ? [...previous, id] : previous));
    return id;
  };
  const createSubpage = useCallback(() => onCreateChild(page.id).then(addRef), [onCreateChild, page.id]);
  const createDatabase = useCallback(() => onCreateDatabase(page.id).then((info) => {
    addRef(info.database.id);
    return info;
  }), [onCreateDatabase, page.id]);
  const databaseId = page.is_database ? page.id : page.linked_database_id;

  const unlisted = useMemo(() => {
    if (!refs) return [];
    const listed = new Set(refs);
    return pages.filter((candidate) => candidate.parent_id === page.id && !listed.has(candidate.id)).sort((a, b) => a.position - b.position);
  }, [pages, page.id, refs]);

  const toggleHistory = () => {
    if (revisions) setRevisions(null);
    else void api.revisions(page.id).then(setRevisions);
  };

  const restore = (revision: Revision) => {
    api.restoreRevision(page.id, revision.id).then(
      () => {
        onRefreshPage();
        setRestored((count) => count + 1);
        return api.revisions(page.id).then(setRevisions);
      },
      (error: Error) => onError(`Couldn't restore that version: ${error.message}`),
    );
  };

  const openPicker = (kind: "icon" | "cover", anchor: HTMLElement) => setOpen({ kind, anchor });

  const listToTable = () => {
    setOpen(null);
    const list = editorHandle.current?.currentList() ?? null;
    if (!list) {
      onError("Put the cursor in a list first, then choose this again.");
      return;
    }
    // The position in the list counts blocks the server may not have yet.
    if (status !== "saved") {
      onError("This page is still saving. Try again in a moment.");
      return;
    }
    api.listToTable(page.id, list.index, list.expected).then(onRefreshPage, (error: Error) => onError(`Couldn't turn that into a table: ${error.message}`));
  };

  const moveRowTo = (databaseId: string) => {
    setOpen(null);
    api.moveRow(page.id, databaseId).then(onRefreshPage, (error: Error) => onError(`Couldn't move this row: ${error.message}`));
  };

  const turnIntoRow = (databaseId: string) => {
    setOpen(null);
    api.pageToRow(page.id, databaseId).then(onRefreshPage, (error: Error) => onError(`Couldn't turn this into a row: ${error.message}`));
  };

  const copyLink = () => {
    setOpen(null);
    navigator.clipboard.writeText(`${location.origin}/p/${page.id}`).catch(() => onError("Couldn't copy the link"));
  };

  return (
    <main className="page">
      <header className="page-bar">
        <button type="button" className="sidebar-toggle" aria-label="Toggle page list" onClick={onToggleSidebar}>
          ☰
        </button>
        <ol className="breadcrumbs" aria-label="Page location">
          {ancestors.map((ancestor) => (
            <li key={ancestor.id}>
              <a
                href={`/p/${ancestor.id}`}
                onClick={(event) => {
                  event.preventDefault();
                  onOpenPage(ancestor.id);
                }}
              >
                {ancestor.title || "Untitled"}
              </a>
            </li>
          ))}
          <li aria-current="page">{title || "Untitled"}</li>
        </ol>
        {titleUnsaved && (
          <span className="sync-status sync-unsaved" role="status">
            Title not saved yet, still trying
          </span>
        )}
        {databaseId && !titleUnsaved && <ConnectionStatus />}
        {!databaseId && (
          <>
            {!titleUnsaved && (
              <span className={`sync-status sync-${status}`} role="status">
                {STATUS_LABEL[status]}
              </span>
            )}
            <span className="page-bar-outline" />
            <button type="button" className="quiet page-bar-history" aria-expanded={revisions !== null} onClick={toggleHistory}>
              History
            </button>
          </>
        )}
        <button type="button" className="quiet page-bar-icon" aria-pressed={favorite} aria-label={favorite ? "Remove from favorites" : "Add to favorites"} title={favorite ? "Remove from favorites" : "Add to favorites"} onClick={() => onToggleFavorite(page)}>
          {favorite ? "★" : "☆"}
        </button>
        <button type="button" className="quiet page-bar-icon" aria-haspopup="dialog" aria-label="Page options" title="Page options" onClick={(event) => setOpen({ kind: "menu", anchor: event.currentTarget })}>
          ⋯
        </button>
      </header>

      {page.cover && (
        <div className="page-cover">
          <Cover cover={page.cover} />
          <button type="button" className="page-cover-change" onClick={(event) => openPicker("cover", event.currentTarget)}>
            Change cover
          </button>
        </div>
      )}

      <article className={databaseId ? "page-content wide" : "page-content"}>
        {(!page.icon || !page.cover) && (
          <div className="page-add">
            {!page.icon && (
              <button type="button" onClick={(event) => openPicker("icon", event.currentTarget)}>
                Add icon
              </button>
            )}
            {!page.cover && (
              <button type="button" onClick={(event) => openPicker("cover", event.currentTarget)}>
                Add cover
              </button>
            )}
          </div>
        )}
        <div className="page-head">
          {page.icon && (
            <button type="button" className="page-icon" aria-label="Change icon" onClick={(event) => openPicker("icon", event.currentTarget)}>
              {page.icon}
            </button>
          )}
          <textarea
            ref={titleInput}
            className="page-title"
            rows={1}
            aria-label="Page title"
            placeholder="Untitled"
            autoFocus={page.title === ""}
            value={title}
            onChange={(event) => changeTitle(event.target.value)}
            onBlur={flushTitle}
            onKeyDown={(event) => {
              // Enter while composing (Japanese input, say) confirms the text rather than leaving the title.
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                flushTitle();
                if (!databaseId) setFocusRequest((n) => n + 1);
              }
            }}
          />
        </div>
        {unlisted.length > 0 && (
          <nav className="subpages" aria-label="Sub-pages">
            {unlisted.map((child) => (
              <a
                key={child.id}
                className="subpage-chip"
                href={`/p/${child.id}`}
                onClick={(event) => {
                  event.preventDefault();
                  onOpenPage(child.id);
                }}
              >
                {child.icon ? `${child.icon} ` : "↗ "}
                {child.title || "Untitled"}
              </a>
            ))}
          </nav>
        )}
        {databaseId ? (
          <DatabaseView key={databaseId} databaseId={databaseId} onOpenPage={onOpenPage} onError={onError} />
        ) : (
          <>
            {page.database_id && <RowProperties key={`${page.id}:${restored}`} rowId={page.id} databaseId={page.database_id} onOpenPage={onOpenPage} onError={onError} />}
            <Editor pageId={page.id} focusRequest={focusRequest} onStatus={setStatus} onPageRefs={setRefs} onError={onError} onCreateSubpage={createSubpage} onCreateDatabase={createDatabase} handle={editorHandle} />
          </>
        )}

        {usedIn.length > 0 && (
          <section className="backlinks" aria-label="Rows linking here">
            <h2>Used in</h2>
            <ul>
              {usedIn.map((use) => (
                <li key={`${use.id}:${use.column}`}>
                  <a
                    href={`/p/${use.id}`}
                    onClick={(event) => {
                      event.preventDefault();
                      onOpenPage(use.id);
                    }}
                  >
                    {use.title || "Untitled"}
                  </a>{" "}
                  <small>
                    {use.table}, {use.column}
                  </small>
                </li>
              ))}
            </ul>
          </section>
        )}

        {backlinks.length > 0 && (
          <section className="backlinks" aria-label="Pages linking here">
            <h2>Linked from</h2>
            <ul>
              {backlinks.map((link) => (
                <li key={link.id}>
                  <a
                    href={`/p/${link.id}`}
                    onClick={(event) => {
                      event.preventDefault();
                      onOpenPage(link.id);
                    }}
                  >
                    {link.title || "Untitled"}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}
      </article>

      {revisions && (
        <aside className="history" aria-label="Version history">
          <h2>Version history</h2>
          {revisions.length === 0 && <p>No saved versions yet. A version is kept every 10 minutes while you edit.</p>}
          <ul>
            {revisions.map((revision) => (
              <li key={revision.id}>
                <time dateTime={new Date(revision.created_at).toISOString()}>{new Date(revision.created_at).toLocaleString()}</time>
                <span>
                  <button
                    type="button"
                    onClick={() => {
                      api.revisionPreview(page.id, revision.id).then(
                        (preview) => setPreviewing({ revision, preview }),
                        (error: Error) => onError(`Couldn't show that version: ${error.message}`),
                      );
                    }}
                  >
                    Preview
                  </button>
                  <button type="button" onClick={() => restore(revision)}>
                    Restore
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </aside>
      )}

      {previewing && (
        <Modal label="Preview of an earlier version" className="dialog-panel version-preview" onClose={() => setPreviewing(null)}>
          <h2>{previewing.preview.title || "Untitled"}</h2>
          <p className="dialog-note">As it was on {new Date(previewing.revision.created_at).toLocaleString()}</p>
          {previewing.preview.values.length > 0 && (
            <dl className="version-values">
              {previewing.preview.values.map(({ name, value }) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
          <pre className="version-text">{previewing.preview.text || "Nothing on the page."}</pre>
          <div className="dialog-actions">
            <button type="button" className="secondary" onClick={() => setPreviewing(null)}>
              Close
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => {
                restore(previewing.revision);
                setPreviewing(null);
              }}
            >
              Restore this version
            </button>
          </div>
        </Modal>
      )}

      {open?.kind === "menu" && (
        <Popover anchor={open.anchor} width={220} onClose={() => setOpen(null)}>
          <ul className="menu-list">
            <li>
              <button
                type="button"
                onClick={() => {
                  setOpen(null);
                  onDuplicate(page.id);
                }}
              >
                Duplicate
              </button>
            </li>
            {!page.database_id && (
              <li>
                <button type="button" onClick={() => setOpen({ kind: "move", anchor: open.anchor })}>
                  Move to…
                </button>
              </li>
            )}
            {page.database_id && (
              <li>
                <button type="button" onClick={() => setOpen({ kind: "moveRow", anchor: open.anchor })}>
                  Move to another table…
                </button>
              </li>
            )}
            {!page.database_id && !databaseId && (
              <li>
                <button type="button" onClick={() => setOpen({ kind: "toRow", anchor: open.anchor })}>
                  Turn into a table row…
                </button>
              </li>
            )}
            {!databaseId && (
              <li>
                <button type="button" onClick={listToTable}>
                  Turn this list into a table
                </button>
              </li>
            )}
            <li>
              <button type="button" onClick={() => setOpen({ kind: "template", anchor: open.anchor })}>
                {databaseId ? "New row from a template…" : "Add a page from a template…"}
              </button>
            </li>
            <li>
              <button type="button" onClick={() => setOpen({ kind: "icon", anchor: open.anchor })}>
                {page.icon ? "Change icon" : "Add icon"}
              </button>
            </li>
            <li>
              <button type="button" onClick={() => setOpen({ kind: "cover", anchor: open.anchor })}>
                {page.cover ? "Change cover" : "Add cover"}
              </button>
            </li>
            <li>
              <button type="button" onClick={copyLink}>
                Copy link
              </button>
            </li>
            {!databaseId && (
              <li className="page-menu-history">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(null);
                    toggleHistory();
                  }}
                >
                  Version history
                </button>
              </li>
            )}
            <li>
              <button
                type="button"
                className="menu-danger"
                onClick={() => {
                  setOpen(null);
                  onTrash(page.id);
                }}
              >
                Move to trash
              </button>
            </li>
          </ul>
        </Popover>
      )}
      {open?.kind === "icon" && (
        <Popover anchor={open.anchor} width={320} onClose={() => setOpen(null)}>
          <IconPicker
            onPick={(icon) => {
              setOpen(null);
              onPatch(page.id, { icon });
            }}
          />
        </Popover>
      )}
      {open?.kind === "cover" && (
        <Popover anchor={open.anchor} width={300} onClose={() => setOpen(null)}>
          <CoverPicker
            onError={onError}
            onPick={(cover) => {
              setOpen(null);
              onPatch(page.id, { cover });
            }}
          />
        </Popover>
      )}
      {open?.kind === "template" && (
        <TemplateDialog
          title={databaseId ? "New row from a template" : "Add a page from a template"}
          returnFocus={open.anchor}
          onClose={() => setOpen(null)}
          onError={onError}
          onChoose={(templateId) => {
            setOpen(null);
            api.newFromTemplate(templateId, databaseId ? { databaseId } : { parentId: page.id }).then(
              (created) => {
                onRefreshPage();
                onOpenPage(created.id);
              },
              (error: Error) => onError(`Couldn't use that template: ${error.message}`),
            );
          }}
        />
      )}
      {open?.kind === "moveRow" && (
        <ChooseDatabaseDialog
          title="Move to another table"
          action="Move row"
          pages={pages}
          excludeId={page.database_id}
          planFor={(databaseId) => api.rowMovePlan(page.id, databaseId)}
          returnFocus={open.anchor}
          onChoose={moveRowTo}
          onClose={() => setOpen(null)}
        />
      )}
      {open?.kind === "toRow" && <ChooseDatabaseDialog title="Turn into a row of" action="Turn into a row" pages={pages} returnFocus={open.anchor} onChoose={turnIntoRow} onClose={() => setOpen(null)} />}
      {open?.kind === "move" && (
        <MoveDialog
          page={page}
          pages={pages}
          returnFocus={open.anchor}
          onClose={() => setOpen(null)}
          onMove={(targetId) => {
            setOpen(null);
            onMove(page.id, targetId);
          }}
        />
      )}
    </main>
  );
}
