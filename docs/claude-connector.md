# Connecting Claude to Homebase

Homebase has an MCP server at `/hb/mcp`, so Claude Code and other MCP clients can read, search, create and update your pages and rows. Nothing it offers can delete anything for good, or even move something to the Trash.

It works from clients that can reach Homebase: on the same computer, or on another device that can reach it as described in [the guide to other devices](self-hosting.md). Connectors that run in the cloud, such as a custom connector added on claude.ai, connect from Anthropic's servers rather than from your devices, so they can't reach a Homebase on your computer.

The token can read everything in Homebase, so anything you connect can see all of it.

## Get a token

In Homebase, open **Settings**. Under **Connections**, press **New** next to **Claude connector**, and copy the token. It's only shown once. Revoking it there cuts off whatever is using it straight away.

The Claude connector row says "Not connected yet" until something uses the token, then "Connected" with when it was last used, or "Idle" after 30 days without use. Tokens don't expire, so revoke ones you no longer use.

## Claude Code

Settings shows the command with your token and address already in it, under **Copy command**. On the computer Homebase runs on, it looks like this:

```bash
claude mcp add --transport http --scope user homebase http://127.0.0.1:41100/hb/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

`--scope user` makes it work from every folder. If you change Homebase's port in Settings, remove the connector with `claude mcp remove homebase` and add it again with the new port.

Then ask something like "search my Homebase for the garden plans". Run `/mcp` in Claude Code to check it's connected.

## Claude Desktop

Claude Desktop starts local connectors from a config file. This one is a small bridge, `mcp-remote`, that runs on your computer and needs [Node.js](https://nodejs.org). This route hasn't been tested; the server itself is tested with the official MCP client.

1. Open **Settings › Developer › Edit Config**.
2. Add this inside `mcpServers`, with your token and port:

   ```json
   "homebase": {
     "command": "npx",
     "args": ["-y", "mcp-remote", "http://127.0.0.1:41100/hb/mcp", "--allow-http", "--header", "Authorization: Bearer ${HOMEBASE_TOKEN}"],
     "env": { "HOMEBASE_TOKEN": "YOUR_TOKEN" }
   }
   ```

3. Restart Claude Desktop.

## What it can do

| Tool | What it does |
|---|---|
| `search` | Searches titles, page text and table cells |
| `list_pages` | Lists what's inside a page, or the top level |
| `read_page` | Reads a page or row as Markdown, or a table's columns and views |
| `query_table` | Reads a table's rows, through a saved view if you name one |
| `create_page` | Makes a page, with Markdown text |
| `create_row` | Adds a row, with values written plainly by column name |
| `update_row` | Changes a row's values. Earlier values stay in its history |
| `update_page` | Renames a page, changes its icon, or moves it |
| `append_to_page` | Adds Markdown to the end of a page or row, without touching what's there |
| `add_to_inbox` | Captures a thought, task or link to your inbox |
