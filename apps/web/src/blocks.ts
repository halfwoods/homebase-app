import { Node, mergeAttributes } from "@tiptap/core";
import { api, type LinkPreview, type Page } from "./api";
import { mountInlineDatabase } from "./database/InlineDatabase";

type Listener = () => void;

function describePage(page: Page, pagesInside: number): string {
  const edited = new Date(page.updated_at);
  const sameYear = edited.getFullYear() === new Date().getFullYear();
  const parts = [
    page.is_database || page.linked_database_id ? "Table" : "",
    pagesInside > 0 ? `${pagesInside} ${pagesInside === 1 ? "page" : "pages"}` : "",
    `edited ${edited.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" })}`,
  ];
  return parts.filter(Boolean).join(" · ");
}

// Node views live outside React, so page titles reach them through this small store.
export const pageDirectory = {
  titles: new Map<string, string>(),
  // What a card can say about a page besides its name.
  abouts: new Map<string, string>(),
  // Pages outside the tree, such as rows and pages inside them, are fetched when first needed.
  fetched: new Map<string, string | null>(),
  listeners: new Set<Listener>(),
  open: (_id: string): void => {},
  onError: (_message: string): void => {},
  label(p: { title: string; icon: string | null }) {
    return `${p.icon ? `${p.icon} ` : ""}${p.title || "Untitled"}`;
  },
  update(pages: Page[]) {
    this.titles = new Map(pages.map((p) => [p.id, this.label(p)]));
    const inside = new Map<string, number>();
    for (const p of pages) if (p.parent_id) inside.set(p.parent_id, (inside.get(p.parent_id) ?? 0) + 1);
    this.abouts = new Map(pages.map((p) => [p.id, describePage(p, inside.get(p.id) ?? 0)]));
    this.notify();
  },
  notify() {
    for (const listener of this.listeners) listener();
  },
  title(id: string): string | null {
    const known = this.titles.get(id) ?? this.fetched.get(id);
    if (known !== undefined) return known;
    this.fetched.set(id, null);
    api.page(id).then(
      (page) => {
        this.fetched.set(id, this.label(page));
        this.notify();
      },
      () => undefined,
    );
    return null;
  },
};

// Block attributes can arrive from imports and other clients, so URLs are checked at render time.
function safeUrl(value: unknown, protocols: string[]): string | null {
  try {
    const url = new URL(String(value));
    return protocols.includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

const isLocalFile = (value: unknown): value is string => typeof value === "string" && /^\/hb\/api\/files\/[0-9a-f]{64}$/.test(value);

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(0)} KB`;
  if (size < 1024 ** 3) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  return `${(size / 1024 ** 3).toFixed(1)} GB`;
}

// Above the link mark's rule, or a pasted block rendered as a link would come back as plain linked text.
const LINK_BEATING_PRIORITY = 1100;

export const Callout = Node.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes() {
    return {
      icon: {
        default: "💡",
        parseHTML: (el) => el.getAttribute("data-icon"),
        renderHTML: (attrs) => ({ "data-icon": attrs.icon as string }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "div[data-callout]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-callout": "" }), 0];
  },
});

export const Columns = Node.create({
  name: "columns",
  group: "block",
  content: "column{2,}",
  isolating: true,
  parseHTML() {
    return [{ tag: "div[data-columns]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-columns": "" }), 0];
  },
});

export const Column = Node.create({
  name: "column",
  content: "block+",
  isolating: true,
  parseHTML() {
    return [{ tag: "div[data-column]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-column": "" }), 0];
  },
});

export const PageRef = Node.create({
  name: "pageRef",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { pageId: { default: null }, viewId: { default: null } };
  },
  parseHTML() {
    return [{ tag: "a[data-page-ref]", priority: LINK_BEATING_PRIORITY, getAttrs: (el) => ({ pageId: el.getAttribute("data-page-ref"), viewId: el.getAttribute("data-view-id") }) }];
  },
  renderHTML({ node }) {
    return ["a", { "data-page-ref": node.attrs.pageId as string, "data-view-id": node.attrs.viewId as string | null, href: `/p/${node.attrs.pageId as string}` }, "Page"];
  },
  addNodeView() {
    return ({ node }) => {
      const pageId = node.attrs.pageId as string;
      const viewId = node.attrs.viewId as string | null;
      if (viewId) {
        const dom = document.createElement("div");
        dom.className = "database-block";
        dom.dataset.database = pageId;
        dom.contentEditable = "false";
        const unmount = mountInlineDatabase(dom, pageId, viewId, (id) => pageDirectory.open(id), (message) => pageDirectory.onError(message));
        return { dom, stopEvent: () => true, ignoreMutation: () => true, destroy: unmount };
      }
      const dom = document.createElement("a");
      dom.className = "page-ref";
      dom.href = `/p/${pageId}`;
      dom.contentEditable = "false";
      const render = () => {
        const title = pageDirectory.title(pageId);
        const name = document.createElement("span");
        name.className = "page-ref-title";
        name.textContent = title ?? "Page unavailable";
        dom.replaceChildren(name);
        const about = pageDirectory.abouts.get(pageId);
        if (about) {
          const line = document.createElement("small");
          line.textContent = about;
          dom.append(line);
        }
        dom.classList.toggle("page-ref-missing", title === null);
      };
      render();
      pageDirectory.listeners.add(render);
      dom.addEventListener("click", (event) => {
        event.preventDefault();
        pageDirectory.open(pageId);
      });
      return {
        dom,
        ignoreMutation: () => true,
        destroy: () => pageDirectory.listeners.delete(render),
      };
    };
  },
});

// One answer per link for this tab, however many cards show it or how often the page redraws.
const previews = new Map<string, Promise<LinkPreview>>();

function linkPreview(url: string): Promise<LinkPreview> {
  let known = previews.get(url);
  if (!known) {
    known = api.linkPreview(url);
    previews.set(url, known);
    // A refusal can be temporary, so a long-open tab asks again next time. The server decides whether to try the site.
    known.then((answer) => answer.status === "failed" && previews.delete(url), () => previews.delete(url));
  }
  return known;
}

function shortAddress(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.hostname.replace(/^www\./, "")}${path.length > 40 ? `${path.slice(0, 40)}…` : path}`;
  } catch {
    return url;
  }
}

