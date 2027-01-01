# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.0] - 2027-01-01

This is the first 3.x release, and it replaces the server that 2.0.34 ships. It has five tools, and writes that can be tested first, applied as one unit and taken back. Version 3.0.0 was never published, so this entry covers the breaking changes since 2.0.34.

Stay on 2.0.34 if you need webhooks, a Node.js older than 22.12 or a Grist Core 1.7 release older than 1.7.16. A client that starts the server with `npx -y grist-mcp-server` gets 3.1.0 at its next start when its Node.js is 22.12 or newer. On an older Node.js, that command goes on starting 2.0.34 and shows no message. To stay on 2.x whichever Node.js you have, name the version in the command: `npx -y grist-mcp-server@2`.

### Requirements

- Grist Cloud, or Grist Core 1.7.16 or newer
- Node.js 22.12 or newer, or Bun 1.3 or newer, for the npm package
- A WebSocket connection to Grist, because `grist_get_schema` and `grist_apply_spec` use one
- A connection to the worker that Grist names for a document, on Grist Cloud and other servers that open documents on separate workers

The release binaries and the `.mcpb` bundles need no runtime.

### Breaking changes

#### Starting the server

- **The npm package needs Node.js 22.12 or newer.** 2.x took Node.js 18. The command to use is `npx -y grist-mcp-server@latest`. Without a tag or a version, `npx` installs 3.1.0 on Node.js 22.12 or newer. On Node.js 18 to 22.11 it installs 2.0.34, and no message says so. With `@latest`, `npx` installs 3.1.0 whichever Node.js you have. On Node.js 20 or older, the server then stops with a message that names the version to install. Some of those versions, such as 18.19 and 20.9, stop with a syntax error instead. The package also runs on Bun, with `bunx --bun grist-mcp-server`.
- **A proxy needs one more setting.** 2.x used `HTTP_PROXY` and `HTTPS_PROXY` by itself. On Node.js, also set `NODE_USE_ENV_PROXY=1`, which needs Node.js 22.21 or newer in version 22, or version 24 or newer. The proxy's address must start with `http://` or `https://`. On Bun, and in the bundles and binaries, `grist_get_schema` and `grist_apply_spec` do not go through a proxy.
- **On Node.js, a few ports cannot be used**, such as 6000, 6666 and 10080, which 2.x could reach. The server can reach them when you start it with `bunx --bun grist-mcp-server`, or from a bundle or a binary.
- **There is one `.mcpb` per platform.** Download the one for your system: macOS on Apple silicon or Intel, Linux x64 or Windows x64.
- **The bundle has no default address.** In 2.x the setting `grist_base_url` defaulted to `https://docs.getgrist.com`. It keeps its name, but you must now enter the address, and the bundle does not start until you do. For Grist Cloud, enter `https://docs.getgrist.com`. The bundle passes the address to the server as `GRIST_URL`.
- **`GRIST_URL` is the name of the address setting.** `GRIST_BASE_URL` still works. When both are set, `GRIST_URL` wins.
- **A blank address, or one with no `https://` or `http://`, stops the server.** In 2.x a blank address meant Grist Cloud. To use Grist Cloud, set `GRIST_URL` to `https://docs.getgrist.com`, or remove both `GRIST_URL` and `GRIST_BASE_URL`. An address with a `?` or a `#` is refused too. The message says what the address must be.
- **All other settings are gone and do nothing.** These are `DEBUG_MCP_PARAMS`, `NODE_ENV` and every variable that starts with `GRIST_MCP_`. The bundle's "Debug Mode" and "Performance Metrics" options are gone too.
- **An address that redirects is refused.** 2.x could answer with an empty list of workspaces. The message now names the address to use.
- **An address that names one organisation lists only that organisation's workspaces.** 2.x listed every workspace you have.
- **On Bun, a `.env` file in the folder the server starts in can stop it.** See "Security" below.
- **The server runs over stdio only.** The Cloudflare Worker is removed. It served MCP over HTTP from the source on `master`, and was never in a release.
- **The package no longer exports `createGristMcpServer`** or its types and id helpers. It exports `createServer`.

