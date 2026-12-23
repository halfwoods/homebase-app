import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Db } from "./db.js";
import { saveFile } from "./files.js";

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_COPY_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_PORTS = new Set(["", "80", "443"]);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const REFRESH_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_FAILED_AFTER_MS = 24 * 60 * 60 * 1000;
const AT_ONCE = 2;

// Everything that isn't the public internet. Includes the 100.64.0.0/10 range that private networks such as Tailscale hand out, so nothing on the owner's own
// network can be reached through this, whatever a link or a redirect says.
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  // Node applies the IPv4 rules to mapped addresses like ::ffff:127.0.0.1 itself.
  return !NOT_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

export type RefusalKind = "not-allowed" | "refused" | "too-large" | "timeout" | "unavailable" | "wrong-type";

export class LinkRefused extends Error {
  constructor(
    readonly kind: RefusalKind,
    message: string,
  ) {
    super(message);
  }
}

export interface FetchDeps {
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  isAllowedAddress?: (address: string) => boolean;
  allowedPorts?: Set<string>;
  timeoutMs?: number;
}

export interface Fetched {
  finalUrl: string;
  status: number;
  contentType: string;
  body: Buffer;
}

function checkUrl(raw: string, deps: FetchDeps): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LinkRefused("not-allowed", "That isn't a web address");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new LinkRefused("not-allowed", "Only http and https addresses can be fetched");
  if (url.username || url.password) throw new LinkRefused("not-allowed", "Addresses with a password in them aren't fetched");
  if (!(deps.allowedPorts ?? ALLOWED_PORTS).has(url.port)) throw new LinkRefused("not-allowed", "Only the usual web ports are fetched");
  return url;
}

// The address is checked once and that same address is what's connected to, so a name can't answer differently the
// second time. Every answer has to be public, because a client could otherwise be steered to the private one.
async function checkedAddress(hostname: string, deps: FetchDeps): Promise<{ address: string; family: number }> {
  const host = hostname.replace(/^\[|\]$/g, "");
  const isAllowed = deps.isAllowedAddress ?? isPublicAddress;
  const literal = isIP(host);
  const answers = literal ? [{ address: host, family: literal }] : await (deps.resolve ?? ((name) => dnsLookup(name, { all: true, verbatim: true })))(host).catch(() => {
    throw new LinkRefused("unavailable", "That site's address couldn't be found");
  });
  if (answers.length === 0) throw new LinkRefused("unavailable", "That site's address couldn't be found");
  if (!answers.every(({ address }) => isAllowed(address))) throw new LinkRefused("not-allowed", "That address is on a private network");
  return answers[0]!;
}

function decoded(response: http.IncomingMessage): Readable {
  const encoding = String(response.headers["content-encoding"] ?? "").toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return response.pipe(createGunzip());
  if (encoding === "br") return response.pipe(createBrotliDecompress());
  if (encoding === "deflate") return response.pipe(createInflate());
  return response;
}

function requestOnce(url: URL, target: { address: string; family: number }, maxBytes: number, accept: string, signal: AbortSignal): Promise<{ status: number; location?: string; contentType: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const pinned = (_host: string, options: LookupOptions, done: (error: Error | null, address: string | { address: string; family: number }[], family?: number) => void) => {
      if (options.all) done(null, [target]);
      else done(null, target.address, target.family);
    };
    const request = client.request(
      url,
      {
        method: "GET",
        signal,
        lookup: pinned as never,
        agent: false,
        headers: { "User-Agent": "Homebase link preview", Accept: accept, "Accept-Encoding": "gzip, deflate, br", Connection: "close" },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const contentType = String(response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
        if (status >= 300 && status < 400 && response.headers.location) {
          response.destroy();
          resolve({ status, location: response.headers.location, contentType, body: Buffer.alloc(0) });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const stream = decoded(response);
        signal.addEventListener("abort", () => stream.destroy(), { once: true });
        // Counted after unpacking, so a small compressed answer can't unpack into something enormous.
        stream.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            request.destroy();
            stream.destroy();
            reject(new LinkRefused("too-large", "That's larger than the limit for a saved copy"));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("end", () => resolve({ status, contentType, body: Buffer.concat(chunks) }));
        stream.on("error", () => reject(new LinkRefused("unavailable", "That site's answer couldn't be read")));
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (error instanceof LinkRefused) reject(error);
      else reject(new LinkRefused("unavailable", "That site couldn't be reached"));
    });
    request.end();
  });
}

