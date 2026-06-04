import { ValidationError } from '../errors/ValidationError.js'
import type { ColId, RowId, TableId } from '../types/advanced.js'
import type {
  AddColumnAction,
  AddHiddenColumnAction,
  AddTableAction,
  BulkAddOrUpdateRecordAction,
  BulkAddRecordAction,
  BulkColValues,
  BulkRemoveRecordAction,
  ColumnDefinition,
  ColumnInfo,
  CreateViewSectionAction,
  EncodedFields,
  HomogeneousCols,
  ModifyColumnAction,
  RemoveColumnAction,
  RemoveTableAction,
  RenameColumnAction,
  RenameTableAction,
  SetDisplayFormulaAction,
  UpdateMetadataAction,
  UpsertOptions
} from '../types.js'
import { isReferenceType } from './column-resolver.js'
import { validateAndSerializeWidgetOptions } from './widget-options-validator.js'

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * One record's wire fields, type-validated + encoded by `encodeChecked` (FM4 brand). Demanding the
 * brand here means a bare literal map cannot be inserted without routing through the validator.
 */
export type GristRecordData = EncodedFields

/** Builds a BulkAddRecord action for inserting multiple records. */
export function buildBulkAddRecordAction(
  tableId: TableId,
  records: GristRecordData[]
): BulkAddRecordAction {
  const rowIds = records.map(() => null)
  const columns: BulkColValues = {}

  // Union the keys across ALL records — NOT just records[0]. A heterogeneous add batch
  // (e.g. [{Name}, {Name, Age}]) must keep every named column or later records silently
  // lose data. null-fill is correct here because these are NEW rows (absent = empty),
  // mirroring grist-core TableOperationsImpl.convertToBulkColValues. Verified live 2026-06-02.
  const colNames = [...new Set(records.flatMap((r) => Object.keys(r)))]
  for (const colId of colNames) {
    columns[colId] = records.map((r) => r[colId] ?? null)
  }

  return {
    action: 'BulkAddRecord',
    tableId,
    rowIds,
    columns
  }
}

/** Builds a BulkRemoveRecord action for deleting multiple records. */
export function buildBulkRemoveRecordAction(
  tableId: TableId,
  rowIds: RowId[]
): BulkRemoveRecordAction {
  return {
    action: 'BulkRemoveRecord',
    tableId,
    rowIds
  }
}

/**
 * Builds a BulkAddOrUpdateRecord action (keyed upsert). `require` and `fields` are
 * `HomogeneousCols` — rectangular column maps minted only by record-grouping's `homogeneous()`,
 * so a ragged batch (which would inject a fabricated `null` and silently blank an unnamed column)
 * cannot be passed here at all. Row i matches on `require[col][i]` and writes `fields[col][i]`.
 * `options.on_many` defaults to `none` (no-op when a key matches multiple rows). Verified live
 * against Grist v1.7.13 — retValue carries `{ addRecordIds, updateRecordIds }`.
 */
export function buildBulkAddOrUpdateRecordAction(
  tableId: TableId,
  require: HomogeneousCols,
  fields: HomogeneousCols,
  options: UpsertOptions = {}
): BulkAddOrUpdateRecordAction {
  return {
    action: 'BulkAddOrUpdateRecord',
    tableId,
    require,
    fields,
    options
  }
}

/** Validates that visibleCol is not incorrectly nested inside widgetOptions */
function extractAndValidateVisibleCol(
  colInfo: Record<string, unknown> & {
    widgetOptions?: string | Record<string, unknown>
    visibleCol?: string | number
  }
): {
  visibleCol?: string | number
  cleanedWidgetOptions?: string | Record<string, unknown>
} {
  let optionsObj: Record<string, unknown> | undefined
  if (typeof colInfo.widgetOptions === 'string') {
    try {
      optionsObj = JSON.parse(colInfo.widgetOptions)
    } catch {
      return { cleanedWidgetOptions: colInfo.widgetOptions }
    }
  } else if (
    typeof colInfo.widgetOptions === 'object' &&
    colInfo.widgetOptions !== null &&
    !Array.isArray(colInfo.widgetOptions)
  ) {
    optionsObj = colInfo.widgetOptions
  }

  if (optionsObj && 'visibleCol' in optionsObj) {
    throw new ValidationError(
      'widgetOptions',
      optionsObj,
      'visibleCol must be set at the operation level, not inside widgetOptions. ' +
        'Move visibleCol to the top-level column definition. ' +
        'Example: {action: "add", colId: "Manager", type: "Ref:People", visibleCol: "Email", widgetOptions: {...}}',
      { field: 'widgetOptions.visibleCol' }
    )
  }

  return {
    visibleCol: colInfo.visibleCol,
    cleanedWidgetOptions: colInfo.widgetOptions
  }
}

