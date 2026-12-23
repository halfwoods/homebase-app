import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { join, sep } from "node:path";
import { constants as zlibConstants } from "node:zlib";
import type { Socket } from "node:net";
import compress from "@fastify/compress";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import { MIN_PASSWORD_LENGTH, SESSION_COOKIE, createSession, createUser, deleteSession, ensureLocalUser, hasUser, onlyUser, sessionUser, verifyPassword } from "./auth.js";
import { finishWelcome, welcomeState } from "./appState.js";
import { appendParagraphs, applyRevision, getRevision, listRevisions, snapshotRevision } from "./body.js";
import { createCollab } from "./collab.js";
import { CaptureError, calendarFeed, capture, createToken, listTemplates, listTokens, newFromTemplate, readSetting, revokeToken, today, tokenAllows, writeSetting, type SidebarSection } from "./daily.js";
import { listToTable } from "./convert.js";
import { openDb, type Db } from "./db.js";
import {
  DatabaseError,
  completeRow,
  createDatabase,
  duplicatePage,
  createProperty,
  createRow,
  createView,
  deleteProperty,
  deleteView,
  getDatabase,
  getRow,
  listProperties,
  moveRowCells,
  pageToRow,
  planRowMove,
  queryDatabase,
  restoreFields,
  rowUsedIn,
  setCell,
  undoCompletion,
  updateProperty,
  updateView,
  type PropertyConfig,
  type ViewConfig,
} from "./databases.js";
import { FileTooLargeError, getFile, isInlineType, openFile, parseRange, saveFile, type StoredFile } from "./files.js";
import { LinkRefused, createLinks, type FetchDeps } from "./links.js";
import { bodyToMarkdown } from "./markdown.js";
import { buildMcpServer, handleMcpRequest } from "./mcp.js";
import { LOCAL_COOKIE, MAX_PORT, MIN_PORT, ServiceError, type AppServices } from "./services.js";
import { MoveCycleError, PageRuleError, TrashConflictError, backlinks, createPage, emptyTrash, getPage, homeFor, listPages, listTrash, pageAncestors, recordVisit, restorePage, searchPages, setFavorite, trashPage, updatePage } from "./pages.js";
import { createStarterPage } from "./starter.js";

export interface AppOptions {
  dataDir: string;
  webDir?: string;
  secureCookies?: boolean;
  maxUploadBytes?: number;
  // Unset in development, where no build exists and nothing can go stale. Normally read from the built web files.
  buildId?: string | null;
  saveRetryMs?: number;
  linkFetch?: FetchDeps;
  // The desktop app only. Requests from this computer with this key in their cookie are signed in as its account, so
  // the app opens with no sign-in. Anything else, including other devices, needs a password.
  localKey?: string;
  services?: AppServices;
}

export { LOCAL_COOKIE } from "./services.js";

const isLoopback = (address: string | undefined) => address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

function keyMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const DEFAULT_MAX_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const MAX_FAILED_LOGINS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
// Cookies ignore ports, so other apps on the same hostname would be sent this one too. Scoping it to a path only
// Homebase uses keeps the session out of requests to those apps.
const SESSION_COOKIE_PATH = "/hb";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const BUILD_HEADER = "x-homebase-build";
const STALE_BUILD_MESSAGE = "Homebase was updated. Reload this page to keep editing.";
// Signing in or out changes nothing a browser's old editor could damage, and things using a token aren't browser tabs.
const BUILD_FREE_ROUTES = new Set(["/hb/api/login", "/hb/api/logout", "/hb/api/setup", "/hb/capture", "/hb/mcp"]);
const COVER_GRADIENTS = new Set(["sage", "sand", "dusk", "sea", "clay", "ink"]);
const COVER_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const EMPTY_TRASH_PHRASE = "empty trash";
const MAX_BULK_ROWS = 2000;
const MCP_ANSWER_LIMIT_MS = 60_000;

