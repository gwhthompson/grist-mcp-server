# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.0] - 2026-09-04

The first 3.x release. 3.0.0 was built but never published, so this release carries every breaking
change since 2.0.34 — read **Breaking (since 2.x)** below before upgrading.

The document-design release: everything a sophisticated Grist document needs beyond tables and records, each capability probed live on Grist 1.7.17 and verified in the rendered UI.

### Breaking (since 2.x)

- **Runtime is Bun ≥ 1.3.** The npm package runs with `bunx grist-mcp-server`; launching it under Node exits with an explanation. Claude Desktop users need no runtime at all: each release ships a self-contained binary and a `.mcpb` per platform (macOS arm64/x64, Linux x64, Windows x64).
- **Five tools replace the eleven of 2.x:** `grist_get_workspaces`, `grist_create_document`, `grist_get_schema`, `grist_query` and `grist_apply_spec`. Records, schema, pages and SQL are all reached through the last two; `grist_help` is gone because each tool now carries its own documentation and schema.
- **Webhooks are gone.** `grist_manage_webhooks` (list / create / update / delete / clear_queue), its `isReadyColumn` and `eventTypes` surface and its usage reporting have no 3.x replacement. Manage webhooks in the Grist UI, or stay on 2.0.34.
- **`grist_get_documents` is gone.** `grist_get_workspaces` lists each workspace's documents as `{docId, name}`; per-document `access`, `url`, `isPinned`, `public` and timestamps are no longer returned, and there is no lookup by docId.
- **`response_format` (`json` / `markdown` / `concise`) is gone** from every tool. Results are always JSON, published as `structuredContent` and as the same JSON in text.
- **Table-level `detail_level` (`names` / `columns` / `full_schema`) is gone.** `grist_get_schema` takes the booleans `includeColumns` and `includePages` instead. The workspace-level setting on `grist_get_workspaces` remains, renamed `detailLevel` (next bullet).
- **`grist_get_workspaces` parameters are camelCase:** `name_contains` is now `nameContains` and `detail_level` is now `detailLevel`, matching every other input key on the surface.
- **Progressive disclosure is gone.** 2.x advertised trimmed schemas (~5 KB) and pointed at `grist_help`; 3.x advertises complete input *and* output schemas, so `tools/list` is now ~64 KB. Clients on the 2026-07-28 revision receive a one-hour private cache hint for it.
- `GRIST_URL` is the canonical environment variable (`GRIST_BASE_URL` is still accepted). Every other 2.x setting is removed and now does nothing: all `GRIST_MCP_*` variables (`DEBUG_MODE`, `ENABLE_METRICS`, `METRICS_INTERVAL`, `STRICT_MODE`, `LOG_LEVEL`, `LOG_PRETTY`, `LOG_TOOL_CALLS`, `LOG_TOOL_PARAMS`), `DEBUG_MCP_PARAMS`, and the `NODE_ENV` branches. The server reads exactly two variables.
- Requires Grist Core 1.7.16 or newer (the test gate runs on 1.7.20 and the full suite also passes on 1.7.23). Conditional formatting depends on the rule column `AddEmptyRule` returns from 1.7.16; everything else also runs on 1.7.13.

### Security

