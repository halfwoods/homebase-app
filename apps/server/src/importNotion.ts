import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import * as Y from "yjs";
import { BODY_FIELD, loadBody, snapshotRevision, storeBody } from "./body.js";
import type { Db } from "./db.js";
import { importDatabases, parseJson, plainText, type Annotation, type DatabaseImportReport, type RichText } from "./importNotionDatabases.js";
import { HOSTED_FILE_PREFIX } from "./notionTranslate.js";
import { createPage, getPage, isDescendant, syncFts, type Page } from "./pages.js";

interface SourceBlock {
  id: string;
  type: string;
  properties: string | null;
  content: string | null;
  format: string | null;
  collection_id: string | null;
  parent_id: string | null;
  parent_table: string | null;
}

type Marks = Record<string, Record<string, unknown>>;
export type Run = { text: string; marks?: Marks } | { hardBreak: true };

export interface BlockNode {
  type: string;
  attrs?: Record<string, unknown>;
  runs?: Run[];
  children?: BlockNode[];
}

export interface ImportReport extends DatabaseImportReport {
  pagesCreated: number;
  pagesSkipped: number;
  databasesAsPageLists: number;
  blocksConverted: Record<string, number>;
  blocksMissingFromCache: number;
  filesNotImported: number;
  unsupported: Record<string, number>;
  pagesRefreshed: number;
  pagesUnchanged: number;
  pagesKeptEdited: number;
  pagesKeptTrashed: number;
  pagesKeptIncomplete: number;
  pagesCreatedInTrash: number;
  pagesNotInSource: number;
  titlesRefreshed: number;
  topLevelBefore: number;
  topLevelAfter: number;
  movedUnderParent: number;
  movedIntoWorkspace: number;
  movedIntoNotFound: number;
  foldersCreated: number;
}

export interface ImportOptions {
  // For a source newer than what's here: pages not edited locally take its version.
  refresh?: boolean;
}

const bodyHash = (doc: Y.Doc) => createHash("sha256").update(doc.getXmlFragment(BODY_FIELD).toString()).digest("hex");

const PAGE_TYPES = new Set(["page", "collection_view_page", "collection_view", "personal_home_page"]);
const SIMPLE_MARKS: Record<string, string> = { b: "bold", i: "italic", s: "strike", c: "code", _: "underline" };
const LIST_WRAPPERS: Record<string, string> = { bulleted_list: "bulletList", numbered_list: "orderedList", to_do: "taskList" };
const LINK_LIKE = new Set(["bookmark", "tweet", "figma", "drive", "typeform", "external_object_instance"]);

const isPublicUrl = (url: string) => /^https?:\/\//.test(url) && !/(?:notion-static\.com|notion\.so\/signed|file\.notion\.so|notionusercontent\.com)/.test(url);

const isEmoji = (icon: unknown): icon is string => typeof icon === "string" && !/^(?:https?:|\/)/.test(icon) && !icon.startsWith("attachment:");

export class NotionCacheImporter {
  private readonly source: Database.Database;
  private readonly report: ImportReport = {
    pagesCreated: 0,
    pagesSkipped: 0,
    databasesAsPageLists: 0,
    blocksConverted: {},
    blocksMissingFromCache: 0,
    filesNotImported: 0,
    unsupported: {},
    pagesRefreshed: 0,
    pagesUnchanged: 0,
    pagesKeptEdited: 0,
    pagesKeptTrashed: 0,
    pagesKeptIncomplete: 0,
    pagesCreatedInTrash: 0,
    pagesNotInSource: 0,
    titlesRefreshed: 0,
    topLevelBefore: 0,
    topLevelAfter: 0,
    movedUnderParent: 0,
    movedIntoWorkspace: 0,
    movedIntoNotFound: 0,
    foldersCreated: 0,
    rowsRefreshed: 0,
    rowsKeptEdited: 0,
    relationsWired: 0,
    rollupsWired: 0,
    propertiesNotAdded: 0,
    databasesIdentityMismatch: 0,
    databasesConverted: 0,
    databasesAlreadyImported: 0,
    databasesWithoutDefinition: 0,
    databasesWithoutHome: 0,
    rowsConverted: 0,
    rowsLeftAsPages: 0,
    cellsConverted: 0,
    viewsConverted: 0,
    viewsSkipped: 0,
    filterRulesDropped: 0,
    formulasConverted: 0,
    formulasWithErrors: 0,
    rollupsNeedingSetup: 0,
    relationsToMissingDatabases: 0,
    relationLinksRepaired: 0,
    rowsAddedToFinishedDatabases: 0,
    linkedPages: 0,
  };
  private readonly visited = new Set<string>();
  private readonly claimedCollections = new Set<string>();
  private readonly titles = new Map<string, string>();
  private readonly bodies: [string, BlockNode[]][] = [];
  private readonly refreshes: { block: SourceBlock; body: BlockNode[] }[] = [];
  private readonly newRows = new Set<string>();
  private readonly loadBlock: Database.Statement<[string], SourceBlock>;

