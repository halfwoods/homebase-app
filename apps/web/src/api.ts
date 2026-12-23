import { BUILD_ID, markBuildStale } from "./build";

export interface Page {
  id: string;
  parent_id: string | null;
  position: number;
  title: string;
  icon: string | null;
  cover: string | null;
  trashed_at: number | null;
  created_at: number;
  updated_at: number;
  is_database: number;
  database_id: string | null;
  linked_database_id: string | null;
}

export interface OpenedPage extends Page {
  ancestors: { id: string; title: string; icon: string | null }[];
}

export interface PageWithPath extends Page {
  path: string[];
}

export interface TrashItem extends PageWithPath {
  count: number;
}

export interface Home {
  favorites: PageWithPath[];
  recent: PageWithPath[];
}

export type PropertyType =
  | "title"
  | "text"
  | "number"
  | "select"
  | "status"
  | "multi_select"
  | "date"
  | "checkbox"
  | "url"
  | "email"
  | "phone"
  | "person"
  | "file"
  | "relation"
  | "rollup"
  | "formula"
  | "location"
  | "created_time"
  | "last_edited_time"
  | "created_by"
  | "last_edited_by"
  | "auto_increment_id";

export type ViewType = "table" | "board" | "list" | "gallery" | "calendar" | "timeline";

export interface Option {
  id: string;
  name: string;
  color?: string;
}

export interface PropertyConfig {
  options?: Option[];
  removeOptionIds?: string[];
  numberFormat?: string;
  description?: string;
  databaseId?: string;
  syncedPropertyId?: string | null;
  twoWay?: boolean;
  expression?: string;
  relationPropertyId?: string;
  targetPropertyId?: string;
  aggregation?: string;
}

export interface Property {
  id: string;
  database_id: string;
  name: string;
  type: PropertyType;
  config: PropertyConfig;
  position: number;
}

export interface FilterRule {
  propertyId: string;
  operator: string;
  value?: unknown;
}

export interface FilterGroup {
  op: "and" | "or";
  rules: (FilterRule | FilterGroup)[];
}

export interface SortRule {
  propertyId: string;
  direction: "ascending" | "descending";
}

export interface ViewConfig {
  filter?: FilterGroup | null;
  sort?: SortRule[];
  groupBy?: string | null;
  visibleProperties?: string[];
  widths?: Record<string, number>;
  dateProperty?: string | null;
  footer?: Record<string, string>;
  rowLimit?: number | null;
}

export interface View {
  id: string;
  database_id: string;
  name: string;
  type: ViewType;
  config: ViewConfig;
  position: number;
}

export interface DatabaseInfo {
  database: Page;
  properties: Property[];
  views: View[];
}

export interface Computed {
  value: unknown;
  display: string;
  error?: string;
}

export interface Row {
  id: string;
  title: string;
  icon: string | null;
  cover: string | null;
  position: number;
  created_at: number;
  updated_at: number;
  cells: Record<string, unknown>;
  computed: Record<string, Computed>;
}

export interface PageReference {
  title: string;
  icon: string | null;
  available: boolean;
}

export type References = Record<string, PageReference>;

export interface RowResult {
  row: Row;
  references: References;
  databaseId: string;
}

export interface Session {
  needsSetup: boolean;
  signedIn: boolean;
  // The desktop app: other devices sign in with its password alone.
  passwordOnly?: boolean;
  // This is the desktop app's own window, which needs no sign-in.
  local?: boolean;
}

export interface AppInfo {
  mode: "desktop" | "server";
  version: string | null;
  instance: string | null;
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
  cacheFound: string | null;
  canChooseFile: boolean;
}

export interface BackupInfo {
  name: string;
  createdAt: string;
  pages: number | null;
  bytes: number;
}

export interface BackupRun {
  at: string;
  ok: boolean;
  message: string;
}

export interface BackupStatus {
  folder: string;
  defaultFolder: string;
  running: boolean;
  last: BackupRun | null;
  nextDueAt: string | null;
  backups: BackupInfo[];
  lastRestore: BackupRun | null;
  canChooseFolder: boolean;
}

export interface SharingStatus {
  enabled: boolean;
  hasPassword: boolean;
  port: number;
  addresses: { label: string; url: string }[];
}

// Turning sharing on or off, or moving the port, restarts the server just after it answers.
export interface SharingChange extends SharingStatus {
  restarting: boolean;
}

export interface RemoteStatus {
  state: "missing" | "stopped" | "ready" | "on";
  name: string | null;
  url: string | null;
  // Opened to the whole internet by its owner, with Tailscale Funnel.
  public: boolean;
  phoneSeen: boolean;
}

export interface Revision {
  id: number;
  title: string;
  created_at: number;
}

export interface SearchResult {
  id: string;
  title: string;
  icon: string | null;
  snippet: string;
  path: string[];
}

export interface UploadedFile {
  hash: string;
  name: string;
  mime: string;
  size: number;
  url: string;
}

export interface RowMovePlan {
  mapped: string[];
  toBody: { name: string; text: string }[];
  incomingLinks: number;
}