function renderCard(dom: HTMLElement, url: string, preview: LinkPreview | null): void {
  dom.replaceChildren();
  const link = document.createElement("a");
  link.className = "bookmark-link";
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  const text = document.createElement("span");
  text.className = "bookmark-text";
  const title = document.createElement("strong");
  title.textContent = preview?.title || shortAddress(url);
  text.append(title);
  if (preview?.description) {
    const description = document.createElement("span");
    description.className = "bookmark-description";
    description.textContent = preview.description;
    text.append(description);
  }
  const place = document.createElement("small");
  const refusal = preview?.status === "failed" ? `No preview: ${preview.detail ?? "the site couldn't be read"}` : preview?.detail ? `Last check failed: ${preview.detail}` : "";
  place.textContent = [preview?.title ? shortAddress(url) : "", refusal].filter(Boolean).join(" · ");
  if (place.textContent) text.append(place);
  link.append(text);
  if (preview?.image) {
    const image = document.createElement("img");
    image.src = preview.image;
    image.alt = "";
    image.loading = "lazy";
    link.append(image);
  }
  dom.append(link);

  const actions = document.createElement("div");
  actions.className = "bookmark-actions";
  if (preview?.copy) {
    const saved = document.createElement("a");
    saved.href = `/hb/api/links/copy/${preview.copy.hash}`;
    saved.target = "_blank";
    saved.rel = "noopener";
    saved.textContent = `Saved copy, ${new Date(preview.copy.fetched_at).toLocaleDateString()}`;
    actions.append(saved);
  }
  if (preview?.copy_refused) {
    const refused = document.createElement("span");
    refused.className = "bookmark-refused";
    refused.textContent = `Couldn't save a copy: ${preview.copy_refused}`;
    actions.append(refused);
  }
  const save = document.createElement("button");
  save.type = "button";
  save.textContent = preview?.copy ? "Save again" : "Save a copy";
  save.addEventListener("click", () => {
    save.disabled = true;
    save.textContent = "Saving";
    api.saveLinkCopy(url).then(
      (updated) => {
        previews.set(url, Promise.resolve(updated));
        renderCard(dom, url, updated);
      },
      (error: Error) => {
        pageDirectory.onError(`Couldn't save a copy: ${error.message}`);
        renderCard(dom, url, preview);
      },
    );
  });
  actions.append(save);
  dom.append(actions);
}

