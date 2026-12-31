# Grist MCP Server

[![npm](https://img.shields.io/npm/v/grist-mcp-server)](https://www.npmjs.com/package/grist-mcp-server)
[![CI](https://github.com/gwhthompson/grist-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/gwhthompson/grist-mcp-server/actions/workflows/ci.yml)
[![Licence](https://img.shields.io/badge/licence-Apache--2.0-green.svg)](LICENSE)

MCP server for Grist: read your documents, and make changes that you can test first and undo.

[Grist](https://www.getgrist.com) is a relational spreadsheet. [MCP](https://modelcontextprotocol.io), the Model Context Protocol, is how AI clients such as Claude Desktop and Claude Code use outside tools. With this server, your client can find, create and copy Grist documents, read their tables or query them with SQL, and change their tables, columns, records and pages. The server runs on your own computer, and your client starts it.

Every change to an existing document goes through one tool, which takes a list of operations:

- **Test it first.** The list runs on a throwaway copy of the document. You learn which operation would fail and which formulas would break, and the document itself is not touched.
- **All of it or none of it.** If an operation fails, the server takes back the ones before it.
- **Undo it afterwards.** One call takes the whole list back.

These protections have gaps. [Known limits](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md) lists the cases where the server reports success but what is stored, read or restored is wrong, and what an undo does not restore. Read it before you rely on this server for data that matters.

**Upgrading from 2.x:** the tools have changed, and the server now needs Node.js 22.12 or newer. If your client runs `npx -y grist-mcp-server`, it gets 3.1.0 at its next start when its Node.js is 22.12 or newer. On an older Node.js, that command goes on starting 2.0.34 and shows no message. To stay on 2.x whichever Node.js you have, use `npx -y grist-mcp-server@2`. Do so if you need webhooks, an older Node.js or a Grist Core 1.7 release older than 1.7.16. The changelog lists [every breaking change and what to do about it](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/CHANGELOG.md#breaking-changes).

## What you need

- Grist Cloud, or Grist Core 1.7.16 or newer ([versions tested](COMPATIBILITY.md))
- An MCP client that can start a program on your computer ([protocol versions](COMPATIBILITY.md#mcp-clients))
- A Grist API key: in Grist, open Profile Settings, then API
- [Node.js](https://nodejs.org) 22.12 or newer, or [Bun](https://bun.com/docs/installation) 1.3 or newer. The Claude Desktop bundle and the release binaries need neither

Grist Cloud's free personal plan allows 3,000 API calls a month for the whole site. An apply that reaches the limit part-way [can stay part-applied](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md#grist-cloud).

## Install

### Claude Desktop

1. Download the `.mcpb` file for your computer from [Releases](https://github.com/gwhthompson/grist-mcp-server/releases):

   | Computer | File name ends in |
   |---|---|
   | Mac with Apple silicon | `darwin-arm64.mcpb` |
   | Mac with an Intel processor | `darwin-x64.mcpb` |
   | Windows x64 | `windows-x64.mcpb` |
   | Linux x64 | `linux-x64.mcpb` |

   On a Mac, open **About This Mac** from the Apple menu: Apple silicon shows **Chip**, and Intel shows **Processor**.

2. In Claude Desktop, open **Settings > Desktop app** and select **Manage** next to **Extensions**. In the older layout, open **Settings > Extensions**.
3. Select **Advanced settings**, then **Install Extension…**, and choose the file.
4. Enter your Grist API key and your Grist URL. The URL is `https://docs.getgrist.com` for Grist Cloud, or your own server's address if you host Grist yourself.

Claude Desktop does not update the bundle for you. To move to a new version, download and install its file.

### Claude Code

```bash
claude mcp add grist \
  --env GRIST_API_KEY=your_api_key \
  --env GRIST_URL=https://docs.getgrist.com \
  -- npx -y grist-mcp-server@latest
```

This adds the server to the current project only. Add `--scope user` after `grist` to have it in all your projects. To check that it connects, run `claude mcp list`.

### Other MCP clients

Many clients take this form, in a file such as `.mcp.json`:

```json
{
  "mcpServers": {
    "grist": {
      "command": "npx",
      "args": ["-y", "grist-mcp-server@latest"],
      "env": {
        "GRIST_API_KEY": "your_api_key",
        "GRIST_URL": "https://docs.getgrist.com"
      }
    }
  }
}
```

Do not commit a file that holds your key. In a shared `.mcp.json`, Claude Code can take the key from your environment: write `"${GRIST_API_KEY}"` as its value.

VS Code's own file, `.vscode/mcp.json`, names the outer object `servers`, not `mcpServers`.

If you have Bun, and no Node.js 22.12 or newer, use `bunx --bun grist-mcp-server` in place of `npx -y grist-mcp-server@latest`. Without `--bun`, `bunx` uses Node.js when there is one.

### Without Node.js or Bun

Each [release](https://github.com/gwhthompson/grist-mcp-server/releases) has a binary for the same four systems, named `grist-mcp-server-<version>-<os>-<arch>`, with `.exe` on Windows.

1. Download the binary for your computer.
2. On macOS and Linux, make it executable with `chmod +x`.
3. On macOS, run it once in a terminal before your client starts it. macOS asks for your approval the first time you start a file that a browser downloaded. Approve it. When the server runs, it stops with a message that `GRIST_API_KEY` must be set, which is expected. The macOS binaries are signed by UNFETTER LTD and notarised by Apple.
4. In your client's configuration, give the path of the binary as `command` and leave out `args`.

## Try it

Ask your client:

```text
List my Grist workspaces and the documents in them.
```

A list of your workspaces shows that the key and the address work. Then ask for a change, and for a test of it first:

```text
In my Sales document, add a Status column to Contacts with the choices Lead and Active.
Test the change first, and apply it only if the test passes.
```

To take the change back, ask your client to undo it in the same conversation, because the undo needs the token that the change returned.

## Tools

<!-- TOOLS_TABLE_START -->
| Tool | Purpose |
|------|---------|
| `grist_get_workspaces` | List workspaces with their documents |
| `grist_create_document` | Create a blank document, or copy an existing one |
| `grist_get_schema` | Read a document's tables, columns, types and formulas, and its pages if asked |
| `grist_query` | Read rows from one table, or run one SQL SELECT over the whole document |
| `grist_apply_spec` | Change tables, columns, records and pages with a list of operations that can be tested first and undone |
<!-- TOOLS_TABLE_END -->

- **`grist_get_workspaces`** gives the document ids that the other tools take, and the workspace ids that `grist_create_document` takes.
- **`grist_get_schema`** returns the Python that Grist compiles for the document, with type stubs that list each column's choices and references. `includePages` adds page and widget ids, with each widget's columns, sort, filters, chart and link. `includeColumns` adds every column's formatting, conditional rules and other settings you can edit. When access rules keep the document's code from the key's user, the Python is left out and the report says so.
- **`grist_query`** with `tableId` reads one table, with filters. Dates come back as ISO strings, references as row ids, and formula errors by name. With `sql` it joins and totals across tables. `sql` needs full read access to the document.

No tool deletes a document.

## Changing a document

`grist_apply_spec` takes a spec, which is an ordered list of operations. They cover:

- **Tables and columns:** types, formatting, conditional styles for cells and rows, descriptions, trigger formulas and two-way references
- **Records:** add, update, remove, update or add by key (upsert), and update or delete by filter
- **Pages:** grid, card, card list, form, chart, custom and summary widgets, with their links, columns, sort, filters, layout and position

### Test, apply and undo

- **Test** with `mode: "validate"`. The report gives the operation that an apply would refuse. It also gives the formula cells that the spec would put in error, with Python tracebacks, including cells in tables that the spec does not name. With no operations, it lists the formula errors that the document holds now, except in on-demand tables, which Grist keeps out of its formula engine.
- **A pass does not mean that you may make the change**, because the test copy belongs to you. In a document with access rules, Grist refuses the copy to anyone whom the rules do not let copy the whole document.
- **Apply** is the default mode. Its report lists the formula cells that the spec put in error and, if the document changed, gives an `undoToken`.
- **Undo** with `mode: "undo"` and that token. A token works once, and only while its last action is among the document's last 100 and access rules let you read the history. An undo also overwrites later edits to the cells it restores.
- **Count before you update or delete by filter.** `update_where` and `delete_where` with `dryRun: true` count the matching rows and write nothing. Both refuse a filter that matches more rows than `maxRows`, which is 1,000 unless you change it, and so does a dry run.
- **After a client timeout, read the document before you send the spec again**, because the apply can still be running. An apply that is cancelled, or that loses its client, is rolled back. Split a load that could outlast your client's timeout into several calls.

[Rules for a spec](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md#rules-for-a-spec) says what the server refuses, how to write dates and filters, and how a large spec uses up the document's history.

### Example: a small CRM in one call

Your client writes the spec. This one makes two linked tables, their records and a page:

```json
{
  "docId": "YOUR_DOC_ID",
  "operations": [
    { "op": "add_table", "tableId": "Companies", "columns": [{ "colId": "Name", "type": "Text" }] },
    { "op": "add_table", "tableId": "Contacts", "columns": [
      { "colId": "Name", "type": "Text" },
      { "colId": "Company", "type": "Ref:Companies", "visibleCol": "Name" },
      { "colId": "Status", "type": "Choice", "choices": ["Lead", "Active"],
        "widgetOptions": { "choiceOptions": { "Active": { "fillColor": "#B1FFE2" } } } },
      { "colId": "Value", "type": "Numeric", "widgetOptions": { "numMode": "currency", "currency": "GBP" },
        "rules": [{ "formula": "$Value > 10000", "style": { "fontBold": true, "fillColor": "#FFE7B1" } }] }
    ] },
    { "op": "add_records", "tableId": "Companies", "records": [{ "Name": "Acme" }, { "Name": "Globex" }] },
    { "op": "add_records", "tableId": "Contacts", "records": [
      { "Name": "Purchasing", "Company": 1, "Status": "Active", "Value": 24000 },
      { "Name": "Facilities", "Company": 1, "Status": "Lead", "Value": 8500 },
      { "Name": "Marketing", "Company": 1, "Status": "Lead", "Value": 3200 },
      { "Name": "Head office", "Company": 2, "Status": "Active", "Value": 12500 }
    ] },
    { "op": "create_page", "name": "CRM", "widgets": [
      { "tableId": "Companies" },
      { "tableId": "Contacts", "linkTo": 0, "sort": ["-Value"], "columns": ["Name", "Status", "Value"] },
      { "tableId": "Contacts", "widgetType": "card", "linkTo": 1 },
      { "tableId": "Contacts", "groupBy": ["Status"], "title": "Pipeline" }
    ], "layout": [{ "widget": 0 }, { "columns": [1, 2], "sizes": [2, 1] }, { "widget": 3 }] }
  ]
}
```

The spec adds two companies, and four contacts that name their company by row id: Acme is row 1 and Globex is row 2. It also sets a currency format, a coloured choice and a highlight for contacts worth more than 10,000.

The page holds a list of companies, a list of the selected company's contacts sorted by value, a card for the selected contact, and a summary of contacts by status.

![A Grist page with a list of companies, the selected company's contacts sorted by value, a card for the selected contact, and a summary of contacts by status.](https://raw.githubusercontent.com/gwhthompson/grist-mcp-server/v3.1.0/docs/crm-page.png)

## Configuration

| Variable | Required | Meaning |
|----------|----------|---------|
| `GRIST_API_KEY` | yes | Your Grist API key |
| `GRIST_URL` | no | The address of your Grist. The default is `https://docs.getgrist.com`, except in the Claude Desktop bundle, which has no default and asks for it. If your server gives each organisation its own subdomain, include yours. |

`GRIST_URL` takes one `https://` or `http://` at the start and no other `//`. Leave out any `@`, `?` or `#`. A user name and password are dropped. The server does not start on a blank address, on one with `?` or `#`, or on any other it cannot use. `GRIST_BASE_URL` is read when `GRIST_URL` is not set.

## Access and your API key

**What the server can change.** Treat a key with write access as editor access in Grist, because the server acts as the key's user. It has no read-only mode. To limit it, use the key of a Grist user who has only the access you want to give. Clients can tell the tools apart: the three that read are marked `readOnlyHint`, and `grist_apply_spec` is marked `destructiveHint`.

**Which documents it can reach.** When `GRIST_URL` names one organisation (a team subdomain, a `/o/<org>` path, or a server run with `GRIST_SINGLE_ORG`), `grist_get_workspaces` lists only that organisation's workspaces. This does not confine the other tools, which take any document id. A Grist server that opens documents itself refuses those of other organisations. Where separate workers open documents, as on Grist Cloud, `grist_get_schema` and `grist_apply_spec` can open any document that the key's user can.

**Where the key goes.** It is never returned in a tool result. It is sent to `GRIST_URL` and to one other place: when `GRIST_URL` answers that a separate worker opens the document, the key also goes to the address it names for that worker. That address must use `https://`, or have the scheme, host and port of `GRIST_URL`. Any other is refused.

**What can mislead the model.** Text in a document can lead it to do something that you did not ask for. [SECURITY.md](SECURITY.md) says how to limit that, and how to report a security problem.

## Troubleshooting

**The server does not start.** Look for one of these causes:

- Node.js is not installed, or your client cannot find it. The message is then one such as `spawn npx ENOENT` or `env: node: No such file or directory`. If Node.js is installed, give the full path of `npx` as `command`, and set `PATH` in the server's environment too, because `npx` itself looks for `node`. `PATH` must include the folder `npx` is in and the system folders, such as `/usr/bin:/bin`.
- Node.js is older than 22.12. The message then names the version you have. Some older versions, such as 18.19 and 20.9, stop with `SyntaxError: Unexpected token 'with'` instead. Install Node.js 22.12 or newer.
- `GRIST_API_KEY` is missing, or `GRIST_URL` is blank or [not an address the server can use](#configuration).
- The server runs on Bun, and the folder it starts in holds a `.env` file, which Bun can load. The server refuses to start when that file could send your key to a server or proxy that your client did not set. To leave the file unread, set `BUN_OPTIONS` to `--env-file=/dev/null` in the server's environment in your client. Node.js, the bundles and the binaries do not read the file.

**Your client shows 11 tools, not five.** It is running version 2. In Claude Desktop, download and install the new bundle. In another client, use `grist-mcp-server@latest` in the command, and install Node.js 22.12 or newer if yours is older. When the command names no version, `npx` installs the newest version that your Node.js can run.

**Grist refuses the key.** Check it in Grist: open Profile Settings, then API.

**The workspace list is empty.** `GRIST_URL` must be the address of the Grist that issued the key, with your organisation's subdomain if it uses them.

**The connection fails.** `grist_get_schema` and `grist_apply_spec` need a WebSocket connection to Grist. When a separate worker opens the document, as on Grist Cloud, your computer must also reach the worker's address, which the error names. If you host Grist with several workers, each worker needs an `https://` address in its `APP_DOC_URL` setting, unless it is at the scheme, host and port of `GRIST_URL`. On Node.js, the server cannot reach a Grist on a port that Node's `fetch` blocks, such as 6000, 6666 or 10080, and the error from `grist_get_workspaces` then says `bad port`. Started with `bunx --bun grist-mcp-server`, or from a bundle, it can.

**You reach Grist through a proxy.** Start the server with `npx` on Node.js, and set `NODE_USE_ENV_PROXY=1` beside `HTTP_PROXY` and `HTTPS_PROXY` in the server's environment. The proxy's address must start with `http://` or `https://`. This needs Node.js 22.21 or newer in version 22, or version 24 or newer. With an `http://` Grist address, Node.js 26 sends the WebSocket request to the proxy as an ordinary request. The proxy must then pass WebSocket upgrades. On Bun, and in the bundles and binaries, `grist_get_schema` and `grist_apply_spec` do not go through the proxy.

## Help and contributing

- [Report a problem or ask a question](https://github.com/gwhthompson/grist-mcp-server/issues)
- [CONTRIBUTING.md](CONTRIBUTING.md): how to run the server from source, test a change and build the binaries
- [CHANGELOG.md](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/CHANGELOG.md): what changed in each version
- [Grist documentation](https://support.getgrist.com) and [Grist community](https://community.getgrist.com)

## Licence

[Apache-2.0](LICENSE). Copyright 2025-2026 George Thompson. [NOTICE](NOTICE) credits the code derived from grist-core. Each release and each `.mcpb` carries `THIRD_PARTY_NOTICES`, with the licences of the packages that the binary bundles.

An independent project, not affiliated with or endorsed by Grist Labs.
