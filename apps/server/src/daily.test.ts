import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { buildApp } from "./app.js";
import { BODY_FIELD, storeBody } from "./body.js";
import { calendarFeed, capture, ensureTaskSetup, findTaskSetup, today } from "./daily.js";
import { createDatabase, createProperty, createRow, getRow, listProperties, queryDatabase, restoreFields, setCell } from "./databases.js";
import { createPage, getPage } from "./pages.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
let dataDir: string;
let built: Built;
let headers: Record<string, string>;
const db = () => built.db;

const dayFromNow = (days: number) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "homebase-daily-"));
  built = await buildApp({ dataDir });
  const res = await built.app.inject({ method: "POST", url: "/hb/api/setup", payload: { email: "owner@example.test", password: "correct horse battery" } });
  headers = { cookie: `${res.cookies[0]!.name}=${res.cookies[0]!.value}` };
});

afterEach(async () => {
  vi.useRealTimers();
  await built.app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const post = async (url: string, payload: object = {}, extra: Record<string, string> = headers) => {
  const res = await built.app.inject({ method: "POST", url, headers: extra, payload });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};

const token = async (scope: string) => (await post("/hb/api/tokens", { scope, name: "Test" })).body.token as string;

describe("tokens", () => {
  it("are shown once, stored only as a hash, and stop working when revoked", async () => {
    const created = await post("/hb/api/tokens", { scope: "capture", name: "My phone" });
    const secret = created.body.token as string;
    expect(secret).toMatch(/^hb_capture_/);
    const stored = db().prepare("SELECT * FROM api_token").all() as { token_hash: string }[];
    expect(JSON.stringify(stored)).not.toContain(secret);
    const listed = (await built.app.inject({ url: "/hb/api/tokens", headers })).json() as Record<string, unknown>[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: "My phone", scope: "capture" });
    expect(JSON.stringify(listed)).not.toContain(secret);

    const bearer = { authorization: `Bearer ${secret}` };
    expect((await post("/hb/capture", { text: "From the phone" }, bearer)).status).toBe(200);
    await built.app.inject({ method: "DELETE", url: `/hb/api/tokens/${created.body.id as string}`, headers });
    expect((await post("/hb/capture", { text: "Too late" }, bearer)).status).toBe(401);
    expect((await built.app.inject({ url: "/hb/api/tokens", headers })).json()).toEqual([]);
  });

  it("only do what they were made for, and managing them needs a session", async () => {
    const calendar = await token("calendar");
    expect((await post("/hb/capture", { text: "x" }, { authorization: `Bearer ${calendar}` })).status).toBe(401);
    expect((await post("/hb/capture", { text: "x" }, { authorization: "Bearer nonsense" })).status).toBe(401);
    expect((await post("/hb/capture", { text: "x" }, {})).status).toBe(401);
    const capturing = await token("capture");
    expect((await built.app.inject({ url: `/hb/calendar/${capturing}.ics` })).statusCode).toBe(404);
    expect((await built.app.inject({ url: "/hb/api/pages", headers: { authorization: `Bearer ${capturing}` } })).statusCode).toBe(401);
    expect((await built.app.inject({ url: "/hb/api/tokens" })).statusCode).toBe(401);
    expect((await post("/hb/api/tokens", { scope: "root" })).status).toBe(400);
  });
});

describe("capture", () => {
  it("makes a task table on first use, and puts things in its inbox", () => {
    expect(findTaskSetup(db())).toBeNull();
    const made = capture(db(), { text: "Call the dentist" });
    const setup = findTaskSetup(db())!;
    expect(getPage(db(), made.id)).toMatchObject({ title: "Call the dentist", database_id: setup.databaseId });
    expect(getRow(db(), made.id).row.cells[setup.status.id]).toBe(setup.inbox.id);
    capture(db(), { text: "A second one" });
    expect(queryDatabase(db(), setup.databaseId).rows).toHaveLength(2);
    expect(db().prepare("SELECT COUNT(*) AS n FROM page WHERE is_database = 1").get()).toEqual({ n: 1 });
  });

  it("keeps a link and its title apart, and extra text in the row's page", () => {
    const setup = ensureTaskSetup(db());
    const shared = capture(db(), { title: "A good article", url: "https://example.com/a", text: "Read this one\nand this" });
    expect(getPage(db(), shared.id)!.title).toBe("A good article");
    expect(getRow(db(), shared.id).row.cells[setup.link!.id]).toBe("https://example.com/a");
    const body = db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(shared.id) as { text: string };
    expect(body.text).toContain("Read this one");
    expect(body.text).toContain("and this");

    const bare = capture(db(), { text: "https://example.com/bare" });
    expect(getPage(db(), bare.id)!.title).toBe("https://example.com/bare");
    expect(getRow(db(), bare.id).row.cells[setup.link!.id]).toBe("https://example.com/bare");

    const lines = capture(db(), { text: "First line\nSecond line" });
    expect(getPage(db(), lines.id)!.title).toBe("First line");
    expect((db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(lines.id) as { text: string }).text).toBe("Second line");
  });

  it("keeps all of a first line too long to be a title", () => {
    const long = "word ".repeat(150).trim();
    const made = capture(db(), { text: `${long}\nA second line` });
    expect(getPage(db(), made.id)!.title).toHaveLength(500);
    const body = (db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(made.id) as { text: string }).text;
    expect(body).toContain(long);
    expect(body).toContain("A second line");
    const titled = capture(db(), { title: long, url: "https://example.com/a" });
    expect((db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(titled.id) as { text: string }).text).toContain(long);
  });

  it("uses a table with an Inbox even if it has no done choice, rather than making another", () => {
    const table = createDatabase(db(), { title: "My list" }).database.id;
    createProperty(db(), table, { name: "Status", type: "select", config: { options: [{ id: "i", name: "Inbox" }, { id: "s", name: "Soon" }] } });
    const made = capture(db(), { text: "Goes here" });
    expect(getPage(db(), made.id)!.database_id).toBe(table);
    expect(db().prepare("SELECT COUNT(*) AS n FROM page WHERE is_database = 1").get()).toEqual({ n: 1 });
  });

  it("refuses nothing at all, and an address that isn't a web link", () => {
    expect(() => capture(db(), { text: "   " })).toThrow(/Nothing to capture/);
    expect(() => capture(db(), { text: "note", url: "javascript:alert(1)" })).toThrow(/http/);
  });
});

describe("today", () => {
  it("shows Doing then Next, what's due soon wherever it is, and how much is in the inbox", () => {
    const setup = ensureTaskSetup(db());
    const status = setup.status;
    const named = (name: string) => status.config.options!.find((option) => option.name === name)!.id;
    createRow(db(), setup.databaseId, { title: "Next thing", cells: { [status.id]: named("Next") } });
    createRow(db(), setup.databaseId, { title: "Doing thing", cells: { [status.id]: named("Doing") } });
    createRow(db(), setup.databaseId, { title: "In the inbox", cells: { [status.id]: named("Inbox"), [setup.due!.id]: { start: dayFromNow(2) } } });
    createRow(db(), setup.databaseId, { title: "Finished", cells: { [status.id]: named("Done"), [setup.due!.id]: { start: dayFromNow(1) } } });
    createRow(db(), setup.databaseId, { title: "Far off", cells: { [status.id]: named("Inbox"), [setup.due!.id]: { start: dayFromNow(60) } } });
    createRow(db(), setup.databaseId, { title: "Overdue", cells: { [status.id]: named("Inbox"), [setup.due!.id]: { start: dayFromNow(-3) } } });
    const other = createDatabase(db(), { title: "Bills" }).database.id;
    const dueIn = createProperty(db(), other, { name: "Due", type: "date" });
    const paid = createProperty(db(), other, { name: "Done", type: "checkbox" });
    createRow(db(), other, { title: "Pay rent", cells: { [dueIn.id]: { start: dayFromNow(0) } } });
    createRow(db(), other, { title: "Already paid", cells: { [dueIn.id]: { start: dayFromNow(0) }, [paid.id]: true } });

    const result = today(db());
    expect(result.focus.map((item) => item.title)).toEqual(["Doing thing", "Next thing"]);
    expect(result.due.map((item) => item.title)).toEqual(["Overdue", "Pay rent", "In the inbox"]);
    expect(result.inbox?.count).toBe(3);
    const tick = result.due.find((item) => item.title === "Pay rent")!.tick!;
    expect(tick).toEqual({ propertyId: paid.id, value: true });
  });

  it("is empty but fine with no task table", () => {
    expect(today(db())).toEqual({ focus: [], due: [], inbox: null });
  });
});

describe("repeating tasks", () => {
  function repeating(rule: string, due?: string) {
    const setup = ensureTaskSetup(db());
    const repeat = listProperties(db(), setup.databaseId).find((property) => property.name === "Repeat")!;
    const option = repeat.config.options!.find((candidate) => candidate.name === rule)!;
    const next = setup.status.config.options!.find((candidate) => candidate.name === "Next")!;
    const row = createRow(db(), setup.databaseId, { title: "Water the plants", cells: { [repeat.id]: option.id, [setup.status.id]: next.id, ...(due ? { [setup.due!.id]: { start: due } } : {}) } });
    return { setup, row, next, repeat };
  }

  it("moves to its next date and stays open when finished", () => {
    vi.useFakeTimers({ now: new Date(2026, 5, 10, 12), toFake: ["Date"] });
    const { setup, row, next } = repeating("Weekly", "2026-06-10");
    setCell(db(), row.id, setup.status.id, setup.done!.id);
    const cells = getRow(db(), row.id).row.cells;
    expect(cells[setup.status.id]).toBe(next.id);
    expect(cells[setup.due!.id]).toEqual({ start: "2026-06-17" });
  });

  it("counts from today when finished late, and from its date when finished early", () => {
    vi.useFakeTimers({ now: new Date(2026, 5, 10, 12), toFake: ["Date"] });
    const late = repeating("Daily", "2026-06-01");
    setCell(db(), late.row.id, late.setup.status.id, late.setup.done!.id);
    expect(getRow(db(), late.row.id).row.cells[late.setup.due!.id]).toEqual({ start: "2026-06-11" });
    const early = repeating("Weekly", "2026-06-20");
    setCell(db(), early.row.id, early.setup.status.id, early.setup.done!.id);
    expect(getRow(db(), early.row.id).row.cells[early.setup.due!.id]).toEqual({ start: "2026-06-27" });
  });

  it("keeps to the end of a shorter month, and handles every rule", () => {
    vi.useFakeTimers({ now: new Date(2026, 0, 31, 12), toFake: ["Date"] });
    const monthly = repeating("Monthly", "2026-01-31");
    setCell(db(), monthly.row.id, monthly.setup.status.id, monthly.setup.done!.id);
    expect(getRow(db(), monthly.row.id).row.cells[monthly.setup.due!.id]).toEqual({ start: "2026-02-28" });
    const yearly = repeating("Yearly", "2026-01-31");
    setCell(db(), yearly.row.id, yearly.setup.status.id, yearly.setup.done!.id);
    expect(getRow(db(), yearly.row.id).row.cells[yearly.setup.due!.id]).toEqual({ start: "2027-01-31" });
    const quarterly = repeating("Every 3 months", "2026-01-31");
    setCell(db(), quarterly.row.id, quarterly.setup.status.id, quarterly.setup.done!.id);
    expect(getRow(db(), quarterly.row.id).row.cells[quarterly.setup.due!.id]).toEqual({ start: "2026-04-30" });
  });

  it("keeps a timed task's time and length, on the day it falls on here", () => {
    vi.useFakeTimers({ now: new Date(2026, 5, 10, 12), toFake: ["Date"] });
    const { setup, row } = repeating("Weekly");
    const start = new Date(2026, 5, 10, 23, 30).toISOString();
    const end = new Date(2026, 5, 11, 1, 0).toISOString();
    setCell(db(), row.id, setup.due!.id, { start, end });
    setCell(db(), row.id, setup.status.id, setup.done!.id);
    const moved = getRow(db(), row.id).row.cells[setup.due!.id] as { start: string; end: string };
    expect(new Date(moved.start).getTime()).toBe(new Date(2026, 5, 17, 23, 30).getTime());
    expect(new Date(moved.end).getTime()).toBe(new Date(2026, 5, 18, 1, 0).getTime());

    const { row: wallClock } = repeating("Daily");
    setCell(db(), wallClock.id, setup.due!.id, { start: "2026-06-10T09:30" });
    setCell(db(), wallClock.id, setup.status.id, setup.done!.id);
    expect(getRow(db(), wallClock.id).row.cells[setup.due!.id]).toEqual({ start: "2026-06-11T09:30" });
  });

  it("only moves on when it actually becomes done, and not while restoring a version", async () => {
    vi.useFakeTimers({ now: new Date(2026, 5, 10, 12), toFake: ["Date"] });
    const { setup, row } = repeating("Weekly", "2026-06-10");
    // Already done, which can only come from a time before it repeated, so setting it again changes nothing.
    db().prepare("INSERT OR REPLACE INTO cell (page_id, property_id, value) VALUES (?, ?, ?)").run(row.id, setup.status.id, JSON.stringify(setup.done!.id));
    setCell(db(), row.id, setup.status.id, setup.done!.id);
    expect(getRow(db(), row.id).row.cells[setup.due!.id]).toEqual({ start: "2026-06-10" });

    const next = setup.status.config.options!.find((option) => option.name === "Next")!.id;
    db().prepare("UPDATE cell SET value = ? WHERE page_id = ? AND property_id = ?").run(JSON.stringify(next), row.id, setup.status.id);
    restoreFields(db(), row.id, { title: "Water the plants", cells: JSON.stringify({ [setup.status.id]: setup.done!.id, [setup.due!.id]: { start: "2026-06-10" } }), cells_database: setup.databaseId });
    expect(getRow(db(), row.id).row.cells[setup.status.id]).toBe(setup.done!.id);
    expect(getRow(db(), row.id).row.cells[setup.due!.id]).toEqual({ start: "2026-06-10" });
  });

  it("can be undone, including what repeating changed", async () => {
    vi.useFakeTimers({ now: new Date(2026, 5, 10, 12), toFake: ["Date"] });
    const { setup, row, next } = repeating("Weekly", "2026-06-10");
    const lastDone = createProperty(db(), setup.databaseId, { name: "Last done", type: "date" });
    const done = await post(`/hb/api/rows/${row.id}/complete`, { propertyId: setup.status.id, value: setup.done!.id });
    expect(getRow(db(), row.id).row.cells[setup.due!.id]).toEqual({ start: "2026-06-17" });
    expect(getRow(db(), row.id).row.cells[lastDone.id]).toEqual({ start: "2026-06-10" });
    expect((await post(`/hb/api/rows/${row.id}/undo-complete`, { undo: done.body.undo as object })).status).toBe(200);
    const cells = getRow(db(), row.id).row.cells;
    expect(cells[setup.due!.id]).toEqual({ start: "2026-06-10" });
    expect(cells[lastDone.id]).toBeUndefined();
    expect(cells[setup.status.id]).toBe(next.id);

    const once = createRow(db(), setup.databaseId, { title: "Once", cells: { [setup.status.id]: next.id } });
    const finished = await post(`/hb/api/rows/${once.id}/complete`, { propertyId: setup.status.id, value: setup.done!.id });
    expect(getRow(db(), once.id).row.cells[setup.status.id]).toBe(setup.done!.id);
    await post(`/hb/api/rows/${once.id}/undo-complete`, { undo: finished.body.undo as object });
    expect(getRow(db(), once.id).row.cells[setup.status.id]).toBe(next.id);
  });

  it("leaves a task with no repeat, or a different status, alone", () => {
    const setup = ensureTaskSetup(db());
    const row = createRow(db(), setup.databaseId, { title: "Once", cells: { [setup.due!.id]: { start: "2026-06-10" } } });
    setCell(db(), row.id, setup.status.id, setup.done!.id);
    expect(getRow(db(), row.id).row.cells[setup.status.id]).toBe(setup.done!.id);
    expect(getRow(db(), row.id).row.cells[setup.due!.id]).toEqual({ start: "2026-06-10" });
    const { row: other, next } = repeating("Weekly", "2026-06-10");
    setCell(db(), other.id, setup.status.id, setup.status.config.options!.find((option) => option.name === "Doing")!.id);
    expect(getRow(db(), other.id).row.cells[setup.status.id]).not.toBe(next.id);
    expect(getRow(db(), other.id).row.cells[setup.due!.id]).toEqual({ start: "2026-06-10" });
  });
});

describe("the calendar feed", () => {
  it("is read-only, needs its token, leaves out what's done, and can be read by a calendar", async () => {
    const setup = ensureTaskSetup(db());
    const named = (name: string) => setup.status.config.options!.find((option) => option.name === name)!.id;
    const allDay = createRow(db(), setup.databaseId, { title: "Pay taxes, today; really\\now", cells: { [setup.due!.id]: { start: "2026-06-10" } } });
    createRow(db(), setup.databaseId, { title: "Timed thing", cells: { [setup.due!.id]: { start: "2026-06-11T14:30:00.000Z" } } });
    createRow(db(), setup.databaseId, { title: "Finished thing", cells: { [setup.status.id]: named("Done"), [setup.due!.id]: { start: "2026-06-12" } } });
    createRow(db(), setup.databaseId, { title: "No date" });
    createRow(db(), setup.databaseId, { title: "A very long title that goes on and on, with emoji 🚲🚲🚲 in it, well past the seventy-five bytes one line may hold", cells: { [setup.due!.id]: { start: "2026-06-13", end: "2026-06-15" } } });
    createRow(db(), setup.databaseId, { title: "Timed start, day end", cells: { [setup.due!.id]: { start: "2026-07-01T09:00", end: "2026-07-03" } } });

    expect((await built.app.inject({ url: "/hb/calendar/nope.ics" })).statusCode).toBe(404);
    const feedToken = await token("calendar");
    const res = await built.app.inject({ url: `/hb/calendar/${feedToken}.ics`, headers: { host: "home.example.test:8443" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/calendar");
    const body = res.body;
    expect(body.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(body.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(body).toContain(String.raw`SUMMARY:Pay taxes\, today\; really\\now`);
    expect(body).toContain("DTSTART;VALUE=DATE:20260610");
    expect(body).toContain("DTEND;VALUE=DATE:20260611");
    expect(body).toContain("DTSTART:20260611T143000Z");
    // A time picked here has no zone, so it's written with none and shows as written wherever the calendar is.
    expect(body).toContain("DTSTART:20260701T090000\r\n");
    expect(body).toContain("DTEND:20260703T235959\r\n");
    expect(body).toContain("DTEND;VALUE=DATE:20260616");
    expect(body).toContain(`UID:${allDay.id}@homebase`);
    expect(body).toContain(`http://home.example.test:8443/p/${allDay.id}`);
    expect(body).not.toContain("Finished thing");
    expect(body).not.toContain("No date");
    for (const line of body.split("\r\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(calendarFeed(db(), "https://x").match(/BEGIN:VEVENT/g)).toHaveLength(4);
  });
});

describe("templates", () => {
  function templates() {
    const parent = createPage(db(), { title: "Client work" });
    const folder = createPage(db(), { title: "Templates", parent_id: parent.id });
    const meeting = createPage(db(), { title: "Meeting note skeleton", parent_id: folder.id, icon: "📝" });
    const doc = new Y.Doc();
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("Agenda goes here")]);
    doc.getXmlFragment(BODY_FIELD).insert(0, [line]);
    storeBody(db(), meeting.id, doc);
    return { folder, meeting };
  }

  it("lists pages inside a page called Templates", async () => {
    const { meeting } = templates();
    createPage(db(), { title: "Not a template" });
    const listed = (await built.app.inject({ url: "/hb/api/templates", headers })).json() as { id: string; path: string[] }[];
    expect(listed.map((template) => template.id)).toEqual([meeting.id]);
    expect(listed[0]!.path).toEqual(["Client work", "Templates"]);
  });

  it("copies one into a new page or a new row, leaving the template as it was", async () => {
    const { meeting, folder } = templates();
    const home = createPage(db(), { title: "Home for it" });
    const page = await post("/hb/api/templates/new", { templateId: meeting.id, parentId: home.id });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ title: "", parent_id: home.id, icon: "📝", database_id: null });
    const text = (id: string) => (db().prepare("SELECT text FROM page_body WHERE page_id = ?").get(id) as { text: string }).text;
    expect(text(page.body.id as string)).toBe("Agenda goes here");

    const table = createDatabase(db(), { title: "Meetings" }).database.id;
    const row = await post("/hb/api/templates/new", { templateId: meeting.id, databaseId: table });
    expect(row.body).toMatchObject({ title: "", database_id: table, parent_id: table });
    expect(text(row.body.id as string)).toBe("Agenda goes here");
    expect(queryDatabase(db(), table).rows).toHaveLength(1);

    expect(getPage(db(), meeting.id)).toMatchObject({ title: "Meeting note skeleton", parent_id: folder.id });
    expect((await post("/hb/api/templates/new", { templateId: home.id })).status).toBe(400);
  });
});

describe("sidebar sections", () => {
  it("are saved per person and checked", async () => {
    expect((await built.app.inject({ url: "/hb/api/sidebar", headers })).json()).toEqual([]);
    const sections = [{ name: "Daily", pageIds: ["a"] }, { name: "Work", pageIds: [] }];
    const saved = await built.app.inject({ method: "PUT", url: "/hb/api/sidebar", headers, payload: { sections } });
    expect(saved.statusCode).toBe(200);
    expect((await built.app.inject({ url: "/hb/api/sidebar", headers })).json()).toEqual(sections);
    expect((await built.app.inject({ method: "PUT", url: "/hb/api/sidebar", headers, payload: { sections: [{ name: " ", pageIds: [] }] } })).statusCode).toBe(400);
    expect((await built.app.inject({ url: "/hb/api/sidebar" })).statusCode).toBe(401);
  });
});

describe("after a new build goes live", () => {
  it("doesn't stop a token from capturing, since it isn't a browser tab", async () => {
    const capturing = await token("capture");
    await built.app.close();
    built = await buildApp({ dataDir, buildId: "build-two" });
    expect((await post("/hb/capture", { text: "From the phone" }, { authorization: `Bearer ${capturing}` })).status).toBe(200);
  });
});
