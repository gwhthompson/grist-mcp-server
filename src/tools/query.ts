/**
 * grist_query — the read tool. Two lanes; `via` says which one answered.
 *
 *  - records (`tableId`): `cellFormat: "typed"` tags each cell with its own type (a Date is ["d",ts],
 *    a Ref ["R",table,rowId], a formula error ["E",name,msg]) where the default format gives bare
 *    numbers, so one request reads a table and no column types are needed. It is a POST because a
 *    filter of a few hundred values does not fit in a URL.
 *  - sql (`sql`): the statement goes to Grist's POST /docs/:id/sql and nowhere else. Grist refuses
 *    text without "select" and interrupts the rest at GRIST_SQL_TIMEOUT_MSEC.
 */

import { z } from 'zod'
import { EMPTY_LIST, isoToEpochSeconds, listMemberSql, wholeListSql } from '../compile.js'
import type { GristEnv } from '../env.js'
import { RestError, rest } from '../rest.js'
import { withDoc } from '../ws.js'

// ─────────────────────────────────────────────────────────────────────────────
// Input schema. scripts/lint-strict-mode-schemas.ts allows no top-level union and
// no .min/.max/.regex, so runQuery() refuses a mix of the two lanes.
// ─────────────────────────────────────────────────────────────────────────────

const DOC_ID_RE = /^[1-9A-HJ-NP-Za-km-z]{22}$/
const TABLE_ID_RE = /^[A-Z_][A-Za-z0-9_]*$/

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

const LIST_MEMBER_SQL = listMemberSql('Contacts', 'Tags')

const WHERE_SHAPE =
  '"where" takes one value for each column (null, a text, a number, true or false), or a flat list ' +
  'of those meaning any of them, e.g. {"Status": ["Active", "Lead"]}. An object, or a list inside ' +
  'the list, is refused. For a range, or to look inside a list cell, use grist_query sql, which ' +
  'needs full read access to the document, then filter by {"id": [1, 2]}. In a column of type ' +
  `ChoiceList, RefList or Attachments, ${LIST_MEMBER_SQL} finds the lists holding one value, and ` +
  `${wholeListSql('Contacts', 'Tags')} the lists of exactly those values in that order.`

const WHERE_EXCEPTIONS =
  'A value a read shows may still not find its cell, which can store something else: a Date with a ' +
  'time, NaN or infinity (shown as null), a ChoiceList left empty by a formula, a change of type or ' +
  'the text "[]", a time finer than a millisecond (NOW() gives one; the read cuts it), an error, or a ' +
  'record, date, list or other Python object a formula returns in a column of type Any. In an ' +
  'on-demand table null finds nothing. So update_where and delete_where refuse any filter but `id` ' +
  'on a column of type Any, plain text and numbers included, and in an on-demand table.'

const LOCAL_TIME =
  'A date or time without Z or an offset is UTC to a filter on a DateTime column, though a write takes ' +
  'it in the column\'s zone: in a London column "2026-07-04T00:00+01:00" finds the cell written as ' +
  '"2026-07-04", and "2026-07-04" does not.'

const FilterValue = z.union([
  z.null().describe('Empty cell'),
  z.string().describe('Text, or ISO date/datetime for Date/DateTime columns'),
  z.number().describe('Number, epoch seconds, or row id for Ref columns'),
  z.boolean().describe('True or false')
])

/** The one filter shape: the records lane here, and update_where / delete_where in apply-spec.ts. */
export const WhereFilter = z
  .record(z.string(), z.union([FilterValue, z.array(FilterValue)], { error: WHERE_SHAPE }))
  .describe(
    'Each column with a value, or with a list of values meaning any of them; several columns must ' +
      'all match. Compares with the value the cell stores, not the text it shows, and never looks ' +
      'inside a list cell. Give a Ref its row id (0 when empty); a Date an ISO date ("2026-01-31"); a ' +
      'DateTime an ISO date and time ("2026-01-31T09:30:00Z"); either of them epoch seconds; an empty ' +
      `ChoiceList, RefList or Attachments cell null; and a row its \`id\`. ${LOCAL_TIME} ${WHERE_EXCEPTIONS}`
  )

