/**
 * grist_query — the read tool. Three lanes, and the answer always says which one
 * served it (`via`).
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
 *  - `via: 'sql'` (pass `sql`): read-only SELECT over the document's SQLite via
 *    Grist's POST /docs/:id/sql — joins, aggregates, GROUP BY, metatables.
 *  - `via: 'local'`: the fallback for statements the /sql endpoint structurally
 *    cannot run (see the taxonomy below). Downloads the doc to a temp file, runs
 *    the statement read-only through bun:sqlite, deletes the file.
 *
 * Why the local lane exists — live taxonomy against v1.7.14, from the server's
 * own code (`runSQLQuery.ts`) and confirmed on the wire:
 *
 *   - the endpoint wraps the statement as `select * from (YOUR SQL)`, so PRAGMA,
 *     EXPLAIN and VALUES are syntax errors there but perfectly valid locally;
 *   - a statement with no "select" substring is refused outright ("only select
 *     statements are supported");
 *   - execution is capped at GRIST_SQL_TIMEOUT_MSEC (default 1s, and a caller's
 *     `timeout` may only LOWER it), so a heavy aggregate can never complete
 *     server-side — it returns "a slow statement resulted in a database
 *     interrupt". Locally there is no such cap.
 *
 * Everything else propagates. `no such table`/`no such column`/a plain syntax
 * error would fail identically on a local copy, so we surface Grist's message
 * instead of paying for a download; auth, 404 and 5xx never reach the fallback.
 * Multi-statement input deliberately does NOT fall back, whichever way the
 * engine refused it: SQLite runs only the first statement of a prepared string,
 * so materializing it would silently answer from part of the input — the failure
 * mode this codebase exists to prevent. It gets a specific error instead.
 *
 */

import { Database, type SQLQueryBindings } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { baseType, dateFilterValue, isoToEpochSeconds } from '../compile.js'
import { type GristEnv, isCancelled, requestSignal } from '../env.js'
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
    .describe('Records lane. Subset of columns to return (omit for all). `id` is always included.'),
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
    .enum(['records', 'sql', 'local'])
    .describe('Which lane answered: the typed table read, Grist /sql, or a local copy of the doc.'),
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

/** Query string for the typed read: cell format, the over-fetch limit, the (date-converted) filter, the sort. */
async function recordsSearchParams(
  env: GristEnv,
  docId: string,
  tableId: string,
  params: RecordsParams,
  fetchLimit: number
): Promise<URLSearchParams> {
  const search = new URLSearchParams({ cellFormat: 'typed', limit: String(fetchLimit) })
  const { where, sort } = params
  if (where && Object.keys(where).length > 0) {
    const filter: Record<string, unknown[]> = {}
    for (const [col, val] of Object.entries(where)) filter[col] = Array.isArray(val) ? val : [val]
    search.set('filter', JSON.stringify(await encodeDateFilters(env, docId, tableId, filter)))
  }
  if (sort && sort.length > 0) search.set('sort', sort.join(','))
  return search
}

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
  )

  const all = response.records ?? []
  const hasMore = all.length > safeOffset + cappedLimit
  const page = all.slice(safeOffset, safeOffset + cappedLimit)
  const select = columns && columns.length > 0 ? new Set(columns) : null

  const records = page.map((record) => {
    const decoded: Record<string, unknown> = { id: record.id }
    for (const [colId, value] of Object.entries(record.fields)) {
      if (!select || select.has(colId)) decoded[colId] = decodeTypedCell(value)
    }
    return decoded
  })

  const emptyFilterHint =
    records.length === 0 && where && Object.keys(where).length > 0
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
// SQL lane, and the local fallback for what the endpoint cannot run
// ─────────────────────────────────────────────────────────────────────────────

/** Statements that would write. Refused before the request: this lane is a read. */
const MUTATING_SQL =
  /^\s*(?:insert|update|delete|replace|drop|create|alter|attach|detach|vacuum|reindex|begin|commit|rollback|savepoint|release)\b/i

/** Valid standalone SQLite, but not valid inside the endpoint's `select * from (…)` wrapper. */
const WRAPPER_INCOMPATIBLE_SQL = /^\s*(?:pragma|explain|values)\b/i

/** A `;` with more input after it — a second statement, rather than a trailing terminator. */
const MULTI_STATEMENT_SQL = /;\s*\S/

