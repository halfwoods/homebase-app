<p align="center">
  <img src="apps/desktop/build/icons/256x256.png" alt="" width="128" height="128">
</p>

<h1 align="center">Homebase</h1>

<h3 align="center">Your notes, pages and tables, on your own computer.</h3>

<p align="center">
  <a href="https://github.com/halfwoods/homebase-app/releases/latest"><b>⬇ Download for Mac, Windows or Linux</b></a>
  &nbsp;·&nbsp; <a href="#bringing-your-notion-pages">Leaving Notion?</a>
  &nbsp;·&nbsp; <a href="docs/self-hosting.md">On your phone</a>
</p>

---

Your notes used to be files on your computer. Now they're in someone else's database, behind a sign-in, a monthly plan and a terms-of-service page that changes now and then.

**Homebase** is a workspace that lives on your computer. Pages with headings, lists, to-dos, pictures and files. Tables with columns, filters, views and formulas, and pages inside every row. A Today page, an inbox for quick thoughts, a calendar feed of what's due, and history for every page. It opens like any other app, works without an internet connection, and doesn't ask you to make an account.

It's free and open source, from Halfwoods.

## Download

Get the latest version from the [releases page](https://github.com/halfwoods/homebase-app/releases/latest).

- **Mac:** download the `.dmg` for Apple silicon (`arm64`) or Intel (`x64`), open it, and drag Homebase to Applications. It's signed and notarised, so it opens without a warning. macOS 12 or later.
- **Windows:** download the `.exe` and run it. It isn't signed yet, so Windows may say it protected your PC: choose **More info › Run anyway**.
- **Linux:** download the `.AppImage`, make it executable (`chmod +x Homebase-*.AppImage`) and run it.

## First run

Homebase opens with two choices: **Start fresh** with an empty workspace, or **Import from Notion**. There's nothing to sign in to. Your pages are saved as you type, in a folder on your computer:

| | |
|---|---|
| Mac | `~/Library/Application Support/Homebase/Data` |
| Windows | `%APPDATA%\Homebase\Data` |
| Linux | `~/.config/Homebase/Data` |

**Help › Show Data Folder** opens the Homebase folder it's in. Quitting waits for anything you've just typed to be saved.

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