export const QuerySchema = z.strictObject({
  docId: z
    .string()
    .describe('Grist document ID: 22-char Base58 (excludes 0/O/I/l)')
    .refine((v) => DOC_ID_RE.test(v), {
      error: 'Document ID must be 22 Base58 characters (excludes 0OIl)'
    }),
  tableId: z
    .string()
    .describe('Records lane: the table to read. Provide this OR `sql`, never both.')
    .refine((v) => TABLE_ID_RE.test(v), {
      error:
        'Table ID must start with an uppercase letter or underscore, followed by letters, numbers, or underscores'
    })
    .optional(),
  where: z
    .union(
      [
        WhereFilter,
        z
          .string()
          .describe('The same filter as a JSON-encoded string, for clients that serialize it')
      ],
      { error: WHERE_SHAPE }
    )
    .optional()
    .describe(
      'Records lane. The rows to return; omit for all. Takes a value of any kind without looking at ' +
        'the column: "01/31/2026" finds no date and "5" no number (in an on-demand table "5" finds 5), ' +
        'while an ISO date also finds its epoch seconds and true also finds 1. Grist ignores this ' +
        'filter on a `_grist_` table when access rules keep part of the document from the user, and ' +
        'returns every row they may see.'
    ),
  columns: z
    .array(z.string())
    .optional()
    .describe(
      'Records lane. Subset of columns to return (omit for all). `id` is always included. An id ' +
        'the table does not have is refused when the read returns rows; an empty result is not checked.'
    ),
  sort: z
    .array(z.string())
    .optional()
    .describe(
      'Records lane. Sort columns; prefix with "-" for descending, e.g. ["-Amount", "Name"].'
    ),
  limit: z
    .number()
    .int()
    .optional()
    .describe(`Records lane. Max rows to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`),
  offset: z
    .number()
    .int()
    .optional()
    .describe('Records lane. Rows to skip for pagination (default 0).'),
  sql: z
    .string()
    .refine((v) => v.trim() !== '', { error: 'Empty statement. Pass one SELECT, or use tableId.' })
    .optional()
    .describe(
      'SQL lane: a read-only SELECT over the document, e.g. joins, GROUP BY, aggregates, or the ' +
        '_grist_ metatables. Table and column names are the Grist ids. Excludes every records-lane ' +
        'field (tableId/where/columns/sort/limit/offset) — express those in the statement itself. ' +
        'Rows come back as SQLite stores them (no date/reference decoding), including the ' +
        'manualSort and gristHelper_ columns if you select them.'
    ),
  sqlArgs: z
    .array(z.union([z.null(), z.string(), z.number(), z.boolean()]))
    .optional()
    .describe(
      'SQL lane only. Scalar values bound to the `?` placeholders, in order — the safe way to pass ' +
        'user input into a statement. Give exactly one value per `?`: extra values are refused, ' +
        'and a `?` left without a value is bound to NULL with no error.'
    )
})

type QueryParams = z.infer<typeof QuerySchema>

/** QueryParams after the stringified-`where` repair — what the records lane takes. */
type RecordsParams = Omit<QueryParams, 'where'> & { where?: z.infer<typeof WhereFilter> }

/** The report shape — declared as the tool's outputSchema, so it is also the type the core returns. */
export const QueryOutputSchema = z.object({
  success: z.boolean(),
  via: z
    .enum(['records', 'sql'])
    .describe('Which lane answered: the typed table read or Grist /sql.'),
  docId: z.string(),
  tableId: z.string().optional(),
  statement: z.string().optional(),
  records: z.array(z.looseObject({})),
  rowCount: z.number(),
  offset: z.number().optional(),
  limit: z.number().optional(),
  hasMore: z.boolean(),
  nextOffset: z.number().nullable().optional(),
  note: z.string().optional(),
  message: z.string()
})