// Every hop is checked as if it were the first, because a public site can redirect anywhere.
export async function safeFetch(raw: string, options: { maxBytes: number; accept: string }, deps: FetchDeps = {}): Promise<Fetched> {
  let url = checkUrl(raw, deps);
  // One limit for the name lookup, every redirect and the whole answer. A socket's own timeout restarts with each byte,
  // so a site sending a trickle would never trip it and could hold a fetch slot indefinitely.
  const controller = new AbortController();
  const late = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new LinkRefused("timeout", "That site took too long to answer")), { once: true });
  });
  late.catch(() => undefined);
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? FETCH_TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const target = await Promise.race([checkedAddress(url.hostname, deps), late]);
      const { status, location, contentType, body } = await Promise.race([requestOnce(url, target, options.maxBytes, options.accept, controller.signal), late]);
      if (!location) {
        if (status === 401 || status === 403 || status === 429 || status === 451) throw new LinkRefused("refused", `That site refused (${status})`);
        if (status >= 400) throw new LinkRefused("unavailable", `That site answered with an error (${status})`);
        return { finalUrl: url.href, status, contentType, body };
      }
      try {
        url = checkUrl(new URL(location, url).href, deps);
      } catch (error) {
        if (error instanceof LinkRefused) throw error;
        throw new LinkRefused("unavailable", "That site redirected somewhere that doesn't make sense");
      }
    }
    throw new LinkRefused("unavailable", "That site redirected too many times");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|\w+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

const clean = (text: string | undefined, limit: number) => (text ? decodeEntities(text).replace(/\s+/g, " ").trim().slice(0, limit) : "");

export interface PreviewFields {
  title: string;
  description: string;
  site: string;
  image: string | null;
}

// These look for each end once and stop when there isn't one. A single pattern for the whole tag would search the rest
// of the page again from every unclosed "<meta", and a page made of those would hold up the server for minutes.
function* tagsIn(html: string, start: RegExp): Generator<string> {
  for (let found = start.exec(html); found; found = start.exec(html)) {
    const end = html.indexOf(">", start.lastIndex);
    if (end === -1) return;
    yield html.slice(found.index, end + 1);
    start.lastIndex = end + 1;
  }
}

function titleIn(html: string): string | undefined {
  const start = html.search(/<title/i);
  const opened = start === -1 ? -1 : html.indexOf(">", start);
  if (opened === -1) return undefined;
  const rest = html.slice(opened + 1);
  const end = rest.search(/<\/title>/i);
  return end === -1 ? undefined : rest.slice(0, end);
}

