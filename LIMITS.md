# Known limits of 3.1.0

This page lists the cases where the server reports success, but what is stored, read or restored is wrong.
It also lists what an undo does not restore. Every case was run on Grist 1.7.20, except the one under [Grist Cloud](#grist-cloud).
The last section gives [the rules for a spec](#rules-for-a-spec): what the server refuses, and how to write values and filters.

**[Grist]** marks Grist's own behaviour: Grist does the same when it gets the change without this server.

Some cases last until Grist loads the document again.
Grist unloads a document about 30 seconds after the last client closes it, and loads it when it is next opened.

## Writing values

- **[Grist]** An `Int` column keeps only the whole part of a number given as text. `"3.7"` is stored as 3, `"$5.50"` as 5 and `"5%"` as 0. Send the number itself: 3.7 is refused.
- An `upsert_records` key is cut in the same way. The key `"3.7"` on an `Int` column finds the row that holds 3 and overwrites it.
- **[Grist]** Text that is a plain number, such as `"3.7"`, is read as a day in a `Date` or `DateTime` column. It is stored as 7 March of the current year.
- **[Grist]** Grist reads date text that is not in ISO form with the column's date format first, which can swap day and month. `"2026-2-1"` in a `YYYY-DD-MM` column is stored as 2 January. Write `"2026-02-01"`.
- A whole number of 9007199254740992 or more, sent as a JSON number, is changed. In a `Text` or `Choice` column it becomes `9.00719925474099e+15`. In a `ChoiceList`, 9007199254740993 becomes 9007199254740992. Send it as a string.
- Text that Grist cannot read as the column's type is refused, except in one shape. A single record gives 0, `"0"` or false to an empty formula column with no type, and the text to a trigger column that recalculates. The text is then stored, or the cell is emptied.
- **[Grist]** An update that gives a trigger column the value it already holds can store the formula's result instead. This happens when the same update changes a column that the formula depends on.
- **[Grist]** Formulas read a `DateTime` column whose type names no time zone as New York time. Reads and writes through this server take it as UTC.
- **[Grist]** A blank document made with `grist_create_document` has the time zone UTC. `TODAY()` and `NOW()` follow the document's time zone, so a date can change at the wrong hour. No tool of this server sets the time zone: set it in Grist, in Document Settings.

## Changing a column's type

- **[Grist]** After a number column becomes `Text`, a formula such as `SUM(Deals.all.Amount)` gives 0. Validate reports no error.
- **[Grist]** A change to `Int` drops the fraction of every number, and the report does not say so.
- **[Grist]** A whole number that can be a day becomes that day of the current month when its column becomes a `Date`. For example, 5 becomes the 5th.
- **[Grist]** When a `DateTime` column that a summary table groups by becomes a `Date`, the summary keeps the time in its group column. A filter or join by the date then finds no row.
- An edit that another user makes while the change runs can be overwritten with the old value, and nothing reports it. This happens to a cell that holds a number as text, when its column changes to `Bool`, `Date` or `Ref`, or from one of them to any type but `Any`. The same happens when a `DateTime` column whose type names no time zone becomes any type but `Any` or another `DateTime`. It happens to a cell that holds a number too large for `Int`, such as 3000000000, when a `Text`, `Choice`, `Bool`, `Any` or list column becomes `Int`. It also happens to a cell that holds text, when a column changes between `Date` and `DateTime`.
- **[Grist]** Grist can fail when a summary table has to group by a list in an `Any` column. See [A summary table that groups by a list in an `Any` column](#a-summary-table-that-groups-by-a-list-in-an-any-column).
- **[Grist]** Setting `isFormula: true` with no formula empties the column.
- **[Grist]** A formula column that returns Python lists can be made into data with an empty formula, and then into a `ChoiceList`. It then stores pieces of Python text such as `['VIP'`.
- **[Grist]** In some time zones, a `Date` on which the clocks change becomes a `DateTime` at 23:00 the day before, or at 01:00. Sydney, Auckland, Jerusalem and Santiago do this.
- The text `[2]` in a column that becomes a `RefList` turns into a link to row 2 once Grist loads the document again.
- The text `3` in a column that becomes a reference can turn into a link to row 3 when its row is next written. This happens in on-demand tables and in rows that access rules hide from you. The report does not say so.
- In rows hidden from you, text that is a number too large for `Int`, such as `3000000000`, can turn into that number after a column becomes `Int`. The report does not say so.
- Both can also happen in a row you can read, when access rules stop the tool from storing that text in it. There the report says how many cells are at risk and what to do.
- One operation can make a formula column of type `Any` into data and also give it the type `Int`, `Ref`, `Bool` or `Date`. Text such as `3000000000` can then turn into a number, or in a `Ref` into a link, when its row is next written, and the report does not say so. SQL shows the number at once, but a read with `tableId` shows the text until Grist loads the document again.
- When a `Bool` or list column becomes `Any`, true and false read as 1 and 0, and a list reads as its text, once Grist loads the document again.
- A trigger formula that adds to its own value, such as `(value or 0) + 1`, can run twice in a row whose text the change has to store again.

### A summary table that groups by a list in an `Any` column

**[Grist]** Grist can fail when it has to group by such a list. The usual error is `CellError KeyError in referenced cell`.
Until Grist loads the document again, it can do any of these, in every table:

- refuse every write
- accept a write without storing it
- show refused writes in a read with `tableId`, while SQL shows what is stored

Grist 1.7.16 and 1.7.17 do not fail in this way: they store the change and leave an error in the summary table's cells, which the apply report lists in `formulaErrors`.

The server refuses to make a `ChoiceList` column `Any` when it can see that a summary table groups by it.
It cannot see these causes in advance:

- A `ChoiceList` column becomes `Any`, and a summary table is then grouped by it before Grist loads the document again.
- A `ChoiceList` column becomes `Any`, and access rules hide from you the summary table that groups by it.
- A summary table is grouped by an `Any` formula column that returns the value of a `ChoiceList` column, such as `$Tags`. When the table has no rows, Grist fails when a row is added.
- A summary table groups by an `Any` formula column that returns the value of a `Choice` column, and that `Choice` column becomes a `ChoiceList`.
- A summary table groups by a `Text` formula column that returns the value of a `ChoiceList` column, and that formula column becomes `Any`.
- An undo or rollback makes a grouped column `Any` again, or makes the column that a grouped `Any` formula returns a `ChoiceList` again.

Validate passes when the table has no rows, and when an earlier spec made the column `Any`.
Once Grist has failed, validate can still pass for other operations, because it tests a copy of what is stored.

To put the document right:

1. Before any other write or undo, have a user with edit access load the document again. They choose "Reload data engine" in Document Settings, or send `POST /api/docs/{docId}/force-reload`.
2. Make sure that the column that the summary table groups by is a `ChoiceList`, not `Any`. Then make your change, unless it was to make that column `Any`.
3. If an undo or a rollback failed, pass the undo token again in place of step 2. If it fails in the same way, reload again, remove the widgets that show the summary table, and pass the token once more. If Grist then refuses it because the summary table is gone, revert the changes with explicit operations.

Grist fails in the same way, with `unhashable type: 'RecordSet'`, when another client groups a summary table by an `Attachments` column:

- When the table has rows, Grist refuses the grouping and the writes that follow it. Step 1 is enough.
- When the table has no rows, Grist stores the summary table and then refuses a new row, also after step 1. After step 1, remove the widgets that show the summary table.

Grist 1.7.16 and 1.7.17 store the summary table and the new rows, and accept later writes.

## Updating and deleting by filter

- `update_where` and `delete_where` read the matching rows and then write. A row that another user changes in between is still updated or deleted, even when it no longer matches.

## Reading with SQL

### A zero total, or a filter that finds nothing

**[Grist]** Grist can store cells in a binary form that SQL cannot compare with a number or a text. The answer has no warning:

- `SUM(V)` is 0.
- `V = 5` finds nothing, and so does a comparison with a date, a text or true.
- `V > 4` finds every row and `V < 4` finds none, whatever the values.
- A join on a `Ref` column finds nothing.
- `json_each(V)` on a `RefList` column is refused with `malformed JSON`.

A column that holds data can be in this form when its type was changed by version 2.x of this server, in Grist's own interface or through Grist's API.
So can the group column of a summary table, when the column it groups by was changed in one of those ways.

A change of type made with 3.1.0 leaves neither in this form, except in these cases:

- a cell that was already in this form and still holds the same number, when its column changes between `Int` and `Ref`, from a `Ref` to one table to a `Ref` to another, or from one `DateTime` time zone to another
- a summary table that access rules hide from you
- a number that the new type cannot hold, which the cell keeps as text, such as 3 in a new `Bool` column, 99 in a new `Date` column, 99 in a new `Ref` column when there is no row 99, or 3000000000 in a new `Int` column
- a date from a `Date` or `DateTime` column in a new `Int`, `Numeric`, `Bool` or `Ref` column

These other changes made with 3.1.0 leave cells in this form:

- `remove_table`, in a `Ref` column that pointed to the table and showed a `Bool` column of it
- an undo, in a list column that `remove_column` had removed
- an undo or rollback, in a `ChoiceList` or `RefList` formula column whose type had been changed to `Text`, `Choice` or the other list type

These values are in this form whoever wrote them:

- an error
- true, false, a date, a reference or a list written to an `Any` column
- minus zero or `NaN` in a `Numeric` column

Read the table with `tableId`. That read, its `where` filter and formulas see the right values.

To put SQL right for a column that holds data, use `modify_column` to change it to the second type below, and then back.
This also puts right the summary tables that group by it. When a summary table groups by a formula column, change the formula column in the same way.
Each change can run a trigger formula that depends on the column.

| Column | Change it to |
|---|---|
| `Int` with no number format, or with a currency or percent format | `Numeric` |
| `Bool` | `Text` |
| `Choice` | `Text` |
| `Text` | `Choice` |
| `Date` | `DateTime:UTC` |

- Do not do this to an `Int` column with the scientific format. The change rounds the numbers to the digits shown, so 7654321 becomes 7654000.
- A `Bool` column loses its `Switch` or `CheckBox` widget, so set it again.

A number that a cell keeps as text, such as 3 in a `Bool` column, stays in the binary form.

For any other column that holds data, give each cell a different value, and then its right value.
Writing the same value again does not help, and neither does loading the document again.

### Other wrong answers

- **[Grist]** SQL holds a date as seconds since 1970, so `Day < '2021-01-01'` returns every row that has a date. Compare with a number: `Day < CAST(strftime('%s', '2021-01-01') AS INTEGER)`.
- **[Grist]** A misspelt column in double quotes returns its own name as text, not an error.
- **[Grist]** A cell that holds an error, or a value that does not fit its column, comes back as `{"type": "Buffer", ...}`. Read it with `tableId`.
- The SQL that the server suggests for finding one member of a list also returns a cell that holds the text `["Ann"]`.

## Reading with `where`

- A value that a read shows does not always find its cell. The known cases are in the description of `where`, which your client shows with the tool.
- An ISO date also matches a number equal to its seconds since 1970, whatever the column. `"1970-01-01"` matches 0, false and an empty reference.
- **[Grist]** Grist ignores `where` on a `_grist_` table when access rules limit what you can read, and returns every row you may see.

## Other reads

- **[Grist]** After some refusals a table reads as empty through `tableId` until Grist loads the document again. SQL still shows its rows. There are two known causes:
  - a rename that Grist refuses with `#lookup#`, in a spec that also removes the only column that calls `lookupRecords()` on the table with no key
  - an undo that Grist refuses with `UNIQUE constraint failed`
- A list `[0, 1]` that a trigger formula puts in a `RefList` column becomes the text `[0,1]` once Grist loads the document again.
- When a `Text`, `Choice`, `ChoiceList`, `DateTime` or `Any` column that a summary table groups by becomes `Bool`, `Date` or `Ref`, a cell can keep text such as `99`. The summary table holds the number 99 instead once Grist next writes the row of the summary table, for example when a total changes. `Bool` to `Ref` does the same. After a change to `Date` or `Ref`, the summary shows the text again once Grist loads the document again, in a row with a new id. The totals are right throughout.
- A formula that returns a dictionary with the keys `error` and `message` reads exactly like a cell in error.
- `grist_get_schema` leaves out a widget's link to a widget on another page, and does not say so.
- `grist_get_schema` does not return how a page's widgets are arranged, and does not say so. The arrangement is `layoutSpec` in `_grist_Views`, which SQL can read.

## Pages

- A page filter by an ISO date on a column of type `Any` is stored, but Grist shows no rows for it.
- Three kinds of widget link are stored although Grist's own menu does not offer them:
  - from a table to a summary of that table
  - from a summary table, named by its own id, to its source table
  - between a summary table and a column that refers to it
- **[Grist]** Removing a page that has two subpages puts the second subpage under the first.
- A form with a saved layout that is made a grid with fewer columns, and then a form again, still asks for the hidden column. That question no longer has a column behind it.
- A custom widget that `create_page` or `set_page` makes has no column mapping, and neither operation can give it one. Map its columns in Grist.

## Undo and rollback

An undo or rollback sends Grist the inverse of each write. It is not a restored copy of the document.

- An undo overwrites later edits to the cells it restores.
- Two undos sent at the same moment with one token can both be applied.
- A token that has been cut short is accepted when the cut is older than the document's last 100 actions. The undo then reverts only part of the spec.
- **[Grist]** Undoing a type change can run trigger formulas that depend on the column, and replace the values you gave those columns. A rollback does the same.
- **[Grist]** Undoing an update can replace a value typed into a trigger column with the formula's result. This happens when the update had calculated the value that was already stored.
- **[Grist]** After you undo a change from `Int` or `Numeric` to `Text`, a cell that held the text `7` can turn into the number 7. It does so once its row is written and Grist has loaded the document again.
- After you undo a type change of a `Bool`, `Date` or `Ref` column that a summary table groups by, the summary table can hold the number 7 where it held the text `7`. A rollback does the same. That summary row can get a new id when Grist loads the document again.
- **[Grist]** After you undo the change that gave a `DateTime` column a time zone, text that looks like a number turns into a number when its row is next written.
- **[Grist]** After you undo a type change, formulas that use the column can be wrong until Grist loads the document again. Undoing `Int` to `Numeric` leaves `SUM()` at 0, and undoing `Ref` to `Numeric` leaves an error in rows with an empty reference.

### On-demand tables

An undo does not restore an on-demand table exactly.
The report of an apply warns you when it can tell, but the report of `mode: "undo"` never does.

- A cell that the spec wrote twice comes back as it was between the two writes.
- A cell in a column whose type was changed earlier can come back in another form, such as `007` as 7. The apply does not warn about this.
- A value that does not fit its column comes back as one that does, such as the number 1 in a `Bool` column as true. The apply does not warn about this.
- A deleted row that someone had moved comes back where its row id puts it. The apply does not warn about this.

## Access rules

These cases need a document whose access rules limit the user of the API key.

- Access rules can stop part of an undo or rollback, and the report still says `reverted: true`. Its message tells you to check the document, but does not name the rows.
- A row or trigger column that is hidden from you comes back from an undo or rollback of its deletion with recalculated trigger values. The step does not say so.
- When Grist refuses to delete one of several rows, the rollback can recalculate trigger columns that you may not write. The message says so.
- `remove_table` on a source table, or `remove_column` on a column that a summary groups by, also removes or regroups a summary widget that is hidden from you. The step does not say so, and your own undo is refused. The document's owner can undo it with the same `undoToken`.
- Grist can refuse your undo of a type change that it let you make, when a rule stops you from changing a row that the change converted. The rule can test another column, or the text that the change left. The document's owner can undo it with the same `undoToken`.
- When you read a page as a limited user and a fuller user passes it to `set_page`, the columns hidden from you leave the widget.
- `filters: []` from a limited user also deletes filters on columns hidden from that user, and the step does not say so.
- An editor who may not see the access rules gets no rows from `_grist_ACLRules`, and nothing says that rows were withheld.

## Grist Cloud

- An apply that reaches a site's monthly limit of API calls part-way can stay part-applied. Grist refuses its rollback and its undo until the limit lifts. On 2026-12-28 the free personal plan allowed 3,000 calls a month for the whole site.

## Rules for a spec

A spec is the list of operations that one `grist_apply_spec` call carries.

### What the server refuses

Each of these is refused before the write, or rolled back:

- A value that the column would store as unusable text. Examples are a name in a `Ref` column, text with no digits in a `Numeric` column, and a date that does not exist. The message says how to put it right. [Writing values](#writing-values) gives the one exception.
- A list in a column that does not hold lists, which Grist would store as an error.
- An id that Grist would change: one that starts with an underscore, a column named `id` or `manualSort`, a new column id that a summary table of the same table already holds, or a `reverseCol` id that the referenced table already holds.
- An unknown column type, or a `Ref` to a table that does not exist yet. For two tables that refer to each other, add both tables first, then add each reference column with `add_column`.
- A change between `Date` and `DateTime`, when access rules can hide any of the table from you. The server has to read the text in the column to keep it.
- Records in one `add_records` that name different columns, when they would write to a column that has no type yet, as in a new document's `Table1`. Give the column a type first.
- An update or delete by filter that matches more rows than `maxRows`, and a `delete_where` with an empty `where`.

A new label does not change a column's id. Use `rename_column` for that.

### Dates and times

- Write a date as `"2026-01-31"`, and a time as `"2026-01-31T09:30"` or `"2026-01-31T09:30:00Z"`.
- A time without `Z` or an offset is in the column's time zone, or in UTC when the column's type names none. In a filter it is always UTC.
- A column created as `DateTime` gets the document's time zone. `DateTime:Europe/London` names another.
- A time zone needs its exact name in Grist's list, which dates from 2021. Kyiv is `Europe/Kiev`.

### Filters

- `where` has one form in `grist_query`, `update_where` and `delete_where`. Each column takes a value, or a list of values that means any of them, and a row must match every column.
- It compares with the value that the cell stores, not the text that it shows. It never looks inside a list. To find an empty list cell, use null. To find an empty reference, use 0, and to find empty text, use `""`. In an on-demand table, null finds nothing.
- `update_where` and `delete_where` match no row that `grist_query` would leave out, although [another user can change a row before the write](#updating-and-deleting-by-filter). They refuse four filters that `grist_query` takes: a value that the column's type does not store, anything but null on a `ChoiceList`, `RefList` or `Attachments` column, any filter on an `Any` column, and any filter but `id` in an on-demand table. For those rows, list them with `grist_query`, then write by row id.

### Adding records

- `add_records` returns the new row ids in the order of the records. Above 1,000 records it returns them as `[first, last]` ranges.
- A column that a record leaves out takes the default of its type, or the result of its trigger formula.
- Records that name different columns are written one set of columns at a time, which is slower. Give every record of a large load the same columns.

### Removing a summary widget

When you remove a summary widget, or its page, its summary table goes too if no other widget shows it.
The columns that you added to that table go with it. The undo token restores them all.

### How a spec uses the document's history

Each write is one action in the document's history, and an undo token works only while its last action is among the last 100.

- A spec of 100 writes or more uses up those 100 actions, so older tokens stop working.
- A spec of more than 1,000 writes is refused and rolled back, because Grist can drop the older history that an undo needs.
- A write that changes nothing still takes an action number.
- `applied` names only the first action of each step, so an `undoToken` can list more actions than `applied` shows.
- When a document has a formula that changes by itself, such as `NOW()`, a good token can be refused after Grist has refused an undo or a rollback.

These settings take writes of their own:

| Part of a spec | Writes |
|---|---|
| Each `update_where` | 1 |
| Records in one operation that name the same columns | 1, or 2 when they are new and give a value to a trigger column with `recalcDeps` |
| Each `description` on a new column, in `add_table` or `add_column` | 1 more |
| Each `visibleCol`, on a new column or in `modify_column` | 1 more |
| A column's `recalcWhen` and `recalcDeps` | 1 more for the two together |
| A column's `rules` | 2 more, however many rules there are |
| A `reverseCol` | 1 or 3 more |
| A new page | 2 or 3 |

Twelve `add_table` operations with such settings took 102 writes, so a dozen operations can use up the last 100 actions.

### Interrupted calls and timeouts

- A cancelled read stops. A cancelled apply is rolled back. A validate, an undo and `grist_create_document` run to the end.
- When the client closes the connection, or the process gets SIGINT or SIGTERM, the same happens to the calls that are running. The process then exits.
- When the client did not receive the result of a write, the server writes to stderr what you need to recover. That is the operations that committed, what the rollback did and the `undoToken`, or else the error.
- An apply and an undo have no timeout. If Grist stops answering, the process stays open until a second SIGTERM or a SIGKILL. Either one can stop a write part-way, with no rollback.
- A validate and `grist_get_schema` have no timeout either. On Node.js, a read whose WebSocket Grist has stopped answering can keep the process open after the client has gone, until a second SIGTERM or a SIGKILL. `grist_query` with `sql` can wait without limit for Grist to open the document, and then waits up to 30 seconds for the answer.
- `grist_get_workspaces`, `grist_query` with `tableId` and `grist_create_document` time out after 30 seconds. When `grist_create_document` times out, or its answer is lost or cannot be read, the document may exist. Check with `grist_get_workspaces` before you try again.
