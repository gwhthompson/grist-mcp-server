/**
 * compile.ts — the pure write compiler: spec operations → Grist UserAction tuples.
 *
 * PURE by construction: no I/O, no fetch, no zod. The interfaces below ARE the
 * write contract; step 4's Zod DSL parses user input into them and the
 * orchestrator applies the compiled batches over `ws.ts`.
 *
 * Contract decisions worth knowing before you build on this:
 *
 * - `compileOps(ops, schema)` returns `CompiledBatch[]`, one applyUserActions
 *   call each. `opIndexes` is PARALLEL TO `actions`: `opIndexes[k]` is the index
 *   of the Operation that emitted `actions[k]`. That single fact serves both
 *   error attribution AND retValue mapping — `retValues[k]` belongs to op
 *   `opIndexes[k]`, which is how the caller recovers AddTable's resolved
 *   table_id, AddColumn's colRef, and the per-group upsert counts. One op may
 *   emit several actions (grouped update/upsert) and an op that resolves to no
 *   rows emits NONE, so an op index can appear many times or not at all.
 *
 * - Batches alternate by kind. `BulkAddOrUpdateRecord` cannot share an apply
 *   with schema actions, so consecutive same-kind ops merge and a kind change
 *   starts a new batch. Op order is preserved, so a schema op a later data op
 *   depends on always lands in an earlier batch.
 *
 * - `schema` is the doc's tableId → colId → type view (the caller builds it from
 *   the openDoc meta tables). compileOps PROJECTS schema ops onto a private copy
 *   as it walks, so `add_table T` followed by `add_records T` in one spec
 *   type-checks against the table the spec is about to create. The projection
 *   holds only if the engine keeps the requested ids, and the engine does NOT
 *   fail a collision: it suffixes (People → People2) and reports success, so a
 *   later data op in the same spec would write into the ORIGINAL People. That is
 *   why an add_table / add_column whose id already exists is refused at compile.
 *
 * - What deliberately stays OUT: matched-row resolution for update_where /
 *   delete_where (their inputs carry pre-resolved `matchedRowIds`), and the
 *   visibleCol display wiring (SetDisplayFormula needs colRefs the engine only
 *   reveals after AddColumn). Compile validates `visibleCol` pairs with a Ref
 *   type and leaves the wiring to the orchestrator, which reads `op` itself.
 *
 * Wire facts that bind the guard (live-locked, .claude/research/v6-probe-results.md):
 * the WS lane applies with parseStrings:true, so parseable strings ("$5",
 * "1,234") into Numeric are FINE and must never be rejected. The guard exists
 * only for values no parser can save — digitless string → Numeric, arbitrary
 * string → Ref, ≥2^31 → Int, junk → Bool — which Grist stores as hidden AltText:
 * a cell that looks set but will not compute, sort or filter.
 */

import type { CellValue, UserAction } from './ws.js'

// ─────────────────────────────────────────────────────────────────────────────
// Public contract — operation inputs
// ─────────────────────────────────────────────────────────────────────────────

/** Column-named NATURAL values: `{Name:"Alice", Tags:["a","b"]}` — never wire-encoded form. */
export type RecordFields = Record<string, unknown>

/** One conditional style — the exact keys Grist's `Style` carries (app/common/Styles.ts). */
export interface RuleStyle {
  fillColor?: string
  textColor?: string
  fontBold?: boolean
  fontItalic?: boolean
  fontUnderline?: boolean
  fontStrikethrough?: boolean
}

/** A conditional formatting rule: a Python predicate and the style applied where it is true. */
export interface ColumnRule {
  formula: string
  style: RuleStyle
}

export interface ColumnSpec {
  colId: string
  /** Text, Numeric, Int, Bool, Date, DateTime, Choice, ChoiceList, Ref:T, RefList:T, Attachments. */
  type?: string
  label?: string
  description?: string
  formula?: string
  isFormula?: boolean
  /** Choice/ChoiceList allowed values; folded into widgetOptions.choices. */
  choices?: string[]
  /** Ref/RefList only. Not emitted here — the orchestrator wires the display after AddColumn. */
  visibleCol?: string
  /**
   * On add: the column's whole widgetOptions. On modify: MERGED over the column's current options
   * (a key set to null is deleted) — unless `type` changes to a different base type, which starts
   * from the given options alone, as the Grist UI does.
   */
  widgetOptions?: Record<string, unknown>
  /** Conditional cell styles, the COMPLETE list. Wired by the orchestrator: AddEmptyRule needs the colRef. */
  rules?: ColumnRule[]
  /** Trigger-formula settings of a data column with a formula. Orchestrator-wired: recalcDeps needs colRefs. */
  recalcWhen?: 'default' | 'never' | 'manual'
  recalcDeps?: string[]
  /** Ref/RefList only: also mint a two-way reverse column of this id in the referenced table (orchestrator). */
  reverseCol?: string
}

export interface UpsertRecord {
  /** Key columns matched against existing rows. Must be non-empty. */
  require: RecordFields
  /** Columns written on insert or update. */
  fields: RecordFields
}

export type Operation =
  | { op: 'add_table'; tableId: string; columns: ColumnSpec[] }
  | { op: 'rename_table'; tableId: string; newTableId: string }
  | { op: 'remove_table'; tableId: string }
  | { op: 'add_column'; tableId: string; column: ColumnSpec }
  | { op: 'modify_column'; tableId: string; colId: string; changes: Partial<ColumnSpec> }
  | { op: 'rename_column'; tableId: string; colId: string; newColId: string }
  | { op: 'remove_column'; tableId: string; colId: string }
  | { op: 'add_records'; tableId: string; records: RecordFields[] }
  | { op: 'update_records'; tableId: string; updates: Array<{ id: number; fields: RecordFields }> }
  | { op: 'remove_records'; tableId: string; rowIds: number[] }
  | {
      op: 'upsert_records'
      tableId: string
      records: UpsertRecord[]
      onMissing?: 'add' | 'skip'
      onMatch?: 'update' | 'skip'
      onMany?: 'none' | 'first' | 'all'
    }
  /** `matchedRowIds` is pre-resolved by the orchestrator's filtered read (I/O). */
  | { op: 'update_where'; tableId: string; matchedRowIds: number[]; set: RecordFields }
  | { op: 'delete_where'; tableId: string; matchedRowIds: number[] }

