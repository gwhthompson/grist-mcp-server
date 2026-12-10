/**
 * grist_query — the read tool. Two lanes, and the answer says which one served
 * it (`via`).
 *
 *  - `via: 'records'` (pass `tableId`): the typed, filtered read of one table —
 *    equality/IN filter, column subset, sort, pagination. It reads
 *    `?cellFormat=typed`, which makes the wire SELF-DESCRIBING: a Date arrives as
 *    ["d",ts], a Ref as ["R",table,rowId], a formula error as ["E",name,msg].
 *    That matters because the DEFAULT record format is ambiguous — 5 of the 12
 *    column types (Date, DateTime, Ref, RefList, Attachments) come back as bare
 *    numbers or bare ["L",…] arrays you cannot tell apart without the column
 *    types. Typed is the server doing that decode for us, so this lane needs no
 *    schema read at all: one HTTP call, no cache, nothing to invalidate.
 *  - `via: 'sql'` (pass `sql`): the statement goes to Grist's POST /docs/:id/sql
 *    and nowhere else. Grist refuses text without "select", runs the rest as
 *    `select * from (…)`, and interrupts it at GRIST_SQL_TIMEOUT_MSEC (one second
 *    by default; a caller cannot raise it). It is sent trimmed, without a final ";"
 *    and ending in a newline, so a closing `--` comment cannot swallow the bracket.
 *    `sqlRefusal` turns each refusal into the next step to take.
 */

import { z } from 'zod'
import { baseType, dateFilterValue, isoToEpochSeconds } from '../compile.js'
import type { GristEnv } from '../env.js'
import { RestError, rest } from '../rest.js'

// ─────────────────────────────────────────────────────────────────────────────
// Input schema. Strict-mode rules (scripts/lint-strict-mode-schemas.ts): no
// top-level union (→ oneOf) and no .min/.max/.regex, so the two lanes live as
// optional siblings and their mutual exclusion is enforced in runQuery() with a
// message that names the offending field. Ids are declared here rather than
// imported so the tool keeps no dependency on the v5 schema layer.
// ─────────────────────────────────────────────────────────────────────────────

const DOC_ID_RE = /^[1-9A-HJ-NP-Za-km-z]{22}$/
const TABLE_ID_RE = /^[A-Z_][A-Za-z0-9_]*$/

const DocId = z
  .string()
  .describe('Grist document ID: 22-char Base58 (excludes 0/O/I/l)')
  .refine((v) => DOC_ID_RE.test(v), {
    error: 'Document ID must be 22 Base58 characters (excludes 0OIl)'
  })

const TableId = z
  .string()
  .describe('Grist table ID, e.g. "Invoices". Case-sensitive; see grist_get_schema.')
  .refine((v) => TABLE_ID_RE.test(v), {
    error:
      'Table ID must start with an uppercase letter or underscore, followed by letters, numbers, or underscores'
  })

const Cell = z.union([
  z.null().describe('Empty cell'),
  z.string().describe('Text, or ISO date/datetime for Date/DateTime columns'),
  z.number().describe('Number, timestamp, or row ID for Ref columns'),
  z.boolean().describe('True or false'),
  z.array(z.union([z.string(), z.number()])).describe('Array for ChoiceList/RefList/Attachments')
])

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

const WhereRecord = z.record(z.string(), z.union([Cell, z.array(Cell)]))

export const QuerySchema = z.strictObject({
  docId: DocId,
  tableId: TableId.describe(
    'Records lane: the table to read. Provide this OR `sql`, never both.'
  ).optional(),
  where: z
    .union([
      WhereRecord,
      z.string().describe('The same filter as a JSON-encoded string, for clients that serialize it')
    ])
    .optional()
    .describe(
      'Records lane. Equality filter: column → value (or a list of acceptable values = IN). ' +
        'Omit for all rows. Compares against the STORED value, so filter a Ref column by row id, not by ' +
        'its displayed text. Date/DateTime columns accept an ISO date ("2026-01-31") or datetime ' +
        '("2026-01-31T09:30:00Z") string, or the epoch-seconds number.'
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
        'user input into a statement.'
    )
})

/** The parsed tool input — what runQuery takes. */
export type QueryParams = z.infer<typeof QuerySchema>

/** QueryParams after the stringified-`where` repair — what the records lane takes. */
type RecordsParams = Omit<QueryParams, 'where'> & { where?: z.infer<typeof WhereRecord> }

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

export type QueryOutput = z.infer<typeof QueryOutputSchema>

// ─────────────────────────────────────────────────────────────────────────────
// Records lane
// ─────────────────────────────────────────────────────────────────────────────

interface TypedRecord {
  id: number
  fields: Record<string, unknown>
}

