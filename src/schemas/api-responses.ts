import { z } from 'zod'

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
 * Use encodeForApi/encodeChecked from cell-codecs.ts for column-type-aware transformation.
 */
export const CellValueSchema = CellValueInputSchema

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

export const RecordSchema = z.object({
  id: z.number(),
  fields: z.record(z.string(), CellValueSchema),
  errors: z
    .record(z.string(), z.string())
    .optional()
    .describe('Formula evaluation errors by column ID. Example: {"TotalCost": "NameError"}')
})

// retValues type varies by action
export const ApplyResponseSchema = z.object({
  actionNum: z.number(),
  actionHash: z.string().nullable(),
  retValues: z.array(z.unknown()),
  isModification: z.boolean()
})

const PaginationMetadataSchema = z.object({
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

export type CellValue = z.infer<typeof CellValueSchema>