  constructor(
    private readonly db: Db,
    sourcePath: string,
    private readonly options: ImportOptions = {},
  ) {
    this.source = new Database(sourcePath, { readonly: true, fileMustExist: true });
    this.loadBlock = this.source.prepare(
      "SELECT id, type, properties, content, format, collection_id, parent_id, parent_table FROM block WHERE id = ? AND alive = 1 AND moved_to_trash_time IS NULL",
    );
  }

  // All-or-nothing, including its databases, because rows created here only get their values in that later
  // step. Pages already present are left alone unless refreshing, so a failed or repeated run is safe.
  run(): ImportReport {
    // Taken before anything is written, so this run's own writes can't pass for local edits.
    const rowTimes = new Map((this.db.prepare("SELECT id, updated_at FROM page WHERE database_id IS NOT NULL").all() as { id: string; updated_at: number }[]).map((row) => [row.id, row.updated_at]));
    this.db.transaction(() => {
      const pages = this.source
        .prepare(
          `SELECT id, type, properties, content, format, collection_id, parent_id, parent_table FROM block
           WHERE alive = 1 AND moved_to_trash_time IS NULL AND type IN ('page', 'collection_view_page', 'personal_home_page')`,
        )
        .all() as SourceBlock[];
      for (const page of pages) this.titles.set(page.id, this.pageTitle(page));
      const isRoot = (p: SourceBlock) => p.parent_table !== "collection" && (p.parent_table !== "block" || !p.parent_id || !this.hasBlock(p.parent_id));
      for (const page of pages.filter(isRoot)) this.importPage(page, null);
      // A row belongs to its database's page here even if that page can't be reached in the source's tree.
      for (const page of pages) {
        const home = page.parent_table === "collection" && page.parent_id ? this.recordedHome(page.parent_id) : undefined;
        if (home) this.importPage(page, home);
      }
      // Not every parent lists its child, so a parent that's here still takes it. Anything left hangs off
      // a parent that couldn't be reached, so it still surfaces at the top level.
      for (const page of pages) this.importPage(page, page.parent_table === "block" && page.parent_id && getPage(this.db, page.parent_id) ? page.parent_id : null);
      // Bodies wait until every page row exists, because links to pages not yet created would be dropped.
      for (const [id, body] of this.bodies) storeBody(this.db, id, bodyToDoc(body));
      for (const refresh of this.refreshes) this.refreshPage(refresh.block, refresh.body);
      importDatabases(this.db, this.source, this.report, this.newRows, this.options.refresh ? { rowTimes } : {});
      if (this.options.refresh) this.countPagesNotInSource();
    })();
    this.source.close();
    return this.report;
  }

