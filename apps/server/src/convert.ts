import * as Y from "yjs";
import { BODY_FIELD, storeBody } from "./body.js";
import type { Db } from "./db.js";
import { DatabaseError, createDatabase, createProperty, createRow, setCell, type Property } from "./databases.js";
import { getPage } from "./pages.js";

const LIST_TYPES = new Set(["bulletList", "orderedList", "taskList"]);

const elements = (node: Y.XmlFragment | Y.XmlElement) => node.toArray().filter((child): child is Y.XmlElement => child instanceof Y.XmlElement);

interface InlineContent {
  text: string;
  links: string[];
  // Bold, a second link or a line break: a title can't hold them, so the original goes in the row's body too.
  rich: boolean;
}

export function readInline(paragraph: Y.XmlElement): InlineContent {
  const parts: string[] = [];
  const links: string[] = [];
  let rich = false;
  for (const child of paragraph.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const op of child.toDelta() as { insert?: unknown; attributes?: Record<string, { href?: string } | undefined> }[]) {
        if (typeof op.insert === "string") parts.push(op.insert);
        const href = op.attributes?.link?.href;
        if (typeof href === "string") links.push(href);
        if (Object.keys(op.attributes ?? {}).some((mark) => mark !== "link")) rich = true;
      }
    } else {
      parts.push(" ");
      rich = true;
    }
  }
  return { text: parts.join("").trim(), links, rich: rich || links.length > 1 };
}

function headingBefore(fragment: Y.XmlFragment, index: number): string | null {
  const previous = index > 0 ? fragment.get(index - 1) : null;
  return previous instanceof Y.XmlElement && previous.nodeName === "heading" ? readInline(previous).text || null : null;
}

// One row per item. The list's own text is what a person wrote, so anything a row's cells can't hold goes in its body
// rather than being dropped. Runs inside the caller's transaction, on a draft of the page's document.
export function listToTable(db: Db, pageId: string, doc: Y.Doc, index: number, expected?: { type: string; items: number; firstItem: string }): { databaseId: string; viewId: string; rows: number } {
  const page = getPage(db, pageId);
  if (!page || page.trashed_at) throw new DatabaseError("Page not found", 404);
  const fragment = doc.getXmlFragment(BODY_FIELD);
  const list = index >= 0 && index < fragment.length ? fragment.get(index) : null;
  if (!(list instanceof Y.XmlElement) || !LIST_TYPES.has(list.nodeName)) throw new DatabaseError("Put the cursor in a list first");
  // An edit from elsewhere can shift what's at this position, and turning the wrong list into a table is hard to undo.
  if (expected) {
    const firstItem = elements(list)[0];
    const firstBlock = firstItem && elements(firstItem)[0];
    const firstText = firstBlock?.nodeName === "paragraph" ? readInline(firstBlock).text : "";
    if (list.nodeName !== expected.type || elements(list).length !== expected.items || firstText !== expected.firstItem.trim()) throw new DatabaseError("This page just changed. Try again.", 409);
  }

  const info = createDatabase(db, { parent_id: pageId, title: headingBefore(fragment, index) ?? `${page.title || "Untitled"} list` });
  const titled = elements(list);
  const hasTasks = list.nodeName === "taskList";
  const hasLinks = titled.some((item) => {
    const first = elements(item)[0];
    return first ? readInline(first).links.length > 0 : false;
  });
  const done: Property | null = hasTasks ? createProperty(db, info.database.id, { name: "Done", type: "checkbox" }) : null;
  const link: Property | null = hasLinks ? createProperty(db, info.database.id, { name: "Link", type: "url" }) : null;

  let rows = 0;
  for (const item of titled) {
    const children = elements(item);
    const first = children[0];
    const inline = first?.nodeName === "paragraph" ? readInline(first) : { text: "", links: [], rich: false };
    const rest = first?.nodeName === "paragraph" ? children.slice(1) : children;
    const checked = item.getAttribute("checked") as unknown;
    const ticked = checked === true || checked === "true";
    // Only an item with truly nothing in it can be left behind.
    if (!inline.text && !inline.rich && !ticked && rest.length === 0) continue;
    const row = createRow(db, info.database.id, { title: inline.text });
    if (done && ticked) setCell(db, row.id, done.id, true, { snapshot: false });
    if (link && inline.links[0]) setCell(db, row.id, link.id, inline.links[0], { snapshot: false });
    const forBody = [...(inline.rich && first ? [first] : []), ...rest];
    if (forBody.length > 0) {
      const body = new Y.Doc();
      body.getXmlFragment(BODY_FIELD).insert(0, forBody.map((node) => node.clone()));
      storeBody(db, row.id, body);
      body.destroy();
    }
    rows += 1;
  }

  const reference = new Y.XmlElement("pageRef");
  reference.setAttribute("pageId", info.database.id);
  reference.setAttribute("viewId", info.views[0]!.id);
  doc.transact(() => {
    fragment.delete(index, 1);
    fragment.insert(index, [reference]);
  });
  return { databaseId: info.database.id, viewId: info.views[0]!.id, rows };
}
