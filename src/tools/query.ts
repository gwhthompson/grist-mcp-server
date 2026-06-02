/**
 * grist_query — typed, filtered read of a table's records.
 *
 * The read primitive the surface otherwise lacks: filter by equality (or a
 * list = IN), select a column subset, sort, and paginate — returning
 * column-named records whose values are decoded through the same
 * column-type-aware path the rest of the server uses (dates as ISO strings,
 * reference/choice values resolved), not the raw Grist wire encoding.
 *
 * Deliberately NOT a free-form SQL surface: a typed, deterministic filter/select
 * keeps the read constrained and groundable from grist_get_schema.
 */

import { z } from 'zod'
import { buildColumnTypeMap } from '../domain/operations/base.js'
import { READ_ONLY_ANNOTATIONS } from '../registry/types.js'
import { CellValueInputSchema } from '../schemas/api-responses.js'
import { decodeRecordFromApi } from '../schemas/cell-codecs.js'
import { DocIdSchema, ResponseFormatSchema, TableIdSchema } from '../schemas/common.js'
import { toDocId, toTableId } from '../types/advanced.js'
import { defineStandardTool } from './factory/index.js'

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

export const QuerySchema = z.strictObject({
  docId: DocIdSchema,
  tableId: TableIdSchema,
  where: z
    .record(z.string(), z.union([CellValueInputSchema, z.array(CellValueInputSchema)]))
    .optional()
    .describe(
      'Equality filter: column → value (or a list of acceptable values = IN). Omit for all rows.'
    ),
  columns: z
    .array(z.string())
    .optional()
    .describe('Subset of columns to return (omit for all). `id` is always included.'),
  sort: z
    .array(z.string())
    .optional()
    .describe('Sort columns; prefix with "-" for descending, e.g. ["-Amount", "Name"].'),
  limit: z
    .number()
    .int()
    .optional()
    .describe(`Max rows to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`),
  offset: z.number().int().optional().describe('Rows to skip for pagination (default 0).'),
  response_format: ResponseFormatSchema
})

export type QueryInput = z.infer<typeof QuerySchema>

export const QueryOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string(),
  tableId: z.string(),
  records: z.array(z.looseObject({ id: z.number() })),
  rowCount: z.number(),
  offset: z.number(),
  limit: z.number(),
  hasMore: z.boolean(),
  nextOffset: z.number().nullable(),
  message: z.string()
})

interface QueryOutput {
  success: boolean
  docId: string
  tableId: string
  records: Array<Record<string, unknown>>
  rowCount: number
  offset: number
  limit: number
  hasMore: boolean
  nextOffset: number | null
  message: string
}

interface ApiRecord {
  id: number
  fields: Record<string, unknown>
}

export const QUERY_TOOL = defineStandardTool<typeof QuerySchema, QueryOutput>({
  name: 'grist_query',
  title: 'Query Records',
  description:
    'Typed, filtered read of a table: filter by equality (or list = IN), select columns, sort, and paginate. ' +
    'Returns column-named records with decoded values (dates as ISO strings, reference/choice values resolved). ' +
    'Use grist_get_schema first to see column ids and types. Not a free-form SQL surface.',
  purpose: 'Typed filter/select/sort/paginate read of table records',
  category: 'reading',
  inputSchema: QuerySchema,
  outputSchema: QueryOutputSchema,
  annotations: READ_ONLY_ANNOTATIONS,

  async execute(ctx, params) {
    const { docId, tableId, where, columns, sort, limit = DEFAULT_LIMIT, offset = 0 } = params
    const cappedLimit = Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT)
    const safeOffset = Math.max(Math.trunc(offset), 0)

    // Column types for wire-correct decoding (timestamps → ISO strings, etc.).
    const cols = await ctx.schemaCache.getFreshColumns(toDocId(docId), toTableId(tableId))
    const columnTypes = buildColumnTypeMap(cols)

    // Over-fetch offset + limit + 1 so we can paginate client-side and detect
    // whether more rows exist beyond this page.
    const reqParams: Record<string, unknown> = { limit: safeOffset + cappedLimit + 1 }
    if (where && Object.keys(where).length > 0) {
      const filter: Record<string, unknown[]> = {}
      for (const [col, val] of Object.entries(where)) {
        filter[col] = Array.isArray(val) ? val : [val]
      }
      reqParams.filter = JSON.stringify(filter)
    }
    if (sort && sort.length > 0) reqParams.sort = sort.join(',')

    const response = await ctx.client.get<{ records: ApiRecord[] }>(
      `/docs/${docId}/tables/${tableId}/records`,
      reqParams
    )

    const all = response.records
    const hasMore = all.length > safeOffset + cappedLimit
    const page = all.slice(safeOffset, safeOffset + cappedLimit)
    const select = columns && columns.length > 0 ? new Set(columns) : null

    const records = page.map((r) => {
      const decoded = decodeRecordFromApi(r.fields, columnTypes)
      const fields = select
        ? Object.fromEntries(Object.entries(decoded).filter(([k]) => select.has(k)))
        : decoded
      return { id: r.id, ...fields }
    })

    return {
      success: true,
      docId,
      tableId,
      records,
      rowCount: records.length,
      offset: safeOffset,
      limit: cappedLimit,
      hasMore,
      nextOffset: hasMore ? safeOffset + cappedLimit : null,
      message: `Returned ${records.length} record(s) from ${tableId}${hasMore ? ' (more available)' : ''}`
    }
  },

  docs: {
    overview:
      'Read records from a table with an equality/IN filter, optional column selection, sorting, and pagination. ' +
      'Values are decoded to friendly types (dates as ISO strings, reference/choice values resolved). ' +
      'Pair with grist_get_schema to discover column ids and types before querying. This is a typed read, not a SQL surface.',
    examples: [
      {
        desc: 'First page of all rows',
        input: { docId: 'qBbArddFDSrKd2jpv3uZTj', tableId: 'Contacts' }
      },
      {
        desc: 'Filter + select + sort',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          tableId: 'Invoices',
          where: { Status: 'Overdue' },
          columns: ['Customer', 'Amount'],
          sort: ['-Amount']
        }
      },
      {
        desc: 'IN filter + pagination',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          tableId: 'Invoices',
          where: { Status: ['Paid', 'Pending'] },
          limit: 50,
          offset: 50
        }
      }
    ],
    errors: [
      {
        error: 'Column not found',
        solution:
          'Check column ids via grist_get_schema; where/columns/sort use case-sensitive Python identifiers'
      },
      { error: 'Table not found', solution: 'Verify tableId via grist_get_schema' }
    ]
  }
})

export const QUERY_TOOLS: ReadonlyArray<typeof QUERY_TOOL> = [QUERY_TOOL] as const