  // Reads the desktop cache to give pages stranded at the top level a place. Nothing is deleted, and a page's
  // edit time doesn't change. What's truly top level stays: a page Notion's API (apiSourcePath) still returns.
  repairTree(apiSourcePath: string): ImportReport {
    const { db, report, source } = this;
    const api = new Database(apiSourcePath, { readonly: true, fileMustExist: true });
    const inNotion = api.prepare("SELECT 1 FROM block WHERE id = ? AND alive = 1");
    const topLevel = () => db.prepare("SELECT id FROM page WHERE parent_id IS NULL AND database_id IS NULL AND trashed_at IS NULL ORDER BY position").all() as { id: string }[];
    const mainSpace = (source.prepare("SELECT space_id FROM block WHERE space_id IS NOT NULL GROUP BY space_id ORDER BY COUNT(*) DESC LIMIT 1").get() as { space_id: string } | undefined)?.space_id;
    const cached = source.prepare("SELECT type, parent_id, parent_table, space_id FROM block WHERE id = ?");
    const viewsOf = source.prepare("SELECT id FROM block WHERE collection_id = ? AND alive = 1 AND moved_to_trash_time IS NULL");
    const made = new Set<string>();
    const databaseFolders = new Map<string, string>();

    // The same id every run, so a repeat finds the page it made rather than making another.
    const folder = (key: string, title: string, parentId: string | null): string => {
      const id = dashed(createHash("sha256").update(`homebase-tree:${key}`).digest("hex").slice(0, 32));
      if (!getPage(db, id)) {
        createPage(db, { id, parent_id: parentId, title });
        made.add(id);
        report.foldersCreated += 1;
      }
      return id;
    };
    // A folder its owner has trashed takes nothing more, because a live page inside it couldn't be seen.
    const place = (id: string, parentId: string): boolean => {
      if (getPage(db, parentId)?.trashed_at !== null) return false;
      const { next } = db.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM page WHERE parent_id IS ?").get(parentId) as { next: number };
      db.prepare("UPDATE page SET parent_id = ?, position = ? WHERE id = ?").run(parentId, next, id);
      return true;
    };
    const workspace = (space: string | null) => {
      const name = space ? (source.prepare("SELECT name FROM space WHERE id = ?").get(space) as { name: string | null } | undefined)?.name : null;
      return folder(`workspace:${space ?? "unknown"}`, name || "Other Notion workspace", null);
    };
    const holder = (space: string | null) => (space === mainSpace ? folder("not-found", NOT_FOUND_TITLE, null) : workspace(space));

    db.transaction(() => {
      const roots = topLevel();
      report.topLevelBefore = roots.length;
      const blocks = new Map(roots.map(({ id }) => [id, cached.get(id) as { type: string; parent_id: string | null; parent_table: string | null; space_id: string | null } | undefined]));
      const siblings = new Map<string, number>();
      for (const block of blocks.values()) {
        if (block?.parent_table === "block" && block.parent_id) siblings.set(block.parent_id, (siblings.get(block.parent_id) ?? 0) + 1);
      }
      const intoHolder = (id: string, parentId: string, space: string | null) => {
        if (!place(id, parentId)) return;
        if (space === mainSpace) report.movedIntoNotFound += 1;
        else report.movedIntoWorkspace += 1;
      };
      // Live, not a database, and not something this page itself contains, which would cut both off from the tree.
      const canHold = (candidate: Page | undefined, id: string): candidate is Page => candidate !== undefined && candidate.trashed_at === null && !candidate.is_database && !candidate.database_id && !isDescendant(db, candidate.id, id);

      for (const { id } of roots) {
        const block = blocks.get(id);
        // Not in the cache means it was made here, and it's where its owner put it.
        if (!block) continue;
        const space = block.space_id;
        const parentHere = block.parent_id ? getPage(db, block.parent_id) : undefined;
        if (block.parent_table === "block" && canHold(parentHere, id)) {
          place(id, parentHere.id);
          report.movedUnderParent += 1;
        } else if (block.parent_table === "collection" && block.parent_id) {
          const view = (viewsOf.all(block.parent_id) as { id: string }[]).map((candidate) => getPage(db, candidate.id)).find((candidate) => canHold(candidate, id));
          if (view) {
            place(id, view.id);
            report.movedUnderParent += 1;
            continue;
          }
          const name = plainText(parseJson<RichText>((source.prepare("SELECT name FROM collection WHERE id = ?").get(block.parent_id) as { name: string | null } | undefined)?.name ?? null));
          const databaseFolder = folder(`database:${block.parent_id}`, name || "Untitled database", holder(space));
          databaseFolders.set(block.parent_id, databaseFolder);
          intoHolder(id, databaseFolder, space);
        } else if (block.parent_table === "block" && block.parent_id) {
          // Pages that shared a lost parent stay together.
          const parentId = (siblings.get(block.parent_id) ?? 0) > 1 ? folder(`parent:${block.parent_id}`, "Pages from a missing parent", holder(space)) : holder(space);
          intoHolder(id, parentId, space);
        } else if ((block.parent_table === "space" || block.parent_table === "team") && block.type !== "personal_home_page") {
          if (space !== mainSpace) {
            intoHolder(id, workspace(space), space);
          } else if (!inNotion.get(id)) {
            intoHolder(id, holder(space), space);
          }
        } else {
          intoHolder(id, holder(space), space);
        }
      }

      // A database with a definition but no view now has a page gathering its rows, so it can become real.
      importDatabases(db, source, report, this.newRows, { repairFolders: databaseFolders });

      // Only the folders made in this run list their contents. An existing page's body is its owner's.
      for (const parentId of made) {
        const parent = getPage(db, parentId)!;
        if (parent.is_database) continue;
        const children = db.prepare("SELECT id FROM page WHERE parent_id = ? AND trashed_at IS NULL ORDER BY position").all(parentId) as { id: string }[];
        const intro: BlockNode[] = parent.title === NOT_FOUND_TITLE ? [{ type: "paragraph", runs: [{ text: NOT_FOUND_NOTE }] }] : [];
        const doc = new Y.Doc();
        loadBody(db, parentId, doc);
        replaceBody(doc, [...intro, ...children.map((child): BlockNode => ({ type: "pageRef", attrs: { pageId: child.id } }))]);
        storeBody(db, parentId, doc);
      }
      report.topLevelAfter = topLevel().length;
    })();
    api.close();
    source.close();
    return report;
  }

