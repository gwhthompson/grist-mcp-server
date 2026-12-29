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
 *   table_id, AddColumn's colRef, the per-group upsert counts and the added row
 *   ids. One op may emit several actions (records grouped by column set, in
 *   spec order) and an op that resolves to no rows emits NONE, so an op index
 *   can appear many times or not at all.
 *
 * - Batches alternate by kind. `BulkAddOrUpdateRecord` cannot share an apply
 *   with schema actions, so consecutive same-kind ops merge and a kind change
 *   starts a new batch. Op order is preserved, so a schema op a later data op
 *   depends on always lands in an earlier batch.
 *
 * - `schema` is the doc's tableId → colId → type view (the caller builds it from
 *   the openDoc meta tables). compileOps PROJECTS schema ops onto a private copy
 *   as it walks, so `add_table T` followed by `add_records T` in one spec
 *   type-checks against the table the spec is about to create. A rename or a
 *   removal reaches other tables, so it is not projected: the orchestrator ends
 *   a segment there and compiles the next against the engine's own schema. The
 *   projection holds only if the engine keeps the requested ids, and the engine does NOT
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
 * string → Ref, ≥2^31 → Int, junk → Bool, a date that does not exist → Date — which Grist stores
 * as hidden AltText: a cell that looks set but will not compute, sort or filter.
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
   * (a key set to null is deleted), also when `type` changes, as in Grist's interface.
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
  /** A trigger formula that a change to an existing row recomputes (recalcWhen "manual", recalcDeps). */
  recomputes?: boolean
  recalcWhen?: number
  colRef?: number
  /** On a reference: the colRef of the column it shows. */
  visibleCol?: number
  /** Its trigger formula runs on every row an add or an undo puts in the table, over a value given (recalcDeps). */
  runsOnNewRows?: boolean
  /** Its recalcDeps name the column itself, so the formula is there to replace the values given. */
  cleansItself?: boolean
}
/** colId → ColumnInfo, for one table. */
export type TableColumns = ReadonlyMap<string, ColumnInfo>
export interface TableInfo {
  columns: TableColumns
  /** On a summary table: the id of the table it summarises. */
  summaryOf?: string
  onDemand?: boolean
}
/** tableId → its table. Built by the caller from the openDoc meta tables. */
export type DocSchema = ReadonlyMap<string, TableInfo>

