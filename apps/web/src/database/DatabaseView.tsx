import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { api, type BulkAction, type DatabaseInfo, type FilterGroup, type FilterRule, type Page, type Property, type PropertyConfig, type References, type Row, type View, type ViewConfig, type ViewType } from "../api";
import { onReturn } from "../build";
import { ChooseDatabaseDialog } from "../PageMenu";
import { CellEditor, Popover, isReadOnly, useCellWriter, useIsPhone, withCell, type DatabaseHandle } from "./cells";
import { BoardLayout, CalendarLayout, GalleryLayout, ListLayout, TableLayout, TimelineLayout, type LayoutProps, type RowMenuHandle, type RowSelection } from "./layouts";
import { FilterMenu, LayoutMenu, NewPropertyMenu, NewViewMenu, PropertiesMenu, PropertyMenu, RowMenu, SortMenu } from "./menus";

const LAYOUTS: Record<ViewType, ComponentType<LayoutProps>> = {
  table: TableLayout,
  board: BoardLayout,
  list: ListLayout,
  gallery: GalleryLayout,
  calendar: CalendarLayout,
  timeline: TimelineLayout,
};

// Another device's edits show up on this timer, or as soon as the tab regains focus.
const REFRESH_MS = 20_000;

type OpenMenu =
  | { kind: "filter" | "sort" | "properties" | "layout" | "newView" | "newProperty" | "views" | "more" | "bulkEdit" | "bulkMove"; anchor: HTMLElement }
  | { kind: "property"; propertyId: string; anchor: HTMLElement }
  // `serial` gives each opening its own panel, because a panel finds its place only when it first appears.
  | { kind: "row"; rowId: string; anchor: HTMLElement; at?: { x: number; y: number }; serial: number }
  | { kind: "rowMove"; rowId: string; anchor: HTMLElement };

const LIMITABLE: ViewType[] = ["table", "list", "gallery"];
const DONE_NAME = /^(done|complete|completed)\b/i;
const UNDO_MS = 6000;

// A row can be ticked off if it has a Status with a done choice, or a Done checkbox.
function tickFor(properties: Property[], row: Row): { propertyId: string; value: unknown; isDone: boolean } | null {
  const status = properties.find((property) => (property.type === "select" || property.type === "status") && property.name.toLowerCase() === "status");
  const done = status?.config.options?.find((option) => DONE_NAME.test(option.name));
  if (status && done) return { propertyId: status.id, value: done.id, isDone: row.cells[status.id] === done.id };
  const box = properties.find((property) => property.type === "checkbox" && property.name.toLowerCase() === "done");
  return box ? { propertyId: box.id, value: true, isDone: row.cells[box.id] === true } : null;
}

interface DatabaseViewProps {
  databaseId: string;
  lockedViewId?: string;
  onOpenPage: (id: string) => void;
  onError: (message: string) => void;
}

function rememberedView(databaseId: string): string | null {
  try {
    return localStorage.getItem(`homebase.view.${databaseId}`);
  } catch {
    return null;
  }
}

function rememberView(databaseId: string, viewId: string): void {
  try {
    localStorage.setItem(`homebase.view.${databaseId}`, viewId);
  } catch {
    // Only a convenience: without it, the first view opens next time.
  }
}

const countRules = (group: FilterGroup | null | undefined): number =>
  (group?.rules ?? []).reduce((total, rule) => total + ("rules" in rule ? countRules(rule) : 1), 0);

// Two views can share a name, so the layout tells them apart without renaming anything.
function viewLabels(views: View[]): Map<string, string> {
  const named = new Map<string, number>();
  for (const view of views) named.set(view.name, (named.get(view.name) ?? 0) + 1);
  const labels = new Map<string, string>();
  const taken = new Set<string>();
  for (const view of views) {
    const base = named.get(view.name)! > 1 ? `${view.name} (${view.type})` : view.name;
    let label = base;
    for (let n = 2; taken.has(label); n++) label = `${base} ${n}`;
    taken.add(label);
    labels.set(view.id, label);
  }
  return labels;
}

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

function relativeDay(value: string): string | null {
  const date = new Date();
  switch (value) {
    case "today":
      return dayKey(date);
    case "tomorrow":
      date.setDate(date.getDate() + 1);
      return dayKey(date);
    case "yesterday":
      date.setDate(date.getDate() - 1);
      return dayKey(date);
    case "one_week_ago":
      date.setDate(date.getDate() - 7);
      return dayKey(date);
    case "one_week_from_now":
      date.setDate(date.getDate() + 7);
      return dayKey(date);
    case "one_month_ago":
      date.setMonth(date.getMonth() - 1);
      return dayKey(date);
    case "one_month_from_now":
      date.setMonth(date.getMonth() + 1);
      return dayKey(date);
    default:
      return null;
  }
}