/**
 * What the compiler knows about one live column: its type, its stored widgetOptions JSON, and —
 * when the caller supplies them — whether it is a formula column and what its formula is. The
 * formula-write guard is conditional on the two optional fields being present.
 */
export interface ColumnInfo {
  type: string
  widgetOptions?: string
  isFormula?: boolean
  formula?: string
}
/** colId → ColumnInfo, for one table. */
export type TableColumns = ReadonlyMap<string, ColumnInfo>
/** tableId → its columns. Built by the caller from the openDoc meta tables. */
export type DocSchema = ReadonlyMap<string, TableColumns>

export interface CompiledBatch {
  kind: 'schema' | 'data'
  actions: UserAction[]
  /** Parallel to `actions`: the index of the Operation that emitted each action. */
  opIndexes: number[]
}

// ─────────────────────────────────────────────────────────────────────────────
// Coerce guard — rejects ONLY values live Grist stores as silent AltText
// ─────────────────────────────────────────────────────────────────────────────

const LIST_TYPES = new Set(['ChoiceList', 'RefList', 'Attachments'])
const REF_TYPE_RE = /^(?:Ref|RefList):(.+)$/
/** GristObjCode markers — a value read back FROM Grist, never valid input. */
const GRIST_OBJ_CODE = /^[ELRrOPUVSCDd]$/
/** Bool words Grist coerces (case-insensitive, trimmed). Anything else → silent AltText. */
const BOOL_WORDS = new Set(['true', 'false', 'yes', 'no', '1', '0', ''])
const INT32_MIN = -(2 ** 31)
/** Exclusive upper bound: a value === 2**31 already overflows. */
const INT32_MAX = 2 ** 31
const DIGIT_RE = /[0-9]/

/** `Ref:People` → `Ref`; `DateTime:UTC` → `DateTime`. */
export function baseType(columnType: string): string {
  return columnType.split(':')[0] ?? columnType
}

/** A non-empty string with no digit cannot be a number under any locale ("$5"/"1,234" parse). */
function isDigitlessString(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !DIGIT_RE.test(value)
}

/**
 * Where the value is headed: a write silently coerces a bad value to hidden AltText; a filter
 * silently matches zero rows (it compares against the STORED value). Same rejects, different fix.
 */
type GuardContext = 'write' | 'filter'

function rejectNumeric(colId: string, value: unknown, base: string, context: GuardContext): void {
  if (isDigitlessString(value)) {
    const tail =
      context === 'filter'
        ? `A ${base} column stores numbers and the filter compares against them, so this value can ` +
          'never match — a silent 0-match. Fix: filter by a number (e.g. 42), or filter a Text column.'
        : "Grist would store it as hidden AltText (it looks set but won't compute, sort, or filter). " +
          'Fix: pass a number (e.g. 42), a numeric string ("42", "$5" and "1,234" all parse), or change ' +
          'the column to Text to store arbitrary text.'
    throw new Error(
      `Column "${colId}" has type ${base} but received the string ${JSON.stringify(value)}, which ` +
        `contains no digits and is not a number. ${tail}`
    )
  }
  if (base === 'Int' && typeof value === 'number' && (value < INT32_MIN || value >= INT32_MAX)) {
    const tail =
      context === 'filter'
        ? 'No Int cell can hold a value that large, so the filter can never match it.'
        : 'Grist would store it as hidden AltText. Fix: use a Numeric column for values this large.'
    throw new Error(
      `Column "${colId}" has type Int but received ${value}, which is outside Grist's 32-bit integer ` +
        `range (−2147483648 … 2147483647). ${tail}`
    )
  }
}

function rejectBool(colId: string, value: unknown, context: GuardContext): void {
  if (typeof value === 'string' && !BOOL_WORDS.has(value.trim().toLowerCase())) {
    const tail =
      context === 'filter'
        ? 'A Bool column stores true/false and the filter compares against them, so this string can ' +
          'never match. Fix: filter by true or false.'
        : 'Anything else is stored as hidden AltText. Fix: pass a boolean (true/false) or 0/1.'
    throw new Error(
      `Column "${colId}" has type Bool but received the string ${JSON.stringify(value)}. Grist ` +
        `recognizes only true/false/yes/no/1/0 (any case) for Bool. ${tail}`
    )
  }
}

function rejectRef(colId: string, value: unknown, columnType: string, context: GuardContext): void {
  const bad =
    (typeof value === 'string' && value !== '') ||
    (typeof value === 'number' && !Number.isInteger(value))
  if (bad) {
    const tail =
      context === 'filter'
        ? 'The filter compares against that stored row id, so a display value can never match — a ' +
          "silent 0-match. Fix: filter by the target's numeric row id, or filter a column of the " +
          'referenced table directly.'
        : 'There is NO lookup by display value on write, so this would be stored as hidden AltText. ' +
          `Fix: pass the target's numeric row id, or use upsert_records with ` +
          `require:{<keyColumn>: ${JSON.stringify(value)}} to match by a key column.`
    throw new Error(
      `Column "${colId}" is a reference (${columnType}) but received ${JSON.stringify(value)}. A Grist ` +
        `reference stores the numeric row id of the target row. ${tail}`
    )
  }
}

function rejectRefList(
  colId: string,
  value: unknown,
  columnType: string,
  context: GuardContext
): void {
  if (typeof value === 'string' && value !== '') {
    const tail =
      context === 'filter'
        ? 'The filter compares against those stored ids, so a display value can never match. ' +
          'Fix: filter by a numeric row id.'
        : 'There is NO lookup by display value on write, so this would be stored as hidden AltText. ' +
          'Fix: pass an array of numeric row ids (e.g. [1, 2]).'
    throw new Error(
      `Column "${colId}" is a reference list (${columnType}) but received the string ` +
        `${JSON.stringify(value)}. A reference list stores an array of numeric row ids. ${tail}`
    )
  }
}

