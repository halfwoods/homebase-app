import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { openDb, type Db } from "./db.js";
import { LinkRefused, createLinks, isPublicAddress, readPreview, safeFetch, type FetchDeps } from "./links.js";

let server: http.Server;
let base: string;
let port: string;
let handler: http.RequestListener;
let dir: string;
let db: Db;
let hits: string[];

// The real checks block this test's own server, so it's let through by name and nothing else is relaxed.
const allowLocal = (): FetchDeps => ({ allowedPorts: new Set(["", "80", "443", port]), isAllowedAddress: (address) => address === "127.0.0.1" || isPublicAddress(address), timeoutMs: 600 });
const refused = (kind: string) => expect.objectContaining({ kind }) as unknown;

beforeEach(async () => {
  hits = [];
  handler = (_req, res) => res.end("nothing");
  server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = String((server.address() as AddressInfo).port);
  base = `http://127.0.0.1:${port}`;
  dir = mkdtempSync(join(tmpdir(), "homebase-links-"));
  db = openDb(dir);
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("which addresses are off limits", () => {
  it.each(["127.0.0.1", "10.0.0.8", "172.16.3.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.100.100.100", "0.0.0.0", "224.0.0.1", "::1", "::", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:100.64.0.1", "fe80::1", "fc00::1", "fd7a:115c:a1e0::1", "ff02::1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "not an address"])("%s is refused", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111", "::ffff:93.184.216.34"])("%s is fine", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("fetching", () => {
  it("refuses anything but http and https, and passwords in addresses", async () => {
    for (const url of ["file:///etc/passwd", "ftp://example.com/x", "javascript:alert(1)", "gopher://example.com", "not a url", "https://user:pass@example.com/"]) {
      await expect(safeFetch(url, { maxBytes: 100, accept: "*/*" })).rejects.toEqual(refused("not-allowed"));
    }
  });

  it("refuses private addresses, written any way, without connecting", async () => {
    for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, "http://[::1]/", "http://[::ffff:7f00:1]/", "http://2130706433/", "http://0x7f.1/", "http://100.100.100.100/", "http://169.254.169.254/latest/meta-data/"]) {
      await expect(safeFetch(url, { maxBytes: 100, accept: "*/*" }, { allowedPorts: new Set(["", "80", port]) })).rejects.toBeInstanceOf(LinkRefused);
    }
    expect(hits).toEqual([]);
  });

  it("refuses other ports, so it can't be used to look around a machine", async () => {
    await expect(safeFetch("http://example.com:22/", { maxBytes: 100, accept: "*/*" })).rejects.toEqual(refused("not-allowed"));
    await expect(safeFetch("http://example.com:8443/", { maxBytes: 100, accept: "*/*" })).rejects.toEqual(refused("not-allowed"));
  });

  it("refuses a name if any of its answers is private, and connects only to the address it checked", async () => {
    const mixed: FetchDeps = { resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }] };
    await expect(safeFetch("http://rebind.example/", { maxBytes: 100, accept: "*/*" }, mixed)).rejects.toEqual(refused("not-allowed"));

    let lookups = 0;
    handler = (_req, res) => res.end("<title>Pinned</title>");
    const page = await safeFetch(`http://public.example:${port}/`, { maxBytes: 1000, accept: "*/*" }, {
      ...allowLocal(),
      resolve: async () => {
        lookups += 1;
        return [{ address: "127.0.0.1", family: 4 }];
      },
    });
    expect(page.body.toString()).toContain("Pinned");
    expect(lookups).toBe(1);
  });

  it("checks every redirect, including one back to a private address", async () => {
    handler = (req, res) => {
      if (req.url === "/first") res.writeHead(302, { Location: "/second" }).end();
      else if (req.url === "/second") res.writeHead(301, { Location: "http://169.254.169.254/latest/meta-data/" }).end();
      else if (req.url === "/to-file") res.writeHead(302, { Location: "file:///etc/passwd" }).end();
      else if (req.url === "/loop") res.writeHead(302, { Location: "/loop" }).end();
      else res.end("ok");
    };
    await expect(safeFetch(`${base}/first`, { maxBytes: 100, accept: "*/*" }, { ...allowLocal(), isAllowedAddress: (address) => address === "127.0.0.1" })).rejects.toEqual(refused("not-allowed"));
    await expect(safeFetch(`${base}/to-file`, { maxBytes: 100, accept: "*/*" }, allowLocal())).rejects.toEqual(refused("not-allowed"));
    await expect(safeFetch(`${base}/loop`, { maxBytes: 100, accept: "*/*" }, allowLocal())).rejects.toEqual(refused("unavailable"));
    expect(hits.filter((hit) => hit === "/loop").length).toBe(6);
  });

  it("stops at the size limit, including what a small answer unpacks to", async () => {
    handler = (req, res) => {
      if (req.url === "/big") res.end(Buffer.alloc(5000, "x"));
      else res.writeHead(200, { "Content-Encoding": "gzip" }).end(gzipSync(Buffer.alloc(5_000_000, "x")));
    };
    await expect(safeFetch(`${base}/big`, { maxBytes: 1000, accept: "*/*" }, allowLocal())).rejects.toEqual(refused("too-large"));
    await expect(safeFetch(`${base}/bomb`, { maxBytes: 1000, accept: "*/*" }, allowLocal())).rejects.toEqual(refused("too-large"));
  });

  it("gives up on a site that doesn't answer, and says when one refuses", async () => {
    handler = (req, res) => {
      if (req.url === "/slow") return;
      res.writeHead(req.url === "/forbidden" ? 403 : 500).end("no");
    };
    await expect(safeFetch(`${base}/slow`, { maxBytes: 100, accept: "*/*" }, allowLocal())).rejects.toEqual(refused("timeout"));
    await expect(safeFetch(`${base}/forbidden`, { maxBytes: 100, accept: "*/*" }, allowLocal())).rejects.toEqual(refused("refused"));
    await expect(safeFetch(`${base}/broken`, { maxBytes: 100, accept: "*/*" }, allowLocal())).rejects.toEqual(refused("unavailable"));
  });

  it("says who it is, and sends no cookies", async () => {
    let seen: http.IncomingHttpHeaders = {};
    handler = (req, res) => {
      seen = req.headers;
      res.end("ok");
    };
    await safeFetch(`${base}/`, { maxBytes: 100, accept: "text/html" }, allowLocal());
    expect(seen["user-agent"]).toBe("Homebase link preview");
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
  });
});

