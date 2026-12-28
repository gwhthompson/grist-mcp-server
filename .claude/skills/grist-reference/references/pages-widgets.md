# Pages, widgets, links, charts and conditional formats

Each fact ends with its source.

- **Locked** names a file in `tests/` and the test or `describe` block, by its opening words.
- **Upstream** names a file in grist-core, read at the version pinned in `scripts/grist-docker.ts`.
- **Probed** gives the version and the file that records the probe. No test locks it.

Contents: [where things are stored](#where-things-are-stored), [creating a widget](#creating-a-widget), [layout](#layout), [links](#links), [summary tables](#summary-tables), [charts](#charts), [custom widgets](#custom-widgets), [fields](#fields-and-their-order), [sort and filters](#sort-and-filters), [forms](#forms), [conditional formatting](#conditional-formatting), [page order and removal](#page-order-and-removal).

## Where things are stored

`app/common/schema.ts` lists the columns. A page is a `_grist_Views` row, called a view, with a `_grist_Pages` row that gives its place in the list. A widget is a `_grist_Views_section` row, called a section, whose `parentId` is the view.

- The widget type is the section's `parentKey`: `record` for a grid, `single` for a card, `detail` for a card list, and `form`, `chart` or `custom`. Locked: `pages.test.ts`, "widgetType maps to the engine parentKey".
- `parentKey` can be changed on a live section, which keeps its id. Locked: `pages.test.ts`, "changes a widget type in place".
- `layoutSpec`, `options`, `sortColRefs` and `filter` are text columns that hold JSON. Locked: `pages.test.ts`, "sort writes signed colRefs with flags" and "a chart widget: parentKey chart".
- Every table has a raw data section, and every table but a summary table has a record card section too. Neither can be removed, and Grist refuses a change to most of their fields. Upstream: `sandbox/grist/useractions.py`, `doBulkUpdateRecord` and `_removeViewSectionRecords`, and `sandbox/grist/summary.py`, `record_card_section`.

## Creating a widget

```json
["CreateViewSection", tableRef, viewRef, parentKey, groupbyColRefs, tableId]
```

| Argument | Meaning |
|---|---|
| `tableRef` | Row id in `_grist_Tables`. 0 makes a new empty table |
| `viewRef` | Row id in `_grist_Views`. 0 makes a new page |
| `parentKey` | The widget type |
| `groupbyColRefs` | Column refs to group by for a summary, or null for a plain widget |
| `tableId` | The name of the new table. Read only when `tableRef` is 0 |

The return value is `{tableRef, viewRef, sectionRef}`. Upstream: `sandbox/grist/useractions.py`, `CreateViewSection`.

- With `groupbyColRefs`, the returned `tableRef` is the source table. The section's own `tableRef` is the summary table. Locked for the section: `pages.test.ts`, "groupBy mints the summary table". Upstream for the return value: `sandbox/grist/useractions.py`, `CreateViewSection`.
- `[]` is not null: it makes a summary with one row for the whole table. Upstream: `sandbox/grist/useractions.py`, `CreateViewSection`, and `sandbox/grist/summary.py`, `encode_summary_table_name`.
- Two actions with `viewRef` 0 make two pages. To put several widgets on a new page, make the first, read its `viewRef`, and pass that to the rest. Upstream: `sandbox/grist/useractions.py`, `CreateViewSection`.
- A wrong `tableRef` that reaches Grist as 0 makes a stray table. The server resolves every table first. Locked: `pages.test.ts`, "a missing table is a clear error naming the known tables".
- A new page is called "New page" and a new plain widget has no title. Set both afterwards. Upstream: `sandbox/grist/useractions.py`, `CreateViewSection`.
- A new plain widget does not get a field for every column in every case. A grid gets all visible columns, a chart the first two, and a form the first nine that are neither attachments nor formulas. A card or card list copies the fields and settings of the table's record card, unless that is disabled. Upstream: `sandbox/grist/useractions.py`, `_RebuildViewFields`.

## Layout

A page's `layoutSpec` is a tree of boxes with only these keys. Upstream: `app/common/BoxSpec.ts`, `validateBoxSpec`.

| Key | Meaning |
|---|---|
| `leaf` | The id of one section. A box has `leaf` or `children`, not both |
| `children` | The boxes inside this one |
| `size` | A positive number, the weight of the box against its siblings |
| `collapsed` | On the root only: a list of `{"leaf": id}` for the widgets in the tray |

This page has two widgets side by side, then one below:

```json
{"children": [{"children": [{"leaf": 10, "size": 200}, {"leaf": 11, "size": 100}]}, {"leaf": 12}]}
```

- The root stacks its children from top to bottom, and the direction alternates with each level. Upstream: `app/client/components/Layout.ts`. The tree is locked by `pages.test.ts`, "multiple widgets with a side-by-side layout produce a nested box".
- A box with no `size` weighs 100. The server multiplies a caller's size by 100, so that 1 equals an unsized box. Upstream: `app/client/components/Layout.ts`, `flexSize`. Locked for the stored size: `pages.test.ts`, "a row of size 2 is stored as twice the 100".
- The root can be a bare leaf when one widget is shown. A widget in the tray stays in `collapsed` when others are added or removed. Locked: `pages.test.ts`, "a collapsed widget stays collapsed".
- Removing a section removes its fields, but leaves its leaf in `layoutSpec`. Locked: `pages.test.ts`, "removes an undeclared widget: fields cascade".

## Links

A link is three fields of the section that follows: `linkSrcSectionRef`, `linkSrcColRef` and `linkTargetColRef`. All three at 0 mean no link.

| Shape | `linkSrcColRef` | `linkTargetColRef` | Locked in `pages.test.ts` by |
|---|---|---|---|
| The follower has a reference to the source's table | 0 | That column | "linkTo wires the child to the source section" |
| Both show the same table | 0 | 0 | "same table: the card follows the selected record" |
| The source has a reference to the follower's table | That column | 0 | "a Ref in the SOURCE table shows the referenced record" |
| The source is a summary of the follower's table | 0 | 0 | "a groupBy widget selects its group (0,0)" |

- The engine stores any three numbers without checking them. The interface decides what the link does. Locked: `get-schema.test.ts`, "a stored link, read and given back unchanged", which stores links that the interface does not offer.
- The interface's own test of a link is `isValidLink`. It refuses a chart as a source, a custom widget's column that points to another table as a source, and attachments on either side. Upstream: `app/common/LinkNode.ts`.
- A circle of links is allowed only when every link in it is between widgets on the same table with both columns 0. Upstream: `app/common/LinkNode.ts`, `isValidLink`. Locked for a stored circle: `get-schema.test.ts`, "two widgets that follow each other".
- A summary widget can follow another summary of the same table that groups by a subset of its columns. The server does not offer this shape. Upstream: `app/common/LinkNode.ts`, `isValidLink`.
- Removing the source section sets the follower's `linkSrcSectionRef` to 0. Locked: `pages.test.ts`, "removing a link SOURCE leaves no dangling link".

## Summary tables

- The table is named `<Source>_summary_<Col>_<Col>`, with the column ids sorted. Upstream: `sandbox/grist/summary.py`, `encode_summary_table_name`.
- Do not find a summary by its name. Use `summarySourceTable` on the table and `summarySourceCol` on its group columns. Locked: `pages-diff.test.ts`, "a summary is matched by its source table and group columns".
- A second widget with the same group columns reuses the table. Upstream: `sandbox/grist/summary.py`, `_get_or_create_summary`.
- Grist adds `group`, `count` and a sum of each numeric column. Locked: `pages.test.ts`, "groupBy mints the summary table".
- If another summary of the same source has a formula column with the same id as a source column, Grist copies that formula in place of the sum. Upstream: `sandbox/grist/summary.py`, `_create_summary_colinfo`.
- Grist lets you group by a column called `group`, although every summary has a column of that name. The server refuses to make one and accepts one already stored. Locked: `pages.test.ts`, "a summary stored with group as its column".
- `AddColumn` on a summary table takes a formula column only. Upstream: `sandbox/grist/useractions.py`, `AddColumn`.
- Removing the last widget that shows a summary table removes the table. An undo restores it with its added columns. Locked: `pages.test.ts`, "takes a summary table no other widget shows".

## Charts

The section's fields, in order, are the axes. `options.multiseries` moves them:

| Field | Without `multiseries` | With `multiseries` |
|---|---|---|
| First | X axis | Splits the series |
| Second | A series | X axis |
| Later | A series each | A series each |

Upstream: `app/client/components/ChartView.ts`, the call to `groupSeries` and `_xAxisFieldIndex`.

- With `isXAxisUndefined`, no field is the X axis. Upstream: `app/client/components/ChartView.ts`, `_xAxisFieldIndex`.
- An empty `chartType` is a bar chart. Upstream: `app/client/models/entities/ViewSectionRec.ts`, `chartTypeDef`.
- `ChartOptions` lists the keys of a chart's `options`. Upstream: `app/client/models/entities/ViewSectionRec.ts`.

## Custom widgets

- `options.customView` is JSON text inside the JSON text of `options`, so it is encoded twice. Locked: `pages.test.ts`, "a custom widget stores its URL and access".
- It also holds the widget's own settings, such as `columnsMapping` and `widgetOptions`. Keep them when the URL stays the same. Locked: `pages.test.ts`, "a custom widget keeps its stored settings on the same URL".
- A widget from Grist's gallery has a `widgetId` and a null `url`. Upstream: `app/client/ui/CustomWidgetGallery.ts`. Locked for how the server reads it: `get-schema.test.ts`, "get_schema reads its widgets, and set_page given them back writes nothing".

## Fields and their order

- A field is a `_grist_Views_section_field` row. Its `parentPos` is a request, not an index: Grist places it among the fields of the whole document and may store another number. Send all the fields you reorder in one action. Locked: `pages.test.ts`, "field order".

## Sort and filters

- `sortColRefs` is a JSON list. A negative ref sorts from high to low, and flags make the entry a string, such as `"-5:emptyLast;naturalSort"`. Locked: `pages.test.ts`, "two sort flags are stored joined by".
- A filter is a `_grist_Filters` row with `viewSectionRef`, `colRef`, `filter` and `pinned`. `filter` holds `included`, `excluded`, or `min` and `max`. Locked: `pages.test.ts`, "sort writes signed colRefs with flags".
- A filter that has `min` or `max` ignores its values, and one that has `included` ignores `excluded`. Upstream: `app/common/FilterState.ts`, `makeFilterState`.
- `min` and `max` do nothing on a column that is not a number or a date. Upstream: `app/common/ColumnFilterFunc.ts`, `makeFilterFunc`.
- Values are compared with stored cells: a Date is seconds since 1970, a reference is a row id, and an empty reference is 0. Locked: `pages.test.ts`, "every kind of value a cell can hold is taken".
- On a list column, a value is one member of the list, not the whole list. Upstream: `app/common/ColumnFilterFunc.ts`, `makeFilterFunc`.
- An empty ChoiceList is matched by `""`, and an empty RefList by null. Upstream: `app/common/ColumnFilterFunc.ts`, `makeFilterFunc`.
- A bound can be relative to today, such as `[{"quantity": -7, "unit": "day"}]`. Locked: `pages.test.ts`, "two sort flags are stored joined by".

## Forms

- Until somebody saves the form's layout in Grist, its questions are the section's fields. After that, the section's own `layoutSpec` has `"type": "Layout"` and decides them. That format is not the page layout above. Locked: `pages.test.ts`, "a form takes columns until its layout is saved in Grist".

## Conditional formatting

- A rule is a hidden formula column, listed in the owner's `rules`. Its style is at the same index of `rulesOptions`, in the column's `widgetOptions`. Locked: `rules-wiring.test.ts`, "add_table with rules".
- Make the column with `["AddEmptyRule", tableId, fieldRef, colRef]`, then set its formula. With a `colRef` the rule belongs to the column, and with a `fieldRef` to that column in one widget. Upstream: `sandbox/grist/useractions.py`, `doAddRule`.
- A helper column that nothing refers to is removed before the call ends, although the call returns its ref. This is why `AddHiddenColumn` alone does not work. Probed: 1.7.17, `.claude/research/v6-architect-probes.md`, "Conditional formatting".
- With both refs 0 the rule belongs to the rows of the table. It is stored on the raw data section, with its style in that section's `options`. Locked: `rules-wiring.test.ts`, "lands on the raw section".
- `RemoveColumn` on the helper also takes it out of `rules`, but leaves `rulesOptions` as it was. Grist can give the ref to another column later, so do not keep it. Probed: 1.7.17, `.claude/research/v6-architect-probes.md`, "Conditional formatting". Upstream for `rulesOptions`: `sandbox/grist/useractions.py`, `doRemoveColumns`.

## Page order and removal

- `_grist_Pages.pagePos` orders the pages. A page moves when it takes a number between its new neighbours. Locked: `pages.test.ts`, "create_page position:0 puts the page first".
- `indentation` nests a page under the one before it, so a move can change which page is the parent of another. Locked: `pages.test.ts`, "a move that would nest a page elsewhere".
- Removing the `_grist_Views` row removes the page, its sections and their fields, and leaves the data. Locked: `pages.test.ts`, "cascades the whole view but leaves the underlying data table intact".
- When access rules deny a user a whole table, Grist sends that user its sections with `tableRef` 0 and a blank title but the true `parentId`, and still lets them remove the section. The server refuses. Upstream: `app/server/lib/GranularAccess.ts`, `CensorshipInfo` and `getCensorMethod`. Locked: `pages.test.ts`, "set_page with widgets and remove_page are refused".
- Removing a table removes its widgets, its summaries and each page left empty. Locked: `apply-spec.test.ts`, "remove_table takes its widgets, summaries and every page left empty".
- A new document has an empty `Table1` with columns `A`, `B` and `C`, each an empty formula column of type Any, and no rows. Probed: 1.7.14, `.claude/research/pages-phase-a-probes.md`, P-T1.
