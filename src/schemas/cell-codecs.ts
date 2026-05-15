import { z } from 'zod'
import type { CellValue } from '../types.js'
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
  }

  return value
}

/** Encode every field in a record for the wire. */
export function encodeRecordForApi(
  fields: Record<string, unknown>,
  columnTypes: Map<string, string>
): Record<string, CellValue> {
  const result: Record<string, CellValue> = {}
  for (const [colId, value] of Object.entries(fields)) {
    result[colId] = encodeForApi(value, columnTypes.get(colId) || 'Text')
  }
  return result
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
