import { z } from 'zod'
import { WidgetOptionsSchema, WidgetOptionsStringSchema } from './widget-options.js'

// Cell value decoding: moved to `cell-codecs.ts`. The merged `decodeFromApi(value, columnType?)`
// + `decodeRecordFromApi(fields, columnTypes)` cover both structural-only decode
// (wire-format markers L/l/R/r/O) and column-type-aware decode (timestamps → ISO).

/**
 * User-facing schema for cell values - validates structure only.
 * Transformation to API format is done separately via encodeForApi from cell-codecs.ts
 * with column type information (so ISO dates only transform for Date/DateTime columns).
 */
export const CellValueInputSchema = z
  .union([
    z.null().describe('Empty cell'),
    z.string().describe('Text, or ISO date/datetime for Date/DateTime columns'),
    z.number().describe('Number, timestamp, or row ID for Ref columns'),
    z.boolean().describe('True or false'),
    z.array(z.union([z.string(), z.number()])).describe('Array for ChoiceList/RefList/Attachments')
  ])
  .meta({ id: 'CellValue' })

/**
 * CellValueSchema - validation only, no transformation.
 * Use encodeForApi/encodeRecordForApi from cell-codecs.ts for column-type-aware transformation.
 */
export const CellValueSchema = CellValueInputSchema

export const WorkspaceSummarySchema = z.object({
  id: z.number(),
  name: z.string(),
  org: z.string(),
  access: z.string()
})

export const WorkspaceInfoSchema = z.object({
  id: z.number(),
  name: z.string(),
  org: z.string(),
  orgDomain: z.string().optional(),
  orgName: z.string().optional(),
  access: z.string(),
  docs: z.array(z.lazy(() => DocumentInfoSchema)).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional()
})

export const WorkspaceArraySchema = z.array(WorkspaceInfoSchema)

export const DocumentInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  workspace: z
    .object({
      id: z.number(),
      name: z.string()
    })
    .optional(),
  access: z.string(),
  isPinned: z.boolean().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  urlId: z.string().optional(),
  trunkId: z.string().optional(),
  type: z.string().optional(),
  public: z.boolean().optional()
})

export const DocumentArraySchema = z.array(DocumentInfoSchema)

export const TableFieldSchema = z.object({
  id: z.number(),
  colId: z.string(),
  label: z.string(),
  type: z.string(),
  isFormula: z.boolean(),
  formula: z.string().optional(),
  widgetOptions: WidgetOptionsStringSchema
})

export const TableInfoSchema = z.object({
  id: z.string(),
  fields: z.array(TableFieldSchema)
})

export const TableArraySchema = z.array(TableInfoSchema)

export const RecordSchema = z.object({
  id: z.number(),
  fields: z.record(z.string(), CellValueSchema),
  errors: z
    .record(z.string(), z.string())
    .optional()
    .describe('Formula evaluation errors by column ID. Example: {"TotalCost": "NameError"}')
})

export const RecordArraySchema = z.array(RecordSchema)

export const RecordsResponseSchema = z.object({
  records: RecordArraySchema
})

export const UpsertRecordSchema = z.object({
  require: z.record(z.string(), CellValueSchema),
  fields: z.record(z.string(), CellValueSchema)
})

export const UpsertResponseSchema = z.object({
  recordIds: z.array(z.array(z.number())),
  addRecordIds: z.array(z.number()),
  updateRecordIds: z.array(z.array(z.number()))
})

export const ColumnInfoSchema = z.object({
  type: z.string(),
  label: z.string().optional(),
  isFormula: z.boolean().optional(),
  formula: z.string().optional(),
  widgetOptions: WidgetOptionsSchema.optional()
})

export const ColumnDefinitionSchema = z.object({
  colId: z.string(),
  type: z.string(),
  label: z.string().optional(),
  isFormula: z.boolean().optional(),
  formula: z.string().optional(),
  widgetOptions: WidgetOptionsSchema.optional()
})

export const UserActionSchema = z.union([
  z.tuple([
    z.literal('BulkAddRecord'),
    z.string(),
    z.array(z.number()),
    z.record(z.string(), z.array(CellValueSchema))
  ]),
  z.tuple([
    z.literal('BulkUpdateRecord'),
    z.string(),
    z.array(z.number()),
    z.record(z.string(), z.array(CellValueSchema))
  ]),
  z.tuple([z.literal('BulkRemoveRecord'), z.string(), z.array(z.number())]),
  z.tuple([z.literal('AddTable'), z.string(), z.array(ColumnDefinitionSchema)]),
  z.tuple([z.literal('RenameTable'), z.string(), z.string()]),
  z.tuple([z.literal('RemoveTable'), z.string()]),
  z.tuple([z.literal('AddColumn'), z.string(), z.string(), ColumnInfoSchema]),
  z.tuple([z.literal('ModifyColumn'), z.string(), z.string(), ColumnInfoSchema.partial()]),
  z.tuple([z.literal('RemoveColumn'), z.string(), z.string()]),
  z.tuple([z.literal('RenameColumn'), z.string(), z.string(), z.string()])
])