/** Quoted literals/identifiers blanked (SQLite '' and "" escapes included), so a `;` inside `'a; b'` cannot read as a statement break. */
function stripQuotedSql(sql: string): string {
  return sql.replace(/'[^']*(?:''[^']*)*'|"[^"]*(?:""[^"]*)*"/g, "''")
}

function isMultiStatement(sql: string): boolean {
  return MULTI_STATEMENT_SQL.test(stripQuotedSql(sql))
}

/** Grist's own error text, or null when the failure is not the engine rejecting the statement. */
function engineSqlError(err: unknown): string | null {
  if (!(err instanceof RestError) || err.status !== 400) return null
  try {
    const parsed = JSON.parse(err.body) as { error?: unknown }
    return typeof parsed.error === 'string' ? parsed.error : null
  } catch {
    return null
  }
}

/** Why the local copy should answer this, or null to surface the engine's error as-is. */
function localLaneReason(sql: string, engineError: string): string | null {
  if (engineError.includes('database interrupt')) {
    // This one parsed as a single statement server-side (it ran until the timeout),
    // so any semicolon in it is inside a literal.
    return "it exceeded Grist's server-side SQL timeout (GRIST_SQL_TIMEOUT_MSEC, 1s by default), which a caller cannot raise"
  }
  // SQLite prepares only the FIRST statement of a string and drops the rest without
  // complaint, so a local copy would answer from part of the input. Refuse instead —
  // the engine catches most of these itself with a `near ";"` syntax error, but not
  // when the statement leads with PRAGMA/EXPLAIN/VALUES and fails the wrapper first.
  if (isMultiStatement(sql)) return null
  if (engineError.includes('only select statements are supported')) {
    return 'the endpoint only runs statements containing SELECT'
  }
  if (WRAPPER_INCOMPATIBLE_SQL.test(sql)) {
    return 'the endpoint runs statements inside `select * from (…)`, which PRAGMA, EXPLAIN and VALUES cannot be'
  }
  return null
}

/**
 * Answer from a throwaway copy of the document: GET /download → temp file →
 * read-only bun:sqlite → delete. The snapshot is point-in-time, which the
 * caller is told in the response note.
 */
async function runLocalSql(
  env: GristEnv,
  docId: string,
  sql: string,
  sqlArgs: unknown[] | undefined
): Promise<Array<Record<string, unknown>>> {
  // Binary body, so this is a raw fetch rather than the JSON rest() helper.
  // Generous timeout: a large document is a legitimately slow download, but a
  // wedged instance must not hang the tool call forever.
  let res: Response
  try {
    res = await fetch(`${env.baseUrl}/api/docs/${docId}/download`, {
      headers: { Authorization: `Bearer ${env.apiKey}` },
      signal: requestSignal(env, 120_000)
    })
  } catch (err) {
    if (isCancelled(env)) throw new Error('the document download was cancelled by the client')
    throw err
  }
  if (!res.ok) {
    throw new RestError(res.status, await res.text(), 'GET', `/docs/${docId}/download`)
  }
  const bytes = new Uint8Array(await res.arrayBuffer())

  // Owner-only: this is the whole document, and tmpdir is shared on a multi-user host.
  // The default mode would leave it world-readable for the lifetime of the query.
  const path = join(tmpdir(), `grist-query-${docId}-${randomUUID()}.grist`)
  await writeFile(path, bytes, { mode: 0o600 })
  try {
    const db = new Database(path, { readonly: true })
    try {
      return db
        .query<Record<string, unknown>, SQLQueryBindings[]>(sql)
        .all(...((sqlArgs ?? []) as SQLQueryBindings[]))
        .map((row) => {
          // Grist stores marshalled Python (formula errors, complex values) as BLOBs;
          // a raw byte array would serialize into unreadable JSON.
          const out: Record<string, unknown> = {}
          for (const [col, value] of Object.entries(row)) {
            out[col] = value instanceof Uint8Array ? `<blob: ${value.byteLength} bytes>` : value
          }
          return out
        })
    } finally {
      db.close()
    }
  } finally {
    await rm(path, { force: true })
  }
}

async function runSqlLane(
  env: GristEnv,
  docId: string,
  sql: string,
  sqlArgs: unknown[] | undefined
): Promise<QueryOutput> {
  if (MUTATING_SQL.test(sql)) {
    throw new Error(
      'The sql lane is read-only and Grist refuses non-SELECT statements. Use grist_apply_spec to ' +
        'change data or schema (add_records/update_records/update_where/add_column/…).'
    )
  }

  let rows: Array<Record<string, unknown>>
  let via: 'sql' | 'local' = 'sql'
  let note: string | undefined

  try {
    const response = await rest<{ records: Array<{ fields: Record<string, unknown> }> }>(
      env,
      'POST',
      `/docs/${docId}/sql`,
      { sql, ...(sqlArgs ? { args: sqlArgs } : {}) }
    )
    rows = (response.records ?? []).map((record) => record.fields)
  } catch (err) {
    const engineError = engineSqlError(err)
    if (engineError === null) throw err // auth, missing doc, 5xx, network — never a fallback

    const reason = localLaneReason(sql, engineError)
    if (reason === null) {
      throw new Error(
        `Grist rejected the SQL: ${engineError}. ` +
          (isMultiStatement(sql)
            ? 'Send ONE statement — the endpoint wraps it as `select * from (…)`, so a semicolon between ' +
              'statements is a syntax error, and only the first statement would ever run.'
            : 'Check table and column names against grist_get_schema (they are the Grist ids, ' +
              'case-sensitive) and that the statement is a valid SELECT.')
      )
    }

    rows = await runLocalSql(env, docId, sql, sqlArgs)
    via = 'local'
    note =
      `Grist's /sql endpoint refused this statement ("${engineError}") because ${reason}. ` +
      'It was answered from a temporary copy of the document, downloaded for this call and deleted ' +
      'afterwards — a point-in-time snapshot, so a concurrent edit may not be reflected.'
  }

  const hasMore = rows.length > MAX_LIMIT
  const records = hasMore ? rows.slice(0, MAX_LIMIT) : rows

  return {
    success: true,
    via,
    docId,
    statement: sql,
    records,
    rowCount: records.length,
    hasMore,
    ...(note ? { note } : {}),
    message:
      `Returned ${records.length} row(s) from ${via === 'local' ? 'a local copy of' : 'SQL over'} ${docId}` +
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
    'subset, sort, pagination) with values decoded to natural form — dates as ISO strings, references ' +
    'as row ids, formula errors named. Pass `sql` instead for a read-only SELECT over the whole ' +
    'document: joins, GROUP BY, aggregates, metatables. Statements Grist cannot run server-side ' +
    '(PRAGMA/EXPLAIN, or anything past its 1s SQL timeout) are answered from a temporary local copy. ' +
    'The response always reports which lane answered in `via`. Use grist_get_schema for ids and types.',
  purpose: 'The read primitive: typed table reads, or SQL over the whole document',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}