- The npm tarball is now an explicit `files` whitelist (`dist`, `README.md`, `LICENSE`, `NOTICE`, `CHANGELOG.md`). The 2.0.33 tarball shipped a stray `.env` ([#5](https://github.com/gwhthompson/grist-mcp-server/issues/5)); 2.0.33 has been removed from npm and 2.0.34 replaces it on the 2.x line.
- **`grist_query` no longer runs SQL on the host.** In the unpublished 3.0.0, a statement Grist's `/sql` endpoint refused was run again on a downloaded copy of the document, behind a keyword check that a leading comment skipped, so `/* note */ VACUUM INTO '<path>'` sent to a read-only tool wrote a full copy of the document to any path the server could write. Every statement now goes to Grist and nowhere else.

### Added

- **Conditional formatting.** A column's `rules` (on `add_table` / `add_column` / `modify_column`) declares its conditional cell styles — the complete list, in priority order, each a Python predicate plus a style (`fillColor`, `textColor`, `fontBold`, `fontItalic`, `fontUnderline`, `fontStrikethrough`). The new `set_row_rules` op declares a table's whole-row styles. Rules are minted through the engine's own `AddEmptyRule` path, replaced declaratively, cleared with `[]`, and reverted by the spec's undo token like everything else.
- **Summary widgets.** `groupBy` on a page widget makes it a summary of its table: Grist mints (or reuses) `<Table>_summary_<Col>_<Col>` with `group`, `count` and a SUM per numeric column; the op reports the minted id in `resolvedWidgetTables`, and `add_column` on that table adds further aggregates.
- **Chart and custom widgets.** `widgetType:"chart"` with `chart:{type, options}` (bar, pie, donut, area, line, scatter, kaplan_meier; stacked, orientation, log/invert axes, markers, error bars, donut hole…), axes taken from `columns`. `widgetType:"custom"` with `custom:{url, access}`.
- **Per-widget configuration.** `columns` (the columns a widget shows, in order), `sort` (`"-Amount"`, `"Name:naturalSort"`) and `filters` (included / excluded values, `min` / `max` ranges, ISO dates accepted, `pinned`) on every widget, in `create_page` and `set_page` alike.
- **More link shapes.** `linkTo` now resolves the same table (a detail card that follows the selected record), a reference in the child table (the usual filter, still preferred), a reference in the source table (the referenced record), a `RefList` either way, and a summary widget selecting its group's rows. `linkVia` names a column in either table.
- **Page position.** `position` on `create_page` / `set_page` places a page in the navigation.
- **Column extras.** `description`; trigger-formula settings `recalcWhen` (`default` / `never` / `manual`) and `recalcDeps`; `reverseCol` to mint a two-way reverse reference column in the referenced table under the id you name.
- **`grist_get_schema includeColumns`** returns every column's editable settings in `modify_column`'s own vocabulary — widgetOptions, rules, description, visibleCol, trigger settings, reverse column — and each table's row rules, so a model reads what is stored before it changes it. `includePages` widgets now also carry `columns`, `sort`, `filters`, `chart`, `custom` and `groupBy`.

### Fixed

- **`modify_column` no longer clobbers formatting.** `widgetOptions` merges over the stored options (a key set to `null` deletes it; a change of base type starts clean, as the Grist UI does), and `choices` keeps the choice colours. Previously `{widgetOptions:{decimals:0}}` wiped a column's currency and a new `choices` list wiped `choiceOptions`.
- A same-table card link was refused with advice to add a self-referencing Ref column; it now just works.
- `description` on `add_table` / `add_column` was silently dropped by the engine's `AddColumn`; it is now written as a follow-up `ModifyColumn` against the resolved column id.
- `visibleCol` on `modify_column` no longer requires restating `type`.
- **Widget `columns` order** was wrong whenever a field had to be added to a widget (mixed `parentPos` scales — every chart with three or more axes). The declared order is now the stored order.
- **`add_table` / `add_column` on an existing id is refused at compile time**, so a retried spec is safe. Previously the engine renamed the newcomer (`People` → `People2`) and later ops in the same spec wrote into the original table — and `mode:"validate"` passed it.
- **Writes into formula columns are refused** with an actionable message that names the column.
- The `undoToken` is no longer lost when the closing step of the undo bundle fails after the spec has committed.
- A zero-action apply no longer returns an empty `undoToken`.
- **A refused undo says that nothing was reverted.** Undoing a token twice, or after a row or table it touches has changed, used to read as "nothing further to undo" even when the token's changes were still on the document; the message now says the call reverted nothing and how to check.
- **An undo token works once.** A second undo of the same token used to succeed: it wrote the token's old values over any later edit and deleted rows that had since taken its row ids. Each undo is now recorded in the document's history against its token, and an undo is refused when that history shows the token was undone already. When it cannot be checked, because the token's last action is older than the document's last 100 or because access rules hide the history from the caller (any read rule that depends on row values does, for owners too), the undo is refused with the reason and the next step. A token that is not exactly one apply (merged, padded, reordered or cut) is refused as well. An undo that Grist refuses can be retried; one it applies, even one that access rules reduced to nothing, spends the token. Three limits: only actions still among the last 100 can be checked, so a token cut or merged at a point older than that is not caught; two undos of one token sent at the same moment can both land, when the first lands between the second's check and its write; and on a document with a volatile formula (such as `NOW()` or `RAND()`) a genuine token can be refused, because Grist can store the formula's new value as an action even when it refuses the write. After a refused undo or rollback that action reads as an undo of the token, and after a denied operation whose rollback was refused it makes the token read as cut or merged.
- **An undo that overlaps another write on the document** says that it reverted nothing and to retry it, instead of passing on Grist's internal error; the retry can meet the volatile-formula limit above. Grist can also store the undo and then fail the call; that undo is now reported as landed.
- **An apply that Grist stores and then fails, because another undo overlapped it, is rolled back with the rest of its spec**, and is in the `undoToken` when the rollback is refused. Its change used to stay on the document with nothing in the report to say so.
- **Undo and rollback reports claim only what Grist confirms**: that it applied the undo, as which history action, and not the values that result. `undoResult` and `reverted` carry that action as `actionNum`. Access rules can stop part of either without an error, so the message of one that Grist applied says that and to check the document. An undo that access rules stop entirely stores no change; it now reports `reverted: false` (and `success: false` in undo mode), and a rollback that stored no change no longer hands back an `undoToken` that would be refused.
- **An apply that Grist reports as changing nothing is no longer treated as a change.** An upsert or update whose values were already current returned an `undoToken` whose undo then read as stopped by access rules, and a spec that failed after one said its changes were still on the document. Such a step now reports `modified: false` and counts as no change, unless Grist applied it in one batch with a real change; a spec made only of them has no `undoToken` and nothing to roll back. A `remove_records` of rows already gone still counts as a change, because Grist reports it as one, and the messages of an undo or rollback that stored no change name that case.
- When a segment fails part-way, `applied` keeps the steps that finished before the failure; those of earlier batches in that segment, and of operations sharing the failed wiring's batch, used to be dropped. An operation that itself stopped after only some of its writes (a `create_page`, a `set_page`, row rules) is not listed, while a table or column operation is listed once its main write has committed, even if a follow-up write (rules, trigger settings, a reverse column) then fails. The rollback and the `undoToken` cover the writes that are not listed, and the message says there may be some when they are still on the document.
- A dropped connection to Grist no longer says to retry the tool call, which for a write contradicted "do not re-run the spec".
- An undo whose removed row has since been added again under the same id (`AddRecord for existing record`) is explained like the engine's other refusals instead of surfacing the raw error.
- A call that opens a document closes it before it drops its connection, so Grist unloads the document after about 30 idle seconds instead of keeping it loaded for about five and a half minutes. A read-only call that the client cancels still drops the connection first.
- The stock `Table1` is never dropped when doing so would leave the document with no tables.
- Conditional-formatting styles (`rulesOptions`) survive a `modify_column` type change.
- A WebSocket that never completes its handshake is closed instead of leaked.
- Non-`Error` throws (a thrown string or object) are described in the failure result.
- The Bun refusal now actually runs under Node: `node dist/bin.js` exits with the explanation instead of dying in module resolution.
- Failure messages no longer end in a doubled period.
- **Date filters accept ISO dates and datetimes only, and only dates that exist.** `"01/31/2026"` used to be read as a date and `"2026-02-29"` rolled over to 1 March, so `update_where` / `delete_where` could touch rows the caller never named. Both are now refused there with the accepted forms, and a `set_page` / `create_page` filter on a Date column refuses them instead of storing a filter that shows the wrong rows. `grist_query` does not refuse them: it compares a string that is not an ISO date as text, so it matches no date, alone or in a list beside ISO dates.
- **`rename_table` / `rename_column` onto an existing id is refused at compile time.** Previously the engine stored the rename under a suffixed id (`People` became `People2`), later ops in the same spec wrote into the original, and `mode:"validate"` passed it.
- The server instructions and README said every apply returns an `undoToken`; only an apply that commits does.
- `grist_query` records lane: a `sort` on a column the table does not have names that column, where it used to read as a server failure to retry; a misspelt `columns` entry is refused with the table's column ids when the read returns rows, where it used to return rows holding only `id`; a hidden column (`manualSort`, `gristHelper_…`) named in `columns` is returned; and paging past the last row of a filtered read no longer says that no rows matched.
- A `grist_query` SQL statement that ends in a semicolon followed by a newline or spaces, or in a `--` comment, now runs; before, Grist read the first as a syntax error and the second, without a newline after it, as incomplete input.
- **A label change keeps the column id.** `modify_column` with a new `label` let Grist rename the column id to match, so later ops in the spec missed the column. The id is now kept and the column is no longer tied to its label.
- **A record stores what it would store alone.** In an `add_records`, `update_records` or `upsert_records` whose records name different columns, a column a record left out was written as blank, and a trigger formula did not run for it. It now takes its type default (0, "", false) or its trigger formula. Two updates to one row now apply in spec order, the last one last, and an upsert may repeat a key; before, the updates were re-sorted by column, a last write equal to the value already stored was lost, and a repeated key failed the whole call. A key repeated in two forms that only Grist can match (`"5"` and `"5.0"`, `true` and `1`, a date and its epoch seconds) is still refused, now with what to do about it.
- **A value given to a trigger-formula column is kept.** When an update or a matched upsert gave a value to a column that the same change recalculates (`recalcWhen:"manual"`, or `recalcDeps` with a dependency that changes too), any later write in the same engine call, even to another table, made Grist run the formula over it, with success reported. The engine call now ends after such a value. Grist itself still takes the formula in three cases: a new record when `recalcDeps` is set, an edit when `recalcDeps` names the column itself, and a value equal to the one stored while something else in the row changes.
- **An array for a column that is not a list is refused.** Grist stored it as an error cell and the call reported success, in a record, an update, an `update_where` and an upsert key alike. A list of texts for a `RefList` or `Attachments` column, which Grist stored as the text `"['a', 'b']"`, and a text for an `Attachments` column are refused as well. All are refused before the operation writes anything.
- **A choice list can start with the choice "L".** `["L","M"]` for a `ChoiceList` column of sizes is stored as given when "L" is one of the column's choices, including choices set earlier in the same spec. It used to be refused as an already-encoded list, although a read returns exactly that. When "L" is not one of the choices the list is still refused, and the message now says to add it to them first.
- An `update_where` whose `set` holds a value its column cannot store is refused on a dry run too, and when no row matches; an apply used to pass both.
- Setting a formula on a trigger-formula column made it a plain formula column and overwrote every stored value. It now stays a data column, the step says so, and `isFormula:true` converts it.
- `add_column` with no type made an `Any` column that Grist typed from its first value, so codes like "1001" became numbers. It is now `Text`, as in `add_table`.
- A spec that set `rules` on a column and later changed its `widgetOptions` lost the rule styles; a retype to `Ref` followed by `visibleCol` in a later op failed and rolled back; a column added with a `description` kept it when a later op in the spec changed the description, with success reported; and a spec that renamed a column added with a `description`, `recalcWhen` or `recalcDeps`, a column its `recalcDeps` name, or a table added with such a column, failed and rolled back. An op with such settings now applies as a part of its own, so the ops after it see what it wrote (the settings are listed under Changed).
- The ops after a `rename_table`, `rename_column`, `remove_table` or `remove_column` are checked against what Grist holds at that point. Before, an op on a `Ref` column pointing at a renamed table was refused, a `Ref` to a summary table that the op had renamed or removed was stored broken, text written to a column whose referenced table was removed was refused as a reference, and a `rename_table` to the id the table already had made the later ops lose the table.
- A failure in an engine call that carried several operations was reported against the first of them. The report now names the range of operations, and `failedOpIndex` is set only when the failing call held one operation.
- **Custom widgets keep their settings.** `set_page` with a `custom` block rewrote the stored widget config, dropping its column mapping, its own options and its gallery reference, and `grist_get_schema` read a widget granted no access as `"read table"`, so an unchanged round trip granted it table access. The same URL now changes only `access`, and an unset access reads as `"none"`. A new URL starts the widget afresh, as choosing a Custom URL in Grist does: a call that names no access gives it `"none"`, or `"read table"` when the widget had no custom settings stored.
- **`set_page` given back what `grist_get_schema` read writes nothing**, for the widget kinds and settings the round-trip test stores as the Grist UI does: grid, card, card list, form, chart, summary and custom widgets, a two-flag sort, value and relative-date filters, and a record link. A two-flag widget sort was stored as `colRef:flag:flag` where Grist writes `colRef:flag;flag` (both separators are now read, `;` is written), a relative date filter bound was refused by the input schema, and a bar chart, which Grist stores with an empty chart type, was rewritten (`create_page` now stores it that way too). A link comes back as a plain `linkTo` and `linkVia` only when `set_page` resolves that pair to the very link that is stored. Any other stored link between two widgets of the page, such as one through a reference column in each table, comes back with both column ids in `linkVia`, blank where there is none, and `set_page` refuses it with nothing written. It also refuses a filter it cannot declare, widgets linked in a circle, and a calendar sent with its `widgetType`: leave that out to keep the calendar.
- `set_page` without a `layout` put a page's collapsed widgets back as full rows whenever it added or removed a widget. They now stay collapsed, unless no other widget would show.
- A widget with a `chart` or `custom` block and no `widgetType` was created as a grid; it is now a chart or custom widget.
- The `update_where` / `delete_where` 0-match summary said the filter values were well typed and ruled out a type mismatch, when a numeric string, `"true"` on a Bool column, `null` for an empty Ref, or one choice against a ChoiceList column is exactly why nothing matched. It now names those traps.
- `delete_where` with an empty `where` is refused; it matched every row up to `maxRows`.
- The descriptions said removing a page or widget leaves the data tables untouched. A summary table no other widget shows is removed with its last widget, columns added to it included, and the undo token restores it; the descriptions now say so.
- `grist_get_workspaces` on a server run with `GRIST_SINGLE_ORG`, or on a `GRIST_URL` naming one org, also listed the Personal org, whose documents no tool can open there. It now lists only the org the URL names, and says so when the server has no such org.
- On a server that serves several orgs, such as the stock Docker image, with a `GRIST_URL` naming none of them, `grist_get_workspaces` listed documents that `grist_get_schema` and `grist_apply_spec` could not open ("Documents can only be opened in the context of a specific organization"). Every listed document now opens.
- A refused API key on the document lane read "WebSocket closed before response". Grist drops the socket the same way for a refused key and when it restarts, so when the connection closes before its handshake, the message now names both and says to retry, then check the key. If that close carries a code, the message gives the code and says to retry.
- A response that is not JSON, such as a sign-in page or proxy in front of Grist, surfaced as "JSON Parse error: Unrecognized token '<'". The message now gives the URL, status, content type and first characters of what came back.
- `grist_get_schema` with a `tables` entry the document does not have returned 0 tables; it now names that id and the document's tables. A table that access rules hide from the caller is no longer listed as a class with a blank name or counted.
- `grist_get_schema` failed whole ("Cannot view code, it may contain private material") for an editor or viewer of a document whose access rules hide anything from them. It now returns the stubs, columns and pages they may see, leaves `python` out and says why in `message`. `python` is optional in the output schema. A page that Grist hides from the user is not listed, and a filter, sort or link on a column hidden from them comes back with a blank id and no values, which `set_page` refuses. What such a user reads is a partial view of the page, so only they should give it back: sent by a user who sees more, it removes the hidden columns from the widget and can re-point a link.
- `grist_query`: more `sqlArgs` than `?` placeholders read as a server failure to retry and now names the mismatch; a `where` key naming no column returned Grist's raw KeyError and now names the key and the table's columns; and the note on a filter that matched nothing now says that a date is written as ISO (`"2026-01-31"`, not `"01/31/2026"`) and gives the SQL that finds one choice or reference inside a ChoiceList or RefList cell.
- The release binary and `.mcpb` carried no third-party licence notices. Packaging now writes `THIRD_PARTY_NOTICES`, the licence text of every package the binary bundles, those the MCP SDK's own build inlines included, plus a pointer to Bun's licence, into each `.mcpb` and onto the release.
- The weekly compatibility run on `grist:latest` tested the pinned Grist instead, and a failing suite passed. It now tests the image it pulls, and a failing suite opens an issue; the run itself still shows as passed.

### Changed

- After each applied segment the orchestrator re-reads the schema from the engine instead of projecting it, so a later op in the same spec merges over exactly what is stored (including the rule styles just written and any collision-suffixed ids).
- **`mode:"validate"` does what an apply does, on the throwaway fork**, so the two agree on which operation fails and say it in the same words. The one thing it cannot tell is whether the caller may write to the document, because the caller owns the fork: a viewer, or an editor a write rule blocks, can pass validate and be refused by apply. It used to check the whole spec ahead against its own guess of the document: it skipped page operations, row rules and other follow-up writes, did not look for matching rows in a table the spec creates, passed some specs that an apply then refused (such as a column named `count` after a `create_page` with `groupBy`), refused some that an apply accepts (such as a `Ref` to the summary table that page makes), and blamed the first operation for a later one's failure.
- **Formula errors are found in tables the spec does not name.** Validate used to read only the ones it named. It now follows every change Grist reports, so a `remove_column` that breaks a formula in another table is listed, as is a conditional rule with a typo. An error that was there before is listed only where the spec changed that formula or set that conditional rule, and in an on-demand table only the formulas the spec set are checked. `scannedTables` is gone from the report.
- **An apply reports the formula cells it put in error**, in `formulaErrors`, in the shape validate uses. The spec stays committed; fix the formula or undo.
- **A formula check that could not see everything says so.** When access rules hide part of the document from the API key's user, or Grist did not send back every change, `formulaCheckIncomplete` gives the reason and a validate is not `ok`.
- `mode:"validate"` with no operations lists every formula error the document holds now, on-demand tables left out. It used to be refused.
- `mode:"validate"` groups formula errors per column, each with a `count` and sample `rowIds`, so the report stays bounded on large tables (shape change: the per-error `rowId` is gone).
- `grist_get_schema includePages` describes each widget in `set_page`'s own vocabulary — `linkTo` as a widget index, a summary widget's source `tableId` plus `groupBy` — so a page reads back ready to re-declare (`linkedTo` and `summarySourceTable` are gone).
- The server instructions state that there is no delete-document tool.
- **A write the client stops waiting for is rolled back.** Writes used to run to completion whatever the client did, so a call the client cancelled or timed out on left every committed change on the document with no report and no undo token, and closing stdin or SIGTERM exited at once, part-way through the write. Now a `grist_apply_spec` apply that is cancelled, times out or loses its client (closed stdin, SIGINT or SIGTERM) stops before its next write and rolls back what it committed on its open connection; its report says where the call stopped. An undo and `grist_create_document` still run to completion. What the client needs to recover (the document id, which operations committed, the rollback's outcome, the `undoToken` and the message, or the error) goes to stderr, without row ids or formula errors; a validate commits nothing and leaves no report there. The process exits once that work ends. Split a load that could outlast the client's timeout into several calls. A write has no timeout of its own, so one that hangs on an unresponsive Grist holds the process open until SIGKILL or a second SIGINT or SIGTERM (the same one both times). Not covered: either of those or a crash part-way through a write, and a cancel that arrives after the write finished.
- **Some ids and types are refused, because Grist would store them under another id or broken:** a table or column id with a leading underscore (Grist strips it); a column id `id` or `manualSort` in any letter case (Grist stores `id2` and `manualSort2`, and values sent to `manualSort` went into its hidden row order); a new or renamed column with an id that a summary table of the same table holds, in any letter case (Grist stores `count` as `count2`); a `reverseCol` with an id that the referenced table or one of its summary tables holds, in any letter case (Grist stores `Name2`, which was only reported); a type whose name is not a Grist column type; and a `Ref` or `RefList` that names no table or a table that does not exist at that point in the spec (Grist accepted `Ref:Nope`, and a reference column `add_table` makes before its target table stays broken after the table arrives). For two tables that reference each other, add both tables first, then each reference column with `add_column`.
- `add_records` steps report the new rows' ids in record order: `rowIds` lists them for up to 1,000 records, and above that `rowIdRanges` gives `[first, last]` pairs, so a load of 10,000 records reports one pair instead of 10,000 ids.
- Records that name different columns are applied shape by shape, one engine action per run of consecutive records with the same columns, and load slower than records of one shape. A bulk load should give every record the same columns.
- A record op that would write a column with no type yet, such as those of a new document's `Table1`, in more than one engine action is refused. Grist types such a column from the first action alone, so "1001" followed by "N/A" would leave text in a Numeric column. Give the column a type with `modify_column` first or, in `add_records` and `update_records`, give every record the same columns.
- A refusal the compiler finds in a later part of a spec now comes after the earlier parts were written, and the call is rolled back: the document ends unchanged, and its history shows the write and the undo. A page op, `set_row_rules`, `update_where`, `delete_where` and an op with `rules`, `visibleCol`, `reverseCol`, `recalcWhen`, `recalcDeps` or the `description` of a new column are each a part of their own, and a part also ends after a table or a column is renamed or removed (`remove_records` does not end one). A refusal after a part that wrote something reports `partial:true`.
- A summary table that a `create_page` or `set_page` earlier in the spec made is known to the ops after it.

### Removed

- **`grist_query`'s local SQL fallback.** Statements Grist's `/sql` endpoint does not run are no longer answered from a downloaded copy of the document: PRAGMA, EXPLAIN and VALUES are refused, and so is a statement that runs past Grist's SQL time limit (`GRIST_SQL_TIMEOUT_MSEC`, one second by default, set by the Grist operator). Each refusal says what to do instead; read a table's columns with `grist_get_schema` or `SELECT * FROM pragma_table_info('Table')`. The response field `via` is now `records` or `sql`.

## [3.0.0] - 2026-09-01

Built but never published; its breaking changes are restated under 3.1.0.

A clean-slate rebuild on Grist's own engine channel, packaged as a modern MCP server.

### Added

- **`grist_apply_spec`**: one declarative, ordered spec for schema, records and pages, applied over Grist's WebSocket engine channel as a single undo bundle. `mode:"validate"` replays the spec on a throwaway fork and returns real formula errors with Python tracebacks; `mode:"undo"` reverts a whole apply from its `undoToken`; a mid-spec failure is rolled back automatically and reported. Includes keyed upsert, conditional `update_where` / `delete_where` with `dryRun` and a `maxRows` guard, page creation/reconciliation with widget links and layout, and automatic readable-Ref display wiring via `visibleCol`.
- **`grist_query`**: typed, filtered table reads (dates as ISO strings, references as row ids, formula errors named) or read-only SQL over the whole document, with a local-copy fallback for statements Grist's endpoint cannot run.
- **`grist_get_schema`**: the engine's own Python for the document plus synthesized `.pyi` stubs with `Literal[...]` choices, and `includePages` for page/widget ids.
- **MCP surface**: every tool declares an `outputSchema` and returns `structuredContent` (validated before it leaves the server) alongside the same JSON as text; tool `title`s and truthful `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint` annotations; server `instructions` describing how the tools compose; server `title`, `websiteUrl` and icon.
- **Cancellation**: read-only tool calls honour `notifications/cancelled` (a cancelled read closes its socket or aborts its request); writes always run to completion and report.
- Compile-time guards that reject values Grist would otherwise store as silent AltText (digit-less strings into Numeric, display text into Ref, out-of-range Int, junk into Bool), with error messages that name the column, the rule and the fix.

### Changed

- Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.0; 3.1.0 ships on 2.5.0). The stdio entry serves both the 2025-era protocol (`initialize`) and the 2026-07-28 revision (`server/discover`, per-request envelopes, cache hints for `tools/list`) from the same server.
- All document work rides one WebSocket per tool call (`openDoc` → work → close); REST is used only where the engine channel has no equivalent (home API, `/sql`, typed reads, download, fork deletion).
- Test suite runs under `bun test` against a Docker Grist pinned to the tag every wire fact was probed on; the MCP layer is covered by an in-memory protocol suite, a real stdio suite, and an end-to-end CRM scenario driven through the stdio server.

### Removed

- The v2 REST client, schema cache, action-builder IR, formatter layer, tool registry/factory, retry layer and Vite bundling — roughly 19,000 lines. `dist/` is built by `tsc`; binaries by `bun build --compile`.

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