/**
 * Decode one `cellFormat=typed` cell. The tag set is closed (GristData.ts) and
 * every tag carries its own type, so no column types are needed. Tags the record
 * endpoint never emits (l/O/P/U/V/C) fall through verbatim rather than being
 * guessed at.
 */
function decodeTypedCell(value: unknown): unknown {
  if (!Array.isArray(value) || value.length === 0) return value
  const [tag, ...args] = value
  switch (tag) {
    case 'L': // list: ChoiceList / Attachments
      return args
    case 'd': // Date: ["d", epochSeconds]
      return typeof args[0] === 'number' ? isoDate(args[0]) : value
    case 'D': // DateTime: ["D", epochSeconds, timezone]
      return typeof args[0] === 'number' ? new Date(args[0] * 1000).toISOString() : value
    case 'R': // Reference: ["R", tableId, rowId] — 0 means "not set"
      return typeof args[1] === 'number' ? args[1] : value
    case 'r': // ReferenceList: ["r", tableId, rowIds]
      return Array.isArray(args[1]) ? args[1] : value
    case 'E': // formula error: ["E", name, message?] — an object, so it cannot read as data
      return {
        error: String(args[0] ?? 'Error'),
        ...(typeof args[1] === 'string' ? { message: args[1] } : {})
      }
    default:
      return value
  }
}

function isoDate(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString().substring(0, 10)
}

/**
 * The typed read hands Date/DateTime cells back as ISO strings, so a caller will
 * naturally filter by the string it just saw — and the filter compares against the
 * STORED epoch seconds, where that string silently matches nothing. When a filter
 * value reads as a date (the conversion shared with apply-spec's update_where, so
 * the two lanes cannot disagree), one extra call reads the table's column types and
 * converts it for Date/DateTime columns ONLY (a Text column keeps its string). A
 * filter with no such value stays at the lane's single HTTP call.
 */
async function encodeDateFilters(
  env: GristEnv,
  docId: string,
  tableId: string,
  filter: Record<string, unknown[]>
): Promise<Record<string, unknown[]>> {
  const asEpoch = (value: unknown): number | null =>
    typeof value === 'string' ? isoToEpochSeconds(value) : null
  if (!Object.values(filter).some((values) => values.some((v) => asEpoch(v) !== null))) {
    return filter
  }

  const { columns } = await rest<{ columns: Array<{ id: string; fields: { type: string } }> }>(
    env,
    'GET',
    `/docs/${docId}/tables/${tableId}/columns`
  )
  const bases = new Map(columns.map((col) => [col.id, baseType(col.fields.type)]))
  const encoded: Record<string, unknown[]> = {}
  for (const [col, values] of Object.entries(filter)) {
    const base = bases.get(col)
    encoded[col] =
      base === 'Date' || base === 'DateTime'
        ? values.map((v) => dateFilterValue(col, v, base))
        : values
  }
  return encoded
}

/** Query string for the typed read: cell format, over-fetch limit, hidden columns for `columns`, date-converted filter, sort. */
async function recordsSearchParams(
  env: GristEnv,
  docId: string,
  tableId: string,
  params: RecordsParams,
  fetchLimit: number
): Promise<URLSearchParams> {
  const search = new URLSearchParams({ cellFormat: 'typed', limit: String(fetchLimit) })
  const { where, sort, columns } = params
  if (columns && columns.length > 0) search.set('hidden', 'true')
  if (where && Object.keys(where).length > 0) {
    const filter: Record<string, unknown[]> = {}
    for (const [col, val] of Object.entries(where)) filter[col] = Array.isArray(val) ? val : [val]
    search.set('filter', JSON.stringify(await encodeDateFilters(env, docId, tableId, filter)))
  }
  if (sort && sort.length > 0) search.set('sort', sort.join(','))
  return search
}

const SORT_REFUSAL = /^(?:unknown key|invalid column id) (.*)/s