describe("reading a preview", () => {
  it("prefers the page's own card details, decodes them, and resolves its picture", () => {
    const fields = readPreview(`<html><head><title>Plain title</title><meta property="og:title" content="Fancy &amp; Good"><meta name="description" content='A "fine" page'><meta content="ignored" name="other"><meta property="og:image" content="/img/card.png"><meta property="og:site_name" content="Example"></head></html>`, "https://example.com/a/b");
    expect(fields).toEqual({ title: "Fancy & Good", description: 'A "fine" page', site: "Example", image: "https://example.com/img/card.png" });
  });

  it("falls back to the title, and copes with nothing", () => {
    expect(readPreview("<title>\n Just &#39;this&#x27;\n</title>", "https://example.com/").title).toBe("Just 'this'");
    expect(readPreview('<meta name="description" content="1 < 2">', "https://example.com/").description).toBe("1 < 2");
    expect(readPreview("no markup here", "https://example.com/")).toEqual({ title: "", description: "", site: "", image: null });
  });

  it("isn't held up by a page of unclosed tags", () => {
    for (const tag of ["<meta ", "<title", "<title>", '<meta content="']) {
      const started = performance.now();
      readPreview(tag.repeat((2 * 1024 * 1024) / tag.length), "https://example.com/");
      readPreview(`${tag.repeat((2 * 1024 * 1024) / tag.length)}>`, "https://example.com/");
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });
});

describe("how long a fetch can take", () => {
  it("gives up on a site that keeps sending a trickle, however lively it looks", async () => {
    let dripping: ReturnType<typeof setInterval> | undefined;
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      dripping = setInterval(() => res.write("x"), 10);
      res.on("close", () => clearInterval(dripping));
    };
    await expect(safeFetch(`${base}/slow`, { maxBytes: 1_000_000, accept: "*/*" }, { ...allowLocal(), timeoutMs: 150 })).rejects.toEqual(refused("timeout"));
    clearInterval(dripping);
  });

  it("gives up on a name that never resolves", async () => {
    await expect(safeFetch("http://stuck.example/", { maxBytes: 100, accept: "*/*" }, { resolve: () => new Promise(() => undefined), timeoutMs: 50 })).rejects.toEqual(refused("timeout"));
  });
});

