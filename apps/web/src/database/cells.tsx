import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api, type Option, type Property, type PropertyConfig, type References, type Row } from "../api";
import { trackCellWrite } from "../pending";

export interface DatabaseHandle {
  properties: Property[];
  setCell: (rowId: string, propertyId: string, value: unknown) => Promise<void>;
  changeProperty: (id: string, patch: { name?: string; type?: string; config?: PropertyConfig; position?: number }) => Promise<Property | null>;
  openPage: (id: string) => void;
  onError: (message: string) => void;
}

const READ_ONLY = new Set(["formula", "rollup", "created_time", "last_edited_time", "created_by", "last_edited_by", "auto_increment_id"]);
export const OPTION_COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];

// Writes to one cell go out one at a time, and only the newest waiting value is sent. Otherwise
// two quick changes could reach the server in the wrong order and leave the older one in place.
export function useCellWriter(send: (rowId: string, propertyId: string, value: unknown) => Promise<void>) {
  const latest = useRef(send);
  latest.current = send;
  const [write] = useState(() => {
    const queues = new Map<string, { pending: { value: unknown } | null; done: Promise<void> }>();
    return (rowId: string, propertyId: string, value: unknown): Promise<void> => {
      const key = `${rowId}\0${propertyId}`;
      const queued = queues.get(key);
      if (queued) {
        queued.pending = { value };
        return queued.done;
      }
      const entry: { pending: { value: unknown } | null; done: Promise<void> } = { pending: { value }, done: Promise.resolve() };
      queues.set(key, entry);
      entry.done = trackCellWrite(
        (async () => {
          try {
            while (entry.pending) {
              const next = entry.pending.value;
              entry.pending = null;
              await latest.current(rowId, propertyId, next);
            }
          } finally {
            queues.delete(key);
          }
        })(),
      );
      return entry.done;
    };
  });
  return write;
}

// Shows an edit straight away, while the save is on its way.
export function withCell(row: Row, property: Property, value: unknown): Row {
  if (property.type === "title") return { ...row, title: typeof value === "string" ? value : row.title };
  const cells = { ...row.cells };
  if (value === null || value === undefined || value === "" || value === false || (Array.isArray(value) && value.length === 0)) delete cells[property.id];
  else cells[property.id] = value;
  return { ...row, cells };
}

export function isReadOnly(property: Property): boolean {
  return READ_ONLY.has(property.type);
}

export function dayOf(value: string): Date {
  // Date-only strings parse as UTC, which would show the previous day west of Greenwich.
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : new Date(value);
}

export function formatDay(value: string): string {
  const date = dayOf(value);
  if (Number.isNaN(date.getTime())) return value;
  const hasTime = value.includes("T");
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", ...(hasTime ? { hour: "numeric", minute: "2-digit" } : {}) });
}

function formatNumber(value: number, format?: string): string {
  const currency: Record<string, string> = { dollar: "USD", euro: "EUR", pound: "GBP", yen: "JPY", canadian_dollar: "CAD", australian_dollar: "AUD", rupee: "INR", franc: "CHF", won: "KRW", yuan: "CNY", real: "BRL", mexican_peso: "MXN" };
  const code = format ? currency[format] : undefined;
  if (code) return new Intl.NumberFormat(undefined, { style: "currency", currency: code }).format(value);
  if (format === "percent") return `${value}%`;
  if (format === "number_with_commas") return value.toLocaleString();
  return String(value);
}

