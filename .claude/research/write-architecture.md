# grist_apply_spec write-path architecture (target)

Designed against the 7 verified failure modes (engine-source-crawled + live-wire-probed 2026-06-02).
Source: 4-architect judge-panel + 3 adversarial judges, synthesised. Batch 1 (envelope gate) shipped.

## The shape: one type-narrowing write spine

Every mutation lowers through the SAME chain. Each arrow is total and narrows the type; a stage
can't be skipped because the next stage's input is mintable only by the previous stage's sole constructor.

```
Operation  ⊋  FieldSet  ⊋  EncodedFields  ⊋  HomogeneousCols  →  UserActionTuple  →  EnvelopeProof  →  AppliedStep
   parse       intent        validate+encode     group/transpose      emit            apply+gate         report
```

Three brands, each guarding a distinct verified data-loss site, each with ONE `as`-cast constructor
policed by a CI grep:

| Brand | Sole constructor | Closes |
|---|---|---|
| `FieldSet` (own-keys map; no bare null; `{$clear}` sentinel) | `fieldSetFromInput` (write-only `WriteCell` schema) | FM5 omit-vs-null (root of FM1) |
| `EncodedFields` (unique-symbol required brand) | `encodeChecked(fs, types)` — throws on type mismatch | FM4 AltText, FM6 where-encoding |
| `HomogeneousCols` | `transpose()` inside `groupRecords` over one proven-homogeneous bucket | FM1 blanking (compile error) |

The emitter and the response gate live at the NARROW end of the chain; the wide dangerous
representations (bare `BulkColValues`, unvalidated `CellValue`) are out of their reach.

## Failure-mode ledger

