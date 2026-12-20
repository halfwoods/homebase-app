import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { api, type Page, type SearchResult, type SidebarSection } from "./api";

export type DropZone = "before" | "inside" | "after";

interface SidebarProps {
  pages: Page[];
  favorites: Page[];
  sections: SidebarSection[];
  currentId: string | null;
  ancestorIds: string[];
  place: "home" | "trash" | "settings" | "page";
  open: boolean;
  onOpenHome: () => void;
  onOpenTrash: () => void;
  onOpenSettings: () => void;
  onCapture: () => void;
  onFromTemplate: () => void;
  onOpenPage: (id: string) => void;
  onCreate: (parentId: string | null) => void;
  onCreateDatabase: () => void;
  onTrash: (id: string) => void;
  onMove: (id: string, targetId: string | null, zone: DropZone) => void;
  onCollapse: () => void;
  onShowShortcuts: () => void;
  onSignOut?: () => void;
}

const EXPANDED_KEY = "homebase.expanded";
const COLLAPSED_SECTIONS_KEY = "homebase.collapsedSections";
const FAVORITES_SECTION = "favorites";
const PAGES_SECTION = "pages";
const SEARCH_DEBOUNCE_MS = 150;

function loadSet(key: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function saveSet(key: string, values: Set<string>) {
  try {
    localStorage.setItem(key, JSON.stringify([...values]));
  } catch {
    // What's open is a convenience, so a blocked store just means it resets next visit.
  }
}

// Results stay showing while the next ones load, so `settled` says whether they answer what's typed now.
export function useSearch(query: string): { results: SearchResult[] | null; settled: boolean } {
  const [found, setFound] = useState<{ query: string; results: SearchResult[] } | null>(null);
  const q = query.trim();
  useEffect(() => {
    if (!q) {
      setFound(null);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      api.search(q).then(
        (results) => current && setFound({ query: q, results }),
        () => current && setFound({ query: q, results: [] }),
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [q]);
  return { results: q ? (found?.results ?? null) : null, settled: found?.query === q };
}

export function Sidebar({ pages, favorites, sections, currentId, ancestorIds, place, open, onOpenHome, onOpenTrash, onOpenSettings, onCapture, onFromTemplate, onOpenPage, onCreate, onCreateDatabase, onTrash, onMove, onCollapse, onShowShortcuts, onSignOut }: SidebarProps) {
  const [expanded, setExpanded] = useState(() => loadSet(EXPANDED_KEY));
  const [collapsedSections, setCollapsedSections] = useState(() => loadSet(COLLAPSED_SECTIONS_KEY));
  const [query, setQuery] = useState("");
  const { results } = useSearch(query);
  const [dropTarget, setDropTarget] = useState<{ id: string; zone: DropZone } | null>(null);
  const tree = useRef<HTMLDivElement>(null);

  const children = useMemo(() => {
    const map = new Map<string | null, Page[]>();
    for (const page of pages) {
      const siblings = map.get(page.parent_id) ?? [];
      siblings.push(page);
      map.set(page.parent_id, siblings);
    }
    return map;
  }, [pages]);

  // A row isn't in the tree, so the nearest page above it that is stands in for it.
  const highlightId = useMemo(() => {
    const inTree = new Set(pages.map((page) => page.id));
    if (currentId && inTree.has(currentId)) return currentId;
    return [...ancestorIds].reverse().find((id) => inTree.has(id)) ?? null;
  }, [pages, currentId, ancestorIds]);

  // Runs when the page or its place changes, not on every render, so collapsing a parent by hand sticks.
  const trail = ancestorIds.join(",");
  useEffect(() => {
    if (ancestorIds.length === 0) return;
    setExpanded((previous) => {
      if (ancestorIds.every((id) => previous.has(id))) return previous;
      const next = new Set([...previous, ...ancestorIds]);
      saveSet(EXPANDED_KEY, next);
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightId, trail]);

  // Separate from expanding, because the row only exists once that has rendered.
  const revealed = ancestorIds.every((id) => expanded.has(id));
  useEffect(() => {
    if (!revealed) return;
    tree.current?.querySelector(".tree-row.current")?.scrollIntoView({ block: "nearest" });
  }, [highlightId, trail, revealed]);

  const toggle = (id: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      saveSet(EXPANDED_KEY, next);
      return next;
    });
  };

  const toggleSection = (key: string) => {
    setCollapsedSections((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) next.add(key);
      saveSet(COLLAPSED_SECTIONS_KEY, next);
      return next;
    });
  };

  const zoneFor = (event: DragEvent<HTMLElement>): DropZone => {
    const box = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientY - box.top) / box.height;
    if (ratio < 0.25) return "before";
    return ratio > 0.75 ? "after" : "inside";
  };

  // Top-level pages under the owner's own headings. Anything not in one stays under Pages, so nothing can get lost.
  const grouped = useMemo(() => {
    const top = children.get(null) ?? [];
    const byId = new Map(top.map((page) => [page.id, page]));
    const named = sections.map((section) => ({ key: `section:${section.name}`, name: section.name, pages: section.pageIds.flatMap((id) => byId.get(id) ?? []) }));
    const placed = new Set(named.flatMap((section) => section.pages.map((page) => page.id)));
    return { named, rest: top.filter((page) => !placed.has(page.id)) };
  }, [children, sections]);

  const currentRootId = ancestorIds[0] ?? highlightId;

  // A closed section stays closed when a page inside it opens, so its heading shows where you are instead.
  const renderSection = (key: string, name: string, holdsCurrent: boolean, list: ReactNode) => {
    const isCollapsed = collapsedSections.has(key);
    return (
      <section key={key} aria-label={name}>
        <h2 className={isCollapsed && holdsCurrent ? "sidebar-heading current" : "sidebar-heading"}>
          <button type="button" aria-expanded={!isCollapsed} onClick={() => toggleSection(key)}>
            {name}
            <span className={isCollapsed ? "chevron" : "chevron open"} />
          </button>
        </h2>
        {!isCollapsed && list}
      </section>
    );
  };

  const renderPage = (page: Page, depth: number) => {
    const kids = children.get(page.id) ?? [];
    const isExpanded = expanded.has(page.id);
    const zone = dropTarget?.id === page.id ? dropTarget.zone : null;
    return (
      <li key={page.id}>
        <div
          className={`tree-row${page.id === highlightId ? " current" : ""}${zone ? ` drop-${zone}` : ""}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          draggable
          onDragStart={(event) => {
            event.dataTransfer.setData("application/x-homebase-page", page.id);
            event.dataTransfer.effectAllowed = "move";
          }}
          onDragOver={(event) => {
            event.preventDefault();
            setDropTarget({ id: page.id, zone: zoneFor(event) });
          }}
          onDragLeave={() => setDropTarget(null)}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
            const dragged = event.dataTransfer.getData("application/x-homebase-page");
            setDropTarget(null);
            if (dragged && dragged !== page.id) onMove(dragged, page.id, zoneFor(event));
          }}
        >
          {kids.length > 0 ? (
            <button type="button" className="tree-toggle" aria-label={isExpanded ? "Collapse" : "Expand"} aria-expanded={isExpanded} onClick={() => toggle(page.id)}>
              <span className={isExpanded ? "chevron open" : "chevron"} />
            </button>
          ) : (
            <span className="tree-toggle" aria-hidden="true" />
          )}
          <a
            className="tree-title"
            href={`/p/${page.id}`}
            aria-current={page.id === currentId ? "page" : undefined}
            onClick={(event) => {
              event.preventDefault();
              onOpenPage(page.id);
            }}
          >
            {page.icon && <span className="tree-icon">{page.icon}</span>}
            {page.title || "Untitled"}
          </a>
          <span className="tree-actions">
            <button
              type="button"
              aria-label={`Add a page inside ${page.title || "Untitled"}`}
              title="Add a page inside"
              onClick={() => {
                if (!isExpanded) toggle(page.id);
                onCreate(page.id);
              }}
            >
              +
            </button>
            <button type="button" className="tree-trash" aria-label={`Move ${page.title || "Untitled"} to trash`} title="Move to trash" onClick={() => onTrash(page.id)}>
              ×
            </button>
          </span>
        </div>
        {isExpanded && kids.length > 0 && <ul>{kids.map((kid) => renderPage(kid, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <nav className={open ? "sidebar open" : "sidebar"} aria-label="Pages">
      <div className="sidebar-brand">
        <a
          href="/"
          onClick={(event) => {
            event.preventDefault();
            onOpenHome();
          }}
        >
          Homebase
        </a>
        <button type="button" className="sidebar-collapse" aria-label="Collapse the page list" title="Collapse the page list" onClick={onCollapse}>
          «
        </button>
      </div>
      <input className="sidebar-search" type="search" placeholder="Search" aria-label="Search pages" value={query} onChange={(event) => setQuery(event.target.value)} />
      {results ? (
        <ul className="search-results">
          {results.length === 0 && <li className="sidebar-empty">No matches</li>}
          {results.map((result) => (
            <li key={result.id}>
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  onOpenPage(result.id);
                }}
              >
                <strong>
                  {result.icon ? `${result.icon} ` : ""}
                  {result.title || "Untitled"}
                </strong>
                {result.path.length > 0 && <small className="result-path">{result.path.join(" / ")}</small>}
                {result.snippet && <span>{result.snippet}</span>}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div
          className="tree"
          ref={tree}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            const dragged = event.dataTransfer.getData("application/x-homebase-page");
            if (dragged) onMove(dragged, null, "inside");
          }}
        >
          <button type="button" className={place === "home" ? "sidebar-link current" : "sidebar-link"} aria-current={place === "home" ? "page" : undefined} onClick={onOpenHome}>
            Home
          </button>
          {favorites.length > 0 &&
            renderSection(
              FAVORITES_SECTION,
              "Favorites",
              favorites.some((page) => page.id === currentId),
              <ul>
                {favorites.map((page) => (
                  <li key={page.id}>
                    <a
                      className={page.id === currentId ? "sidebar-link current" : "sidebar-link"}
                      href={`/p/${page.id}`}
                      onClick={(event) => {
                        event.preventDefault();
                        onOpenPage(page.id);
                      }}
                    >
                      {page.icon && <span className="tree-icon">{page.icon}</span>}
                      {page.title || "Untitled"}
                    </a>
                  </li>
                ))}
              </ul>,
            )}
          {grouped.named.map((section) =>
            renderSection(
              section.key,
              section.name,
              section.pages.some((page) => page.id === currentRootId),
              <ul>{section.pages.map((page) => renderPage(page, 0))}</ul>,
            ),
          )}
          {favorites.length > 0 || sections.length > 0 ? (
            grouped.rest.length > 0 &&
            renderSection(
              PAGES_SECTION,
              "Pages",
              grouped.rest.some((page) => page.id === currentRootId),
              <ul>{grouped.rest.map((page) => renderPage(page, 0))}</ul>,
            )
          ) : (
            <ul>{grouped.rest.map((page) => renderPage(page, 0))}</ul>
          )}
          {pages.length === 0 && <p className="sidebar-empty">No pages yet</p>}
        </div>
      )}
      <div className="sidebar-footer">
        <button type="button" className="new-page" onClick={onCapture}>
          + Add to inbox
        </button>
        <button type="button" className="new-page" onClick={() => onCreate(null)}>
          + New page
        </button>
        <button type="button" className="new-page" onClick={onFromTemplate}>
          + From a template
        </button>
        <button type="button" className="new-page" onClick={onCreateDatabase}>
          + New database
        </button>
        <div className="sidebar-links">
          <button type="button" aria-current={place === "trash" ? "page" : undefined} onClick={onOpenTrash}>
            Trash
          </button>
          <button type="button" aria-current={place === "settings" ? "page" : undefined} onClick={onOpenSettings}>
            Settings
          </button>
          <button type="button" className="sidebar-shortcuts" onClick={onShowShortcuts}>
            Shortcuts
          </button>
          {onSignOut && (
            <button type="button" onClick={onSignOut}>
              Sign out
            </button>
          )}
        </div>
      </div>
    </nav>
  );
}
