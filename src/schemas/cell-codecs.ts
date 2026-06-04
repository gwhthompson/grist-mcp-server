import { z } from 'zod'
import type { CellValue, EncodedFields } from '../types.js'
import { GristObjCode } from '../vendor/grist-core/GristData.js'

/**
 * Grist v1.7.13+ wire-format codecs.
 *
 * **Writes:** Grist accepts ISO date/datetime strings natively for Date and
 * DateTime columns — no client-side encoding needed. The only mandatory
 * encoding is for list-valued columns (ChoiceList, RefList, Attachments)
 * whose body validator requires the `["L", ...items]` GristObjCode tuple
 * form. (`?stringParsers=1` would let us send CSV strings instead, but that
 * is lossy for items containing commas.)
 *
 * **Reads:** Default `cellFormat` returns bare timestamps for dates and the
 * `["L", ...]` tuple for lists; we strip the "L" prefix and convert date
 * timestamps to ISO strings for consumer convenience. `cellFormat=typed`
 * adds extra type tags (`["d", ts]`, `["D", ts, tz]`) — not useful for our
 * decode path.
 */

/** Decode a Unix timestamp into an ISO date string ("YYYY-MM-DD"). */
function timestampToIsoDate(ts: number): string {
  return new Date(ts * 1000).toISOString().substring(0, 10)
}

/** Decode a Unix timestamp into a full ISO datetime ("YYYY-MM-DDTHH:MM:SS.sssZ"). */
function timestampToIsoDateTime(ts: number): string {
  return new Date(ts * 1000).toISOString()
}

/** ChoiceList ↔ ["L", ...strings] wire form. */
export const StringListCodec = z.codec(
  z.array(z.string()),
  z.tuple([z.literal(GristObjCode.List)]).rest(z.string()),
  {
    decode: (arr) => [GristObjCode.List, ...arr] as [GristObjCode.List, ...string[]],
    encode: ([, ...items]) => items
  }
)

/** RefList / Attachments ↔ ["L", ...numbers] wire form. */
export const NumberListCodec = z.codec(
  z.array(z.number()),
  z.tuple([z.literal(GristObjCode.List)]).rest(z.number()),
  {
    decode: (arr) => [GristObjCode.List, ...arr] as [GristObjCode.List, ...number[]],
    encode: ([, ...items]) => items
  }
)

const LIST_CODECS = {
  ChoiceList: StringListCodec,
  RefList: NumberListCodec,
  Attachments: NumberListCodec
} as const

/**
 * Encode a user value for the Grist wire. Lists must use the `["L", ...]`
 * GristObjCode form; everything else passes through (including ISO date
 * strings — Grist parses them server-side).
 */
export function encodeForApi(value: unknown, columnType: string): CellValue {
  if (value === null || value === undefined) return null

  const baseType = columnType.split(':')[0] as keyof typeof LIST_CODECS
  const codec = LIST_CODECS[baseType]
  if (codec) {
    const result = codec.safeParse(value)
    if (result.success) return result.data as CellValue
  }

  return value as CellValue
}

// ─────────────────────────────────────────────────────────────────────────────
// Encode-side type validation (FM4). Every rule below rejects ONLY a value that
// live Grist v1.7.13 silently stores as AltText — a wrong-type cell that LOOKS set
// but won't compute, sort, or filter (the silent-data-corruption bug). The accept
// side is grounded in a live probe, NOT in `isRightType` (a client display check):
// the engine runs a permissive parser on write, so numeric-ish strings ("$5",
// "1,234", "0x1F"), ISO dates, and out-of-list choices all COERCE and MUST pass.
// Every predicate is zero-false-positive by construction; ambiguous cases (e.g.
// "12banana", non-ISO dates) are left to the engine and caught by mode:'validate',
// never over-rejected here. See .claude/research/wire-validation-results.md.
// ─────────────────────────────────────────────────────────────────────────────

/** Bool words Grist coerces (case-insensitive, trimmed). Anything else → silent AltText. */
const BOOL_WORDS = new Set(['true', 'false', 'yes', 'no', '1', '0', ''])
const INT32_MIN = -(2 ** 31)
const INT32_MAX = 2 ** 31 // exclusive upper bound: a value === 2**31 overflows

const DIGIT_RE = /[0-9]/
/** A non-empty string with no digit cannot be a number under any locale (Grist parses "$5"/"1,234"). */
const isDigitlessString = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && !DIGIT_RE.test(v)

/**
 * Where the value is headed: a write silently coerces a bad value to hidden AltText; a records filter
 * silently matches zero rows (it compares against the STORED value). Same reject rules, different fix hint.
 */
type ValidateContext = 'write' | 'filter'