| # | Mode | Disposition | Mechanism |
|---|---|---|---|
| 1 | Union-transpose blanks unnamed columns | **✅ DONE — structurally-impossible (compile error) at the WIRE boundary** | `HomogeneousCols` brand minted only by `homogeneous()` (record-grouping.ts). **Adversarial review (16-agent) caught that branding only the builder PARAMS left a hole: the wire action types were unbranded, so a ragged map reached the serializer by literal object/tuple construction with NO cast.** FIX: the brand now sits on the WIRE types themselves — `BulkUpdateRecordAction.columns`, `BulkAddOrUpdateRecordAction.require/.fields`, AND the `UserActionTuple` slots — so builder call, literal object, and raw tuple are ALL compile-errors. Re-proven: the reviewer's exact exploit (ragged object + raw tuple) → 4× `TS2322`. Producers forced through `homogeneous()`: deleted the dead per-row `buildBulkUpdateRecordAction`; routed `pages-builder.ts` metadata write through the minter. `transpose` now THROWS on a missing key (was silent `?? null`). `check-brand-casts.sh` hardened: path-anchored exclusion (not whole-line substring), whitespace-tolerant, scans tests/ too. `add_records` (BulkAddRecord) intentionally exempt. `?? null` for explicit-null KEPT (the deferred `$clear` FM5 decision) |
| 2 | Success ≠ intent (null-return ops) | **accepted, made honest** | BulkUpdate/Remove/Modify return `null` on the wire — irreducible. Gate claims nothing for them; `mode:'validate'` fork is the only pre-write truth. Read-after-write rejected (#29) |
| 3 | Two divergent write paths | **✅ DONE (#27a) — single path** | Deleted `domain/operations/records.ts:updateRecords` + `tools/bulk-update-where.ts` (folded into `apply_spec` update_where/delete_where, dryRun preserved + extended to deletes; 6→5 tools). Remaining: import-lint forbidding `/apply` POST outside `applyTuples` (#27b) to make a second emitter un-reintroducible |
| 4 | Type-blind value → silent AltText | **✅ DONE (#28) — static reject, brand-enforced, live-locked** | `encodeChecked(fields, types, tableId)` (cell-codecs.ts) throws on statically-decidable mismatch AND mints the `EncodedFields` brand that every record builder demands, so an unvalidated value can't reach emit (negative-compile-proven; `check-brand-casts.sh` confines the sole cast). Reject rules are ZERO-false-positive, locked to a live probe (digitless→Numeric/Int; out-of-32-bit→Int; non-{true,false,yes,no,1,0,""}→Bool; string/non-int→Ref; string→RefList; unknown col→throw) — coerced strings ("$5","1,234") MUST pass. Live-validated v1.7.13. Dangling-Ref + locale-dependent coercions stay the `validate` fork's job, not pre-encode |
| 5 | Omit vs set-null conflated | **structurally-impossible (if $clear adopted)** | Write-only `WriteCell` drops bare null + adds `{$clear:true}`; `FieldSet` own-keys only. Must FORK a write schema — `CellValueInputSchema` (api-responses.ts:13) is read-shared and keeps `z.null()` |
| 6 | Ref-by-display-text where → silent 0-match | **✅ DONE (#28) — filter encodes + type-validates** | `buildFilter` (apply-spec.ts) validates every where-value through `validateForColumn(..., 'filter')` then encodes it before the records read; a Ref-by-text (or digitless-Numeric / unrecognized-Bool / unknown-column) filter now THROWS with a filter-framed "can never match — silent 0-match" message instead of returning 0 rows. The second raw filter builder is gone (bulk-update-where.ts deleted under #27a). Live-validated |
| 7 | Reported requested id ≠ engine-resolved id | **✅ DONE (#28) — resolved id read AND used** | add_table/add_column/rename_* read the engine-resolved id off the retValue (`rv.table_id`/`rv.columns[i]`/`rvc.colId`/bare string), report it as `resolvedTableId`/`resolvedColId`, AND target the visibleCol follow-up apply at the resolved id (a stale requested id would mis-fire/500 on collision). `RET_SHAPE` gained the `addTable` arm + tightened addCol assertion (apply-response.ts). Live-validated: People→People2 collision reports "People2" |

## Modules after

- **DELETE** `services/action-builder.ts` (~416 LOC; 12/14 builders single-caller thin wrappers), `services/action-serializer.ts` (~104 LOC; 1:1 object→tuple, folded into inline `emitTuple`), `domain/operations/records.ts` (~102 LOC; divergent gate-bypassing path), `tools/bulk-update-where.ts` (~186 LOC; = the `update_where` op) + its registry entry.
- **NEW** `schemas/write-cell.ts` (small): `WriteCell`, `FieldSet`, `fieldSetFromInput`.
- **EXTEND** `schemas/cell-codecs.ts` (`encodeChecked` mints `EncodedFields`, throws), `services/record-grouping.ts` (brand the transpose; delete `?? null`; `assertWidths`→private), `validators/apply-response.ts` (+`AddTable` arm), `tools/apply-spec.ts` (inline `emitTuple`; absorbs the deleted hops — one long linear switch).
- **NEW lint** (CI grep): brand symbols outside their minter file; `/apply` POST outside `applyTuples` (exempt `declarative-layout/`).
- **Net LOC strongly negative** (~800 deleted, 2 module hops gone) minus one small schema file.

## Migration (each gate-verified; ★ = mandatory live-wire test)

1. **#26 brand `HomogeneousCols`** — brand transpose return; builders demand it; delete `?? null`; `assertWidths`→private. ★ heterogeneous update batch must not blank an unnamed column.
2. **#27a converge** — delete `domain/operations/records.ts:updateRecords` + `tools/bulk-update-where.ts` + registry entry. ★ `update_where` reproduces old `bulk_update_where` behavior, through the gate.
3. **#27b collapse hops + lint** — inline `emitTuple`; delete builder/serializer + `buildBulkUpdateRecordActionRaw` + dead `buildAddHiddenColumnAction`; add import-lint. Pure refactor (gate only).
4. **#28a encode-validation + where-encoder** ✅ DONE — `encodeChecked` throws + mints `EncodedFields`; add/update/upsert/update_where all routed through it; `buildFilter` type-validates the where path (`'filter'` context). ★ string→Numeric errors pre-write; Ref-by-text where errors not 0-matches — both live-confirmed.
5. **#28b `$clear` + write-only schema** (FM5) — DEFERRED decision point (see residue). ★ `$clear` blanks; omit leaves untouched. Breaking input change → manifest/README regen.
6. **#28c resolved ids** (FM7) ✅ DONE — +`addTable` arm in `RET_SHAPE`; report AND use engine-resolved ids (visibleCol follow-up retargeted at the resolved id). ★ collision-suffix reports engine's id — live-confirmed (People→People2).
7. **Final** — regen, full gate, all-7-modes live integration matrix on the fork.

## Honest residue (where it stays un-clean)

- **FM2 irreducible** — the wire withholds update/remove counts; the spine makes over-claiming uncodable but can't manufacture truth. `validate` fork is the workaround (costs /copy + DELETE per dry-run). A mandatory read-after-write would double every write's I/O for what `validate` already buys — slop.
- **FM4 residue** — dangling-Ref/engine coercion can't be caught pre-encode without a per-Ref SQL read that's TOCTOU-exposed; `encodeChecked` catches statically-decidable cases, fork catches the rest.
- **`$clear` UX tax** — a breaking input change the model must learn. The brand alone (FM1) already closes the data-LOSS; per-record omit/null already work correctly through the grouper. `$clear` buys representational unambiguity, not safety → deferrable.
- **Brands degrade to discipline at any `as`/`any` seam** — the CI grep + import-lint are what make "structural" real; without them every guarantee is one careless cast from re-opening. Non-negotiable, not polish.
- **apply-spec.ts grows** — inlined `emitTuple` trades a bigger tool file for deleting 2 module hops + the divergent path. Intended.