/**
 * Throw if `value` would be silently mishandled in a `columnType` column. Statically-decidable
 * cases only: no-op for null/undefined and for types with no zero-false-positive rule (Text,
 * Choice, Date, DateTime, Any, ChoiceList, Attachments) — those are left to the engine and
 * surface through mode:"validate".
 */
function coerceGuard(
  colId: string,
  value: unknown,
  columnType: string,
  context: GuardContext
): void {
  if (value === null || value === undefined) return
  const base = baseType(columnType)
  if (base === 'Numeric' || base === 'Int') rejectNumeric(colId, value, base, context)
  else if (base === 'Bool') rejectBool(colId, value, context)
  else if (base === 'Ref') rejectRef(colId, value, columnType, context)
  else if (base === 'RefList') rejectRefList(colId, value, columnType, context)
}

const ISO_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i

/**
 * The epoch seconds a Date/DateTime cell STORES for an ISO string, or null when the string is not
 * one. `YYYY-MM-DD` is UTC midnight (what a Date column holds); a datetime with a zone is its
 * instant; a ZONE-LESS datetime is read as UTC — the zone the typed read emits — never as the
 * server's local time, which bare Date.parse would use and which differs per deployment. ISO only,
 * and the calendar date must exist: Date.parse alone reads "01/31/2026" and rolls "2026-02-29"
 * over to 1 March. Shared by every filter lane (update_where / delete_where, grist_query's
 * records lane, set_page filters) so they can never disagree on what a filter value means.
 */
export function isoToEpochSeconds(value: string): number | null {
  const m = ISO_RE.exec(value)
  if (!m) return null
  const ms = Date.parse(value.length > 10 && !m[2] ? `${value}Z` : value)
  const real =
    !Number.isNaN(ms) && new Date(`${m[1]}T00:00Z`).toISOString().startsWith(m[1] as string)
  return real ? ms / 1000 : null
}

/**
 * Filter context only: the records filter compares against the STORED number, so an ISO string is
 * converted to it and a string no parser can date is rejected. On the WRITE path the engine's own
 * parser (parseStrings) handles strings, so this never runs there.
 */
export function dateFilterValue(colId: string, value: unknown, base: string): unknown {
  if (typeof value !== 'string') return value
  const seconds = isoToEpochSeconds(value)
  if (seconds === null) {
    throw new Error(
      `Column "${colId}" has type ${base} but received the string ${JSON.stringify(value)}, which ` +
        `is not an ISO date. A ${base} column stores epoch seconds and the filter compares against ` +
        'them, so this value can never match. Fix: filter by an ISO date like "2026-01-31"' +
        `${base === 'DateTime' ? ' or "2026-01-31T09:00:00Z"' : ''}, by epoch seconds, or by null ` +
        'to match empty cells.'
    )
  }
  return seconds
}

/**
 * Reject a value that is already in Grist's wire form. On a list column only `["L",…]` is a
 * mistake (double-encoding) — every other leading letter is legitimate choice data. On any
 * other column an object-code tuple is a value copied straight out of a read.
 */
function assertNotWireValue(colId: string, value: unknown, base: string): void {
  if (!Array.isArray(value) || typeof value[0] !== 'string') return
  const marker: string = value[0]
  if (LIST_TYPES.has(base)) {
    if (marker === 'L') {
      throw new Error(
        `Column "${colId}" received an already-encoded list ${JSON.stringify(value)}. Pass the ` +
          'natural form instead — ["a","b"], not ["L","a","b"]; the tool adds the marker.'
      )
    }
    return
  }
  if (GRIST_OBJ_CODE.test(marker)) {
    throw new Error(
      `Column "${colId}" received ${JSON.stringify(value)}, which is a Grist wire sentinel ` +
        `(marker "${marker}") — a value read back FROM Grist (e.g. ["E",…] error or ["C"] censored), ` +
        'not an input. Provide a real value.'
    )
  }
}