const safeHref = (value: string, schemes: string[]): string | null => {
  try {
    const url = new URL(value);
    return schemes.includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
};

export function Tag({ option, children }: { option?: Option; children?: ReactNode }) {
  return (
    <span className="tag" data-color={option?.color ?? "default"}>
      {children ?? option?.name}
    </span>
  );
}

interface CellDisplayProps {
  property: Property;
  row: Row;
  references: References;
  onOpenPage: (id: string) => void;
}

export function CellDisplay({ property, row, references, onOpenPage }: CellDisplayProps) {
  const value = row.cells[property.id];
  const computed = row.computed[property.id];
  const options = property.config.options ?? [];
  switch (property.type) {
    case "title":
      return <span className={row.title ? "cell-title" : "cell-title cell-muted"}>{row.icon ? `${row.icon} ` : ""}{row.title || "Untitled"}</span>;
    case "formula":
    case "rollup":
      if (computed?.error) {
        return (
          <span className="cell-error" title={computed.error}>
            ⚠ {computed.error}
          </span>
        );
      }
      if (computed?.value === true || computed?.value === false) return <span>{computed.value ? "✓" : "✗"}</span>;
      return <span>{computed?.display}</span>;
    case "created_time":
    case "last_edited_time":
      return <span>{computed?.value ? formatDay(String(computed.value)) : ""}</span>;
    case "select":
    case "status": {
      const option = options.find((candidate) => candidate.id === value);
      return option ? <Tag option={option} /> : null;
    }
    case "multi_select":
      return (
        <span className="tag-list">
          {((value as string[] | undefined) ?? []).map((id) => {
            const option = options.find((candidate) => candidate.id === id);
            return option ? <Tag key={id} option={option} /> : null;
          })}
        </span>
      );
    case "date": {
      const date = value as { start: string; end?: string } | undefined;
      if (!date) return null;
      return <span>{date.end ? `${formatDay(date.start)} → ${formatDay(date.end)}` : formatDay(date.start)}</span>;
    }
    case "checkbox":
      return <input type="checkbox" checked={value === true} readOnly tabIndex={-1} aria-label={property.name} />;
    case "number":
      return <span>{typeof value === "number" ? formatNumber(value, property.config.numberFormat) : ""}</span>;
    case "url": {
      if (typeof value !== "string") return null;
      const href = safeHref(value, ["http:", "https:"]);
      return href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
          {value}
        </a>
      ) : (
        <span>{value}</span>
      );
    }
    case "email":
      return typeof value === "string" ? <span>{value}</span> : null;
    case "person":
    case "created_by":
    case "last_edited_by":
      return (
        <span className="tag-list">
          {((value as { name: string }[] | undefined) ?? []).map((person, index) => (
            <span key={index} className="person">
              {person.name}
            </span>
          ))}
        </span>
      );
    case "file":
      return (
        <span className="tag-list">
          {((value as { name: string; hash?: string; url?: string }[] | undefined) ?? []).map((file, index) => {
            const href = file.hash ? `/hb/api/files/${file.hash}` : file.url ? safeHref(file.url, ["http:", "https:"]) : null;
            return href ? (
              <a key={index} href={href} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
                {file.name}
              </a>
            ) : (
              <span key={index}>{file.name}</span>
            );
          })}
        </span>
      );
    case "relation":
      return (
        <span className="tag-list">
          {((value as string[] | undefined) ?? []).map((id) => {
            const reference = references[id];
            if (!reference?.available) {
              return (
                <span key={id} className="relation-missing" title="This page is in the trash or hasn't been imported">
                  Unavailable
                </span>
              );
            }
            return (
              <button
                key={id}
                type="button"
                className="relation-link"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpenPage(id);
                }}
              >
                {reference.icon ? `${reference.icon} ` : ""}
                {reference.title || "Untitled"}
              </button>
            );
          })}
        </span>
      );
    default:
      return typeof value === "string" || typeof value === "number" ? <span className="cell-text">{String(value)}</span> : null;
  }
}

// A phone on its side or an upright tablet is wider than this, but it can't spare the room for a sidebar that never hides.
// The same query is written out in styles.css.
export const PHONE_QUERY = "(max-width: 760px), (pointer: coarse) and (max-width: 960px)";

export function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE_QUERY);
    const onChange = () => setPhone(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return phone;
}

