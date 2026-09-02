# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.1.0] - 2026-09-02

The document-design release: everything a sophisticated Grist document needs beyond tables and records, each capability probed live on Grist 1.7.17 and verified in the rendered UI.

### Added

- **Conditional formatting.** A column's `rules` (on `add_table` / `add_column` / `modify_column`) declares its conditional cell styles — the complete list, in priority order, each a Python predicate plus a style (`fillColor`, `textColor`, `fontBold`, `fontItalic`, `fontUnderline`, `fontStrikethrough`). The new `set_row_rules` op declares a table's whole-row styles. Rules are minted through the engine's own `AddEmptyRule` path, replaced declaratively, cleared with `[]`, and reverted by the spec's undo token like everything else.
- **Summary widgets.** `groupBy` on a page widget makes it a summary of its table: Grist mints (or reuses) `<Table>_summary_<Col>_<Col>` with `group`, `count` and a SUM per numeric column; the op reports the minted id in `resolvedWidgetTables`, and `add_column` on that table adds further aggregates.
- **Chart and custom widgets.** `widgetType:"chart"` with `chart:{type, options}` (bar, pie, donut, area, line, scatter, kaplan_meier; stacked, orientation, log/invert axes, markers, error bars, donut hole…), axes taken from `columns`. `widgetType:"custom"` with `custom:{url, access}`.
- **Per-widget configuration.** `columns` (the columns a widget shows, in order), `sort` (`"-Amount"`, `"Name:naturalSort"`) and `filters` (included / excluded values, `min` / `max` ranges, ISO dates accepted, `pinned`) on every widget, in `create_page` and `set_page` alike — a faithful re-declaration writes nothing.
- **More link shapes.** `linkTo` now resolves every link the Grist client supports: the same table (a detail card that follows the selected record), a reference in the child table (the usual filter, still preferred), a reference in the source table (the referenced record), a `RefList` either way, and a summary widget selecting its group's rows. `linkVia` names a column in either table.
- **Page position.** `position` on `create_page` / `set_page` places a page in the navigation.
- **Column extras.** `description`; trigger-formula settings `recalcWhen` (`default` / `never` / `manual`) and `recalcDeps`; `reverseCol` to mint a two-way reverse reference column in the referenced table under the id you name.
- **`grist_get_schema includeColumns`** returns every column's editable settings in `modify_column`'s own vocabulary — widgetOptions, rules, description, visibleCol, trigger settings, reverse column — and each table's row rules, so a model reads what is stored before it changes it. `includePages` widgets now also carry `columns`, `sort`, `filters`, `chart`, `custom` and `groupBy`.

### Fixed

- **`modify_column` no longer clobbers formatting.** `widgetOptions` merges over the stored options (a key set to `null` deletes it; a change of base type starts clean, as the Grist UI does), and `choices` keeps the choice colours. Previously `{widgetOptions:{decimals:0}}` wiped a column's currency and a new `choices` list wiped `choiceOptions`.
- A same-table card link was refused with advice to add a self-referencing Ref column; it now just works.
- `description` on `add_table` / `add_column` was silently dropped by the engine's `AddColumn`; it is now written as a follow-up `ModifyColumn` against the resolved column id.
- `visibleCol` on `modify_column` no longer requires restating `type`.

### Changed

- After each applied segment the orchestrator re-reads the schema from the engine instead of projecting it, so a later op in the same spec merges over exactly what is stored (including the rule styles just written and any collision-suffixed ids).
- `mode:"validate"` reports how many post-write wirings (rules, trigger settings, reverse columns) the fork replay could not exercise.

## [3.0.0] - 2026-09-01

A clean-slate rebuild on Grist's own engine channel, packaged as a modern MCP server.

### Breaking

- **Runtime is Bun ≥ 1.3.** The npm package runs with `bunx grist-mcp-server`; launching it under Node exits with an explanation. Claude Desktop users need no runtime at all: each release ships a self-contained binary and a `.mcpb` per platform (macOS arm64/x64, Linux x64, Windows x64).
- **Five tools replace the eleven of 2.x:** `grist_get_workspaces`, `grist_create_document`, `grist_get_schema`, `grist_query` and `grist_apply_spec`. Records, schema, pages and SQL are all reached through the last two; `grist_help` is gone because each tool now carries its own documentation and schema.
- `GRIST_URL` is the canonical environment variable (`GRIST_BASE_URL` is still accepted). The 2.x `GRIST_MCP_DEBUG_MODE` / `GRIST_MCP_ENABLE_METRICS` settings are removed.
- Requires Grist Core 1.7.13 or newer (tested and pinned on 1.7.17).

### Added

- **`grist_apply_spec`**: one declarative, ordered spec for schema, records and pages, applied over Grist's WebSocket engine channel as a single undo bundle. `mode:"validate"` replays the spec on a throwaway fork and returns real formula errors with Python tracebacks; `mode:"undo"` reverts a whole apply from its `undoToken`; a mid-spec failure is rolled back automatically and reported. Includes keyed upsert, conditional `update_where` / `delete_where` with `dryRun` and a `maxRows` guard, page creation/reconciliation with widget links and layout, and automatic readable-Ref display wiring via `visibleCol`.
- **`grist_query`**: typed, filtered table reads (dates as ISO strings, references as row ids, formula errors named) or read-only SQL over the whole document, with a local-copy fallback for statements Grist's endpoint cannot run.
- **`grist_get_schema`**: the engine's own Python for the document plus synthesized `.pyi` stubs with `Literal[...]` choices, and `includePages` for page/widget ids.
- **MCP surface**: every tool declares an `outputSchema` and returns `structuredContent` (validated before it leaves the server) alongside the same JSON as text; tool `title`s and truthful `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint` annotations; server `instructions` describing how the tools compose; server `title`, `websiteUrl` and icon.
- **Cancellation**: read-only tool calls honour `notifications/cancelled` (a cancelled read closes its socket or aborts its request); writes always run to completion and report.
- Compile-time guards that reject values Grist would otherwise store as silent AltText (digit-less strings into Numeric, display text into Ref, out-of-range Int, junk into Bool), with error messages that name the column, the rule and the fix.

### Changed

- Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.0). The stdio entry serves both the 2025-era protocol (`initialize`) and the 2026-07-28 revision (`server/discover`, per-request envelopes, cache hints for `tools/list`) from the same server.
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