// A day this rule accepts, or null if it doesn't name one.
function dayForRule(rule: FilterRule): string | null {
  if (typeof rule.value !== "string") return null;
  const named = relativeDay(rule.value) ?? (/^\d{4}-\d{2}-\d{2}/.test(rule.value) ? rule.value.slice(0, 10) : null);
  if (!named || !["is", "gte", "lte", "gt", "lt"].includes(rule.operator)) return null;
  if (rule.operator !== "gt" && rule.operator !== "lt") return named;
  const [year, month, day] = named.split("-").map(Number);
  return dayKey(new Date(year!, month! - 1, day! + (rule.operator === "gt" ? 1 : -1)));
}

// A new row should fill in what the view filters on, or it would vanish from the view that made it.
function cellsFromFilter(filter: FilterGroup | null | undefined, properties: Property[]): Record<string, unknown> {
  if (filter?.op !== "and") return {};
  const cells: Record<string, unknown> = {};
  for (const rule of filter.rules) {
    if ("rules" in rule) {
      Object.assign(cells, cellsFromFilter(rule, properties));
      continue;
    }
    const type = properties.find((property) => property.id === rule.propertyId)?.type;
    if (rule.value === undefined || rule.value === "" || rule.value === null) continue;
    if (type === "date") {
      const day = dayForRule(rule);
      if (day) cells[rule.propertyId] = { start: day };
    }
    if (rule.operator === "is" && (type === "select" || type === "status" || type === "checkbox" || type === "text" || type === "url" || type === "email" || type === "phone" || type === "number")) cells[rule.propertyId] = rule.value;
    if (rule.operator === "contains" && type === "multi_select") cells[rule.propertyId] = Array.isArray(rule.value) ? rule.value : [rule.value];
    if (rule.operator === "contains" && (type === "text" || type === "url" || type === "email" || type === "phone")) cells[rule.propertyId] = rule.value;
  }
  return cells;
}

// Calendars and timelines show rows by date, so a new row with no date would have nowhere to appear.
function cellsForNewRow(view: View, properties: Property[]): Record<string, unknown> {
  const cells = cellsFromFilter(view.config.filter, properties);
  const dateProperty = view.config.dateProperty;
  if ((view.type === "calendar" || view.type === "timeline") && dateProperty && cells[dateProperty] === undefined) cells[dateProperty] = { start: dayKey(new Date()) };
  return cells;
}

const TAB_GAP = 2;
const ADD_WIDTH = 34;
const MORE_WIDTH = 84;

