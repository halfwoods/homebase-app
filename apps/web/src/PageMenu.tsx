import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Page, type RowMovePlan, type TemplateInfo } from "./api";
import { Modal } from "./QuickFind";

const EMOJI = [
  "📄", "📝", "📚", "📖", "🗂️", "📁", "📌", "📎", "✅", "🎯", "💡", "⭐", "🔥", "🚀", "🏠", "🏡",
  "💼", "💰", "📈", "📊", "🧾", "🗓️", "⏰", "🔒", "🔧", "⚙️", "💻", "📱", "🎥", "📷", "🎬", "🎵",
  "🎨", "✏️", "🖊️", "🧠", "❤️", "🙏", "😀", "🌱", "🌍", "🗺️", "✈️", "🚲", "🚗", "⛺", "🏔️", "🌊",
  "🍎", "🥑", "🍳", "☕", "🏋️", "🏃", "🧘", "💊", "🛒", "🎁", "🐶", "🐱", "🌟", "🤝",
];

export function IconPicker({ onPick }: { onPick: (icon: string | null) => void }) {
  const [typed, setTyped] = useState("");
  return (
    <div className="picker">
      <div className="emoji-grid" role="group" aria-label="Icons">
        {EMOJI.map((emoji) => (
          <button key={emoji} type="button" aria-label={`Use ${emoji}`} onClick={() => onPick(emoji)}>
            {emoji}
          </button>
        ))}
      </div>
      <form
        className="picker-row"
        onSubmit={(event) => {
          event.preventDefault();
          if (/\p{Extended_Pictographic}/u.test(typed)) onPick(typed.trim());
        }}
      >
        <input type="text" aria-label="Type any emoji" placeholder="Or type any emoji" value={typed} onChange={(event) => setTyped(event.target.value)} />
        <button type="submit" className="secondary">
          Use
        </button>
      </form>
      <button type="button" className="menu-add" onClick={() => onPick(null)}>
        Remove icon
      </button>
    </div>
  );
}

export const COVER_GRADIENTS = ["sage", "sand", "dusk", "sea", "clay", "ink"];

export function CoverPicker({ onPick, onError }: { onPick: (cover: string | null) => void; onError: (message: string) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="picker">
      <div className="cover-grid" role="group" aria-label="Cover colors">
        {COVER_GRADIENTS.map((name) => (
          <button key={name} type="button" className={`cover-gradient-${name}`} aria-label={`Use the ${name} cover`} onClick={() => onPick(`gradient:${name}`)} />
        ))}
      </div>
      <input
        ref={file}
        type="file"
        hidden
        accept="image/png,image/jpeg,image/gif,image/webp"
        onChange={(event) => {
          const chosen = event.target.files?.[0];
          if (!chosen) return;
          setBusy(true);
          api.upload(chosen).then(
            (uploaded) => onPick(uploaded.url),
            (error: Error) => {
              onError(`Couldn't upload that image: ${error.message}`);
              setBusy(false);
            },
          );
        }}
      />
      <button type="button" className="secondary" disabled={busy} onClick={() => file.current?.click()}>
        {busy ? "Uploading" : "Upload an image"}
      </button>
      <button type="button" className="menu-add" onClick={() => onPick(null)}>
        Remove cover
      </button>
    </div>
  );
}

interface MoveDialogProps {
  page: Page;
  pages: Page[];
  returnFocus: HTMLElement;
  onMove: (targetId: string | null) => void;
  onClose: () => void;
}

export function MoveDialog({ page, pages, returnFocus, onMove, onClose }: MoveDialogProps) {
  const [query, setQuery] = useState("");
  const byId = useMemo(() => new Map(pages.map((candidate) => [candidate.id, candidate])), [pages]);
  const candidates = useMemo(() => {
    const pathOf = (candidate: Page): { path: string[]; insidePage: boolean } => {
      const path: string[] = [];
      let insidePage = candidate.id === page.id;
      let cursor = candidate.parent_id ? byId.get(candidate.parent_id) : undefined;
      while (cursor) {
        if (cursor.id === page.id) insidePage = true;
        path.unshift(cursor.title || "Untitled");
        cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined;
      }
      return { path, insidePage };
    };
    const q = query.trim().toLowerCase();
    return pages.flatMap((candidate) => {
      if (candidate.is_database) return [];
      if (q && !(candidate.title || "Untitled").toLowerCase().includes(q)) return [];
      const { path, insidePage } = pathOf(candidate);
      return insidePage ? [] : [{ page: candidate, path }];
    });
  }, [pages, byId, page.id, query]);

  return (
    <Modal label={`Move ${page.title || "Untitled"}`} className="dialog-panel move-dialog" returnFocus={returnFocus} onClose={onClose}>
      <h2>Move to</h2>
      <input autoFocus type="search" aria-label="Find a page to move into" placeholder="Find a page" value={query} onChange={(event) => setQuery(event.target.value)} />
      <ul className="menu-list move-list">
        {!query.trim() && page.parent_id !== null && (
          <li>
            <button type="button" onClick={() => onMove(null)}>
              <strong>Top level</strong>
            </button>
          </li>
        )}
        {candidates.slice(0, 80).map(({ page: candidate, path }) => (
          <li key={candidate.id}>
            <button type="button" disabled={candidate.id === page.parent_id} onClick={() => onMove(candidate.id)}>
              <strong>
                {candidate.icon ? `${candidate.icon} ` : ""}
                {candidate.title || "Untitled"}
              </strong>
              {path.length > 0 && <small>{path.join(" / ")}</small>}
            </button>
          </li>
        ))}
        {candidates.length === 0 && <li className="popover-note">No pages match.</li>}
      </ul>
      <button type="button" className="secondary" onClick={onClose}>
        Cancel
      </button>
    </Modal>
  );
}