#### Tools

Tool results are always JSON, so `response_format` is gone from every tool. The tool list now carries each tool's complete input and output schema. It is about 85 KB, where 2.x sent about 7 KB.

| 2.x tool | 3.x tool | What to change |
|---|---|---|
| `grist_get_workspaces` | `grist_get_workspaces` | `name_contains` is `nameContains` and `detail_level` is `detailLevel`. |
| `grist_get_documents` | `grist_get_workspaces` | Each workspace lists its documents as `docId` and `name`. A document's access, URL and timestamps are no longer returned. Documents cannot be found by `docId` or searched by name. `workspaceId` is gone, so find the workspace with `nameContains`. |
| `grist_get_tables` | `grist_get_schema` | Give `tables` a list of table ids. `includeColumns` and `includePages` replace `detail_level`. |
| `grist_query_sql` | `grist_query` with `sql` | `parameters` is `sqlArgs`. Write `LIMIT` and `OFFSET` in the statement. |
| `grist_get_records` | `grist_query` with `tableId` | `filters` is `where`. |
| `grist_manage_records` | `grist_apply_spec` | See "Operations" below. |
| `grist_manage_schema` | `grist_apply_spec` | See "Operations" below. |
| `grist_manage_pages` | `grist_apply_spec` | See "Operations" below. |
| `grist_create_document` | `grist_create_document` | Only `response_format` is gone. |
| `grist_manage_webhooks` | None | Manage webhooks in Grist. |
| `grist_help` | None | Each tool carries its own documentation. |

#### Operations

Each operation in a spec is named by `op`, where 2.x used `action`.

| 2.x action | 3.x operation | Fields that change |
|---|---|---|
| `add` | `add_records` | None |
| `update` | `update_records` | `records` is `updates` |
| `delete` with `rowIds` | `remove_records` | None |
| `delete` with `filters` | `delete_where` | `filters` is `where` |
| `upsert` | `upsert_records` | `fields` is required. `add: false` is `onMissing: "skip"` and `update: false` is `onMatch: "skip"`. `allowEmptyRequire` is gone |
| `create_table` | `add_table` | `name` is `tableId`, and at least one column is required |
| `rename_table`, `rename_column`, `remove_column` | The same names | None |
| `delete_table` | `remove_table` | None |
| `update_table` | `set_row_rules` | `rowRules` is `rules` |
| `add_column` | `add_column` | See the column settings below |
| `modify_column` | `modify_column` | `updates` is `changes`. See the column settings below |
| `create_summary` | `create_page` or `set_page` | A widget has `tableId` and `groupBy`, in place of `sourceTable` and `groupByColumns`. `keepPage` is gone |
| `create_page` | `create_page` | The nested `layout` is a list of `widgets` and a `layout` of rows. See the widget settings below |
| `rename_page` | `set_page` | `page` is `viewRef` and `newName` is `name` |
| `reorder_pages` | `set_page` for each page | `order` is `position`, counted from 0 |
| `configure_widget` | `set_page` | `page` is `viewRef`, `widget` is `sectionRef` and `sortBy` is `sort` |
| `link_widgets` | `set_page` | `viewId` is `viewRef`. The target widget has `linkTo`, and `linkVia` for the column, in place of `links` |
| `set_layout` | `set_page` | `page` is `viewRef` and `section` is `sectionRef`. The nested `layout` changes as in `create_page`. Leave a widget out of `widgets` in place of `remove` |
| `get_layout` | `grist_get_schema` | Set `includePages` for each page's widgets. It does not give their arrangement, which is `layoutSpec` in `_grist_Views`: read it with `grist_query` and `sql` |
| `delete_page` | `remove_page` | `page` is `viewRef`. `deleteData` is gone, so remove the tables with `remove_table` |

