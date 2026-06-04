/**
 * Record-batch grouping — vanilla port of grist-core's canonical keyed-write algorithm.
 *
 * Ported from the vendored `TableOperationsImpl.upsert` (src/vendor/grist-core/
 * TableOperationsImpl.ts:73-103) — the exact logic Grist's own server runs for a native
 * `PUT /tables/{id}/records`. The vendored file is reference-only (it imports `app/plugin/*`
 * and `lodash`, neither of which resolves in our build), so we port it vanilla, mirroring the
 * `python-emit/column-type.ts` ← `formula_prompt.py` precedent.
 *
 * WHY this exists (verified live, Grist v1.7.13, 2026-06-02): a single `BulkAddOrUpdateRecord`
 * or `BulkUpdateRecord` whose records carry *different* value keys is unsafe. The parallel-array
 * transpose injects `null` into every column a row didn't name, and the engine writes that `null`
 * — silently blanking real data (updating one row's Name while another row in the batch carries an
 * Age nulls out the first row's Age). Grouping by the value-key signature makes every emitted action
 * internally homogeneous, so no column ever receives a fabricated `null`. (`BulkAddRecord` is exempt:
 * for brand-new rows a missing value SHOULD be empty.)
 */

import type { BulkColValues, CellValue, EncodedFields, HomogeneousCols } from '../types.js'

/**
 * Transpose `[{col: value}]` records into Grist's parallel-array `{col: [values]}` form over `keys`,
 * branded `HomogeneousCols`. Callers bucket records by key-signature first, so every record carries
 * every `k`. A record MISSING `k` is the missing-key blanking hazard itself — so transpose THROWS
 * rather than fabricate a `null` for it (an explicit `{k: null}` is fine: that's a real value the
 * caller chose). This makes the guard match its promise; `homogeneous()` re-checks rectangularity.
 */
function transpose(records: Record<string, CellValue>[], keys: string[]): HomogeneousCols {
  const out: BulkColValues = {}
  for (const k of keys) {
    out[k] = records.map((r) => {
      if (!(k in r)) {
        throw new Error(
          `Internal: transpose record is missing key '${k}' — fabricating a null here would blank ` +
            'an unspecified column. This is a grouper/caller bug — please report.'
        )
      }
      return r[k] ?? null
    })
  }
  return homogeneous(out, records.length, 'transpose')
}

/**
 * SOLE constructor of `HomogeneousCols` — the ONLY sanctioned `as HomogeneousCols` cast lives here
 * (CI-enforced by scripts/check-brand-casts.sh). Asserts the column map is rectangular (every column
 * array length === `rowCount`) then brands it. Anything bound for an overwrite builder funnels through
 * here, so a ragged batch throws loudly rather than silently blanking an unnamed column.
 */
export function homogeneous(columns: BulkColValues, rowCount: number, fn: string): HomogeneousCols {
  assertWidths(Object.values(columns), rowCount, fn)
  return columns as HomogeneousCols
}

/** Deterministic, signature-sorted group order (stable across runs with the same input). */
function ordered<T>(buckets: Map<string, T>): T[] {
  return [...buckets.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, b]) => b)
}

/**
 * Defense-in-depth: grouping guarantees homogeneity by construction, so this only trips on a bug
 * in the grouper itself — at which point we throw rather than let a mismatched array length blank
 * an unspecified column.
 */
function assertWidths(columns: CellValue[][], rows: number, fn: string): void {
  if (columns.some((col) => col.length !== rows)) {
    throw new Error(
      `Internal: ${fn} produced a non-homogeneous batch (mismatched column lengths would blank ` +
        'unspecified columns). This is a grouper bug — please report.'
    )
  }
}

// ── Keyed upsert (BulkAddOrUpdateRecord) ────────────────────────────────────────────────────

/** One upsert record, type-validated + wire-encoded by `encodeChecked` (the `EncodedFields` brand). */
export interface EncodedUpsertRecord {
  require: EncodedFields
  fields: EncodedFields
}

/** A homogeneous upsert batch: every `require`/`fields` column array has length `indexes.length`. */
export interface UpsertGroup {
  require: HomogeneousCols
  fields: HomogeneousCols
  /** Original positions of this group's records in the input, for retValue remapping. */
  indexes: number[]
}

/**
 * Group upsert records sharing the same `(require-keys : fields-keys)` signature, transposing each
 * group into parallel-array `BulkColValues`. Group order is deterministic.
 */
export function groupUpsertRecords(records: EncodedUpsertRecord[]): UpsertGroup[] {
  const buckets = new Map<
    string,
    {
      requireKeys: string[]
      fieldsKeys: string[]
      members: EncodedUpsertRecord[]
      indexes: number[]
    }
  >()
  records.forEach((rec, index) => {
    const requireKeys = Object.keys(rec.require).sort()
    const fieldsKeys = Object.keys(rec.fields).sort()
    const key = `${requireKeys.join(',')}:${fieldsKeys.join(',')}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { requireKeys, fieldsKeys, members: [], indexes: [] }
      buckets.set(key, bucket)
    }
    bucket.members.push(rec)
    bucket.indexes.push(index)
  })

  return ordered(buckets).map((b) => ({
    require: transpose(
      b.members.map((r) => r.require),
      b.requireKeys
    ),
    fields: transpose(
      b.members.map((r) => r.fields),
      b.fieldsKeys
    ),
    indexes: b.indexes
  }))
}

// ── Keyed update (BulkUpdateRecord by rowId) ────────────────────────────────────────────────

/** One update, type-validated + wire-encoded by `encodeChecked`. `R` carries the row-id brand through. */
export interface EncodedUpdate<R = number> {
  rowId: R
  fields: EncodedFields
}

/** A homogeneous update batch: every `fields` column array has length `rowIds.length`. */
export interface UpdateGroup<R = number> {
  rowIds: R[]
  fields: HomogeneousCols
}

/**
 * Group updates by `fields-keys` signature so each emitted `BulkUpdateRecord` is homogeneous — a
 * unioned action blanks columns a row didn't name (verified live). Group order is deterministic.
 */
export function groupUpdateRecords<R>(updates: EncodedUpdate<R>[]): UpdateGroup<R>[] {
  const buckets = new Map<
    string,
    { fieldsKeys: string[]; members: Record<string, CellValue>[]; rowIds: R[] }
  >()
  for (const u of updates) {
    const fieldsKeys = Object.keys(u.fields).sort()
    const key = fieldsKeys.join(',')
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { fieldsKeys, members: [], rowIds: [] }
      buckets.set(key, bucket)
    }
    bucket.members.push(u.fields)
    bucket.rowIds.push(u.rowId)
  }

  return ordered(buckets).map((b) => ({
    rowIds: b.rowIds,
    fields: transpose(b.members, b.fieldsKeys)
  }))
}
