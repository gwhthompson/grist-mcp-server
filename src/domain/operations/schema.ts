/**
 * Domain Schema Operations
 *
 * High-level column and table operations. Writes trust the schema-validated
 * Grist response (see api-responses.ts); they read back only when the caller
 * needs the resulting entity.
 */

import type { ToolContext } from '../../registry/types.js'
import { ApplyResponseSchema } from '../../schemas/api-responses.js'
import {
  buildAddColumnAction,
  buildAddTableAction,
  buildModifyColumnAction,
  buildRemoveColumnAction,
  buildRemoveTableAction,
  buildRenameColumnAction,
  buildRenameTableAction
} from '../../services/action-builder.js'
import { serializeUserAction } from '../../services/action-serializer.js'
import type { ColumnMetadata } from '../../services/schema-cache.js'
import type { DocId, TableId } from '../../types/advanced.js'
import { toColId, toDocId, toTableId } from '../../types/advanced.js'
import type { ApplyResponse } from '../../types.js'
import { validateRetValues } from '../../validators/apply-response.js'
// =============================================================================
// Domain Types (inlined from deleted domain/schemas/table.ts)
// =============================================================================

export interface DomainColumn {
  tableId: string
  colId: string
  type: string
  label?: string
  isFormula: boolean
  formula?: string
  visibleCol?: number
  widgetOptions?: Record<string, unknown>
}

export interface DomainTable {
  docId: string
  tableId: string
  columns?: DomainColumn[]
}

export interface AddColumnInput {
  colId: string
  type: string
  label?: string
  isFormula?: boolean
  formula?: string
  visibleCol?: string | number
  widgetOptions?: Record<string, unknown>
}

export interface ModifyColumnInput {
  type?: string
  label?: string
  isFormula?: boolean
  formula?: string
  visibleCol?: string | number
  widgetOptions?: Record<string, unknown>
}

export interface AddColumnResult {
  entity: DomainColumn
  verified: true
  colRef: number
}

export interface ModifyColumnResult {
  entity: DomainColumn
  verified: true
}

export interface RemoveColumnResult {
  tableId: string
  colId: string
  deleted: true
  verified: true
}

export interface RenameColumnResult {
  entity: DomainColumn
  verified: true
  oldColId: string
}

export interface CreateTableInput {
  tableId: string
  columns?: AddColumnInput[]
}

export interface CreateTableResult {
  entity: DomainTable
  verified: true
}

export interface RenameTableResult {
  entity: DomainTable
  verified: true
  oldTableId: string
}

export interface DeleteTableResult {
  tableId: string
  deleted: true
  verified: true
}

// =============================================================================
// Column Read Operations
// =============================================================================

/**
 * Get all columns from a table.
 * Returns columns in DomainColumn shape with parsed widgetOptions.
 */
export async function getColumns(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string
): Promise<DomainColumn[]> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)

  const columns = await ctx.schemaCache.getFreshColumns(toDocId(docIdStr), toTableId(tableIdStr))

  return columns.map((col) => apiColumnToDomain(tableIdStr, col))
}

/**
 * Get a single column by ID.
 * Returns null if not found.
 */
export async function getColumn(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  colId: string
): Promise<DomainColumn | null> {
  const columns = await getColumns(ctx, docId, tableId)
  return columns.find((c) => c.colId === colId) ?? null
}

// =============================================================================
// Column Write Operations with Verification
// =============================================================================

/** Add a column to a table. Returns the column shape and its assigned colRef. */
export async function addColumn(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  input: AddColumnInput
): Promise<AddColumnResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)
  const colIdBranded = toColId(input.colId)

  const action = buildAddColumnAction(tableIdBranded, colIdBranded, {
    type: input.type,
    label: input.label,
    isFormula: input.isFormula,
    formula: input.formula,
    visibleCol: typeof input.visibleCol === 'number' ? input.visibleCol : undefined,
    widgetOptions: input.widgetOptions
  })

  const response = await ctx.client.post<ApplyResponse>(
    `/docs/${docIdStr}/apply`,
    [serializeUserAction(action)],
    {
      schema: ApplyResponseSchema,
      context: `Adding column ${input.colId} to ${tableIdStr}`
    }
  )

  const retValues = validateRetValues(response, { context: `AddColumn ${input.colId}` })
  const retValue = retValues[0] as { colRef?: number } | undefined
  const colRef = retValue?.colRef ?? 0

  ctx.schemaCache.invalidateCache(toDocId(docIdStr), tableIdBranded)

  const writtenColumn: DomainColumn = {
    tableId: tableIdStr,
    colId: input.colId,
    type: input.type,
    label: input.label,
    isFormula: input.isFormula ?? false,
    formula: input.formula,
    visibleCol: typeof input.visibleCol === 'number' ? input.visibleCol : undefined,
    widgetOptions: input.widgetOptions
  }

  return { entity: writtenColumn, verified: true, colRef }
}