type QueryOutput = z.infer<typeof QueryOutputSchema>

// ─────────────────────────────────────────────────────────────────────────────
// Records lane
// ─────────────────────────────────────────────────────────────────────────────

interface TypedRecord {
  id: number
  fields: Record<string, unknown>
}

/** The ISO form of epoch seconds in the years 0000 to 9999, the ones a write reads back; null outside them. */
const isoTime = (seconds: unknown): string | null =>
  typeof seconds === 'number' && seconds >= -62167219200 && seconds < 253402300800
    ? new Date(seconds * 1000).toISOString()
    : null

const INTEGER = /^-?\d+$/
const integerOrText = (text: string): number | string =>
  INTEGER.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : text

/** Decode one typed cell, and the values inside a list or dict; an unknown tag passes through. */
function decodeTypedCell(value: unknown): unknown {
  if (!Array.isArray(value) || value.length === 0) return value
  const [tag, ...args] = value
  switch (tag) {
    case 'L': // list: ChoiceList, or a list in a column of type Any
      return args.map(decodeTypedCell)
    case 'O': // dict: ["O", {key: value}]
      return Object.fromEntries(
        Object.entries(args[0] ?? {}).map(([key, item]) => [key, decodeTypedCell(item)])
      )
    case 'U': // text for a value Grist cannot send: an integer over 32 bits, a Decimal
      return integerOrText(args[0])
    case 'C': // hidden by access rules: ["C"], which as a value would be the list ["C"]
      return { error: 'Censored', message: 'Access rules hide this cell from you.' }
    case 'd': // Date: ["d", epochSeconds]
      return isoTime(args[0])?.slice(0, 10) ?? args[0]
    case 'D': // DateTime: ["D", epochSeconds, timezone]
      return isoTime(args[0]) ?? args[0]
    case 'R': // Reference: ["R", tableId, rowId] — 0 means "not set"
      return typeof args[1] === 'number' ? args[1] : value
    case 'r': // ReferenceList: ["r", tableId, rowIds]
      return Array.isArray(args[1]) ? args[1] : value
    case 'E': // formula error: ["E", name, message?]
      return {
        error: String(args[0] ?? 'Error'),
        ...(typeof args[1] === 'string' ? { message: args[1] } : {})
      }
    default:
      return value
  }
}

/**
 * What a cell matching this value may store: the column's type is not known here, so null is also an
 * empty list and an ISO date also its epoch seconds.
 */
function storedForms(value: unknown): readonly unknown[] {
  if (value === null) return EMPTY_LIST
  const seconds = typeof value === 'string' ? isoToEpochSeconds(value) : null
  return seconds === null ? [value] : [value, seconds]
}

/** The text of a `{"error": "…"}` answer, or '' when the failure carries none. */
function engineRefusal(err: unknown): string {
  if (!(err instanceof RestError)) return ''
  try {
    const { error } = JSON.parse(err.body) as { error?: unknown }
    return typeof error === 'string' ? error : ''
  } catch {
    return ''
  }
}

/** Grist reads "Amount desc" as "Amount" and sorts up, so any other form is refused before it is sent. */
const SORT_KEY =
  /^-?\w+(?::(?:emptyLast|naturalSort|orderByChoice)(?:;(?:emptyLast|naturalSort|orderByChoice))*)?$/