interface ChooseDatabaseProps {
  title: string;
  action: string;
  pages: Page[];
  excludeId?: string | null;
  // For a single row: what would happen to its values in each table, shown before anything changes.
  planFor?: (databaseId: string) => Promise<RowMovePlan>;
  returnFocus?: HTMLElement;
  onChoose: (databaseId: string) => void;
  onClose: () => void;
}

export function ChooseDatabaseDialog({ title, action, pages, excludeId, planFor, returnFocus, onChoose, onClose }: ChooseDatabaseProps) {
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<Page | null>(null);
  const [plan, setPlan] = useState<RowMovePlan | "loading" | null>(null);
  const byId = useMemo(() => new Map(pages.map((candidate) => [candidate.id, candidate])), [pages]);
  const pathOf = (page: Page) => {
    const path: string[] = [];
    let cursor = page.parent_id ? byId.get(page.parent_id) : undefined;
    while (cursor) {
      path.unshift(cursor.title || "Untitled");
      cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined;
    }
    return path;
  };
  const q = query.trim().toLowerCase();
  const databases = pages.filter((page) => page.is_database && page.id !== excludeId && (page.title || "Untitled").toLowerCase().includes(q));

  const choose = (database: Page) => {
    if (!planFor) {
      onChoose(database.id);
      return;
    }
    setChosen(database);
    setPlan("loading");
    planFor(database.id).then(setPlan, () => setPlan(null));
  };

  return (
    <Modal label={title} className="dialog-panel move-dialog" returnFocus={returnFocus} onClose={onClose}>
      <h2>{title}</h2>
      {chosen ? (
        <>
          <p className="dialog-note">
            Into <strong>{chosen.title || "Untitled"}</strong>
          </p>
          {plan === "loading" && <p className="dialog-note">Checking its values</p>}
          {plan && plan !== "loading" && plan.incomingLinks > 0 && (
            <p className="dialog-note dialog-warning">
              {plan.incomingLinks} {plan.incomingLinks === 1 ? "row links" : "rows link"} to this row from a table that can only reach its current one. Remove those links first.
            </p>
          )}
          {plan && plan !== "loading" && plan.incomingLinks === 0 && plan.toBody.length === 0 && <p className="dialog-note">Every value has a matching column there.</p>}
          {plan && plan !== "loading" && plan.toBody.length > 0 && (
            <>
              <p className="dialog-note">These have no matching column, so they'll move to the row's body as text:</p>
              <ul className="dialog-list">
                {plan.toBody.map(({ name }) => (
                  <li key={name}>{name}</li>
                ))}
              </ul>
            </>
          )}
          <div className="dialog-actions">
            <button type="button" className="secondary" onClick={() => setChosen(null)}>
              Back
            </button>
            <button type="button" className="primary" disabled={plan === "loading" || (plan !== null && plan.incomingLinks > 0)} onClick={() => onChoose(chosen.id)}>
              {action}
            </button>
          </div>
        </>
      ) : (
        <>
          <input autoFocus type="search" aria-label="Find a table" placeholder="Find a table" value={query} onChange={(event) => setQuery(event.target.value)} />
          <ul className="menu-list move-list">
            {databases.slice(0, 80).map((database) => (
              <li key={database.id}>
                <button type="button" onClick={() => choose(database)}>
                  <strong>
                    {database.icon ? `${database.icon} ` : ""}
                    {database.title || "Untitled"}
                  </strong>
                  {pathOf(database).length > 0 && <small>{pathOf(database).join(" / ")}</small>}
                </button>
              </li>
            ))}
            {databases.length === 0 && <li className="popover-note">No tables match.</li>}
          </ul>
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
        </>
      )}
    </Modal>
  );
}

export function TemplateDialog({ title, returnFocus, onChoose, onClose, onError }: { title: string; returnFocus?: HTMLElement; onChoose: (templateId: string) => void; onClose: () => void; onError: (message: string) => void }) {
  const [templates, setTemplates] = useState<TemplateInfo[] | null>(null);
  useEffect(() => {
    api.templates().then(setTemplates, (error: Error) => {
      onError(`Couldn't list the templates: ${error.message}`);
      onClose();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Modal label={title} className="dialog-panel move-dialog" returnFocus={returnFocus} onClose={onClose}>
      <h2>{title}</h2>
      {templates?.length === 0 && <p className="dialog-note">Pages inside a page called Templates show up here.</p>}
      <ul className="menu-list move-list">
        {templates?.map((template) => (
          <li key={template.id}>
            <button type="button" onClick={() => onChoose(template.id)}>
              <strong>
                {template.icon ? `${template.icon} ` : ""}
                {template.title || "Untitled"}
              </strong>
              {template.path.length > 0 && <small>{template.path.join(" / ")}</small>}
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="secondary" onClick={onClose}>
        Cancel
      </button>
    </Modal>
  );
}