/** Modify a column's metadata. Returns the column as read back. */
export async function modifyColumn(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  colId: string,
  updates: ModifyColumnInput
): Promise<ModifyColumnResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)
  const colIdBranded = toColId(colId)

  const action = buildModifyColumnAction(tableIdBranded, colIdBranded, {
    type: updates.type,
    label: updates.label,
    isFormula: updates.isFormula,
    formula: updates.formula,
    visibleCol: typeof updates.visibleCol === 'number' ? updates.visibleCol : undefined,
    widgetOptions: updates.widgetOptions
  })

  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, [serializeUserAction(action)], {
    schema: ApplyResponseSchema,
    context: `Modifying column ${colId} in ${tableIdStr}`
  })

  ctx.schemaCache.invalidateCache(toDocId(docIdStr), tableIdBranded)

  const readColumn = await getColumn(ctx, docIdStr, tableIdStr, colId)
  if (!readColumn) {
    throw new Error(`Column ${colId} not found after modifyColumn operation`)
  }
  return { entity: readColumn, verified: true }
}

/** Remove a column from a table. */
export async function removeColumn(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  colId: string
): Promise<RemoveColumnResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)
  const colIdBranded = toColId(colId)

  const action = buildRemoveColumnAction(tableIdBranded, colIdBranded)
  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, [serializeUserAction(action)], {
    schema: ApplyResponseSchema,
    context: `Removing column ${colId} from ${tableIdStr}`
  })

  ctx.schemaCache.invalidateCache(toDocId(docIdStr), tableIdBranded)

  return { tableId: tableIdStr, colId, deleted: true, verified: true }
}

/** Rename a column. Returns the renamed column with its old colId. */
export async function renameColumn(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  oldColId: string,
  newColId: string
): Promise<RenameColumnResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)
  const tableIdBranded = toTableId(tableIdStr)

  const action = buildRenameColumnAction(tableIdBranded, toColId(oldColId), toColId(newColId))
  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, [serializeUserAction(action)], {
    schema: ApplyResponseSchema,
    context: `Renaming column ${oldColId} to ${newColId} in ${tableIdStr}`
  })

  ctx.schemaCache.invalidateCache(toDocId(docIdStr), tableIdBranded)

  const readColumn = await getColumn(ctx, docIdStr, tableIdStr, newColId)
  if (!readColumn) {
    throw new Error(`Column ${newColId} not found after renameColumn operation`)
  }
  return { entity: readColumn, verified: true, oldColId }
}

// =============================================================================
// Table Read Operations
// =============================================================================

/**
 * Get all tables in a document.
 * Returns tables in DomainTable shape (without columns by default).
 */
export async function getTables(
  ctx: ToolContext,
  docId: DocId | string,
  options: { includeColumns?: boolean } = {}
): Promise<DomainTable[]> {
  const { includeColumns = false } = options
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const tableRefs = await ctx.schemaCache.getTableRefs(toDocId(docIdStr))
  const tables: DomainTable[] = []

  for (const [tableId] of tableRefs) {
    const table: DomainTable = {
      docId: docIdStr,
      tableId
    }

    if (includeColumns) {
      table.columns = await getColumns(ctx, docIdStr, tableId)
    }

    tables.push(table)
  }

  return tables
}

/**
 * Get a single table by ID.
 * Returns null if not found.
 */
export async function getTable(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string,
  options: { includeColumns?: boolean } = {}
): Promise<DomainTable | null> {
  const { includeColumns = false } = options
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)

  const tableRefs = await ctx.schemaCache.getTableRefs(toDocId(docIdStr))
  if (!tableRefs.has(tableIdStr)) {
    return null
  }

  const table: DomainTable = {
    docId: docIdStr,
    tableId: tableIdStr
  }

  if (includeColumns) {
    table.columns = await getColumns(ctx, docIdStr, tableIdStr)
  }

  return table
}

