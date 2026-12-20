import { copyFileSync, createReadStream, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { Db } from "./db.js";
import { saveFile } from "./files.js";
import { NotionCacheImporter, type ImportReport } from "./importNotion.js";
import { fetchNotion, type FetchReport } from "./notionFetch.js";
import { translateNotionCache } from "./notionTranslate.js";
import { ServiceError } from "./services.js";

// Runs the Notion importer from the app, one import at a time, and keeps its progress for the page that started it.
// The importer itself is the same one the command line uses: the Notion desktop app's own cache, which needs no
// sign-in, and Notion's API with a token, which fills in what the cache doesn't hold (files, and pages it never stored).

export interface ImportInput {
  cachePath?: string | null;
  token?: string | null;
}

export interface ImportSummary {
  pages: number;
  pagesUpdated: number;
  databases: number;
  rows: number;
  views: number;
  files: number;
  notes: string[];
}

export interface ImportStatus {
  state: "idle" | "running" | "done" | "failed";
  phase: string;
  detail: string;
  startedAt: number | null;
  finishedAt: number | null;
  summary: ImportSummary | null;
  error: string | null;
}

export class ImportError extends ServiceError {
  constructor(message: string, status = 400) {
    super(status, message);
  }
}

const IDLE: ImportStatus = { state: "idle", phase: "", detail: "", startedAt: null, finishedAt: null, summary: null, error: null };

// Where the Notion desktop app keeps its cache. It holds what Notion last showed on this computer.
export function notionCachePaths(platform: NodeJS.Platform, home: string, env: Record<string, string | undefined>): string[] {
  if (platform === "darwin") return [join(home, "Library", "Application Support", "Notion", "notion.db")];
  if (platform === "win32") return [join(env.APPDATA ?? join(home, "AppData", "Roaming"), "Notion", "notion.db")];
  return [join(home, ".config", "Notion", "notion.db")];
}

export function summarize(reports: ImportReport[], fetched: FetchReport | null): ImportSummary {
  const sum = (key: keyof ImportReport) => reports.reduce((total, report) => total + (typeof report[key] === "number" ? (report[key] as number) : 0), 0);
  const notes: string[] = [];
  const missing = sum("blocksMissingFromCache");
  if (missing > 0) notes.push(`${missing} blocks weren't in Notion's cache. Opening those pages in the Notion app, or importing with a token, brings them in.`);
  const noFiles = sum("filesNotImported");
  if (noFiles > 0) notes.push(`${noFiles} files stayed in Notion, because its cache only holds their addresses. Importing with a token brings them in.`);
  const withoutDefinition = sum("databasesWithoutDefinition");
  if (withoutDefinition > 0) notes.push(`${withoutDefinition} databases came in as lists of pages, because their columns weren't in the source.`);
  const formulaErrors = sum("formulasWithErrors");
  if (formulaErrors > 0) notes.push(`${formulaErrors} formulas couldn't be converted. They keep their original text and show an error in their cells.`);
  const rollups = sum("rollupsNeedingSetup");
  if (rollups > 0) notes.push(`${rollups} rollups need setting up again.`);
  const dropped = sum("filterRulesDropped");
  if (dropped > 0) notes.push(`${dropped} filter or sort rules couldn't be converted, so those views can show more than they did in Notion.`);
  const kept = sum("pagesKeptEdited");
  if (kept > 0) notes.push(`${kept} pages you've edited here were left as they are.`);
  const unsupported = Object.entries(reports.reduce<Record<string, number>>((all, report) => {
    for (const [type, count] of Object.entries(report.unsupported)) all[type] = (all[type] ?? 0) + count;
    return all;
  }, {}));
  if (unsupported.length > 0) notes.push(`Some blocks have no equivalent here and came in as notes: ${unsupported.map(([type, count]) => `${type.replace(/_/g, " ")} (${count})`).join(", ")}.`);
  if (fetched && fetched.filesFailed > 0) notes.push(`${fetched.filesFailed} files couldn't be downloaded from Notion. Their pages say where.`);
  return {
    pages: sum("pagesCreated"),
    pagesUpdated: sum("pagesRefreshed"),
    databases: sum("databasesConverted"),
    rows: sum("rowsConverted"),
    views: sum("viewsConverted"),
    files: fetched?.files ?? 0,
    notes,
  };
}

export interface ImportServiceOptions {
  db: () => Db;
  dataDir: string;
  // Scratch space for copies of Notion's data, removed when an import finishes.
  workDir: string;
  cachePaths?: string[];
  fetchImpl?: typeof fetch;
  gapMs?: number;
  // Lets edits waiting in memory reach the database first, so the importer sees what's really there.
  beforeImport?: () => Promise<void>;
  log?: (line: string) => void;
}

// A breath between steps, so a waiting request for the progress gets its answer before the next long step starts.
const breathe = () => new Promise((resolve) => setImmediate(resolve));

// SQLite keeps recent writes in these beside the database, and the Notion app may be holding them open.
function copyCache(path: string, into: string): string {
  mkdirSync(into, { recursive: true });
  const copy = join(into, "notion.db");
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${path}${suffix}`)) copyFileSync(`${path}${suffix}`, `${copy}${suffix}`);
  }
  // Opening it once folds the write-ahead log in, so the importer can read it read-only.
  new Database(copy).close();
  return copy;
}

export function createImportService(options: ImportServiceOptions) {
  const { dataDir, workDir, log = () => undefined } = options;
  let status: ImportStatus = { ...IDLE };
  let running: Promise<void> | null = null;

  const set = (change: Partial<ImportStatus>) => {
    status = { ...status, ...change };
  };

  const findCache = () => (options.cachePaths ?? []).find((path) => existsSync(path)) ?? null;

  async function run(input: { cachePath: string | null; token: string | null }): Promise<void> {
    const reports: ImportReport[] = [];
    let fetched: FetchReport | null = null;
    const job = join(workDir, `notion-${Date.now()}`);
    try {
      await options.beforeImport?.();
      let cacheCopy: string | null = null;
      if (input.cachePath) {
        set({ phase: "Reading the Notion app's cache", detail: "" });
        await breathe();
        cacheCopy = copyCache(input.cachePath, join(job, "cache"));
        set({ phase: "Adding pages and tables from the cache" });
        await breathe();
        reports.push(new NotionCacheImporter(options.db(), cacheCopy).run());
      }
      if (input.token) {
        set({ phase: "Downloading from Notion", detail: "This can take a while for a large workspace. Notion allows about three requests a second." });
        const cacheDir = join(job, "api");
        fetched = await fetchNotion({
          token: input.token,
          cacheDir,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          ...(options.gapMs !== undefined ? { gapMs: options.gapMs } : {}),
          log: (line) => set({ detail: line.replace(/^\S+ /, "Downloaded so far: ") }),
        });
        set({ phase: "Adding what Notion sent", detail: "" });
        await breathe();
        const sourcePath = join(cacheDir, "source.db");
        translateNotionCache(cacheDir, sourcePath);
        // Files first, because the rows that refer to them commit together in the import that follows.
        const source = new Database(sourcePath, { readonly: true });
        const files = source.prepare("SELECT hash, name, mime FROM hosted_file").all() as { hash: string; name: string; mime: string }[];
        source.close();
        for (const file of files) await saveFile(options.db(), dataDir, createReadStream(join(cacheDir, "files", file.hash.slice(0, 2), file.hash)), file.name, file.mime);
        reports.push(new NotionCacheImporter(options.db(), sourcePath, { refresh: true }).run());
        // With both, the cache knows where pages that Notion's API lists at the top level really belong.
        if (cacheCopy) reports.push(new NotionCacheImporter(options.db(), cacheCopy).repairTree(sourcePath));
      }
      set({ state: "done", phase: "Finished", detail: "", finishedAt: Date.now(), summary: summarize(reports, fetched) });
    } catch (error) {
      const message = (error as Error).message;
      log(`Notion import failed: ${message}`);
      set({ state: "failed", phase: "Stopped", detail: "", finishedAt: Date.now(), error: message });
    } finally {
      // Copies of someone's Notion workspace shouldn't linger on disk. The token was never written anywhere.
      rmSync(job, { recursive: true, force: true });
    }
  }

  return {
    findCache,
    status: (): ImportStatus => status,
    running: () => status.state === "running",
    start(input: ImportInput): ImportStatus {
      if (status.state === "running") throw new ImportError("An import is already running", 409);
      const cachePath = input.cachePath?.trim() || null;
      const token = input.token?.trim() || null;
      if (!cachePath && !token) throw new ImportError("Choose the Notion app's cache, a Notion token, or both");
      if (cachePath && !existsSync(cachePath)) throw new ImportError(`There's no file at ${cachePath}`);
      status = { ...IDLE, state: "running", phase: "Starting", startedAt: Date.now() };
      running = run({ cachePath, token }).finally(() => {
        running = null;
      });
      return status;
    },
    // For tests and shutdown.
    wait: () => running ?? Promise.resolve(),
  };
}

export type ImportService = ReturnType<typeof createImportService>;
