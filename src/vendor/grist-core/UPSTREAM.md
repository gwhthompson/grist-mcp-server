# Vendored from grist-core

These files are copied (with documented modifications) from
[gristlabs/grist-core](https://github.com/gristlabs/grist-core) and kept as the
canonical source for the two things we genuinely depend on. **Do not edit them
directly** — `scripts/check-vendor-drift.sh` verifies they still match upstream at
the pinned tag (run in CI).

## Pinned version

| | |
|---|---|
| Tag | `v1.7.14` |
| Commit | `3b8acc0558dc8b873d01a6f78239ea9011176ce0` |
| License | Apache-2.0 (grist-core) |

> Bumped v1.7.13 → v1.7.14 (2026-06-04). Both vendored files (`GristData.ts`,
> `formula_prompt.py`) are **byte-identical** between those two tags, so no
> re-vendor was needed and `check-vendor-drift.sh` passes unchanged.

## Files (only those with a live relationship)

| Vendored file | Upstream path | Relationship |
|---|---|---|
| `GristData.ts` | `app/plugin/GristData.ts` | **Imported** by `src/schemas/cell-codecs.ts` — `GristObjCode` enum + `CellValue`/`BulkColValues` types for the cell wire codec. |
| `formula_prompt.py` | `sandbox/grist/formula_prompt.py` | **Ported** (not imported) to `src/services/python-emit/column-type.ts` — the Grist column → Python type mapping. Kept as the drift-checked source of truth for that port (golden tests in `tests/unit/python-emit/column-type.test.ts`). |

> History: earlier phases vendored ~13 grist-core files speculatively for an
> unbuilt "npm client" and a removed `extract-useractions` script. Those had no
> live consumer and were removed in the 2026-06-02 dead-code purge. Recover any of
> them verbatim from git history + upstream at the pinned tag if a real need
> arises — don't re-vendor on spec.

## GristData.ts documented modification

- `// VENDORED` header comment added.
- `lodash/isPlainObject` import removed; an inline equivalent added (we don't
  depend on lodash). The drift check normalises these lines before diffing.