describe("cards and saved copies", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==", "base64");

  it("fetches a card once, keeps its picture here, and doesn't fetch it again", async () => {
    handler = (req, res) => {
      if (req.url === "/img.png") res.writeHead(200, { "Content-Type": "image/png" }).end(PNG);
      else res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<title>A page</title><meta property="og:image" content="/img.png"><meta name="description" content="About it">`);
    };
    const links = createLinks(db, dir, allowLocal());
    const first = await links.preview(`${base}/page`);
    expect(first).toMatchObject({ title: "A page", description: "About it", status: "ok" });
    expect(first.image).toMatch(/^\/hb\/api\/files\/[0-9a-f]{64}$/);
    const second = await links.preview(`${base}/page`);
    expect(second).toEqual(first);
    expect(hits.filter((hit) => hit === "/page").length).toBe(1);
  });

  it("finds a title after a megabyte of script, and passes over an empty one", async () => {
    handler = (_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<script>${"x".repeat(1_000_000)}</script><meta property="og:title" content=""><title>Far down</title>`);
    expect((await createLinks(db, dir, allowLocal()).preview(`${base}/long`)).title).toBe("Far down");
  });

  it("won't keep something as a picture just because a page says it is one", async () => {
    handler = (req, res) => {
      if (req.url === "/fake.png") res.writeHead(200, { "Content-Type": "text/html" }).end("<script>alert(1)</script>");
      else res.writeHead(200, { "Content-Type": "text/html" }).end(`<title>T</title><meta property="og:image" content="/fake.png">`);
    };
    expect((await createLinks(db, dir, allowLocal()).preview(`${base}/page`)).image).toBeNull();
  });

  it("asks about a link once however many times it's asked for at the same moment", async () => {
    handler = (_req, res) => setTimeout(() => res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Once</title>"), 30);
    const links = createLinks(db, dir, allowLocal());
    const answers = await Promise.all(Array.from({ length: 5 }, () => links.preview(`${base}/same`)));
    expect(answers.every((answer) => answer.title === "Once")).toBe(true);
    expect(hits.length).toBe(1);
  });

  it("remembers a refusal, and a later refusal doesn't wipe what it found before", async () => {
    let allow = false;
    handler = (_req, res) => (allow ? res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Found</title>") : res.writeHead(403).end());
    const links = createLinks(db, dir, allowLocal());
    expect(await links.preview(`${base}/shy`)).toMatchObject({ status: "failed", detail: "That site refused (403)" });
    db.prepare("UPDATE link_preview SET fetched_at = 0").run();
    allow = true;
    expect(await links.preview(`${base}/shy`)).toMatchObject({ status: "ok", title: "Found" });
    db.prepare("UPDATE link_preview SET fetched_at = 0").run();
    allow = false;
    expect(await links.preview(`${base}/shy`)).toMatchObject({ status: "ok", title: "Found" });
  });

  it("saves a copy only when asked, and says plainly when a site refuses", async () => {
    let allow = true;
    handler = (req, res) => {
      if (!allow && req.url === "/article") res.writeHead(403).end();
      else if (req.url === "/file.pdf") res.writeHead(200, { "Content-Type": "application/pdf" }).end("%PDF");
      else res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Article</title><p>Words</p>");
    };
    const links = createLinks(db, dir, allowLocal());
    expect((await links.preview(`${base}/article`)).copy).toBeNull();
    const saved = await links.saveCopy(`${base}/article`);
    expect(saved.copy?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.copy_refused).toBeNull();

    allow = false;
    db.prepare("UPDATE link_preview SET fetched_at = 0").run();
    const again = await links.saveCopy(`${base}/article`);
    expect(again.copy_refused).toBe("That site refused (403)");
    // What was saved before is still there.
    expect(again.copy?.hash).toBe(saved.copy?.hash);
    expect((await links.saveCopy(`${base}/file.pdf`)).copy_refused).toBe("Only web pages can be saved this way");
    await expect(links.saveCopy("file:///etc/passwd")).rejects.toEqual(refused("not-allowed"));
  });
});

describe("opening a saved copy", () => {
  it("keeps scripts and outside requests shut off, whatever the rest of the app allows", async () => {
    handler = (_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Article</title><script>alert(1)</script>");
    const dataDir = mkdtempSync(join(tmpdir(), "homebase-copies-"));
    const built = await buildApp({ dataDir, linkFetch: allowLocal() });
    const signedIn = await built.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "owner@example.test", password: "correct horse battery" } });
    const headers = { cookie: `${signedIn.cookies[0]!.name}=${signedIn.cookies[0]!.value}` };
    const saved = await built.app.inject({ method: "POST", url: "/hb/api/links/copy", headers, payload: { url: `${base}/article` } });
    const hash = (saved.json() as { copy: { hash: string } }).copy.hash;
    const opened = await built.app.inject({ method: "GET", url: `/hb/api/links/copy/${hash}`, headers });
    expect(opened.statusCode).toBe(200);
    expect(opened.headers["content-security-policy"]).toContain("sandbox");
    expect(opened.headers["content-security-policy"]).toContain("default-src 'none'");
    const elsewhere = await built.app.inject({ method: "GET", url: "/hb/api/session", headers });
    expect(elsewhere.headers["content-security-policy"]).toContain("script-src 'self'");
    await built.app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
});