export type BulkAction = { action: "set"; propertyId: string; value: unknown } | { action: "trash" } | { action: "move"; databaseId: string };

export interface TodayItem {
  id: string;
  title: string;
  icon: string | null;
  due: string | null;
  status: string | null;
  statusColor: string | null;
  table: string;
  tick: { propertyId: string; value: unknown } | null;
}

export interface Today {
  focus: TodayItem[];
  due: TodayItem[];
  inbox: { count: number; databaseId: string; viewId: string | null } | null;
}

export type TokenScope = "capture" | "calendar" | "api";

export interface TokenInfo {
  id: string;
  name: string;
  scope: TokenScope;
  created_at: number;
  last_used_at: number | null;
}

export interface LinkPreview {
  url: string;
  title: string;
  description: string;
  site: string;
  image: string | null;
  status: "ok" | "failed";
  detail: string | null;
  copy: { hash: string; fetched_at: number } | null;
  copy_refused: string | null;
}

export interface RevisionPreview {
  title: string;
  text: string;
  values: { name: string; value: string }[];
}

export interface RowUse {
  id: string;
  title: string;
  table: string;
  column: string;
}

export interface TemplateInfo {
  id: string;
  title: string;
  icon: string | null;
  path: string[];
}

export interface SidebarSection {
  name: string;
  pageIds: string[];
}

export type PagePatch = Partial<Pick<Page, "title" | "icon" | "cover" | "parent_id" | "position">>;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("X-Homebase-Build", BUILD_ID);
  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
    if (body?.code === "stale_build") markBuildStale();
    throw new ApiError(res.status, body?.error ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

const send = (method: string, body?: unknown): RequestInit =>
  body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };

