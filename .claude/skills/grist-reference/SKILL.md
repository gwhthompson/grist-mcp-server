---
name: grist-reference
description: "Use this skill before changing or debugging how grist-mcp-server reads from or writes to Grist: UserActions, cell values, column types, formulas, undo bundles, access rules, on-demand tables, _grist_ metadata tables, pages, widgets, layouts, links, charts or filters. It holds the Grist behaviour that Grist's own docs leave out, names the test that locks each fact, and says how to read Grist's source and API docs at the pinned version. Use it even when the task only names a failing test or a Grist error message."
---

# Grist behaviour that this server depends on

Grist often reports success for a write that did something other than what was asked.
The facts below come first because missing one can lose data or make a report untrue.

Test files are in `tests/`. Where a test name is long, its opening words are quoted.
Find one with `grep -rn 'opening words' tests`.

## The facts that cost most, worst first

1. **A refused call leaves work behind.** After Grist refuses a call, the next write anyone makes can run trigger formulas over the rows that the refused call had reached, and replace values people typed. Upstream: `sandbox/grist/engine.py`, `_undo_to_checkpoint`. The server's defence is locked by `apply-spec-validate-display-undo.test.ts`, "a refused write leaves the trigger columns of the rows its spec had changed as they were".
2. **"no active bundle" does not mean that nothing was stored.** Grist can store a write and then answer with that error. Read the `log` that `openDoc` returns before you send anything again, and never resend an undo. Locked by `apply-spec-validate-display-undo.test.ts`, "a write Grist stores and then fails, because another undo overlapped it".
3. **Undoing a deletion recalculates trigger columns.** A column with `recalcDeps` gets its formula's result on the restored row, not the value it held, unless the undo also updates that cell. Locked by `apply-spec.test.ts`, "an undo runs a trigger with recalcDeps over a restored row, but not over a cell it also updates".
4. **Access rules can stop an undo without an error.** Grist drops the parts that the user may not make and records an undo all the same, even one that changed nothing. Locked by `apply-spec-validate-display-undo.test.ts`, "an undo or rollback that access rules stop entirely reverts nothing, and says so" and "a rollback that access rules stop in part does not claim the document is back as it was".
5. **An on-demand table follows other rules.** Grist's Python engine does not hold its rows, so no trigger formula runs, a null filter matches nothing, an upsert finds no match, and an undo runs in the wrong order. Read the on-demand section of `references/wire-facts.md` before you touch one. Locked in part by `where.test.ts`, "in an on-demand table null matches no row".
6. **Text that Grist cannot read as the column's type is stored, not refused.** `"N/A"` stays as text in a Numeric column, and `"1e400"` empties the cell. Grist reports success for both, and the server turns each into a refusal. Locked by `apply-spec.test.ts`, "a text Grist cannot read as the column’s type is refused, and the spec rolled back".
7. **A value given to a recalculating trigger column survives only in the last action of its call.** Another action after it, even on another row, lets the formula replace the value. Locked by `apply-spec.test.ts`, "a value given to a trigger column outlasts its recalculation only in the last action of a call".
8. **The first action that writes a value types an empty formula column of type Any.** `"1001"` then `"N/A"` in two actions makes the column Numeric, and in one action makes it Text. Locked by `apply-spec.test.ts`, "an empty Any formula column is typed by the first action that writes a value".
9. **Grist changes an id that is taken and reports success.** It adds a `2`, or the next free number, compares ids in any letter case, and counts the ids of tables that access rules hide and of columns in summary tables. Use the id in the return value. Locked by `apply-spec.test.ts`, "a table or column id that something hidden holds fails the spec" and "a source column id held by one of its summary tables is stored with a 2".
10. **Several updates of one row in one action can lose the last.** `BulkUpdateRecord` compares each value with the cell as it was before the action and drops the equal ones. Locked by `apply-spec.test.ts`, "BulkUpdateRecord drops a value equal to the one stored before it".
11. **Removing a widget leaves it in the page's `layoutSpec`.** Rewrite the layout in the same call. Locked by `pages.test.ts`, "removes an undeclared widget: fields cascade AND the stale layout leaf is rewritten".
12. **Under `multiseries`, the first chart field splits the series and the second is the X axis.** Without it, the first field is the X axis. Read in `app/client/components/ChartView.ts`. `mcp-surface.test.ts`, "columns gives the axes of a multiseries chart", locks only the tool's description of it.
13. **A write with no change messages is not a failed write.** With access rules, Grist can send none, or `{ error }`, for a write it stored. Read for none in `app/server/lib/GranularAccess.ts`, `_filterDocUpdate`. Locked for `{ error }` by `transport.test.ts`, "an access filter that fails sends { error } for an action Grist has stored".

## Which reference to load

- Load [references/wire-facts.md](references/wire-facts.md) for a change to `src/ws.ts`, `src/compile.ts`, `src/validate.ts`, `src/tools/apply-spec.ts` or `src/tools/query.ts`, or for a fault in a write, a cell value, a type change, an undo, an access rule or an on-demand table.
- Load [references/pages-widgets.md](references/pages-widgets.md) for a change to `src/tools/pages.ts` or `src/rules.ts`, or for a fault in a page, layout, widget, link, summary table, chart, sort, filter, conditional format or form.

## How to read Grist at the pinned version

The pinned version is the tag in the `GRIST_IMAGE` constant in `scripts/grist-docker.ts`.
Read it there each time, and put it in place of `VERSION`:

```bash
gh api 'repos/gristlabs/grist-core/contents/PATH?ref=vVERSION' -H 'Accept: application/vnd.github.raw'
```

`PATH` is one of the files below. Do not read a local checkout of grist-core unless it is at that tag.

| Subject | File that decides |
|---|---|
| Cell values and their encoding | `documentation/grist-data-format.md` |
| `_grist_` metadata tables and their columns | `app/common/schema.ts` |
| What each UserAction does | `sandbox/grist/useractions.py` |
| When a formula runs | `sandbox/grist/engine.py` |
| What an undo stores | `sandbox/grist/docactions.py` |
| Storing, refusing and answering a call | `app/server/lib/Sharing.ts`, `app/server/lib/ActiveDoc.ts` |
| Access rules | `app/server/lib/GranularAccess.ts` |
| Which server opens a document | `app/server/lib/AppEndpoint.ts` |
| On-demand tables | `app/common/AlternateActions.ts`, `app/server/lib/OnDemandActions.ts` |
| Page layouts | `app/common/BoxSpec.ts` |
| Charts | `app/client/components/ChartView.ts` |
| Links between widgets | `app/common/LinkNode.ts` |

The REST API is described in `api/grist.yml` in the repository `gristlabs/grist-help`.
That repository is not tagged by Grist version, so the file describes the newest API.
Check a route against the pinned source or a test before you rely on it.

## Adding a fact

Give every fact in the reference files one source: a test that locks it, a recorded probe with its Grist version, or a file read at the pinned version.
Prefer the test. If you have none of the three, leave the fact out.
