<p align="center">
  <img src="apps/desktop/build/icons/256x256.png" alt="" width="112" height="112">
</p>

<h1 align="center">Homebase</h1>

<h3 align="center">Notes, pages and tables that stay on your own computer.</h3>

<p align="center">
  Free and open source, for Mac, Windows and Linux. Made by <a href="https://halfwoods.com">Halfwoods</a>.<br>
  No account, no monthly fee, and it works without the internet.
</p>

<p align="center">
  <a href="https://github.com/halfwoods/homebase-app/releases/latest"><b>⬇ Download</b></a>
  &nbsp;·&nbsp; <a href="#get-started">Get started</a>
  &nbsp;·&nbsp; <a href="#coming-from-notion">Coming from Notion?</a>
  &nbsp;·&nbsp; <a href="#use-it-on-your-phone">Use it on your phone</a>
</p>

<p align="center">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.png">
      <img src="docs/images/hero-light.png" alt="Homebase on a computer, showing a page called Garden plan with a to-do list, next to a phone showing the Today page" width="100%">
    </picture>
</p>

<table>
<tr>
  <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/today-dark.png">
      <img src="docs/images/today-light.png" alt="The Today page, with an inbox box, tasks in progress and what's due soon" width="100%">
    </picture>
    <br><b>Today</b><br>What you're working on and what's due, with an inbox for quick thoughts.
  </td>
  <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-dark.png">
      <img src="docs/images/board-light.png" alt="A reading list shown as a board, with columns for To read, Reading and Finished" width="100%">
    </picture>
    <br><b>Tables, six ways</b><br>See the same rows as a table, board, list, gallery, calendar or timeline.
  </td>
</tr>
<tr>
  <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/calendar-dark.png">
      <img src="docs/images/calendar-light.png" alt="Tasks shown on a calendar for the month" width="100%">
    </picture>
    <br><b>Plan by date</b><br>Put anything with a date on a calendar, or send due dates to Apple Calendar.
  </td>
  <td width="50%" valign="top">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/gallery-dark.png">
      <img src="docs/images/gallery-light.png" alt="Recipes shown as a gallery of cards with covers" width="100%">
    </picture>
    <br><b>Every row is a page</b><br>Open any row to write in it, with its own icon, cover and history.
  </td>
</tr>
</table>

**Also inside:**

- **Pages inside pages**, with headings, to-dos, toggles, pictures, files and code
- **Filters, sorting and formulas** in every table
- **Search** across everything, and **history** for every page
- **Daily backups**, which you can keep in iCloud Drive or Dropbox
- **Notion import**, straight from Notion's app or with a token
- **A Claude connector**, so Claude Code can search, read and add to your pages

It's made for one person, so there's no sharing a page or editing together.

## Get started

