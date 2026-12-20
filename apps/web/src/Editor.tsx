import { HocuspocusProvider } from "@hocuspocus/provider";
import Collaboration from "@tiptap/extension-collaboration";
import { Details, DetailsContent, DetailsSummary } from "@tiptap/extension-details";
import DragHandle from "@tiptap/extension-drag-handle-react";
import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, useEditor, useEditorState, type Editor as TiptapEditor, type UseEditorOptions } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import StarterKit from "@tiptap/starter-kit";
import { memo, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import { api, type DatabaseInfo, type Page, type UploadedFile, type View } from "./api";
import { Attachment, Bookmark, Callout, Column, Columns, Embed, PageRef, followLink } from "./blocks";
import { BUILD_ID, checkBuild, editorMayOpen } from "./build";
import { editorPending } from "./pending";
import { PageOutline } from "./Outline";
import { Modal } from "./QuickFind";
import { filterSlashItems, type SlashActions, type SlashItem } from "./slash";

export type SyncStatus = "connecting" | "offline" | "saving" | "saved" | "unsaved";

const OFFLINE_AFTER_MS = 3000;

interface EditorProps {
  pageId: string;
  focusRequest: number;
  onPageRefs: (ids: string[]) => void;
  onStatus: (status: SyncStatus) => void;
  onError: (message: string) => void;
  onCreateSubpage: () => Promise<string>;
  onCreateDatabase: () => Promise<DatabaseInfo>;
  handle?: RefObject<EditorHandle | null>;
}

export interface EditorHandle {
  // The cursor's list: which top-level block it is, counted the same way the stored document counts them, and what
  // it looks like now, so the server can tell if an edit from elsewhere has moved something else into that place.
  currentList: () => { index: number; expected: { type: string; items: number; firstItem: string } } | null;
}

const LIST_NODES = new Set(["bulletList", "orderedList", "taskList"]);

interface SyncSession {
  pageId: string;
  doc: Y.Doc;
}

const REFS_DEBOUNCE_MS = 250;

function pageRefsIn(node: Y.XmlFragment | Y.XmlElement, found: string[] = []): string[] {
  if (node instanceof Y.XmlElement && node.nodeName === "pageRef") {
    const target = node.getAttribute("pageId");
    if (typeof target === "string") found.push(target);
  }
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement) pageRefsIn(child, found);
  }
  return found;
}

