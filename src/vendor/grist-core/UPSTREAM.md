# Vendored from grist-core

These files are copied verbatim (with tiny documented modifications) from
[gristlabs/grist-core](https://github.com/gristlabs/grist-core) and form the
canonical source for cell wire encoding, Grist column → Python/TypeScript type
mapping, UserAction verb shapes, REST API shapes, and CRUD-over-applyUserActions
abstractions. **Do not edit these files directly.**

## Pinned version

| | |
|---|---|
| Tag | `v1.7.13` |
| Commit | `586a286e47fffc07f16533fba4e66f6a5a44b689` |
| License | Apache-2.0 (grist-core) |

## Files

### Cell wire format (canonical wire codec)

| Vendored file | Upstream path | Consumer / purpose |
|---|---|---|
| `objtypes.ts` | `app/plugin/objtypes.ts` | Cell wire encode/decode (`encodeObject`, `decodeObject`); Reference, ReferenceList, GristDate, GristDateTime wrapper classes |
| `GristData.ts` | `app/plugin/GristData.ts` | `GristObjCode` enum, `CellValue` type, `RowRecord`/`BulkColValues` shapes. **Consumed by:** `src/schemas/cell-codecs.ts` |

### Python sandbox (formula authoring + UserAction extraction)

| Vendored file | Upstream path | Consumer / purpose |
|---|---|---|
| `useractions.py` | `sandbox/grist/useractions.py` | All 43 `@useraction`-decorated verbs. **Consumer:** `scripts/extract-useractions.ts` (Phase 4) generates `userActionReference` markdown for `grist_get_schema` response |
| `formula_prompt.py` | `sandbox/grist/formula_prompt.py` | Canonical Grist column → Python type mapping (`column_type`, `choices`, `values_type`). **Consumer:** `src/services/python-emit/column-type.ts` (ported algorithm + 21 golden tests) |

### TypeScript common types (canonical shapes for grist-mcp-client)

| Vendored file | Upstream path | Consumer / purpose |
|---|---|---|
| `DocActions.ts` | `app/common/DocActions.ts` | UserAction tuple types (`AddRecord`, `BulkUpdateRecord`, `AddColumn`, etc.) + type guards (`isAddRecord`, `isSchemaAction`) + helpers (`getTableId`, `toTableDataAction`). **Consumer:** Phase 3 npm client (`packages/client/`) for typed UserAction emission |
| `gristTypes.ts` | `app/common/gristTypes.ts` | Column-type parsing — `extractInfoFromColType` (parses `"Ref:Table1"`), `reencodeAsTypedCellValue`, `getReferencedTableId`, `isRefListType`, `isListType`, type predicates. **Consumer:** Phase 3 npm client for per-doc `.d.ts` emission |
| `schema.ts` | `app/common/schema.ts` | `SCHEMA_VERSION = 46` + `SchemaTypes` interface (system tables: `_grist_Tables`, `_grist_Tables_column`, `_grist_Views_section_field`, `_grist_Triggers`, etc.). **Consumer:** Phase 3 npm client for typed metadata table access |
| `ApiError.ts` | `app/common/ApiError.ts` | `class ApiError extends Error { status, details }` + error code types (`UserNotConfirmed`, `FormNotFound`, etc.). **Consumer:** Phase 3 npm client error handling |
| `roles.ts` | `app/common/roles.ts` | `BasicRole` type, role constants (`OWNER`/`EDITOR`/`VIEWER`), permission helpers (`canEdit`, `canView`, `isOwner`). **Consumer:** Phase 3 npm client for access-level checks |
| `Triggers.ts` | `app/common/Triggers.ts` | Webhook types: `WebhookFields`, `TriggerFields`, `WebhookSummary`, `WebhookSubscribeCollection`. **Consumer:** Phase 3 npm client `doc.webhooks.*` namespace |

### TypeScript plugin API (REST wire shapes + CRUD abstraction)

| Vendored file | Upstream path | Consumer / purpose |
|---|---|---|
| `DocApiTypes.ts` | `app/plugin/DocApiTypes.ts` | REST request/response wire shapes: `NewRecord`, `RecordsPost`, `RecordsPatch`, `RecordsPut`, `ColumnsPost`, `TablesPost`, `SqlPost`, `BulkAddOrUpdateRecordResult`. **Consumer:** Phase 3 npm client for REST endpoint typing |
| `TableOperations.ts` | `app/plugin/TableOperations.ts` | `interface TableOperations { create, update, destroy, upsert, getTableId }` + `OpOptions`/`UpsertOptions`. **Consumer:** Phase 3 npm client for typed CRUD abstraction |
| `TableOperationsImpl.ts` | `app/plugin/TableOperationsImpl.ts` | `class TableOperationsImpl implements TableOperations` — builds `BulkAddRecord`/`BulkUpdateRecord`/`BulkAddOrUpdateRecord` tuples; helpers `convertToBulkColValues`, `fieldNames`, `handleSandboxErrorOnPlatform`. **Consumer:** Phase 3 npm client — plug in a platform whose `applyUserActions` POSTs to `/apply` and get full CRUD-over-UserActions for free |

## Documented modifications

The files are kept byte-identical to upstream EXCEPT for the following, which
the drift detector (`npm run lint:vendor`) normalises before comparing:

### `objtypes.ts`
- Header comment added (lines noting this file is vendored)
- `import ... from "app/plugin/GristData"` → `import ... from "./GristData.js"` (NodeNext requires explicit `.js` extension; upstream uses tsconfig path mapping)
- `import isPlainObject from "lodash/isPlainObject";` removed; equivalent inline function added (we don't depend on lodash)

**No other vendored files have modifications.** The 9 TS files added in v4.0 Commit 2
(DocActions.ts, gristTypes.ts, schema.ts, ApiError.ts, roles.ts, Triggers.ts,
DocApiTypes.ts, TableOperations.ts, TableOperationsImpl.ts) are byte-identical to
upstream. They will be import-rewritten and consumed by `packages/client/` in Phase 3;
that consumption layer will be its own thin adapter rather than modifications to
the vendored copies.

## How to update

Manual process (no automation script yet):

1. Decide on a new pinned tag (use `git tag --list | grep ^v` in a fresh grist-core clone)
2. For each file in the table above, replace the vendored copy with the upstream version at the new tag
3. Re-apply the documented modifications to `objtypes.ts` (if applicable)
4. Update the Tag + Commit rows above
5. Run `npm run lint:vendor` to confirm the diff is clean
6. Run the full test suite to catch any wire-format behavior changes
7. Commit with: `chore: bump vendored grist-core to <tag>`

## Drift detection

CI runs `npm run lint:vendor` on every PR. It re-fetches each upstream file at
the pinned tag, applies the documented modifications, and diffs against the
vendored copy. Non-empty diff = either upstream changed (someone re-tagged) or
our vendored copy was edited directly (don't do that). Both warrant attention.