/** Wire-encode one natural value: lists take the `["L", …]` form, everything else passes through. */
function encodeCell(value: unknown, base: string): CellValue {
  if (value === null || value === undefined) return null
  if (LIST_TYPES.has(base) && Array.isArray(value)) return ['L', ...value]
  return value as CellValue
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema lookup
// ─────────────────────────────────────────────────────────────────────────────

type WorkingSchema = Map<string, Map<string, ColumnInfo>>

function tableColumns(schema: DocSchema, tableId: string): TableColumns {
  const cols = schema.get(tableId)
  if (cols === undefined) {
    throw new Error(
      `Table "${tableId}" does not exist in this document. Known tables: ` +
        `${[...schema.keys()].join(', ') || '(none)'}. Table ids are case-sensitive — create it ` +
        'first with an add_table op earlier in this spec, or check it with grist_get_schema.'
    )
  }
  return cols
}

/** The columns a caller may name: never manualSort, never a gristHelper_ (display/rule) column. */
const isUserColumn = (colId: string) => colId !== 'manualSort' && !colId.startsWith('gristHelper_')

/** Resolve a column, THROWING on an unknown id rather than defaulting to Text (a typo'd
 *  column otherwise writes to nothing, or — on the filter path — silently 0-matches). */
function columnOf(cols: TableColumns, colId: string, tableId: string): ColumnInfo {
  const info = cols.get(colId)
  if (info === undefined) {
    throw new Error(
      `Column "${colId}" does not exist in table "${tableId}". Known columns: ` +
        `${[...cols.keys()].filter(isUserColumn).join(', ') || '(none)'}. Column ids are ` +
        'case-sensitive — check them with grist_get_schema.'
    )
  }
  return info
}

/**
 * Validate + wire-encode every field of one record against its column's type. `role` is what the
 * values are for: a 'write' into a formula column is refused up front (the engine's own refusal is
 * the raw `Can't save value to formula column X`), while upsert's 'match' keys only select rows,
 * which the engine allows on any column (useractions.py `require_add_keys`, v1.7.17). An EMPTY
 * formula column (isFormula, formula "") accepts data — the engine converts it — so it passes.
 */
function encodeFields(
  fields: RecordFields,
  cols: TableColumns,
  tableId: string,
  role: 'write' | 'match' = 'write'
): Record<string, CellValue> {
  const out: Record<string, CellValue> = {}
  for (const [colId, value] of Object.entries(fields)) {
    const column = columnOf(cols, colId, tableId)
    if (role === 'write' && column.isFormula === true && column.formula) {
      throw new Error(
        `Column "${tableId}.${colId}" is a formula column (= ${column.formula}): its values are ` +
          `computed, not stored, so Grist refuses the write. Fix: drop "${colId}" from the record, ` +
          'or first modify_column with isFormula:false to turn it into a data column.'
      )
    }
    const base = baseType(column.type)
    assertNotWireValue(colId, value, base)
    coerceGuard(colId, value, column.type, 'write')
    out[colId] = encodeCell(value, base)
  }
  return out
}

/**
 * Encode a `where` clause into Grist's records filter (`{col: [values]}`), guarding each value in
 * FILTER context: the filter compares against the STORED value, so a display string against a Ref
 * column (or a digitless string against Numeric) can never match — a silent 0-match that reads
 * like "no such rows". Exported because the orchestrator must build this filter BEFORE it can
 * resolve `matchedRowIds`; the encode itself is pure and belongs with the guard it shares.
 */
export function encodeFilter(
  tableId: string,
  where: Record<string, unknown>,
  schema: DocSchema
): Record<string, CellValue[]> {
  const cols = tableColumns(schema, tableId)
  const filter: Record<string, CellValue[]> = {}
  for (const [colId, raw] of Object.entries(where)) {
    const { type } = columnOf(cols, colId, tableId)
    const base = baseType(type)
    const values = Array.isArray(raw) ? raw : [raw]
    filter[colId] = values.map((value) => {
      coerceGuard(colId, value, type, 'filter')
      const stored =
        base === 'Date' || base === 'DateTime' ? dateFilterValue(colId, value, base) : value
      return encodeCell(stored, base)
    })
  }
  return filter
}

// ─────────────────────────────────────────────────────────────────────────────
// Record grouping (#17) — a heterogeneous bulk action blanks real data
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Assert a column map is rectangular: every column array holds exactly `rows` values. Grouping
 * makes that true by construction, so this only trips on a bug in the grouper — at which point we
 * throw rather than let a short column array blank a column the caller never named (#17).
 */
export function assertRectangular(
  columns: Record<string, CellValue[]>,
  rows: number,
  where: string
): void {
  for (const [colId, col] of Object.entries(columns)) {
    if (col.length !== rows) {
      throw new Error(
        `Internal: ${where} produced a non-homogeneous batch — column "${colId}" carries ` +
          `${col.length} value(s) for ${rows} row(s). A ragged batch blanks unspecified columns. ` +
          'This is a compiler bug — please report it.'
      )
    }
  }
}

/**
 * Transpose records into Grist's parallel-array form over `keys`. Callers bucket by key-signature
 * first, so every record carries every `k`; a record MISSING `k` is the blanking hazard itself, so
 * this throws rather than fabricate a null for it (an explicit `{k: null}` is a real value).
 */
function transpose(
  records: Array<Record<string, CellValue>>,
  keys: string[],
  where: string
): Record<string, CellValue[]> {
  const out: Record<string, CellValue[]> = {}
  for (const key of keys) {
    out[key] = records.map((record) => {
      if (!(key in record)) {
        throw new Error(
          `Internal: ${where} transposed a record missing key "${key}" — fabricating a null here ` +
            'would blank a column the caller never named. This is a grouper bug — please report it.'
        )
      }
      return record[key] ?? null
    })
  }
  assertRectangular(out, records.length, where)
  return out
}

/** Deterministic, signature-sorted group order (stable across runs with the same input). */
function ordered<T>(buckets: Map<string, T>): T[] {
  return [...buckets.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, b]) => b)
}

interface UpsertGroup {
  require: Record<string, CellValue[]>
  fields: Record<string, CellValue[]>
}

/**
 * Group upsert records sharing the same `(require-keys : fields-keys)` signature. A single unioned
 * BulkAddOrUpdateRecord injects null into every column a row did not name and the engine writes
 * that null — silently blanking real data (grist-core TableOperationsImpl.upsert; verified live).
 */