async function runRecordsLane(
  env: GristEnv,
  docId: string,
  tableId: string,
  params: RecordsParams
): Promise<QueryOutput> {
  const { where, columns, limit = DEFAULT_LIMIT, offset = 0 } = params
  const cappedLimit = Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT)
  const safeOffset = Math.max(Math.trunc(offset), 0)
  // The endpoint has no offset, so we over-fetch offset+limit+1 rows: the one row
  // past the page is what tells us more exist.
  const search = await recordsSearchParams(
    env,
    docId,
    tableId,
    params,
    safeOffset + cappedLimit + 1
  )

  const response = await rest<{ records: TypedRecord[] }>(
    env,
    'GET',
    `/docs/${docId}/tables/${tableId}/records?${search}`
  ).catch((err: unknown) => {
    if (!(err instanceof RestError) || err.status !== 500) throw err
    let engineError: unknown
    try {
      engineError = (JSON.parse(err.body) as { error?: unknown }).error
    } catch {
      throw err
    }
    const sortKey = SORT_REFUSAL.exec(String(engineError))?.[1]
    if (sortKey === undefined) throw err
    throw new Error(
      `"sort" names ${JSON.stringify(sortKey)}, which ${tableId} does not have. Sort by column ids ` +
        '(case-sensitive), each optionally prefixed with "-" for descending, e.g. ["-Amount", ' +
        '"Name"]; list them with grist_get_schema.'
    )
  })

  const all = response.records ?? []
  const hasMore = all.length > safeOffset + cappedLimit
  const page = all.slice(safeOffset, safeOffset + cappedLimit)
  const select = columns && columns.length > 0 ? new Set(columns) : null

  const returnedColumns = Object.keys(all[0]?.fields ?? {})
  const unknownColumns =
    all.length > 0
      ? (columns ?? []).filter((colId) => colId !== 'id' && !returnedColumns.includes(colId))
      : []
  if (unknownColumns.length > 0) {
    throw new Error(
      `"columns" names ${unknownColumns.join(', ')}, which ${tableId} does not have. Its ` +
        `columns are ${returnedColumns.join(', ')} (ids are case-sensitive).`
    )
  }

  const records = page.map((record) => {
    const decoded: Record<string, unknown> = { id: record.id }
    for (const [colId, value] of Object.entries(record.fields)) {
      if (!select || select.has(colId)) decoded[colId] = decodeTypedCell(value)
    }
    return decoded
  })

  const emptyFilterHint =
    all.length === 0 && where && Object.keys(where).length > 0
      ? 'No rows matched. `where` compares against the STORED value, not the displayed one: filter a ' +
        'Ref column by row id (not by the text it shows), a Numeric column by a number (not a ' +
        'numeric string), and a Date/DateTime column by an ISO date ("2026-01-31") or datetime ' +
        '("2026-01-31T09:30:00Z") string or the epoch-seconds number. Check ids and types with ' +
        'grist_get_schema.'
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

/**
 * Grist's refusal of a statement as the next step to take, or null when the
 * failure is not the engine refusing the statement (auth, missing doc, 5xx, network).
 */
function sqlRefusal(err: unknown): string | null {
  if (!(err instanceof RestError) || err.status !== 400) return null
  let engineError: unknown
  try {
    engineError = (JSON.parse(err.body) as { error?: unknown }).error
  } catch {
    return null
  }
  if (typeof engineError !== 'string') return null
  if (engineError === 'only select statements are supported') {
    return (
      `Grist refused the SQL: ${engineError}. The sql lane is read-only: change data or schema ` +
      "with grist_apply_spec, and read a table's columns with grist_get_schema or " +
      "SELECT * FROM pragma_table_info('Table')."
    )
  }
  if (engineError === 'a slow statement resulted in a database interrupt') {
    return (
      `Grist stopped the SQL at its time limit: ${engineError}. The limit is ` +
      'GRIST_SQL_TIMEOUT_MSEC (one second by default), set by the Grist operator; a call cannot ' +
      'raise it. Narrow the statement with WHERE, aggregate instead of returning rows, or page ' +
      'the table through the records lane (tableId with limit and offset).'
    )
  }
  return (
    'The statement must be ONE SELECT, or WITH ... SELECT. ' +
    `Grist refused it: ${engineError}. Check table and column ids against grist_get_schema ` +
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
  const records = hasMore ? rows.slice(0, MAX_LIMIT) : rows

  return {
    success: true,
    via: 'sql',
    docId,
    statement,
    records,
    rowCount: records.length,
    hasMore,
    message:
      `Returned ${records.length} row(s) from SQL over ${docId}` +
      (hasMore ? ` (truncated at ${MAX_LIMIT}; add LIMIT/OFFSET to page)` : '')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

const RECORDS_ONLY_FIELDS = ['tableId', 'where', 'columns', 'sort', 'limit', 'offset'] as const

/**
 * Some MCP clients serialize nested object parameters as JSON strings (v5
 * repaired this too, as a documented observed behavior). Parse and re-validate
 * through the same record schema, or fail with the repair spelled out.
 */
function whereObject(where: QueryParams['where']): Exclude<QueryParams['where'], string> {
  if (typeof where !== 'string') return where
  try {
    return WhereRecord.parse(JSON.parse(where))
  } catch {
    throw new Error(
      '"where" arrived as a string that does not parse as a JSON filter object. ' +
        'Pass an object like {"Status": "Active"} (or a list for IN: {"Status": ["Active", "Lead"]}).'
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
  purpose: 'The read primitive: typed table reads, or SQL over the whole document',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}