export function readPreview(html: string, pageUrl: string): PreviewFields {
  const meta = new Map<string, string>();
  // The whole page, because some sites, YouTube among them, put these after a megabyte of script.
  for (const tag of tagsIn(html, /<meta\b/gi)) {
    const name = /\b(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    const content = /\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i.exec(tag);
    if (name && content && !meta.has(name)) meta.set(name, content[1] ?? content[2] ?? "");
  }
  const titleTag = titleIn(html);
  let image: string | null = null;
  const imageUrl = meta.get("og:image") ?? meta.get("twitter:image");
  if (imageUrl) {
    try {
      image = new URL(decodeEntities(imageUrl), pageUrl).href;
    } catch {
      image = null;
    }
  }
  return {
    title: clean(meta.get("og:title") || meta.get("twitter:title") || titleTag, 300),
    description: clean(meta.get("og:description") ?? meta.get("description") ?? meta.get("twitter:description"), 500),
    site: clean(meta.get("og:site_name"), 120),
    image,
  };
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

interface PreviewRow {
  url: string;
  title: string;
  description: string;
  site: string;
  image_hash: string | null;
  status: "ok" | "failed";
  detail: string | null;
  fetched_at: number;
  copy_hash: string | null;
  copy_at: number | null;
  copy_refused: string | null;
}

const toPreview = (row: PreviewRow): LinkPreview => ({
  url: row.url,
  title: row.title,
  description: row.description,
  site: row.site,
  image: row.image_hash ? `/hb/api/files/${row.image_hash}` : null,
  status: row.status,
  detail: row.detail,
  copy: row.copy_hash ? { hash: row.copy_hash, fetched_at: row.copy_at! } : null,
  copy_refused: row.copy_refused,
});

// A page full of bookmarks asks for all of them at once, and this machine and those sites shouldn't take that all at once.
function limiter(size: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try {
      return await work();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

export function createLinks(db: Db, dataDir: string, deps: FetchDeps = {}) {
  const queue = limiter(AT_ONCE);
  const inFlight = new Map<string, Promise<LinkPreview>>();
  const read = (url: string) => db.prepare("SELECT * FROM link_preview WHERE url = ?").get(url) as PreviewRow | undefined;

  const storeImage = async (imageUrl: string): Promise<string | null> => {
    try {
      const image = await safeFetch(imageUrl, { maxBytes: MAX_IMAGE_BYTES, accept: "image/*" }, deps);
      if (!IMAGE_TYPES.has(image.contentType)) return null;
      const name = decodeURIComponent(new URL(image.finalUrl).pathname.split("/").pop() || "preview").slice(0, 120);
      return (await saveFile(db, dataDir, Readable.from([image.body]), name, image.contentType)).hash;
    } catch {
      // The card works without a picture.
      return null;
    }
  };

  const fetchPreview = async (url: string): Promise<LinkPreview> => {
    const existing = read(url);
    const save = (fields: { title: string; description: string; site: string; image_hash: string | null; status: "ok" | "failed"; detail: string | null }) => {
      db.prepare(
        `INSERT INTO link_preview (url, title, description, site, image_hash, status, detail, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET title = excluded.title, description = excluded.description, site = excluded.site, image_hash = excluded.image_hash, status = excluded.status, detail = excluded.detail, fetched_at = excluded.fetched_at`,
      ).run(url, fields.title, fields.description, fields.site, fields.image_hash, fields.status, fields.detail, Date.now());
      return toPreview(read(url)!);
    };
    try {
      const page = await safeFetch(url, { maxBytes: MAX_PAGE_BYTES, accept: "text/html,application/xhtml+xml" }, deps);
      if (page.contentType && page.contentType !== "text/html" && page.contentType !== "application/xhtml+xml") {
        return save({ title: "", description: "", site: "", image_hash: null, status: "ok", detail: null });
      }
      const fields = readPreview(page.body.toString("utf8"), page.finalUrl);
      const image_hash = fields.image ? await storeImage(fields.image) : null;
      return save({ title: fields.title, description: fields.description, site: fields.site, image_hash, status: "ok", detail: null });
    } catch (error) {
      if (!(error instanceof LinkRefused)) throw error;
      // A fresh refusal doesn't wipe what an earlier visit found.
      if (existing?.status === "ok" && existing.title) {
        db.prepare("UPDATE link_preview SET fetched_at = ?, detail = ? WHERE url = ?").run(Date.now(), error.message, url);
        return toPreview(read(url)!);
      }
      return save({ title: "", description: "", site: "", image_hash: null, status: "failed", detail: error.message });
    }
  };

  const preview = (url: string): Promise<LinkPreview> => {
    checkUrl(url, deps);
    const known = read(url);
    // An answer with no title told us as little as a refusal, so it gets asked again as soon.
    if (known && Date.now() - known.fetched_at < (known.status === "ok" && known.title ? REFRESH_AFTER_MS : RETRY_FAILED_AFTER_MS)) return Promise.resolve(toPreview(known));
    const running = inFlight.get(url);
    if (running) return running;
    const started = queue(() => fetchPreview(url)).finally(() => inFlight.delete(url));
    inFlight.set(url, started);
    return started;
  };

  // Only ever for one link at a time, when someone asks. A refusal is recorded and shown, never worked around.
  const saveCopy = async (url: string): Promise<LinkPreview> => {
    checkUrl(url, deps);
    await preview(url).catch(() => undefined);
    if (!read(url)) db.prepare("INSERT OR IGNORE INTO link_preview (url, status, fetched_at) VALUES (?, 'failed', ?)").run(url, Date.now());
    try {
      const page = await queue(() => safeFetch(url, { maxBytes: MAX_COPY_BYTES, accept: "text/html,application/xhtml+xml" }, deps));
      if (page.contentType && page.contentType !== "text/html" && page.contentType !== "application/xhtml+xml") throw new LinkRefused("wrong-type", "Only web pages can be saved this way");
      const host = new URL(page.finalUrl).hostname;
      const stored = await saveFile(db, dataDir, Readable.from([page.body]), `saved-${host}.html`, "text/html");
      db.prepare("UPDATE link_preview SET copy_hash = ?, copy_at = ?, copy_refused = NULL WHERE url = ?").run(stored.hash, Date.now(), url);
    } catch (error) {
      if (!(error instanceof LinkRefused)) throw error;
      db.prepare("UPDATE link_preview SET copy_refused = ? WHERE url = ?").run(error.message, url);
    }
    return toPreview(read(url)!);
  };

  return { preview, saveCopy };
}