// `at` opens the panel at a point, such as where a right-click happened, instead of under the anchor.
export function Popover({ anchor, at, onClose, width: wanted = 280, children }: { anchor: HTMLElement; at?: { x: number; y: number }; onClose: () => void; width?: number; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const width = Math.min(wanted, window.innerWidth - 16);

  // Without this, closing with the keyboard would drop focus back to the top of the page.
  useLayoutEffect(() => {
    const element = panel.current;
    return () => {
      if (element?.contains(document.activeElement) && anchor.isConnected) anchor.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const anchorBox = () => (at ? { left: at.x, top: at.y, bottom: at.y } : anchor.getBoundingClientRect());
  const [position, setPosition] = useState<{ left: number; top: number }>(() => {
    const box = anchorBox();
    return { left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)), top: box.bottom + 4 };
  });

  useEffect(() => {
    const box = anchorBox();
    const height = panel.current?.offsetHeight ?? 0;
    const below = box.bottom + 4;
    // A panel that wouldn't fit below opens above, so it never hangs off the screen.
    const top = below + height > window.innerHeight - 8 ? Math.max(8, box.top - height - 4) : below;
    setPosition({ left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)), top });
    panel.current?.querySelector<HTMLElement>("input, textarea, select, button")?.focus();

    const onMouseDown = (event: MouseEvent) => {
      if (!panel.current?.contains(event.target as Node) && !anchor.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
    // Measured once on opening: following later changes would make it jump while being used.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return createPortal(
    <div ref={panel} className="popover" role="dialog" style={{ left: position.left, top: position.top, width }}>
      {children}
    </div>,
    document.body,
  );
}

function OptionPicker({
  property,
  selected: initial,
  multiple,
  onChange,
  onClose,
  handle,
}: {
  property: Property;
  selected: string[];
  multiple: boolean;
  onChange: (ids: string[]) => void;
  onClose: () => void;
  handle: DatabaseHandle;
}) {
  const [query, setQuery] = useState("");
  // Held here so a second quick choice builds on the first, not on what the server last returned.
  const [selected, setSelected] = useState(initial);
  const options = property.config.options ?? [];
  const q = query.trim().toLowerCase();
  const matches = options.filter((option) => option.name.toLowerCase().includes(q));
  const exact = options.some((option) => option.name.toLowerCase() === q);

  const toggle = (id: string) => {
    if (multiple) {
      const next = selected.includes(id) ? selected.filter((other) => other !== id) : [...selected, id];
      setSelected(next);
      onChange(next);
      setQuery("");
    } else {
      onChange(selected.includes(id) ? [] : [id]);
      onClose();
    }
  };

  const create = async () => {
    const name = query.trim();
    if (!name) return;
    const color = OPTION_COLORS[options.length % OPTION_COLORS.length];
    const option: Option = { id: crypto.randomUUID(), name, color };
    const updated = await handle.changeProperty(property.id, { config: { options: [option] } });
    if (updated) toggle(option.id);
    setQuery("");
  };

  return (
    <div className="option-picker">
      <input
        type="text"
        placeholder={options.length ? "Search or create" : "Create an option"}
        aria-label={`Search options for ${property.name}`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          if (matches[0] && (exact || q)) toggle(matches[0].id);
          else void create();
        }}
      />
      <div className="option-list" role="listbox" aria-label={property.name} aria-multiselectable={multiple}>
        {matches.map((option) => (
          <button key={option.id} type="button" role="option" aria-selected={selected.includes(option.id)} className="option-row" onClick={() => toggle(option.id)}>
            <Tag option={option} />
            {selected.includes(option.id) && <span aria-hidden="true">✓</span>}
          </button>
        ))}
        {q && !exact && (
          <button type="button" className="option-row option-create" onClick={() => void create()}>
            Create <Tag>{query.trim()}</Tag>
          </button>
        )}
      </div>
    </div>
  );
}

function RelationPicker({ property, selected: initial, references, onChange: save }: { property: Property; selected: string[]; references: References; onChange: (ids: string[]) => void }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(initial);
  const onChange = (ids: string[]) => {
    setSelected(ids);
    save(ids);
  };
  const databaseId = property.config.databaseId;

  useEffect(() => {
    if (databaseId) void api.allRows(databaseId).then((result) => setRows(result.rows));
  }, [databaseId]);

  if (!databaseId) return <p className="popover-note">The related database hasn't been imported, so this link can't be edited yet.</p>;
  const q = query.trim().toLowerCase();
  const titles = new Map((rows ?? []).map((row) => [row.id, row.title]));
  const shown = (rows ?? []).filter((row) => row.title.toLowerCase().includes(q)).slice(0, 100);
  return (
    <div className="option-picker">
      <div className="tag-list relation-selected">
        {selected.map((id) => (
          <button key={id} type="button" className="relation-chip" onClick={() => onChange(selected.filter((other) => other !== id))} aria-label={`Remove ${titles.get(id) ?? references[id]?.title ?? "link"}`}>
            {(titles.get(id) ?? references[id]?.title) || "Unavailable"} ×
          </button>
        ))}
      </div>
      <input type="text" placeholder="Search pages" aria-label="Search pages" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="option-list">
        {rows === null && <p className="popover-note">Loading</p>}
        {shown.map((row) => (
          <button key={row.id} type="button" className="option-row" onClick={() => onChange(selected.includes(row.id) ? selected.filter((id) => id !== row.id) : [...selected, row.id])}>
            <span>{row.title || "Untitled"}</span>
            {selected.includes(row.id) && <span aria-hidden="true">✓</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");

function localDayKey(text: string | undefined): string {
  if (!text) return "";
  const local = dayOf(text);
  return Number.isNaN(local.getTime()) ? text.slice(0, 10) : `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
}

function localTime(text: string | undefined): string {
  if (!text || text.length <= 10) return "";
  const local = new Date(text);
  return Number.isNaN(local.getTime()) ? "" : `${pad(local.getHours())}:${pad(local.getMinutes())}`;
}

// A picked day and time are the time here, so they're stored as written and read the same everywhere on this clock.
const joinDateTime = (day: string, time: string) => (time ? `${day}T${time}` : day);

function DateEditor({ value: initial, onChange: save }: { value: { start: string; end?: string } | undefined; onChange: (value: { start: string; end?: string } | null) => void }) {
  const [value, setValue] = useState(initial);
  const [hasEnd, setHasEnd] = useState(Boolean(initial?.end));
  const [hasTime, setHasTime] = useState(Boolean(initial?.start && initial.start.length > 10));
  const onChange = (next: { start: string; end?: string } | null) => {
    setValue(next ?? undefined);
    save(next);
  };
  const startTime = localTime(value?.start);
  const endTime = localTime(value?.end);
  const write = (startDay: string, start: string, endDay: string, end: string) => {
    if (!startDay) {
      onChange(null);
      return;
    }
    onChange({ start: joinDateTime(startDay, hasTime ? start : ""), ...(hasEnd && endDay ? { end: joinDateTime(endDay, hasTime ? end : "") } : {}) });
  };
  const startDay = localDayKey(value?.start);
  const endDay = localDayKey(value?.end);
  return (
    <div className="date-editor">
      <label>
        Date
        <input type="date" value={startDay} onChange={(event) => write(event.target.value, startTime, endDay, endTime)} />
      </label>
      {hasTime && (
        <label>
          Time
          <input type="time" value={startTime} disabled={!startDay} onChange={(event) => write(startDay, event.target.value, endDay, endTime)} />
        </label>
      )}
      {hasEnd && (
        <label>
          End date
          <input type="date" value={endDay} min={startDay} onChange={(event) => write(startDay, startTime, event.target.value, endTime)} />
        </label>
      )}
      {hasEnd && hasTime && (
        <label>
          End time
          <input type="time" value={endTime} disabled={!endDay} onChange={(event) => write(startDay, startTime, endDay, event.target.value)} />
        </label>
      )}
      <div className="popover-actions">
        <button
          type="button"
          onClick={() => {
            if (hasTime && value) onChange({ start: startDay, ...(hasEnd && endDay ? { end: endDay } : {}) });
            setHasTime(!hasTime);
          }}
        >
          {hasTime ? "Remove time" : "Add a time"}
        </button>
        <button
          type="button"
          onClick={() => {
            if (hasEnd && value) onChange({ start: value.start });
            setHasEnd(!hasEnd);
          }}
        >
          {hasEnd ? "Remove end date" : "Add end date"}
        </button>
        <button type="button" onClick={() => onChange(null)}>
          Clear
        </button>
      </div>
    </div>
  );
}

function TextEditor({ initial, kind, label, onCommit, onClose }: { initial: string; kind: "text" | "number"; label: string; onCommit: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState(initial);
  // Clicking away closes the editor before blur fires, and the unmount cleanup below only sees
  // the first render, so the latest typing has to be readable through a ref.
  const latest = useRef(initial);
  const committed = useRef(false);
  const commit = () => {
    if (committed.current) return;
    committed.current = true;
    if (latest.current !== initial) onCommit(latest.current);
  };
  useEffect(() => commit, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      type={kind === "number" ? "number" : "text"}
      step="any"
      aria-label={label}
      value={text}
      onChange={(event) => {
        latest.current = event.target.value;
        setText(event.target.value);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
          onClose();
        }
      }}
    />
  );
}

function FileEditor({ value: initial, onChange: save, onError }: { value: { name: string; hash?: string; url?: string }[]; onChange: (files: { name: string; hash?: string; url?: string }[]) => void; onError: (message: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);
  const current = useRef(initial);
  const onChange = (files: { name: string; hash?: string; url?: string }[]) => {
    current.current = files;
    setValue(files);
    save(files);
  };
  return (
    <div className="file-editor">
      {value.map((file, index) => (
        <div key={index} className="option-row">
          <span>{file.name}</span>
          <button type="button" aria-label={`Remove ${file.name}`} onClick={() => onChange(value.filter((_, other) => other !== index))}>
            ×
          </button>
        </div>
      ))}
      <button type="button" onClick={() => input.current?.click()}>
        Upload a file
      </button>
      <input
        ref={input}
        type="file"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          api.upload(file).then(
            (uploaded) => onChange([...current.current, { name: uploaded.name, hash: uploaded.hash }]),
            (error: Error) => onError(`Couldn't upload ${file.name}: ${error.message}`),
          );
        }}
      />
    </div>
  );
}

interface CellEditorProps {
  property: Property;
  row: Row;
  references: References;
  handle: DatabaseHandle;
  onClose: () => void;
}

export function CellEditor({ property, row, references, handle, onClose }: CellEditorProps) {
  const value = row.cells[property.id];
  const save = (next: unknown) => void handle.setCell(row.id, property.id, next);
  switch (property.type) {
    case "select":
    case "status":
      return <OptionPicker property={handle.properties.find((p) => p.id === property.id) ?? property} selected={value ? [value as string] : []} multiple={false} onChange={(ids) => save(ids[0] ?? null)} onClose={onClose} handle={handle} />;
    case "multi_select":
      return <OptionPicker property={handle.properties.find((p) => p.id === property.id) ?? property} selected={(value as string[] | undefined) ?? []} multiple onChange={save} onClose={onClose} handle={handle} />;
    case "relation":
      return <RelationPicker property={property} selected={(value as string[] | undefined) ?? []} references={references} onChange={save} />;
    case "date":
      return <DateEditor value={value as { start: string; end?: string } | undefined} onChange={save} />;
    case "file":
      return <FileEditor value={(value as { name: string; hash?: string; url?: string }[] | undefined) ?? []} onChange={save} onError={handle.onError} />;
    case "person":
      return (
        <TextEditor
          initial={((value as { name: string }[] | undefined) ?? []).map((person) => person.name).join(", ")}
          kind="text"
          label={`${property.name}, separated by commas`}
          onClose={onClose}
          onCommit={(text) =>
            save(
              text
                .split(",")
                .map((name) => name.trim())
                .filter(Boolean)
                .map((name) => ((value as { id?: string; name: string }[] | undefined) ?? []).find((person) => person.name === name) ?? { name }),
            )
          }
        />
      );
    case "number":
      return <TextEditor initial={typeof value === "number" ? String(value) : ""} kind="number" label={property.name} onClose={onClose} onCommit={(text) => save(text.trim() === "" ? null : Number(text))} />;
    case "title":
      return <TextEditor initial={row.title} kind="text" label={property.name} onClose={onClose} onCommit={save} />;
    default:
      return <TextEditor initial={typeof value === "string" ? value : ""} kind="text" label={property.name} onClose={onClose} onCommit={save} />;
  }
}

// A row just made with New opens for typing by itself, so filling it in doesn't take another click.
export function useAutoEdit(anchor: RefObject<HTMLElement | null>, when: boolean, open: () => void) {
  useEffect(() => {
    if (!when) return;
    // New rows land at the end of a long view, and the editor is placed against what it edits.
    anchor.current?.scrollIntoView({ block: "nearest" });
    open();
    // Only the switch to true counts: `open` is new on every render and mustn't reopen a closed editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [when]);
}

// Clicking a value edits it; a checkbox simply toggles. Calculated values just display.
export function EditableCell({ property, row, references, handle, autoEdit = false, onAutoEdit }: { property: Property; row: Row; references: References; handle: DatabaseHandle; autoEdit?: boolean; onAutoEdit?: () => void }) {
  const anchor = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  useAutoEdit(anchor, autoEdit, () => {
    setEditing(true);
    onAutoEdit?.();
  });
  const readOnly = isReadOnly(property);
  const toggleCheckbox = property.type === "checkbox";
  return (
    <>
      <div
        ref={anchor}
        className={readOnly ? "cell cell-readonly" : "cell"}
        role={readOnly ? undefined : "button"}
        tabIndex={readOnly ? undefined : 0}
        aria-label={readOnly ? undefined : `Edit ${property.name}`}
        // Clicking the cell that's already being edited keeps the cursor in its editor. Taking focus would
        // end that edit, and typing after it would be lost.
        onMouseDown={(event) => {
          if (editing) event.preventDefault();
        }}
        onClick={() => {
          if (readOnly) return;
          if (toggleCheckbox) void handle.setCell(row.id, property.id, row.cells[property.id] !== true);
          else setEditing(true);
        }}
        onKeyDown={(event) => {
          if (readOnly || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          if (toggleCheckbox) void handle.setCell(row.id, property.id, row.cells[property.id] !== true);
          else setEditing(true);
        }}
      >
        <CellDisplay property={property} row={row} references={references} onOpenPage={handle.openPage} />
      </div>
      {editing && anchor.current && (
        <Popover anchor={anchor.current} onClose={() => setEditing(false)}>
          <CellEditor property={property} row={row} references={references} handle={handle} onClose={() => setEditing(false)} />
        </Popover>
      )}
    </>
  );
}