/** Builds an AddColumn action for adding a new column. */
export function buildAddColumnAction(
  tableId: TableId,
  colId: ColId,
  colInfo: ColumnInfo
): AddColumnAction {
  if (!isRecordLike(colInfo)) {
    throw new TypeError(`Column info must be an object for column "${colId}"`)
  }

  const { cleanedWidgetOptions } = extractAndValidateVisibleCol(colInfo)
  const colInfoToProcess = { ...colInfo, widgetOptions: cleanedWidgetOptions }

  if (colInfoToProcess.visibleCol !== undefined) {
    if (!colInfoToProcess.type) {
      throw new Error(
        `Column "${colId}" has visibleCol but no type specified. ` +
          `When setting visibleCol, you must provide the column type (e.g., "Ref:People" or "RefList:Tags").`
      )
    }

    if (!isReferenceType(colInfoToProcess.type)) {
      throw new Error(
        `Column "${colId}" has visibleCol but type "${colInfoToProcess.type}" is not a Ref or RefList type. ` +
          `visibleCol can only be used with Ref:TableName or RefList:TableName types.`
      )
    }

    if (typeof colInfoToProcess.visibleCol !== 'number') {
      throw new Error(
        `visibleCol for column "${colId}" must be a numeric column reference (colRef). ` +
          `Use resolveVisibleCol() to convert string column names to numeric IDs. ` +
          `Received: ${typeof colInfoToProcess.visibleCol}`
      )
    }
  }

  const columnType = colInfoToProcess.type || 'Text'
  const serializedWidgetOptions = colInfoToProcess.widgetOptions
    ? validateAndSerializeWidgetOptions(colInfoToProcess.widgetOptions, columnType)
    : undefined

  const processedColInfo = {
    ...colInfoToProcess,
    widgetOptions: serializedWidgetOptions
  }

  return {
    action: 'AddColumn',
    tableId,
    colId,
    colInfo: processedColInfo
  }
}

function validateVisibleColForModify(colId: ColId, updates: Partial<ColumnInfo>): void {
  if (updates.visibleCol === undefined) {
    return
  }

  if (updates.type && !isReferenceType(updates.type)) {
    throw new Error(
      `Column "${colId}" is being updated with visibleCol but type "${updates.type}" is not a Ref or RefList type. ` +
        `visibleCol can only be used with Ref:TableName or RefList:TableName types.`
    )
  }

  if (typeof updates.visibleCol !== 'number') {
    throw new Error(
      `visibleCol for column "${colId}" must be a numeric column reference (colRef). ` +
        `Use resolveVisibleCol() to convert string column names to numeric IDs. ` +
        `Received: ${typeof updates.visibleCol}`
    )
  }
}

function validateAndSerializeWidgetOptionsForModify(
  colId: ColId,
  updates: Partial<ColumnInfo>
): string | undefined {
  if (updates.widgetOptions === undefined) {
    return undefined
  }

  if (!updates.type) {
    throw new ValidationError(
      'widgetOptions',
      updates.widgetOptions,
      'Column type must be provided when updating widgetOptions. ' +
        'The type is required to validate widgetOptions against the correct schema. ' +
        'Either include the type in your modify operation, or the tool layer will fetch it automatically.',
      { operation: 'ModifyColumn', columnId: colId as string }
    )
  }

  if (typeof updates.widgetOptions === 'string') {
    try {
      JSON.parse(updates.widgetOptions)
    } catch (error) {
      throw new ValidationError(
        'widgetOptions',
        updates.widgetOptions,
        `Invalid JSON string: ${error instanceof Error ? error.message : 'Unable to parse'}`,
        { operation: 'ModifyColumn', columnId: colId as string }
      )
    }
  }

  return validateAndSerializeWidgetOptions(updates.widgetOptions, updates.type)
}

/** Builds a ModifyColumn action for updating an existing column. */
export function buildModifyColumnAction(
  tableId: TableId,
  colId: ColId,
  updates: Partial<ColumnInfo>
): ModifyColumnAction {
  if (!isRecordLike(updates)) {
    throw new TypeError(`Column updates must be an object for column "${colId}"`)
  }

  const { cleanedWidgetOptions } = extractAndValidateVisibleCol(updates)
  const updatesToProcess = { ...updates, widgetOptions: cleanedWidgetOptions }

  validateVisibleColForModify(colId, updatesToProcess)
  const serializedWidgetOptions = validateAndSerializeWidgetOptionsForModify(
    colId,
    updatesToProcess
  )

  const processedUpdates = {
    ...updatesToProcess,
    ...(updatesToProcess.widgetOptions !== undefined && { widgetOptions: serializedWidgetOptions })
  }

  return {
    action: 'ModifyColumn',
    tableId,
    colId,
    updates: processedUpdates
  }
}