export interface CompiledBatch {
  kind: 'schema' | 'data' | 'onDemand'
  actions: UserAction[]
  /** Parallel to `actions`: the index of the Operation that emitted each action. */
  opIndexes: number[]
  /** Parallel to `actions`: whether the engine call has to end after this one. */
  endsCall: boolean[]
  /** What follows has to be compiled against a column's type or trigger settings that only Grist knows. */
  rereadsSchema?: boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// Coerce guard — rejects ONLY values live Grist stores as silent AltText
// ─────────────────────────────────────────────────────────────────────────────

const LIST_TYPES = new Set(['ChoiceList', 'RefList', 'Attachments'])
const DATE_TYPES = new Set(['Date', 'DateTime'])
/** The DateTime types a read and the grid show in UTC. */
const UTC_TYPES = new Set(['DateTime', 'DateTime:', 'DateTime:UTC'])
const REF_TYPE_RE = /^(?:Ref|RefList):(.+)$/
/** GristObjCode markers — a value read back FROM Grist, never valid input. */
const GRIST_OBJ_CODE = /^[ELRrOPUVSCDd]$/
/** The Bool words Grist reads, in any case but with no spaces around them. */
const BOOL_WORDS = new Set(['true', 'false', 'yes', 'no', '1', '0', ''])
/** The years 0000 to 9999, the ones a read shows; the end is exclusive. */
const DATE_SECONDS_MIN = -62167219200
const DATE_SECONDS_END = 253402300800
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

function rejectNumeric(colId: string, value: unknown, base: string): void {
  if (isDigitlessString(value)) {
    throw new Error(
      `Column "${colId}" has type ${base} but received the string ${JSON.stringify(value)}, which ` +
        'contains no digits and is not a number. Grist would store it as hidden AltText (it looks set ' +
        "but won't compute, sort, or filter). Fix: pass a number (e.g. 42), a numeric string " +
        '("42", "$5" and "1,234" all parse), or change the column to Text to store arbitrary text.'
    )
  }
  if (base === 'Int' && typeof value === 'number' && (value < INT32_MIN || value >= INT32_MAX)) {
    throw new Error(
      `Column "${colId}" has type Int but received ${value}, which is outside Grist's 32-bit integer ` +
        'range (−2147483648 … 2147483647). Grist would store it as hidden AltText. Fix: use a Numeric ' +
        'column for values this large.'
    )
  }
  if (base === 'Int' && typeof value === 'number' && !isInt(value)) {
    throw new Error(
      `Column "${colId}" has type Int but received ${value}, and Grist would drop the fraction. Fix: pass ` +
        `a whole number, or change the column to Numeric; the text "${value}" would lose its fraction too.`
    )
  }
}

function rejectBool(colId: string, value: unknown): void {
  if (!BOOL_WORDS.has(String(value).toLowerCase())) {
    throw new Error(
      `Column "${colId}" has type Bool but received ${JSON.stringify(value)}. Grist reads only ` +
        'true/false/yes/no/1/0 for Bool (text in any case, with no spaces around it). It would store ' +
        'any other text as hidden AltText and any other number as true. Fix: pass a boolean ' +
        '(true/false) or 0/1.'
    )
  }
}

function rejectRef(colId: string, value: unknown, columnType: string): void {
  if (value !== 0 && value !== '' && !isRowId(value)) {
    throw new Error(
      `Column "${colId}" is a reference (${columnType}) but received ${JSON.stringify(value)}. A Grist ` +
        'reference stores the numeric row id of the target row, from 1 to 2147483647, or 0 for none. ' +
        'There is NO lookup by display value on write, and Grist reads true as row 1 and can store ' +
        "anything else as hidden AltText. Fix: pass the target's numeric row id. grist_query with " +
        `tableId:"${REF_TYPE_RE.exec(columnType)?.[1]}" and where:{<shownColumn>: ${JSON.stringify(value)}} ` +
        'returns each row that holds it, with its id.'
    )
  }
}

/** Outside a list, Grist stores 0 and "" as the empty list. */
function rejectRefList(colId: string, value: unknown, columnType: string): void {
  if (value === 0 || value === '') return
  if (!(Array.isArray(value) ? value : [value]).every(isRowId)) {
    throw new Error(
      `Column "${colId}" is a reference list (${columnType}) but received ` +
        `${JSON.stringify(value)}. A reference list stores an array of numeric row ids, each from 1 to ` +
        '2147483647. There is NO lookup by display value on write, and Grist reads true as row 1 and ' +
        'refuses a list that holds anything else or turns it into text, in some cases only once the ' +
        'document is reopened. Fix: pass an array of numeric row ids (e.g. [1, 2]), or [] for an ' +
        'empty cell.'
    )
  }
}

/** Grist reads a text as the choices it spells. */
function rejectChoiceList(colId: string, value: unknown): void {
  if (typeof value === 'string' || Array.isArray(value)) return
  throw new Error(
    `Column "${colId}" has type ChoiceList but received ${JSON.stringify(value)}. A ChoiceList stores a ` +
      `list of texts, and Grist would store this as ${value ? 'hidden AltText' : 'an empty cell'}. Fix: ` +
      'pass an array of texts, ' +
      `["${value}"], or [] for an empty cell.`
  )
}

/** Grist can read a ChoiceList text of only these characters as an empty cell, which an upsert can match. */
const EMPTY_LIST_TEXT_RE = /^[\s,"[\]]*$/

function rejectListKey(colId: string, value: unknown, columnType: string): void {
  const base = baseType(columnType)
  const isEmpty = value === null || (typeof value === 'string' && EMPTY_LIST_TEXT_RE.test(value))
  if (!LIST_TYPES.has(base) || (base === 'ChoiceList' && isEmpty)) return
  throw new Error(
    `Column "${colId}" (${columnType}) received ${JSON.stringify(value)} in "require", but it stores a ` +
      'list, and Grist cannot match an upsert on a list. Fix: put another column in "require"' +
      `${base === 'ChoiceList' ? ' (or null here, for empty cells)' : ''}, or find the rows with ` +
      'grist_query and write to them with update_records by row id.'
  )
}

/**
 * Throw if `value` would be silently mishandled in a `columnType` column. Statically-decidable
 * cases only: no-op for null/undefined and for types with no zero-false-positive rule (Text,
 * Choice, Any), which are left to the engine.
 */
function coerceGuard(colId: string, value: unknown, columnType: string): void {
  if (value === null || value === undefined) return
  const base = baseType(columnType)
  if (base === 'Numeric' || base === 'Int') rejectNumeric(colId, value, base)
  else if (base === 'Bool') rejectBool(colId, value)
  else if (base === 'Ref') rejectRef(colId, value, columnType)
  else if (base === 'RefList' || base === 'Attachments') rejectRefList(colId, value, columnType)
  else if (base === 'ChoiceList') rejectChoiceList(colId, value)
  else if (DATE_TYPES.has(base)) rejectUnrealDate(colId, value, base)
}

const ISO_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i
const HOUR_OFFSET_RE = /(:.*[+-]\d{2})$/
const MICROSECONDS_RE = /\.\d{3}(\d{1,3})/

/**
 * The epoch seconds a Date/DateTime cell STORES for an ISO string, or null when the string is not
 * one. `YYYY-MM-DD` is UTC midnight (what a Date column holds); a datetime with a zone is its
 * instant; a ZONE-LESS datetime is read as UTC — the zone the typed read emits — never as the
 * server's local time, which bare Date.parse would use and which differs per deployment. ISO only,
 * and the calendar date must exist: Date.parse alone reads "01/31/2026", rolls "2026-02-29" over to
 * 1 March and, given a space for the "T", takes the year 0001 for 2001. It also drops the
 * microseconds Grist stores. Shared by the write and every filter lane (update_where / delete_where,
 * grist_query's records lane, set_page filters) so they can never disagree on what a value means.
 */
export function isoToEpochSeconds(value: string): number | null {
  const m = ISO_RE.exec(value)
  if (!m) return null
  const time = value.length > 10 ? value.replace(' ', 'T') : `${value}T00:00`
  const ms = Date.parse(`${time}${m[2] ? '' : 'Z'}`.replace(HOUR_OFFSET_RE, '$1:00'))
  const micros = Number(MICROSECONDS_RE.exec(value)?.[1]?.padEnd(3, '0') ?? 0)
  const real =
    !Number.isNaN(ms) && new Date(`${m[1]}T00:00Z`).toISOString().startsWith(m[1] as string)
  if (!real) return null
  return micros ? (ms * 1000 + micros) / 1e6 : ms / 1000
}

/** Text that is not ISO at all is left to Grist, which reads many other forms. */
function rejectUnrealDate(colId: string, value: unknown, base: string): void {
  if (typeof value === 'string' && ISO_RE.test(value) && isoToEpochSeconds(value) === null) {
    throw new Error(
      `Column "${colId}" has type ${base} but received the string ${JSON.stringify(value)}, which is ` +
        'written as an ISO date but names a day, time or offset that does not exist. Grist would ' +
        'empty the cell, or store hidden AltText or another date. Fix: pass a real one, like ' +
        '"2026-01-31" or "2026-01-31T09:30:00Z".'
    )
  }
  if (typeof value === 'string' || isDateSeconds(value)) return
  throw new Error(
    `Column "${colId}" has type ${base} but received ${JSON.stringify(value)}. The only number it holds is ` +
      'epoch seconds (not milliseconds) in the years 0000 to 9999. Fix: pass ISO text, like ' +
      '"2026-01-31" or "2026-01-31T09:30:00Z", epoch seconds, or null for an empty cell.'
  )
}

/**
 * Reject an array Grist would not store as given. In a ChoiceList a leading "L" is a mistake
 * (double-encoding) unless the column declares "L" as a choice; every other leading letter is
 * legitimate choice data. coerceGuard checks row id lists. On any other column an object-code tuple
 * is a value copied straight out of a read, and any other array an error cell.
 */
function assertStorableArray(colId: string, value: unknown, column: ColumnInfo): void {
  if (!Array.isArray(value)) return
  const base = baseType(column.type)
  const marker = String(value[0])
  if (LIST_TYPES.has(base)) {
    if (base !== 'ChoiceList' || marker !== 'L') return
    const { choices } = parseWidgetOptions(column.widgetOptions)
    if (Array.isArray(choices) && choices.includes('L')) return
    throw new Error(
      `Column "${colId}" received ${JSON.stringify(value)}, which reads as an already-encoded list: ` +
        `it starts with Grist's list marker "L", and "L" is not one of the column's choices. Fix: ` +
        'pass the natural form without the marker, ["a","b"] and not ["L","a","b"]; or, if "L" is a ' +
        "real choice, add it to the column's choices first (choices takes the complete list)."
    )
  }
  if (GRIST_OBJ_CODE.test(marker)) {
    throw new Error(
      `Column "${colId}" received ${JSON.stringify(value)}, which is a Grist wire sentinel ` +
        `(marker "${marker}") — a value read back FROM Grist (e.g. ["E",…] error), not an input. ` +
        'Provide a real value. (A cell hidden by access rules reads back as {"error":"Censored",…}.)'
    )
  }
  throw new Error(
    `Column "${colId}" has type ${base} but received the list ${JSON.stringify(value)}. Grist would ` +
      'store an error in the cell. Fix: pass one value, or change the column to ChoiceList (texts) ' +
      'or RefList:TableId (row ids) first.'
  )
}

/** Grist reads these digits as epoch seconds before it tries a dateFormat (parseDate.ts `parseTimeStamp`). */
const EPOCH_DIGITS_RE = /^\d{9,10}$/

/** An ISO date in a form the column's dateFormat cannot misread: YYYY-DD-MM reads 2026-02-01 as 2 January. */
function encodeDate(value: string, type: string): CellValue {
  const seconds = isoToEpochSeconds(value)
  if (seconds === null) return value
  const midnight = isoToEpochSeconds(value.slice(0, 10))
  if (baseType(type) === 'Date') return midnight
  if (UTC_TYPES.has(type) || ISO_RE.exec(value)?.[2] !== undefined) return seconds
  // Only Grist can apply the column's zone, and it reads ISO text day first in a YYYY-DD-MM column, unless
  // the time has a fraction. It does not read a month's name on 1 January 1970, which cannot swap.
  if (midnight === null || value.includes('.')) return value
  const time = value.slice(11) || '00:00'
  if (EPOCH_DIGITS_RE.test(String(midnight))) return `${midnight}T${time}`
  if (value.slice(5, 7) === value.slice(8, 10)) return value
  const day = new Date(midnight * 1000).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC'
  })
  return `${day} ${value.slice(0, 4)} ${time}`
}