  // Never removed, because a page missing from the source may simply be one the owner made here.
  private countPagesNotInSource(): void {
    const known = this.source.prepare("SELECT 1 FROM block WHERE id = ? AND alive = 1");
    for (const { id } of this.db.prepare("SELECT id FROM page WHERE trashed_at IS NULL").all() as { id: string }[]) {
      if (!known.get(id)) this.report.pagesNotInSource += 1;
    }
  }

  private isIncomplete(id: string): boolean {
    return this.source.prepare("SELECT 1 FROM incomplete_page WHERE id = ?").get(id) !== undefined;
  }

  private recordedHome(collection: string): string | undefined {
    return (this.db.prepare("SELECT page_id FROM import_source WHERE source_id = ?").get(collection) as { page_id: string } | undefined)?.page_id;
  }

  // Applied as an edit to the existing document, never a new one. Browsers keep the old state offline, and
  // merging it with an unrelated document would show every block twice.
  private refreshPage(block: SourceBlock, body: BlockNode[]): void {
    const { db, report } = this;
    const page = getPage(db, block.id)!;
    if (page.trashed_at !== null) {
      report.pagesKeptTrashed += 1;
      return;
    }

    const current = new Y.Doc();
    loadBody(db, block.id, current);
    const currentHash = bodyHash(current);
    const baseline = db.prepare("SELECT body_hash, title FROM import_baseline WHERE page_id = ?").get(block.id) as { body_hash: string; title: string } | undefined;
    let originalHash = baseline?.body_hash;
    let originalTitle = baseline?.title;
    if (!baseline) {
      const first = db.prepare("SELECT title, state FROM page_revision WHERE page_id = ? ORDER BY created_at, id LIMIT 1").get(block.id) as { title: string; state: Buffer } | undefined;
      if (first) {
        const original = new Y.Doc();
        Y.applyUpdate(original, first.state);
        originalHash = bodyHash(original);
        originalTitle = first.title;
      }
    }

    const title = this.pageTitle(block);
    const titleUntouched = page.title === originalTitle;
    if (titleUntouched && title && title !== page.title) {
      db.prepare("UPDATE page SET title = ? WHERE id = ?").run(title, block.id);
      syncFts(db, block.id);
      report.titlesRefreshed += 1;
    }
    const baselineTitle = titleUntouched && title ? title : (originalTitle ?? page.title);

    if (currentHash !== originalHash) {
      report.pagesKeptEdited += 1;
      return;
    }
    // Only ordinary pages have a body to take, and only one read in full, or a failed read could wipe good content.
    const incomplete = block.type !== "page" || this.isIncomplete(block.id) || (body.length === 0 && current.getXmlFragment(BODY_FIELD).length > 0);
    if (incomplete) {
      report.pagesKeptIncomplete += 1;
      db.prepare("INSERT OR REPLACE INTO import_baseline (page_id, body_hash, title) VALUES (?, ?, ?)").run(block.id, currentHash, baselineTitle);
      return;
    }
    const incoming = bodyToDoc(body);
    const incomingHash = bodyHash(incoming);
    if (incomingHash === currentHash) {
      report.pagesUnchanged += 1;
    } else {
      // A restore point, in case the import turns out wrong for this page.
      snapshotRevision(db, block.id, current);
      replaceBody(current, body);
      // Stamped with Notion's time, so this write isn't mistaken for a local edit of a row. Never earlier than
      // the page's current time, or a row whose cells were edited here would lose the sign of that edit.
      const source = this.source.prepare("SELECT last_edited_time FROM block WHERE id = ?").get(block.id) as { last_edited_time: number | null } | undefined;
      storeBody(db, block.id, current, Math.max(source?.last_edited_time ?? 0, page.updated_at));
      report.pagesRefreshed += 1;
    }
    db.prepare("INSERT OR REPLACE INTO import_baseline (page_id, body_hash, title) VALUES (?, ?, ?)").run(block.id, incomingHash, baselineTitle);
  }

