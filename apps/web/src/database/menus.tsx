import { useEffect, useRef, useState } from "react";
import { api, type FilterGroup, type FilterRule, type Option, type Page, type Property, type PropertyConfig, type PropertyType, type References, type Row, type View, type ViewConfig, type ViewType } from "../api";
import { CellEditor, OPTION_COLORS, type DatabaseHandle } from "./cells";

export const VIEW_LABELS: Record<ViewType, string> = {
  table: "Table",
  board: "Board",
  list: "List",
  gallery: "Gallery",
  calendar: "Calendar",
  timeline: "Timeline",
};

const TYPE_LABELS: [PropertyType, string][] = [
  ["text", "Text"],
  ["number", "Number"],
  ["select", "Select"],
  ["status", "Status"],
  ["multi_select", "Multi-select"],
  ["date", "Date"],
  ["checkbox", "Checkbox"],
  ["url", "URL"],
  ["email", "Email"],
  ["phone", "Phone"],
  ["person", "Person"],
  ["file", "Files"],
  ["location", "Location"],
  ["formula", "Formula"],
  ["rollup", "Rollup"],
  ["relation", "Relation"],
  ["created_time", "Created time"],
  ["last_edited_time", "Last edited time"],
  ["created_by", "Created by"],
  ["last_edited_by", "Last edited by"],
  ["auto_increment_id", "ID number"],
];

const ROLLUP_CALCULATIONS: [string, string][] = [
  ["show_original", "Show original"],
  ["count", "Count all"],
  ["count_values", "Count values"],
  ["unique", "Count unique"],
  ["empty", "Count empty"],
  ["not_empty", "Count not empty"],
  ["sum", "Sum"],
  ["average", "Average"],
  ["median", "Median"],
  ["min", "Min"],
  ["max", "Max"],
  ["range", "Range"],
  ["checked", "Checked"],
  ["unchecked", "Unchecked"],
  ["percent_checked", "Percent checked"],
  ["percent_empty", "Percent empty"],
  ["percent_not_empty", "Percent not empty"],
  ["earliest", "Earliest date"],
  ["latest", "Latest date"],
];

const NUMBER_FORMATS: [string, string][] = [
  ["", "Number"],
  ["number_with_commas", "With commas"],
  ["percent", "Percent"],
  ["dollar", "US dollar"],
  ["canadian_dollar", "Canadian dollar"],
  ["euro", "Euro"],
  ["pound", "Pound"],
];

const OPERATORS: Record<string, [string, string][]> = {
  text: [
    ["contains", "contains"],
    ["not_contains", "doesn't contain"],
    ["is", "is"],
    ["is_not", "is not"],
    ["starts_with", "starts with"],
    ["ends_with", "ends with"],
    ["empty", "is empty"],
    ["not_empty", "isn't empty"],
  ],
  number: [
    ["is", "="],
    ["is_not", "≠"],
    ["gt", ">"],
    ["lt", "<"],
    ["gte", "≥"],
    ["lte", "≤"],
    ["empty", "is empty"],
    ["not_empty", "isn't empty"],
  ],
  option: [
    ["is", "is"],
    ["is_not", "is not"],
    ["empty", "is empty"],
    ["not_empty", "isn't empty"],
  ],
  list: [
    ["contains", "contains"],
    ["not_contains", "doesn't contain"],
    ["empty", "is empty"],
    ["not_empty", "isn't empty"],
  ],
  date: [
    ["is", "is"],
    ["lt", "is before"],
    ["gt", "is after"],
    ["lte", "is on or before"],
    ["gte", "is on or after"],
    ["empty", "is empty"],
    ["not_empty", "isn't empty"],
  ],
  checkbox: [["is", "is"]],
};

const RELATIVE_DAYS: [string, string][] = [
  ["today", "Today"],
  ["tomorrow", "Tomorrow"],
  ["yesterday", "Yesterday"],
  ["one_week_ago", "One week ago"],
  ["one_week_from_now", "One week from now"],
  ["one_month_ago", "One month ago"],
  ["one_month_from_now", "One month from now"],
];

function operatorKind(property: Property): keyof typeof OPERATORS {
  switch (property.type) {
    case "number":
    case "auto_increment_id":
      return "number";
    case "select":
    case "status":
      return "option";
    case "multi_select":
    case "relation":
    case "person":
    case "file":
      return "list";
    case "date":
    case "created_time":
    case "last_edited_time":
      return "date";
    case "checkbox":
      return "checkbox";
    default:
      return "text";
  }
}