/** Builds a RemoveColumn action for deleting a column. */
export function buildRemoveColumnAction(tableId: TableId, colId: ColId): RemoveColumnAction {
  return {
    action: 'RemoveColumn',
    tableId,
    colId
  }
}

/** Builds a RenameColumn action for renaming a column. */
export function buildRenameColumnAction(
  tableId: TableId,
  oldColId: ColId,
  newColId: ColId
): RenameColumnAction {
  return {
    action: 'RenameColumn',
    tableId,
    oldColId,
    newColId
  }
}

/** Builds an AddTable action for creating a new table. */
export function buildAddTableAction(
  tableName: TableId,
  columns: ColumnDefinition[]
): AddTableAction {
  const processedColumns = columns.map((col) => {
    const { colId, widgetOptions, type, ...rest } = col

    if (!isRecordLike(col)) {
      throw new TypeError(`Column definition must be an object for column "${colId}"`)
    }

    const { cleanedWidgetOptions } = extractAndValidateVisibleCol(col)
    const columnType = type || 'Text'
    const serializedWidgetOptions = cleanedWidgetOptions
      ? validateAndSerializeWidgetOptions(cleanedWidgetOptions, columnType)
      : undefined

    return {
      id: colId, // Grist API expects 'id' not 'colId'
      ...rest,
      type: columnType,
      ...(serializedWidgetOptions !== undefined && { widgetOptions: serializedWidgetOptions })
    }
  })

  return {
    action: 'AddTable',
    tableName,
    columns: processedColumns as unknown as ColumnDefinition[]
  }
}

/** Builds a RenameTable action for renaming a table. */
export function buildRenameTableAction(tableId: TableId, newTableId: TableId): RenameTableAction {
  return {
    action: 'RenameTable',
    tableId,
    newTableId
  }
}

/** Builds a RemoveTable action for deleting a table. */
export function buildRemoveTableAction(tableId: TableId): RemoveTableAction {
  return {
    action: 'RemoveTable',
    tableId
  }
}

/** Builds an AddHiddenColumn action for creating a hidden formula column. */
export function buildAddHiddenColumnAction(
  tableId: TableId,
  colId: string,
  formula: string
): AddHiddenColumnAction {
  return {
    action: 'AddHiddenColumn',
    tableId,
    colId,
    colInfo: {
      type: 'Any',
      isFormula: true,
      formula
    }
  }
}

/** Builds an UpdateMetadata action for updating Grist internal metadata tables. */
export function buildUpdateColumnMetadataAction(
  colRef: number,
  updates: Record<string, unknown>
): UpdateMetadataAction {
  return {
    action: 'UpdateMetadata',
    metaTableId: '_grist_Tables_column',
    rowId: colRef,
    updates
  }
}

/**
 * Build an UpdateMetadata action against any metadata table (e.g. `_grist_Views` for name/layoutSpec,
 * `_grist_Views_section` for title, `_grist_Pages` for pagePos). Serializes to UpdateRecord on the
 * named meta table. Generalizes buildUpdateColumnMetadataAction (which hardcodes `_grist_Tables_column`).
 */
export function buildUpdateMetadataAction(
  metaTableId: string,
  rowId: number,
  updates: Record<string, unknown>
): UpdateMetadataAction {
  return { action: 'UpdateMetadata', metaTableId, rowId, updates }
}

/**
 * Build a CreateViewSection action — one widget on a page.
 *   - tableRef: the _grist_Tables rowId the widget shows. MUST be real (≥1); a 0/falsy ref makes the
 *     engine auto-create a stray raw table named `tableId` (live-verified gotcha), never what we want.
 *   - viewRef: 0 also creates the page (doAddView); a real rowId adds the section to that existing page.
 *   - groupbyColRefs: null for a plain section (summary grouping is out of scope here).
 *   - tableId: the fallback auto-create name — only consulted when tableRef is 0. Pass the real tableId
 *     for honesty; it is ignored on the normal (real tableRef) path. Section TITLE is NOT set here
 *     (engine hardcodes ''); set it with a follow-up UpdateMetadata on _grist_Views_section.
 * Returns {tableRef, viewRef, sectionRef} in the /apply retValue.
 */
export function buildCreateViewSectionAction(
  tableRef: number,
  viewRef: number,
  widgetType: string,
  groupbyColRefs: number[] | null,
  tableId: string | null
): CreateViewSectionAction {
  return { action: 'CreateViewSection', tableRef, viewRef, widgetType, groupbyColRefs, tableId }
}

/** Builds a SetDisplayFormula action for setting a display formula on a column. */
export function buildSetDisplayFormulaAction(
  tableId: TableId,
  colId: string | null,
  fieldRef: number | null,
  formula: string
): SetDisplayFormulaAction {
  return {
    action: 'SetDisplayFormula',
    tableId,
    colId,
    fieldRef,
    formula
  }
}