/** Wire-encode one natural value: a list takes the `["L", …]` form, a date the one `encodeDate` gives. */
function encodeCell(value: unknown, type: string): CellValue {
  const base = baseType(type)
  if (value === null || value === undefined) return null
  if (LIST_TYPES.has(base) && Array.isArray(value)) {
    return ['L', ...(base === 'ChoiceList' ? value.map(String) : value)]
  }
  if (typeof value === 'string' && DATE_TYPES.has(base)) return encodeDate(value, type)
  return value as CellValue
}

// ─────────────────────────────────────────────────────────────────────────────
// Schema lookup
// ─────────────────────────────────────────────────────────────────────────────

/** A DocSchema its owner may still change. */
export type WorkingSchema = Map<string, TableInfo & { columns: Map<string, ColumnInfo> }>

function tableColumns(schema: DocSchema, tableId: string): TableColumns {
  const cols = schema.get(tableId)?.columns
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
 * which the engine allows on one (useractions.py `require_add_keys`, v1.7.17). An EMPTY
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
    if (role === 'match') rejectListKey(colId, value, column.type)
    assertStorableArray(colId, value, column)
    coerceGuard(colId, value, column.type)
    out[colId] = encodeCell(value, column.type)
  }
  return out
}

const isInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= INT32_MIN && value < INT32_MAX
const isRowId = (value: unknown): boolean => isInt(value) && value >= 1
const isDateSeconds = (value: unknown): boolean =>
  typeof value === 'number' && value >= DATE_SECONDS_MIN && value < DATE_SECONDS_END
const isNumberOrNull = (value: unknown): boolean => value === null || typeof value === 'number'

interface StoredKind {
  stores: string
  accepts: (value: unknown) => boolean
  fix: string
}

const TEXT_KIND: StoredKind = {
  stores: 'text',
  accepts: (value) => value === null || typeof value === 'string',
  fix: 'a text ("5", not 5), or by "" and null for empty cells'
}

const NUMBER_KIND: StoredKind = {
  stores: 'a number',
  accepts: isNumberOrNull,
  fix: 'a number (5, not "5"), or by null for empty cells'
}

/** What a cell of each scalar type normally stores, so the only values a write may filter it by. */
export const STORED_KINDS: Readonly<Record<string, StoredKind>> = {
  Id: {
    stores: 'a row id, 1 or higher',
    accepts: isRowId,
    fix: 'the row ids grist_query returns'
  },
  Text: TEXT_KIND,
  Choice: TEXT_KIND,
  Numeric: NUMBER_KIND,
  ManualSortPos: NUMBER_KIND,
  Int: {
    stores: 'a 32-bit whole number',
    accepts: (value) => value === null || isInt(value),
    fix: 'a whole number (5, not "5"), or by null for empty cells'
  },
  Bool: {
    stores: 'true or false',
    accepts: (value) => typeof value === 'boolean',
    fix: 'true or false (false is the default of an empty cell)'
  },
  Date: {
    stores: 'a date',
    accepts: (value) =>
      typeof value === 'string'
        ? value.length === 10 && isoToEpochSeconds(value) !== null
        : isNumberOrNull(value),
    fix: 'an ISO date that exists, with no time, like "2026-01-31", by epoch seconds, or by null for empty cells'
  },
  DateTime: {
    stores: 'a point in time',
    accepts: (value) =>
      typeof value === 'string'
        ? isoToEpochSeconds(value) !== null && ISO_RE.exec(value)?.[2] !== undefined
        : isNumberOrNull(value),
    fix:
      'an ISO date and time that exists, with Z or an offset, like "2026-01-31T09:00:00Z" (a filter ' +
      "does not apply the column's zone), by epoch seconds, or by null for empty cells"
  },
  Ref: {
    stores: 'a row id',
    accepts: (value) => isInt(value) && value >= 0,
    fix:
      "the referenced row's numeric row id, never the text it shows, or by 0, the default of an " +
      'empty cell'
  }
}

const BY_ROW_ID =
  'list the rows with grist_query, then use update_records or remove_records by row id, or filter ' +
  'by {"id": [1, 2]}'

/**
 * The text ["Ann"] or [0,1] in a RefList or Attachments cell counts as a list too. The hex matches a list
 * stored as a binary blob, so the SQL fails on it and does not skip it.
 */
const listRowsSql = (tableId: string, colId: string, test: string): string =>
  `SELECT T.id FROM "${tableId}" T WHERE (SELECT ${test} AND (min(type = 'text') OR ` +
  `min(type = 'integer')) FROM json_each(CASE WHEN json_valid(T."${colId}") AND T."${colId}" LIKE '[%' ` +
  `OR substr(T."${colId}", 6, 6) = x'75010000004C' THEN T."${colId}" END))`

/** The rows whose list cell holds one value. */
export const listMemberSql = (tableId: string, colId: string): string =>
  listRowsSql(tableId, colId, 'max(atom = ?)')

/** The rows whose list cell holds exactly two values, in that order. */
export const wholeListSql = (tableId: string, colId: string): string =>
  listRowsSql(tableId, colId, 'json_group_array(atom) = json_array(?, ?)')

/** What an empty list cell normally holds: null, or [] where a formula finds nothing. */
export const EMPTY_LIST: readonly unknown[] = [null, []]

function listFilterValues(
  tableId: string,
  colId: string,
  type: string,
  given: unknown[]
): readonly unknown[] {
  if (given.length > 0 && given.every((value) => value === null)) return EMPTY_LIST
  throw new Error(
    `Column "${colId}" (${type}) stores a list, and "where" compares with the stored value without ` +
      'looking inside it, so a write filters this column only by null, for empty cells. It received ' +
      `${JSON.stringify(given.find((value) => value !== null) ?? [])}. Fix: ${BY_ROW_ID}. For the ` +
      'rows whose list holds one value, use its sql, which needs full read access to the document: ' +
      `${listMemberSql(tableId, colId)}.`
  )
}

/** Refuse where the column does not say what a cell stores, so a value a read shows may match nothing. */
function refuseUnknowable(colId: string, type: string, onDemand: boolean): never {
  const reason = onDemand
    ? 'is in an on-demand table, which compares in the database and not as Grist does, so null finds ' +
      'no empty cell'
    : 'has no type, so what its cells store is not known: a formula can return a record, a date or a ' +
      'list, which reads as 1, "2026-01-31" or [] and may not be found by that value'
  const typeFirst = onDemand ? '' : 'give the column its type first with modify_column. Or '
  throw new Error(
    `Column "${colId}" (${type}) ${reason}. A write can filter here only by "id". Fix: ` +
      `${typeFirst}${BY_ROW_ID}.`
  )
}