`viewRef` and `sectionRef` are numbers, not titles. `grist_get_schema` with `includePages` gives them.

**`set_page` removes every widget that you leave out of `widgets`.** In 2.x you could sort or link one widget by naming it alone. Now read the page with `grist_get_schema` and `includePages`, change the widget you want, and send the whole list back.

Column settings change as follows:

- A reference column has the type `Ref:People` or `RefList:People`, and `refTable` is gone.
- `visibleCol` takes a column name, not a number.
- A `formula` with no `isFormula` makes a formula column. In 2.x it made a data column with a trigger formula, which now needs `isFormula: false`. A column that already has a trigger formula keeps it as one.
- These settings go in `widgetOptions`: `widget`, `wrap`, `height`, `choiceOptions`, the number, currency, date and time formats, and the colours, fonts and `alignment` from `style`.
- Conditional styles go in `rules`, in place of `rulesOptions` in `style`.
- `choices` stays where it was.
- `untieColIdFromLabel` is gone.

Widget settings change as follows:

- `table` is `tableId` and `widget` is `widgetType`.
- `chartType` and `chart_options` are `type` and `options` in `chart`. `errorBars` is `"symmetric"` or `"separate"`, not true or false.
- A chart takes its axes from `columns`, in place of `x_axis` and `y_axis`.
- `weight` is `size` for a row that holds one widget, and `sizes` for the widgets side by side in a row. A row of several widgets takes no `size`. To make it taller, give the other rows a `size` below 1.

These have no replacement: a summary table with no widget, a conditional style for one widget only, a layout nested deeper than rows and columns, a `matched_by` link and a `breakdown_of` link.

#### Writing