export function Editor({ pageId, focusRequest, onStatus, onPageRefs, onError, onCreateSubpage, onCreateDatabase, handle }: EditorProps) {
  const [session, setSession] = useState<SyncSession | null>(null);

  useEffect(() => {
    let closed = false;
    let close = () => {};
    onStatus("connecting");
    // Checked before the local copy opens, because an out-of-date editor would delete what it doesn't recognize in it.
    void editorMayOpen().then((allowed) => {
      if (!closed && allowed) close = openPage();
    });

    function openPage() {
      const doc = new Y.Doc();
      const pendingSaves = editorPending();
      // The local copy means edits made while offline survive a browser restart until they sync.
      const local = new IndexeddbPersistence(`homebase-page-${pageId}`, doc);
      const provider = new HocuspocusProvider({
        url: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/hb/collab?build=${encodeURIComponent(BUILD_ID)}`,
        name: pageId,
        document: doc,
      });
      let connected = false;
      // A socket still coming up, or reconnecting after a phone wakes, isn't worth an alarm. Only one that stays down is.
      let settledOffline = false;
      let offlineTimer: ReturnType<typeof setTimeout> | undefined;
      // Only the server's copy is complete, so a half-loaded body can't make every sub-page look unlisted.
      let synced = false;
      let failing = false;
      // True once the server has said everything this tab sent is in its database. "Synced" means that, not just that
      // an edit arrived. Each edit clears it, and only the answer to the newest question counts, so a late answer about
      // earlier edits can't settle later ones.
      let stored = false;
      let asked = 0;
      const report = () => {
        pendingSaves.set(failing || provider.hasUnsyncedChanges || (connected && synced && !stored));
        if (failing) onStatus("unsaved");
        else if (!connected) onStatus(settledOffline ? "offline" : "connecting");
        else if (provider.hasUnsyncedChanges) onStatus("saving");
        else onStatus(!synced ? "connecting" : stored ? "saved" : "saving");
      };
      const expectConnection = () => {
        clearTimeout(offlineTimer);
        settledOffline = false;
        offlineTimer = setTimeout(() => {
          settledOffline = true;
          report();
        }, OFFLINE_AFTER_MS);
      };
      expectConnection();
      const askIfStored = () => {
        if (!connected || provider.hasUnsyncedChanges) return;
        stored = false;
        asked += 1;
        provider.sendStateless(JSON.stringify({ type: "saved?", seq: asked }));
      };
      provider.on("status", ({ status }: { status: string }) => {
        const wasConnected = connected;
        connected = status === "connected";
        stored = false;
        if (connected) clearTimeout(offlineTimer);
        else if (wasConnected) expectConnection();
        // A refused socket is what a deploy looks like from here.
        if (!connected) void checkBuild();
        report();
      });
      provider.on("unsyncedChanges", () => {
        askIfStored();
        report();
      });
      provider.on("stateless", ({ payload }: { payload: string }) => {
        const notice = JSON.parse(payload) as { type?: string; seq?: number };
        if (notice.type === "save-failed") failing = true;
        else if (notice.type === "save-ok") failing = false;
        else if (notice.type === "saved" && notice.seq === asked) {
          stored = true;
          // The all-clear goes out only to browsers connected at the moment a retry works, so this one may have missed it.
          failing = false;
        }
        report();
      });
      let refsTimer: ReturnType<typeof setTimeout> | undefined;
      const sendRefs = () => onPageRefs(pageRefsIn(doc.getXmlFragment("default")));
      const onDocUpdate = (_update: Uint8Array, origin: unknown) => {
        if (origin !== provider) {
          stored = false;
          report();
        }
        if (!synced) return;
        clearTimeout(refsTimer);
        refsTimer = setTimeout(sendRefs, REFS_DEBOUNCE_MS);
      };
      doc.on("update", onDocUpdate);
      provider.on("synced", () => {
        synced = true;
        sendRefs();
        askIfStored();
        report();
      });
      setSession({ pageId, doc });
      return () => {
        clearTimeout(refsTimer);
        clearTimeout(offlineTimer);
        doc.off("update", onDocUpdate);
        provider.destroy();
        void local.destroy();
        doc.destroy();
        pendingSaves.done();
      };
    }

    return () => {
      closed = true;
      close();
    };
  }, [pageId, onStatus, onPageRefs]);

  if (!session || session.pageId !== pageId) return null;
  return <EditorSurface key={pageId} doc={session.doc} focusRequest={focusRequest} onError={onError} onCreateSubpage={onCreateSubpage} onCreateDatabase={onCreateDatabase} handle={handle} />;
}

interface SurfaceProps {
  doc: Y.Doc;
  focusRequest: number;
  onError: (message: string) => void;
  onCreateSubpage: () => Promise<string>;
  onCreateDatabase: () => Promise<DatabaseInfo>;
  handle?: RefObject<EditorHandle | null>;
}

interface SlashState {
  query: string;
  from: number;
  to: number;
  x: number;
  y: number;
  index: number;
}

interface UrlPrompt {
  label: string;
  onSubmit: (url: string) => void;
}

const SLASH_PATTERN = /(?:^|\s)\/([\w -]*)$/;

// Sync status updates re-render the parent several times a second while editing.
const EditorSurface = memo(EditorSurfaceView);

function EditorSurfaceView({ doc, focusRequest, onError, onCreateSubpage, onCreateDatabase, handle }: SurfaceProps) {
  const [slash, setSlash] = useState<SlashState | null>(null);
  const [urlPrompt, setUrlPrompt] = useState<UrlPrompt | null>(null);
  const [pickingView, setPickingView] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const slashRef = useRef<SlashState | null>(null);
  const dismissedAt = useRef<number | null>(null);
  const editorRef = useRef<TiptapEditor | null>(null);
  slashRef.current = slash;

  const insertUploaded = (file: UploadedFile, at?: number) => {
    const editor = editorRef.current;
    if (!editor) return;
    const content = file.mime.startsWith("image/") && file.mime !== "image/svg+xml"
      ? { type: "image", attrs: { src: file.url, alt: file.name } }
      : { type: "attachment", attrs: { url: file.url, name: file.name, mime: file.mime, size: file.size } };
    if (at === undefined) editor.chain().focus().insertContent(content).run();
    else editor.chain().focus().insertContentAt(at, content).run();
  };

  const uploadAll = (files: File[], at?: number) => {
    for (const file of files) {
      api.upload(file).then(
        (uploaded) => insertUploaded(uploaded, at),
        (error: Error) => onError(`Couldn't upload ${file.name}: ${error.message}`),
      );
    }
  };

  const uploadAllRef = useRef(uploadAll);
  uploadAllRef.current = uploadAll;

  const insertPageRef = (create: () => Promise<{ pageId: string; viewId?: string }>, failure: string) => {
    create().then(
      (attrs) => editorRef.current?.chain().focus().insertContent({ type: "pageRef", attrs }).run(),
      (error: Error) => onError(`${failure}: ${error.message}`),
    );
  };

  const actions: SlashActions = {
    pickFile: (accept) => {
      if (!fileInput.current) return;
      fileInput.current.accept = accept;
      fileInput.current.click();
    },
    askUrl: (label, onSubmit) => setUrlPrompt({ label, onSubmit }),
    createSubpage: () => insertPageRef(() => onCreateSubpage().then((pageId) => ({ pageId })), "Couldn't create the page"),
    pickView: () => setPickingView(true),
    createDatabase: (inline) => insertPageRef(() => onCreateDatabase().then((info) => ({ pageId: info.database.id, ...(inline ? { viewId: info.views[0]!.id } : {}) })), "Couldn't create the database"),
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const runItem = (item: SlashItem, state: SlashState) => {
    const editor = editorRef.current;
    if (!editor) return;
    setSlash(null);
    item.run(editor, { from: state.from, to: state.to }, actionsRef.current);
  };
  const runItemRef = useRef(runItem);
  runItemRef.current = runItem;

  // These options must keep their identity. TipTap re-applies changed options to the view on render,
  // and the sync plugin writes to the document on every view update, so a new array here means an
  // endless write loop: render, write, sync status change, render.
  const [editorOptions] = useState<UseEditorOptions>(() => ({
    extensions: [
      StarterKit.configure({
        undoRedo: false,
        link: { openOnClick: false, autolink: true },
      }),
      Collaboration.configure({ document: doc }),
      Placeholder.configure({ placeholder: "Type / for blocks" }),
      TaskList,
      TaskItem.configure({ nested: true }),
      Image.configure({ allowBase64: false }),
      TableKit.configure({ table: { resizable: true } }),
      Details.configure({ persist: true }),
      DetailsSummary,
      DetailsContent,
      Callout,
      Columns,
      Column,
      PageRef,
      Bookmark,
      Embed,
      Attachment,
    ],
    editorProps: {
      attributes: { class: "editor-body", "aria-label": "Page content" },
      handleClick: (view, _pos, event) => {
        const link = (event.target as HTMLElement).closest("a[href]");
        // Cards are their own links, and dragging across a link to select it isn't a click on it.
        if (!link || link.closest('[contenteditable="false"]') || !view.state.selection.empty) return false;
        followLink(link.getAttribute("href")!, event.metaKey || event.ctrlKey);
        return true;
      },
      handleKeyDown: (_view, event) => {
        const state = slashRef.current;
        if (!state) return false;
        const items = filterSlashItems(state.query);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          if (items.length === 0) return false;
          const delta = event.key === "ArrowDown" ? 1 : -1;
          setSlash({ ...state, index: (state.index + delta + items.length) % items.length });
          return true;
        }
        if (event.key === "Enter" || event.key === "Tab") {
          const item = items[state.index];
          if (!item) return false;
          runItemRef.current(item, state);
          return true;
        }
        if (event.key === "Escape") {
          dismissedAt.current = state.from;
          setSlash(null);
          return true;
        }
        return false;
      },
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        if (files.length === 0) return false;
        uploadAllRef.current(files);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const files = [...(event.dataTransfer?.files ?? [])];
        if (moved || files.length === 0) return false;
        event.preventDefault();
        uploadAllRef.current(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
        return true;
      },
    },
    onTransaction: ({ editor: current }) => {
      const { $from, empty } = current.state.selection;
      const match = empty && !$from.parent.type.spec.code ? SLASH_PATTERN.exec($from.parent.textBetween(0, $from.parentOffset, "\n", "\0")) : null;
      if (!match) {
        dismissedAt.current = null;
        if (slashRef.current) setSlash(null);
        return;
      }
      const query = match[1] ?? "";
      const from = $from.pos - query.length - 1;
      if (dismissedAt.current === from) return;
      const coords = current.view.coordsAtPos($from.pos);
      setSlash((previous) => ({
        query,
        from,
        to: $from.pos,
        x: Math.min(coords.left, window.innerWidth - 296),
        y: coords.bottom + 6,
        index: previous && previous.query === query ? previous.index : 0,
      }));
    },
  }));
  const editor = useEditor(editorOptions);
  editorRef.current = editor;

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      currentList: () => {
        const { $from } = editor.state.selection;
        if ($from.depth === 0 || !LIST_NODES.has($from.node(1).type.name)) return null;
        const list = $from.node(1);
        const first = list.firstChild?.firstChild;
        return { index: $from.index(0), expected: { type: list.type.name, items: list.childCount, firstItem: first?.type.name === "paragraph" ? first.textContent : "" } };
      },
    };
    return () => {
      handle.current = null;
    };
  }, [editor, handle]);

  const formats = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      link: e.isActive("link"),
    }),
  });

  useEffect(() => {
    if (focusRequest === 0) return;
    // The focus command defers to the next frame, which lets fast typing land in the title first.
    editor.view.focus();
    // A page can start with a card, which can't hold a cursor and would be replaced by whatever's typed next.
    if (editor.state.doc.firstChild?.isAtom) editor.commands.insertContentAt(0, { type: "paragraph" });
    editor.commands.setTextSelection(1);
  }, [focusRequest, editor]);

  const askForLink = () => {
    if (formats.link) {
      editor.chain().focus().unsetLink().run();
      return;
    }
    setUrlPrompt({
      label: "Link address",
      onSubmit: (url) => editor.chain().focus().setLink({ href: url }).run(),
    });
  };

  const items = slash ? filterSlashItems(slash.query) : [];

  return (
    <>
      <DragHandle editor={editor}>
        <div className="drag-grip" aria-label="Drag to move block" title="Drag to move">
          ⠿
        </div>
      </DragHandle>
      <BubbleMenu
        editor={editor}
        className="format-bar"
        shouldShow={({ state }) => state.selection instanceof TextSelection && !state.selection.empty && !state.selection.$from.parent.type.spec.code}
      >
        <button type="button" aria-pressed={formats.bold} onClick={() => editor.chain().focus().toggleBold().run()}>
          <b>B</b>
        </button>
        <button type="button" aria-pressed={formats.italic} onClick={() => editor.chain().focus().toggleItalic().run()}>
          <i>I</i>
        </button>
        <button type="button" aria-pressed={formats.underline} onClick={() => editor.chain().focus().toggleUnderline().run()}>
          <u>U</u>
        </button>
        <button type="button" aria-pressed={formats.strike} onClick={() => editor.chain().focus().toggleStrike().run()}>
          <s>S</s>
        </button>
        <button type="button" aria-pressed={formats.code} onClick={() => editor.chain().focus().toggleCode().run()}>
          Code
        </button>
        <button type="button" aria-pressed={formats.link} onClick={askForLink}>
          Link
        </button>
      </BubbleMenu>
      <EditorContent editor={editor} />
      <PageOutline editor={editor} />
      {slash && items.length > 0 && (
        <div className="slash-menu" style={{ left: slash.x, top: slash.y }} role="listbox" aria-label="Insert block">
          {items.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={index === slash.index}
              className={index === slash.index ? "slash-item active" : "slash-item"}
              onMouseDown={(event) => {
                event.preventDefault();
                runItem(item, slash);
              }}
            >
              <span className="slash-label">{item.label}</span>
              <span className="slash-hint">{item.hint}</span>
            </button>
          ))}
        </div>
      )}
      <input
        ref={fileInput}
        type="file"
        hidden
        multiple
        onChange={(event) => {
          uploadAll([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      {urlPrompt && <UrlDialog prompt={urlPrompt} onClose={() => setUrlPrompt(null)} />}
      {pickingView && (
        <ViewPicker
          onError={onError}
          onClose={() => setPickingView(false)}
          onPick={(pageId, viewId) => {
            setPickingView(false);
            editor.chain().focus().insertContent({ type: "pageRef", attrs: { pageId, viewId } }).run();
          }}
        />
      )}
    </>
  );
}

function ViewPicker({ onPick, onClose, onError }: { onPick: (pageId: string, viewId: string) => void; onClose: () => void; onError: (message: string) => void }) {
  const [tables, setTables] = useState<Page[] | null>(null);
  const [chosen, setChosen] = useState<{ table: Page; views: View[] } | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    api.pages().then(
      (pages) => setTables(pages.filter((page) => page.is_database)),
      (error: Error) => {
        onError(`Couldn't list your tables: ${error.message}`);
        onClose();
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (table: Page) => {
    api.database(table.id).then(
      (info) => {
        // With one view there's nothing to ask.
        if (info.views.length === 1) onPick(table.id, info.views[0]!.id);
        else setChosen({ table, views: info.views });
      },
      (error: Error) => onError(`Couldn't read that table: ${error.message}`),
    );
  };

  const q = query.trim().toLowerCase();
  const shown = (tables ?? []).filter((table) => (table.title || "Untitled").toLowerCase().includes(q)).slice(0, 80);
  return (
    <Modal label="Choose a table view" className="dialog-panel move-dialog" onClose={onClose}>
      <h2>{chosen ? chosen.table.title || "Untitled" : "Choose a table"}</h2>
      {chosen ? (
        <ul className="menu-list move-list">
          {chosen.views.map((view) => (
            <li key={view.id}>
              <button type="button" onClick={() => onPick(chosen.table.id, view.id)}>
                <strong>{view.name}</strong>
                <small>{view.type}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <>
          <input autoFocus type="search" aria-label="Find a table" placeholder="Find a table" value={query} onChange={(event) => setQuery(event.target.value)} />
          <ul className="menu-list move-list">
            {shown.map((table) => (
              <li key={table.id}>
                <button type="button" onClick={() => choose(table)}>
                  <strong>
                    {table.icon ? `${table.icon} ` : ""}
                    {table.title || "Untitled"}
                  </strong>
                </button>
              </li>
            ))}
            {tables !== null && shown.length === 0 && <li className="popover-note">No tables match.</li>}
          </ul>
        </>
      )}
      <button type="button" className="secondary" onClick={chosen ? () => setChosen(null) : onClose}>
        {chosen ? "Back" : "Cancel"}
      </button>
    </Modal>
  );
}

function UrlDialog({ prompt, onClose }: { prompt: UrlPrompt; onClose: () => void }) {
  const [value, setValue] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const url = value.trim();
    if (!url) return;
    onClose();
    prompt.onSubmit(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
  };
  return (
    <div className="dialog-backdrop" onMouseDown={onClose}>
      <form className="dialog" onSubmit={submit} onMouseDown={(event) => event.stopPropagation()}>
        <label>
          {prompt.label}
          <input autoFocus type="text" inputMode="url" value={value} placeholder="https://" onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => event.key === "Escape" && onClose()} />
        </label>
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary">
            Add
          </button>
        </div>
      </form>
    </div>
  );
}
