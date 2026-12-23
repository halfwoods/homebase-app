# Using Homebase on your phone and other devices

Homebase keeps everything on one computer. Your phone, a tablet or another computer opens it in a web browser, and the computer does the serving. There are three ways to set that up. The first two are free.

| | Cost | Away from home | HTTPS: works offline and installs on the Home Screen |
|---|---|---|---|
| [Same Wi-Fi](#same-wi-fi-free) | Free | No | No |
| [Tailscale](#away-from-home-with-tailscale-free) | Free personal plan | Yes | Yes |
| [Your own domain or server](#your-own-domain-or-a-small-server-optional-paid) | A domain (around $10–15 a year), and a server if you want one | Yes | Yes |

Whichever you choose, other devices sign in with a password, and only while Homebase is open and the computer is awake. If the computer is asleep or Homebase is closed, they can't reach it. A phone that has opened Homebase over HTTPS keeps the pages it has seen and can still read them, and any edits made there arrive once it can reach the computer again.

## Same Wi-Fi (free)

A new workspace offers this as you set it up. To do it later:

1. In Homebase, open **Settings** at the bottom of the sidebar.
2. Under **Use Homebase on your phone and other devices**, choose a password of at least 12 characters, type it twice and press **Set password and turn on**.
3. On your phone, scan the QR code, or type one of the addresses shown, such as `http://your-computer.local:41100`.
4. Sign in with the password. There's no email to type.

That's it while you're on the same Wi-Fi. Some things to know:

- **The port stays the same** each time Homebase opens (41100 unless something else was using it), so bookmarks keep working. **Change port** in the same place picks another one from 1024 to 65535.
- **If the computer's firewall is on**, macOS or Windows asks the first time whether Homebase may accept incoming connections. Allow it, or other devices can't reach it.
- **Plain http isn't encrypted.** Anyone else on the same Wi-Fi could read what's sent between your phone and the computer. That's fine on your own home network and not on a café's.
- **Over plain http your phone can't keep Homebase for offline use, and adding it to the Home Screen gives a bookmark, not an app.** Browsers only allow those over HTTPS. Tailscale below gives you HTTPS for free.
- **Turning it off** takes effect straight away: Homebase goes back to answering only this computer. The password stays set for next time, and **Change password** replaces it and signs out every other device. Five wrong passwords in a row pause sign-in for 15 minutes.

## Away from home, with Tailscale (free)

[Tailscale](https://tailscale.com) joins your own devices into a private network that works from anywhere, and its personal plan is free. Nothing is opened to the internet: only devices signed in to your Tailscale account can reach Homebase.

1. In Homebase, open **Settings** and set a password as in steps 1–2 above, so your phone has something to sign in with.
2. In the same place, under **Away from home**, press **Set up away from home…**. It shows what's left to do and ticks off each step as it's done:
   - install Tailscale on this computer and sign in;
   - install Tailscale on your phone and sign in to the same account;
   - press **Turn on**. The first time, Tailscale may ask you to allow HTTPS for your network. Follow the link, allow it, then press **Turn on** again.
3. Scan the code with your phone and sign in. In Safari, **Share › Add to Home Screen** now installs Homebase as an app that works offline. In Chrome on Android, it's in the **⋮** menu.

Some things to know:

- **Your computer's Tailscale name becomes public.** Every HTTPS address goes on a public list of certificates, and this one contains the name, such as `garden-laptop.your-network.ts.net`. Nobody can open Homebase with it, but if the name gives away something private, rename the computer in Tailscale before you turn this on.
- **It's separate from the Wi-Fi switch.** It works even with **Use Homebase on your phone and other devices** turned off, if you'd rather nothing on your Wi-Fi could reach Homebase.
- **It leaves your other Tailscale addresses alone.** If something else on the computer already uses the usual port, Homebase's address ends in `:8443`.
- **On Linux**, Tailscale may first need to let your account change its settings. If so, Homebase shows the command to run once.
- **It stays set up when Homebase closes**, so the address works again next time. Turn it off before you uninstall Homebase, or run `tailscale serve reset` afterwards, which clears every address Tailscale serves from that computer.
- Settings also lists the computer's plain Tailscale address (one starting with `100.`) while sharing is on. That works from anywhere too, but without HTTPS, with the limits above.

If Tailscale is installed somewhere unusual, set `HOMEBASE_TAILSCALE` to the full path of its command. To set the address up by hand, or for a server, run `tailscale serve --bg 41100` with the port Homebase uses.

## Your own domain or a small server (optional, paid)

If you'd like Homebase at an address like `https://notes.example.com`, or running on a computer that's always on, run the Homebase server. It's the same Homebase without the desktop window, set up from environment variables. It needs a password before it will listen beyond its own computer.

Putting it on the public internet means anyone can reach its sign-in page. Use a long password, keep HTTPS on, and consider Tailscale instead if only you need it.

### With Docker

On the computer that will run it:

```bash
git clone https://github.com/halfwoods/homebase-app.git
cd homebase-app
echo 'a long passphrase of your own' > homebase-password.txt
```

Edit `docker-compose.yml` and change `you@example.com` to your email, then:

```bash
docker compose up -d
```

Homebase is now at `http://127.0.0.1:3100` on that computer, and only there. Put HTTPS in front of it with `tailscale serve --bg 3100` (free), or with a reverse proxy and your domain, below. Once it's only reached over HTTPS, set `HOMEBASE_SECURE_COOKIES: "true"` in `docker-compose.yml` and run `docker compose up -d` again.

Your pages live in the `homebase-data` Docker volume. `docker compose down` keeps them; `docker compose down -v` deletes them.

### Without Docker

You need [Node.js 24](https://nodejs.org) and [pnpm](https://pnpm.io).

```bash
git clone https://github.com/halfwoods/homebase-app.git
cd homebase-app
pnpm install
pnpm build
HOMEBASE_DATA=$HOME/homebase-data HOMEBASE_EMAIL=you@example.com HOMEBASE_PASSWORD='a long passphrase' pnpm start
```

To keep it running, use your system's service manager (systemd, launchd) or `pm2`. It stops cleanly on `SIGTERM`, saving anything waiting first.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `HOMEBASE_DATA` | `./data` | Folder for the database and uploaded files. |
| `HOMEBASE_HOST` | `127.0.0.1` | Address to listen on. `0.0.0.0` listens on every network, and needs a password set. The Docker image uses `0.0.0.0` inside the container. |
| `HOMEBASE_PORT` | `3100` | Port to listen on. `PORT` works too. |
| `HOMEBASE_EMAIL` | | The account's email, to sign in with. |
| `HOMEBASE_PASSWORD` | | The account's password, at least 12 characters. Changing it here and restarting changes it. |
| `HOMEBASE_PASSWORD_FILE` | | Reads the password from a file instead, as Docker secrets do. |
| `HOMEBASE_BACKUPS` | `<data>/backups` | Where daily backups go. Put this on another disk if you can. |
| `HOMEBASE_SECURE_COOKIES` | `false` | Set to `true` once Homebase is only reached over HTTPS. |
| `HOMEBASE_WEB` | | Folder of the built web app, if it isn't next to the server. |

To set or change a password from a terminal instead, with the server stopped:

```bash
HOMEBASE_DATA=$HOME/homebase-data node apps/server/dist/password-cli.js you@example.com
```

It asks for the password at a hidden prompt, and signs out every device.

### HTTPS with your own domain

Point your domain at the server, then put a reverse proxy in front of Homebase. [Caddy](https://caddyserver.com) gets and renews the certificate by itself:

```
notes.example.com {
	reverse_proxy 127.0.0.1:3100
}
```

Any proxy works if it passes the `Host` header through unchanged and allows WebSockets, which Homebase uses to save as you type. Homebase checks that changes come from the address it's served at, so a proxy that rewrites `Host` makes every save fail.

### Backups on a server

The server backs itself up once a day, keeping one backup for each of the last 14 days and each of the last 8 weeks, in `HOMEBASE_BACKUPS`. **Back up now** and **Restore** are in Settings, as in the desktop app. From a terminal:

```bash
# Back up now
HOMEBASE_DATA=$HOME/homebase-data node apps/server/dist/backup-cli.js create
# Put the newest backup into a new, empty data folder, to start the server from
HOMEBASE_DATA=$HOME/homebase-data node apps/server/dist/backup-cli.js restore $HOME/homebase-restored
# Write every page as Markdown and every table as CSV, readable without Homebase
HOMEBASE_DATA=$HOME/homebase-data node apps/server/dist/backup-cli.js export $HOME/homebase-export
```

In Docker, run these with `docker compose exec homebase node server/dist/backup-cli.js …`.

A backup on the same disk doesn't survive that disk failing. Copy the backups folder somewhere else now and then, or point `HOMEBASE_BACKUPS` at another disk.