  private hasBlock(id: string): boolean {
    return this.loadBlock.get(id) !== undefined;
  }

  private pageTitle(block: SourceBlock): string {
    if (block.type === "collection_view" || block.type === "collection_view_page") {
      const collection = this.collectionId(block);
      const row = collection
        ? (this.source.prepare("SELECT name FROM collection WHERE id = ?").get(collection) as { name: string | null } | undefined)
        : undefined;
      const name = plainText(parseJson<RichText>(row?.name ?? null));
      if (name) return name;
    }
    return plainText(parseJson<{ title?: RichText }>(block.properties)?.title ?? null);
  }

  private collectionId(block: SourceBlock): string | null {
    return block.collection_id ?? parseJson<{ collection_pointer?: { id?: string } }>(block.format)?.collection_pointer?.id ?? null;
  }

  private importPage(block: SourceBlock, parentId: string | null): void {
    if (this.visited.has(block.id)) return;
    this.visited.add(block.id);

    const children: SourceBlock[] = [];
    const body = this.convertChildren(parseJson<string[]>(block.content) ?? [], children);
    const collection = this.collectionId(block);
    // A database already placed here keeps its page, and a linked view never takes the rows from the real one.
    const home = collection ? this.recordedHome(collection) : undefined;
    const isLinkedView = parseJson<{ linked?: boolean }>(block.format)?.linked === true;
    // A page already holding some other database can't take these rows, or they'd join the wrong one.
    const holdsAnotherDatabase = !home && getPage(this.db, block.id)?.is_database === 1;
    if (collection && !this.claimedCollections.has(collection) && !holdsAnotherDatabase && (home ? home === block.id : !isLinkedView)) {
      this.claimedCollections.add(collection);
      this.report.databasesAsPageLists += 1;
      children.push(
        ...(this.source
          .prepare(
            `SELECT id, type, properties, content, format, collection_id, parent_id, parent_table FROM block
             WHERE parent_id = ? AND parent_table = 'collection' AND alive = 1 AND moved_to_trash_time IS NULL ORDER BY created_time`,
          )
          .all(collection) as SourceBlock[]),
      );
    }

    if (getPage(this.db, block.id)) {
      if (this.options.refresh) this.refreshes.push({ block, body });
      else this.report.pagesSkipped += 1;
    } else {
      const icon = parseJson<{ page_icon?: unknown }>(block.format)?.page_icon;
      // A row added since the database's own import still has to obey the row rules.
      const isRow = block.parent_table === "collection" && parentId !== null && getPage(this.db, parentId)?.is_database === 1;
      createPage(this.db, { id: block.id, parent_id: parentId, title: this.pageTitle(block), icon: isEmoji(icon) ? icon : null, database_id: isRow ? parentId : null });
      // Sharing the parent's timestamp makes it part of that trashed subtree, so it comes back if that's restored.
      const trashedAt = parentId ? getPage(this.db, parentId)?.trashed_at : null;
      if (trashedAt) {
        this.db.prepare("UPDATE page SET trashed_at = ? WHERE id = ?").run(trashedAt, block.id);
        this.report.pagesCreatedInTrash += 1;
      }
      if (isRow) this.newRows.add(block.id);
      this.bodies.push([block.id, body]);
      this.report.pagesCreated += 1;
    }
    for (const child of children) this.importPage(child, block.id);
  }

