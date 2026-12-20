import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Property, type Row, type RowResult } from "../api";
import { onReturn } from "../build";
import { EditableCell, useCellWriter, withCell, type DatabaseHandle } from "./cells";

interface RowPropertiesProps {
  rowId: string;
  databaseId: string;
  onOpenPage: (id: string) => void;
  onError: (message: string) => void;
}

const REFRESH_MS = 20_000;

// A row opened as a page shows its properties above the body.
const MAX_BLANKS_SHOWN = 3;

function isBlank(property: Property, row: Row): boolean {
  if (property.type === "checkbox") return false;
  const computed = row.computed[property.id];
  if (computed) return !computed.error && !computed.display;
  const value = row.cells[property.id];
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

export function RowProperties({ rowId, databaseId, onOpenPage, onError }: RowPropertiesProps) {
  const [properties, setProperties] = useState<Property[]>([]);
  // What a view groups by is how rows get filed, so it stays in sight even when empty.
  const [groupedBy, setGroupedBy] = useState<Set<string>>(() => new Set());
  const [result, setResult] = useState<RowResult | null>(null);
  const [showBlanks, setShowBlanks] = useState(false);
  const openedBlank = useRef<Set<string> | null>(null);

  // Counts edits, so an answer to a refresh asked for before one of them can't put the old value back on screen.
  const edits = useRef(0);

  const load = useCallback(() => {
    const asked = edits.current;
    api.row(rowId).then(
      (found) => {
        if (asked === edits.current) setResult(found);
      },
      (error: Error) => onError(`Couldn't load this row: ${error.message}`),
    );
  }, [rowId, onError]);

  const loadProperties = useCallback(() => {
    api.database(databaseId).then(
      (info) => {
        setProperties(info.properties);
        setGroupedBy(new Set(info.views.flatMap((view) => (view.config.groupBy ? [view.config.groupBy] : []))));
      },
      (error: Error) => onError(`Couldn't load the properties: ${error.message}`),
    );
  }, [databaseId, onError]);

  // Another device's edits show up on this timer, or as soon as the tab regains focus.
  useEffect(() => {
    load();
    loadProperties();
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      load();
      loadProperties();
    };
    const timer = setInterval(refresh, REFRESH_MS);
    const stopOnReturn = onReturn(refresh);
    return () => {
      clearInterval(timer);
      stopOnReturn();
    };
  }, [load, loadProperties]);

  const writeCell = useCellWriter(async (id, propertyId, value) => {
    try {
      const saved = await api.setCell(id, propertyId, value);
      edits.current += 1;
      setResult(saved);
    } catch (error) {
      onError(`Couldn't save that: ${(error as Error).message}`);
      edits.current += 1;
      load();
    }
  });

  const handle: DatabaseHandle = useMemo(
    () => ({
      properties,
      openPage: onOpenPage,
      onError,
      setCell: (id, propertyId, value) => {
        edits.current += 1;
        const property = properties.find((candidate) => candidate.id === propertyId);
        if (property) setResult((previous) => previous && { ...previous, row: withCell(previous.row, property, value) });
        return writeCell(id, propertyId, value);
      },
      changeProperty: async (id, patch) => {
        try {
          const updated = await api.updateProperty(id, patch);
          setProperties((previous) => previous.map((other) => (other.id === id ? updated : other)));
          return updated;
        } catch (error) {
          onError(`Couldn't change the property: ${(error as Error).message}`);
          return null;
        }
      },
    }),
    [properties, onOpenPage, onError, load, writeCell],
  );

  if (!result) return null;
  const fields = properties.filter((property) => property.type !== "title");
  // Worked out when the row opens and not with each edit, so a field being edited can't vanish from under the cursor
  // when it's cleared on the way to a new value.
  if (fields.length > 0) openedBlank.current ??= new Set(fields.filter((property) => isBlank(property, result.row)).map((property) => property.id));
  const blank = fields.filter((property) => openedBlank.current?.has(property.id) && isBlank(property, result.row) && !groupedBy.has(property.id));
  // A few blanks are worth seeing, but a row with a long list of them pushes its page off the screen.
  const hidingBlanks = blank.length > MAX_BLANKS_SHOWN && !showBlanks;
  const shown = hidingBlanks ? fields.filter((property) => !blank.includes(property)) : fields;
  return (
    <dl className="row-properties" aria-label="Properties">
      {shown.map((property) => (
        <div key={property.id} className="row-property">
          <dt>{property.name}</dt>
          <dd>
            <EditableCell property={property} row={result.row} references={result.references} handle={handle} />
          </dd>
        </div>
      ))}
      {blank.length > MAX_BLANKS_SHOWN && (
        <button type="button" className="row-blanks" aria-expanded={showBlanks} onClick={() => setShowBlanks(!showBlanks)}>
          {showBlanks ? "Hide empty fields" : `${blank.length} empty fields`}
        </button>
      )}
    </dl>
  );
}
