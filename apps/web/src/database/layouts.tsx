import { useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from "react";
import type { Property, References, Row, View, ViewConfig } from "../api";
import { CellDisplay, CellEditor, EditableCell, Popover, Tag, dayOf, isReadOnly, useAutoEdit, type DatabaseHandle } from "./cells";

export interface RowSelection {
  ids: Set<string>;
  // On a phone there's no hovering, so ticking the first row needs a mode to be switched on.
  active: boolean;
  toggle: (id: string) => void;
  setAll: (ids: string[]) => void;
}

export interface RowMenuHandle {
  // The row whose menu is open, so its ⋯ stays showing while the pointer moves into the menu.
  openFor: string | null;
  // `at` is where a right-click happened. Without it the menu opens under the anchor.
  open: (rowId: string, anchor: HTMLElement, at?: { x: number; y: number }) => void;
}

export interface LayoutProps {
  view: View;
  rows: Row[];
  // Every row the view matches, however few are showing, so footer calculations stay true.
  allRows: Row[];
  selection: RowSelection;
  // Ticks a row off, if this table has a way for a row to be done.
  onTick?: (row: Row) => void;
  isTicked?: (row: Row) => boolean;
  references: References;
  handle: DatabaseHandle;
  visible: Property[];
  onCreateRow: (cells?: Record<string, unknown>) => void;
  rowMenu: RowMenuHandle;
  // The row New just made, which opens its first cell for typing until onNewRowOpened says it has.
  newRowId: string | null;
  onNewRowOpened: () => void;
  onChangeConfig: (config: ViewConfig) => void;
  onEditProperty: (propertyId: string, anchor: HTMLElement) => void;
  onAddProperty: (anchor: HTMLElement) => void;
}

const ROW_MIME = "application/x-homebase-row";
const FOOTER_CHOICES: [string, string][] = [
  ["", "None"],
  ["count", "Count all"],
  ["count_values", "Count values"],
  ["empty", "Count empty"],
  ["not_empty", "Count not empty"],
  ["unique", "Count unique"],
  ["percent_empty", "Percent empty"],
  ["percent_not_empty", "Percent not empty"],
  ["sum", "Sum"],
  ["average", "Average"],
  ["median", "Median"],
  ["min", "Min"],
  ["max", "Max"],
  ["range", "Range"],
  ["earliest", "Earliest"],
  ["latest", "Latest"],
];

function rawValue(property: Property, row: Row): unknown {
  if (property.type === "title") return row.title;
  return row.computed[property.id]?.value ?? row.cells[property.id] ?? null;
}

const isBlank = (value: unknown) => value === null || value === undefined || value === "" || value === false || (Array.isArray(value) && value.length === 0);

function calculate(kind: string, property: Property, rows: Row[]): string {
  const values = rows.map((row) => rawValue(property, row));
  const filled = values.filter((value) => !isBlank(value));
  const numbers = filled.map(Number).filter(Number.isFinite);
  const percent = (count: number) => (rows.length ? `${Math.round((count / rows.length) * 100)}%` : "0%");
  const round = (value: number) => String(Number(value.toFixed(2)));
  const dates = filled.map((value) => dayKey(parseDay(String((value as { start?: string }).start ?? value)))).sort();
  switch (kind) {
    case "count":
      return String(rows.length);
    case "count_values":
    case "not_empty":
      return String(filled.length);
    case "empty":
      return String(rows.length - filled.length);
    case "unique":
      return String(new Set(filled.map((value) => JSON.stringify(value))).size);
    case "percent_empty":
      return percent(rows.length - filled.length);
    case "percent_not_empty":
      return percent(filled.length);
    case "sum":
      return round(numbers.reduce((total, n) => total + n, 0));
    case "average":
      return numbers.length ? round(numbers.reduce((total, n) => total + n, 0) / numbers.length) : "";
    case "median": {
      if (!numbers.length) return "";
      const sorted = [...numbers].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return round(sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2);
    }
    case "min":
      return numbers.length ? round(Math.min(...numbers)) : "";
    case "max":
      return numbers.length ? round(Math.max(...numbers)) : "";
    case "range":
      return numbers.length ? round(Math.max(...numbers) - Math.min(...numbers)) : "";
    case "earliest":
      return dates[0] ?? "";
    case "latest":
      return dates.at(-1) ?? "";
    default:
      return "";
  }
}

interface RowGroup {
  key: string;
  label: ReactNode;
  name: string;
  // What a row added to this group starts with: null for the group with no value, undefined when it can't be set.
  value: unknown;
  rows: Row[];
}

function groupRows(rows: Row[], property: Property | undefined, references: References = {}): RowGroup[] | null {
  if (!property) return null;
  if (property.type === "select" || property.type === "status" || property.type === "multi_select") {
    const options = property.config.options ?? [];
    const multiple = property.type === "multi_select";
    const groups: RowGroup[] = options.map((option) => ({
      key: option.id,
      label: <Tag option={option} />,
      name: option.name,
      value: multiple ? [option.id] : option.id,
      rows: rows.filter((row) => {
        const value = row.cells[property.id];
        return Array.isArray(value) ? value.includes(option.id) : value === option.id;
      }),
    }));
    const none = rows.filter((row) => {
      const value = row.cells[property.id];
      return Array.isArray(value) ? value.length === 0 : !value || !options.some((option) => option.id === value);
    });
    // Rows with no value go last, as with text groups, so a row added from the bottom of the view appears there.
    return [...groups, { key: "__none", label: <span className="cell-muted">No {property.name}</span>, name: `No ${property.name}`, value: null, rows: none }];
  }
  const byText = new Map<string, Row[]>();
  for (const row of rows) {
    const value = rawValue(property, row);
    const start = (value as { start?: string } | null)?.start;
    const text = isBlank(value) ? "" : typeof value === "object" ? (start ? dayKey(parseDay(start)) : JSON.stringify(value)) : String(value);
    byText.set(text, [...(byText.get(text) ?? []), row]);
  }
  const settable = !isReadOnly(property) && property.type !== "title";
  const valueFor = (text: string, grouped: Row[]) => {
    if (!settable) return undefined;
    if (text === "") return null;
    return property.type === "date" ? { start: text } : rawValue(property, grouped[0]!);
  };
  // Links and people are stored as ids and objects, which mean nothing in a heading, so they show by name.
  const nameFor = (text: string, grouped: Row[]) => {
    if (text === "") return `No ${property.name}`;
    const value = rawValue(property, grouped[0]!);
    if (property.type === "relation" && Array.isArray(value)) return value.map((id) => references[id as string]?.title || "Untitled").join(", ");
    if (property.type === "person" && Array.isArray(value)) return value.map((person) => (person as { name?: string }).name ?? "").join(", ");
    return text;
  };
  return [...byText.entries()]
    .map(([text, grouped]) => ({ text, grouped, name: nameFor(text, grouped) }))
    .sort((a, b) => (a.text === "" ? 1 : b.text === "" ? -1 : a.name.localeCompare(b.name)))
    .map(({ text, grouped, name }) => ({ key: text || "__none", label: text ? name : <span className="cell-muted">{name}</span>, name, value: valueFor(text, grouped), rows: grouped }));
}

// The group with no value has none of its own: the New at the bottom of the view, right below it, adds there.
const canAddTo = (group: RowGroup) => group.value !== null && group.value !== undefined;

function cellsForGroup(group: RowGroup, property: Property): Record<string, unknown> | undefined {
  return group.value === null || group.value === undefined ? undefined : { [property.id]: group.value };
}

function OpenButton({ rowId, handle }: { rowId: string; handle: DatabaseHandle }) {
  return (
    <button
      type="button"
      className="open-row"
      onClick={(event) => {
        event.stopPropagation();
        handle.openPage(rowId);
      }}
    >
      Open
    </button>
  );
}

// Right-clicking a row opens its menu, except where the browser's own menu is the useful one: in text being edited,
// on a link, or over text that has been selected to copy.
function rowContextMenu(rowMenu: RowMenuHandle, rowId: string, anchorOf: (row: HTMLElement) => HTMLElement | null) {
  return (event: MouseEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    // React passes on events from portals, such as a cell's editor, as if they came from inside the row.
    if (!event.currentTarget.contains(target)) return;
    if (target.isContentEditable || target.closest("input, textarea, select, a")) return;
    const selected = window.getSelection();
    if (selected && !selected.isCollapsed && selected.anchorNode && event.currentTarget.contains(selected.anchorNode)) return;
    const anchor = anchorOf(event.currentTarget);
    if (!anchor) return;
    event.preventDefault();
    // A menu opened from the keyboard has no pointer position, so it goes under the row's button instead.
    rowMenu.open(rowId, anchor, event.button === 2 ? { x: event.clientX, y: event.clientY } : undefined);
  };
}

const rowAnchor = (row: HTMLElement) => row.querySelector<HTMLElement>(".row-actions, .open-row, .card-title");

function RowActionsButton({ row, rowMenu }: { row: Row; rowMenu: RowMenuHandle }) {
  return (
    <button
      type="button"
      className="row-actions"
      aria-label={`Actions for ${row.title || "Untitled"}`}
      aria-haspopup="dialog"
      aria-expanded={rowMenu.openFor === row.id}
      onClick={(event) => {
        event.stopPropagation();
        rowMenu.open(row.id, event.currentTarget);
      }}
    >
      ⋯
    </button>
  );
}

function SelectBox({ row, selection }: { row: Row; selection: RowSelection }) {
  return <input type="checkbox" className="row-select" aria-label={`Select ${row.title || "Untitled"}`} checked={selection.ids.has(row.id)} onChange={() => selection.toggle(row.id)} />;
}

function TableRows({ rows, columns, references, handle, selection, rowMenu, newRowId, onNewRowOpened }: { rows: Row[]; columns: Property[]; references: References; handle: DatabaseHandle; selection: RowSelection; rowMenu: RowMenuHandle; newRowId: string | null; onNewRowOpened: () => void }) {
  // A checkbox or a calculated value has nothing to type, so a new row starts in the first column that does.
  const firstTyped = columns.find((property) => !isReadOnly(property) && property.type !== "checkbox");
  return (
    <>
      {rows.map((row) => (
        <tr
          key={row.id}
          className={[selection.ids.has(row.id) && "selected", rowMenu.openFor === row.id && "menu-open"].filter(Boolean).join(" ") || undefined}
          onContextMenu={rowContextMenu(rowMenu, row.id, rowAnchor)}
        >
          <td className="select-cell">
            <SelectBox row={row} selection={selection} />
          </td>
          {columns.map((property) => (
            <td key={property.id} className={property.type === "title" ? "title-cell" : undefined}>
              <EditableCell property={property} row={row} references={references} handle={handle} autoEdit={row.id === newRowId && property.id === firstTyped?.id} onAutoEdit={onNewRowOpened} />
              {property.type === "title" && (
                <span className="row-buttons">
                  {!selection.active && <RowActionsButton row={row} rowMenu={rowMenu} />}
                  <OpenButton rowId={row.id} handle={handle} />
                </span>
              )}
            </td>
          ))}
          <td className="filler" />
        </tr>
      ))}
    </>
  );
}

export function TableLayout({ view, rows, allRows, selection, references, handle, visible, onCreateRow, rowMenu, newRowId, onNewRowOpened, onChangeConfig, onEditProperty, onAddProperty }: LayoutProps) {
  const groupProperty = handle.properties.find((p) => p.id === view.config.groupBy);
  const grouped = groupRows(rows, groupProperty, references);
  const footer = view.config.footer ?? {};
  const colSpan = visible.length + 2;
  const allSelected = rows.length > 0 && rows.every((row) => selection.ids.has(row.id));
  return (
    <div className={selection.active ? "table-scroll selecting" : "table-scroll"}>
      <table className="db-table">
        <colgroup>
          <col className="select-col" />
          {visible.map((property) => (
            <col key={property.id} style={{ width: view.config.widths?.[property.id] ?? (property.type === "title" ? 280 : 180) }} />
          ))}
          <col />
        </colgroup>
        <thead>
          <tr>
            <th className="select-cell" scope="col">
              <input type="checkbox" className="row-select" aria-label="Select every row showing" checked={allSelected} onChange={() => selection.setAll(allSelected ? [] : rows.map((row) => row.id))} />
            </th>
            {visible.map((property) => (
              <th key={property.id} scope="col" className={property.type === "title" ? "title-head" : undefined}>
                <button type="button" className="column-head" onClick={(event) => onEditProperty(property.id, event.currentTarget)}>
                  {property.name}
                </button>
              </th>
            ))}
            <th className="filler">
              <button type="button" className="column-add" aria-label="Add a property" onClick={(event) => onAddProperty(event.currentTarget)}>
                +
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          {grouped
            ? grouped
                .filter((group) => group.rows.length > 0)
                .map((group) => (
                  <GroupRows key={group.key} group={group} colSpan={colSpan} columns={visible} references={references} handle={handle} selection={selection} rowMenu={rowMenu} newRowId={newRowId} onNewRowOpened={onNewRowOpened} onCreate={canAddTo(group) ? () => onCreateRow(cellsForGroup(group, groupProperty!)) : undefined} />
                ))
            : <TableRows rows={rows} columns={visible} references={references} handle={handle} selection={selection} rowMenu={rowMenu} newRowId={newRowId} onNewRowOpened={onNewRowOpened} />}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={colSpan}>
              <button type="button" className="new-row" onClick={() => onCreateRow()}>
                + New
              </button>
            </td>
          </tr>
          <tr className="footer-row">
            <td className="select-cell" />
            {visible.map((property) => (
              <td key={property.id}>
                <label className="footer-calc">
                  <span className="sr-only">Calculation for {property.name}</span>
                  <select
                    value={footer[property.id] ?? ""}
                    onChange={(event) => {
                      const { [property.id]: _removed, ...rest } = footer;
                      onChangeConfig({ footer: event.target.value ? { ...rest, [property.id]: event.target.value } : rest });
                    }}
                  >
                    {FOOTER_CHOICES.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                  {footer[property.id] && <strong>{calculate(footer[property.id]!, property, allRows)}</strong>}
                </label>
              </td>
            ))}
            <td className="filler" />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function GroupRows({ group, colSpan, columns, references, handle, selection, rowMenu, newRowId, onNewRowOpened, onCreate }: { group: RowGroup; colSpan: number; columns: Property[]; references: References; handle: DatabaseHandle; selection: RowSelection; rowMenu: RowMenuHandle; newRowId: string | null; onNewRowOpened: () => void; onCreate?: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <tr className="group-row">
        <td colSpan={colSpan}>
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span aria-hidden="true">{open ? "▾" : "▸"}</span> {group.label} <span className="cell-muted">{group.rows.length}</span>
          </button>
        </td>
      </tr>
      {open && <TableRows rows={group.rows} columns={columns} references={references} handle={handle} selection={selection} rowMenu={rowMenu} newRowId={newRowId} onNewRowOpened={onNewRowOpened} />}
      {open && onCreate && (
        <tr className="group-new">
          <td colSpan={colSpan}>
            <button type="button" className="new-row" aria-label={`New row in ${group.name}`} onClick={onCreate}>
              + New
            </button>
          </td>
        </tr>
      )}
    </>
  );
}

function CardProperties({ row, properties, references, handle }: { row: Row; properties: Property[]; references: References; handle: DatabaseHandle }) {
  return (
    <>
      {properties.map((property) => {
        const value = rawValue(property, row);
        if (isBlank(value) && property.type !== "formula") return null;
        return (
          <div key={property.id} className="card-property">
            <span className="card-property-name">{property.name}</span>
            <CellDisplay property={property} row={row} references={references} onOpenPage={handle.openPage} />
          </div>
        );
      })}
    </>
  );
}

function CardCover({ cover }: { cover: string }) {
  if (cover.startsWith("gradient:")) return <div className={`card-cover cover-gradient-${cover.slice("gradient:".length)}`} />;
  return <img className="card-cover" src={cover} alt="" loading="lazy" />;
}

// The title opens the row. On a row just made with New it first opens for typing, like a table's first cell.
function RowTitle({ row, references, handle, autoEdit, onAutoEdit }: { row: Row; references: References; handle: DatabaseHandle; autoEdit: boolean; onAutoEdit: () => void }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  useAutoEdit(anchor, autoEdit, () => {
    setEditing(true);
    onAutoEdit();
  });
  const title = handle.properties.find((p) => p.type === "title");
  return (
    <>
      <button ref={anchor} type="button" className="card-title" onClick={() => handle.openPage(row.id)}>
        {row.icon ? `${row.icon} ` : ""}
        {row.title || <span className="cell-muted">Untitled</span>}
      </button>
      {editing && title && anchor.current && (
        <Popover anchor={anchor.current} onClose={() => setEditing(false)}>
          <CellEditor property={title} row={row} references={references} handle={handle} onClose={() => setEditing(false)} />
        </Popover>
      )}
    </>
  );
}

function Card({ row, properties, references, handle, rowMenu, draggable, withCover, autoEdit, onAutoEdit }: { row: Row; properties: Property[]; references: References; handle: DatabaseHandle; rowMenu: RowMenuHandle; draggable?: boolean; withCover?: boolean; autoEdit: boolean; onAutoEdit: () => void }) {
  return (
    <article
      className="db-card"
      onContextMenu={rowContextMenu(rowMenu, row.id, rowAnchor)}
      draggable={draggable}
      onDragStart={
        draggable
          ? (event) => {
              event.dataTransfer.setData(ROW_MIME, row.id);
              event.dataTransfer.effectAllowed = "move";
            }
          : undefined
      }
    >
      {withCover && row.cover && <CardCover cover={row.cover} />}
      <RowTitle row={row} references={references} handle={handle} autoEdit={autoEdit} onAutoEdit={onAutoEdit} />
      <CardProperties row={row} properties={properties} references={references} handle={handle} />
    </article>
  );
}

export function BoardLayout({ view, rows, references, handle, visible, onCreateRow, rowMenu, newRowId, onNewRowOpened }: LayoutProps) {
  const groupProperty = handle.properties.find((p) => p.id === view.config.groupBy);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const cardProperties = visible.filter((p) => p.type !== "title" && p.id !== groupProperty?.id);
  if (!groupProperty || (groupProperty.type !== "select" && groupProperty.type !== "status" && groupProperty.type !== "multi_select")) {
    return <p className="db-empty">Boards group rows by a select or status property. Choose one under Group.</p>;
  }
  // An empty "no value" column would only push the real columns off a phone screen.
  const groups = groupRows(rows, groupProperty)!.filter((group) => group.key !== "__none" || group.rows.length > 0);
  const movable = groupProperty.type !== "multi_select";
  const onDrop = (event: DragEvent, group: RowGroup) => {
    event.preventDefault();
    setDropTarget(null);
    const rowId = event.dataTransfer.getData(ROW_MIME);
    if (rowId && movable) void handle.setCell(rowId, groupProperty.id, group.value);
  };
  return (
    <div className="board">
      {groups.map((group) => (
        <section
          key={group.key}
          className={dropTarget === group.key ? "board-column drop" : "board-column"}
          aria-label={typeof group.label === "string" ? group.label : undefined}
          onDragOver={(event) => {
            if (!movable) return;
            event.preventDefault();
            setDropTarget(group.key);
          }}
          onDragLeave={() => setDropTarget(null)}
          onDrop={(event) => onDrop(event, group)}
        >
          <header>
            {group.label} <span className="cell-muted">{group.rows.length}</span>
          </header>
          {group.rows.map((row) => (
            <Card key={row.id} row={row} properties={cardProperties} references={references} handle={handle} rowMenu={rowMenu} draggable={movable} autoEdit={row.id === newRowId} onAutoEdit={onNewRowOpened} />
          ))}
          <button type="button" className="new-row" onClick={() => onCreateRow(cellsForGroup(group, groupProperty))}>
            + New
          </button>
        </section>
      ))}
    </div>
  );
}

export function ListLayout({ view, rows, selection, onTick, isTicked, references, handle, visible, onCreateRow, rowMenu, newRowId, onNewRowOpened }: LayoutProps) {
  const shown = visible.filter((p) => p.type !== "title");
  const groupProperty = handle.properties.find((p) => p.id === view.config.groupBy);
  const groups = groupRows(rows, groupProperty, references)?.filter((group) => group.rows.length > 0);
  const renderRow = (row: Row) => (
    <div
      key={row.id}
      className={["list-row", selection.ids.has(row.id) && "selected", rowMenu.openFor === row.id && "menu-open"].filter(Boolean).join(" ")}
      onContextMenu={rowContextMenu(rowMenu, row.id, rowAnchor)}
    >
      {selection.active && <SelectBox row={row} selection={selection} />}
      {onTick && !selection.active && (isTicked?.(row) ? <span className="row-tick done" aria-label="Done" role="img" /> : <button type="button" className="row-tick" aria-label={`Mark ${row.title || "Untitled"} done`} onClick={() => onTick(row)} />)}
      <RowTitle row={row} references={references} handle={handle} autoEdit={row.id === newRowId} onAutoEdit={onNewRowOpened} />
      <div className="list-properties">
        <CardProperties row={row} properties={shown} references={references} handle={handle} />
      </div>
      {!selection.active && <RowActionsButton row={row} rowMenu={rowMenu} />}
    </div>
  );
  return (
    <div className="db-list">
      {groups
        ? groups.map((group) => (
            <section key={group.key} className="list-group">
              <h3>
                {group.label} <span className="cell-muted">{group.rows.length}</span>
                {/* A small + in the heading, so seven groups don't cost a phone screen of buttons. */}
                {canAddTo(group) && (
                  <button type="button" className="group-add" aria-label={`New row in ${group.name}`} title={`New row in ${group.name}`} onClick={() => onCreateRow(cellsForGroup(group, groupProperty!))}>
                    +
                  </button>
                )}
              </h3>
              {group.rows.map(renderRow)}
            </section>
          ))
        : rows.map(renderRow)}
      <button type="button" className="new-row" onClick={() => onCreateRow()}>
        + New
      </button>
    </div>
  );
}

export function GalleryLayout({ rows, references, handle, visible, onCreateRow, rowMenu, newRowId, onNewRowOpened }: LayoutProps) {
  const shown = visible.filter((p) => p.type !== "title");
  return (
    <div className="gallery">
      {rows.map((row) => (
        <Card key={row.id} row={row} properties={shown} references={references} handle={handle} rowMenu={rowMenu} withCover autoEdit={row.id === newRowId} onAutoEdit={onNewRowOpened} />
      ))}
      <button type="button" className="gallery-new" onClick={() => onCreateRow()}>
        + New
      </button>
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

// The day a value falls on here, which for a timed value isn't always the one written in it.
function parseDay(value: string): Date {
  const local = dayOf(value);
  return new Date(local.getFullYear(), local.getMonth(), local.getDate());
}

function writtenDay(value: string): Date {
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return new Date(year!, month! - 1, day!);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function DateSetupNote() {
  return <p className="db-empty">This layout needs a date property. Add one, then choose it under Layout.</p>;
}

export function CalendarLayout({ view, rows, handle, onCreateRow, rowMenu }: LayoutProps) {
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [dropDay, setDropDay] = useState<string | null>(null);
  const property = handle.properties.find((p) => p.id === view.config.dateProperty && p.type === "date");

  const byDay = useMemo(() => {
    const map = new Map<string, Row[]>();
    if (!property) return map;
    for (const row of rows) {
      const date = row.cells[property.id] as { start: string; end?: string } | undefined;
      if (!date) continue;
      const start = parseDay(date.start);
      const end = date.end ? parseDay(date.end) : start;
      // Capped so a mistyped year can't produce thousands of entries.
      for (let day = start, count = 0; day <= end && count < 370; day = addDays(day, 1), count += 1) {
        const key = dayKey(day);
        map.set(key, [...(map.get(key) ?? []), row]);
      }
    }
    return map;
  }, [rows, property]);

  if (!property) return <DateSetupNote />;

  const firstCell = addDays(month, -month.getDay());
  const cells = Array.from({ length: 42 }, (_, index) => addDays(firstCell, index));
  const today = dayKey(new Date());
  const reschedule = (rowId: string, day: string) => {
    const row = rows.find((candidate) => candidate.id === rowId);
    const date = row?.cells[property.id] as { start: string; end?: string } | undefined;
    if (!date) {
      void handle.setCell(rowId, property.id, { start: day });
      return;
    }
    // Only the day moves: anything after it in the value, like a time and offset, stays as written.
    const moved = Math.round((parseDay(day).getTime() - parseDay(date.start).getTime()) / 86_400_000);
    const shift = (value: string) => `${dayKey(addDays(writtenDay(value), moved))}${value.slice(10)}`;
    void handle.setCell(rowId, property.id, { start: shift(date.start), ...(date.end ? { end: shift(date.end) } : {}) });
  };

  return (
    <div className="calendar">
      <div className="date-nav">
        <strong>{month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</strong>
        <button type="button" aria-label="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>
          ‹
        </button>
        <button type="button" onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}>
          Today
        </button>
        <button type="button" aria-label="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>
          ›
        </button>
      </div>
      <div className="calendar-grid" role="grid" aria-label={month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}>
        {cells.map((day) => {
          const key = dayKey(day);
          const classes = ["calendar-day"];
          if (day.getMonth() !== month.getMonth()) classes.push("outside");
          if (key === today) classes.push("today");
          if (dropDay === key) classes.push("drop");
          return (
            <div
              key={key}
              role="gridcell"
              data-day={key}
              className={classes.join(" ")}
              onDragOver={(event) => {
                event.preventDefault();
                setDropDay(key);
              }}
              onDragLeave={() => setDropDay(null)}
              onDrop={(event) => {
                event.preventDefault();
                setDropDay(null);
                const rowId = event.dataTransfer.getData(ROW_MIME);
                if (rowId) reschedule(rowId, key);
              }}
            >
              <div className="calendar-day-head">
                <span>{day.getDate()}</span>
                <button type="button" aria-label={`New row on ${key}`} onClick={() => onCreateRow({ [property.id]: { start: key } })}>
                  +
                </button>
              </div>
              {(byDay.get(key) ?? []).slice(0, 6).map((row) => (
                <button
                  key={row.id}
                  type="button"
                  className="calendar-item"
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.setData(ROW_MIME, row.id);
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  onClick={() => handle.openPage(row.id)}
                  onContextMenu={rowContextMenu(rowMenu, row.id, (item) => item)}
                >
                  {row.title || "Untitled"}
                </button>
              ))}
              {(byDay.get(key)?.length ?? 0) > 6 && <span className="cell-muted calendar-more">{byDay.get(key)!.length - 6} more</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const TIMELINE_DAYS = 92;
const DAY_MS = 86_400_000;
// Past about a year and a half, months are too close together to read.
const YEARS_FROM_DAYS = 540;

const defaultTimeline = () => ({ start: addDays(new Date(), -14), days: TIMELINE_DAYS });
const daysBetween = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / DAY_MS);

function timelineTicks(start: Date, days: number): Date[] {
  const end = addDays(start, days);
  if (days < YEARS_FROM_DAYS) {
    const months: Date[] = [];
    for (let month = new Date(start.getFullYear(), start.getMonth() + 1, 1); month < end; month = new Date(month.getFullYear(), month.getMonth() + 1, 1)) months.push(month);
    return [start, ...months];
  }
  const years = days / 365;
  const step = years > 80 ? 20 : years > 40 ? 10 : years > 15 ? 5 : years > 8 ? 2 : 1;
  const ticks: Date[] = [];
  for (let year = Math.ceil(start.getFullYear() / step) * step; new Date(year, 0, 1) < end; year += step) ticks.push(new Date(year, 0, 1));
  return ticks;
}

export function TimelineLayout({ view, rows, handle, rowMenu }: LayoutProps) {
  const [chosen, setChosen] = useState<{ start: Date; days: number } | null>(null);
  const property = handle.properties.find((p) => p.id === view.config.dateProperty && p.type === "date");
  const dated = useMemo(
    () =>
      property
        ? rows.flatMap((row) => {
            const date = row.cells[property.id] as { start: string; end?: string } | undefined;
            return date ? [{ row, from: parseDay(date.start), to: parseDay(date.end ?? date.start) }] : [];
          })
        : [],
    [rows, property],
  );
  // Opens on everything there is, so rows from years ago aren't hiding off to one side of the coming weeks.
  const fitted = useMemo(() => {
    const standard = defaultTimeline();
    const standardEnd = addDays(standard.start, standard.days);
    if (dated.every(({ from, to }) => from >= standard.start && to < standardEnd)) return standard;
    const first = new Date(Math.min(...dated.map(({ from }) => from.getTime())));
    const last = new Date(Math.max(...dated.map(({ to }) => to.getTime())));
    const span = Math.max(TIMELINE_DAYS, daysBetween(first, last));
    const margin = Math.ceil(span * 0.04) + 1;
    return { start: addDays(first, -margin), days: span + margin * 2 };
  }, [dated]);
  if (!property) return <DateSetupNote />;

  const { start, days } = chosen ?? fitted;
  const dayNumber = (date: Date) => daysBetween(start, date);
  const inRange = dated.filter(({ from, to }) => dayNumber(to) >= 0 && dayNumber(from) < days);
  const showYears = days >= YEARS_FROM_DAYS;
  const shift = Math.max(1, Math.round(days / 3));

  return (
    <div className="timeline">
      <div className="date-nav">
        <strong>
          {start.toLocaleDateString(undefined, showYears ? { year: "numeric" } : { month: "short", day: "numeric" })} – {addDays(start, days - 1).toLocaleDateString(undefined, showYears ? { year: "numeric" } : { month: "short", day: "numeric", year: "numeric" })}
        </strong>
        <button type="button" aria-label="Earlier" onClick={() => setChosen({ start: addDays(start, -shift), days })}>
          ‹
        </button>
        <button type="button" onClick={() => setChosen(defaultTimeline())}>
          Today
        </button>
        <button type="button" onClick={() => setChosen(null)}>
          Fit all
        </button>
        <button type="button" aria-label="Later" onClick={() => setChosen({ start: addDays(start, shift), days })}>
          ›
        </button>
      </div>
      <div className="timeline-scale" aria-hidden="true">
        {timelineTicks(start, days).map((day) => (
          <span key={dayKey(day)} style={{ left: `${(dayNumber(day) / days) * 100}%` }}>
            {day.toLocaleDateString(undefined, showYears ? { year: "numeric" } : { month: "short" })}
          </span>
        ))}
      </div>
      {inRange.length === 0 && <p className="db-empty">Nothing is scheduled in this range. {dated.length > 0 && `${dated.length} dated rows fall outside it.`}</p>}
      {inRange.map(({ row, from, to }) => {
        const left = Math.max(0, dayNumber(from));
        const right = Math.min(days - 1, dayNumber(to));
        // The title runs past a short bar, so one near the right edge puts it on the left to keep it on screen.
        const nearEnd = left / days > 0.6;
        return (
          <div key={row.id} className="timeline-row">
            <button
              type="button"
              className={nearEnd ? "timeline-bar near-end" : "timeline-bar"}
              style={{ left: `${(left / days) * 100}%`, width: `max(${((right - left + 1) / days) * 100}%, 8px)` }}
              onClick={() => handle.openPage(row.id)}
              onContextMenu={rowContextMenu(rowMenu, row.id, (bar) => bar)}
            >
              <span>{row.title || "Untitled"}</span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
