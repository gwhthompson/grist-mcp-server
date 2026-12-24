# v6 architect probes — wire facts behind 3.1.0 (Grist 1.7.17, 2026-09-02)

Live-locked on the Docker instance (`gristlabs/grist:1.7.17`), engine source read at the
pinned tag (`sandbox/grist/useractions.py`, `summary.py`, `schema.py`,
`app/client/models/entities/ViewSectionRec.ts`, `RuleOwner.ts`, `ChartView.ts`,
`app/common/Styles.ts`). Every fact below is also asserted by a test named beside it.
The rendered UI was checked in Chrome for every link shape and every style.

## Conditional formatting (`src/rules.ts`, tests/rules-wiring.test.ts)

- A rule is a hidden formula column `gristHelper_ConditionalRule[N]` (type Any, isFormula)
  referenced from the owner's `rules` RefList (`["L", colRef, …]`). Its style sits at the same
  index of the owner's `rulesOptions`: `widgetOptions.rulesOptions` for a column,
  `options.rulesOptions` for a section (both JSON strings). `Style` keys: textColor, fillColor,
  fontBold, fontUnderline, fontItalic, fontStrikethrough.
- **A bare `AddHiddenColumn` is garbage-collected** before the action commits: the retValue hands
  back a colRef, but an unreferenced `gristHelper_` column never lands (probe-hidden.ts; the same
  colRef was handed out twice, then taken by `AddEmptyRule`). Helpers must be minted with
  `["AddEmptyRule", tableId, fieldRef, colRef]`, which appends the reference in the same action.
  Its formula is set afterwards with `ModifyColumn` (the colId is only known from the retValue).
- `AddEmptyRule(table, 0, colRef)` → column rule; `(table, fieldRef, 0)` → per-widget field rule
  (not exposed); `(table, 0, 0)` → ROW rule, helper `gristHelper_RowConditionalRule`, attached to
  the table's RAW view section (`_grist_Tables.rawViewSectionRef`) — the client reads row rules
  from `rawSection().rules()` / `rawSection().optionsObj.rulesOptions`, so they are per TABLE.
- `RemoveColumn` on a helper strips it from `rules` automatically (`["L",13,14]` → `["L",14]` →
  null). Helper colRefs are RECYCLED after removal (13 came back). Never cache them.
- Replace = `[RemoveColumn × old, AddEmptyRule × new]` in one apply, then
  `[ModifyColumn formula × new, UpdateRecord owner rulesOptions]` in a second.
- `/sql` returns a Bool helper value as a one-byte Buffer (`{"type":"Buffer","data":[84]}` = 'T').

## Link shapes (tests/pages.test.ts "link shapes beyond a Ref in the child")

The engine accepts any `linkSrcSectionRef / linkSrcColRef / linkTargetColRef`; the CLIENT decides
what filters. Verified to filter in the UI:

| shape | fields | resolved by |
|---|---|---|
| child has Ref/RefList to source | `(src, 0, childCol)` | preferred when exactly one |
| same table | `(src, 0, 0)` | cursor follows the record (detail card) |
| source has Ref to child's table | `(src, srcCol, 0)` | fallback when the child has none |
| source is a summary widget | `(src, 0, 0)` | child must show the summary's source table |

Fixtures with references both ways (pages.test.ts: Deals.Owner→People AND People.TopDeal→Deals)
are why the child-side reference must stay the default; `linkVia` names a column in either table.

## Summary sections

- `["CreateViewSection", tableRef, viewRef, parentKey, [groupbyColRefs], tableId]` mints or reuses
  `<Source>_summary_<Col>_<Col>` (col ids SORTED — `summary.py encode_summary_table_name`); empty
  groupby → `<Source>_summary`. Columns: the group cols, `group` (RefList:Source,
  `table.getSummarySourceGroup(rec)`), `count` (`len($group)`), and an auto `SUM($group.X)` per
  numeric source column. The retValue's `tableRef` is the SOURCE table; the section's `tableRef`
  field is the summary table. `AddColumn` on the summary table works for further aggregates.
- A summary widget cannot be a link TARGET (nothing references a summary table); it is a link
  SOURCE for widgets on its own source table.

## Section configuration

- Fields: `_grist_Views_section_field` rows `{parentId, colRef, parentPos}`; a new section gets
  every visible column (a chart: the first two, a form: nine — `_RebuildViewFields`).
  Remove/Add/BulkUpdate parentPos reorder freely; an AddRecord returns the new field rowId.
- Sort: `sortColRefs` JSON — signed colRefs, `"-5:naturalSort"` strings for flags
  (emptyLast, naturalSort, orderByChoice).
- Filters: `_grist_Filters` rows `{viewSectionRef, colRef, filter, pinned}`; `filter` JSON is
  `{included:[…]}` / `{excluded:[…]}` / `{min, max}`; values compare to STORED cells, so a Date
  bound is epoch seconds.
- Chart: parentKey `chart`, `chartType` ∈ bar | pie | donut | area | line | scatter |
  kaplan_meier, `options` JSON keys: multiseries, isXAxisUndefined, stacked, orientation (v|h),
  invertYAxis, logYAxis, donutHoleSize, showTotal, textSize, lineConnectGaps, lineMarkers,
  errorBars ("" | symmetric | separate). Field 0 = X axis (unless isXAxisUndefined); under
  multiseries field 0 splits the series and field 1 = X axis; the rest = series.
- Custom: parentKey `custom`, `options.customView` = JSON string
  `{mode:"url", url, access: none|"read table"|full, widgetId:"", pluginId:"", sectionId:""}`.
- Page order: `_grist_Pages.pagePos` (float PositionNumber); a value between neighbours moves it.

## Column extras

- `doAddColumn` copies ONLY type/isFormula/formula/label/widgetOptions/visibleCol/rules/
  recalcWhen/recalcDeps: **`description` is dropped on AddColumn/AddTable** and stored by
  `ModifyColumn` (allowed_fields_to_change) — so on add it is written as a follow-up ModifyColumn
  against the engine-resolved colId.
- `recalcWhen`: 0 DEFAULT (new records + recalcDeps changes), 1 NEVER, 2 MANUAL_UPDATES.
  `recalcDeps`: `["L", colRef…]` of the same table; include the column itself for data-cleaning.
- `["AddReverseColumn", tableId, colId]` → `{colRef, colId}` of a `RefList:<tableId>` column
  minted in the referenced table under an engine-picked label (the source table name);
  `RenameColumn` keeps the old label, so the label is set separately. Sets `reverseCol` both ways.
- `ModifyColumn` accepts widgetOptions without a type; the type stays.

## The clobber (fixed in compile.ts)

`ModifyColumn` REPLACES `widgetOptions` wholesale. The compiler now merges the op's widgetOptions
over the column's stored options (carried in `DocSchema` as `ColumnInfo.widgetOptions`, projected
through the spec, and re-read from the engine after every applied segment); a null deletes a key;
a change of base type starts clean, as the Grist UI does.