**1. [Download the latest version](https://github.com/halfwoods/homebase-app/releases/latest).** Under **Assets**, pick the file for your computer:

| Your computer | File ending in | Needs |
|---|---|---|
| Mac with an M1 chip or newer | `mac-arm64.dmg` | macOS 13 or later |
| Mac with an Intel chip | `mac-x64.dmg` | macOS 13 or later |
| Windows | `win-x64.exe` | 64-bit Windows 10 or 11 |
| Linux | `linux-x86_64.AppImage` | 64-bit |

**2. Install it.**

- **Mac:** open the `.dmg`, drag Homebase to Applications, and open it from there.
- **Windows:** run the `.exe`. If Windows says it protected your PC, choose **More info**, then **Run anyway**. The installer isn't signed yet.
- **Linux:** run `chmod +x Homebase-*.AppImage`, then `./Homebase-*.AppImage`.

**3. Choose Start fresh or Import from Notion**, press **+ New page**, and start typing. Type `/` on an empty line to see everything you can add.

**4. Put backups somewhere safe.** In **Settings › Backups**, press **Choose folder…** and pick one in iCloud Drive, Dropbox or on another disk.

<details>
<summary><b>Not sure which Mac you have?</b></summary>

Open the Apple menu, then **About This Mac**. If it says **Chip**, pick `mac-arm64.dmg`. If it says **Processor**, pick `mac-x64.dmg`. The other files on the release page are for Homebase's own updates, so you can ignore them.

</details>

<details>
<summary><b>Where your pages are kept</b></summary>

| | |
|---|---|
| Mac | `~/Library/Application Support/Homebase/Data` |
| Windows | `%APPDATA%\Homebase\Data` |
| Linux | `~/.config/Homebase/Data` |

**Help › Show Data Folder** opens the folder it's in. Uninstalling Homebase leaves your pages there.

</details>

## Privacy

Homebase doesn't have accounts, analytics or ads, and doesn't send your pages anywhere. It connects to the internet only:

- to check GitHub for updates, unless you turn that off;
- to Notion, if you import with a token;
- to a page you add as a link card, to fetch its title and picture;
- to show things you embed, such as a video, which load from their own sites.

On a Mac, spell check is macOS's own. On Windows and Linux it's off, because it would download dictionaries from Google.

## Coming from Notion

Homebase brings across your pages, text, to-dos, files, and tables with their columns and views.

<details>
<summary><b>How the import works</b></summary>

Choose **Import from Notion** on the first screen, or later in **Settings**. There are two ways in, and you can use both at once:

- **From the Notion app on this computer.** No sign-in needed: Homebase reads the copy the Notion desktop app keeps. Quit Notion first. Notion's app only keeps what it has shown you, so pages you've never opened in it, and uploaded files, may be missing.
- **With a Notion token.** Fills those gaps, including files. Make an internal integration at [notion.so/profile/integrations](https://www.notion.so/profile/integrations), copy its secret, then in Notion open each top-level page's **•••** menu and add the integration under **Connections**. Homebase only reads from Notion, and doesn't keep the token.

The import runs in the background, shows how far it has got, and ends with a summary of what came across and anything it couldn't bring. Pages, text, to-dos, toggles, callouts, code, pictures, files, synced blocks and tables with their columns and views all come across. Running it again later adds pages that are new in Notion. With a token, it also updates pages imported before, except ones you've edited here since.

Homebase doesn't read Notion's **Export** files (the Markdown or HTML zip) yet.

</details>

## Use it on your phone

Homebase offers to set up your phone the first time you open it, and it's in **Settings › Use Homebase on your phone and other devices** whenever you want it: choose a password, then scan the QR code. That works on the same Wi-Fi. **Set up away from home** then walks you through using it from anywhere with Tailscale, which is free for personal use and lets your phone keep Homebase offline and on its Home Screen. A domain of your own, or a small always-on server with Docker, are optional extras. [The guide](docs/self-hosting.md) has the steps for each.

Other devices can reach Homebase while it's open and the computer is awake.

## Good to know

<details>
<summary><b>Backups and restoring</b></summary>

Homebase backs itself up once a day while it's open, and checks each backup by reading it back. It keeps one for each of the last 14 days and one for each of the last 8 weeks.

In **Settings › Backups**:

- **Back up now** makes one straight away.
- **Choose folder…** puts backups somewhere else. Pick a folder in iCloud Drive or Dropbox, or on another disk, and you have a copy that survives this computer.
- **Restore…** next to any backup puts everything back to how it was then. Homebase backs up what's there first, so a restore can always be undone by restoring that backup.

</details>

<details>
<summary><b>Updates</b></summary>

Homebase checks for a new version when it opens and once a day after that. Updates download in the background; when one is ready, **Restart to update** appears. It never restarts while something you typed is still being saved. You can turn automatic checks off in **Settings › Updates** and check by hand from there, or from **Homebase › Check for Updates…** on a Mac.

</details>

<details>
<summary><b>Quick capture, calendar feed and Claude</b></summary>

- **Quick capture** from an iPhone's Share Sheet or anything that can send a web request. [How to set it up](docs/quick-capture.md)
- **Calendar feed** of everything with a due date, for Apple Calendar or any calendar app. [How to set it up](docs/quick-capture.md#calendar-feed)
- **Claude connector**, so Claude Code can search, read and add to your pages. [How to set it up](docs/claude-connector.md)

</details>

<details>
<summary><b>If something goes wrong</b></summary>

- **A page isn't right:** open **History** at the top of the page and go back to an earlier version.
- **You deleted something:** it's in **Trash**, at the bottom of the sidebar.
- **Your phone can't reach it:** check that Homebase is open, the computer is awake and both are on the same Wi-Fi. [More on that here](docs/self-hosting.md#same-wi-fi-free).
- **Anything else:** [open an issue](https://github.com/halfwoods/homebase-app/issues) and say which version you have (it's in **Settings › Updates**) and what you were doing. Issues are public, so leave out anything private.

</details>

<details>
<summary><b>Building from source</b></summary>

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

</details>

## License

Homebase is free software under the [GNU General Public License, version 3 or later](LICENSE). Notion is a trademark of Notion Labs, Inc. Homebase isn't affiliated with Notion.