export const ApplyRequestSchema = z.object({
  actions: z.array(UserActionSchema)
})

// retValues type varies by action
export const ApplyResponseSchema = z.object({
  actionNum: z.number(),
  actionHash: z.string().nullable(),
  retValues: z.array(z.unknown()),
  isModification: z.boolean()
})

export const SQLQueryResponseSchema = z.object({
  records: z.array(z.record(z.string(), CellValueSchema)),
  tableId: z.string().optional()
})

export const PaginationMetadataSchema = z.object({
  total: z.number(),
  offset: z.number(),
  limit: z.number(),
  has_more: z.boolean(),
  next_offset: z.number().nullable()
})

export function createPaginatedSchema<T extends z.ZodTypeAny>(itemsSchema: T) {
  return z.object({
    items: itemsSchema,
    pagination: PaginationMetadataSchema
  })
}

export const GristErrorSchema = z.object({
  error: z.string(),
  details: z.unknown().optional()
})

export function validateApiResponse<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown,
  context?: string
): z.infer<T> {
  try {
    return schema.parse(data)
  } catch (error) {
    if (error instanceof z.ZodError) {
      const contextMsg = context ? `Context: ${context}\n` : ''
      const issues = error.issues
        .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
        .join('\n')

      throw new Error(
        `API Response Validation Failed\n${contextMsg}Issues:\n${issues}\n\nReceived data: ${JSON.stringify(data, null, 2)}`
      )
    }
    throw error
  }
}

export function safeValidate<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown
): { success: true; data: z.infer<T> } | { success: false; error: z.ZodError } {
  const result = schema.safeParse(data)

  if (result.success) {
    return { success: true, data: result.data }
  }

  return { success: false, error: result.error }
}

export function isValidApiResponse<T extends z.ZodTypeAny>(
  schema: T,
  data: unknown
): data is z.infer<T> {
  return schema.safeParse(data).success
}

export const ViewSectionRecordSchema = z.object({
  id: z.number().int().positive(),
  parentId: z.number().int().nonnegative(),
  tableRef: z.number().int().positive(),
  parentKey: z.string(),
  title: z.string(),
  description: z.string().optional(),
  linkSrcSectionRef: z.number().int().nonnegative().nullable(),
  linkSrcColRef: z.number().int().nonnegative().nullable(),
  linkTargetColRef: z.number().int().nonnegative().nullable(),
  sortColRefs: z.string().nullable(),
  filterSpec: z.string().nullable(),
  borderWidth: z.number().int().nonnegative(),
  chartType: z.string().optional(),
  options: z.string().optional()
})

export const ViewLayoutSpecSchema = z.object({
  id: z.number().int().positive(),
  layoutSpec: z.string()
})

export type WorkspaceInfo = z.infer<typeof WorkspaceInfoSchema>
export type WorkspaceSummary = z.infer<typeof WorkspaceSummarySchema>
export type DocumentInfo = z.infer<typeof DocumentInfoSchema>
export type TableInfo = z.infer<typeof TableInfoSchema>
export type TableField = z.infer<typeof TableFieldSchema>
export type GristRecord = z.infer<typeof RecordSchema>
export type CellValue = z.infer<typeof CellValueSchema>
export type UserAction = z.infer<typeof UserActionSchema>
export type ApplyRequest = z.infer<typeof ApplyRequestSchema>
export type ApplyResponse = z.infer<typeof ApplyResponseSchema>
export type SQLQueryResponse = z.infer<typeof SQLQueryResponseSchema>
export type RecordsResponse = z.infer<typeof RecordsResponseSchema>
export type UpsertResponse = z.infer<typeof UpsertResponseSchema>
export type PaginationMetadata = z.infer<typeof PaginationMetadataSchema>
export type GristError = z.infer<typeof GristErrorSchema>
export type ViewSectionRecord = z.infer<typeof ViewSectionRecordSchema>
export type ViewLayoutSpec = z.infer<typeof ViewLayoutSpecSchema>
