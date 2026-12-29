# Writes, cell values and undo

Each fact ends with its source.

- **Locked** names a file in `tests/` and the test or `describe` block, by its opening words.
- **Upstream** names a file in grist-core, read at the version pinned in `scripts/grist-docker.ts`.
- **Probed** gives the version and the file that records the probe. No test locks it.

Contents: [socket](#the-socket), [document workers](#document-workers), [calls and trigger formulas](#calls-and-trigger-formulas), [change messages](#change-messages), [ids](#ids), [cell values](#cell-values), [filters and reads](#filters-and-reads), [type changes](#type-changes), [undo and history](#undo-and-history), [overlap](#overlapping-writes), [access rules](#access-rules), [on-demand tables](#on-demand-tables), [forks](#forks).

## The socket

- `openDoc` returns the metadata tables, so a schema read needs no further call. Locked: `transport.test.ts`, "openDoc exposes the meta tables".
- Grist drops the socket with no close frame for a refused API key, so the client sees the same close code, 1006, as for a lost connection. An error message has to name both causes. Locked: `transport.test.ts`, "a refused API key: Grist drops the socket".
- The socket does not parse strings unless the call passes `parseStrings: true`. REST `/apply` parses by default. Probed: 1.7.14, `.claude/research/v6-probe-results.md`, P1.
- With `parseStrings`, `"$5"` in a Numeric column is stored as 5. Locked: `transport.test.ts`, "P1 lock".
- An error from the engine arrives as text that starts with `[Sandbox]`. Locked: `transport.test.ts`, "A2 lock".
- `fetchPythonCode` leaves out the values of a choice column. They are only in the column's `widgetOptions`. Locked: `get-schema.test.ts`, "the choice values exist ONLY in the stubs".
- If the connection closes after a write is sent and before its answer, the write may be on the document. Locked: `apply-spec-validate-display-undo.test.ts`, "a write lost with the connection is reported as one that may be on the document".

## Document workers

A Grist with several servers opens each document on one of them, its worker. Grist Cloud is one. The probes of 2026-12-28 used a private document on a personal site there.

- Grist Cloud's home address accepts the socket and the API key, and answers `openDoc` with "Unknown method openDoc", for a fork too. Upstream for the text: `app/server/lib/Client.ts`, `_onMessageImpl`. Probed: Grist Cloud, 2026-12-28.
- A worker asked for a document that another worker holds answers "Doc belongs to a different DocWorker". Upstream: `app/server/lib/HostedStorageManager.ts`, `_claimDocument`. Probed: Grist Cloud, 2026-12-28.
- `GET /api/worker/<docId>` at the home address names the worker in `docWorkerUrl`. A server that opens the document itself, and has no `APP_DOC_URL`, answers `docWorkerUrl: null` and a `selfPrefix`. Upstream: `app/server/lib/AppEndpoint.ts`. Locked for the server: `grist-stub.test.ts`, "it opens at the address the lookup names, with the same headers" and "names no address, so the first refusal is reported".
- The lookup also names a worker for a document that does not exist. The worker then answers "document not found". Probed: Grist Cloud, 2026-12-28.
- `APP_DOC_URL` is the address Grist names for a worker, with its scheme and port kept. Upstream: `app/server/lib/DocWorkerIdentity.ts`, `deriveDocWorkerIdentity`, and `app/server/lib/requestUtils.ts`, `adaptServerUrl`.
- A single server with `APP_DOC_URL` set names an address too, and nothing need listen there: with `GRIST_SERVE_SAME_ORIGIN=true`, the default of the Docker image, or on a custom domain, Grist puts the host name of the request into it. So ask only after `GRIST_URL` has refused `openDoc`. Upstream: `app/server/lib/AppEndpoint.ts`, `stayHere`, `app/server/lib/requestUtils.ts`, `adaptServerUrl`, and `Dockerfile`. Locked for the server: `grist-stub.test.ts`, "one that GRIST_URL opens is never looked up".
- A worker takes the API key on the socket as the home address does. Its address names no org, so without the `Organization` header it opens no document. Probed: Grist Cloud, 2026-12-28.
- A fork has a worker of its own. It was not its document's in either of two forks, so the socket that made the fork could not open it. `DELETE /api/docs/<forkId>` at the home address deletes it. Probed: Grist Cloud, 2026-12-28. Locked for the server: `grist-stub.test.ts`, "a fork opens at its own worker".
- The server sends the API key to a worker only over https, or at the scheme, host and port of `GRIST_URL`. Locked: `grist-stub.test.ts`, "the address a worker lookup may send the API key to" and "an http address on another port gets no request".

## Calls and trigger formulas

A call is one `applyUserActions` with one or more actions. A trigger formula is a formula on a data column.

- A failed action reverts its whole call. The engine reverts the values, but keeps its list of cells still to compute, so the next call computes them. Upstream: `sandbox/grist/engine.py`, `apply_user_actions` and `_undo_to_checkpoint`.
- That list holds row numbers. After a refused call that added rows, the formula can run on whichever row next takes that number, such as a deleted row that an undo restores. Upstream: `sandbox/grist/engine.py`, `recompute_map`. The server's defence is locked by `apply-spec-validate-display-undo.test.ts`, "nor does a refused spec that adds rows".
- An upsert adds its new rows before it updates the matched ones, so Grist can refuse it after the add. Upstream: `sandbox/grist/useractions.py`, `BulkAddOrUpdateRecord`.
- An upsert can share a call only with other upserts and plain record changes. Grist refuses a call that also holds a schema or metadata action. Upstream: `app/server/lib/GranularAccess.ts`, `_assertOnlyBundledWithSimpleDataActions`.
- The engine protects a given value from its own trigger formula only while it runs that action. It clears the protection at the start of the next action in the call. Upstream: `sandbox/grist/engine.py`, `_prevent_recompute_map`.
- A new row runs the trigger formula of every column that the action leaves out, unless `recalcWhen` is 1. An explicit null counts as a value, so neither the formula nor the type's default fills the cell. Locked: `apply-spec.test.ts`, "BulkAddRecord returns its row ids; an omitted column takes its trigger formula". Upstream for `recalcWhen`: `sandbox/grist/useractions.py`, `doBulkAddOrReplace`.
- A formula with `recalcDeps` also runs over a value given to a new row. The server writes the value again in a second call, unless the formula is there to clean its own column. Upstream: `sandbox/grist/docactions.py`, `BulkAddRecord`. Locked for the server: `apply-spec.test.ts`, "a value given to a trigger column of a new row is kept".
- `recalcDeps` may include the column itself. Then the formula runs on a value typed into that column, which is how a column cleans its own data. Upstream: `sandbox/grist/useractions.py`, `recalcOnChangesToSelf` in `doBulkUpdateRecord`.
- `recalcWhen` on the column is 0 for new rows and changes to `recalcDeps`, 1 for never, and 2 for each manual change. `recalcDeps` is a list of column refs in the same table. Upstream: `sandbox/grist/schema.py`, `RecalcWhen`. Locked for the storage: `rules-wiring.test.ts`, "recalcWhen / recalcDeps land on the column".
- `AddColumn` and `AddTable` drop `description`. Send it afterwards with `ModifyColumn`. Upstream: `sandbox/grist/useractions.py`, `doAddColumn` and `doAddTable`.
- `ModifyColumn` replaces all of `widgetOptions`. The server merges the new keys over the stored ones. Locked: `rules-wiring.test.ts`, "formatting merge at the tool level".
- `AddColumn` shows the new column on the raw data widget, and on the record card if nobody has changed that. `AddVisibleColumn` also adds it, last, to every grid that shows the table, and to no card, chart, form or custom widget. Grist's REST API sends `AddVisibleColumn`, and so does the server for `add_column`. Grist's interface sends `AddColumn` and adds a field to the one widget in use. Upstream: `sandbox/grist/useractions.py`, `AddColumn` and `AddVisibleColumn`; `app/server/lib/DocApi.ts`; `app/client/models/entities/ViewSectionRec.ts`, `insertColumn`. Locked for the server: `apply-spec-validate-display-undo.test.ts`, "last in each grid, on no card, and with no helper column; the undo restores every field".
- `Calculate` runs whatever is waiting. If nothing changes, it takes no action number and answers `actionNum` 0. Upstream: `app/server/lib/Sharing.ts`, `trivial` in `_doApplyUserActions`.
- Two upsert records with the same key in one action fail with "require values must be unique". Upstream: `sandbox/grist/useractions.py`, `BulkAddOrUpdateRecord`.

## Change messages

Grist sends a `docUserAction` message to every client with the document open. The socket that made the write gets its own message, marked `fromSelf`, before the answer to the call. Upstream: `app/server/lib/DocClients.ts`, `broadcastDocMessage`, and `app/server/lib/Sharing.ts`, the call to `sendDocUpdateForBundle`.

- The message carries stored and calculated cells of every table, summary tables included. A cell in error is `["E", class]`, and a cell that leaves an error arrives as its value. Locked: `transport.test.ts`, "stored and calculated cells of every table".
- A rename carries both ids and no cells. A removal carries the errors it causes in other tables. Locked: `transport.test.ts`, "renames carry both ids and no cells".
- When one broken formula replaces another with the same class of error, no cell is sent. Read the column back to learn of it. Locked: `transport.test.ts`, "one broken formula for another of the same class sends no cell".
- When nothing changed, the list is empty. With access rules, no message comes at all. Upstream: `app/server/lib/GranularAccess.ts`, `_filterDocUpdate`. Locked: `transport.test.ts`, "nothing changed: empty without access rules".
- If an access rule fails while Grist filters the message, the message is `{ error }` although the write is stored. Locked: `transport.test.ts`, "an access filter that fails sends { error }".

## Ids

- `AddColumn` and `RenameColumn` strip a leading underscore. A column called `id` or `manualSort` is stored with a `2`. Locked: `apply-spec.test.ts`, "AddColumn and RenameColumn strip a leading underscore".
- A source column whose id a summary table already holds, such as `count` or `group`, is stored with a `2`, in any letter case. Locked: `apply-spec.test.ts`, "a source column id held by one of its summary tables".
- A table or column hidden by access rules still holds its id. Locked: `apply-spec.test.ts`, "a table or column id that something hidden holds".
- The column id follows the label unless `untieColIdFromLabel` is set in the same change. Locked: `apply-spec.test.ts`, "a label change keeps the column id".
- Renaming a source table or a group column renames the summary table. Removing a group column moves its widgets to the summary table of the columns that are left, and the old one is removed. Upstream for the removal: `sandbox/grist/useractions.py`, `doRemoveColumns`. Locked: `apply-spec.test.ts`, "after a rename or removal, later ops see the summary tables".
- A `Ref` column that `AddTable` makes before its target table exists stays broken after the table arrives. Locked: `apply-spec.test.ts`, "a Ref column AddTable makes before its target table exists".
- When a table is removed, a `Ref` data column that points to it and displays a typed column takes that type, and its cells keep what they showed. One that displays no column becomes Int and holds the row numbers. Upstream: `sandbox/grist/useractions.py`, `_convert_reference_col_for_deleted_table`. Locked for the first case: `apply-spec.test.ts`, "remove_table takes its widgets, summaries and every page left empty".
- Grist reuses row ids that a deletion or an undo frees. Locked: `apply-spec-validate-display-undo.test.ts`, "a second undo is refused".

## Cell values

`documentation/grist-data-format.md` defines the encodings. These are the points it does not make.

- An empty cell is 0 in Ref, false in Bool, and null or `""` elsewhere. An omitted Numeric column of a new row is 0, not null. Locked: `where.test.ts`, "a write refuses a filter or selects exactly the rows the read shows", and `apply-spec.test.ts`, "BulkAddRecord returns its row ids".
- `""` empties an Int or DateTime cell and is false in a Bool. `"5%"` is 0.05, and `"1,234"` is 1234. Locked: `apply-spec.test.ts`, "a text Grist reads is stored as the typed value".
- `"1,5"`, `"£5"` and `"12abc"` stay as text in a Numeric column, as `"3000000000"` does in an Int column. Locked: `apply-spec.test.ts`, "a text Grist cannot read as the column’s type is refused".
- Grist does not report a value that the cell already held, so a missing change is not proof that a text was read. Locked: `apply-spec.test.ts`, "a trigger column refuses a text Grist cannot read".
- A list whose first item is the choice `"L"` is stored as `["L", "L", ...]`. The first `"L"` is the list marker. Locked: `apply-spec.test.ts`, "a choice list that starts with the choice".
- An empty formula column of type Any becomes a data column with the first value written to it. An empty string does not count as a value. An Any column that is already a data column is never typed. Locked: `apply-spec.test.ts`, "an empty Any formula column is typed by the first action".
- A number in a Date or DateTime column is stored exactly as given. Locked: `dates.test.ts`, "a number is stored exactly in a Date and a DateTime column".
- A DateTime column made with no zone takes the document's zone, or UTC if the document names none. Locked: `dates.test.ts`, "a DateTime column created with no zone gets the document’s" and "a DateTime column is UTC in a document that names no zone".
- A formula set on a trigger-formula column leaves it a data column with its values. Locked: `apply-spec.test.ts`, "a formula set on a trigger-formula column".

## Filters and reads

- An unsorted read of `/records` is in row id order. The order that people see is `manualSort`. Locked: `where.test.ts`, "an unsorted read keeps row id order".
- Grist ignores a filter on a metadata table for a restricted editor and returns every row they may see. Locked: `where.test.ts`, "Grist ignores the filter on a metatable for a restricted editor".
- A filter compares stored values. A date, list or record that an untyped formula returns is not found by the value it reads as. Locked: `where.test.ts`, "a record, a date or a list an untyped formula returns".
- A time stored to the microsecond is shown to the millisecond, and the shown value does not find it. Locked: `where.test.ts`, "a time stored to the microsecond".
- A null filter finds the empty cells of a list column, which a read shows as `[]`. Locked: `where.test.ts`, "null finds every list cell a read shows as []".
- In SQL a list is JSON text, but a retype made outside this server or an undone removal can leave it as a binary blob, on which the JSON functions fail. Locked: `where.test.ts`, "fails on a list a retype or an undone removal left as a blob".

## Type changes

- `ModifyColumn` with a new type converts the raw values: a reference becomes its row number, not the text it showed. Upstream: `sandbox/grist/useractions.py`, `doModifyColumn`.
- `ConvertFromColumn` converts from what each cell shows, as Grist's interface does. Its source and target may be the same column. Locked: `retype.test.ts`, "a type change converts the values as Grist’s interface does".
- `ConvertFromColumn` ends with a `BulkUpdateRecord` of the column, so a trigger formula of the column can replace the converted values if another action follows. Upstream: `sandbox/grist/useractions.py`, `ConvertFromColumn`. The server's defence is locked by `dates.test.ts`, "a trigger formula overwrites neither its converted dates nor its text".
- `ConvertFromColumn` stores the values of its first cast before the metadata row that holds the new type, and those that its second reading changes after that row. Grist encodes a value by the type in its copy of the metadata, so many cells of the first cast are left as binary blobs. A read by table decodes them and SQL does not, so a JSON function fails on such a list. Upstream: `app/server/lib/DocStorage.ts`, `applyStoredAction` and `_encodeValue`, and `sandbox/grist/useractions.py`, `ConvertFromColumn`. Locked: `where.test.ts`, "fails on a list a retype or an undone removal left as a blob".
- When a column's SQL type changes, Grist decodes each blob in the column and stores it again if the new type has a plain form for it. So in the call that changes the type, the server also changes it to another and back, with two raw `ModifyColumn` doc actions, which copy the values and convert none. They run no trigger formula of the column, because each makes the column anew and drops what was waiting for it. Upstream: `app/server/lib/DocStorage.ts`, `_alterColumn`, `sandbox/grist/docactions.py`, `ModifyColumn`, and `sandbox/grist/engine.py`, `delete_column`. Locked: `retype.test.ts`, "SQL reads the converted cells, in every pair of types" and "and a trigger formula of the column does not replace them".
- The server sends no such pair for a change between two of `Int`, `Numeric`, `Date`, `DateTime` and `Ref`, which store a number alike, for a change to `Any`, or in an on-demand table. The pair ends its call. After a plain `ModifyColumn`, which otherwise shares a call with the schema operations that follow, that is one more action in the history. Locked: `compile.test.ts`, "a conversion is encoded again in its own call".
- The other type must have another SQL type or another empty value, or Grist does nothing. Where the two types have different empty values, Grist first writes the old one over the cells equal to it, which can make the text `"0"` the number 0. So the server goes through a type with the same empty value where there is one. Upstream: `app/server/lib/DocStorage.ts`, `_rebuildTableSql` and `_alterColumn`. Locked: `retype.test.ts`, "and text equal to the new type’s empty value stays text".
- `Int` and `Ref` go through `Any`, because each type with their empty value changes what formulas read, such as 3 to 3.0, or repairs nothing. On the way Grist stores unread text such as `"3000000000.0"` in plain form, which SQLite makes a number when the row is next written, so the server writes that text again after the call. Locked: `retype.test.ts`, "and text that is a number the new type cannot hold stays text".
- The group column of a summary table is left with blobs as its source column is, also when the source is a formula column. It has its source's type, but `Choice` for a `ChoiceList` and `Ref:X` for a `RefList:X`. Grist refuses a raw change that leaves it with any other type: "Internal schema different from that in metadata". Upstream: `sandbox/grist/summary.py`, `summary_groupby_col_type`, and `sandbox/grist/engine.py`, `assert_schema_consistent`. Locked: `retype.test.ts`, "and a grouped column made a list" and "and a grouped formula column whose type changes".
- Text that Grist cannot read as the new type stays as text, and the answer does not say so. Locked: `retype.test.ts`, "and unread text that is a number is still text once the document is reopened".
- The change gives the SQL column a new type but does not write those texts again. SQLite can turn the text `"3"` into the number 3 the next time the row is written, and in a reference that is a link to row 3. The server writes such text again on both sides of the change. Locked: `retype.test.ts`, "and is what an undo stores again".
- Between Date and DateTime, `ConvertFromColumn` also reads any text in the column as a date, loosely. The server writes the text back in the same call. Locked: `dates.test.ts`, "text an earlier operation left is kept too".
- `ApplyDocActions` stores a value as it is, with no reading of text or change of type. Upstream: `sandbox/grist/useractions.py`, `ApplyDocActions`.
- A column's conditional rules survive a type change, but their styles are in `widgetOptions` and go if you replace that. Locked: `rules-wiring.test.ts`, "a type change keeps the conditional STYLES aligned".
- The server refuses to group a summary table by an Attachments column, and to make a group column one. Locked: `pages.test.ts`, "groupBy on a column called group, or on Attachments", and `retype.test.ts`, "a column that a summary table groups by is not made Attachments".
- Grist cannot group a summary table by a `ChoiceList` value in an `Any` column. It fails with `CellError KeyError in referenced cell T_summary_A[3].A`, `unhashable type` or `OrderError Cell value not available yet`, and its memory no longer matches what is stored. Until a reload it can refuse every write, accept a write without storing it, and show refused writes in a read by table. This was run on 1.7.20 and 1.7.23. Grist 1.7.16 and 1.7.17 store the grouping and leave an error in the summary table's cells. It is open upstream as gristlabs/grist-core issue 2883, with a fix in pull request 2884. The server refuses the change of a grouped `ChoiceList` column to `Any`, and names the reload when Grist fails in another way. Upstream: `sandbox/grist/summary_helper.py`, `_recalc_rec_method`, and `sandbox/grist/engine.py`, `apply_user_actions`. Locked: `retype.test.ts`, "a ChoiceList column that a summary table groups by is not made Any", and `apply-spec-validate-display-undo.test.ts`, "Grist fails to group a summary table by a list in an Any column", which is skipped on a Grist that stores the grouping. "Grist has not shipped gristlabs/grist-core pull request 2884" goes red on a Grist that stores it without an error.
- A summary table that another client groups by an Attachments column fails in the same way, with `unhashable type: 'RecordSet'`. With no rows Grist stores the grouping, and then refuses a new row. Grist 1.7.16 and 1.7.17 store the grouping and the rows in both cases. Locked: `apply-spec-validate-display-undo.test.ts`, "a summary table that another client grouped by an Attachments column".

## Undo and history

- Every call between `startBundleUserActions` and `stopBundleUserActions` is an action of its own, with a number, a hash and a `linkId` to the one before. Locked: `apply-spec-validate-display-undo.test.ts`, "one call reverts a whole multi-op spec as one recorded undo".
- `applyUserActionsById` takes the numbers oldest first, checks each hash, and undoes them all in one new action. Locked: `transport.test.ts`, "A3 lock".
- An undo does not record what it undid unless the call passes `otherId`. The server passes the token's first action. Upstream: `app/server/lib/ActiveDoc.ts`, `_makeInfo`.
- Grist accepts the same undo twice. For a write that only updated cells, the second one would revert later work. The server refuses it by reading the history. Upstream: `app/server/lib/ActiveDoc.ts`, `applyUserActionsById`. Locked for the refusal: `apply-spec-validate-display-undo.test.ts`, "a second undo is refused".
- `getActionSummaries` returns at most the last 100 actions. Locked: `apply-spec-validate-display-undo.test.ts`, "a token older than the document’s last 100 actions is refused".
- By default Grist keeps the last 1,000 actions. It looks at every tenth action, and cuts back to 1,000 once there are more than 1,250. `GRIST_ACTION_HISTORY_MAX_ROWS` sets the number, and a limit on total bytes applies too. Upstream: `app/server/lib/ActionHistoryImpl.ts`, `_pruneLargeHistory`.
- An action that changes nothing still gets a number, and the next action links to it. Locked: `apply-spec-validate-display-undo.test.ts`, "among applies that do: Grist links the next apply to it".
- An undo that Grist refuses part-way can leave trigger formulas waiting, as any refused call can. Locked: `apply-spec-validate-display-undo.test.ts`, "an undo that Grist refuses part-way".

## Overlapping writes

- Two writes can fail each other with "Cannot start a bundle while one is already in progress", "Cannot read properties of null (reading 'isDirect')" or "no active bundle". After the first two, nothing is stored. Locked: `apply-spec-validate-display-undo.test.ts`, "two undos of one token at the same moment".
- "no active bundle" can come before or after the write is stored. `openDoc` returns a `log` of recent actions that access rules do not censor, and `fromSelf` marks your own. Locked: `apply-spec-validate-display-undo.test.ts`, "an apply: rolled back with the applies before it, though access rules censor the history".
- A refusal by access rules can make the next write fail with "no active bundle", whoever sends it. The test saw about one in four. Locked: `apply-spec-validate-display-undo.test.ts`, "a deletion that Grist fails because of the refusal just before it is sent again".

## Access rules

- Grist applies a write in the engine, checks the rules, and then undoes it if they refuse. That undo runs trigger formulas, and Grist stores what they change while it reports the refusal. Locked: `apply-spec-validate-display-undo.test.ts`, "a deletion refused for one row, by a user who may write to none".
- Grist treats an undo as best effort: it drops the actions that the user may not make and applies the rest. Upstream: `app/server/lib/ActiveDoc.ts`, `bestEffort` in `applyUserActionsById`.
- A rule that depends on row values withholds the action history, even from the owner: `getActionSummaries` answers with no actions and `censored: true`. Locked: `apply-spec-validate-display-undo.test.ts`, "access rules that depend on row values censor the history".
- A read leaves out the rows hidden from the user and does not say so. Locked: `where.test.ts`, "a restricted editor writes only what they are shown".
- A hidden cell in a row they can see arrives as `["C"]`. Upstream: `documentation/grist-data-format.md`.
- A document over its data limit accepts a call only if every action in it removes something or is an undo. Upstream: `app/server/lib/ActiveDoc.ts`, `deleteOnly` in `_applyUserActionsWithExtendedOptions`.

## On-demand tables

`_grist_Tables.onDemand` marks such a table. The server, not the Python engine, serves its rows from SQLite.

- The engine never loads the rows. Upstream: `app/server/lib/ActiveDoc.ts`, `pendingTableNames`.
- No trigger formula runs in the table. Locked: `apply-spec-validate-display-undo.test.ts`, "no trigger formula runs in an on-demand table".
- A formula that Grist cannot turn into SQL reads as `["E", "Formula not supported"]`. Locked: `validate.test.ts`, "an on-demand table is left out; a formula that a spec sets in one is checked".
- Filters run in SQLite. Null matches no row, and the text `"5"` finds the number 5, which is the reverse of an ordinary table on both counts. Locked: `where.test.ts`, "in an on-demand table null matches no row".
- `BulkAddOrUpdateRecord` goes to the engine, which has no rows to match, so it never finds one. Upstream: `app/common/AlternateActions.ts`, `splitByStorage`. The server's refusal is locked by `compile.test.ts`, "an upsert into an on-demand table is refused".
- Grist works out each action of a call from the table as it was before the call. Two adds in one call are given the same row ids, and two removals of one row both store it for the undo. Upstream: `app/common/AlternateActions.ts`, `_doBulkAddRecord` and `_doBulkRemoveRecord`. The split into calls is locked by `compile.test.ts`, "writes to an on-demand table share a call".
- An undo of several actions runs them oldest first, where the engine runs them newest first. An add and a removal of the same row therefore have to share a call. Upstream: `app/common/AlternateActions.ts`, `_doApplyUndoActions`. Locked for what the server sends: `apply-spec-validate-display-undo.test.ts`, "one token undoes an add and a deletion of the same row in an on-demand table".
- An undo reverts the schema changes of every action before any row change. So the values of a column that an earlier call added or renamed, and of a row deleted after such a call, are written under a name that the undo has already taken from the column. Grist refuses the undo, or, when another column had that name before, writes the values into that other column. Upstream: `app/server/lib/ActiveDoc.ts`, `applyActionsToDataEngine`. Locked: `apply-spec-validate-display-undo.test.ts`, "a column added, then filled in", "a column renamed, then a row deleted" and "two columns that swap names".
- The undo of an update holds only the columns that the update named, with the values they had before its call. So two calls that change different cells of one row are undone exactly, and two that change one cell are not. Upstream: `app/common/AlternateActions.ts`, `_doBulkUpdateRecord`. Locked: `apply-spec-validate-display-undo.test.ts`, "a spec that the undo takes back exactly carries no warning" and "one row changed by two calls".
- The undo of an add comes before the undo of a later change to the new row, which then finds no row and does nothing. Locked: `apply-spec-validate-display-undo.test.ts`, "a spec that the undo takes back exactly carries no warning".
- Undoing the removal of a column or of the table brings it back without its values, because the engine writes that undo from the rows it holds. Upstream: `sandbox/grist/docactions.py`, `RemoveColumn` and `RemoveTable`.
- That includes a formula column. SQLite keeps what the formula had made before the table went on demand, and what anyone types into a formula column that has no formula, where `isFormula` stays true. `/sql` shows both, and a table read shows neither. It works out a formula that Grist can turn into SQL, such as `$N`, `$R.Name` or `5`, and gives an error, such as "Formula not supported", for any other and for a column with no formula. Upstream: `app/server/lib/ExpandedQuery.ts`, `expandQuery`. Locked: `apply-spec-validate-display-undo.test.ts`, "a formula column removed".
- `ConvertFromColumn` changes the type and converts no cell. Locked: `dates.test.ts`, "an on-demand table, whose cells Grist does not convert, keeps every one".
- An undo of a change of type gives the SQL column its old type again and puts no value back. When anyone wrote the row in between, or writes it later, SQLite has turned its text into numbers or the reverse, as under [type changes](#type-changes). Upstream: `app/server/lib/DocStorage.ts`, `_alterColumn`. Locked: `apply-spec-validate-display-undo.test.ts`, "a DateTime that names no zone is given one".
- SQLite stores Text and Choice alike, then Int, Numeric, Ref, Date and a DateTime that names no zone, then Any and a DateTime that names its zone. An undo of a change between two that are stored alike is exact. Upstream: `app/server/lib/DocStorage.ts`, `_getSqlType`. Locked: `apply-spec-validate-display-undo.test.ts`, "SQLite stores Text as Choice".
- A Bool, a ChoiceList and a RefList are each stored in a way of their own, though SQLite gives the lists the type of Text, because Grist writes a value that does not fit the column's type as a blob. Upstream: `app/server/lib/DocStorage.ts`, `_encodeValue`.
- An undone update or deletion writes each value again as a read of the row gives it. The number 1 in a Bool, stored as a blob, comes back as the integer 1, and the text `["x"]` in a RefList comes back as a blob. A read shows both as they were. Upstream: `app/server/lib/DocStorage.ts`, `_decodeValue` and `_encodeValue`.
- A formula column of type Any that is made data, with no type given, becomes Text, whatever its cells hold, because the engine guesses the type from the rows it holds. Upstream: `sandbox/grist/useractions.py`, `_adjust_one_column_update`. Locked: `apply-spec-validate-display-undo.test.ts`, "an untyped formula column is made data".

## Forks

- A fork is a full copy. On a single server the socket that made it can open it, and with [document workers](#document-workers) it often cannot. Writes to it do not reach the document. Locked: `transport.test.ts`, "V4 lock".
- Close the fork before you delete it. Deleting one that the socket still has open hangs the calls after it. Probed: 1.7.14, `.claude/research/v6-probe-results.md`, V4.
- To check a deletion, call `openDoc` and expect "fork not found". `GET /docs/:forkId` still answers 200. Probed: 1.7.14, `.claude/research/v6-probe-results.md`, V4.
- A fork that shuts down closes the whole socket, not only its own document. Locked: `transport.test.ts`, "a fork shut down under its session closes the whole socket".
- `getFormulaError` gives the message and traceback of a cell in error, where a table read gives only the class. Locked: `transport.test.ts`, "V4 lock".