  private convertChildren(ids: string[], pages: SourceBlock[]): BlockNode[] {
    const nodes: BlockNode[] = [];
    for (const id of ids) {
      const block = this.loadBlock.get(id);
      if (!block) {
        this.report.blocksMissingFromCache += 1;
        continue;
      }
      const wrapper = LIST_WRAPPERS[block.type];
      const converted = this.convertBlock(block, pages);
      this.report.blocksConverted[block.type] = (this.report.blocksConverted[block.type] ?? 0) + 1;
      const last = nodes.at(-1);
      if (wrapper && last?.type === wrapper) last.children!.push(...converted);
      else if (wrapper) nodes.push({ type: wrapper, children: converted });
      else nodes.push(...converted);
    }
    return nodes;
  }

  private convertBlock(block: SourceBlock, pages: SourceBlock[]): BlockNode[] {
    const properties = parseJson<Record<string, RichText>>(block.properties) ?? {};
    const format = parseJson<Record<string, unknown>>(block.format) ?? {};
    const title = properties.title ?? null;
    const runs = this.toRuns(title);
    const kids = () => this.convertChildren(parseJson<string[]>(block.content) ?? [], pages);
    const paragraph = (r: Run[] = runs): BlockNode => ({ type: "paragraph", runs: r });

    if (PAGE_TYPES.has(block.type)) {
      pages.push(block);
      return [{ type: "pageRef", attrs: { pageId: block.id } }];
    }
    switch (block.type) {
      case "page_link": {
        const target = format.target_page;
        return typeof target === "string" ? [{ type: "pageRef", attrs: { pageId: target } }] : [];
      }
      case "text":
        return [paragraph(), ...kids()];
      case "header":
        return [{ type: "heading", attrs: { level: 1 }, runs }, ...kids()];
      case "sub_header":
        return [{ type: "heading", attrs: { level: 2 }, runs }, ...kids()];
      case "sub_sub_header":
        return [{ type: "heading", attrs: { level: 3 }, runs }, ...kids()];
      case "bulleted_list":
      case "numbered_list":
        return [{ type: "listItem", children: [paragraph(), ...kids()] }];
      case "to_do":
        return [{ type: "taskItem", attrs: { checked: plainText(properties.checked ?? null) === "Yes" }, children: [paragraph(), ...kids()] }];
      case "quote":
        return [{ type: "blockquote", children: [paragraph(), ...kids()] }];
      case "code":
        return [{ type: "codeBlock", attrs: { language: plainText(properties.language ?? null).toLowerCase() || null }, runs: [{ text: plainText(title) }] }];
      case "divider":
        return [{ type: "horizontalRule" }];
      case "callout": {
        const icon = format.page_icon;
        return [{ type: "callout", attrs: { icon: isEmoji(icon) ? icon : "💡" }, children: [paragraph(), ...kids()] }];
      }
      case "toggle":
        return [
          {
            type: "details",
            attrs: { open: false },
            children: [
              { type: "detailsSummary", runs },
              { type: "detailsContent", children: nonEmpty(kids()) },
            ],
          },
        ];
      case "column_list":
        return this.convertColumns(block, pages);
      case "table":
        return [this.convertTable(block, format)];
      case "transclusion_container":
      case "transclusion_reference":
        return kids();
      case "image":
        return this.convertImage(properties, format);
      case "video":
      case "file":
      case "pdf":
      case "audio":
      case "embed":
        return this.convertMedia(block.type, properties, format);
      case "table_of_contents":
      case "breadcrumb":
        // These render from page structure, and the app has no equivalent yet.
        this.count(block.type);
        return [];
      default:
        if (LINK_LIKE.has(block.type)) {
          const url = plainText(properties.link ?? properties.source ?? null);
          if (/^https?:\/\//.test(url)) return [{ type: "bookmark", attrs: { url } }];
        }
        this.count(block.type);
        return title ? [paragraph(), ...kids()] : kids();
    }
  }

  private convertColumns(block: SourceBlock, pages: SourceBlock[]): BlockNode[] {
    const columns: BlockNode[] = [];
    for (const id of parseJson<string[]>(block.content) ?? []) {
      const column = this.loadBlock.get(id);
      if (!column) {
        this.report.blocksMissingFromCache += 1;
        continue;
      }
      this.report.blocksConverted.column = (this.report.blocksConverted.column ?? 0) + 1;
      columns.push({ type: "column", children: nonEmpty(this.convertChildren(parseJson<string[]>(column.content) ?? [], pages)) });
    }
    // The schema needs at least two columns, so a lone survivor becomes ordinary content.
    if (columns.length < 2) return columns.flatMap((c) => c.children ?? []);
    return [{ type: "columns", children: columns }];
  }

  private convertTable(block: SourceBlock, format: Record<string, unknown>): BlockNode {
    const order = (format.table_block_column_order as string[] | undefined) ?? [];
    const hasHeader = format.table_block_column_header === true;
    const rows: BlockNode[] = [];
    for (const id of parseJson<string[]>(block.content) ?? []) {
      const row = this.loadBlock.get(id);
      if (!row) {
        this.report.blocksMissingFromCache += 1;
        continue;
      }
      this.report.blocksConverted.table_row = (this.report.blocksConverted.table_row ?? 0) + 1;
      const cells = parseJson<Record<string, RichText>>(row.properties) ?? {};
      const headerRow = hasHeader && rows.length === 0;
      rows.push({
        type: "tableRow",
        children: order.map((column) => ({
          type: headerRow ? "tableHeader" : "tableCell",
          attrs: { colspan: 1, rowspan: 1 },
          children: [{ type: "paragraph", runs: this.toRuns(cells[column] ?? null) }],
        })),
      });
    }
    return { type: "table", children: rows };
  }

  private convertImage(properties: Record<string, RichText>, format: Record<string, unknown>): BlockNode[] {
    const url = (format.display_source as string | undefined) ?? plainText(properties.source ?? null);
    if (isPublicUrl(url) || url.startsWith(HOSTED_FILE_PREFIX)) return [{ type: "image", attrs: { src: url, alt: plainText(properties.alt_text ?? null) || null } }];
    return this.fileNotice("Image");
  }

  private convertMedia(type: string, properties: Record<string, RichText>, format: Record<string, unknown>): BlockNode[] {
    const url = plainText(properties.source ?? null);
    const stored = format.file_meta as { name: string; mime: string; size: number } | undefined;
    if (stored && url.startsWith(HOSTED_FILE_PREFIX)) return [{ type: "attachment", attrs: { url, name: stored.name, mime: stored.mime, size: stored.size } }];
    if (type === "embed" && url.startsWith("https://")) return [{ type: "embed", attrs: { url } }];
    if (isPublicUrl(url)) return [{ type: "bookmark", attrs: { url } }];
    const label = plainText(properties.title ?? null);
    return this.fileNotice(label ? `File “${label}”` : "File");
  }

  // Files hosted by Notion need its signed-in session, so the gap is left visible on the page.
  private fileNotice(label: string): BlockNode[] {
    this.report.filesNotImported += 1;
    return [{ type: "paragraph", runs: [{ text: `[${label} not imported yet]`, marks: { italic: {} } }] }];
  }

  private count(type: string): void {
    this.report.unsupported[type] = (this.report.unsupported[type] ?? 0) + 1;
  }

  toRuns(rich: RichText | null): Run[] {
    const runs: Run[] = [];
    for (const [text, annotations] of rich ?? []) {
      const marks: Marks = {};
      let content = text;
      for (const [code, value] of annotations ?? []) {
        const simple = SIMPLE_MARKS[code];
        if (simple) marks[simple] = {};
        else if (code === "a" && typeof value === "string") marks.link = { href: value.replace(/^\/([0-9a-f]{32})$/, (_, id: string) => `/p/${dashed(id)}`) };
        else if (code === "p" && typeof value === "string") {
          content = this.titles.get(value) || (text !== "‣" ? text : "Untitled");
          marks.link = { href: `/p/${value}` };
        } else if (code === "d" && value && typeof value === "object") content = (value as { start_date?: string }).start_date ?? content;
        else if (code === "u") content = text !== "‣" ? text : "@person";
      }
      const parts = content.split("\n");
      parts.forEach((part, index) => {
        if (index > 0) runs.push({ hardBreak: true });
        if (part) runs.push(Object.keys(marks).length ? { text: part, marks } : { text: part });
      });
    }
    return runs;
  }
}

const NOT_FOUND_TITLE = "Not found in Notion";
const NOT_FOUND_NOTE = "Notion couldn't find these pages during the import, so they came from the Notion desktop app's saved copy. They may have been deleted in Notion, or you may no longer have access to them. Nothing has been removed, and you can move or delete anything here.";

function replaceBody(doc: Y.Doc, body: BlockNode[]): void {
  const fragment = doc.getXmlFragment(BODY_FIELD);
  doc.transact(() => {
    fragment.delete(0, fragment.length);
    fragment.insert(0, body.map(toXml));
  });
}

const dashed = (id: string) => `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
const nonEmpty = (nodes: BlockNode[]): BlockNode[] => (nodes.length > 0 ? nodes : [{ type: "paragraph" }]);

export function bodyToDoc(body: BlockNode[]): Y.Doc {
  const doc = new Y.Doc();
  doc.getXmlFragment(BODY_FIELD).insert(0, body.map(toXml));
  return doc;
}

function toXml(node: BlockNode): Y.XmlElement {
  const element = new Y.XmlElement(node.type);
  for (const [key, value] of Object.entries(node.attrs ?? {})) {
    // The editor's binding stores attribute values as-is, so booleans and numbers stay typed.
    if (value !== null && value !== undefined) element.setAttribute(key, value as string);
  }
  if (node.children) element.insert(0, node.children.map(toXml));
  if (node.runs) element.insert(0, runsToXml(node.runs));
  return element;
}

function runsToXml(runs: Run[]): (Y.XmlText | Y.XmlElement)[] {
  const out: (Y.XmlText | Y.XmlElement)[] = [];
  let current: { text: Y.XmlText; length: number } | null = null;
  for (const run of runs) {
    if ("hardBreak" in run) {
      out.push(new Y.XmlElement("hardBreak"));
      current = null;
      continue;
    }
    if (!current) {
      current = { text: new Y.XmlText(), length: 0 };
      out.push(current.text);
    }
    current.text.insert(current.length, run.text, run.marks ?? {});
    current.length += run.text.length;
  }
  return out;
}