function groupUpsert(
  records: Array<{ require: Record<string, CellValue>; fields: Record<string, CellValue> }>,
  where: string
): UpsertGroup[] {
  const buckets = new Map<
    string,
    {
      requireKeys: string[]
      fieldsKeys: string[]
      members: Array<{ require: Record<string, CellValue>; fields: Record<string, CellValue> }>
    }
  >()
  for (const record of records) {
    const requireKeys = Object.keys(record.require).sort()
    const fieldsKeys = Object.keys(record.fields).sort()
    const key = `${requireKeys.join(',')}:${fieldsKeys.join(',')}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { requireKeys, fieldsKeys, members: [] }
      buckets.set(key, bucket)
    }
    bucket.members.push(record)
  }
  return ordered(buckets).map((b) => ({
    require: transpose(
      b.members.map((m) => m.require),
      b.requireKeys,
      where
    ),
    fields: transpose(
      b.members.map((m) => m.fields),
      b.fieldsKeys,
      where
    )
  }))
}

interface UpdateGroup {
  rowIds: number[]
  fields: Record<string, CellValue[]>
}

/** Group updates by fields-key signature, for the same reason `groupUpsert` exists. */
function groupUpdate(
  updates: Array<{ rowId: number; fields: Record<string, CellValue> }>,
  where: string
): UpdateGroup[] {
  const buckets = new Map<
    string,
    { fieldsKeys: string[]; members: Array<Record<string, CellValue>>; rowIds: number[] }
  >()
  for (const update of updates) {
    const fieldsKeys = Object.keys(update.fields).sort()
    const key = fieldsKeys.join(',')
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { fieldsKeys, members: [], rowIds: [] }
      buckets.set(key, bucket)
    }
    bucket.members.push(update.fields)
    bucket.rowIds.push(update.rowId)
  }
  return ordered(buckets).map((b) => ({
    rowIds: b.rowIds,
    fields: transpose(b.members, b.fieldsKeys, where)
  }))
}

// ─────────────────────────────────────────────────────────────────────────────
// Column definitions
// ─────────────────────────────────────────────────────────────────────────────

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/
const CURRENCY_RE = /^[A-Z]{3}$/
const ALIGNMENTS = new Set(['left', 'center', 'right'])

/**
 * widgetOptions guard, successor to the 412-LOC per-type Zod schema: Grist stores widgetOptions
 * as an OPAQUE JSON string — the engine never validates its contents, and the UI silently ignores
 * a malformed value — so this is the only place a bad value can be caught. Shape check, the one
 * trap our own API creates (visibleCol nested inside), and value checks for the keys where a typo
 * is silent breakage (colors, alignment, currency). Unknown keys pass through untouched.
 */
function widgetOptionsJson(
  raw: unknown,
  choices: string[] | undefined,
  colId: string,
  base: Record<string, unknown> = {}
): string | undefined {
  if (raw === undefined && choices === undefined) return undefined
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    throw new Error(
      `Column "${colId}": widgetOptions must be a plain object of Grist widget settings ` +
        `(e.g. {"alignment":"right"}), received ${JSON.stringify(raw)}.`
    )
  }
  const given = (raw as Record<string, unknown> | undefined) ?? {}
  if ('visibleCol' in given) {
    throw new Error(
      `Column "${colId}": visibleCol is a top-level column property, not a widgetOptions key. ` +
        'Move it out: {colId:"Owner", type:"Ref:People", visibleCol:"Email"}.'
    )
  }
  // Merge over the base (the column's current options on modify): a null deletes the key, which
  // is the only way to drop a setting without restating every other one.
  const options: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(given)) {
    if (value === null) delete options[key]
    else options[key] = value
  }
  assertWidgetOptionValues(options, colId)
  if (choices !== undefined) options.choices = choices
  return JSON.stringify(options)
}

/** The stored widgetOptions of a live column, parsed; free-form JSON, so unreadable means empty. */
function parseWidgetOptions(stored: string | undefined): Record<string, unknown> {
  if (!stored) return {}
  try {
    const parsed: unknown = JSON.parse(stored)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** The keys where a typo is silent breakage in the UI — everything else passes through. */
function assertWidgetOptionValues(options: Record<string, unknown>, colId: string): void {
  for (const key of ['fillColor', 'textColor'] as const) {
    const value = options[key]
    if (value !== undefined && (typeof value !== 'string' || !HEX_COLOR_RE.test(value))) {
      throw new Error(
        `Column "${colId}": widgetOptions.${key} must be a hex color like "#FD8182" ` +
          `(#RRGGBB or #RRGGBBAA), received ${JSON.stringify(value)}. Named colors are not supported.`
      )
    }
  }
  if (options.alignment !== undefined && !ALIGNMENTS.has(options.alignment as string)) {
    throw new Error(
      `Column "${colId}": widgetOptions.alignment must be "left", "center" or "right", ` +
        `received ${JSON.stringify(options.alignment)}.`
    )
  }
  const currency = options.currency
  if (currency !== undefined && (typeof currency !== 'string' || !CURRENCY_RE.test(currency))) {
    throw new Error(
      `Column "${colId}": widgetOptions.currency must be a 3-letter ISO-4217 code like "USD", ` +
        `received ${JSON.stringify(currency)}.`
    )
  }
}

/**
 * visibleCol only means anything on a reference column, and it must NAME an existing column of the
 * referenced table — checked here, against the projected schema, so a typo fails compile in BOTH
 * apply and validate mode instead of passing validate and then failing apply mid-spec (the display
 * wiring itself runs only on the apply path).
 */
function assertVisibleColType(spec: Partial<ColumnSpec>, colId: string, schema: DocSchema): void {
  if (spec.visibleCol === undefined) return
  if (spec.type === undefined) {
    throw new Error(
      `Column "${colId}" sets visibleCol "${spec.visibleCol}" but no type. visibleCol names a ` +
        'column of the REFERENCED table, so the column must be a reference — add ' +
        'type:"Ref:TargetTable" (or "RefList:TargetTable").'
    )
  }
  const target = REF_TYPE_RE.exec(spec.type)?.[1]
  if (target === undefined) {
    throw new Error(
      `Column "${colId}" sets visibleCol "${spec.visibleCol}" but its type is "${spec.type}". ` +
        'visibleCol applies only to Ref:TableId / RefList:TableId columns.'
    )
  }
  const targetCols = schema.get(target)
  if (targetCols === undefined) {
    throw new Error(
      `Column "${colId}": type "${spec.type}" references table "${target}", which does not ` +
        'exist at this point in the spec. Create it with an earlier add_table op, or fix the type.'
    )
  }
  if (!targetCols.has(spec.visibleCol)) {
    const available = [...targetCols.keys()].filter(isUserColumn)
    throw new Error(
      `Column "${colId}": visibleCol "${spec.visibleCol}" is not a column of "${target}". ` +
        `Available columns: ${available.join(', ')}.`
    )
  }
}

/**
 * The colInfo payload shared by AddColumn and ModifyColumn (AddTable adds `id` + a type default).
 *
 * The DSL promises "a formula's presence implies a formula column unless isFormula:false" — that
 * implication is enforced HERE, because the engine does not make it: AddTable/AddColumn with a bare
 * `formula` and no isFormula mint a DATA column whose formula runs once as a default, silently
 * stringifying results into the (defaulted-Text) column and hiding formula errors from validate.
 */