/** Numeric/Int (`base`): reject a digitless string, and (Int) a number outside the 32-bit range. */
function rejectNumeric(
  colId: string,
  value: unknown,
  base: string,
  context: ValidateContext
): void {
  if (isDigitlessString(value)) {
    const tail =
      context === 'filter'
        ? `A ${base} column stores numbers and the filter compares against them, so this value can ` +
          `never match — a silent 0-match. Fix: filter by a number (e.g. 42), or filter a Text column.`
        : `Grist would store it as hidden AltText (it looks set but won't compute, sort, or filter). ` +
          `Fix: pass a number (e.g. 42), a numeric string ("42", "$5" and "1,234" all parse), or change ` +
          `the column to Text to store arbitrary text.`
    throw new Error(
      `Column "${colId}" has type ${base} but received the string ${JSON.stringify(value)}, which ` +
        `contains no digits and is not a number. ${tail}`
    )
  }
  if (base === 'Int' && typeof value === 'number' && (value < INT32_MIN || value >= INT32_MAX)) {
    const tail =
      context === 'filter'
        ? `No Int cell can hold a value that large, so the filter can never match it.`
        : `Grist would store it as hidden AltText. Fix: use a Numeric column for values this large.`
    throw new Error(
      `Column "${colId}" has type Int but received ${value}, which is outside Grist's 32-bit integer ` +
        `range (−2147483648 … 2147483647). ${tail}`
    )
  }
}

/** Bool: reject a string outside the recognized true/false/yes/no/1/0 set (numbers always coerce). */
function rejectBool(colId: string, value: unknown, context: ValidateContext): void {
  if (typeof value === 'string' && !BOOL_WORDS.has(value.trim().toLowerCase())) {
    const tail =
      context === 'filter'
        ? `A Bool column stores true/false and the filter compares against them, so this string can ` +
          `never match. Fix: filter by true or false.`
        : `Anything else is stored as hidden AltText. Fix: pass a boolean (true/false) or 0/1.`
    throw new Error(
      `Column "${colId}" has type Bool but received the string ${JSON.stringify(value)}. Grist ` +
        `recognizes only true/false/yes/no/1/0 (any case) for Bool. ${tail}`
    )
  }
}

/** Ref: reject a non-empty string or a non-integer number (references store a numeric row id). */
function rejectRef(
  colId: string,
  value: unknown,
  columnType: string,
  context: ValidateContext
): void {
  if (
    (typeof value === 'string' && value !== '') ||
    (typeof value === 'number' && !Number.isInteger(value))
  ) {
    const tail =
      context === 'filter'
        ? `The filter compares against that stored row id, so a display value can never match — a ` +
          `silent 0-match. Fix: filter by the target's numeric row id, or filter a column of the ` +
          `referenced table directly.`
        : `There is NO lookup by display value on write, so this would be stored as hidden AltText. ` +
          `Fix: pass the target's numeric row id, or use upsert_records with ` +
          `require:{<keyColumn>: ${JSON.stringify(value)}} to match by a key column.`
    throw new Error(
      `Column "${colId}" is a reference (${columnType}) but received ${JSON.stringify(value)}. A Grist ` +
        `reference stores the numeric row id of the target row. ${tail}`
    )
  }
}

/** RefList: reject a bare string (reference lists store an array of numeric row ids). */
function rejectRefList(
  colId: string,
  value: unknown,
  columnType: string,
  context: ValidateContext
): void {
  if (typeof value === 'string' && value !== '') {
    const tail =
      context === 'filter'
        ? `The filter compares against those stored ids, so a display value can never match. ` +
          `Fix: filter by a numeric row id.`
        : `There is NO lookup by display value on write, so this would be stored as hidden AltText. ` +
          `Fix: pass an array of numeric row ids (e.g. [1, 2]).`
    throw new Error(
      `Column "${colId}" is a reference list (${columnType}) but received the string ` +
        `${JSON.stringify(value)}. A reference list stores an array of numeric row ids. ${tail}`
    )
  }
}

/**
 * Throw if `value` would be silently mishandled in a `columnType` column — stored as hidden AltText on a
 * write, or (context:'filter') silently matching no rows. Statically-decidable cases only — see the section
 * header. No-op for null/undefined and for types with no zero-FP rule (Text, Choice, Date, DateTime, Any,
 * ChoiceList, Attachments).
 */
export function validateForColumn(
  colId: string,
  value: unknown,
  columnType: string,
  context: ValidateContext = 'write'
): void {
  if (value === null || value === undefined) return
  const base = columnType.split(':')[0]
  if (base === 'Numeric' || base === 'Int') rejectNumeric(colId, value, base, context)
  else if (base === 'Bool') rejectBool(colId, value, context)
  else if (base === 'Ref') rejectRef(colId, value, columnType, context)
  else if (base === 'RefList') rejectRefList(colId, value, columnType, context)
}