function RuleValue({ property, rule, onChange }: { property: Property; rule: FilterRule; onChange: (value: unknown) => void }) {
  const kind = operatorKind(property);
  if (rule.operator === "empty" || rule.operator === "not_empty") return null;
  const label = `Value for ${property.name}`;
  if (kind === "checkbox") {
    return (
      <select aria-label={label} value={rule.value === true ? "true" : "false"} onChange={(event) => onChange(event.target.value === "true")}>
        <option value="true">Checked</option>
        <option value="false">Unchecked</option>
      </select>
    );
  }
  if (property.config.options) {
    const current = Array.isArray(rule.value) ? rule.value[0] : rule.value;
    return (
      <select aria-label={label} value={typeof current === "string" ? current : ""} onChange={(event) => onChange(event.target.value)}>
        <option value="">Choose</option>
        {property.config.options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    );
  }
  if (kind === "date") {
    const value = typeof rule.value === "string" ? rule.value : "";
    const relative = RELATIVE_DAYS.some(([key]) => key === value);
    return (
      <>
        <select aria-label={`${label}: relative`} value={relative ? value : "exact"} onChange={(event) => onChange(event.target.value === "exact" ? "" : event.target.value)}>
          <option value="exact">Exact date</option>
          {RELATIVE_DAYS.map(([key, text]) => (
            <option key={key} value={key}>
              {text}
            </option>
          ))}
        </select>
        {!relative && <input type="date" aria-label={label} value={value.slice(0, 10)} onChange={(event) => onChange(event.target.value)} />}
      </>
    );
  }
  if (kind === "number") {
    return <input type="number" step="any" aria-label={label} value={typeof rule.value === "number" ? rule.value : ""} onChange={(event) => onChange(event.target.value === "" ? "" : Number(event.target.value))} />;
  }
  return <input type="text" aria-label={label} value={typeof rule.value === "string" ? rule.value : ""} onChange={(event) => onChange(event.target.value)} />;
}

function FilterRuleRow({ rule, properties, onChange, onRemove }: { rule: FilterRule; properties: Property[]; onChange: (rule: FilterRule) => void; onRemove: () => void }) {
  const property = properties.find((p) => p.id === rule.propertyId);
  if (!property) {
    return (
      <div className="filter-rule">
        <span className="popover-note">This rule uses a property that no longer exists</span>
        <button type="button" aria-label="Remove filter" onClick={onRemove}>
          ×
        </button>
      </div>
    );
  }
  const operators = OPERATORS[operatorKind(property)]!;
  return (
    <div className="filter-rule">
      <select
        aria-label="Filter property"
        value={rule.propertyId}
        onChange={(event) => {
          const next = properties.find((p) => p.id === event.target.value)!;
          onChange({ propertyId: next.id, operator: OPERATORS[operatorKind(next)]![0]![0], value: operatorKind(next) === "checkbox" ? true : undefined });
        }}
      >
        {properties.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <select aria-label="Filter condition" value={rule.operator} onChange={(event) => onChange({ ...rule, operator: event.target.value })}>
        {operators.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <RuleValue property={property} rule={rule} onChange={(value) => onChange({ ...rule, value })} />
      <button type="button" aria-label="Remove filter" onClick={onRemove}>
        ×
      </button>
    </div>
  );
}

function FilterGroupRules({ group, properties, onChange }: { group: FilterGroup; properties: Property[]; onChange: (group: FilterGroup) => void }) {
  const first = properties[0];
  const replace = (index: number, rule: FilterRule | FilterGroup) => onChange({ ...group, rules: group.rules.map((other, i) => (i === index ? rule : other)) });
  const remove = (index: number) => onChange({ ...group, rules: group.rules.filter((_, i) => i !== index) });
  return (
    <>
      {group.rules.length > 1 && (
        <label className="menu-inline">
          Match
          <select value={group.op} onChange={(event) => onChange({ ...group, op: event.target.value as "and" | "or" })}>
            <option value="and">all rules</option>
            <option value="or">any rule</option>
          </select>
        </label>
      )}
      {group.rules.map((rule, index) =>
        "rules" in rule ? (
          <div key={index} className="filter-group" role="group" aria-label="Rules matched together">
            <FilterGroupRules
              group={rule}
              properties={properties}
              // A group with nothing left in it would match everything, so it goes too.
              onChange={(next) => (next.rules.length ? replace(index, next) : remove(index))}
            />
          </div>
        ) : (
          <FilterRuleRow key={index} rule={rule} properties={properties} onChange={(next) => replace(index, next)} onRemove={() => remove(index)} />
        ),
      )}
      {first && (
        <button
          type="button"
          className="menu-add"
          onClick={() => onChange({ ...group, rules: [...group.rules, { propertyId: first.id, operator: OPERATORS[operatorKind(first)]![0]![0], value: operatorKind(first) === "checkbox" ? true : undefined }] })}
        >
          + Add filter
        </button>
      )}
    </>
  );
}

export function FilterMenu({ view, properties, onChange }: { view: View; properties: Property[]; onChange: (config: ViewConfig) => void }) {
  const group: FilterGroup = view.config.filter ?? { op: "and", rules: [] };
  return (
    <div className="menu-form">
      {group.rules.length === 0 && <p className="popover-note">No filters. All rows are showing.</p>}
      <FilterGroupRules group={group} properties={properties} onChange={(next) => onChange({ filter: next.rules.length ? next : null })} />
    </div>
  );
}

export function SortMenu({ view, properties, onChange }: { view: View; properties: Property[]; onChange: (config: ViewConfig) => void }) {
  const sort = view.config.sort ?? [];
  const first = properties[0];
  return (
    <div className="menu-form">
      {sort.length === 0 && <p className="popover-note">No sorts. Rows are in their saved order.</p>}
      {sort.map((rule, index) => (
        <div key={index} className="filter-rule">
          <select aria-label="Sort property" value={rule.propertyId} onChange={(event) => onChange({ sort: sort.map((other, i) => (i === index ? { ...other, propertyId: event.target.value } : other)) })}>
            {properties.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select aria-label="Sort direction" value={rule.direction} onChange={(event) => onChange({ sort: sort.map((other, i) => (i === index ? { ...other, direction: event.target.value as "ascending" | "descending" } : other)) })}>
            <option value="ascending">Ascending</option>
            <option value="descending">Descending</option>
          </select>
          <button type="button" aria-label="Remove sort" onClick={() => onChange({ sort: sort.filter((_, i) => i !== index) })}>
            ×
          </button>
        </div>
      ))}
      {first && (
        <button type="button" className="menu-add" onClick={() => onChange({ sort: [...sort, { propertyId: first.id, direction: "ascending" }] })}>
          + Add sort
        </button>
      )}
    </div>
  );
}

export function PropertiesMenu({ view, properties, visible, onChange }: { view: View; properties: Property[]; visible: Property[]; onChange: (config: ViewConfig) => void }) {
  const ids = visible.map((p) => p.id);
  const move = (index: number, delta: number) => {
    const next = [...ids];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item!);
    onChange({ visibleProperties: next });
  };
  const hidden = properties.filter((p) => !ids.includes(p.id));
  return (
    <div className="menu-form">
      {visible.map((property, index) => (
        <div key={property.id} className="property-row">
          <label>
            <input
              type="checkbox"
              checked
              disabled={property.type === "title" && view.type === "table"}
              onChange={() => onChange({ visibleProperties: ids.filter((id) => id !== property.id) })}
            />
            {property.name}
          </label>
          <span>
            <button type="button" aria-label={`Move ${property.name} up`} disabled={index === 0} onClick={() => move(index, -1)}>
              ↑
            </button>
            <button type="button" aria-label={`Move ${property.name} down`} disabled={index === visible.length - 1} onClick={() => move(index, 1)}>
              ↓
            </button>
          </span>
        </div>
      ))}
      {hidden.map((property) => (
        <div key={property.id} className="property-row">
          <label>
            <input type="checkbox" checked={false} onChange={() => onChange({ visibleProperties: [...ids, property.id] })} />
            {property.name}
          </label>
        </div>
      ))}
    </div>
  );
}

export function LayoutMenu({
  view,
  properties,
  canDelete,
  onChange,
  onChangeView,
  onDelete,
  onCopyLink,
}: {
  view: View;
  properties: Property[];
  canDelete: boolean;
  onCopyLink: () => void;
  onChange: (config: ViewConfig) => void;
  onChangeView: (patch: { name?: string; type?: ViewType }) => void;
  onDelete: () => void;
}) {
  const [name, setName] = useState(view.name);
  const dates = properties.filter((p) => p.type === "date");
  const groupable = view.type === "board" ? properties.filter((p) => p.type === "select" || p.type === "status" || p.type === "multi_select") : properties.filter((p) => p.type !== "title" && p.type !== "file" && p.type !== "relation");
  return (
    <div className="menu-form">
      <label>
        View name
        <input type="text" value={name} onChange={(event) => setName(event.target.value)} onBlur={() => name.trim() && name !== view.name && onChangeView({ name })} />
      </label>
      <label>
        Layout
        <select value={view.type} onChange={(event) => onChangeView({ type: event.target.value as ViewType })}>
          {Object.entries(VIEW_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {(view.type === "table" || view.type === "board") && (
        <label>
          Group by
          <select value={view.config.groupBy ?? ""} onChange={(event) => onChange({ groupBy: event.target.value || null })}>
            <option value="">None</option>
            {groupable.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {(view.type === "calendar" || view.type === "timeline") && (
        <label>
          Date property
          <select value={view.config.dateProperty ?? ""} onChange={(event) => onChange({ dateProperty: event.target.value || null })}>
            <option value="">Choose</option>
            {dates.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {(view.type === "table" || view.type === "list" || view.type === "gallery") && (
        <label>
          Show at most
          <select value={view.config.rowLimit ?? ""} onChange={(event) => onChange({ rowLimit: event.target.value ? Number(event.target.value) : null })}>
            <option value="">All rows</option>
            {[10, 25, 50, 100].map((count) => (
              <option key={count} value={count}>
                {count} rows, with Show all
              </option>
            ))}
          </select>
        </label>
      )}
      <button type="button" className="menu-add" onClick={onCopyLink}>
        Copy a link to this view
      </button>
      <ConfirmButton label="Delete this view" disabled={!canDelete} onConfirm={onDelete} />
    </div>
  );
}

function ConfirmButton({ label, disabled, onConfirm }: { label: string; disabled?: boolean; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false);
  return (
    <button type="button" className="menu-danger" disabled={disabled} onClick={() => (armed ? onConfirm() : setArmed(true))} onBlur={() => setArmed(false)}>
      {armed ? "Click again to confirm" : label}
    </button>
  );
}

function OptionsEditor({ options, onChange }: { options: Option[]; onChange: (change: { options?: Option[]; removeOptionIds?: string[] }) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const name = draft.trim();
    if (!name || options.some((option) => option.name === name)) return;
    onChange({ options: [{ id: crypto.randomUUID(), name, color: OPTION_COLORS[options.length % OPTION_COLORS.length] }] });
    setDraft("");
  };
  return (
    <div className="options-editor">
      <span className="menu-label">Options</span>
      {options.map((option) => (
        <div key={option.id} className="option-edit-row">
          <select aria-label={`Color of ${option.name}`} data-color={option.color ?? "default"} value={option.color ?? "default"} onChange={(event) => onChange({ options: [{ ...option, color: event.target.value }] })}>
            {OPTION_COLORS.map((color) => (
              <option key={color} value={color}>
                {color}
              </option>
            ))}
          </select>
          <input
            type="text"
            aria-label={`Name of ${option.name}`}
            defaultValue={option.name}
            onBlur={(event) => {
              const name = event.target.value.trim();
              if (name && name !== option.name) onChange({ options: [{ ...option, name }] });
            }}
          />
          <button type="button" aria-label={`Remove ${option.name}`} onClick={() => onChange({ removeOptionIds: [option.id] })}>
            ×
          </button>
        </div>
      ))}
      <div className="option-edit-row">
        <input
          type="text"
          placeholder="Add an option"
          aria-label="Add an option"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
          onBlur={add}
        />
      </div>
    </div>
  );
}

function FormulaEditor({ property, properties, onSave }: { property: Property; properties: Property[]; onSave: (expression: string) => void }) {
  const [text, setText] = useState(property.config.expression ?? "");
  return (
    <label>
      Formula
      <textarea rows={4} spellCheck={false} value={text} onChange={(event) => setText(event.target.value)} onBlur={() => text !== property.config.expression && onSave(text)} />
      <span className="popover-note">
        Example: prop("{properties.find((p) => p.type !== "formula")?.name ?? "Name"}") + 1
      </span>
    </label>
  );
}

function RollupEditor({ property, properties, onSave }: { property: Property; properties: Property[]; onSave: (config: PropertyConfig) => void }) {
  const relations = properties.filter((p) => p.type === "relation" && p.config.databaseId);
  const relation = relations.find((p) => p.id === property.config.relationPropertyId);
  const [targets, setTargets] = useState<Property[]>([]);
  useEffect(() => {
    if (relation?.config.databaseId) void api.database(relation.config.databaseId).then((info) => setTargets(info.properties));
    else setTargets([]);
  }, [relation?.config.databaseId]);
  return (
    <>
      {relations.length === 0 && <p className="popover-note">A rollup reads through a relation. Add a relation first.</p>}
      <label>
        Relation
        <select value={property.config.relationPropertyId ?? ""} onChange={(event) => onSave({ relationPropertyId: event.target.value, targetPropertyId: undefined })}>
          <option value="">Choose</option>
          {relations.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Property
        <select value={property.config.targetPropertyId ?? ""} disabled={!relation} onChange={(event) => onSave({ targetPropertyId: event.target.value })}>
          <option value="">Choose</option>
          {targets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Calculate
        <select value={property.config.aggregation ?? "show_original"} onChange={(event) => onSave({ aggregation: event.target.value })}>
          {ROLLUP_CALCULATIONS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

export function PropertyMenu({
  property,
  properties,
  onChange,
  onDelete,
  onHide,
  onSort,
}: {
  property: Property;
  properties: Property[];
  onChange: (patch: { name?: string; type?: string; config?: PropertyConfig }) => void;
  onDelete: () => void;
  onHide: () => void;
  onSort: (direction: "ascending" | "descending") => void;
}) {
  const [name, setName] = useState(property.name);
  const isTitle = property.type === "title";
  return (
    <div className="menu-form">
      <label>
        Name
        <input
          type="text"
          value={name}
          onChange={(event) => setName(event.target.value)}
          onBlur={() => name.trim() && name !== property.name && onChange({ name })}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </label>
      {!isTitle && (
        <label>
          Type
          {property.type === "relation" ? (
            <input type="text" value="Relation" readOnly />
          ) : (
            <select value={property.type} onChange={(event) => onChange({ type: event.target.value })}>
              {TYPE_LABELS.filter(([type]) => type !== "relation").map(([type, label]) => (
                <option key={type} value={type}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </label>
      )}
      {property.config.options && <OptionsEditor options={property.config.options} onChange={(config) => onChange({ config })} />}
      {property.type === "number" && (
        <label>
          Number format
          <select value={property.config.numberFormat ?? ""} onChange={(event) => onChange({ config: { numberFormat: event.target.value || undefined } })}>
            {NUMBER_FORMATS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {property.type === "formula" && <FormulaEditor property={property} properties={properties} onSave={(expression) => onChange({ config: { expression } })} />}
      {property.type === "rollup" && <RollupEditor property={property} properties={properties} onSave={(config) => onChange({ config })} />}
      {property.type === "relation" && !property.config.databaseId && <p className="popover-note">The related database hasn't been imported.</p>}
      <div className="popover-actions">
        <button type="button" onClick={() => onSort("ascending")}>
          Sort ↑
        </button>
        <button type="button" onClick={() => onSort("descending")}>
          Sort ↓
        </button>
        {!isTitle && (
          <button type="button" onClick={onHide}>
            Hide
          </button>
        )}
      </div>
      {!isTitle && <ConfirmButton label="Delete property" onConfirm={onDelete} />}
    </div>
  );
}

export function NewPropertyMenu({ onCreate, currentDatabaseId }: { onCreate: (input: { name?: string; type: string; config?: PropertyConfig }) => void; currentDatabaseId: string }) {
  const [type, setType] = useState<PropertyType>("text");
  const [name, setName] = useState("");
  const [databases, setDatabases] = useState<Page[]>([]);
  const [target, setTarget] = useState("");
  const [twoWay, setTwoWay] = useState(true);
  useEffect(() => {
    if (type === "relation") void api.pages().then((pages) => setDatabases(pages.filter((page) => page.is_database)));
  }, [type]);
  const submit = () => {
    if (type === "relation") {
      if (!target) return;
      onCreate({ name: name.trim() || undefined, type, config: { databaseId: target, twoWay } });
    } else {
      onCreate({ name: name.trim() || undefined, type });
    }
  };
  return (
    <form
      className="menu-form"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label>
        Name
        <input type="text" value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label>
        Type
        <select value={type} onChange={(event) => setType(event.target.value as PropertyType)}>
          {TYPE_LABELS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {type === "relation" && (
        <>
          <label>
            Related database
            <select value={target} onChange={(event) => setTarget(event.target.value)}>
              <option value="">Choose</option>
              {databases.map((database) => (
                <option key={database.id} value={database.id}>
                  {database.title || "Untitled"}
                  {database.id === currentDatabaseId ? " (this database)" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="menu-inline">
            <input type="checkbox" checked={twoWay} onChange={(event) => setTwoWay(event.target.checked)} />
            Show on the related database too
          </label>
        </>
      )}
      <button type="submit" className="primary">
        Add property
      </button>
    </form>
  );
}

export function NewViewMenu({ onCreate }: { onCreate: (type: ViewType) => void }) {
  return (
    <div className="menu-form">
      {Object.entries(VIEW_LABELS).map(([type, label]) => (
        <button key={type} type="button" className="option-row" onClick={() => onCreate(type as ViewType)}>
          {label}
        </button>
      ))}
    </div>
  );
}

export interface RowMenuActions {
  open: () => void;
  copyLink: () => void;
  duplicate: () => void;
  move: () => void;
  // Missing where the layout has no way to show ticked rows.
  select?: () => void;
  trash: () => void;
  close: () => void;
}

// The value as a few words, for the menu to say where a row is filed now.
function filedUnder(property: Property, row: Row, references: References): string {
  const value = row.cells[property.id];
  if (value === null || value === undefined || value === "") return "";
  const list = Array.isArray(value) ? value : [value];
  switch (property.type) {
    case "select":
    case "status":
    case "multi_select":
      return list.flatMap((id) => property.config.options?.find((option) => option.id === id)?.name ?? []).join(", ");
    case "relation":
      return list.map((id) => references[id as string]?.title || "Untitled").join(", ");
    case "person":
      return list.map((person) => (person as { name?: string }).name ?? "").join(", ");
    case "date":
      return ((value as { start?: string }).start ?? "").slice(0, 10);
    default:
      return list.map(String).join(", ");
  }
}

// What a right-click or a row's ⋯ offers. The property the view groups by comes first after Open, because that's how
// a row gets filed under a category, and a new row from the bottom of the view starts with none.
export function RowMenu({ row, groupProperty, references, handle, actions }: { row: Row; groupProperty?: Property; references: References; handle: DatabaseHandle; actions: RowMenuActions }) {
  const [filing, setFiling] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  // Switching between the menu and the picker removes the focused button, so focus moves to what replaced it.
  useEffect(() => {
    (panel.current?.querySelector<HTMLElement>("input, textarea, select") ?? panel.current?.querySelector<HTMLElement>("button"))?.focus();
  }, [filing]);
  const title = row.title || "Untitled";
  if (filing && groupProperty) {
    return (
      <div className="row-menu" ref={panel}>
        <button type="button" className="menu-add" onClick={() => setFiling(false)}>
          ‹ {groupProperty.name} for {title}
        </button>
        <CellEditor property={groupProperty} row={row} references={references} handle={handle} onClose={actions.close} />
      </div>
    );
  }
  const ticked = groupProperty?.type === "checkbox" && row.cells[groupProperty.id] === true;
  return (
    <div className="row-menu" ref={panel}>
      <p className="row-menu-title">{title}</p>
      <ul className="menu-list" aria-label={`Actions for ${title}`}>
        <li>
          <button type="button" onClick={actions.open}>
            Open
          </button>
        </li>
        {groupProperty?.type === "checkbox" && (
          <li>
            <button
              type="button"
              onClick={() => {
                void handle.setCell(row.id, groupProperty.id, !ticked);
                actions.close();
              }}
            >
              {ticked ? `Untick ${groupProperty.name}` : `Tick ${groupProperty.name}`}
            </button>
          </li>
        )}
        {groupProperty && groupProperty.type !== "checkbox" && (
          <li>
            <button type="button" onClick={() => setFiling(true)}>
              {groupProperty.name}
              <small>{filedUnder(groupProperty, row, references) || `No ${groupProperty.name}`}</small>
            </button>
          </li>
        )}
        <li>
          <button type="button" onClick={actions.duplicate}>
            Duplicate
          </button>
        </li>
        <li>
          <button type="button" onClick={actions.copyLink}>
            Copy link
          </button>
        </li>
        <li>
          <button type="button" aria-haspopup="dialog" onClick={actions.move}>
            Move to another table
          </button>
        </li>
        {actions.select && (
          <li>
            <button type="button" onClick={actions.select}>
              Select
            </button>
          </li>
        )}
        <li>
          <button type="button" className="menu-danger" onClick={actions.trash}>
            Move to trash
          </button>
        </li>
      </ul>
    </div>
  );
}