export const Bookmark = Node.create({
  name: "bookmark",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { url: { default: null } };
  },
  parseHTML() {
    return [{ tag: "a[data-bookmark]", priority: LINK_BEATING_PRIORITY, getAttrs: (el) => ({ url: el.getAttribute("href") }) }];
  },
  renderHTML({ node }) {
    const url = safeUrl(node.attrs.url, ["http:", "https:"]);
    if (!url) return ["div", { class: "block-invalid" }, "Invalid bookmark link"];
    return ["a", { "data-bookmark": "", class: "bookmark", href: url, target: "_blank", rel: "noopener noreferrer" }, url];
  },
  addNodeView() {
    return ({ node }) => {
      const url = safeUrl(node.attrs.url, ["http:", "https:"]);
      const dom = document.createElement("div");
      dom.contentEditable = "false";
      if (!url) {
        dom.className = "block-invalid";
        dom.textContent = "Invalid bookmark link";
        return { dom };
      }
      dom.className = "bookmark-card";
      renderCard(dom, url, null);
      // Asked for only as a card comes into view, so a long page doesn't ask every site at once.
      const observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        linkPreview(url).then((preview) => renderCard(dom, url, preview), () => undefined);
      });
      observer.observe(dom);
      return { dom, stopEvent: () => true, ignoreMutation: () => true, destroy: () => observer.disconnect() };
    };
  },
});

export const Embed = Node.create({
  name: "embed",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { url: { default: null } };
  },
  parseHTML() {
    return [{ tag: "div[data-embed]", getAttrs: (el) => ({ url: el.getAttribute("data-embed") }) }];
  },
  renderHTML({ node }) {
    const url = safeUrl(node.attrs.url, ["https:"]);
    if (!url) return ["div", { class: "block-invalid" }, "Embeds need an https link"];
    return [
      "div",
      { "data-embed": url, class: "embed" },
      ["iframe", { src: url, sandbox: "allow-scripts allow-same-origin allow-popups allow-forms", loading: "lazy", referrerpolicy: "no-referrer", title: "Embedded content" }],
    ];
  },
});

export const Attachment = Node.create({
  name: "attachment",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return { url: { default: null }, name: { default: "File" }, mime: { default: "" }, size: { default: 0 } };
  },
  parseHTML() {
    return [
      {
        tag: "[data-attachment]",
        priority: LINK_BEATING_PRIORITY,
        getAttrs: (el) => ({ url: el.getAttribute("data-url"), name: el.getAttribute("data-name") ?? "File", mime: el.getAttribute("data-mime") ?? "", size: Number(el.getAttribute("data-size") ?? 0) }),
      },
    ];
  },
  renderHTML({ node }) {
    const { url, name, mime, size } = node.attrs as { url: unknown; name: string; mime: string; size: number };
    // Copy and paste goes through this HTML, so everything the block needs has to survive the trip.
    const data = { "data-attachment": "", "data-url": String(url ?? ""), "data-name": name, "data-mime": mime, "data-size": String(size) };
    if (!isLocalFile(url)) return ["div", { ...data, class: "block-invalid" }, "File unavailable"];
    if (mime === "video/mp4" || mime === "video/webm") {
      return ["video", { ...data, class: "attachment-video", src: url, controls: "true", preload: "metadata" }];
    }
    return ["a", { ...data, class: "attachment", href: url, target: "_blank", rel: "noopener" }, `${name} · ${formatBytes(size)}`];
  },
});

// A browser won't follow a link inside something editable, so this does. Pages here open in the app, and anything else in a new tab.
export function followLink(href: string, newTab: boolean): void {
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return;
  }
  if (!["http:", "https:", "mailto:", "tel:"].includes(url.protocol)) return;
  const here = url.origin === location.origin;
  if (newTab || !here) {
    window.open(url.href, "_blank", "noopener");
    return;
  }
  const pageId = /^\/p\/([\w-]+)$/.exec(url.pathname)?.[1];
  // A link to a particular view or spot carries it in the address, so that has to go through the address too.
  if (pageId && !url.search && !url.hash) pageDirectory.open(pageId);
  else location.assign(url.href);
}