- **A failed operation takes back the whole call.** 2.x kept the operations before the failure.
- **An upsert that matches several rows updates none of them.** 2.x updated the first. Set `onMany` to `"first"` or `"all"` to update them.
- **A choice that the column does not list, and a reference to a row that does not exist, are stored with no warning.** 2.x refused both.
- **Deleting by filter deletes every matching row.** 2.x deleted the first 500 and reported success. A filter that matches more than 1,000 rows is refused until you raise `maxRows`.
- **Deleting a row that does not exist succeeds.** 2.x refused it.
- **Text that Grist can read as a number is stored as that number**, such as `"$5"` in a `Numeric` column. 2.x refused all text there. Text that Grist cannot read is refused.
- **Creating a table whose id is taken is refused.** 2.x created a second table under another id, such as `Orders2`.
- **A new label keeps the column id.** 2.x renamed the id to match.
- **A new type converts the values that the cells show.** A choice list of VIP and New becomes the text `VIP, New`, where 2.x stored `('VIP', 'New')`.
- **SQL reads a column correctly once its type has changed**, and so it does in the summary tables that group by it. After a change such as text to a number, 2.x left cells that made `SUM` give 0 and filters find nothing. A column that 2.x changed stays that way until you repair it. The known limits say [how to repair it, and which values SQL still cannot read](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md#a-zero-total-or-a-filter-that-finds-nothing).
- **A `DateTime` column with no time zone gets the document's.** 2.x stored it with none.
- **The report of a write has new fields.** `applied` lists the operations, where 2.x used `results`. After a failure, `failedOpIndex` and `reverted` say what failed and whether the rest was taken back, in place of `partialFailure`.
- **An operation can be refused because of its id or type**, where Grist would store something else. Examples are an id that starts with an underscore, a column called `id`, and a `Ref` to a table that does not exist yet.
- **A `ChoiceList` column that a summary table groups by cannot become `Any`**, because Grist can then refuse every write to the document. Leave it a `ChoiceList`, or make it `Text` if it is not a formula column.

#### Reading

- `grist_query` returns rows in `records`, where 2.x used `items`. SQL rows are plain objects with no `fields` level.
- `grist_query` returns no `total`. `hasMore` and `nextOffset` say whether there is more to read.
- A cell in error holds an object such as `{"error": "ZeroDivisionError"}`, where 2.x gave null and a separate `_errors`.
- SQL with no `LIMIT` returns up to 1,000 rows, where 2.x returned 100. Replies are no longer cut at 25,000 characters.
- SQL can end in a semicolon, which 2.x refused. A comment after that semicolon is refused.

### Security

- The npm package is packed from an allowlist: `dist`, `README.md`, `CHANGELOG.md`, `LICENSE` and `NOTICE`. Version 2.0.33 shipped a `.env` file and is no longer on npm. See [2.0.34](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/CHANGELOG.md#2034---2026-11-12).
- The API key is sent to `GRIST_URL`, and to the worker that `GRIST_URL` names for a document. A worker address must use `https://`, or have the scheme, host and port of `GRIST_URL`.
- On Bun, the server can load a `.env` file from the folder it starts in. The npm package refuses to start when such a file could send your key to a server or proxy that your client did not set. To leave the file unread, set `BUN_OPTIONS` to `--env-file=/dev/null` in the server's environment in your client. Node.js, the binaries and the bundles never read the file.

### Added

- **A test before the write.** `mode: "validate"` runs the same operations on a throwaway copy of the document. It returns the operation that would fail, and the formulas that would break, with Python tracebacks. A pass does not mean that you may make the change: a viewer of a document with no access rules passes. In a document with access rules, Grist refuses anyone whom the rules do not let copy the whole document, with "Insufficient access to document to copy it entirely".
- **An undo for every spec.** An apply that changes the document returns an `undoToken`, and `mode: "undo"` takes the whole spec back. A token works once, and only while its last action is among the document's last 100.
- **Rollback of an interrupted write.** An apply that fails, is cancelled or loses its client is taken back. If your client stops waiting without cancelling the call or disconnecting, the apply still runs, so read the document before you send the spec again. Split a load that could outlast your client's timeout into several calls.
- **Formula errors in the report of an apply**, in every table that the change reaches.
- **`update_where` and `delete_where`**, with `dryRun` to count the matching rows and `maxRows` to cap them.
- **More column settings:** a description, trigger formulas (`recalcWhen` and `recalcDeps`) and two-way references (`reverseCol`).
- **More page settings:** custom widgets by URL, and filters by value, by range or by relative date.
- **A typed schema.** `grist_get_schema` returns the document's Python and stubs that list each column's choices and references. With `includeColumns` and `includePages` it returns settings in the form that `modify_column` and `set_page` take.
- **A binary for each platform**, for a computer that has neither Node.js nor Bun. The macOS binaries are signed by UNFETTER LTD and notarised by Apple.

### Known limits

In some cases the server reports success, but what is stored, read or restored is wrong. Read [the known limits of 3.1.0](https://github.com/gwhthompson/grist-mcp-server/blob/v3.1.0/LIMITS.md) before you change column types, use SQL or rely on an undo.

## [2.0.34] - 2026-11-12

### Security

- The npm package is now packed from an allowlist (the `files` field in package.json).
- Version 2.0.33 shipped a `.env` file and MCP registry token files. Upgrade to 2.0.34.
- The Grist API key in that `.env` file has been rotated, and the GitHub token in the token files is no longer valid.
- Version 2.0.34 runs the same code as 2.0.32.

## [2.0.0] - 2025-12-17

Major release consolidating tools for better usability.

### Changed

- Consolidated 22 tools into 11 focused tools
- `grist_manage_records` replaces separate add/update/delete/upsert tools
- `grist_manage_schema` replaces separate table/column management tools
- Improved error messages and validation

### Added

- `visible_fields` and `link_widgets` operations
- MCP compliance improvements

## [1.0.0] - 2025-11-27

Initial public release.

### Features

- 22 tools for Grist document, table, record, page, and webhook management
- SQL query support with JOINs and aggregations
- Summary table creation for analytics
- Conditional formatting rules
- Widget configuration and page building
- Progressive disclosure pattern for efficient context usage
- Comprehensive `grist_help` tool for on-demand documentation