function filterValues(
  tableId: string,
  colId: string,
  type: string,
  given: unknown
): readonly unknown[] {
  const values: unknown[] = Array.isArray(given) ? given : [given]
  const base = baseType(type)
  if (LIST_TYPES.has(base)) return listFilterValues(tableId, colId, type, values)
  const kind = STORED_KINDS[base]
  if (kind === undefined) return refuseUnknowable(colId, type, false)
  if (values.length === 0) {
    throw new Error(
      `Column "${colId}" (${type}) received an empty list in "where", which names no value and so ` +
        'matches no row. Fix: give at least one value, or leave this operation out of the spec.'
    )
  }
  const stray = values.find((value) => !kind.accepts(value))
  if (stray !== undefined) {
    const onlyThatText = typeof stray === 'string' && isoToEpochSeconds(stray) === null
    throw new Error(
      `Column "${colId}" (${type}) stores ${kind.stores}, and "where" compares with the stored value. ` +
        `${JSON.stringify(stray)} is not such a value` +
        `${onlyThatText ? ', so it would select only cells that hold exactly that text' : ''}. ` +
        `Fix: filter by ${kind.fix}.${base === 'Id' ? '' : ` Or ${BY_ROW_ID}.`}`
    )
  }
  return DATE_TYPES.has(base)
    ? values.map((value) => (typeof value === 'string' ? isoToEpochSeconds(value) : value))
    : values
}

/**
 * A write's `where` as Grist's records filter (`{col: [values]}`). A filter that matches nothing
 * reads like "no such rows" and lets the next operation run, so a value of another kind than the
 * column stores is refused here, before the filter is sent.
 */