// Measures hidden copies of every tab, so the row can show as many as fit and hand the rest to a menu.
function useFittingTabs(views: View[], labels: Map<string, string>, activeId: string) {
  const row = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState<{ room: number; widths: number[] } | null>(null);

  useLayoutEffect(() => {
    if (!row.current || !measure.current) return;
    const widths = [...measure.current.children].map((tab) => (tab as HTMLElement).offsetWidth + TAB_GAP);
    const read = () => setSpace({ room: (row.current?.clientWidth ?? 0) - ADD_WIDTH, widths });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(row.current);
    return () => observer.disconnect();
    // Label text is what changes a tab's width.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [[...labels.values()].join("\n")]);

  const shown = useMemo(() => {
    if (!space || space.widths.length !== views.length) return views;
    const { room, widths } = space;
    if (widths.reduce((sum, width) => sum + width, 0) <= room) return views;
    // The open view always keeps a tab, so its width is set aside before filling the rest in order.
    const activeIndex = views.findIndex((view) => view.id === activeId);
    const kept = new Set([activeIndex]);
    let used = MORE_WIDTH + (widths[activeIndex] ?? 0);
    for (const [index, width] of widths.entries()) {
      if (index === activeIndex) continue;
      if (used + width > room) break;
      used += width;
      kept.add(index);
    }
    return views.filter((_, index) => kept.has(index));
  }, [space, views, activeId]);

  return { row, measure, shown, overflow: views.filter((view) => !shown.includes(view)) };
}

function ViewTabs({ views, labels, activeId, onSelect, onAdd, onMore }: { views: View[]; labels: Map<string, string>; activeId: string; onSelect: (id: string) => void; onAdd: (anchor: HTMLElement) => void; onMore: (anchor: HTMLElement) => void }) {
  const { row, measure, shown, overflow } = useFittingTabs(views, labels, activeId);
  return (
    <div className="view-tabs" ref={row}>
      <div className="view-tabs-measure" ref={measure} aria-hidden="true">
        {views.map((view) => (
          <span key={view.id} className="view-tab active">
            {labels.get(view.id)}
          </span>
        ))}
      </div>
      <div role="tablist" aria-label="Views" className="view-tabs-row">
        {shown.map((view) => (
          <button key={view.id} type="button" role="tab" aria-selected={view.id === activeId} className={view.id === activeId ? "view-tab active" : "view-tab"} onClick={() => onSelect(view.id)}>
            {labels.get(view.id)}
          </button>
        ))}
      </div>
      {overflow.length > 0 && (
        <button type="button" className="view-tab" aria-haspopup="dialog" onClick={(event) => onMore(event.currentTarget)}>
          {overflow.length} more
        </button>
      )}
      <button type="button" className="view-tab" aria-label="Add a view" onClick={(event) => onAdd(event.currentTarget)}>
        +
      </button>
    </div>
  );
}

function BulkEditMenu({ properties, selected, handle, onApply }: { properties: Property[]; selected: number; handle: DatabaseHandle; onApply: (propertyId: string, value: unknown) => void }) {
  const editable = properties.filter((property) => !isReadOnly(property) && property.type !== "title" && property.type !== "relation");
  const [propertyId, setPropertyId] = useState(editable[0]?.id ?? "");
  const property = editable.find((candidate) => candidate.id === propertyId);
  if (!property) return <p className="popover-note">This table has no columns that can be set together.</p>;
  // The editor works on one row at a time, so an empty one stands in for all of them.
  const blank: Row = { id: "bulk", title: "", icon: null, cover: null, position: 0, created_at: 0, updated_at: 0, cells: {}, computed: {} };
  const bulkHandle: DatabaseHandle = { ...handle, setCell: async (_row, id, value) => onApply(id, value) };
  return (
    <div className="menu-form">
      <label>
        Set for {selected} {selected === 1 ? "row" : "rows"}
        <select value={propertyId} onChange={(event) => setPropertyId(event.target.value)}>
          {editable.map((candidate) => (
            <option key={candidate.id} value={candidate.id}>
              {candidate.name}
            </option>
          ))}
        </select>
      </label>
      {property.type === "checkbox" ? (
        <div className="popover-actions">
          <button type="button" onClick={() => onApply(property.id, true)}>
            Tick
          </button>
          <button type="button" onClick={() => onApply(property.id, false)}>
            Untick
          </button>
        </div>
      ) : (
        <CellEditor key={property.id} property={property} row={blank} references={{}} handle={bulkHandle} onClose={() => undefined} />
      )}
    </div>
  );
}

export function DatabaseView({ databaseId, lockedViewId, onOpenPage, onError }: DatabaseViewProps) {
  const [info, setInfo] = useState<DatabaseInfo | null>(null);
  // A link to a view opens that view, whatever was open last time.
  const [activeId, setActiveId] = useState<string | null>(() => (lockedViewId ? null : (new URLSearchParams(location.search).get("view") ?? rememberedView(databaseId))));
  const [rows, setRows] = useState<Row[] | null>(null);
  const [references, setReferences] = useState<References>({});
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const [sameTableAbove, setSameTableAbove] = useState(false);
  const requestId = useRef(0);
  const phone = useIsPhone();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [selecting, setSelecting] = useState(false);
  const [confirmingTrash, setConfirmingTrash] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [added, setAdded] = useState<string[]>([]);
  // Kept with its view, so switching to another view of the same rows doesn't open an editor there.
  const [newRow, setNewRow] = useState<{ viewId: string; rowId: string } | null>(null);
  const [allPages, setAllPages] = useState<Page[]>([]);
  const [undoable, setUndoable] = useState<{ label: string; undo: () => Promise<unknown> } | null>(null);

  useEffect(() => {
    if (!undoable) return;
    const timer = setTimeout(() => setUndoable(null), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undoable]);

  const fail = useCallback((message: string) => (error: Error) => onError(`${message}: ${error.message}`), [onError]);

  const view: View | undefined = useMemo(
    () => lockedViewId
      ? info?.views.find((candidate) => candidate.id === lockedViewId)
      : info?.views.find((candidate) => candidate.id === activeId) ?? info?.views[0],
    [info, activeId, lockedViewId],
  );
  const viewId = view?.id;

  const loadRows = useCallback(async (): Promise<Row[] | null> => {
    if (!viewId) return null;
    // Responses can arrive out of order, so only the newest request may update the screen.
    const id = (requestId.current += 1);
    try {
      const result = await api.rows(databaseId, viewId);
      if (id !== requestId.current) return null;
      setRows(result.rows);
      setReferences(result.references);
      return result.rows;
    } catch (error) {
      fail("Couldn't load the rows")(error as Error);
      return null;
    }
  }, [databaseId, viewId, fail]);

  useEffect(() => {
    api.database(databaseId).then(setInfo, fail("Couldn't load the database"));
  }, [databaseId, fail]);

  useEffect(() => {
    void loadRows();
    // The columns and their options come along too, so a new option from another device doesn't show as a blank.
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      api.database(databaseId).then((next) => {
        setInfo(next);
        if (!lockedViewId || next.views.some((candidate) => candidate.id === lockedViewId)) void loadRows();
      }, fail("Couldn't load the database"));
    };
    const timer = setInterval(refresh, REFRESH_MS);
    const stopOnReturn = onReturn(refresh);
    return () => {
      clearInterval(timer);
      stopOnReturn();
    };
  }, [loadRows, databaseId, lockedViewId, fail]);

  const loaded = info !== null;
  useLayoutEffect(() => {
    if (!lockedViewId) return;
    const block = root.current?.closest(".database-block");
    const body = block?.closest(".editor-body");
    if (!body) return;
    const check = () => {
      const first = body.querySelector(`.database-block[data-database="${databaseId}"]`);
      setSameTableAbove(Boolean(first && first !== block));
    };
    check();
    // Blocks get moved and removed, and the name belongs on whichever view is first by then.
    const watcher = new MutationObserver(check);
    watcher.observe(body, { childList: true });
    return () => watcher.disconnect();
  }, [loaded, lockedViewId, databaseId]);

  useEffect(() => {
    setSelected(new Set());
    setSelecting(false);
    setShowAll(false);
    setAdded([]);
  }, [viewId]);

  const limit = view && LIMITABLE.includes(view.type) ? (view.config.rowLimit ?? null) : null;
  const limited = rows !== null && limit !== null && rows.length > limit && !showAll;
  // Rows added during this visit stay at the bottom, where they were added, even if the view's sort would put them
  // first. They take their sorted places when the view is next opened.
  const shownRows = useMemo(() => {
    if (rows === null) return [];
    const ordered = added.length === 0 ? rows : [...rows.filter((row) => !added.includes(row.id)), ...added.flatMap((id) => rows.find((row) => row.id === id) ?? [])];
    return limited ? ordered.slice(0, limit) : ordered;
  }, [rows, added, limited, limit]);

  // A row that left the view or went out of sight can't stay quietly selected, or the next action would include it.
  useEffect(() => {
    setSelected((previous) => {
      const present = new Set(shownRows.map((row) => row.id));
      const kept = [...previous].filter((id) => present.has(id));
      return kept.length === previous.size ? previous : new Set(kept);
    });
  }, [shownRows]);

  const properties = useMemo(() => info?.properties ?? [], [info]);

  const writeCell = useCellWriter(async (rowId, propertyId, value) => {
    try {
      const result = await api.setCell(rowId, propertyId, value);
      setReferences((previous) => ({ ...previous, ...result.references }));
      setRows((previous) => previous?.map((row) => (row.id === rowId ? result.row : row)) ?? null);
    } catch (error) {
      onError(`Couldn't save that: ${(error as Error).message}`);
    }
    // A changed value may move the row in or out of the filter, or between sorted positions.
    void loadRows();
  });

  const handle: DatabaseHandle = useMemo(
    () => ({
      properties,
      openPage: onOpenPage,
      onError,
      setCell: (rowId, propertyId, value) => {
        const property = properties.find((candidate) => candidate.id === propertyId);
        if (property) setRows((previous) => previous?.map((row) => (row.id === rowId ? withCell(row, property, value) : row)) ?? null);
        return writeCell(rowId, propertyId, value);
      },
      changeProperty: async (id, patch) => {
        try {
          const property = await api.updateProperty(id, patch);
          setInfo((previous) => previous && { ...previous, properties: previous.properties.map((other) => (other.id === id ? property : other)) });
          void loadRows();
          return property;
        } catch (error) {
          onError(`Couldn't change the property: ${(error as Error).message}`);
          return null;
        }
      },
    }),
    [properties, onOpenPage, onError, loadRows, writeCell],
  );

  const changeConfig = useCallback(
    (config: ViewConfig) => {
      if (!view) return;
      // A new sort or grouping is a choice about where rows go, so the rows just added take their places too.
      if ("sort" in config || "groupBy" in config) setAdded([]);
      const merged: View = { ...view, config: { ...view.config, ...config } };
      setInfo((previous) => previous && { ...previous, views: previous.views.map((other) => (other.id === view.id ? merged : other)) });
      api.updateView(view.id, { config }).then(() => void loadRows(), fail("Couldn't save the view"));
    },
    [view, loadRows, fail],
  );

  if (info && lockedViewId && !view) {
    return (
      <p className="db-empty">
        This view was removed. <a href={`/p/${databaseId}`} onClick={(event) => { event.preventDefault(); onOpenPage(databaseId); }}>Open database</a>
      </p>
    );
  }
  if (!info || !view) return <p className="db-empty">Loading</p>;

  const titleProperty = properties.find((p) => p.type === "title");
  const visible = view.config.visibleProperties
    ? view.config.visibleProperties.flatMap((id) => properties.find((p) => p.id === id) ?? [])
    : properties;
  // A table always keeps its title column, because that's the way into each row.
  const columns = view.type === "table" && titleProperty && !visible.includes(titleProperty) ? [titleProperty, ...visible] : visible;
  // A table needs more width than a phone has, so there each row becomes a card instead.
  const Layout = phone && view.type === "table" ? ListLayout : LAYOUTS[view.type];
  const ruleCount = countRules(view.config.filter);
  const labels = viewLabels(info.views);
  const sortCount = view.config.sort?.length ?? 0;

  const toggle = (next: OpenMenu) =>
    setMenu((current) => (current && current.kind === next.kind && current.anchor === next.anchor ? null : next));

  const createRow = (cells?: Record<string, unknown>) => {
    const filled = cellsForNewRow(view, properties);
    // A group's tag joins the tags the filter asks for, or the row would fail the filter and leave the view.
    for (const [propertyId, value] of Object.entries(cells ?? {})) {
      const already = filled[propertyId];
      filled[propertyId] = Array.isArray(value) && Array.isArray(already) ? [...new Set([...already, ...value])] : value;
    }
    api.createRow(info.database.id, { cells: filled }).then(async (result) => {
      const shown = await loadRows();
      // The view filters on something that couldn't be filled in. Opening the row means it can't be lost, and
      // repeat clicks can't pile up rows nobody can see.
      if (shown && !shown.some((row) => row.id === result.row.id)) onOpenPage(result.row.id);
      else {
        setAdded((previous) => [...previous, result.row.id]);
        setShowAll(true);
        setNewRow({ viewId: view.id, rowId: result.row.id });
      }
    }, fail("Couldn't add the row"));
  };

  const rowMenu: RowMenuHandle = {
    openFor: menu?.kind === "row" ? menu.rowId : null,
    open: (rowId, anchor, at) =>
      setMenu((current) =>
        // The ⋯ of a row whose menu is open closes it again.
        current?.kind === "row" && current.rowId === rowId && !at && current.anchor === anchor ? null : { kind: "row", rowId, anchor, at, serial: (current?.kind === "row" ? current.serial : 0) + 1 },
      ),
  };
  const menuRow = menu?.kind === "row" ? rows?.find((row) => row.id === menu.rowId) : undefined;
  const groupProperty = properties.find((property) => property.id === view.config.groupBy && !isReadOnly(property) && property.type !== "title");

  const duplicateRow = (row: Row) => {
    setMenu(null);
    api.duplicatePage(row.id).then((copy) => {
      // The copy is placed right after the original, so one held at the bottom keeps its copy beside it.
      setAdded((previous) => (previous.includes(row.id) ? previous.flatMap((id) => (id === row.id ? [id, copy.id] : [id])) : previous));
      setShowAll(true);
      void loadRows();
    }, fail("Couldn't duplicate the row"));
  };

  const trashRow = (row: Row) => {
    setMenu(null);
    api.trashPage(row.id).then(() => {
      setUndoable({ label: `Moved to trash: ${row.title || "Untitled"}`, undo: () => api.restorePage(row.id) });
      void loadRows();
    }, fail("Couldn't move the row to trash"));
  };

  const selectView = (id: string) => {
    if (!lockedViewId) rememberView(info.database.id, id);
    setActiveId(id);
    setMenu(null);
  };

  const createView = (type: ViewType) => {
    api.createView(info.database.id, { type }).then((created) => {
      setInfo((previous) => previous && { ...previous, views: [...previous.views, created] });
      selectView(created.id);
    }, fail("Couldn't add the view"));
  };

  const changeView = (patch: { name?: string; type?: ViewType }) => {
    // A new layout may need something the old one didn't, so sensible defaults come along with it.
    const config: ViewConfig = {};
    if (patch.type === "board" && !view.config.groupBy) config.groupBy = properties.find((p) => p.type === "status" || p.type === "select")?.id ?? null;
    if ((patch.type === "calendar" || patch.type === "timeline") && !view.config.dateProperty) config.dateProperty = properties.find((p) => p.type === "date")?.id ?? null;
    api.updateView(view.id, { ...patch, config }).then((updated) => {
      setInfo((previous) => previous && { ...previous, views: previous.views.map((other) => (other.id === updated.id ? updated : other)) });
    }, fail("Couldn't change the view"));
  };

  const deleteView = () => {
    api.deleteView(view.id).then(() => {
      setInfo((previous) => previous && { ...previous, views: previous.views.filter((other) => other.id !== view.id) });
      setActiveId(null);
      setMenu(null);
    }, fail("Couldn't delete the view"));
  };

  const addProperty = (input: { name?: string; type: string; config?: PropertyConfig }) => {
    api.createProperty(info.database.id, input).then((property: Property) => {
      setInfo((previous) => previous && { ...previous, properties: [...previous.properties, property] });
      if (view.config.visibleProperties) changeConfig({ visibleProperties: [...view.config.visibleProperties, property.id] });
      else void loadRows();
      setMenu(null);
    }, fail("Couldn't add the property"));
  };

  const deleteProperty = (id: string) => {
    api.deleteProperty(id).then(() => {
      setMenu(null);
      void api.database(info.database.id).then(setInfo);
      void loadRows();
    }, fail("Couldn't delete the property"));
  };

  const editing = menu?.kind === "property" ? properties.find((p) => p.id === menu.propertyId) : undefined;

  const selection: RowSelection = {
    ids: selected,
    active: selecting || selected.size > 0,
    toggle: (id) =>
      setSelected((previous) => {
        const next = new Set(previous);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    setAll: (ids) => setSelected(new Set(ids)),
  };

  const tick = (row: Row) => {
    const found = tickFor(properties, row);
    if (!found || found.isDone) return;
    api.completeRow(row.id, found.propertyId, found.value).then(({ undo }) => {
      setUndoable({ label: `Done: ${row.title || "Untitled"}`, undo: () => api.undoComplete(row.id, undo) });
      void loadRows();
    }, fail("Couldn't tick that off"));
  };

  const runBulk = (action: BulkAction) => {
    const ids = [...selected];
    setMenu(null);
    setConfirmingTrash(false);
    api.bulkRows(ids, action).then((result) => {
      if (result.blocked.length > 0) onError(`${result.changed} moved. ${result.blocked.length} couldn't: ${result.blocked[0]!.reason}`);
      setSelected(new Set());
      setSelecting(false);
      void loadRows();
    }, fail("Couldn't change those rows"));
  };

  return (
    <div className="database" ref={root}>
      <div className="db-toolbar">
        {lockedViewId ? (
          <a className="view-picker inline-view-name" href={`/p/${databaseId}`} title={`Open ${info.database.title || "Untitled"}`} aria-label={`Open ${info.database.title || "Untitled"}`} onClick={(event) => { event.preventDefault(); onOpenPage(databaseId); }}>
            {/* The heading above usually names the view, so this says which table it comes from, once a page, and opens it. */}
            <span>{sameTableAbove ? "↗" : `${info.database.title || "Untitled"} ↗`}</span>
          </a>
        ) : phone ? (
          <button type="button" className="view-picker" aria-haspopup="dialog" aria-label={`View: ${labels.get(view.id)}`} onClick={(event) => toggle({ kind: "views", anchor: event.currentTarget })}>
            <span>{labels.get(view.id)}</span>
            <span aria-hidden="true">▾</span>
          </button>
        ) : (
          <ViewTabs
            views={info.views}
            labels={labels}
            activeId={view.id}
            onSelect={selectView}
            onAdd={(anchor) => toggle({ kind: "newView", anchor })}
            onMore={(anchor) => toggle({ kind: "views", anchor })}
          />
        )}
        <div className="db-actions">
          <button type="button" className={ruleCount ? "active" : undefined} aria-haspopup="dialog" onClick={(event) => toggle({ kind: "filter", anchor: event.currentTarget })}>
            Filter{ruleCount ? ` ${ruleCount}` : ""}
          </button>
          <button type="button" className={sortCount ? "active" : undefined} aria-haspopup="dialog" onClick={(event) => toggle({ kind: "sort", anchor: event.currentTarget })}>
            Sort{sortCount ? ` ${sortCount}` : ""}
          </button>
          {phone && !lockedViewId ? (
            <button type="button" aria-haspopup="dialog" aria-label="More view options" onClick={(event) => toggle({ kind: "more", anchor: event.currentTarget })}>
              ⋯
            </button>
          ) : (
            <>
              <button type="button" aria-haspopup="dialog" onClick={(event) => toggle({ kind: "properties", anchor: event.currentTarget })}>
                Properties
              </button>
              {!lockedViewId && (
                <button type="button" aria-haspopup="dialog" onClick={(event) => toggle({ kind: "layout", anchor: event.currentTarget })}>
                  Layout
                </button>
              )}
            </>
          )}
          <button type="button" className="primary" onClick={() => createRow()}>
            New
          </button>
        </div>
      </div>

      {selected.size > 0 && (
        <div className="bulk-bar" role="toolbar" aria-label="Selected rows">
          <strong>{selected.size} selected</strong>
          <button type="button" aria-haspopup="dialog" onClick={(event) => toggle({ kind: "bulkEdit", anchor: event.currentTarget })}>
            Edit
          </button>
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={(event) => {
              const { currentTarget } = event;
              void api.pages().then((pages) => {
                setAllPages(pages);
                setMenu({ kind: "bulkMove", anchor: currentTarget });
              }, fail("Couldn't list the tables"));
            }}
          >
            Move
          </button>
          <button type="button" className="menu-danger" onClick={() => (confirmingTrash ? runBulk({ action: "trash" }) : setConfirmingTrash(true))} onBlur={() => setConfirmingTrash(false)}>
            {confirmingTrash ? "Click again to trash" : "Trash"}
          </button>
          <button
            type="button"
            onClick={() => {
              setSelected(new Set());
              setSelecting(false);
            }}
          >
            Clear
          </button>
        </div>
      )}

      {rows === null ? (
        <p className="db-empty">Loading</p>
      ) : (
        <Layout
          view={view}
          rows={shownRows}
          allRows={rows}
          selection={selection}
          onTick={properties.some((property) => tickFor([property], { cells: {} } as Row)) ? tick : undefined}
          isTicked={(row) => tickFor(properties, row)?.isDone === true}
          references={references}
          handle={handle}
          visible={columns}
          onCreateRow={createRow}
          rowMenu={rowMenu}
          newRowId={newRow?.viewId === view.id ? newRow.rowId : null}
          onNewRowOpened={() => setNewRow(null)}
          onChangeConfig={changeConfig}
          onEditProperty={(propertyId, anchor) => toggle({ kind: "property", propertyId, anchor })}
          onAddProperty={(anchor) => toggle({ kind: "newProperty", anchor })}
        />
      )}

      {undoable && (
        <div className="undo-bar" role="status">
          <span>{undoable.label}</span>
          <button
            type="button"
            onClick={() => {
              undoable.undo().then(() => void loadRows(), fail("Couldn't undo that"));
              setUndoable(null);
            }}
          >
            Undo
          </button>
        </div>
      )}

      {rows !== null && limit !== null && rows.length > limit && (
        <button type="button" className="show-all" aria-expanded={!limited} onClick={() => setShowAll(!showAll)}>
          {limited ? `Show all ${rows.length} rows` : `Show the first ${limit}`}
        </button>
      )}

      {menu?.kind === "bulkEdit" && (
        <Popover anchor={menu.anchor} width={300} onClose={() => setMenu(null)}>
          <BulkEditMenu properties={properties} selected={selected.size} handle={handle} onApply={(propertyId, value) => runBulk({ action: "set", propertyId, value: value ?? null })} />
        </Popover>
      )}
      {menu?.kind === "bulkMove" && <ChooseDatabaseDialog title={`Move ${selected.size} ${selected.size === 1 ? "row" : "rows"} to`} action="Move" pages={allPages} excludeId={info.database.id} returnFocus={menu.anchor} onChoose={(id) => runBulk({ action: "move", databaseId: id })} onClose={() => setMenu(null)} />}

      {menu?.kind === "row" && menuRow && (
        <Popover key={menu.serial} anchor={menu.anchor} at={menu.at} width={260} onClose={() => setMenu(null)}>
          <RowMenu
            row={menuRow}
            groupProperty={groupProperty}
            references={references}
            handle={handle}
            actions={{
              open: () => {
                setMenu(null);
                onOpenPage(menuRow.id);
              },
              copyLink: () => {
                setMenu(null);
                navigator.clipboard.writeText(`${location.origin}/p/${menuRow.id}`).catch(() => onError("Couldn't copy the link"));
              },
              duplicate: () => duplicateRow(menuRow),
              move: () => {
                const { rowId, anchor } = menu;
                void api.pages().then((pages) => {
                  setAllPages(pages);
                  setMenu({ kind: "rowMove", rowId, anchor });
                }, fail("Couldn't list the tables"));
              },
              select:
                Layout === TableLayout || Layout === ListLayout
                  ? () => {
                      setMenu(null);
                      setSelecting(true);
                      setSelected((previous) => new Set(previous).add(menuRow.id));
                    }
                  : undefined,
              trash: () => trashRow(menuRow),
              close: () => setMenu(null),
            }}
          />
        </Popover>
      )}
      {menu?.kind === "rowMove" && (
        <ChooseDatabaseDialog
          title={`Move ${rows?.find((row) => row.id === menu.rowId)?.title || "Untitled"} to`}
          action="Move"
          pages={allPages}
          excludeId={info.database.id}
          planFor={(databaseId) => api.rowMovePlan(menu.rowId, databaseId)}
          returnFocus={menu.anchor}
          onChoose={(databaseId) => {
            const rowId = menu.rowId;
            setMenu(null);
            api.moveRow(rowId, databaseId).then(() => void loadRows(), fail("Couldn't move the row"));
          }}
          onClose={() => setMenu(null)}
        />
      )}
      {menu?.kind === "views" && (
        <Popover anchor={menu.anchor} width={260} onClose={() => setMenu(null)}>
          <ul className="menu-list" aria-label="Views">
            {info.views.map((candidate) => (
              <li key={candidate.id}>
                <button type="button" aria-current={candidate.id === view.id ? "true" : undefined} onClick={() => selectView(candidate.id)}>
                  {labels.get(candidate.id)}
                </button>
              </li>
            ))}
            <li>
              <button type="button" onClick={() => setMenu({ kind: "newView", anchor: menu.anchor })}>
                + Add a view
              </button>
            </li>
          </ul>
        </Popover>
      )}
      {menu?.kind === "more" && (
        <Popover anchor={menu.anchor} width={200} onClose={() => setMenu(null)}>
          <ul className="menu-list">
            <li>
              <button
                type="button"
                onClick={() => {
                  setSelecting(true);
                  setMenu(null);
                }}
              >
                Select rows
              </button>
            </li>
            <li>
              <button type="button" onClick={() => setMenu({ kind: "properties", anchor: menu.anchor })}>
                Properties
              </button>
            </li>
            <li>
              <button type="button" onClick={() => setMenu({ kind: "layout", anchor: menu.anchor })}>
                Layout
              </button>
            </li>
          </ul>
        </Popover>
      )}
      {menu?.kind === "filter" && (
        <Popover anchor={menu.anchor} width={440} onClose={() => setMenu(null)}>
          <FilterMenu view={view} properties={properties} onChange={changeConfig} />
        </Popover>
      )}
      {menu?.kind === "sort" && (
        <Popover anchor={menu.anchor} width={360} onClose={() => setMenu(null)}>
          <SortMenu view={view} properties={properties} onChange={changeConfig} />
        </Popover>
      )}
      {menu?.kind === "properties" && (
        <Popover anchor={menu.anchor} onClose={() => setMenu(null)}>
          <PropertiesMenu view={view} properties={properties} visible={columns} onChange={changeConfig} />
        </Popover>
      )}
      {menu?.kind === "layout" && (
        <Popover anchor={menu.anchor} onClose={() => setMenu(null)}>
          <LayoutMenu
            key={view.id}
            view={view}
            properties={properties}
            canDelete={info.views.length > 1}
            onChange={changeConfig}
            onChangeView={changeView}
            onDelete={deleteView}
            onCopyLink={() => {
              setMenu(null);
              navigator.clipboard.writeText(`${location.origin}/p/${info.database.id}?view=${view.id}`).catch(() => onError("Couldn't copy the link"));
            }}
          />
        </Popover>
      )}
      {menu?.kind === "newView" && (
        <Popover anchor={menu.anchor} width={180} onClose={() => setMenu(null)}>
          <NewViewMenu onCreate={createView} />
        </Popover>
      )}
      {menu?.kind === "newProperty" && (
        <Popover anchor={menu.anchor} onClose={() => setMenu(null)}>
          <NewPropertyMenu currentDatabaseId={info.database.id} onCreate={addProperty} />
        </Popover>
      )}
      {menu?.kind === "property" && editing && (
        <Popover anchor={menu.anchor} width={320} onClose={() => setMenu(null)}>
          <PropertyMenu
            key={`${editing.id}:${editing.type}`}
            property={editing}
            properties={properties}
            onChange={(patch) => void handle.changeProperty(editing.id, patch)}
            onDelete={() => deleteProperty(editing.id)}
            onHide={() => {
              changeConfig({ visibleProperties: columns.filter((p) => p.id !== editing.id).map((p) => p.id) });
              setMenu(null);
            }}
            onSort={(direction) => {
              changeConfig({ sort: [{ propertyId: editing.id, direction }] });
              setMenu(null);
            }}
          />
        </Popover>
      )}
    </div>
  );
}