function colInfo(
  spec: Partial<ColumnSpec>,
  colId: string,
  schema: DocSchema,
  /** modify_column only: the column as it stands, so widgetOptions merge over what is stored. */
  current?: ColumnInfo
): Record<string, unknown> {
  // On modify the stored type stands in for an omitted one, so visibleCol alone can re-point a display.
  assertVisibleColType({ ...spec, type: spec.type ?? current?.type }, colId, schema)
  const info: Record<string, unknown> = {}
  if (spec.type !== undefined) info.type = spec.type
  if (spec.label !== undefined) info.label = spec.label
  if (spec.description !== undefined) info.description = spec.description
  if (spec.formula !== undefined) info.formula = spec.formula
  if (spec.isFormula !== undefined) info.isFormula = spec.isFormula
  else if (spec.formula) info.isFormula = true
  // A change of base type (Numeric → Text) makes the stored options meaningless, so it starts
  // clean — exactly what the Grist UI does. Same type (or no type) merges. The one key that
  // survives the reset is rulesOptions: the conditional-formatting STYLES, index-aligned with the
  // column's `rules` RefList, which the type change leaves in place. Dropping them leaves rules
  // that evaluate and paint nothing (live-proven on 1.7.17).
  const keepsType = spec.type === undefined || baseType(spec.type) === baseType(current?.type ?? '')
  const stored = current ? parseWidgetOptions(current.widgetOptions) : {}
  const base = keepsType
    ? stored
    : stored.rulesOptions !== undefined
      ? { rulesOptions: stored.rulesOptions }
      : {}
  const options = widgetOptionsJson(spec.widgetOptions, spec.choices, colId, base)
  if (options !== undefined) info.widgetOptions = options
  return info
}

// ─────────────────────────────────────────────────────────────────────────────
// Emitters
// ─────────────────────────────────────────────────────────────────────────────

type SchemaOperation = Extract<
  Operation,
  {
    op:
      | 'add_table'
      | 'rename_table'
      | 'remove_table'
      | 'add_column'
      | 'modify_column'
      | 'rename_column'
      | 'remove_column'
  }
>
type DataOperation = Exclude<Operation, SchemaOperation>

const SCHEMA_OPS = new Set<Operation['op']>([
  'add_table',
  'rename_table',
  'remove_table',
  'add_column',
  'modify_column',
  'rename_column',
  'remove_column'
])

function isSchemaOp(op: Operation): op is SchemaOperation {
  return SCHEMA_OPS.has(op.op)
}

function emitSchema(op: SchemaOperation, schema: DocSchema, current?: ColumnInfo): UserAction[] {
  switch (op.op) {
    case 'add_table': {
      if (op.columns.length === 0) {
        throw new Error(
          `add_table "${op.tableId}" needs at least one column, e.g. ` +
            'columns:[{colId:"Name", type:"Text"}]. Do not include manualSort — Grist adds it.'
        )
      }
      // Grist's AddTable takes `id`, not `colId`. Unspecified type defaults to Text for a data
      // column but Any for a formula column (the DSL's documented promise) — a formula result
      // forced into Text would store stringified numbers.
      const columns = op.columns.map((c) => ({
        id: c.colId,
        ...colInfo(c, c.colId, schema),
        type: c.type ?? (c.formula && c.isFormula !== false ? 'Any' : 'Text')
      }))
      return [['AddTable', op.tableId, columns]]
    }
    case 'rename_table':
      return [['RenameTable', op.tableId, op.newTableId]]
    case 'remove_table':
      return [['RemoveTable', op.tableId]]
    case 'add_column':
      return [
        ['AddColumn', op.tableId, op.column.colId, colInfo(op.column, op.column.colId, schema)]
      ]
    case 'modify_column': {
      if (op.changes.colId !== undefined && op.changes.colId !== op.colId) {
        throw new Error(
          `modify_column on "${op.tableId}.${op.colId}" cannot change the colId to ` +
            `"${op.changes.colId}" — use a rename_column op for that.`
        )
      }
      return [
        ['ModifyColumn', op.tableId, op.colId, colInfo(op.changes, op.colId, schema, current)]
      ]
    }
    case 'rename_column':
      return [['RenameColumn', op.tableId, op.colId, op.newColId]]
    case 'remove_column':
      return [['RemoveColumn', op.tableId, op.colId]]
  }
}

function emitAddRecords(op: Extract<Operation, { op: 'add_records' }>, cols: TableColumns) {
  const encoded = op.records.map((r) => encodeFields(r, cols, op.tableId))
  // Union the keys across ALL records — null-fill is correct here and ONLY here: these are new
  // rows, so a column a record never named should be empty.
  const columns: Record<string, CellValue[]> = {}
  for (const colId of new Set(encoded.flatMap((r) => Object.keys(r)))) {
    columns[colId] = encoded.map((r) => r[colId] ?? null)
  }
  assertRectangular(columns, encoded.length, `add_records ${op.tableId}`)
  return ['BulkAddRecord', op.tableId, encoded.map(() => null), columns] satisfies UserAction
}

function emitUpsert(op: Extract<Operation, { op: 'upsert_records' }>, cols: TableColumns) {
  if (op.records.some((r) => Object.keys(r.require).length === 0)) {
    throw new Error(
      `upsert_records on "${op.tableId}": every record needs a non-empty "require" — the key ` +
        'columns to match existing rows on, e.g. {require:{Email:"a@x.com"}, fields:{Name:"Alice"}}.'
    )
  }
  const options = {
    add: (op.onMissing ?? 'add') === 'add',
    update: (op.onMatch ?? 'update') === 'update',
    on_many: op.onMany ?? 'none'
  }
  const groups = groupUpsert(
    op.records.map((r) => ({
      require: encodeFields(r.require, cols, op.tableId, 'match'),
      fields: encodeFields(r.fields, cols, op.tableId)
    })),
    `upsert_records ${op.tableId}`
  )
  return groups.map(
    (g) => ['BulkAddOrUpdateRecord', op.tableId, g.require, g.fields, options] satisfies UserAction
  )
}