export const api = {
  session: () => request<Session>("/hb/api/session"),
  appInfo: () => request<AppInfo>("/hb/api/app"),
  welcome: () => request<{ show: boolean }>("/hb/api/welcome"),
  finishWelcome: () => request<{ show: boolean; starterId: string | null }>("/hb/api/welcome", send("POST")),
  importStatus: () => request<ImportStatus>("/hb/api/import"),
  startImport: (input: { cachePath?: string | null; token?: string | null }) => request<ImportStatus>("/hb/api/import", send("POST", input)),
  backups: () => request<BackupStatus>("/hb/api/backups"),
  backUpNow: () => request<BackupRun>("/hb/api/backups", send("POST")),
  setBackupFolder: (folder: string | null) => request<BackupStatus>("/hb/api/backups/folder", send("PUT", { folder })),
  restoreBackup: (name: string) => request<{ ok: boolean }>("/hb/api/backups/restore", send("POST", { name, confirm: "restore" })),
  sharing: () => request<SharingStatus>("/hb/api/sharing"),
  remote: () => request<RemoteStatus>("/hb/api/remote"),
  // When Tailscale needs its owner's permission first, allowUrl is where to give it.
  setRemote: (enabled: boolean) => request<RemoteStatus & { allowUrl: string | null }>("/hb/api/remote", send("PUT", { enabled })),
  setSharing: (enabled: boolean, password?: string, port?: number) =>
    request<SharingChange>("/hb/api/sharing", send("PUT", { enabled, ...(password === undefined ? {} : { password }), ...(port === undefined ? {} : { port }) })),
  setup: (email: string, password: string) => request("/hb/api/setup", send("POST", { email, password })),
  login: (email: string, password: string) => request("/hb/api/login", send("POST", { email, password })),
  logout: () => request("/hb/api/logout", send("POST")),
  pages: () => request<Page[]>("/hb/api/pages"),
  trash: () => request<TrashItem[]>("/hb/api/pages?trashed=1"),
  home: () => request<Home>("/hb/api/home"),
  visit: (id: string) => request(`/hb/api/pages/${id}/visit`, send("POST")),
  setFavorite: (id: string, favorite: boolean) => request(`/hb/api/pages/${id}/favorite`, send(favorite ? "PUT" : "DELETE")),
  duplicatePage: (id: string) => request<Page>(`/hb/api/pages/${id}/duplicate`, send("POST")),
  page: (id: string) => request<OpenedPage>(`/hb/api/pages/${id}`),
  createPage: (input: { parent_id?: string | null; title?: string }) => request<Page>("/hb/api/pages", send("POST", input)),
  updatePage: (id: string, patch: PagePatch) => request<Page>(`/hb/api/pages/${id}`, send("PATCH", patch)),
  trashPage: (id: string) => request(`/hb/api/pages/${id}/trash`, send("POST")),
  restorePage: (id: string) => request(`/hb/api/pages/${id}/restore`, send("POST")),
  backlinks: (id: string) => request<{ id: string; title: string }[]>(`/hb/api/pages/${id}/backlinks`),
  revisions: (id: string) => request<Revision[]>(`/hb/api/pages/${id}/revisions`),
  restoreRevision: (id: string, revision: number) => request(`/hb/api/pages/${id}/revisions/${revision}/restore`, send("POST")),
  search: (q: string) => request<SearchResult[]>(`/hb/api/search?q=${encodeURIComponent(q)}`),
  createDatabase: (input: { parent_id?: string | null; title?: string }) => request<DatabaseInfo>("/hb/api/databases", send("POST", input)),
  database: (id: string) => request<DatabaseInfo>(`/hb/api/databases/${id}`),
  rows: (id: string, view: string) => request<{ rows: Row[]; references: References }>(`/hb/api/databases/${id}/rows?view=${encodeURIComponent(view)}`),
  allRows: (id: string) => request<{ rows: Row[]; references: References }>(`/hb/api/databases/${id}/rows`),
  createRow: (id: string, input: { title?: string; cells?: Record<string, unknown> }) => request<RowResult>(`/hb/api/databases/${id}/rows`, send("POST", input)),
  row: (id: string) => request<RowResult>(`/hb/api/rows/${id}`),
  setCell: (rowId: string, propertyId: string, value: unknown) =>
    request<RowResult>(`/hb/api/rows/${rowId}/cells/${encodeURIComponent(propertyId)}`, send("PATCH", { value: value ?? null })),
  createProperty: (databaseId: string, input: { name?: string; type: string; config?: PropertyConfig }) => request<Property>(`/hb/api/databases/${databaseId}/properties`, send("POST", input)),
  updateProperty: (id: string, patch: { name?: string; type?: string; config?: PropertyConfig; position?: number }) =>
    request<Property>(`/hb/api/properties/${encodeURIComponent(id)}`, send("PATCH", patch)),
  deleteProperty: (id: string) => request(`/hb/api/properties/${encodeURIComponent(id)}`, send("DELETE")),
  createView: (databaseId: string, input: { type: string; name?: string; config?: ViewConfig }) => request<View>(`/hb/api/databases/${databaseId}/views`, send("POST", input)),
  updateView: (id: string, patch: { name?: string; type?: string; config?: ViewConfig; position?: number }) => request<View>(`/hb/api/views/${encodeURIComponent(id)}`, send("PATCH", patch)),
  deleteView: (id: string) => request(`/hb/api/views/${encodeURIComponent(id)}`, send("DELETE")),
  rowMovePlan: (id: string, databaseId: string) => request<RowMovePlan>(`/hb/api/rows/${id}/move?to=${encodeURIComponent(databaseId)}`),
  moveRow: (id: string, databaseId: string) => request(`/hb/api/rows/${id}/move`, send("POST", { databaseId })),
  pageToRow: (id: string, databaseId: string) => request(`/hb/api/pages/${id}/to-row`, send("POST", { databaseId })),
  listToTable: (id: string, index: number, expected: { type: string; items: number; firstItem: string }) => request<{ databaseId: string; rows: number }>(`/hb/api/pages/${id}/list-to-table`, send("POST", { index, expected })),
  bulkRows: (rowIds: string[], action: BulkAction) => request<{ changed: number; blocked: { id: string; reason: string }[] }>("/hb/api/rows/bulk", send("POST", { rowIds, ...action })),
  emptyTrash: (confirm: string) => request<{ pages: number }>("/hb/api/trash/empty", send("POST", { confirm })),
  linkPreview: (url: string) => request<LinkPreview>(`/hb/api/links/preview?url=${encodeURIComponent(url)}`),
  saveLinkCopy: (url: string) => request<LinkPreview>("/hb/api/links/copy", send("POST", { url })),
  revisionPreview: (id: string, revision: number) => request<RevisionPreview>(`/hb/api/pages/${id}/revisions/${revision}`),
  usedIn: (id: string) => request<RowUse[]>(`/hb/api/pages/${id}/used-in`),
  today: () => request<Today>("/hb/api/today"),
  completeRow: (id: string, propertyId: string, value: unknown) => request<{ undo: { propertyId: string; value: unknown }[] }>(`/hb/api/rows/${id}/complete`, send("POST", { propertyId, value })),
  undoComplete: (id: string, undo: { propertyId: string; value: unknown }[]) => request<RowResult>(`/hb/api/rows/${id}/undo-complete`, send("POST", { undo })),
  capture: (input: { text?: string; title?: string; url?: string }) => request<{ id: string; title: string }>("/hb/api/capture", send("POST", input)),
  tokens: () => request<TokenInfo[]>("/hb/api/tokens"),
  createToken: (scope: TokenScope, name: string) => request<TokenInfo & { token: string }>("/hb/api/tokens", send("POST", { scope, name })),
  revokeToken: (id: string) => request(`/hb/api/tokens/${id}`, send("DELETE")),
  templates: () => request<TemplateInfo[]>("/hb/api/templates"),
  newFromTemplate: (templateId: string, target: { parentId?: string | null; databaseId?: string }) => request<Page>("/hb/api/templates/new", send("POST", { templateId, ...target })),
  sidebar: () => request<SidebarSection[]>("/hb/api/sidebar"),
  saveSidebar: (sections: SidebarSection[]) => request<SidebarSection[]>("/hb/api/sidebar", send("PUT", { sections })),
  upload: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    return request<UploadedFile>("/hb/api/files", { method: "POST", body: form });
  },
};