/**
 * Resolve a column's type, THROWING on an unknown id rather than silently defaulting to 'Text' (a
 * typo'd column otherwise writes to nothing / mis-types, or — on the where-path — silently 0-matches).
 * `columnTypes` is fetched fresh per op, so a column an earlier op in the same spec created is visible.
 */
export function resolveColumnType(
  colId: string,
  columnTypes: Map<string, string>,
  tableId: string
): string {
  const type = columnTypes.get(colId)
  if (type === undefined)
    throw new Error(
      `Column "${colId}" does not exist in table "${tableId}". Known columns: ` +
        `${[...columnTypes.keys()].join(', ') || '(none)'}. Column ids are case-sensitive — check ` +
        `with grist_get_schema.`
    )
  return type
}

/**
 * Validate + encode every field of one record, minting `EncodedFields` (FM4). THE sole `as EncodedFields`
 * cast lives here (CI-enforced by scripts/check-brand-casts.sh), so an unvalidated literal map cannot
 * reach a record builder.
 */
export function encodeChecked(
  fields: Record<string, unknown>,
  columnTypes: Map<string, string>,
  tableId: string
): EncodedFields {
  const out: Record<string, CellValue> = {}
  for (const [colId, value] of Object.entries(fields)) {
    const type = resolveColumnType(colId, columnTypes, tableId)
    validateForColumn(colId, value, type)
    out[colId] = encodeForApi(value, type)
  }
  return out as EncodedFields
}

/**
 * Decode an API value into a user-friendly form.
 *
 * Handles all wire-format markers (`L`, `l`, `R`, `r`, `O`) for structural
 * decode. If `columnType` is provided, additionally converts bare numeric
 * timestamps to ISO strings for `Date`/`DateTime` columns.
 *
 * When `columnType` is undefined, performs structural-only decode (no
 * type-aware conversion). Used for SQL responses where per-cell column types
 * aren't readily available.
 *
 * Markers handled (mirrors grist-core `app/plugin/objtypes.ts:decodeObject`
 * plus legacy lookup/reference formats):
 * - `L`: list — strips marker, returns plain array
 * - `l`: legacy lookup — returns array of looked-up IDs
 * - `R`: reference — returns the row ID number (last element)
 * - `r`: legacy reference list — returns array of row IDs
 * - `O`: dict — unwraps to the inner object
 * - `E`/`P`/`U`/`V`/`S`/`C`/`D`/`d`: passed through unchanged (the caller
 *   sees the raw tagged form for these — errors, pending values, etc.)
 */
export function decodeFromApi(value: unknown, columnType?: string): unknown {
  if (value === null || value === undefined) return value

  // Column-type-aware: bare timestamps → ISO strings for Date/DateTime
  if (columnType !== undefined && typeof value === 'number') {
    const baseType = columnType.split(':')[0]
    if (baseType === 'Date') return timestampToIsoDate(value)
    if (baseType === 'DateTime') return timestampToIsoDateTime(value)
  }

  // Structural: wire-format markers
  if (Array.isArray(value) && value.length > 0) {
    return decodeMarkerArray(value)
  }

  return value
}

/**
 * Decode a non-empty wire array by its leading GristObjCode marker.
 * Unrecognized or malformed markers fall through to the array unchanged.
 */
function decodeMarkerArray(value: unknown[]): unknown {
  const marker = value[0]
  if (marker === GristObjCode.List) {
    return value.slice(1)
  }
  if (marker === GristObjCode.LookUp && value.length >= 2) {
    return Array.isArray(value[1]) ? value[1] : [value[1]]
  }
  if (
    marker === GristObjCode.Reference &&
    value.length === 3 &&
    typeof value[1] === 'string' &&
    typeof value[2] === 'number'
  ) {
    return value[2]
  }
  if (
    marker === GristObjCode.ReferenceList &&
    value.length === 3 &&
    typeof value[1] === 'string' &&
    Array.isArray(value[2])
  ) {
    return value[2]
  }
  if (marker === GristObjCode.Dict && value.length === 2 && typeof value[1] === 'object') {
    return value[1]
  }
  return value
}

/** Decode every field in a record from the wire. */
export function decodeRecordFromApi(
  fields: Record<string, unknown>,
  columnTypes: Map<string, string>
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [colId, value] of Object.entries(fields)) {
    result[colId] = decodeFromApi(value, columnTypes.get(colId) || 'Text')
  }
  return result
}