const SORT_REFUSAL = /^(?:unknown key|invalid column id) (.*)/s
/** Python's repr of the key: a key holding both kinds of quote comes with backslashes. */
const WHERE_REFUSAL = /\[Sandbox\] KeyError (['"])(.*)\1$/s
const BACKSLASH_ESCAPE = /\\(.)/gs

const badSortKey = (key: string, tableId: string) =>
  new Error(
    `"sort" names ${JSON.stringify(key)}, which ${tableId} does not have. Sort by column ids ` +
      '(case-sensitive), each optionally prefixed with "-" for descending and followed by ' +
      '":emptyLast", ":naturalSort" or ":orderByChoice", several joined by ";", e.g. ["-Amount", ' +
      '"Name:emptyLast;naturalSort"]; list them with grist_get_schema.'
  )

async function runRecordsLane(
  env: GristEnv,
  docId: string,
  tableId: string,
  params: RecordsParams
): Promise<QueryOutput> {
  const { where = {}, columns = [], sort = [], limit = DEFAULT_LIMIT, offset = 0 } = params
  const cappedLimit = Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT)
  const safeOffset = Math.max(Math.trunc(offset), 0)
  const filter = Object.fromEntries(
    Object.entries(where).map(([colId, value]) => [colId, [value].flat().flatMap(storedForms)])
  )

  // Grist reads "A,B" as "A" and drops the rest without an error.
  const sortKeys = sort.flatMap((key) => key.split(','))
  const unreadable = sortKeys.find((key) => !SORT_KEY.test(key))
  if (unreadable !== undefined) throw badSortKey(unreadable, tableId)

  const response = await rest<{ records: TypedRecord[] }>(
    env,
    'POST',
    `/docs/${docId}/tables/${tableId}/records/list`,
    {
      filter,
      // Grist sorts [] by manualSort.
      ...(sortKeys.length > 0 ? { sort: sortKeys } : {}),
      // The endpoint has no offset; the one row past the page says whether more exist.
      limit: safeOffset + cappedLimit + 1,
      hidden: columns.length > 0,
      cellFormat: 'typed'
    }
  ).catch(async (err: unknown) => {
    const refusal = engineRefusal(err)
    const sortKey = SORT_REFUSAL.exec(refusal)?.[1]
    if (sortKey !== undefined) throw badSortKey(sortKey, tableId)
    const whereKey = WHERE_REFUSAL.exec(refusal)?.[2]?.replace(BACKSLASH_ESCAPE, '$1')
    if (whereKey === undefined || !Object.hasOwn(where, whereKey)) throw err
    const columnList = tableId.startsWith('_grist_')
      ? `List its columns with sql: SELECT name FROM pragma_table_info('${tableId}').`
      : await rest<{ columns: Array<{ id: string }> }>(
          env,
          'GET',
          `/docs/${docId}/tables/${tableId}/columns`
        ).then((table) => `Its columns are ${table.columns.map((c) => c.id).join(', ')}.`)
    throw new Error(
      `"where" names ${JSON.stringify(whereKey)}, which ${tableId} does not have. ${columnList} ` +
        'Ids are case-sensitive.'
    )
  })

  const all = response.records ?? []
  const hasMore = all.length > safeOffset + cappedLimit
  const page = all.slice(safeOffset, safeOffset + cappedLimit)

  const returnedColumns = Object.keys(all[0]?.fields ?? {})
  const unknownColumns = columns.filter(
    (colId) => colId !== 'id' && !returnedColumns.includes(colId)
  )
  if (all.length > 0 && unknownColumns.length > 0) {
    throw new Error(
      `"columns" names ${unknownColumns.join(', ')}, which ${tableId} does not have. Its ` +
        `columns are ${returnedColumns.join(', ')} (ids are case-sensitive).`
    )
  }

  const records = page.map((record) => {
    const decoded: Record<string, unknown> = { id: record.id }
    for (const [colId, value] of Object.entries(record.fields)) {
      if (columns.length === 0 || columns.includes(colId)) decoded[colId] = decodeTypedCell(value)
    }
    return decoded
  })

  const emptyFilterHint =
    all.length === 0 && Object.keys(where).length > 0
      ? 'No rows matched. `where` compares against the STORED value, not the displayed one: filter a ' +
        'Ref column by row id (not by the text it shows), a Numeric column by a number (not a ' +
        'numeric string), and a Date/DateTime column by an ISO date ("2026-01-31", not ' +
        `"01/31/2026") or datetime ("2026-01-31T09:30:00Z") string or the epoch-seconds number. ` +
        `${LOCAL_TIME} ` +
        'An empty Ref holds 0 and an empty Text "" or null; null finds an empty ChoiceList, RefList or ' +
        'Attachments cell, but can miss a ChoiceList left empty by a formula, a change of type or the ' +
        'text "[]", and finds nothing in an on-demand table. `where` cannot look inside a list: to ' +
        `find one choice or reference there use sql, which needs full read access to the document, e.g. ${LIST_MEMBER_SQL}. ` +
        'Check ids and types with grist_get_schema.'
      : undefined

  return {
    success: true,
    via: 'records',
    docId,
    tableId,
    records,
    rowCount: records.length,
    offset: safeOffset,
    limit: cappedLimit,
    hasMore,
    nextOffset: hasMore ? safeOffset + cappedLimit : null,
    ...(emptyFilterHint ? { note: emptyFilterHint } : {}),
    message: `Returned ${records.length} record(s) from ${tableId}${hasMore ? ' (more available)' : ''}`
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// SQL lane
// ─────────────────────────────────────────────────────────────────────────────

/** Grist's refusal of a statement as the next step to take, or null when something else failed. */
function sqlRefusal(err: unknown): string | null {
  const refusal = engineRefusal(err)
  // The bind error is a 500, the other refusals are 400s.
  if (refusal.startsWith('SQLITE_RANGE')) {
    return (
      `Grist refused the SQL: ${refusal}. "sqlArgs" has more values than the statement ` +
      'has "?" placeholders. Give exactly one value per "?", in order.'
    )
  }
  if (refusal === '' || !(err instanceof RestError) || err.status !== 400) return null
  if (refusal === 'only select statements are supported') {
    return (
      `Grist refused the SQL: ${refusal}. The sql lane is read-only: change data or schema ` +
      "with grist_apply_spec, and read a table's columns with grist_get_schema or " +
      "SELECT * FROM pragma_table_info('Table')."
    )
  }
  if (refusal === 'a slow statement resulted in a database interrupt') {
    return (
      `Grist stopped the SQL at its time limit: ${refusal}. The limit is ` +
      'GRIST_SQL_TIMEOUT_MSEC (one second by default), set by the Grist operator; a call cannot ' +
      'raise it. Narrow the statement with WHERE, aggregate instead of returning rows, or page ' +
      'the table through the records lane (tableId with limit and offset).'
    )
  }
  if (refusal.endsWith('malformed JSON')) {
    return (
      `Grist refused the SQL: ${refusal}. A JSON function was given a value that is not JSON text. ` +
      "In a ChoiceList, RefList or Attachments column that can be a list stored in Grist's binary " +
      'form, which SQL cannot read: read the column with tableId and columns, and write to the rows ' +
      'you find there by row id.'
    )
  }
  return (
    'The statement must be ONE SELECT, or WITH ... SELECT. ' +
    `Grist refused it: ${refusal}. Check table and column ids against grist_get_schema ` +
    '(they are case-sensitive Grist ids).'
  )
}

const FINAL_SEMICOLON = /;$/

async function runSqlLane(
  env: GristEnv,
  docId: string,
  sql: string,
  sqlArgs: unknown[] | undefined
): Promise<QueryOutput> {
  const statement = sql.trim()
  // /sql reads a document that is still opening, where NOW() and TODAY() hold their last values. This is
  // the one request that waits for it for everyone who may run SQL: a records read of a metatable does not.
  const waited = await withDoc(env, docId, (doc) => doc.fetchPythonCode()).then(
    () => true,
    () => false
  )
  // Grist runs `select * from (…)`: a final ";" breaks it, and the newline ends a closing `--` comment.
  const response = await rest<{ records: Array<{ fields: Record<string, unknown> }> }>(
    env,
    'POST',
    `/docs/${docId}/sql`,
    { sql: `${statement.replace(FINAL_SEMICOLON, '')}\n`, ...(sqlArgs ? { args: sqlArgs } : {}) }
  ).catch((err: unknown) => {
    const refusal = sqlRefusal(err)
    throw refusal === null ? err : new Error(refusal)
  })

  const rows = (response.records ?? []).map((record) => record.fields)
  const hasMore = rows.length > MAX_LIMIT
  const records = rows.slice(0, MAX_LIMIT)

  return {
    success: true,
    via: 'sql',
    docId,
    statement,
    records,
    rowCount: records.length,
    hasMore,
    ...(waited
      ? {}
      : {
          note:
            'The document could not be opened over a WebSocket, so this read did not wait for it to finish ' +
            'opening. If nobody had it open, NOW() and TODAY() may show their last values: run the ' +
            'statement again a moment later for current ones.'
        }),
    message:
      `Returned ${records.length} row(s) from SQL over ${docId}` +
      (hasMore ? ` (truncated at ${MAX_LIMIT}; add LIMIT/OFFSET to page)` : '')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

const RECORDS_ONLY_FIELDS = ['tableId', 'where', 'columns', 'sort', 'limit', 'offset'] as const

/** Some MCP clients send nested objects as JSON strings. */
function whereObject(where: QueryParams['where']): Exclude<QueryParams['where'], string> {
  if (typeof where !== 'string') return where
  try {
    return WhereFilter.parse(JSON.parse(where))
  } catch {
    throw new Error(
      `"where" arrived as a string that does not parse as a JSON filter object. ${WHERE_SHAPE}`
    )
  }
}

export async function runQuery(env: GristEnv, params: QueryParams): Promise<QueryOutput> {
  const { docId, tableId, sql, sqlArgs } = params

  if (sql !== undefined) {
    const conflicting = RECORDS_ONLY_FIELDS.filter((field) => params[field] !== undefined)
    if (conflicting.length > 0) {
      throw new Error(
        `"sql" cannot be combined with ${conflicting.join(', ')} — those belong to the records lane. ` +
          'Express them in the statement instead (WHERE / a column list / ORDER BY / LIMIT / OFFSET), ' +
          'or drop "sql" and query by tableId.'
      )
    }
    return await runSqlLane(env, docId, sql, sqlArgs)
  }

  if (sqlArgs !== undefined) {
    throw new Error(
      '"sqlArgs" only applies to the sql lane. Add a "sql" statement or drop sqlArgs.'
    )
  }
  if (tableId === undefined) {
    throw new Error(
      'grist_query needs either "tableId" (typed read of one table, with where/columns/sort/limit) ' +
        'or "sql" (a read-only SELECT over the whole document). List tables with grist_get_schema.'
    )
  }
  return await runRecordsLane(env, docId, tableId, { ...params, where: whereObject(params.where) })
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP surface — the metadata src/index.ts advertises alongside QuerySchema.
// ─────────────────────────────────────────────────────────────────────────────

export const QUERY_TOOL = {
  name: 'grist_query',
  title: 'Query Records',
  description:
    'Read a Grist document. Pass `tableId` for a typed read of one table (equality/IN filter, column ' +
    'subset, sort, pagination) with values decoded to natural form: dates as ISO strings, references ' +
    'as row ids, formula errors named. Pass `sql` instead for one read-only SELECT (or WITH ... ' +
    'SELECT) over the whole document: joins, GROUP BY, aggregates, metatables. Grist runs the ' +
    'statement itself, within its SQL time limit (one second by default), and refuses PRAGMA, ' +
    "EXPLAIN and VALUES; read a table's columns with SELECT * FROM pragma_table_info('Table'). " +
    'Use grist_get_schema for ids and types.',
  purpose: 'Read rows from one table, or run one SQL SELECT over the whole document',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}