function emitData(op: DataOperation, schema: DocSchema): UserAction[] {
  // Neither needs column types — resolving them would reject a table the caller never reads.
  if (op.op === 'remove_records') {
    return op.rowIds.length > 0 ? [['BulkRemoveRecord', op.tableId, op.rowIds]] : []
  }
  if (op.op === 'delete_where') {
    return op.matchedRowIds.length > 0 ? [['BulkRemoveRecord', op.tableId, op.matchedRowIds]] : []
  }

  const cols = tableColumns(schema, op.tableId)
  switch (op.op) {
    case 'add_records':
      return op.records.length > 0 ? [emitAddRecords(op, cols)] : []
    case 'update_records': {
      const groups = groupUpdate(
        op.updates.map((u) => ({
          rowId: u.id,
          fields: encodeFields(u.fields, cols, op.tableId)
        })),
        `update_records ${op.tableId}`
      )
      return groups.map((g) => ['BulkUpdateRecord', op.tableId, g.rowIds, g.fields])
    }
    case 'upsert_records':
      return op.records.length > 0 ? emitUpsert(op, cols) : []
    case 'update_where': {
      // Encode BEFORE the empty-match return: a mistyped `set` is wrong whether or not
      // any row matched today, and validate mode leans on this check for tables the
      // spec itself creates (where matching is never simulated).
      const encoded = encodeFields(op.set, cols, op.tableId)
      if (op.matchedRowIds.length === 0) return []
      // One value broadcast per matched row → rectangular by construction, asserted anyway.
      const columns: Record<string, CellValue[]> = {}
      for (const [colId, value] of Object.entries(encoded)) {
        columns[colId] = op.matchedRowIds.map(() => value)
      }
      assertRectangular(columns, op.matchedRowIds.length, `update_where ${op.tableId}`)
      return [['BulkUpdateRecord', op.tableId, op.matchedRowIds, columns]]
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema projection + batching
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The compiler's view of a column this spec creates: the DSL's type default (Text for data, Any
 * for a formula column) and its formula-ness, so a later write into it in the same spec is judged
 * exactly as a write into a live column would be.
 */
function projectedColumn(c: ColumnSpec): ColumnInfo {
  return {
    type: c.type ?? (c.formula && c.isFormula !== false ? 'Any' : 'Text'),
    isFormula: c.isFormula ?? Boolean(c.formula),
    formula: c.formula ?? ''
  }
}

/** The one line of the collision refusals that is the same whichever id collided. */
const RETRY_HINT =
  'Fix: if this spec is a retry, the previous apply already succeeded — continue from the ' +
  'current state or revert it with its undoToken; otherwise '

/**
 * The existing id `wanted` would collide with, or undefined. The engine's uniqueness test is
 * CASE-INSENSITIVE (identifiers.py uppercases the avoid set), so "name" collides with "Name".
 */
function collidingId(existing: Iterable<string>, wanted: string): string | undefined {
  const upper = wanted.toUpperCase()
  for (const id of existing) if (id.toUpperCase() === upper) return id
  return undefined
}

/** How the refusal names the existing id when it differs from the requested one only by case. */
function caseNote(existing: string, wanted: string): string {
  return existing === wanted ? '' : ` (as "${existing}" — ids collide case-insensitively)`
}

/** The part every "id already exists" refusal shares, from the case note to the consequence. */
function suffixedInstead(opName: string, wanted: string, existing: string): string {
  return (
    `${caseNote(existing, wanted)}. ${opName} would store it as "${wanted}2" while later ` +
    `operations in this spec would still target the existing "${existing}". `
  )
}

/**
 * An id that already exists is REFUSED rather than left to the engine, because the engine does
 * not fail it: AddTable/AddColumn suffix the id (Companies → Companies2, Foo → Foo2) and report
 * success, while every later op in the spec — and this projection — would target the requested
 * id, i.e. the ORIGINAL table or column. A naively re-run spec doubled a table's rows and left
 * an empty orphan, with success:true (live-proven on 1.7.17).
 */
function projectAddTable(schema: WorkingSchema, op: Extract<Operation, { op: 'add_table' }>) {
  const existing = collidingId(schema.keys(), op.tableId)
  if (existing !== undefined) {
    throw new Error(
      `Table "${op.tableId}" already exists in this document` +
        `${suffixedInstead('add_table', op.tableId, existing)}${RETRY_HINT}use add_column / ` +
        'modify_column / add_records on the existing table, rename_table it first, or choose ' +
        'a different tableId.'
    )
  }
  const cols = new Map<string, ColumnInfo>()
  for (const c of op.columns) {
    const twice = collidingId(cols.keys(), c.colId)
    if (twice !== undefined) {
      throw new Error(
        `add_table "${op.tableId}" names column "${c.colId}" twice${caseNote(twice, c.colId)}. ` +
          `Grist would create the second as "${c.colId}2" while later operations in this ` +
          `spec would still target "${twice}". Fix: give each column a distinct colId.`
      )
    }
    cols.set(c.colId, projectedColumn(c))
  }
  schema.set(op.tableId, cols)
}

/** Same refusal for a column id; see projectAddTable. */
function projectAddColumn(schema: WorkingSchema, op: Extract<Operation, { op: 'add_column' }>) {
  const cols = schema.get(op.tableId)
  if (!cols) return
  const { colId } = op.column
  const existing = collidingId(cols.keys(), colId)
  if (existing !== undefined) {
    throw new Error(
      `Column "${colId}" already exists in table "${op.tableId}"` +
        `${suffixedInstead('add_column', colId, existing)}${RETRY_HINT}use modify_column to ` +
        'change the existing column, rename_column it first, or choose a different colId.'
    )
  }
  cols.set(colId, projectedColumn(op.column))
}

/** Mirror what colInfo emits: an explicit isFormula wins, else a non-empty formula implies one. */
function projectModifyColumn(
  schema: WorkingSchema,
  op: Extract<Operation, { op: 'modify_column' }>
) {
  const cols = schema.get(op.tableId)
  const info = cols?.get(op.colId)
  if (!cols || !info) return
  const next: ColumnInfo = { ...info }
  if (op.changes.type !== undefined) next.type = op.changes.type
  if (op.changes.formula !== undefined) next.formula = op.changes.formula
  if (op.changes.isFormula !== undefined) next.isFormula = op.changes.isFormula
  else if (op.changes.formula) next.isFormula = true
  cols.set(op.colId, next)
}

/** Apply a schema op to the working schema so later ops in the same spec see its effect. */
function project(schema: WorkingSchema, op: SchemaOperation): void {
  switch (op.op) {
    case 'add_table':
      projectAddTable(schema, op)
      return
    case 'rename_table': {
      const taken = collidingId(
        [...schema.keys()].filter((id) => id !== op.tableId),
        op.newTableId
      )
      if (taken !== undefined) {
        throw new Error(
          `Table "${op.newTableId}" already exists in this document` +
            `${suffixedInstead('rename_table', op.newTableId, taken)}Fix: choose a different ` +
            'newTableId, or rename_table / remove_table the existing table first.'
        )
      }
      schema.set(op.newTableId, schema.get(op.tableId) ?? new Map())
      schema.delete(op.tableId)
      return
    }
    case 'remove_table':
      schema.delete(op.tableId)
      return
    case 'add_column':
      projectAddColumn(schema, op)
      return
    case 'modify_column':
      projectModifyColumn(schema, op)
      return
    case 'rename_column': {
      const cols = schema.get(op.tableId)
      const info = cols?.get(op.colId)
      if (cols !== undefined && info !== undefined) {
        const taken = collidingId(
          [...cols.keys()].filter((id) => id !== op.colId),
          op.newColId
        )
        if (taken !== undefined) {
          throw new Error(
            `Column "${op.newColId}" already exists in table "${op.tableId}"` +
              `${suffixedInstead('rename_column', op.newColId, taken)}Fix: choose a different ` +
              'newColId, or rename_column / remove_column the existing column first.'
          )
        }
        cols.delete(op.colId)
        cols.set(op.newColId, info)
      }
      return
    }
    case 'remove_column':
      schema.get(op.tableId)?.delete(op.colId)
      return
  }
}

/**
 * Carry the widgetOptions the emitted actions wrote into the working schema, so a later
 * modify_column in the same spec merges over THIS spec's options, not the doc's stale ones.
 * Read off the wire form rather than the op, so projection and emission can never disagree.
 */
function projectOptions(schema: WorkingSchema, op: SchemaOperation, actions: UserAction[]): void {
  const cols = schema.get(op.op === 'rename_table' ? op.newTableId : op.tableId)
  if (!cols) return
  const setOptions = (colId: string, info: unknown) => {
    const options = (info as { widgetOptions?: unknown } | undefined)?.widgetOptions
    const current = cols.get(colId)
    if (current && typeof options === 'string')
      cols.set(colId, { ...current, widgetOptions: options })
  }
  const [action] = actions
  if (!action) return
  if (op.op === 'add_table') {
    for (const c of action[2] as Array<{ id: string }>) setOptions(c.id, c)
  } else if (op.op === 'add_column') {
    setOptions(op.column.colId, action[3])
  } else if (op.op === 'modify_column') {
    setOptions(op.colId, action[3])
  }
}

/** Project one schema op onto the working schema and return what it emits. */
function projectOp(working: WorkingSchema, op: SchemaOperation): UserAction[] {
  // Project BEFORE emitting so intra-op references resolve — a self-referential add_table
  // (Manager Ref:Employees inside Employees, visibleCol Name) must see its own table. The
  // pre-projection column is what modify_column merges its widgetOptions over.
  const current = op.op === 'modify_column' ? working.get(op.tableId)?.get(op.colId) : undefined
  project(working, op)
  const actions = emitSchema(op, working, current)
  projectOptions(working, op, actions)
  return actions
}

function cloneSchema(schema: DocSchema): WorkingSchema {
  return new Map([...schema].map(([tableId, cols]) => [tableId, new Map(cols)]))
}

/**
 * The schema as it stands AFTER `ops` are applied. `compileOps` projects internally for its own
 * run, so a caller only needs this when it compiles a spec in SEGMENTS — which the orchestrator
 * does, because pages ops interleave with these and compile elsewhere. Without it, the segment
 * after a pages op would not see a table an earlier segment created.
 */
export function projectSchema(schema: DocSchema, ops: Operation[]): DocSchema {
  const working = cloneSchema(schema)
  for (const op of ops) {
    if (isSchemaOp(op)) projectOp(working, op)
  }
  return working
}

/** A failed compile, carrying the failing op's position structurally — no message parsing. */
export class CompileError extends Error {
  constructor(
    /** Index of the failing op WITHIN the array handed to compileOps (segment-local). */
    readonly opIndex: number,
    /** The failing op's kind, e.g. 'add_records'. */
    readonly op: Operation['op'],
    /** The failure itself, without the positional prefix. */
    readonly detail: string,
    cause: unknown
  ) {
    super(`operation ${opIndex} (${op}): ${detail}`, { cause })
    this.name = 'CompileError'
  }
}

/**
 * Compile an ordered spec into applyUserActions batches.
 *
 * Consecutive ops of the same kind merge into one batch; a schema↔data change starts a new one,
 * which is what keeps `BulkAddOrUpdateRecord` out of any apply that also carries schema actions.
 * Ops that resolve to nothing (no matched rows, no records) emit no actions and appear in no
 * batch — the caller reports those from its own inputs.
 */
export function compileOps(ops: Operation[], schema: DocSchema): CompiledBatch[] {
  const working = cloneSchema(schema)
  const batches: CompiledBatch[] = []
  let current: CompiledBatch | undefined

  for (const [index, op] of ops.entries()) {
    const schemaOp = isSchemaOp(op)
    let actions: UserAction[]
    try {
      // Compile is all-or-nothing, so mutating `working` ahead of a throw discards with the rest.
      actions = schemaOp ? projectOp(working, op) : emitData(op, working)
    } catch (err) {
      throw new CompileError(index, op.op, (err as Error).message, err)
    }
    if (actions.length === 0) continue
    const kind = schemaOp ? 'schema' : 'data'
    if (current === undefined || current.kind !== kind) {
      current = { kind, actions: [], opIndexes: [] }
      batches.push(current)
    }
    current.actions.push(...actions)
    current.opIndexes.push(...actions.map(() => index))
  }
  return batches
}
