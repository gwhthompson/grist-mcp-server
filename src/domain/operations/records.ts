/**
 * Domain Record Operations
 *
 * High-level record operations. Trust Grist's typed responses (Grist v1.7.13+);
 * no post-write re-fetch + diff. If a write fails the response is an error.
 */

import type { ToolContext } from '../../registry/types.js'
import { ApplyResponseSchema, type CellValue, decodeRecord } from '../../schemas/api-responses.js'
import { decodeFromApi, encodeRecordForApi } from '../../schemas/cell-codecs.js'
import {
  buildBulkAddRecordAction,
  buildBulkRemoveRecordAction,
  buildBulkUpdateRecordAction
} from '../../services/action-builder.js'
import { serializeUserAction } from '../../services/action-serializer.js'
import type { DocId, TableId } from '../../types/advanced.js'
import { toDocId, toRowId, toTableId } from '../../types/advanced.js'
import type { ApplyResponse } from '../../types.js'
import { validateRetValues } from '../../validators/apply-response.js'
import { buildColumnTypeMap } from './base.js'

// =============================================================================
// Domain Types (inlined from deleted domain/schemas/record.ts)
// =============================================================================

export interface DomainRecord {
  tableId: string
  id: number
  fields: Record<string, unknown>
  [key: string]: unknown
}

export interface AddRecordsResult {
  records: DomainRecord[]
  count: number
}

export interface UpdateRecordsResult {
  records: DomainRecord[]
  count: number
}

export interface DeleteRecordsResult {
  deletedIds: number[]
  count: number
}

// =============================================================================
// Read Operations
// =============================================================================

/**
 * Get records from a table by IDs.
 * Returns records in DomainRecord shape with decoded cell values.
 * Uses column-type-aware decoding so timestamps become ISO strings.
 */
export async function getRecords(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  ids?: number[]
): Promise<DomainRecord[]> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)
  const docIdBranded = toDocId(docIdStr)

  interface RecordResponse {
    id: number
    fields: Record<string, unknown>
  }

  // Get column types for proper decoding (timestamps → ISO strings)
  const columns = await ctx.schemaCache.getFreshColumns(docIdBranded, tableIdBranded)
  const columnTypes = buildColumnTypeMap(columns)

  const params: Record<string, unknown> = {}
  if (ids && ids.length > 0) {
    params.filter = JSON.stringify({ id: ids })
  }

  const response = await ctx.client.get<{ records: RecordResponse[] }>(
    `/docs/${docIdStr}/tables/${tableIdStr}/records`,
    params
  )

  return response.records
    .filter((r) => !ids || ids.includes(r.id))
    .map((r) => {
      // First decode list markers (L prefix)
      const decoded = decodeRecord(r)
      // Then decode with column types (timestamps → ISO strings)
      const typedFields: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(decoded.fields)) {
        const colType = columnTypes.get(key) || 'Text'
        typedFields[key] = decodeFromApi(value, colType)
      }
      return {
        tableId: tableIdStr,
        id: decoded.id,
        fields: typedFields
      } satisfies DomainRecord
    })
}

/**
 * Get a single record by ID.
 * Returns null if not found.
 */
export async function getRecord(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  id: number
): Promise<DomainRecord | null> {
  const records = await getRecords(ctx, docId, tableId, [id])
  return records.length > 0 ? (records[0] ?? null) : null
}

// =============================================================================
// Write Operations with Verification
// =============================================================================

/**
 * Add records to a table.
 *
 * @returns Added records with their assigned IDs
 */
export async function addRecords(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  records: Array<Record<string, CellValue>>
): Promise<AddRecordsResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)
  const docIdBranded = toDocId(docIdStr)

  const columns = await ctx.schemaCache.getFreshColumns(docIdBranded, tableIdBranded)
  const columnTypes = buildColumnTypeMap(columns)

  const encodedRecords = records.map((r) => encodeRecordForApi(r, columnTypes))
  const action = buildBulkAddRecordAction(tableIdBranded, encodedRecords)
  const response = await ctx.client.post<ApplyResponse>(
    `/docs/${docIdStr}/apply`,
    [serializeUserAction(action)],
    {
      schema: ApplyResponseSchema,
      context: `Adding ${records.length} records to ${tableIdStr}`
    }
  )

  const retValues = validateRetValues(response, { context: `BulkAddRecord on ${tableIdStr}` })
  const ids = retValues[0]
  if (!Array.isArray(ids)) {
    throw new Error(`Expected array of row IDs but got ${typeof ids}`)
  }

  const writtenRecords: DomainRecord[] = records.map(
    (fields, i) =>
      ({
        tableId: tableIdStr,
        id: ids[i] as number,
        fields
      }) satisfies DomainRecord
  )

  return {
    records: writtenRecords,
    count: writtenRecords.length
  }
}

/** Update records in a table. Returns the updated records. */
export async function updateRecords(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  updates: Array<{ id: number; fields: Record<string, CellValue> }>
): Promise<UpdateRecordsResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)
  const docIdBranded = toDocId(docIdStr)

  const columns = await ctx.schemaCache.getFreshColumns(docIdBranded, tableIdBranded)
  const columnTypes = buildColumnTypeMap(columns)

  for (const update of updates) {
    const encodedFields = encodeRecordForApi(update.fields, columnTypes)
    const action = buildBulkUpdateRecordAction(tableIdBranded, [toRowId(update.id)], encodedFields)
    await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, [serializeUserAction(action)], {
      schema: ApplyResponseSchema,
      context: `Updating record ${update.id} in ${tableIdStr}`
    })
  }

  const rowIds = updates.map((u) => u.id)
  const readRecords = await getRecords(ctx, docIdStr, tableIdStr, rowIds)
  return {
    records: readRecords,
    count: readRecords.length
  }
}

/**
 * Delete records from a table.
 *
 * @returns Deleted row IDs
 */
export async function deleteRecords(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  rowIds: number[]
): Promise<DeleteRecordsResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)

  const action = buildBulkRemoveRecordAction(tableIdBranded, rowIds.map(toRowId))
  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, [serializeUserAction(action)], {
    schema: ApplyResponseSchema,
    context: `Deleting ${rowIds.length} records from ${tableIdStr}`
  })

  return {
    deletedIds: rowIds,
    count: rowIds.length
  }
}