// Uploaded images or built-in gradients only, so opening a page never loads an image from someone else's server.
function isValidCover(db: Db, cover: unknown): boolean {
  if (cover === undefined || cover === null) return true;
  if (typeof cover !== "string") return false;
  const gradient = /^gradient:(\w+)$/.exec(cover)?.[1];
  if (gradient) return COVER_GRADIENTS.has(gradient);
  const hash = /^\/hb\/api\/files\/([0-9a-f]{64})$/.exec(cover)?.[1];
  const file = hash ? getFile(db, hash) : undefined;
  return file !== undefined && COVER_IMAGE_TYPES.has(file.mime);
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data:",
  "media-src 'self' https:",
  "frame-src https:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

// SameSite doesn't help here: browsers treat other ports on this hostname as the same site, and
// attach cookies to WebSocket handshakes, so a page from another app could otherwise act as the owner.
function sameOrigin(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

// Whoever makes the account owns the notes. A website can point its own name at this computer, and then its requests
// pass as same-origin, so the name has to be this computer's own. A forwarding header means a proxy, open to others.
function openedOnThisComputer({ headers }: IncomingMessage): boolean {
  if (headers.forwarded || headers["x-forwarded-for"] || headers["x-forwarded-host"] || headers["x-forwarded-proto"]) return false;
  const name = URL.parse(`http://${headers.host}`)?.hostname ?? "";
  return name === "localhost" || name === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(name);
}

function bearerToken(header: string | undefined): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
}

function readBuildId(webDir: string | undefined): string | null {
  const path = webDir && join(webDir, "build-id.txt");
  return path && existsSync(path) ? readFileSync(path, "utf8").trim() : null;
}

export async function buildApp(options: AppOptions) {
  const { dataDir, webDir, secureCookies = false, maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES, saveRetryMs } = options;
  const buildId = options.buildId === undefined ? readBuildId(webDir) : options.buildId;
  const db = openDb(dataDir);
  const { localKey, services } = options;
  const localUserId = localKey ? ensureLocalUser(db) : null;
  // A tunnel or proxy on this computer also arrives from loopback, so the key, not the address, is what counts.
  const isLocal = (raw: IncomingMessage) => localKey !== undefined && isLoopback(raw.socket.remoteAddress) && keyMatches(readCookie(raw.headers.cookie, LOCAL_COOKIE), localKey);
  const userFor = (raw: IncomingMessage) => (isLocal(raw) ? localUserId : sessionUser(db, readCookie(raw.headers.cookie, SESSION_COOKIE)));
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  await app.register(cookie);
  // Light settings, because this runs on every large answer on a machine that's short of spare power. Files
  // that were compressed ahead of time, like the app itself, skip this.
  await app.register(compress, { global: true, threshold: 1024, encodings: ["br", "gzip"], brotliOptions: { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } } });
  await app.register(multipart, { limits: { fileSize: maxUploadBytes, files: 1 } });
  app.addHook("onSend", async (req, reply) => {
    // Saved copies and uploaded files set a stricter one of their own, which has to survive this.
    if (!reply.hasHeader("Content-Security-Policy")) reply.header("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  });
  app.addHook("onRequest", async (req, reply) => {
    if (SAFE_METHODS.has(req.method)) return;
    if (!sameOrigin(req.raw)) return reply.code(403).send({ error: "Cross-origin request refused" });
    // A tab left open across a deploy is running the old build, whose editor deletes what it doesn't recognize. Its
    // writes stay out until it reloads. Anything it holds is in the browser, and merges once it has.
    const path = req.url.split("?")[0]!;
    if (buildId && req.headers[BUILD_HEADER] !== buildId && !BUILD_FREE_ROUTES.has(path)) {
      return reply.code(409).send({ error: STALE_BUILD_MESSAGE, code: "stale_build" });
    }
  });

  const { collab, drain, stop: stopRetrying, editBody, pending } = createCollab(db, { retryFirstMs: saveRetryMs });
  const links = createLinks(db, dataDir, options.linkFetch);

  const wss = new WebSocketServer({ noServer: true });
  app.server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    // Some addresses, such as "//", can't be read at all. Nothing catches an error thrown here, so one would stop the
    // whole server, and this runs before anyone has signed in.
    const url = URL.parse(req.url ?? "/", "http://localhost");
    if (url?.pathname !== "/hb/collab" || !sameOrigin(req) || !userFor(req)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (buildId && url.searchParams.get("build") !== buildId) {
      socket.write("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      // Hocuspocus 4 only owns the protocol: the embedding server has to feed it socket events.
      const connection = collab.handleConnection(ws, new Request(`http://localhost${url.pathname}`, { headers }));
      // Signing in is only checked as a connection opens, so one left open is checked again here, or a signed-out
      // device could go on reading and editing through it.
      const heartbeat = setInterval(() => (userFor(req) ? ws.ping() : ws.terminate()), HEARTBEAT_MS);
      ws.on("pong", () => connection.touch());
      ws.on("message", (data: Buffer) => connection.handleMessage(new Uint8Array(data)));
      ws.on("error", () => ws.terminate());
      ws.on("close", (code, reason) => {
        clearInterval(heartbeat);
        connection.handleClose({ code, reason: reason.toString() });
      });
    });
  });

  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!userFor(req.raw)) await reply.code(401).send({ error: "Not signed in" });
  };
  // Tailscale's HTTPS address reaches this server from loopback, over plain http. A sign-in made there stays on HTTPS.
  const cameOverHttps = (req: FastifyRequest) => isLoopback(req.raw.socket.remoteAddress) && req.headers["x-forwarded-proto"] === "https";

  const setSession = (req: FastifyRequest, reply: FastifyReply, userId: string) =>
    reply.setCookie(SESSION_COOKIE, createSession(db, userId), {
      path: SESSION_COOKIE_PATH,
      httpOnly: true,
      sameSite: "strict",
      secure: secureCookies || cameOverHttps(req),
      maxAge: 30 * 24 * 60 * 60,
    });

  app.get("/hb/api/build", async () => ({ build: buildId }));

  app.get("/hb/api/session", async (req) => ({
    needsSetup: !localKey && !hasUser(db),
    signedIn: userFor(req.raw) !== null,
    // The desktop app has one account, so other devices sign in with its password alone.
    passwordOnly: localKey !== undefined,
    local: isLocal(req.raw),
  }));

  // Public, because a page waiting out a restart has to be able to ask before it can sign in again.
  app.get("/hb/api/app", async () => ({ mode: services?.mode ?? (localKey ? "desktop" : "server"), version: services?.version ?? null, instance: services?.instance() ?? null }));

  app.post<{ Body: { email?: string; password?: string } }>("/hb/api/setup", async (req, reply) => {
    if (localKey || hasUser(db)) return reply.code(409).send({ error: "Already set up" });
    if (!openedOnThisComputer(req.raw)) {
      return reply.code(403).send({ error: "Make the account on the computer Homebase runs on, by opening it at localhost, or set HOMEBASE_EMAIL and HOMEBASE_PASSWORD and restart it" });
    }
    const { email, password } = req.body ?? {};
    if (!email || !password || password.length < MIN_PASSWORD_LENGTH) {
      return reply.code(400).send({ error: `Enter an email and a password of at least ${MIN_PASSWORD_LENGTH} characters` });
    }
    setSession(req, reply, await createUser(db, email, password));
    return { ok: true };
  });

  // One counter for everyone: behind a reverse proxy every request arrives from loopback,
  // so counting per address would never trigger.
  let failedLogins = 0;
  let loginsLockedUntil = 0;

  app.post<{ Body: { email?: string; password?: string } }>("/hb/api/login", async (req, reply) => {
    if (Date.now() < loginsLockedUntil) {
      return reply.code(429).send({ error: "Too many failed attempts. Try again in a few minutes." });
    }
    // Counted before the password is checked, which takes a moment, or guesses sent all at once would each get an answer.
    failedLogins += 1;
    if (failedLogins >= MAX_FAILED_LOGINS) {
      loginsLockedUntil = Date.now() + LOGIN_LOCK_MS;
      failedLogins = 0;
    }
    const { email, password } = req.body ?? {};
    const user = !email && localKey
      ? onlyUser(db)
      : (db.prepare("SELECT id, password_hash FROM user WHERE email = ?").get(email ?? "") as { id: string; password_hash: string } | undefined);
    const matches = user && password && (await verifyPassword(password, user.password_hash));
    // Read again, because the password may have changed while this one was being checked, which signs everyone out.
    if (!matches || !db.prepare("SELECT 1 FROM user WHERE id = ? AND password_hash = ?").get(user.id, user.password_hash)) {
      return reply.code(401).send({ error: "Incorrect email or password" });
    }
    failedLogins = 0;
    loginsLockedUntil = 0;
    setSession(req, reply, user.id);
    return { ok: true };
  });

  app.post("/hb/api/logout", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) deleteSession(db, token);
    reply.clearCookie(SESSION_COOKIE, { path: SESSION_COOKIE_PATH });
    return { ok: true };
  });

  // A phone's share sheet or any other tool that can reach this server can add to the inbox, and do nothing else, with this token.
  app.post<{ Body: { title?: unknown; url?: unknown; text?: unknown } }>("/hb/capture", async (req, reply) => {
    if (!tokenAllows(db, bearerToken(req.headers.authorization), "capture")) return reply.code(401).send({ error: "That token isn't valid" });
    const { title, url, text } = req.body ?? {};
    const asText = (value: unknown) => (typeof value === "string" ? value : undefined);
    try {
      return capture(db, { title: asText(title), url: asText(url), text: asText(text) });
    } catch (error) {
      if (error instanceof CaptureError) return reply.code(400).send({ error: error.message });
      if (error instanceof DatabaseError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });

  const originOf = (req: FastifyRequest) => `${req.headers["x-forwarded-proto"] === "http" ? "http" : secureCookies ? "https" : "http"}://${req.headers.host ?? "localhost"}`;
  const openDocument = (pageId: string) => {
    const document = collab.documents.get(pageId);
    return document && !document.isLoading ? document : undefined;
  };

  // For Claude and other tools that can reach this server. It answers one request at a time and holds nothing open between them.
  // These answers are outside Fastify's care once hijacked, so they get their own limit and are ended at shutdown,
  // or one stuck answer would stop the server from ever closing.
  const mcpAnswers = new Set<ServerResponse>();
  app.post("/hb/mcp", async (req, reply) => {
    if (!tokenAllows(db, bearerToken(req.headers.authorization), "api")) return reply.code(401).send({ error: "That token isn't valid" });
    // A batch can ask for an answer and cancel it in the same breath, leaving the reply waiting forever. The protocol
    // has since dropped batches, so nothing needs them.
    if (Array.isArray(req.body)) return reply.code(400).send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one request at a time" } });
    reply.hijack();
    const answer = reply.raw;
    mcpAnswers.add(answer);
    const limit = setTimeout(() => answer.destroy(), MCP_ANSWER_LIMIT_MS);
    answer.on("close", () => {
      clearTimeout(limit);
      mcpAnswers.delete(answer);
    });
    await handleMcpRequest(buildMcpServer(db, editBody, openDocument, originOf(req)), req.raw, answer, req.body);
  });
  for (const method of ["GET", "DELETE"] as const) {
    app.route({ method, url: "/hb/mcp", handler: async (_req, reply) => reply.code(405).header("Allow", "POST").send({ error: "This server answers POST requests only" }) });
  }

  // Calendars can't send a header, so the token is in the address. Anyone with the address can read the feed, and revoking it ends that.
  app.get<{ Params: { token: string } }>("/hb/calendar/:token", async (req, reply) => {
    const token = req.params.token.replace(/\.ics$/, "");
    if (!tokenAllows(db, token, "calendar")) return reply.code(404).send({ error: "Not found" });
    return reply.type("text/calendar; charset=utf-8").header("Cache-Control", "no-store").send(calendarFeed(db, originOf(req)));
  });

  await app.register(async (api) => {
    api.addHook("preHandler", requireUser);
    api.setErrorHandler(async (error, _req, reply) => {
      if (error instanceof DatabaseError) return reply.code(error.status).send({ error: error.message });
      if (error instanceof PageRuleError) return reply.code(409).send({ error: error.message });
      if (error instanceof CaptureError) return reply.code(400).send({ error: error.message });
      if (error instanceof ServiceError) return reply.code(error.status).send({ error: error.message });
      throw error;
    });

    api.get<{ Querystring: { trashed?: string } }>("/hb/api/pages", async (req) => (req.query.trashed === "1" ? listTrash(db) : listPages(db)));

    const currentUser = (req: FastifyRequest) => userFor(req.raw)!;
    // Choices about the install itself are made on the computer it runs on, not from a phone.
    const requireLocal = (req: FastifyRequest) => {
      if (!isLocal(req.raw)) throw new ServiceError(403, "Change this on the computer Homebase runs on");
    };
    const service = <T>(found: T | undefined): T => {
      if (!found) throw new ServiceError(404, "Not available here");
      return found;
    };

    api.get("/hb/api/welcome", async () => welcomeState(db));
    api.post("/hb/api/welcome", async () => {
      const starterId = welcomeState(db).show ? createStarterPage(db, services?.mode === "desktop") : null;
      finishWelcome(db);
      return { ...welcomeState(db), starterId };
    });

    api.get("/hb/api/import", async () => service(services?.imports).status());
    api.post<{ Body: { cachePath?: string | null; token?: string | null } }>("/hb/api/import", async (req) => {
      const imports = service(services?.imports);
      const { cachePath, token } = req.body ?? {};
      // A server only reads a cache it found itself: a path typed into a web page could name anything on it.
      if (cachePath && cachePath !== imports.status().cacheFound) requireLocal(req);
      return imports.start({ cachePath: cachePath ?? null, token: token ?? null });
    });

    api.get("/hb/api/backups", async () => service(services?.backups).status());
    api.post("/hb/api/backups", async () => service(services?.backups).runNow());
    api.put<{ Body: { folder?: string | null } }>("/hb/api/backups/folder", async (req) => {
      const backups = service(services?.backups);
      requireLocal(req);
      const folder = req.body?.folder ?? null;
      if (folder !== null && (typeof folder !== "string" || !isAbsolute(folder))) throw new ServiceError(400, "Choose a folder");
      backups.setFolder(folder);
      return backups.status();
    });
    api.post<{ Body: { name?: string; confirm?: string } }>("/hb/api/backups/restore", async (req) => {
      const backups = service(services?.backups);
      if (req.body?.confirm !== "restore") throw new ServiceError(400, "Confirm the restore first");
      await backups.restore(String(req.body?.name ?? ""));
      return { ok: true };
    });

    api.get("/hb/api/sharing", async () => service(services?.sharing).status());
    api.put<{ Body: { enabled?: boolean; password?: string; port?: unknown } }>("/hb/api/sharing", async (req) => {
      const sharing = service(services?.sharing);
      requireLocal(req);
      const { enabled, password, port } = req.body ?? {};
      if (typeof enabled !== "boolean") throw new ServiceError(400, "Say whether to turn it on or off");
      if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT)) {
        throw new ServiceError(400, `The port must be a whole number from ${MIN_PORT} to ${MAX_PORT}`);
      }
      return sharing.set({ enabled, ...(typeof password === "string" ? { password } : {}), ...(typeof port === "number" ? { port } : {}) });
    });

    api.get("/hb/api/remote", async (req) => {
      const remote = service(services?.remote);
      requireLocal(req);
      return remote.status();
    });
    api.put<{ Body: { enabled?: boolean } }>("/hb/api/remote", async (req) => {
      const remote = service(services?.remote);
      requireLocal(req);
      if (typeof req.body?.enabled !== "boolean") throw new ServiceError(400, "Say whether to turn it on or off");
      return remote.set(req.body.enabled);
    });

    api.get("/hb/api/home", async (req) => homeFor(db, currentUser(req)));

    api.get("/hb/api/today", async () => today(db));

    api.post<{ Body: { text?: string; url?: string; title?: string } }>("/hb/api/capture", async (req) => capture(db, req.body ?? {}));

    api.get("/hb/api/tokens", async () => listTokens(db));

    api.post<{ Body: { scope?: string; name?: string } }>("/hb/api/tokens", async (req, reply) => {
      const { scope, name } = req.body ?? {};
      if (scope !== "capture" && scope !== "calendar" && scope !== "api") return reply.code(400).send({ error: "Unknown kind of token" });
      return createToken(db, scope, name ?? "");
    });

    api.delete<{ Params: { id: string } }>("/hb/api/tokens/:id", async (req) => {
      revokeToken(db, req.params.id);
      return { ok: true };
    });

    api.get<{ Querystring: { url?: string } }>("/hb/api/links/preview", async (req) => {
      const url = String(req.query.url ?? "");
      try {
        return await links.preview(url);
      } catch (error) {
        // A link it won't fetch is still a card, one that says why.
        if (error instanceof LinkRefused) return { url, title: "", description: "", site: "", image: null, status: "failed", detail: error.message, copy: null, copy_refused: null };
        throw error;
      }
    });

    api.post<{ Body: { url?: string } }>("/hb/api/links/copy", async (req) => {
      const url = String(req.body?.url ?? "");
      try {
        return await links.saveCopy(url);
      } catch (error) {
        if (error instanceof LinkRefused) return { url, title: "", description: "", site: "", image: null, status: "failed", detail: error.message, copy: null, copy_refused: error.message };
        throw error;
      }
    });

    // A saved page is someone else's HTML, so it opens with scripts and outside requests shut off, and only for the owner.
    api.get<{ Params: { hash: string } }>("/hb/api/links/copy/:hash", async (req, reply) => {
      const known = db.prepare("SELECT 1 FROM link_preview WHERE copy_hash = ?").get(req.params.hash);
      const file = known ? getFile(db, req.params.hash) : undefined;
      const stream = file && openFile(dataDir, file.hash);
      if (!file || !stream) return reply.code(404).send({ error: "Not found" });
      return reply
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:")
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header("Cache-Control", "private, max-age=86400")
        .send(stream);
    });

    api.get<{ Params: { id: string } }>("/hb/api/pages/:id/used-in", async (req) => rowUsedIn(db, req.params.id));

    api.get<{ Params: { id: string; revision: string } }>("/hb/api/pages/:id/revisions/:revision", async (req, reply) => {
      const revision = getRevision(db, req.params.id, Number(req.params.revision));
      if (!revision) return reply.code(404).send({ error: "Revision not found" });
      const doc = new Y.Doc();
      Y.applyUpdate(doc, revision.state);
      const text = bodyToMarkdown(doc, {
        page: (id) => {
          const target = getPage(db, id);
          return target ? { title: target.title || "Untitled", href: `/p/${id}` } : null;
        },
        file: (url) => url,
      });
      doc.destroy();
      // Only columns that still exist can be named. Their values stay in the version either way.
      const saved = revision.cells ? (JSON.parse(revision.cells) as Record<string, unknown>) : null;
      const properties = revision.cells_database ? listProperties(db, revision.cells_database) : [];
      const values = saved
        ? properties.flatMap((property) => {
            const value = saved[property.id];
            if (value === undefined || value === null) return [];
            // A column can have changed type since this version was saved, so its value may not be what the column holds now.
            const name = (id: unknown) => property.config.options?.find((option) => option.id === id)?.name ?? String(id);
            const shown = property.type === "select" || property.type === "status" ? name(value) : property.type === "multi_select" ? (Array.isArray(value) ? value : [value]).map(name).join(", ") : property.type === "date" ? (value as { start: string }).start : property.type === "relation" ? (value as string[]).map((id) => getPage(db, id)?.title ?? "").join(", ") : typeof value === "object" ? JSON.stringify(value) : String(value);
            return [{ name: property.name, value: shown }];
          })
        : [];
      return { title: revision.title, text, values };
    });

    api.get("/hb/api/templates", async () => listTemplates(db));

    api.post<{ Body: { templateId?: string; parentId?: string | null; databaseId?: string } }>("/hb/api/templates/new", async (req) => {
      return newFromTemplate(db, String(req.body?.templateId), { parentId: req.body?.parentId, databaseId: req.body?.databaseId }, openDocument);
    });

    api.get("/hb/api/sidebar", async (req) => readSetting<SidebarSection[]>(db, currentUser(req), "sidebar", []));

    api.put<{ Body: { sections?: SidebarSection[] } }>("/hb/api/sidebar", async (req, reply) => {
      const sections = req.body?.sections;
      const valid = Array.isArray(sections) && sections.every((section) => typeof section?.name === "string" && section.name.trim() !== "" && Array.isArray(section.pageIds) && section.pageIds.every((id) => typeof id === "string"));
      if (!valid) return reply.code(400).send({ error: "Each section needs a name" });
      writeSetting(db, currentUser(req), "sidebar", sections);
      return sections;
    });

    api.post<{ Params: { id: string } }>("/hb/api/pages/:id/visit", async (req, reply) => {
      if (!getPage(db, req.params.id)) return reply.code(404).send({ error: "Page not found" });
      recordVisit(db, currentUser(req), req.params.id);
      return { ok: true };
    });

    api.put<{ Params: { id: string } }>("/hb/api/pages/:id/favorite", async (req, reply) => {
      if (!getPage(db, req.params.id)) return reply.code(404).send({ error: "Page not found" });
      setFavorite(db, currentUser(req), req.params.id, true);
      return { ok: true };
    });

    api.delete<{ Params: { id: string } }>("/hb/api/pages/:id/favorite", async (req) => {
      setFavorite(db, currentUser(req), req.params.id, false);
      return { ok: true };
    });

    api.post<{ Params: { id: string } }>("/hb/api/pages/:id/duplicate", async (req) => {
      return duplicatePage(db, req.params.id, {
        openDocument: (pageId) => {
          const document = collab.documents.get(pageId);
          return document && !document.isLoading ? document : undefined;
        },
      });
    });

    api.post<{ Body: { parent_id?: string | null; title?: string; icon?: string | null } }>("/hb/api/pages", async (req, reply) => {
      const { parent_id, title, icon } = req.body ?? {};
      const parent = parent_id ? getPage(db, parent_id) : null;
      if (parent_id && !parent) return reply.code(400).send({ error: "Parent page not found" });
      if (parent?.trashed_at) return reply.code(400).send({ error: "That page is in the trash" });
      // A page added directly inside a database is one of its rows.
      if (parent?.is_database) return createRow(db, parent.id, { title });
      return createPage(db, { parent_id, title, icon });
    });

    api.get<{ Params: { id: string } }>("/hb/api/pages/:id", async (req, reply) => {
      const page = getPage(db, req.params.id);
      if (!page || page.trashed_at) return reply.code(404).send({ error: "Page not found" });
      return { ...page, ancestors: pageAncestors(db, page.id) };
    });

    api.patch<{ Params: { id: string }; Body: { title?: string; icon?: string | null; cover?: string | null; parent_id?: string | null; position?: number } }>(
      "/hb/api/pages/:id",
      async (req, reply) => {
        if (!getPage(db, req.params.id)) return reply.code(404).send({ error: "Page not found" });
        const parent = req.body?.parent_id;
        if (parent && !getPage(db, parent)) return reply.code(400).send({ error: "Parent page not found" });
        if (!isValidCover(db, req.body?.cover)) return reply.code(400).send({ error: "A cover must be an uploaded image or a preset" });
        try {
          return updatePage(db, req.params.id, req.body ?? {});
        } catch (error) {
          if (error instanceof MoveCycleError) return reply.code(400).send({ error: "A page can't move inside itself" });
          throw error;
        }
      },
    );

    api.post<{ Params: { id: string } }>("/hb/api/pages/:id/trash", async (req, reply) => {
      if (!getPage(db, req.params.id)) return reply.code(404).send({ error: "Page not found" });
      trashPage(db, req.params.id);
      collab.closeConnections(req.params.id);
      return { ok: true };
    });

    api.post<{ Params: { id: string } }>("/hb/api/pages/:id/restore", async (req, reply) => {
      if (!getPage(db, req.params.id)) return reply.code(404).send({ error: "Page not found" });
      restorePage(db, req.params.id);
      return { ok: true };
    });

    api.post<{ Body: { confirm?: string } }>("/hb/api/trash/empty", async (req, reply) => {
      if (req.body?.confirm !== EMPTY_TRASH_PHRASE) return reply.code(400).send({ error: `Type “${EMPTY_TRASH_PHRASE}” to confirm` });
      try {
        return emptyTrash(db);
      } catch (error) {
        if (error instanceof TrashConflictError) return reply.code(409).send({ error: error.message });
        throw error;
      }
    });

    api.post<{ Params: { id: string }; Body: { index?: number; expected?: { type: string; items: number; firstItem: string } } }>("/hb/api/pages/:id/list-to-table", async (req) => {
      let result: ReturnType<typeof listToTable> | undefined;
      await editBody(req.params.id, (doc) => {
        result = listToTable(db, req.params.id, doc, Number(req.body?.index), req.body?.expected);
      });
      return result;
    });

    api.post<{ Params: { id: string }; Body: { databaseId?: string } }>("/hb/api/pages/:id/to-row", async (req) => {
      pageToRow(db, req.params.id, String(req.body?.databaseId));
      return { ok: true };
    });

    api.get<{ Params: { id: string }; Querystring: { to?: string } }>("/hb/api/rows/:id/move", async (req) => planRowMove(db, req.params.id, String(req.query.to)));

    const moveRow = async (rowId: string, targetId: string) => {
      // Only rows with something for their body need their document opened.
      if (planRowMove(db, rowId, targetId).toBody.length === 0) db.transaction(() => moveRowCells(db, rowId, targetId))();
      else await editBody(rowId, (doc) => appendParagraphs(doc, moveRowCells(db, rowId, targetId)));
    };

    api.post<{ Params: { id: string }; Body: { propertyId?: string; value?: unknown } }>("/hb/api/rows/:id/complete", async (req) => completeRow(db, req.params.id, String(req.body?.propertyId), req.body?.value ?? null));

    api.post<{ Params: { id: string }; Body: { undo?: { propertyId: string; value: unknown }[] } }>("/hb/api/rows/:id/undo-complete", async (req) => {
      undoCompletion(db, req.params.id, req.body?.undo ?? []);
      return getRow(db, req.params.id);
    });

    api.post<{ Params: { id: string }; Body: { databaseId?: string } }>("/hb/api/rows/:id/move", async (req) => {
      await moveRow(req.params.id, String(req.body?.databaseId));
      return { ok: true };
    });

    api.post<{ Body: { rowIds?: string[]; action?: string; propertyId?: string; value?: unknown; databaseId?: string } }>("/hb/api/rows/bulk", async (req, reply) => {
      const { rowIds, action, propertyId, value, databaseId } = req.body ?? {};
      if (!Array.isArray(rowIds) || rowIds.length === 0 || rowIds.length > MAX_BULK_ROWS) return reply.code(400).send({ error: `Choose between 1 and ${MAX_BULK_ROWS} rows` });
      if (action === "set" && propertyId) {
        db.transaction(() => rowIds.forEach((id) => setCell(db, id, propertyId, value ?? null)))();
        return { changed: rowIds.length, blocked: [] };
      }
      if (action === "trash") {
        db.transaction(() => rowIds.forEach((id) => trashPage(db, id)))();
        for (const id of rowIds) collab.closeConnections(id);
        return { changed: rowIds.length, blocked: [] };
      }
      if (action === "move" && databaseId) {
        // Each row moves whole or not at all, and one that can't move doesn't stop the others. The answer always says
        // which ones moved, even if the trouble is the disk, because the earlier ones really have moved.
        const blocked: { id: string; reason: string }[] = [];
        for (const id of rowIds) {
          try {
            await moveRow(id, databaseId);
          } catch (error) {
            blocked.push({ id, reason: error instanceof DatabaseError ? error.message : "It couldn't be saved" });
          }
        }
        return { changed: rowIds.length - blocked.length, blocked };
      }
      return reply.code(400).send({ error: "Unknown action" });
    });

    api.get<{ Params: { id: string } }>("/hb/api/pages/:id/backlinks", async (req) => backlinks(db, req.params.id));
    api.get<{ Params: { id: string } }>("/hb/api/pages/:id/revisions", async (req) => listRevisions(db, req.params.id));

    api.post<{ Params: { id: string; revision: string } }>("/hb/api/pages/:id/revisions/:revision/restore", async (req, reply) => {
      const revision = getRevision(db, req.params.id, Number(req.params.revision));
      const page = getPage(db, req.params.id);
      if (!revision || !page || page.trashed_at) return reply.code(404).send({ error: "Revision not found" });
      await editBody(req.params.id, (doc) => {
        snapshotRevision(db, req.params.id, doc);
        applyRevision(doc, revision.state);
        restoreFields(db, req.params.id, revision);
      });
      return { ok: true };
    });

    api.post<{ Body: { parent_id?: string | null; title?: string; icon?: string | null } }>("/hb/api/databases", async (req) => createDatabase(db, req.body ?? {}));

    api.get<{ Params: { id: string } }>("/hb/api/databases/:id", async (req) => getDatabase(db, req.params.id));

    api.get<{ Params: { id: string }; Querystring: { view?: string } }>("/hb/api/databases/:id/rows", async (req) => queryDatabase(db, req.params.id, req.query.view));

    api.post<{ Params: { id: string }; Body: { title?: string; cells?: Record<string, unknown> } }>("/hb/api/databases/:id/rows", async (req) => {
      const row = createRow(db, req.params.id, req.body ?? {});
      return getRow(db, row.id);
    });

    api.get<{ Params: { id: string } }>("/hb/api/rows/:id", async (req) => getRow(db, req.params.id));

    api.patch<{ Params: { id: string; property: string }; Body: { value?: unknown } }>("/hb/api/rows/:id/cells/:property", async (req) => {
      setCell(db, req.params.id, req.params.property, req.body?.value ?? null);
      return getRow(db, req.params.id);
    });

    api.post<{ Params: { id: string }; Body: { name?: string; type: string; config?: PropertyConfig } }>("/hb/api/databases/:id/properties", async (req) => createProperty(db, req.params.id, req.body));

    api.patch<{ Params: { id: string }; Body: { name?: string; type?: string; config?: PropertyConfig; position?: number } }>("/hb/api/properties/:id", async (req) =>
      updateProperty(db, req.params.id, req.body ?? {}),
    );

    api.delete<{ Params: { id: string } }>("/hb/api/properties/:id", async (req) => {
      deleteProperty(db, req.params.id);
      return { ok: true };
    });

    api.post<{ Params: { id: string }; Body: { type: string; name?: string; config?: ViewConfig } }>("/hb/api/databases/:id/views", async (req) => createView(db, req.params.id, req.body));

    api.patch<{ Params: { id: string }; Body: { name?: string; type?: string; config?: ViewConfig; position?: number } }>("/hb/api/views/:id", async (req) => updateView(db, req.params.id, req.body ?? {}));

    api.delete<{ Params: { id: string } }>("/hb/api/views/:id", async (req) => {
      deleteView(db, req.params.id);
      return { ok: true };
    });

    api.get<{ Querystring: { q?: string } }>("/hb/api/search", async (req) => searchPages(db, req.query.q ?? ""));

    api.post("/hb/api/files", async (req, reply) => {
      const part = await req.file();
      if (!part) return reply.code(400).send({ error: "No file supplied" });
      try {
        const stored = await saveFile(db, dataDir, part.file, part.filename, part.mimetype);
        return { ...stored, url: `/hb/api/files/${stored.hash}` };
      } catch (error) {
        if (error instanceof FileTooLargeError || (error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") {
          return reply.code(413).send({ error: "File too large" });
        }
        throw error;
      }
    });

    const fileHeaders = (reply: FastifyReply, file: StoredFile) => {
      const inline = isInlineType(file.mime);
      return reply
        .header("Content-Type", inline ? file.mime : "application/octet-stream")
        .header("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "sandbox")
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "private, max-age=31536000, immutable");
    };

    // Compression stays off here: it can't be combined with a part of a file, and these are mostly pictures and video.
    // HEAD has its own route because the automatic one would read a whole video to throw it away.
    api.get<{ Params: { hash: string } }>("/hb/api/files/:hash", { compress: false, exposeHeadRoute: false }, async (req, reply) => {
      const file = getFile(db, req.params.hash);
      if (!file) return reply.code(404).send({ error: "File not found" });
      const asked = req.headers.range;
      const range = asked === undefined ? undefined : parseRange(asked, file.size);
      if (range === null) return reply.code(416).header("Content-Range", `bytes */${file.size}`).send({ error: "That part of the file doesn't exist" });
      const stream = openFile(dataDir, file.hash, range);
      if (!stream) return reply.code(404).send({ error: "File not found" });
      fileHeaders(reply, file);
      if (range) reply.code(206).header("Content-Range", `bytes ${range.start}-${range.end}/${file.size}`).header("Content-Length", range.end - range.start + 1);
      return reply.send(stream);
    });

    api.head<{ Params: { hash: string } }>("/hb/api/files/:hash", { compress: false }, async (req, reply) => {
      const file = getFile(db, req.params.hash);
      if (!file) return reply.code(404).send();
      return fileHeaders(reply, file).header("Content-Length", file.size).send();
    });
  });

  if (webDir && existsSync(webDir)) {
    // Hashed files never change, so browsers can keep them. Everything else is checked each time, or a tab
    // could come back to an old index.html pointing at a build that's gone.
    await app.register(fastifyStatic, {
      root: webDir,
      preCompressed: true,
      cacheControl: false,
      setHeaders: (reply, path) => {
        reply.header("Cache-Control", path.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/hb/api/")) return reply.code(404).send({ error: "Not found" });
      return reply.sendFile("index.html");
    });
  }

  // Sockets go first: a server won't finish closing while they're open, and an edit can't arrive after the last save.
  app.addHook("preClose", async () => {
    for (const answer of mcpAnswers) answer.destroy();
    for (const client of wss.clients) client.terminate();
    wss.close();
    stopRetrying();
    await drain();
  });

  app.addHook("onClose", async () => {
    await drain();
    db.close();
  });

  return { app, db, collab, drain, pending };
}
