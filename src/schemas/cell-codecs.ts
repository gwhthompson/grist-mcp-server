import { z } from 'zod'
import type { CellValue } from '../types.js'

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

/** ChoiceList ↔ ["L", ...strings] */
export const StringListCodec = z.codec(
  z.array(z.string()),
  z.tuple([z.literal('L')]).rest(z.string()),
  {
    decode: (arr) => ['L', ...arr] as ['L', ...string[]],
    encode: ([, ...items]) => items
  }
)

/** RefList / Attachments ↔ ["L", ...numbers] */
export const NumberListCodec = z.codec(
  z.array(z.number()),
  z.tuple([z.literal('L')]).rest(z.number()),
  {
    decode: (arr) => ['L', ...arr] as ['L', ...number[]],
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
 * Decode an API value into a user-friendly form: ISO strings for dates,
 * plain arrays for lists. Anything else passes through.
 */
export function decodeFromApi(value: unknown, columnType: string): unknown {
  if (value === null || value === undefined) return value

  const baseType = columnType.split(':')[0]

  if (typeof value === 'number') {
    if (baseType === 'Date') return timestampToIsoDate(value)
    if (baseType === 'DateTime') return timestampToIsoDateTime(value)
  }

  if (Array.isArray(value) && value[0] === 'L') {
    if (baseType === 'ChoiceList') {
      return z.encode(StringListCodec, value as ['L', ...string[]])
    }
    if (baseType === 'RefList' || baseType === 'Attachments') {
      return z.encode(NumberListCodec, value as ['L', ...number[]])
    }
    return value.slice(1)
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
