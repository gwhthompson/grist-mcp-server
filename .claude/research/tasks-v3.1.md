# Grist MCP v3.1 — Task list export

**Exported:** 2026-05-15 (post Tasks #28 and #29 completion)
**Source:** Claude Code Task tool (TaskGet for each ID)
**Plan file:** `/Users/george/.claude/plans/investigate-what-changes-have-whimsical-acorn.md`

This file is the persistent fallback in case the Task tool state doesn't survive `/clear`. If you need to recreate the tasks in a fresh session, run `TaskCreate` against each entry below.

---

## #27 — Coherence cleanup pass (Layer E) — pending

Fix the regressions, dead code, and cross-cutting duplication the audits identified:

**From v3 plan audit:**
1. Remove module-level mutable `batchContext` in `src/tools/manage-pages.ts:77,687,691` — regression of pattern earlier commit 14f8499 removed
2. Delete dead `kind: 'standard' | 'paginated' | 'batch'` discriminator in `src/tools/factory/types.ts:88,108,138` — every caller `Omit`s it
3. Standardize `core: true` flag placement — pick one home (inline definition vs registry spread), apply uniformly across all 13 tools
4. Resolve `IGristClient` phantom interface in `src/services/grist-client.ts:25` — either delete (one implementation, no abstraction value) or formalize back into `src/ports/`
5. Inline `src/tools/pages/shared.ts` (38 LOC, 1 caller) into `manage-pages.ts` per CLAUDE.md single-caller rule
6. Inline `src/domain/operations/base.ts` (13 LOC, one function) into `records.ts` + `schema.ts`

**From Task #28 vendoring review (deferred cross-cutting cleanup):**
7. Migrate hardcoded GristObjCode letters to use the vendored enum:
   - `src/schemas/api-responses.ts:6` — `KNOWN_OBJ_CODES = new Set(['L', 'l', 'O', 'D', 'd', 'S', 'C', 'R', 'r', 'E', 'P', 'U', 'V'])` → use `Object.values(GristObjCode)`
   - `src/schemas/api-responses.ts:13,15,17,20,25` — CELL_DECODERS lookup keys
   - `src/types/grist-cell-formats.ts:19,28,68,85` — `value[0] === 'L'` checks, `['L', ...items]` literals
   - `src/tools/reading.ts:314` — `GRIST_MARKERS = ['L', 'D', 'E', 'P', 'C', 'S', ...]`
   - `src/validators/column-type-validators.ts:166,194,212` — `value[0] === 'L'`, `value[0] === 'R'`
   - `src/validators/data-integrity-validators.ts:288,321` — `value[0] === 'L'`
8. Resolve duplicate decode paths:
   - `src/types/grist-cell-formats.ts` (~113 LOC) duplicates `cell-codecs.ts` logic with different abstraction style. Pick one — likely delete `grist-cell-formats.ts`, migrate `src/services/rule-utilities.ts:237-244` to use `cell-codecs.ts`
   - `src/schemas/api-responses.ts` has `decodeCellValue`, `decodeRecord`, `decodeRecords`, `CELL_DECODERS`, `KNOWN_OBJ_CODES`, `warnUnknownCode` — duplicates `decodeFromApi` from `cell-codecs.ts`. Header comment at `:96-97` says these were "removed" but they're still exported and called from `reading.ts:193` and `records.ts:92`. Delete them, route callers through `decodeFromApi`.
9. Rename to disambiguate `CellValue` types:
   - `src/types.ts:54` — narrow user-facing `CellValue` → rename to `UserCellValue` (used in `UserActionTuple`, `BulkColValues`)
   - Vendored `src/vendor/grist-core/GristData.ts:46` — keep as canonical `CellValue` for wire shape

**Estimated:** ~2 days.

---

## #28 — Vendor grist-core canonical sources (Layer A) — ✓ completed

Pinned to grist-core `v1.7.13` (commit `586a286e47fffc07f16533fba4e66f6a5a44b689`).

Delivered:
- `src/vendor/grist-core/objtypes.ts`, `GristData.ts`, `useractions.py`, `formula_prompt.py`
- `src/vendor/grist-core/UPSTREAM.md` documenting the 3 documented modifications to objtypes.ts
- `scripts/check-vendor-drift.sh` (bash-3.2 compatible, parallel curls, ignores documented mods)
- `npm run lint:vendor` in package.json
- `biome.json` and `tsconfig.json` excludes for `src/vendor/`
- `src/schemas/cell-codecs.ts` now imports `GristObjCode` from vendored `GristData.ts`

**NOT done (deferred to #27):** migration of 9+ other files that hardcode the GristObjCode letters; deduplication of `grist-cell-formats.ts` and `decodeCellValue` in api-responses.ts.

---

## #29 — Port column-type mapping algorithm to TS (Layer A) — ✓ completed

Delivered:
- `src/services/python-emit/column-type.ts` — byte-identical port of `formula_prompt.column_type` + `choices` (vendored at `src/vendor/grist-core/formula_prompt.py:17-51`)
- `tests/unit/python-emit/column-type.test.ts` — 21 golden tests from `test_formula_prompt.py:116-128`, all pass
- `src/services/schema-synth.ts` refactored to delegate to the new module (deleted duplicate logic)

---

## #30 — Build static grist_transport.py (Layer C) — pending

One Python file, hand-maintained, shipped verbatim with every doc. The agent's foundation for host-side orchestration AND schema authoring.

File: `src/python-client/grist_transport.py` — actual Python, embedded in TS as a string constant.

**Transport layer:**
1. `Doc(api_key=, base_url=, doc_id=)` class — auth from env `GRIST_API_KEY` / `GRIST_BASE_URL` if not passed
2. `doc.sql(query, args=None) → list[dict]` — uses `?cellFormat=typed`, decodes values mechanically via `GristObjCode` tags
3. `doc.records.read/add/update/upsert/delete(table_id, ...)` — table-by-string generic accessors, auto-batched at MAX_BATCH=500
4. `doc.bulk_update_where(table, where=, set=, max_rows=, dry_run=)` — composes SELECT→PATCH server-side equivalent
5. `doc.apply_user_action([...])` — escape hatch for raw UserActions
6. `doc.schema() → dict` — compact JSON schema dict for runtime introspection
7. Wire decoder/encoder using `GristObjCode` tags
8. Exception hierarchy: `GristError` → `GristAPIError`, `GristValidationError`, `GristNotFoundError`, `GristSchemaStaleError`, `GristAuthError`

**Schema DSL layer (added per friction-points audit):**
9. `@table` decorator — walks class attrs, registers `__grist_table__` spec
10. `column(type_repr, *, label=, description=, format=, **widget_kwargs)` factory
11. `choice(*values)`, `ref(target)`, `reflist(target)`, `formula(return_type, body)` helpers
12. `ref()` and `reflist()` accept class OR string — module registry resolves forward refs at apply time
13. `_grist_type(type_repr)` mapper using ported `formula_prompt.column_type` algorithm
14. `doc.apply_schema(tables: list[type])` — **single atomic /apply call** with widgetOptions/label/rules inline on AddTable column dicts (per friction-points audit: `/apply` is atomic; AddTable accepts these fields inline). Only `description` and `reverseCol` linking need tail-batched UpdateRecord actions, included in the same POST.
15. `doc.dry_apply_schema(tables)` — returns the planned UserAction list WITHOUT sending
16. `doc.add_column(table_cls, name, col_spec)`, `doc.modify_column(...)`, `doc.rename_column(...)`, `doc.drop_column(...)` — explicit edit methods

**Validation strategy** (three layers, per audit):
- Construction-time: `column(choice('a', 'b', 'c'))` validates Choice values are strings, no dupes
- Emission-time: `dry_apply_schema()` returns plan as data
- Optional pre-flight: `doc.dry_apply_schema(..., probe=True)` fetches current schema, returns `list[Conflict]` alongside planned actions

**Only deps:** `requests`, stdlib (`datetime`, `os`, `typing`, `dataclasses`, `inspect`, `json`).

**Estimated:** ~3 days. ~350-400 LOC.

---

## #31 — Build Pydantic models + Doc accessor emitter (Layer C) — pending

TS module that generates `grist_models.py` (Pydantic classes for ORM-style typed access) and the reverse-emitted DSL form.

Directory: `src/services/python-emit/`
- `index.ts` — orchestrator `emitPythonPackage(tables, meta_columns, schemaActionNum, docId)`
- `column-type.ts` — already exists (from Task #29)
- `emit-models.ts` — one Pydantic class per table; `Field(frozen=True)` for formula; `Literal[...]` for Choice; `int` for Ref; `list[int]` for RefList; `Optional[T]` for nullable
- `emit-dsl.ts` — emits the DSL form joining `fetchPythonCode` output with `_grist_Tables_column` metadata. Tarjan SCC determines class-ref vs string-ref ordering.
- `topo-sort.ts` — Tarjan SCC (~25 LOC)
- `identifier-safety.ts` — Python keyword collisions, filter `gristHelper_*`

Snapshot tests against 3 fixture docs (simple, refs+formulas, mutual-refs cycle). Python lint in CI: `ruff check` + `python -m py_compile` + `mypy --strict`. Round-trip stability test (emit → re-apply → emit → diff is empty).

**Estimated:** ~3-4 days. ~250 LOC TS + ~300 LOC tests.

---

## #32 — Refine stubs generation in schema-synth.ts (Layer C) — pending

Tighten the existing `usercode.py + stubs` cognitive surface:

1. Emit `Optional[T]` for columns where the engine may return None — match `formula_prompt.values_type` (`sandbox/grist/formula_prompt.py:54-86`)
2. Document `Attachments` as `list[int]` in a comment block above stubs
3. When caller passes `params.tables` filter, drop the `python` body for non-included tables (token-saver)
4. Add one-line orienting header above stubs: `# Stubs supplement the Python below with Choice/Ref types. Read both. Formula bodies live in Python; type literals live here.`
5. ~~Refactor to consume `src/services/python-emit/column-type.ts`~~ DONE in Task #29

**Estimated:** ~half day.

---

## #33 — Extend grist_get_schema to return full Python package (Layer C) — pending, blocked by #39

Update `src/tools/get-schema.ts` output schema:
- `usercodePy: string` — verbatim `fetchPythonCode` output
- `stubsPyi: string` — synthesized from refined `schema-synth.ts`
- `transportPy: string` — verbatim from `src/python-client/grist_transport.py`
- `modelsPy: string` — generated Pydantic classes for this doc
- `docPy: string` — generated Doc class with .{Table} accessors
- `userActionReference: string` — markdown formatted from `src/generated/useractions.ts` (auto-generated by Task #39)
- `schemaActionNum: number` — from doc state for cache invalidation
- `tableCount: number`, `warnings: array`, `message: string`

Also: fold `grist_help` into this tool. Remove `src/tools/help.ts` and HELP_TOOL from `tool-definitions.ts`. Tool count: 13 → 12.

**Estimated:** ~1 day. Blocked by #39.

---

## #34 — Extend grist_bulk_update_where with SQL WHERE predicate (Layer B) — pending

Update `src/tools/bulk-update-where.ts`:
1. Add `sqlWhere: string` as an alternative to the existing `where: {col: val | val[]}` shape. Discriminated union.
2. When `sqlWhere` is passed: execute `SELECT id FROM {tableId} WHERE {sqlWhere}` via the SQL endpoint, then `BulkUpdateRecord` for matched IDs.
3. Preserve `maxRows` safety cap, `dryRun`, count-returning behavior.
4. Update tool description and integration test (`tests/integration/tools/bulk-update-where.test.ts`).

**Estimated:** ~1 day. ~80 LOC.

---

## #35 — Build grist_clone_page composition primitive (Layer B) — pending

Reference implementation: `~/grist-research/grist-core/app/client/components/duplicatePage.ts` + `duplicateWidget.ts` (391 LOC of composed UserActions).

New tool at `src/tools/clone-page.ts`:

Input: `{sourceDocId, sourcePageId, targetDocId?, newName?, dryRun?}` (targetDocId defaults to source).

Implementation:
1. Read source page structure: `_grist_Views`, `_grist_Views_section`, `_grist_Views_section_field`, `_grist_Filters`
2. Compose UserAction batch: `AddView` → `AddViewSection` per source section → `BulkAddRecord` for filters → patch layoutSpec with ID remapping
3. Apply against target doc via `/apply`
4. Return new pageId, new sectionIds, summary
5. `dryRun` returns planned UserAction list without applying

**Estimated:** ~3-4 days. ~250 LOC.

---

## #36 — Integration test: emit Python package and exec against Docker Grist (Testing) — pending

New test at `tests/integration/python-package-round-trip.test.ts`.

**Core round-trip:**
1. Boot Docker Grist; create a doc
2. Call `grist_get_schema(docId)` via MCP
3. Write emitted files to a tempdir
4. Spawn `python` against the tempdir, exercise read/write/validation/bulk paths
5. Verify schemaActionNum

**Schema DSL round-trip:**
6. Define Companies + Deals with mutual refs in `@table` DSL
7. `doc.apply_schema(...)` — verify ONE POST to `/apply`
8. Verify Choice widgetOptions, labels, formula bodies
9. **Critical wire-format check:** `[AddTable A, AddTable B, BulkUpdateRecord [refsForB]]` in one /apply — confirms colRefs from earlier actions usable in later actions. Fallback if fails: `BulkAddOrUpdateRecord` keyed on `(parentId, colId)`.
10. Read back via `grist_get_schema` — verify DSL has same structure
11. Re-apply emitted DSL — verify no-op

**Explicit edit methods:**
12. `add_column(... choice('NA','EU','APAC'))` — verify widgetOptions intact
13. `modify_column(... int)` — verify type change
14. `rename_column(...)` — verify data preserved

Must pass under Node 20 and Bun 1.3.x.

**Estimated:** ~1.5 days. ~250 LOC test + ~80 LOC fixtures.

---

## #37 — Plugin packaging — grist-plugin Claude Code plugin (Layer D) — pending

Structure:
```
grist-plugin/
├── .claude-plugin/plugin.json
├── .mcp.json                       # refs `npx grist-mcp-server@latest`
├── skills/
│   └── grist-reference/
│       ├── SKILL.md
│       ├── references/
│       │   ├── grist-api-reference.md
│       │   ├── useractions.md
│       │   └── grist-data-format.md
└── README.md
```

Steps:
1. Scaffold + plugin.json per code.claude.com plugin docs
2. Move/duplicate `.claude/skills/grist-reference/`
3. Wire `.mcp.json` to `npx grist-mcp-server@latest`
4. Test local install: `claude plugin install /path/to/grist-plugin`
5. README with installation path + migration note

**Estimated:** ~2 days.

---

## #38 — Documentation pass — wire CLAUDE.md and README to new surface — pending

1. CLAUDE.md additions:
   - "Code Mode" section (layered emission, two audiences)
   - Pointer to `.claude/research/grist-api-reference.md`
   - Vendoring policy: do not edit `src/vendor/grist-core/`
   - Single-canonical-source rule per type domain
2. README.md updates (or rely on build-time generation):
   - New tool count (12 after folding `grist_help`)
   - Code Mode section
   - Plugin installation path
3. `src/tools/get-schema.ts` `docs.overview` describes the response shape clearly
4. Bump version to 3.0.0; CHANGELOG entry

**Estimated:** ~half day.

---

## #39 — Build UserAction extractor from vendored useractions.py (Layer A) — pending, blocks #33

**The extractor** (`scripts/extract-useractions.ts`):
1. Parse `src/vendor/grist-core/useractions.py` for every `@useraction` decorator
2. Extract `def` signature, docstring, decorator metadata
3. Group semantically (data ops / schema ops / page ops)
4. Emit `src/generated/useractions.ts` exporting `USER_ACTION_VERBS: readonly UserActionVerb[]`
5. Each entry: `{ verb, args, description, group, examples }`

**Wire into runtime:**
6. `grist_get_schema` output's `userActionReference` field derived from `USER_ACTION_VERBS` (formatted as markdown)
7. Can be filtered by group

**Build integration:**
8. Runs as part of `npm run build` after drift check passes
9. Snapshot test: assert verb count and structure

**Why:** the catalog at `.claude/research/grist-api-reference.md` is hand-maintained and drifts. This extends the vendoring pattern (Task #28) to UserActions. Catalog becomes research; generated TS module is runtime truth.

**Approach hint:** Spawn an Opus 4.7 agent to design the extractor (parsing patterns, edge cases like decorator args, multi-line signatures).

**Estimated:** ~2 days. Blocks #33; parallel-safe with everything else in Phase 1/2.

---

## Phasing (from plan file)

- **Phase 1 (foundation, ~2 days):** #27, #28 ✓, #29 ✓ — independent, low risk
- **Phase 2 (Python emission, ~6-7 days):** #32 → #30 → #31 → #39 → #33 — mostly sequential
- **Phase 3 (composition, parallel with Phase 2, ~4-5 days):** #34, #35
- **Phase 4 (validation + distribution, ~3-4 days):** #36, #37, #38

**Total: ~12-15 working days.**

Plan file with full architecture + verified design decisions:
`/Users/george/.claude/plans/investigate-what-changes-have-whimsical-acorn.md`
