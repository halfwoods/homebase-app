<p align="center">
  <img src="apps/desktop/build/icons/256x256.png" alt="" width="128" height="128">
</p>

<h1 align="center">Homebase</h1>

<h3 align="center">Notes, pages and tables that stay on your own computer.</h3>

<p align="center">
  <a href="https://github.com/halfwoods/homebase-app/releases/latest"><b>⬇ Download for Mac, Windows or Linux</b></a>
  &nbsp;·&nbsp; <a href="#set-it-up">Set it up</a>
  &nbsp;·&nbsp; <a href="#bringing-your-notion-pages">Leaving Notion?</a>
  &nbsp;·&nbsp; <a href="#on-your-phone-and-other-devices">On your phone</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/page-dark.png">
    <img src="docs/images/page.png" alt="A page in Homebase called Garden plan, with a to-do list and notes, next to a sidebar of other pages" width="800">
  </picture>
</p>

Homebase is a notes app for Mac, Windows and Linux. You write pages, keep lists and tables, and link them together, a bit like Notion. The difference is that everything is saved on your own computer. There's no account, no monthly fee, and it works without the internet.

It's free and open source, made by [Halfwoods](https://halfwoods.com).

**On this page:** [What it does](#what-it-does) · [Download](#download) · [Set it up](#set-it-up) · [Notion import](#bringing-your-notion-pages) · [Backups](#backups) · [On your phone](#on-your-phone-and-other-devices) · [Privacy](#privacy) · [Problems](#if-something-goes-wrong) · [Building from source](#building-from-source)

## What it does

- **Pages** with headings, to-dos, toggles, pictures, files and code. Pages go inside other pages.
- **Tables** with columns, filters, sorting and formulas. See the same rows as a table, board, list, gallery, calendar or timeline. Every row is also a page.
- **Today**, a page with what you're working on and what's due.
- **An inbox** for quick thoughts, from anywhere in the app or from your phone.
- **History** for every page, so you can go back to how it was.
- **Search** across everything.
- **Daily backups**, which you can also put in iCloud Drive or Dropbox.
- **Notion import**, if you're coming from there.

| Tables as a board | Today |
|---|---|
| ![A reading list shown as a board, with columns for To read, Reading and Finished](docs/images/board.png) | ![The Today page, with tasks in progress and what's due soon](docs/images/today.png) |

It's made for one person. There's no sharing a page with someone or editing together.

## Download

Every version is on the [releases page](https://github.com/halfwoods/homebase-app/releases/latest). Under **Assets**, pick the file for your computer:

| Your computer | File ending in | |
|---|---|---|
| Mac with an M1 chip or newer | `mac-arm64.dmg` | macOS 13 or later |
| Mac with an Intel chip | `mac-x64.dmg` | macOS 13 or later |
| Windows | `win-x64.exe` | 64-bit Windows 10 or 11 |
| Linux | `linux-x86_64.AppImage` | 64-bit |

The other files there are for Homebase's own updates, so you can ignore them.

Not sure which Mac you have? Open the Apple menu, then **About This Mac**. If it says **Chip**, it's the first one. If it says **Processor**, it's the second.

## Set it up

**1. Install it.**

- **Mac:** open the `.dmg` and drag Homebase to Applications. Open it from there.
- **Windows:** run the `.exe`. Windows may say it protected your PC, because the installer isn't signed yet. Choose **More info**, then **Run anyway**.
- **Linux:** allow the file to run, then open it:

  ```bash
  chmod +x Homebase-*.AppImage
  ./Homebase-*.AppImage
  ```

**2. Choose how to start.** Homebase asks the first time it opens: **Start fresh** with nothing in it, or **Import from Notion**. You can still import later.

**3. Make a page.** Press **+ New page** in the sidebar and start typing. Type `/` on an empty line to see everything you can add. It saves as you type.

**4. Put backups somewhere safe.** Backups start out on the same computer as your pages. In **Settings › Backups**, press **Choose folder…** and pick one in iCloud Drive, Dropbox or on another disk.

That's all it needs. If you want it on your phone too, [that's here](#on-your-phone-and-other-devices).

### Where your pages are kept

| | |
|---|---|
| Mac | `~/Library/Application Support/Homebase/Data` |
| Windows | `%APPDATA%\Homebase\Data` |
| Linux | `~/.config/Homebase/Data` |

**Help › Show Data Folder** opens the folder it's in. Uninstalling Homebase leaves your pages there.

## Bringing your Notion pages

Choose **Import from Notion** on the first screen, or later in **Settings**. There are two ways in, and you can use both at once:

- **From the Notion app on this computer.** No sign-in needed: Homebase reads the copy the Notion desktop app keeps. Quit Notion first. Notion's app only keeps what it has shown you, so pages you've never opened in it, and uploaded files, may be missing.
- **With a Notion token.** Fills those gaps, including files. Make an internal integration at [notion.so/profile/integrations](https://www.notion.so/profile/integrations), copy its secret, then in Notion open each top-level page's **•••** menu and add the integration under **Connections**. Homebase only reads from Notion, and doesn't keep the token.

The import runs in the background, shows how far it has got, and ends with a summary of what came across and anything it couldn't bring. Pages, text, to-dos, toggles, callouts, code, pictures, files, synced blocks and tables with their columns and views all come across. Running it again later adds pages that are new in Notion. With a token, it also updates pages imported before, except ones you've edited here since.

Homebase doesn't read Notion's **Export** files (the Markdown or HTML zip) yet.

## Backups

Homebase backs itself up once a day while it's open, and checks each backup by reading it back. It keeps one for each of the last 14 days and one for each of the last 8 weeks.

In **Settings › Backups**:

- **Back up now** makes one straight away.
- **Choose folder…** puts backups somewhere else. Pick a folder in iCloud Drive or Dropbox, or on another disk, and you have a copy that survives this computer.
- **Restore…** next to any backup puts everything back to how it was then. Homebase backs up what's there first, so a restore can always be undone by restoring that backup.

## Updates

Homebase checks for a new version when it opens and once a day after that. Updates download in the background; when one is ready, **Restart to update** appears. It never restarts while something you typed is still being saved. You can turn automatic checks off in **Settings › Updates** and check by hand from there, or from **Homebase › Check for Updates…** on a Mac.

## On your phone and other devices

Turn on **Settings › Use Homebase on your phone and other devices**, choose a password, and scan the QR code with your phone. It works on the same Wi-Fi for free, and from anywhere for free with Tailscale, which also gives you HTTPS so your phone can keep Homebase offline and on its Home Screen. A domain of your own, or a small always-on server with Docker, are optional extras. [The guide](docs/self-hosting.md) has the steps for each.

Other devices can reach Homebase while it's open and the computer is awake.

## Connections

- **Quick capture** from an iPhone's Share Sheet or anything that can send a web request. [How to set it up](docs/quick-capture.md)
- **Calendar feed** of everything with a due date, for Apple Calendar or any calendar app. [How to set it up](docs/quick-capture.md#calendar-feed)
- **Claude connector**, so Claude Code can search, read and add to your pages. [How to set it up](docs/claude-connector.md)

## Privacy

Homebase doesn't have accounts, analytics or ads, and doesn't send your pages anywhere. It connects to the internet only:

- to check GitHub for updates, unless you turn that off;
- to Notion, if you import with a token;
- to a page you add as a link card, to fetch its title and picture;
- to show things you embed, such as a video, which load from their own sites.

On a Mac, spell check is macOS's own. On Windows and Linux it's off, because it would download dictionaries from Google.

## If something goes wrong

- **A page isn't right:** open **History** at the top of the page and go back to an earlier version.
- **You deleted something:** it's in **Trash**, at the bottom of the sidebar.
- **Your phone can't reach it:** check that Homebase is open, the computer is awake and both are on the same Wi-Fi. [More on that here](docs/self-hosting.md#same-wi-fi-free).
- **Anything else:** [open an issue](https://github.com/halfwoods/homebase-app/issues) and say which version you have (it's in **Settings › Updates**) and what you were doing. Issues are public, so leave out anything private.

## Building from source

You need [Node.js 24](https://nodejs.org) and [pnpm 10](https://pnpm.io).

```bash
git clone https://github.com/halfwoods/homebase-app.git
cd homebase-app
pnpm install
pnpm app            # builds and opens the desktop app
pnpm test           # server and desktop tests
pnpm test:app       # opens the real window and uses it (on Linux without a screen: xvfb-run -a pnpm test:app)
pnpm test:e2e       # browser tests
pnpm app:dist       # packs the app for this computer into apps/desktop/release
```

`pnpm dev` runs the server and web app with live reload, at `http://localhost:5173`. [Releasing](docs/releasing.md) covers signing, notarising and publishing.

How it's put together: the web app (`apps/web`, React) talks to a server (`apps/server`, Fastify, SQLite, Yjs for saving as you type). The desktop app (`apps/desktop`, Electron) runs that server on `127.0.0.1` in a process of its own and opens a window onto it. The same server runs on its own for [self-hosting](docs/self-hosting.md).

## License

Homebase is free software under the [GNU General Public License, version 3 or later](LICENSE). Notion is a trademark of Notion Labs, Inc. Homebase isn't affiliated with Notion.
