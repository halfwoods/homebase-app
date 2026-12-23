# Quick capture and the calendar feed

## Quick capture

Anything captured goes to your inbox: a **Tasks** table with its Status set to Inbox. Homebase makes the table the first time you capture something, if you don't have one. Open its **Inbox** view to go through what arrived.

There are three ways in:

- **In the app:** Cmd+Shift+E (Ctrl+Shift+E on Windows and Linux) from anywhere, the box at the top of Today, or **+ Add to inbox** at the bottom of the sidebar.
- **From an iPhone or iPad:** the Share Sheet shortcut below.
- **From anything else:** `POST /hb/capture` with an `Authorization: Bearer <token>` header and a JSON body with any of `title`, `url` and `text`.

The phone has to be able to reach Homebase, so first set up one of the ways in [the guide to other devices](self-hosting.md). If the computer is asleep or Homebase is closed, the shortcut shows an error and nothing is captured.

### Make the shortcut

1. In Homebase, open **Settings**. Under **Connections**, press **New** next to **Quick capture**, and copy the token. It's only shown once.
2. On the iPhone, open **Shortcuts** and press **+**. Name the shortcut **Add to Homebase**.
3. Press **ⓘ**, turn on **Show in Share Sheet**, and press **Done**.
4. Where it says what the shortcut receives, choose **URLs**, **Text** and **Safari web pages**. For "If there's no input", choose **Ask For Text**.
5. Add the action **Get Contents of URL**, and set:
   - URL: the address your phone opens Homebase at, followed by `/hb/capture`. With Tailscale, that's the address under **Away from home** in Settings.
   - Method: **POST**
   - Headers: one called `Authorization`, with the value `Bearer `, a space, then your token
   - Request Body: **JSON**, with one text field called `text`, set to **Shortcut Input**
6. Add **Show Notification** with the text `Added to Homebase`, so you can see it worked.
7. Try it: in Safari, press **Share**, then **Add to Homebase**.

The token can only add to the inbox. If you lose the phone, revoke it in Settings and it stops working straight away.

## Calendar feed

The calendar feed shows everything with a due date that isn't done. It's read-only.

1. In **Settings**, under **Connections**, press **New** next to **Calendar feed**, and copy the address. It's only shown once.
2. On a Mac, in Calendar, choose **File › New Calendar Subscription** and paste it. On an iPhone, go to **Settings › Apps › Calendar › Calendar Accounts › Add Account › Other › Add Subscribed Calendar**.
3. Set it to refresh every hour.

The address uses whichever address you made it on. One made in the desktop app's window starts with `http://127.0.0.1`, which only works on that computer. For a phone, make it while you're using Homebase at an address the phone can reach.

Anyone with the address can read those titles and dates, so treat it like a password, and revoke it in Settings if it gets out.
