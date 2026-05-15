# Vendored from grist-core

These files are copied verbatim (with tiny documented modifications) from
[gristlabs/grist-core](https://github.com/gristlabs/grist-core) and form the
canonical source for cell wire encoding, Grist column → Python type mapping,
and UserAction verb shapes. **Do not edit these files directly.**

## Pinned version

| | |
|---|---|
| Tag | `v1.7.13` |
| Commit | `586a286e47fffc07f16533fba4e66f6a5a44b689` |
| License | Apache-2.0 (grist-core) |

## Files

| Vendored file | Upstream path | Purpose |
|---|---|---|
| `objtypes.ts` | `app/plugin/objtypes.ts` | Cell wire encode/decode (`encodeObject`, `decodeObject`); Reference, ReferenceList, GristDate, GristDateTime wrapper classes |
| `GristData.ts` | `app/plugin/GristData.ts` | `GristObjCode` enum, `CellValue` type, `RowRecord`/`BulkColValues` shapes |
| `useractions.py` | `sandbox/grist/useractions.py` | All 43 `@useraction`-decorated verbs; source for `scripts/extract-useractions.ts` |
| `formula_prompt.py` | `sandbox/grist/formula_prompt.py` | Canonical Grist column → Python type mapping (`column_type`, `choices`, `values_type`); source for `src/services/python-emit/column-type.ts` |

## Documented modifications

The files are kept byte-identical to upstream EXCEPT for the following, which
the drift detector (`npm run lint:vendor`) normalises before comparing:

### `objtypes.ts`
- Header comment added (lines noting this file is vendored)
- `import ... from "app/plugin/GristData"` → `import ... from "./GristData.js"` (NodeNext requires explicit `.js` extension; upstream uses tsconfig path mapping)
- `import isPlainObject from "lodash/isPlainObject";` removed; equivalent inline function added (we don't depend on lodash)

No other source files have modifications.

## How to update

Manual process (no automation script yet):

1. Decide on a new pinned tag (use `git tag --list | grep ^v` in a fresh grist-core clone)
2. For each file in the table above, replace the vendored copy with the upstream version at the new tag
3. Re-apply the documented modifications to `objtypes.ts`
4. Update the Tag + Commit rows above
5. Run `npm run lint:vendor` to confirm the diff is clean
6. Run the full test suite to catch any wire-format behavior changes
7. Commit with: `chore: bump vendored grist-core to <tag>`

## Drift detection

CI runs `npm run lint:vendor` on every PR. It re-fetches each upstream file at
the pinned tag, applies the documented modifications, and diffs against the
vendored copy. Non-empty diff = either upstream changed (someone re-tagged) or
our vendored copy was edited directly (don't do that). Both warrant attention.
