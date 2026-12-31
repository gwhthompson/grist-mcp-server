# Grist MCP Server

[![CI](https://github.com/gwhthompson/grist-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/gwhthompson/grist-mcp-server/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/gwhthompson/grist-mcp-server/graph/badge.svg)](https://codecov.io/gh/gwhthompson/grist-mcp-server)
[![npm](https://img.shields.io/npm/v/grist-mcp-server)](https://www.npmjs.com/package/grist-mcp-server)
[![License](https://img.shields.io/badge/license-Apache--2.0-green.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-purple.svg)](https://modelcontextprotocol.io)

MCP server for Grist: 5 tools for documents, schema and records.

Five tools that let a model discover documents, read a typed schema, query tables or SQL, and change schema, records and pages through one declarative, validated, reversible write. Every write to a document rides Grist's own engine channel as a single undo bundle: dry-run it on a throwaway fork first, revert it in one call afterwards.

**Works with Grist Cloud, and with Grist Core 1.7.16 or newer** (the test gate runs on 1.7.20 and the full suite also passes on 1.7.23; Grist Cloud is checked by hand, and [COMPATIBILITY.md](COMPATIBILITY.md) has the date). Grist Cloud's free personal plan allows 3,000 API calls a month for the whole site (read there on 2026-12-28). [Known limits](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md) says what an apply that reaches that limit leaves. The npm package runs on **Bun ≥ 1.3**; the `.mcpb` bundle and the release binaries need no runtime at all.

## Quick start

### Claude Desktop

1. Download the `.mcpb` for your platform from [Releases](https://github.com/gwhthompson/grist-mcp-server/releases) (macOS arm64/x64, Linux x64, Windows x64).
2. In Claude Desktop, open Settings, then Extensions, and install the file.
3. Enter your Grist API key. To find it in Grist, open Profile Settings, then API. Then enter your Grist URL: `https://docs.getgrist.com` for Grist Cloud, or your own server's address if you host Grist yourself.

### Claude Code

```bash
claude mcp add grist \
  --env GRIST_API_KEY=your_api_key \
  --env GRIST_URL=https://docs.getgrist.com \
  -- bunx grist-mcp-server
```

### Any MCP host (`.mcp.json` / `mcp.json`)

```json
{
  "mcpServers": {
    "grist": {
      "command": "bunx",
      "args": ["grist-mcp-server"],
      "env": {
        "GRIST_API_KEY": "your_api_key",
        "GRIST_URL": "https://docs.getgrist.com"
      }
    }
  }
}
```

Without Bun, point `command` at the release binary for your platform instead (`grist-mcp-server-<version>-<os>-<arch>`, with `.exe` on Windows), with no `args`. On macOS and Linux, make the downloaded file executable first with `chmod +x`. The macOS binaries are signed by UNFETTER LTD and notarised by Apple. macOS asks once before it first starts one that a browser downloaded. Run it once in a terminal and choose Open before you point `command` at it. That first run then stops with a message that `GRIST_API_KEY` must be set, which is expected. Each release, and each `.mcpb`, carries `THIRD_PARTY_NOTICES` with the licences of the packages the binary bundles.

### From source

```bash
git clone https://github.com/gwhthompson/grist-mcp-server.git
cd grist-mcp-server
bun install
GRIST_API_KEY=… GRIST_URL=… bun src/bin.ts     # or: bun run dev (watch)
```

## Configuration

| Variable | Required | Meaning |
|----------|----------|---------|
| `GRIST_API_KEY` | yes | Your Grist API key. To find it in Grist, open Profile Settings, then API. |
| `GRIST_URL` | no | Server origin. Default `https://docs.getgrist.com`, except in the Claude Desktop bundle, which has no default and asks for the address; self-hosted: your URL, including the org subdomain on multi-org hosts. Give it one `https://` or `http://` at the start, no other `//`, and no user name, password, `@`, `?` or `#`: the server does not start on a blank address or one it cannot use. `GRIST_BASE_URL` is accepted as an alias when `GRIST_URL` is not set. |

The key is never returned in a tool result. It is sent to `GRIST_URL`, and to one other place: some servers, Grist Cloud among them, open documents on separate workers, so when `GRIST_URL` answers that it does not open a document, the key is also sent to the worker address it names for that document. That address must be `https://`, or have the same scheme, host and port as `GRIST_URL`. Any other is refused.

## Tools

<!-- TOOLS_TABLE_START -->
| Tool | Purpose |
|------|---------|
| `grist_get_workspaces` | List workspaces with their documents |
| `grist_create_document` | Create new Grist documents or copy existing ones |
| `grist_get_schema` | Typed Python schema view (engine Python + synthesized stubs) |
| `grist_query` | The read primitive: typed table reads, or SQL over the whole document |
| `grist_apply_spec` | The write/validate primitive: declarative spec → bundled applies, engine-validated, reversible |
<!-- TOOLS_TABLE_END -->

Each tool ships its own description, strict input schema and output schema over `tools/list`; the server also sends `instructions` describing how they compose.

## How the tools fit together

1. **`grist_get_workspaces`** finds the `docId` (or a `workspaceId` for `grist_create_document`). When `GRIST_URL` names one org (a team subdomain, a `/o/<org>` path, or a server run with `GRIST_SINGLE_ORG`), it lists only that org. The other tools take any document id. A server that opens documents itself refuses those of other orgs, but when `GRIST_URL` is a team site on a Grist that opens documents on separate workers, as Grist Cloud does, `grist_get_schema` and `grist_apply_spec` can open any document the key's user can.
2. **`grist_get_schema`** returns the Python the data engine compiles for the document plus `.pyi` stubs with `Literal[...]` choices and `Ref` targets. Add `includePages` for page and widget ids (with each widget's columns, sort, filters, chart and link), and `includeColumns` for every column's formatting, conditional rules and other editable settings. When access rules withhold the document's code from the API key's user, that Python is left out and the report says so.
3. **`grist_query`** reads: pass `tableId` for a typed, filtered read of one table (dates as ISO strings, references as row ids, formula errors named), or `sql` for joins and aggregates across the document.
4. **`grist_apply_spec`** writes: an ordered list of operations, applied in one undo bundle. The operations cover tables, columns (types, formatting, conditional cell rules, descriptions, trigger formulas, two-way reverse refs), records, keyed upserts, conditional `update_where` / `delete_where`, table row rules, and pages with grid / card / card_list / form / chart / custom widgets, summary widgets via groupBy, cursor links, per-widget columns, sort, filters, layout and position.
   - `mode:"validate"` runs the same operations on a throwaway fork and returns the operation an apply would refuse and the formula cells the spec would put in error, in tables it does not name too, with Python tracebacks. Nothing touches the document. The caller owns the fork, so it does not check whether they may make the change. In a document with access rules, Grist refuses the fork to anyone whom the rules do not let copy the whole document. With no operations it lists the formula errors the document holds now, on-demand tables left out. An apply reports the formula cells it put in error too.
   - Every apply that commits returns an `undoToken`; `mode:"undo"` reverts the whole spec in one call. A mid-spec failure is rolled back automatically and reported.
   - An `undoToken` is single-use, and only works while its last action is among the document's last 100 and access rules leave the history readable. On a document with a formula that changes by itself, such as `NOW()`, a genuine token can be refused after Grist refused an undo or a rollback.
   - A spec of more than 1,000 writes is refused and rolled back, because Grist can drop older history that an undo needs. A spec of 100 writes or more uses up the last 100 actions, so older tokens stop working. `applied` names only the first action of each step, so an `undoToken` can list more actions than `applied` shows. A write that changes nothing still takes an action number.
   - Each `update_where` is a write of its own. Records in one operation that name the same columns go in one write, or in two when they are new and give a value to a trigger column with `recalcDeps`. On a new table or column, each `description` takes one more write, and so does each `visibleCol`. A column's `recalcWhen` and `recalcDeps` take one more between them, its `rules` two more however many there are, and a `reverseCol` one to three more. A new page takes two or three writes. Twelve `add_table` operations with such settings took 102 writes, so a schema spec of a dozen operations can use up the last 100 actions.
   - An apply that is cancelled or loses its client before it reports is rolled back. A client that only stops waiting leaves the apply running, so read the document before you send the spec again. Split a load that could outlast the client's timeout into several calls.
   - `where` has one shape in `grist_query`, `update_where` and `delete_where`: each column takes a value, or a list of values meaning any of them, and every column named must match. It compares with the value the cell stores, not the text it shows, and never looks inside a list cell; null is the value for an empty one.
   - A write never touches a row the read would not show. It refuses a value the column's type does not store, anything but null on a ChoiceList, RefList or Attachments column, and any filter but `id` on a column of type `Any` or in an on-demand table. For those rows, list them with `grist_query`, then write by row id.
   - `update_where` / `delete_where` take `dryRun:true` to count matches first and refuse to touch more rows than `maxRows`; `delete_where` refuses an empty `where`.
   - Removing a summary widget, or the page that holds it, also removes its summary table, columns added to it included, when no other widget shows it. The undo token restores it.
   - Values a Grist column would silently store as unusable text (a display name into a `Ref`, a digit-less string into `Numeric`, an ISO date that does not exist into a `Date`), or as an error (an array into a column that is not a list), are rejected before the write or rolled back, with the fix in the message.
   - Some ids and types are refused too, because Grist would store them under another id or broken: a leading underscore, a column named `id` or `manualSort`, a new column id that a summary table of the same table already holds, a `reverseCol` id the referenced table already holds, an unknown type, or a `Ref` to a table that does not exist yet. For two tables that reference each other, add both tables first, then each reference column with `add_column`. A label change keeps the column id.
   - Write a date as `"2026-01-31"` and a time as `"2026-01-31T09:30"` or `"2026-01-31T09:30:00Z"`. A time without `Z` or an offset is in the column's time zone, or UTC when its type names none; a column created as `DateTime` gets the document's zone, and `DateTime:Europe/London` names another. A zone needs its exact name in Grist's list, which dates from 2021: Kyiv is `Europe/Kiev`.
   - A change between `Date` and `DateTime` is refused for a user from whom access rules can hide any of the table, because the tool has to read the text in the column to keep it.
   - `add_records` returns the new rows' ids in record order, as `[first, last]` ranges above 1,000 records. A column a record leaves out takes its type default or trigger formula. Records that name different columns are applied shape by shape and load slower, so give every record of a bulk load the same columns. Mixed records that would write a column with no type yet, as in a new document's `Table1`, are refused: give the column a type first.

The server can report success when what is stored, read or restored is wrong. [Known limits](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md) lists the cases, and what an undo does not restore.

### Example: build a small CRM in one call

```json
{
  "docId": "…",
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
    { "op": "add_records", "tableId": "Companies", "records": [{ "Name": "Acme" }] },
    { "op": "create_page", "name": "CRM", "widgets": [
      { "tableId": "Companies" },
      { "tableId": "Contacts", "linkTo": 0, "sort": ["-Value"], "columns": ["Name", "Status", "Value"] },
      { "tableId": "Contacts", "widgetType": "card", "linkTo": 1 },
      { "tableId": "Contacts", "groupBy": ["Status"], "title": "Pipeline" }
    ], "layout": [{ "widget": 0 }, { "columns": [1, 2], "sizes": [2, 1] }, { "widget": 3 }] }
  ]
}
```

The last page is a company list, a contact list filtered by the selected company and sorted by value, a card that follows the selected contact, and a summary of contacts by status. The spec also sets a currency format, a coloured choice and a conditional highlight, all in one reversible call.

## Protocol surface

- Built on the MCP TypeScript SDK v2; the stdio entry serves both the 2025-era handshake (`initialize`) and the 2026-07-28 revision (`server/discover`, per-request envelopes, cache hints for `tools/list`).
- Every tool declares `outputSchema` and returns `structuredContent`, validated before it leaves the server, alongside the same JSON as text.
- Tool annotations are truthful: the three read tools are `readOnlyHint`, `grist_apply_spec` is the one `destructiveHint`.
- Read-only calls honour cancellation, and so does an apply, by rolling back; a validate, an undo and `grist_create_document` run to completion. Closed stdin, SIGINT and SIGTERM do the same to the calls in flight, and the process exits once they have ended. When the client did not receive the outcome of a write, stderr gets what is needed to recover: which operations committed, the rollback's outcome and the `undoToken`, or the error.
- An apply or an undo has no timeout of its own: one that hangs on an unresponsive Grist holds the process open until a second SIGTERM or a SIGKILL. Either of those stops a write part-way, with no rollback. A validate, `grist_get_schema` and a `grist_query` with `sql` have no timeout of their own either. `grist_get_workspaces`, a `grist_query` with `tableId` and `grist_create_document` time out after 30 seconds. After `grist_create_document` times out, the document may exist: check with `grist_get_workspaces` before you retry.
- Input errors come back as `isError` results that name the field and the rule, so the model can self-correct.

## Development

```bash
bun install
bun run gate        # lint + typecheck + schema lints + full test suite (Docker Grist, auto-managed)
bun test tests      # just the tests
bun run build       # compiles to dist/ with tsc, regenerates manifest/README tool tables
bun run compile     # one local binary, build/grist-mcp-server
bun run package     # binaries + .mcpb for all four platforms, in release/
```

Bun 1.3 is enough for all of this except building the macOS arm64 binary, which needs Bun 1.4.1 or newer: older versions write an invalid signature into it.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [COMPATIBILITY.md](COMPATIBILITY.md) for the wire-fact policy and the Grist versions tested.

## Troubleshooting

**Server won't start:** `GRIST_API_KEY` is missing, `GRIST_URL` is blank or is an address the server cannot use (see [Configuration](#configuration)), or the process is not running under Bun. Under Bun, a `.env` file in the folder the server is started from can set the address too: set `BUN_OPTIONS=--env-file=/dev/null` in the server's environment in your MCP client to leave that file unread. Started with `node`, the server exits with a message naming the fix: launch with `bunx grist-mcp-server`, or use the release binary. Started with `npx` where Bun is not installed, it fails before that message, with an error such as `env: bun: No such file or directory`.

**Authentication fails:** check the key in Grist: open Profile Settings, then API.

**Empty workspace list:** `GRIST_URL` must be the origin of the instance that owns the key; on multi-org hosts include the org subdomain.

**Connection errors:** the server must accept WebSocket connections, because the write and schema tools use Grist's engine channel. When a document opens on a separate worker, as on Grist Cloud, the error names the worker's address, and your machine must be able to reach that too. On a self-hosted Grist with several workers, a worker that is not at the scheme, host and port of `GRIST_URL` needs an `https://` address in its `APP_DOC_URL` setting, which is the address Grist names for it.

## Links

- [Grist Documentation](https://support.getgrist.com)
- [Grist Community](https://community.getgrist.com)
- [MCP Protocol](https://modelcontextprotocol.io)
- [Changelog](CHANGELOG.md)
- [Known limits](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md)
- [Report Issues](https://github.com/gwhthompson/grist-mcp-server/issues)