export function encodeFilter(
  tableId: string,
  where: Record<string, unknown>,
  schema: DocSchema
): Record<string, readonly unknown[]> {
  const cols = tableColumns(schema, tableId)
  return Object.fromEntries(
    Object.entries(where).map(([colId, given]) => {
      const type = colId === 'id' ? 'Id' : columnOf(cols, colId, tableId).type
      if (colId !== 'id' && schema.get(tableId)?.onDemand) refuseUnknowable(colId, type, true)
      return [colId, filterValues(tableId, colId, type, given)]
    })
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Record grouping (#17): a column a record does not name stays out of its action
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
 * Transpose records of one column set into Grist's parallel-array form. A record MISSING a key is
 * the blanking hazard itself, so this throws rather than fabricate a null for it (an explicit
 * `{k: null}` is a real value).
 */
function transpose(
  records: Array<Record<string, CellValue>>,
  where: string
): Record<string, CellValue[]> {
  const out: Record<string, CellValue[]> = {}
  for (const key of Object.keys(records[0] ?? {})) {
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

const columnSet = (fields: Record<string, CellValue>): string =>
  Object.keys(fields).sort().join(',')

/**
 * Split records into runs of CONSECUTIVE records with the same `shape`, one action per run. Filling
 * an unnamed column with null instead would blank it and suppress its trigger formula; spec order
 * makes the last write to a row win and keeps added row ids in input order. A `repeatKey` seen
 * earlier in the run starts a new one: an upsert's require values must be unique within one action.
 */
function consecutiveRuns<T>(
  records: T[],
  shape: (record: T) => string,
  repeatKey?: (record: T) => string
): T[][] {
  const runs: T[][] = []
  let runShape: string | undefined
  let keys = new Set<string>()
  for (const record of records) {
    const recordShape = shape(record)
    const key = repeatKey?.(record)
    if (recordShape !== runShape || (key !== undefined && keys.has(key))) {
      runs.push([])
      runShape = recordShape
      keys = new Set()
    }
    runs.at(-1)?.push(record)
    if (key !== undefined) keys.add(key)
  }
  return runs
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
  if ('rulesOptions' in given) {
    throw new Error(
      `Column "${colId}": rulesOptions is not a widgetOptions key you can set, because its styles have to ` +
        "match the column's conditional rules one for one. Fix: set the rules and their styles together " +
        'in the top-level "rules", e.g. rules:[{formula:"$Amount > 1000", style:{fillColor:"#FD8182"}}].'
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
 * A Ref/RefList type must name a table that exists at this point in the spec, and visibleCol a
 * column of that table: the engine stores `Ref:Nope` and reports success, and a Ref AddTable makes
 * before its target table stays broken after the table arrives.
 */
function assertColumnType(
  spec: Partial<ColumnSpec>,
  storedType: string | undefined,
  colId: string,
  schema: DocSchema
): void {
  const { visibleCol } = spec
  if (spec.type === undefined && visibleCol === undefined) return
  // On modify the stored type stands in for an omitted one, so visibleCol alone can re-point a display.
  const type = spec.type ?? storedType
  if (type === undefined) {
    throw new Error(
      `Column "${colId}" sets visibleCol "${visibleCol}" but no type. visibleCol names a ` +
        'column of the REFERENCED table, so the column must be a reference — add ' +
        'type:"Ref:TargetTable" (or "RefList:TargetTable").'
    )
  }
  const base = baseType(type)
  if (base !== 'Ref' && base !== 'RefList') {
    if (visibleCol === undefined) return
    throw new Error(
      `Column "${colId}" sets visibleCol "${visibleCol}" but its type is "${type}". ` +
        'visibleCol applies only to Ref:TableId / RefList:TableId columns.'
    )
  }
  const target = REF_TYPE_RE.exec(type)?.[1]
  if (target === undefined) {
    throw new Error(
      `Column "${colId}": type "${type}" names no referenced table. Write it as ${base}:TableId, ` +
        `e.g. "${base}:People".`
    )
  }
  const targetCols = schema.get(target)?.columns
  if (targetCols === undefined) {
    throw new Error(
      `Column "${colId}": type "${type}" references table "${target}", which does not exist at ` +
        'this point in the spec. Create it with an earlier add_table op, or fix the type. For two ' +
        'tables that reference each other, add both tables first, then add each reference column ' +
        'with add_column.'
    )
  }
  if (visibleCol !== undefined && !targetCols.has(visibleCol)) {
    const available = [...targetCols.keys()].filter(isUserColumn)
    throw new Error(
      `Column "${colId}": visibleCol "${visibleCol}" is not a column of "${target}". ` +
        `Available columns: ${available.join(', ')}.`
    )
  }
}

/**
 * A DateTime that names no zone gets the document's, as in Grist's interface: a formula reads a bare
 * one as New York time. A column that is a DateTime already keeps its type, there as here.
 */
function typeToStore(type: string, timezone: string, current: ColumnInfo | undefined): string {
  if (type !== 'DateTime' && type !== 'DateTime:') return type
  return current && baseType(current.type) === 'DateTime' ? current.type : `DateTime:${timezone}`
}

/**
 * The colInfo payload shared by AddVisibleColumn and ModifyColumn (AddTable adds `id` + a type default).
 *
 * The DSL promises that a formula makes a formula column unless isFormula:false, and leaves a
 * trigger-formula column a data column. The engine makes neither promise: AddTable/AddColumn with a
 * bare `formula` mint a DATA column whose formula runs once as a default, silently stringifying
 * results into the (defaulted-Text) column and hiding formula errors from validate.
 */
function colInfo(
  spec: Partial<ColumnSpec>,
  colId: string,
  schema: DocSchema,
  timezone: string,
  /** modify_column only: the column as it stands, so widgetOptions merge over what is stored. */
  current?: ColumnInfo
): Record<string, unknown> {
  assertColumnType(spec, current?.type, colId, schema)
  const info: Record<string, unknown> = {}
  if (spec.type !== undefined) info.type = typeToStore(spec.type, timezone, current)
  if (spec.label !== undefined) info.label = spec.label
  if (spec.description !== undefined) info.description = spec.description
  if (spec.formula !== undefined) info.formula = spec.formula
  if (spec.isFormula !== undefined) info.isFormula = spec.isFormula
  else if (spec.formula) info.isFormula = !(current?.formula && current.isFormula === false)
  const stored = parseWidgetOptions(current?.widgetOptions)
  const kept =
    current && convertsValues(current, info) ? keptOptions(current, info, schema) : stored
  const options = widgetOptionsJson(spec.widgetOptions, spec.choices, colId, kept)
  if (options !== undefined) info.widgetOptions = options
  else if (JSON.stringify(kept) !== JSON.stringify(stored))
    info.widgetOptions = JSON.stringify(kept)
  return info
}

/**
 * Whether Grist's interface would convert the column's values: those of a data column whose type or
 * referenced table changes. ModifyColumn alone casts them in Python, which makes a list the text
 * "('VIP', 'New')" and keeps a row id that names another row in the new table.
 */
function convertsValues(current: ColumnInfo, sent: Partial<ColumnInfo>): boolean {
  const { type, isFormula } = { ...current, ...sent }
  // Grist gives an untyped formula's values the new type itself, and storing them first makes them text.
  const untyped = current.isFormula && current.type === 'Any'
  if (isFormula || untyped || type === 'Any' || type === current.type) return false
  return REF_TYPE_RE.test(type) || baseType(type) !== baseType(current.type)
}

/** The options a converted column starts from in Grist's interface (TypeConversion.ts). */
function keptOptions(
  current: ColumnInfo,
  { type }: Partial<ColumnInfo>,
  schema: DocSchema
): Record<string, unknown> {
  const own = parseWidgetOptions(current.widgetOptions)
  const target = schema.get(REF_TYPE_RE.exec(current.type)?.[1] ?? '')
  const shown = [...(target?.columns.values() ?? [])].find(
    ({ colRef }) => colRef !== undefined && colRef === current.visibleCol
  )
  return {
    ...own,
    ...parseWidgetOptions(shown?.widgetOptions),
    rulesOptions: own.rulesOptions,
    ...(type === 'Bool' && { widget: undefined })
  }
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

/**
 * The AddTable / AddVisibleColumn payload. The type default is the DSL's own: a formula result forced into
 * Text would store stringified numbers, and the engine's AddColumn default, an Any column, would
 * become Numeric when "1001" is the first value written.
 */
function addedColInfo(c: ColumnSpec, schema: DocSchema, timezone: string): Record<string, unknown> {
  return {
    type: c.formula && c.isFormula !== false ? 'Any' : 'Text',
    ...colInfo(c, c.colId, schema, timezone)
  }
}

/** Why a change between Date and DateTime is refused to a user who cannot read all of the table. */
export const READS_WHOLE_COLUMN =
  'A change between Date and DateTime has to read every cell of the column, because Grist can turn text in ' +
  'it into dates and the tool puts that text back. Fix: have a user who can read the whole table make ' +
  'the change, or change the rule.'

/** Whether a change of type is between Date and DateTime, which keeps each cell of text as it is. */
export function convertsDays(from: string, to: string): boolean {
  return DATE_TYPES.has(baseType(from)) && DATE_TYPES.has(baseType(to))
}

const ATTACHMENTS_UNGROUPABLE =
  'Grist cannot group by an Attachments column, and the attempt would make it fail later writes to the ' +
  'table. Fix: add a new Attachments column, or first remove the widgets that show the summary.'
const LISTS_UNGROUPABLE =
  'Grist cannot group by a list in an Any column, and the attempt can make it refuse every write to the ' +
  'document. Fix: leave it a ChoiceList, or, if it is not a formula column, make it Text, which turns ' +
  'each list into one text such as "blue, red".'

/** The metadata of a summary table marks the columns it groups by as data, and only those. */
function assertNotGrouped(
  schema: DocSchema,
  tableId: string,
  colId: string,
  from: string,
  to: unknown
): void {
  const keepsLists = from === 'ChoiceList' && to === 'Any'
  if (to !== 'Attachments' && !keepsLists) return
  for (const [summaryId, { summaryOf, columns }] of schema) {
    if (summaryOf !== tableId || columns.get(colId)?.isFormula !== false) continue
    throw new Error(
      `Column "${tableId}.${colId}" cannot become ${to}: the summary table "${summaryId}" groups by it. ` +
        (keepsLists ? LISTS_UNGROUPABLE : ATTACHMENTS_UNGROUPABLE)
    )
  }
}

/** A change between two of these stores each number as SQLite's own, so there is nothing to encode again. */
const STORES_NUMBERS = /^(?:Int|Numeric|Date|DateTime(?::.*)?|Ref:.+)$/

/** The type to pass through: SQLite declares it otherwise and its empty value is the same. Any does for the rest. */
const WAY_ROUND: Record<string, string> = {
  Bool: 'Int',
  Numeric: 'Int',
  Date: 'DateTime',
  DateTime: 'Date'
}

/**
 * Grist encodes converted cells by the old type, and encodes them again when a column's SQL type changes.
 * A summary table stores the members of a list it groups by, not the list.
 */
function encodeAgain(
  tableId: string,
  colId: string,
  sent: Partial<ColumnInfo>,
  current: ColumnInfo,
  schema: DocSchema
): UserAction[] {
  const { type, isFormula } = { ...current, ...sent }
  if (type === current.type || type === 'Any' || schema.get(tableId)?.onDemand) return []
  if (STORES_NUMBERS.test(current.type) && STORES_NUMBERS.test(type)) return []
  const grouped = type === 'ChoiceList' ? 'Choice' : type.replace('RefList:', 'Ref:')
  const summaries = [...schema].flatMap(([id, { summaryOf, columns }]) =>
    summaryOf === tableId && columns.get(colId)?.isFormula === false ? [[id, grouped] as const] : []
  )
  const stored = [...(isFormula ? [] : [[tableId, type] as const]), ...summaries]
  const steps = stored.flatMap(([id, final]) =>
    [WAY_ROUND[baseType(type)] ?? 'Any', final].map((through) => [
      'ModifyColumn',
      id,
      colId,
      { type: through }
    ])
  )
  return steps.length === 0 ? [] : [['ApplyDocActions', steps]]
}

/** Grist's own conversion of the values, with the arguments its interface gives it. */
function emitConversion(
  { tableId, colId, changes: { visibleCol } }: Extract<Operation, { op: 'modify_column' }>,
  { type = '', widgetOptions, ...settings }: Partial<ColumnInfo>,
  current: ColumnInfo,
  schema: DocSchema
): UserAction[] {
  const target = REF_TYPE_RE.exec(type)?.[1] ?? ''
  const stored = REF_TYPE_RE.exec(current.type)?.[1] === target ? current.visibleCol : undefined
  const shown = visibleCol ? schema.get(target)?.columns.get(visibleCol)?.colRef : stored
  // Grist converts dates only when their type names its zone. No other type is sent back, because Grist may
  // have typed an empty column since, from its first value.
  const zoned = DATE_TYPES.has(baseType(current.type)) && {
    type: UTC_TYPES.has(current.type) ? 'DateTime:UTC' : current.type
  }
  const options = widgetOptions ?? current.widgetOptions ?? ''
  return [
    ['ModifyColumn', tableId, colId, { ...settings, ...zoned }],
    // A reference finds its row by the column it shows, or by row id (0).
    ['ConvertFromColumn', tableId, colId, colId, type, options, shown ?? 0],
    ...encodeAgain(tableId, colId, { ...settings, type }, current, schema),
    // Last, because Grist reads each value in the format the column has.
    ...(widgetOptions === undefined
      ? []
      : [['ModifyColumn', tableId, colId, { widgetOptions }] as UserAction])
  ]
}

function emitSchema(
  op: SchemaOperation,
  schema: DocSchema,
  timezone: string,
  current?: ColumnInfo
): UserAction[] {
  switch (op.op) {
    case 'add_table': {
      if (op.columns.length === 0) {
        throw new Error(
          `add_table "${op.tableId}" needs at least one column, e.g. ` +
            'columns:[{colId:"Name", type:"Text"}]. Do not include manualSort — Grist adds it.'
        )
      }
      // Grist's AddTable takes `id`, not `colId`.
      const columns = op.columns.map((c) => ({ id: c.colId, ...addedColInfo(c, schema, timezone) }))
      return [['AddTable', op.tableId, columns]]
    }
    case 'rename_table':
      return [['RenameTable', op.tableId, op.newTableId]]
    case 'remove_table':
      return [['RemoveTable', op.tableId]]
    case 'add_column':
      // AddColumn would leave the column out of the grids on the document's pages.
      return [
        ['AddVisibleColumn', op.tableId, op.column.colId, addedColInfo(op.column, schema, timezone)]
      ]
    case 'modify_column': {
      if (op.changes.colId !== undefined && op.changes.colId !== op.colId) {
        throw new Error(
          `modify_column on "${op.tableId}.${op.colId}" cannot change the colId to ` +
            `"${op.changes.colId}" — use a rename_column op for that.`
        )
      }
      if (!current) {
        throw new Error(
          `Column "${op.tableId}.${op.colId}" does not exist (check the id), or access rules hide it from this ` +
            "API key's user, and a change to settings the tool cannot read could wipe them. Fix: correct " +
            'the id, or have a user who can read the column make the change.'
        )
      }
      const info = colInfo(op.changes, op.colId, schema, timezone, current)
      assertNotGrouped(schema, op.tableId, op.colId, current.type, info.type)
      // A label change alone would also rename the column id to match it; this keeps the id.
      if (op.changes.label !== undefined) info.untieColIdFromLabel = true
      return convertsValues(current, info)
        ? emitConversion(op, info, current, schema)
        : [
            ['ModifyColumn', op.tableId, op.colId, info],
            ...encodeAgain(op.tableId, op.colId, info, current, schema)
          ]
    }
    case 'rename_column':
      return [['RenameColumn', op.tableId, op.colId, op.newColId]]
    case 'remove_column':
      return [['RemoveColumn', op.tableId, op.colId]]
  }
}

function emitUpsert(
  op: Extract<Operation, { op: 'upsert_records' }>,
  cols: TableColumns,
  onDemand = false
): UserAction[] {
  if (onDemand) {
    throw new Error(
      `Table "${op.tableId}" is an on-demand table, and Grist does not look at its rows for a match, so an ` +
        'upsert could add a second row beside the one it should update, or change another row. Fix: find ' +
        'the matching row ids with grist_query, then use update_records for those rows and add_records ' +
        'for the rest.'
    )
  }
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
  const where = `upsert_records ${op.tableId}`
  const encoded = op.records.map((r) => ({
    require: encodeFields(r.require, cols, op.tableId, 'match'),
    fields: encodeFields(r.fields, cols, op.tableId)
  }))
  const runs = consecutiveRuns(
    encoded,
    (r) => `${columnSet(r.require)}:${columnSet(r.fields)}`,
    (r) =>
      JSON.stringify(
        Object.keys(r.require)
          .sort()
          .map((k) => String(r.require[k]))
      )
  )
  return runs.map((run) => [
    'BulkAddOrUpdateRecord',
    op.tableId,
    transpose(
      run.map((r) => r.require),
      where
    ),
    transpose(
      run.map((r) => r.fields),
      where
    ),
    options
  ])
}

function emitData(op: DataOperation, schema: DocSchema): UserAction[] {
  // Neither needs column types — resolving them would reject a table the caller never reads.
  if (op.op === 'remove_records') {
    // Grist records a repeated row twice in its undo, which then fails on the second.
    const rowIds = [...new Set(op.rowIds)]
    return rowIds.length > 0 ? [['BulkRemoveRecord', op.tableId, rowIds]] : []
  }
  if (op.op === 'delete_where') {
    return op.matchedRowIds.length > 0 ? [['BulkRemoveRecord', op.tableId, op.matchedRowIds]] : []
  }

  const cols = tableColumns(schema, op.tableId)
  const source = schema.get(op.tableId)?.summaryOf
  if (source !== undefined && (op.op === 'add_records' || op.op === 'upsert_records')) {
    throw new Error(
      `Table "${op.tableId}" is a summary of table "${source}": Grist makes its rows from the rows of ` +
        `"${source}", and drops one added to it without an error. Fix: write the record to "${source}", ` +
        'and the summary follows.'
    )
  }
  switch (op.op) {
    case 'add_records': {
      const encoded = op.records.map((r) => encodeFields(r, cols, op.tableId))
      return consecutiveRuns(encoded, columnSet).map((run) => [
        'BulkAddRecord',
        op.tableId,
        run.map(() => null),
        transpose(run, `add_records ${op.tableId}`)
      ])
    }
    case 'update_records': {
      const encoded = op.updates.map(
        (u) => [u.id, encodeFields(u.fields, cols, op.tableId)] as const
      )
      return consecutiveRuns(encoded, ([, fields]) => columnSet(fields)).map((run) => {
        // A row goes once per action, with its last write: Grist drops a value equal to the one
        // stored before the action, and a second action would recompute this one's trigger columns.
        const rows = new Map(run)
        return [
          'BulkUpdateRecord',
          op.tableId,
          [...rows.keys()],
          transpose([...rows.values()], `update_records ${op.tableId}`)
        ]
      })
    }
    case 'upsert_records':
      return emitUpsert(op, cols, schema.get(op.tableId)?.onDemand)
    case 'update_where': {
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

/** The one line of the collision refusals that is the same whichever id collided. */
const RETRY_HINT =
  'Fix: if this spec is a retry, the previous apply already succeeded — continue from the ' +
  'current state or revert it with its undoToken; otherwise '

/**
 * The existing id `wanted` would collide with, or undefined; a rename leaves out `renamedFrom`, the
 * id it gives up. The engine's uniqueness test is CASE-INSENSITIVE (identifiers.py uppercases the
 * avoid set), so "name" collides with "Name".
 */
function collidingId(
  existing: Iterable<string>,
  wanted: string,
  renamedFrom?: string
): string | undefined {
  const upper = wanted.toUpperCase()
  for (const id of existing) if (id !== renamedFrom && id.toUpperCase() === upper) return id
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
    // What AddTable stores for a field its action leaves out; projectEmitted overlays the rest.
    cols.set(c.colId, { type: 'Text', isFormula: false, formula: '' })
  }
  schema.set(op.tableId, { columns: cols })
}

/** Grist also keeps a table's column ids distinct from those of its summary tables. */
function assertFreeOnSummaries(
  schema: WorkingSchema,
  opName: 'add_column' | 'rename_column' | 'reverseCol',
  tableId: string,
  wanted: string,
  renamedFrom?: string
): void {
  for (const [summaryId, { summaryOf, columns }] of schema) {
    if (summaryOf !== tableId) continue
    const taken = collidingId(columns.keys(), wanted, renamedFrom)
    if (taken === undefined) continue
    throw new Error(
      `Column "${wanted}" cannot be used in table "${tableId}": its summary table "${summaryId}" ` +
        `has a column "${taken}", and Grist keeps the two tables' column ids apart in any letter ` +
        `case. ${opName} would store it as "${wanted}2", where later operations in this spec would ` +
        'not find it. Fix: choose a different id' +
        // Every summary formula reads $group, so that column stays.
        (taken === 'group' ? '.' : `, or rename_column "${taken}" on "${summaryId}" first.`)
    )
  }
}

/** Same refusal for a column id; see projectAddTable. */
function projectAddColumn(schema: WorkingSchema, op: Extract<Operation, { op: 'add_column' }>) {
  const cols = schema.get(op.tableId)?.columns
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
  assertFreeOnSummaries(schema, op.op, op.tableId, colId)
  // AddColumn's own default is an empty formula column; projectEmitted overlays what it sends.
  cols.set(colId, { type: 'Any', isFormula: true, formula: '' })
}

/** Same refusal for a rename. */
function assertTableIdFree(schema: WorkingSchema, op: Extract<Operation, { op: 'rename_table' }>) {
  const taken = collidingId(schema.keys(), op.newTableId, op.tableId)
  if (taken !== undefined) {
    throw new Error(
      `Table "${op.newTableId}" already exists in this document` +
        `${suffixedInstead('rename_table', op.newTableId, taken)}Fix: choose a different ` +
        'newTableId, or rename_table / remove_table the existing table first.'
    )
  }
}

function assertColumnIdFree(
  schema: WorkingSchema,
  op: Extract<Operation, { op: 'rename_column' }>
): void {
  const cols = schema.get(op.tableId)?.columns
  if (!cols?.has(op.colId)) return
  const taken = collidingId(cols.keys(), op.newColId, op.colId)
  if (taken !== undefined) {
    throw new Error(
      `Column "${op.newColId}" already exists in table "${op.tableId}"` +
        `${suffixedInstead('rename_column', op.newColId, taken)}Fix: choose a different ` +
        'newColId, or rename_column / remove_column the existing column first.'
    )
  }
  assertFreeOnSummaries(schema, op.op, op.tableId, op.newColId, op.colId)
}

/**
 * Carry the column settings the emitted action stores into the working schema, so later ops are
 * judged against, and merge over, what the engine will hold. Read off the wire form rather than the
 * op, so projection and emission can never disagree.
 */
function projectEmitted(schema: WorkingSchema, op: SchemaOperation, actions: UserAction[]): void {
  const [action] = actions
  const cols = schema.get(op.tableId)?.columns
  if (!action || !cols) return
  const store = (colId: string, sent: Partial<ColumnInfo>) => {
    const before = cols.get(colId)
    if (!before) return
    const { type, isFormula, formula, widgetOptions, visibleCol } = { ...before, ...sent }
    cols.set(colId, { ...before, type, isFormula, formula, widgetOptions, visibleCol })
  }
  if (op.op === 'add_table') {
    for (const c of action[2] as Array<Partial<ColumnInfo> & { id: string }>) store(c.id, c)
  } else if (op.op === 'add_column' || op.op === 'modify_column') {
    for (const [name, , colId, sent, type, , visibleCol] of actions) {
      const converted = { type, visibleCol } as Partial<ColumnInfo>
      store(colId as string, name === 'ConvertFromColumn' ? converted : (sent as object))
    }
  }
}

/** The reverse column an op asks for: a new column in the referenced table, under the same refusals. */
function projectReverseColumns(schema: WorkingSchema, op: SchemaOperation): void {
  const specs =
    op.op === 'add_table'
      ? op.columns
      : op.op === 'add_column'
        ? [op.column]
        : op.op === 'modify_column'
          ? [{ ...op.changes, colId: op.colId }]
          : []
  for (const { colId, reverseCol } of specs) {
    const type = schema.get(op.tableId)?.columns.get(colId)?.type ?? ''
    const target = REF_TYPE_RE.exec(type)?.[1] ?? ''
    const cols = schema.get(target)?.columns
    if (reverseCol === undefined || cols === undefined) continue
    const taken = collidingId(cols.keys(), reverseCol)
    if (taken !== undefined) {
      throw new Error(
        `Column "${colId}" sets reverseCol "${reverseCol}", but table "${target}" has a column ` +
          `"${taken}" at this point in the spec, and ids collide in any letter case. Grist would ` +
          `store the reverse column as "${reverseCol}2", where later operations in this spec would ` +
          `not find it. Fix: choose a different reverseCol, or leave it out if "${taken}" is ` +
          `already the reverse of "${colId}".`
      )
    }
    assertFreeOnSummaries(schema, 'reverseCol', target, reverseCol)
    cols.set(reverseCol, { type: `RefList:${op.tableId}`, isFormula: false, formula: '' })
  }
}

/** Project one schema op onto the working schema and return what it emits; nothing compiles after a rename. */
function projectOp(working: WorkingSchema, op: SchemaOperation, timezone: string): UserAction[] {
  // Project BEFORE emitting so intra-op references resolve — a self-referential add_table
  // (Manager Ref:Employees inside Employees, visibleCol Name) must see its own table. The
  // pre-projection column is what modify_column merges its widgetOptions over.
  const current =
    op.op === 'modify_column' ? working.get(op.tableId)?.columns.get(op.colId) : undefined
  if (op.op === 'add_table') projectAddTable(working, op)
  else if (op.op === 'add_column') projectAddColumn(working, op)
  else if (op.op === 'rename_table') assertTableIdFree(working, op)
  else if (op.op === 'rename_column') assertColumnIdFree(working, op)
  const actions = emitSchema(op, working, timezone, current)
  projectEmitted(working, op, actions)
  projectReverseColumns(working, op)
  return actions
}

/** The values a record action gives, by column. An upsert writes its key columns too, on a new row. */
export const givenCells = ([name, , target, fields]: UserAction): Record<string, CellValue[]> => ({
  ...(name === 'BulkAddOrUpdateRecord' && (target as object)),
  ...(fields as object)
})

/**
 * An empty column (a formula column with no formula) becomes a data column with the first value
 * written to it. One with no type (Any) also takes its type from that action, so a record op may
 * write it in one action only: split over two, "1001" then "N/A" stores text in a Numeric column.
 * Returns whether Grist gives a column its type that way.
 */
function settleEmptyColumns(
  schema: WorkingSchema,
  { op, tableId }: DataOperation,
  actions: UserAction[]
): boolean {
  const isUpsert = op === 'upsert_records'
  const written = actions.map((action) =>
    Object.entries(givenCells(action))
      .filter(([, values]) => values.some((v) => (v ?? '') !== ''))
      .map(([colId]) => colId)
  )
  let typesColumn = false
  const cols = schema.get(tableId)?.columns
  for (const colId of new Set(written.flat())) {
    const info = cols?.get(colId)
    if (info?.isFormula !== true || info.formula) continue
    const writes = written.filter((colIds) => colIds.includes(colId)).length
    if (writes > 1 && info.type === 'Any') {
      // Grist writes an upsert's new and matched rows apart, so one shape does not help there.
      throw new Error(
        `Column "${tableId}.${colId}" has no type yet, and these records reach it in ${writes} separate ` +
          `writes, because they name different columns${isUpsert ? ' or repeat a key' : ''}. Grist would ` +
          'type the column from the first write alone and store later values that do not fit as hidden ' +
          `AltText. Fix: give it a type first with modify_column, e.g. changes:{type:"Text"} on "${colId}"` +
          (isUpsert ? '.' : ', or give every record the same columns.')
      )
    }
    typesColumn ||= info.type === 'Any'
    cols?.set(colId, { ...info, isFormula: false })
  }
  return typesColumn
}

/** Grist types an Any formula column that becomes a data column by the values it holds. */
const isTypedByGrist = (schema: DocSchema, op: SchemaOperation): boolean =>
  op.op === 'modify_column' &&
  op.changes.isFormula === false &&
  schema.get(op.tableId)?.columns.get(op.colId)?.type === 'Any'

/** Grist keeps the trigger settings of a column with no trigger formula, and a formula puts them to use again. */
const startsTrigger = (op: Operation): boolean =>
  op.op === 'modify_column' && (Boolean(op.changes.formula) || op.changes.isFormula === false)

/**
 * Grist keeps a value given to a recomputing trigger column only until the next action of the same
 * engine call. After it refuses a call, it recomputes such a column on every row, in any table, that an
 * earlier action of the call had changed.
 */
export const recomputesColumns = (schema: DocSchema): boolean =>
  [...schema.values()].some(({ columns }) => [...columns.values()].some((c) => c.recomputes))

/**
 * Whether Grist computes trigger cells for the rows an action adds. After it refuses a later action of the
 * same call, it still computes them for the next rows with those ids, even deleted rows that an undo restores.
 */
export const fillsNewRows = (schema: DocSchema, [name, tableId]: UserAction): boolean =>
  name.startsWith('BulkAdd') &&
  [...(schema.get(tableId as string)?.columns.values() ?? [])].some(
    ({ isFormula, formula }) => !isFormula && formula
  )

/**
 * Grist works out every action of a call on on-demand tables from the rows as they were before the call. So
 * a second add to one table would reuse the row ids of the first, and an undo would bring back twice, which
 * Grist refuses, a row that two actions remove. The second of such a pair starts a new call.
 */
function splitOnDemandCalls(batch: CompiledBatch): CompiledBatch {
  if (batch.kind !== 'onDemand') return batch
  const seen = new Set<unknown>()
  for (const [i, [name, tableId, rowIds]] of batch.actions.entries()) {
    const added = name === 'BulkAddRecord' ? [tableId] : []
    const removed = name === 'BulkRemoveRecord' ? (rowIds as number[]) : []
    const claims = [...added, ...removed.map((rowId) => `${tableId} ${rowId}`)]
    if (claims.some((claim) => seen.has(claim))) {
      batch.endsCall[i - 1] = true
      seen.clear()
    }
    for (const claim of claims) seen.add(claim)
  }
  return batch
}

export const triggersOnNewRows = (schema: DocSchema, tableId: string): string[] =>
  [...(schema.get(tableId)?.columns ?? [])].flatMap(([colId, column]) =>
    column.runsOnNewRows ? [colId] : []
  )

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
 * A ConvertFromColumn, and a removal from a table with a trigger that an undo would run again, have a
 * batch of their own, so the caller can read the cells first. An op that leaves Grist to type a column
 * ends its batch. In a document with a recomputing trigger column every record action has an engine call
 * of its own; elsewhere, an action that adds rows to a table with a trigger formula ends its call.
 * Consecutive writes to on-demand tables share calls as far as they can, because Grist undoes several such
 * calls in the wrong order, and no other write joins one, because Grist can fail a call that holds both.
 * Ops that resolve to nothing (no matched rows, no records) emit no actions and appear in no
 * batch — the caller reports those from its own inputs. `timezone` is the document's own.
 */
export function compileOps(ops: Operation[], schema: DocSchema, timezone: string): CompiledBatch[] {
  const working: WorkingSchema = new Map(
    [...schema].map(([tableId, table]) => [tableId, { ...table, columns: new Map(table.columns) }])
  )
  const batches: CompiledBatch[] = []
  const separateCalls = recomputesColumns(schema)
  let current: CompiledBatch | undefined

  for (const [index, op] of ops.entries()) {
    const schemaOp = isSchemaOp(op)
    let actions: UserAction[]
    let typesColumn: boolean
    try {
      // Compile is all-or-nothing, so mutating `working` ahead of a throw discards with the rest.
      if (schemaOp) {
        actions = projectOp(working, op, timezone)
        typesColumn = isTypedByGrist(working, op)
      } else {
        actions = emitData(op, working)
        typesColumn = settleEmptyColumns(working, op, actions)
      }
    } catch (err) {
      throw new CompileError(index, op.op, (err as Error).message, err)
    }
    if (actions.length === 0) continue
    const onDemand = working.get(op.tableId)?.onDemand
    const kind = schemaOp ? 'schema' : onDemand ? 'onDemand' : 'data'
    const readsFirst = actions.some(
      ([name, tableId]) =>
        name === 'ConvertFromColumn' ||
        (name === 'BulkRemoveRecord' && triggersOnNewRows(working, tableId as string).length > 0)
    )
    if (current === undefined || current.kind !== kind || readsFirst) {
      current = { kind, actions: [], opIndexes: [], endsCall: [] }
      batches.push(current)
    }
    current.actions.push(...actions)
    current.opIndexes.push(...actions.map(() => index))
    current.endsCall.push(
      ...actions.map(
        (action, i) =>
          // Any action after these would run the column's own trigger over the converted values.
          action[0] === 'ApplyDocActions' ||
          (action[0] === 'ConvertFromColumn' && actions[i + 1]?.[0] !== 'ApplyDocActions') ||
          (kind === 'data' && (separateCalls || fillsNewRows(working, action)))
      )
    )
    if (typesColumn || startsTrigger(op)) current.rereadsSchema = true
    if (readsFirst || typesColumn) current = undefined
  }
  return batches.map(splitOnDemandCalls)
}
