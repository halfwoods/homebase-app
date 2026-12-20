# Plan: Homebase as a desktop app

Homebase is a workspace for notes, pages and tables that keeps everything on your own computer. This repository turns the Homebase server and web app into a desktop app anyone can download, and keeps a way to run the same server on another computer.

## Approach

- **Electron** wraps the existing engine unchanged: the server is Node with a native SQLite module, and Electron runs it as is. The server runs in a separate Electron utility process, bound to `127.0.0.1` on a port chosen once and kept, and the window loads it. A slow import or backup can't freeze the window, and a crash in the server can't take the window with it.
- **No sign-in on the computer itself.** The app makes a random key at each launch and hands it to its own window as a cookie. Requests without it, from anything else on the computer, are refused. Password sign-in stays for phones and other devices, and for self-hosting.
- **Other devices for free.** Off by default. Turning it on in Settings needs a password, then the server also listens on the local network on the same port, and Settings shows the address and a QR code. Away from home, the free route is Tailscale. A domain and a server are optional extras.
- **One copy of the data**, in the operating system's app-data folder (`~/Library/Application Support/Homebase` on a Mac). One instance at a time. Quitting saves pending edits first, using the clean-shutdown code the server already has.
- **Backups** reuse the server's verified snapshots, adding a schedule, a 14 daily + 8 weekly rotation, a chosen folder and restore from Settings.
- **Updates** come from GitHub Releases through electron-updater. A restart for an update waits until nothing is waiting to be saved.
- **Notion import** reuses the existing importer: the Notion desktop app's local cache, and a Notion token for what the cache lacks, run from a first-run screen and from Settings.
- **The product name, app id, publisher and GitHub repository** live in one file, `homebase.config.json`.

## Layout

    homebase.config.json   name, app id, publisher, GitHub repository
    apps/server            the engine: Fastify, SQLite, Yjs. Also runs headless for self-hosting
    apps/web               the interface: React, TipTap
    apps/desktop           Electron main process, preload, packaging, icons
    docs/                  self-hosting, quick capture, Claude connector, releasing
    scripts/               set-repository.mjs
    Dockerfile, docker-compose.yml
    .github/workflows      ci.yml, release.yml

## Tasks

- [x] Clean copy of the engine, without the owner's machines, backups or notes
- [x] Plan
- [x] Server: config from the environment, settings file, local key sign-in, first-run state
- [x] Server: backup rotation, schedule, restore in place, API
- [x] Server: Notion import as a background job, API
- [x] Server: sharing on the local network, password, addresses, a port chosen in Settings
- [x] Server: headless start for self-hosting (`node apps/server/dist/serve.js`), refusing the network without a password
- [x] Web: welcome and import, backups, sharing with a QR code, updates, pending-save signal
- [x] Desktop: main process, utility process, preload, single instance, menu, clean quit
- [x] Desktop: updates and the restart gate
- [x] Desktop: icon source and generated icons
- [x] Packaging: electron-builder config, signing and notarisation, entitlements, fuses
- [x] Workflows: CI, release
- [x] Docker and docs/self-hosting.md
- [x] README, quick capture, Claude connector and releasing guides
- [x] Verify: install, typecheck, tests, web build, Linux build launched headless (see below)

## Checked so far

- From a fresh clone: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` (417 server tests, 12 desktop tests), `pnpm build`, and the 121 browser tests pass.
- `pnpm test:app` opens the real window under xvfb, against both the staged app and the packed Linux build: start fresh, make a page, quit straight after typing, relaunch and find it, a second launch hands over to the first, back up and restore, turn sharing on with a password, refuse a request from outside, move the port, turn sharing off.
- The Docker image builds and runs: it refuses to start without a password, signs in, keeps a page across a restart and reports healthy.
- `electron-builder --linux dir` and `--linux AppImage` build, and the AppImage opens.

## Not checked here

- The Mac and Windows builds, signing, notarisation and the updater against a real release. They need macOS and Windows runners and the Apple secrets; the release workflow does them.
- The Claude Desktop bridge (`mcp-remote`) and `tailscale serve` in front of the app.

## Known limits

- The macOS app can't be built, signed or notarised from Linux. The release workflow does that on GitHub's macOS runners.
- A backup or an import runs in the server process, so the server pauses while SQLite copies the database. The window stays responsive.
- There's no importer for Notion's Export files (Markdown or HTML zip). Imports come from the Notion app's cache or a Notion token.
- Spell check is on only on macOS. On Windows and Linux, Electron would download dictionaries from Google.
- Windows and Linux builds aren't signed.
- Plain `http://` on the local network has no offline support and can be read by anyone on the same Wi-Fi. Tailscale fixes both.