// =============================================================================
// Table Write Operations with Verification
// =============================================================================

/** Create a new table. Grist may normalize the tableId (e.g. dedupe collisions); the returned entity reflects the actual id. */
export async function createTable(
  ctx: ToolContext,
  docId: DocId | string,
  input: CreateTableInput
): Promise<CreateTableResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)

  const gristColumns = (input.columns ?? []).map((col) => ({
    colId: col.colId,
    type: col.type,
    label: col.label,
    isFormula: col.isFormula,
    formula: col.formula,
    visibleCol: typeof col.visibleCol === 'number' ? col.visibleCol : undefined,
    widgetOptions: col.widgetOptions
  }))

  const action = buildAddTableAction(toTableId(input.tableId), gristColumns)
  const response = await ctx.client.post<ApplyResponse>(
    `/docs/${docIdStr}/apply`,
    [serializeUserAction(action)],
    {
      schema: ApplyResponseSchema,
      context: `Creating table ${input.tableId}`
    }
  )

  const retValues = validateRetValues(response, { context: `AddTable ${input.tableId}` })
  const retValue = retValues[0]
  let actualTableId = input.tableId
  if (typeof retValue === 'object' && retValue !== null && 'table_id' in retValue) {
    actualTableId = (retValue as { table_id: string }).table_id
  }

  ctx.schemaCache.invalidateDocument(toDocId(docIdStr))

  const readTable = await getTable(ctx, docIdStr, actualTableId, { includeColumns: true })
  if (!readTable) {
    throw new Error(`Table ${actualTableId} not found after createTable operation`)
  }
  return { entity: readTable, verified: true }
}

/** Rename a table. Returns the renamed table with its old tableId. */
export async function renameTable(
  ctx: ToolContext,
  docId: DocId | string,
  oldTableId: TableId | string,
  newTableId: TableId | string
): Promise<RenameTableResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const oldTableIdStr = typeof oldTableId === 'string' ? oldTableId : String(oldTableId)
  const newTableIdStr = typeof newTableId === 'string' ? newTableId : String(newTableId)

  const action = buildRenameTableAction(toTableId(oldTableIdStr), toTableId(newTableIdStr))
  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, [serializeUserAction(action)], {
    schema: ApplyResponseSchema,
    context: `Renaming table ${oldTableIdStr} to ${newTableIdStr}`
  })

  ctx.schemaCache.invalidateDocument(toDocId(docIdStr))

  const readTable = await getTable(ctx, docIdStr, newTableIdStr)
  if (!readTable) {
    throw new Error(`Table ${newTableIdStr} not found after renameTable operation`)
  }
  return { entity: readTable, verified: true, oldTableId: oldTableIdStr }
}

/** Delete a table. */
export async function deleteTable(
  ctx: ToolContext,
  docId: DocId | string,
  tableId: TableId | string
): Promise<DeleteTableResult> {
  const docIdStr = typeof docId === 'string' ? docId : String(docId)
  const tableIdStr = typeof tableId === 'string' ? tableId : String(tableId)

  const action = buildRemoveTableAction(toTableId(tableIdStr))
  await ctx.client.post<ApplyResponse>(`/docs/${docIdStr}/apply`, [serializeUserAction(action)], {
    schema: ApplyResponseSchema,
    context: `Deleting table ${tableIdStr}`
  })

  ctx.schemaCache.invalidateDocument(toDocId(docIdStr))

  return { tableId: tableIdStr, deleted: true, verified: true }
}

// =============================================================================
// Helpers
// =============================================================================

function apiColumnToDomain(tableId: string, col: ColumnMetadata): DomainColumn {
  let widgetOptions: Record<string, unknown> | undefined
  if (col.fields.widgetOptions) {
    try {
      widgetOptions = JSON.parse(col.fields.widgetOptions)
    } catch {
      // Leave undefined if widgetOptions JSON is malformed — Grist sometimes ships partial blobs.
    }
  }

  return {
    tableId,
    colId: col.id,
    type: col.fields.type,
    label: col.fields.label || undefined,
    isFormula: col.fields.isFormula ?? false,
    formula: col.fields.formula || undefined,
    visibleCol: col.fields.visibleCol || undefined,
    widgetOptions
  } satisfies DomainColumn
}
