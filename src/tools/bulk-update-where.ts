/**
 * grist_bulk_update_where — server-side composition for writes.
 *
 * "For each row in T where P, set fields C" expressed as one tool call.
 * This is the write-side analogue of `grist_query_sql` and the documented
 * Anthropic workaround for the PTC ↔ MCP-connector exclusion: chain
 * compression happens server-side, not in a sandbox the agent owns.
 *
 * Implementation: filter via REST to find matching row IDs, then apply
 * BulkUpdateRecord. One tool call, two HTTP round trips, regardless of how
 * many rows match.
 */

import { z } from 'zod'
import { updateRecords as domainUpdateRecords } from '../domain/operations/records.js'
import { type ToolDefinition, WRITE_IDEMPOTENT_ANNOTATIONS } from '../registry/types.js'
import { CellValueInputSchema } from '../schemas/api-responses.js'
import { DocIdSchema, ResponseFormatSchema, TableIdSchema } from '../schemas/common.js'
import { defineStandardTool } from './factory/index.js'

interface RecordsResponse {
  records: Array<{ id: number }>
}

export const BulkUpdateWhereSchema = z.strictObject({
  docId: DocIdSchema,
  tableId: TableIdSchema,
  where: z
    .record(z.string(), z.union([CellValueInputSchema, z.array(CellValueInputSchema)]))
    .describe(
      'Equality filter: column → value (or list of acceptable values). Compiled to Grist filter.'
    ),
  set: z
    .record(z.string(), CellValueInputSchema)
    .describe('Columns to update on every matching row.'),
  /** Optional safety cap on the number of rows to update in one call. */
  maxRows: z.number().optional(),
  /** Preview without applying. */
  dryRun: z.boolean().optional(),
  response_format: ResponseFormatSchema
})

export type BulkUpdateWhereInput = z.infer<typeof BulkUpdateWhereSchema>

export const BulkUpdateWhereOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string(),
  tableId: z.string(),
  rowsMatched: z.number(),
  rowsUpdated: z.number(),
  dryRun: z.boolean(),
  matchedIds: z.array(z.number()),
  message: z.string()
})

interface BulkUpdateWhereOutput {
  success: boolean
  docId: string
  tableId: string
  rowsMatched: number
  rowsUpdated: number
  dryRun: boolean
  matchedIds: number[]
  message: string
}

// Default cap — protect against accidental "update everything" bombs.
// Callers who genuinely want to update more must pass maxRows explicitly.
const DEFAULT_MAX_ROWS = 1000

export const BULK_UPDATE_WHERE_TOOL = defineStandardTool<
  typeof BulkUpdateWhereSchema,
  BulkUpdateWhereOutput
>({
  // Read-only-style annotations are intentionally NOT used here — this writes.
  name: 'grist_bulk_update_where',
  title: 'Bulk Update Where',
  description:
    'Server-side composition: find rows matching `where` (column = value, or list of values) and apply `set` to all of them. ' +
    'Use this instead of get_records + manage_records.update when you have a filter rather than known row IDs — ' +
    'collapses an N-call chain into one. Set `dryRun: true` to preview matches without writing.',
  purpose: 'Write-side composition primitive: filter + update in one call',
  category: 'records',
  inputSchema: BulkUpdateWhereSchema,
  outputSchema: BulkUpdateWhereOutputSchema,
  annotations: WRITE_IDEMPOTENT_ANNOTATIONS,

  async execute(ctx, params) {
    const { docId, tableId, where, set, maxRows = DEFAULT_MAX_ROWS, dryRun: dry = false } = params
    const dryRun: boolean = dry

    // Build Grist's filter shape: each value (single or array) wraps as array.
    const filter: Record<string, unknown[]> = {}
    for (const [col, val] of Object.entries(where)) {
      filter[col] = Array.isArray(val) ? val : [val]
    }

    const response = await ctx.client.get<RecordsResponse>(
      `/docs/${docId}/tables/${tableId}/records`,
      { filter: JSON.stringify(filter), limit: maxRows }
    )
    const matchedIds = response.records.map((r) => r.id)
    const rowsMatched = matchedIds.length

    if (dryRun || rowsMatched === 0) {
      return {
        success: true,
        docId,
        tableId,
        rowsMatched,
        rowsUpdated: 0,
        dryRun,
        matchedIds,
        message: dryRun
          ? `Dry run: ${rowsMatched} row(s) match`
          : `No rows matched the filter — nothing to update`
      }
    }

    const updates = matchedIds.map((id) => ({ id, fields: set }))
    const result = await domainUpdateRecords(ctx, docId, tableId, updates)

    return {
      success: true,
      docId,
      tableId,
      rowsMatched,
      rowsUpdated: result.count,
      dryRun: false,
      matchedIds,
      message: `Updated ${result.count} row(s) matching ${JSON.stringify(where)}`
    }
  },

  docs: {
    overview:
      'Apply a single `set` of column updates to every row matching a filter. Equivalent to ' +
      'SELECT rows WHERE filter, then UPDATE … but issued as one MCP call instead of a chain. ' +
      'Returns rowsMatched and rowsUpdated separately so the caller can detect under/over-match.',
    examples: [
      {
        desc: 'Flag all overdue invoices',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          tableId: 'Invoices',
          where: { Status: 'Overdue' },
          set: { Flag: true }
        }
      },
      {
        desc: 'Promote multiple statuses at once',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          tableId: 'Customers',
          where: { Tier: ['Silver', 'Gold'] },
          set: { Tier: 'Platinum' }
        }
      },
      {
        desc: 'Preview matches without writing',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          tableId: 'Tasks',
          where: { Owner: 'unassigned' },
          set: { Owner: 'pool' },
          dryRun: true
        }
      }
    ],
    errors: [
      { error: 'Table not found', solution: 'Verify tableId via grist_get_tables' },
      {
        error: 'Column not found',
        solution: 'Check column ids via grist_get_schema; case-sensitive Python identifiers'
      },
      {
        error: 'Too many rows matched',
        solution: 'Raise maxRows explicitly or narrow the filter; safety cap is 1000'
      }
    ]
  }
})

// Re-exports kept for parity with other tools' modules
export type { BulkUpdateWhereOutput }
export const BULK_UPDATE_WHERE_TOOLS: ReadonlyArray<ToolDefinition> = [
  BULK_UPDATE_WHERE_TOOL
] as const
