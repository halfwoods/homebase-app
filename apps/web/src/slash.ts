import type { Editor, Range } from "@tiptap/core";

export interface SlashActions {
  pickFile: (accept: string) => void;
  askUrl: (label: string, onSubmit: (url: string) => void) => void;
  createSubpage: () => void;
  createDatabase: (inline?: boolean) => void;
  pickView: () => void;
}

export interface SlashItem {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  run: (editor: Editor, range: Range, actions: SlashActions) => void;
}

const start = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range);
const paragraph = { type: "paragraph" };

export const SLASH_ITEMS: SlashItem[] = [
  { id: "text", label: "Text", hint: "Plain paragraph", keywords: "paragraph", run: (e, r) => start(e, r).setParagraph().run() },
  { id: "h1", label: "Heading 1", hint: "Large section title", keywords: "title header", run: (e, r) => start(e, r).setHeading({ level: 1 }).run() },
  { id: "h2", label: "Heading 2", hint: "Medium section title", keywords: "subtitle header", run: (e, r) => start(e, r).setHeading({ level: 2 }).run() },
  { id: "h3", label: "Heading 3", hint: "Small section title", keywords: "subheader", run: (e, r) => start(e, r).setHeading({ level: 3 }).run() },
  { id: "bullets", label: "Bulleted list", hint: "Simple list", keywords: "ul unordered", run: (e, r) => start(e, r).toggleBulletList().run() },
  { id: "numbers", label: "Numbered list", hint: "Ordered list", keywords: "ol ordered", run: (e, r) => start(e, r).toggleOrderedList().run() },
  { id: "todo", label: "To-do list", hint: "Checkboxes", keywords: "task check", run: (e, r) => start(e, r).toggleTaskList().run() },
  { id: "toggle", label: "Toggle", hint: "Collapsible section", keywords: "details collapse", run: (e, r) => start(e, r).setDetails().run() },
  { id: "quote", label: "Quote", hint: "Quoted passage", keywords: "blockquote", run: (e, r) => start(e, r).toggleBlockquote().run() },
  { id: "code", label: "Code", hint: "Code block", keywords: "snippet pre", run: (e, r) => start(e, r).setCodeBlock().run() },
  { id: "divider", label: "Divider", hint: "Horizontal line", keywords: "rule hr separator", run: (e, r) => start(e, r).setHorizontalRule().run() },
  {
    id: "callout",
    label: "Callout",
    hint: "Highlighted note",
    keywords: "note info",
    run: (e, r) => start(e, r).insertContent({ type: "callout", content: [paragraph] }).run(),
  },
  { id: "table", label: "Table", hint: "Rows and columns", keywords: "grid", run: (e, r) => start(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
  {
    id: "columns",
    label: "Two columns",
    hint: "Side-by-side layout",
    keywords: "layout split",
    run: (e, r) => {
      start(e, r)
        .insertContent({
          type: "columns",
          content: [
            { type: "column", content: [paragraph] },
            { type: "column", content: [paragraph] },
          ],
        })
        .run();
      // Insertion leaves the cursor in the last column; people expect to start writing in the first.
      const { $from } = e.state.selection;
      for (let depth = $from.depth; depth > 0; depth--) {
        if ($from.node(depth).type.name === "columns") {
          e.commands.setTextSelection($from.start(depth) + 2);
          break;
        }
      }
    },
  },
  {
    id: "page",
    label: "Page",
    hint: "Nested page",
    keywords: "subpage child",
    run: (e, r, a) => {
      start(e, r).run();
      a.createSubpage();
    },
  },
  {
    id: "database",
    label: "Database",
    hint: "Table, board, calendar and more",
    keywords: "table board collection",
    run: (e, r, a) => {
      start(e, r).run();
      a.createDatabase();
    },
  },
  {
    id: "inline-database",
    label: "Inline database",
    hint: "A live database view in this page",
    keywords: "table board collection",
    run: (e, r, a) => {
      start(e, r).run();
      a.createDatabase(true);
    },
  },
  {
    id: "existing-view",
    label: "Existing table view",
    hint: "Show a saved view of a table you already have",
    keywords: "linked database view table",
    run: (e, r, a) => {
      start(e, r).run();
      a.pickView();
    },
  },
  {
    id: "image",
    label: "Image",
    hint: "Upload a picture",
    keywords: "photo picture",
    run: (e, r, a) => {
      start(e, r).run();
      a.pickFile("image/*");
    },
  },
  {
    id: "video",
    label: "Video",
    hint: "Upload a video",
    keywords: "movie mp4",
    run: (e, r, a) => {
      start(e, r).run();
      a.pickFile("video/mp4,video/webm");
    },
  },
  {
    id: "file",
    label: "File",
    hint: "Upload any file",
    keywords: "attachment pdf upload",
    run: (e, r, a) => {
      start(e, r).run();
      a.pickFile("");
    },
  },
  {
    id: "bookmark",
    label: "Bookmark",
    hint: "Saved web link",
    keywords: "link url",
    run: (e, r, a) => {
      start(e, r).run();
      a.askUrl("Bookmark link", (url) => e.chain().focus().insertContent({ type: "bookmark", attrs: { url } }).run());
    },
  },
  {
    id: "embed",
    label: "Embed",
    hint: "Show a web page inline",
    keywords: "iframe figma drive",
    run: (e, r, a) => {
      start(e, r).run();
      a.askUrl("Embed link (https)", (url) => e.chain().focus().insertContent({ type: "embed", attrs: { url } }).run());
    },
  },
];

export function filterSlashItems(query: string): SlashItem[] {
  const q = query.toLowerCase();
  return SLASH_ITEMS.filter((item) => `${item.label} ${item.keywords}`.toLowerCase().includes(q));
}
