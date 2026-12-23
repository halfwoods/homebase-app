import * as Y from "yjs";
import { BODY_FIELD, storeBody } from "./body.js";
import type { Db } from "./db.js";
import { markdownToBlocks } from "./mcp.js";
import { createPage } from "./pages.js";

const BASICS = `
Tick these off as you try them. It's an ordinary page, so change anything you like, and move it to the trash when you're done with it.

## Pages
- [ ] Press + New page in the sidebar and write something. It saves as you type.
- [ ] Type / on an empty line to add a heading, a list, a picture, a table and more.
- [ ] Drag a page onto another one in the sidebar to keep it inside.
- [ ] Press Cmd+K, or Ctrl+K on Windows and Linux, to find any page.

## Tasks and tables
- [ ] Press + Add to inbox in the sidebar and type something you need to do. Homebase makes a Tasks table for it.
- [ ] Open Tasks, set that task to be due today, and see it appear on Home.
- [ ] Press + New database to make a table of your own, then add a board or calendar view of it.
`;

// Only the desktop app has these in its Settings. A server's are chosen where it's set up.
const DESKTOP = `
## Settings, at the bottom of the sidebar
- [ ] Use Homebase on your phone, on the same Wi-Fi or from anywhere.
- [ ] Choose a backup folder in iCloud Drive, Dropbox or another disk, so you have a copy if something happens to this computer.
`;

// The page a new workspace opens on, for someone who has never used Homebase.
export function createStarterPage(db: Db, desktop: boolean): string {
  return db.transaction(() => {
    const page = createPage(db, { title: "Getting started", icon: "👋" });
    const doc = new Y.Doc();
    doc.getXmlFragment(BODY_FIELD).insert(0, markdownToBlocks(desktop ? BASICS + DESKTOP : BASICS));
    storeBody(db, page.id, doc);
    doc.destroy();
    return page.id;
  })();
}
