import { z } from 'zod'
import { PYTHON_KEYWORDS } from '../constants/python-keywords.js'

// Register shared schemas with meaningful IDs for JSON Schema refs
// This replaces opaque names like __schema0 with docId, tableId, etc.

export const ResponseFormatSchema = z
  .enum(['json', 'markdown', 'concise'])
  .default('json')
  .describe('json: programmatic. markdown: display. concise: IDs only')

export const DetailLevelWorkspaceSchema = z
  .enum(['summary', 'detailed'])
  .default('summary')
  .describe('summary: basic. detailed: +permissions, timestamps')

export const DetailLevelTableSchema = z
  .enum(['names', 'columns', 'full_schema'])
  .default('columns')
  .describe('names: IDs. columns: +names. full_schema: +types, options')

// =============================================================================
// Base Visual Schemas (registered for named $refs, used by column-types and widget-options)
// =============================================================================

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/

export const HexColorSchema = z
  .string()
  .describe('Hex color in #RRGGBB form (exactly 7 characters, leading #).')
  .refine((v) => HEX_COLOR_RE.test(v), { error: 'Must be #RRGGBB hex' })
  .meta({ id: 'HexColor' })

export const AlignmentSchema = z.enum(['left', 'center', 'right'])

/**
 * Generic JSON object schema for arbitrary key-value data
 */
export const JsonObjectSchema = z.record(z.string(), z.unknown())

/**
 * Create a pagination schema with configurable max limit.
 *
 * @param options.maxLimit - Maximum allowed limit (default 1000)
 * @param options.defaultLimit - Default limit if not specified (default 100)
 *
 * @example
 * // For pages (smaller payloads)
 * const PagesPaginationSchema = createPaginationSchema({ maxLimit: 100 })
 *
 * // For records (larger batches allowed)
 * const RecordsPaginationSchema = createPaginationSchema({ maxLimit: 1000 })
 */
export function createPaginationSchema(options: { maxLimit?: number; defaultLimit?: number } = {}) {
  const { maxLimit = 1000, defaultLimit = 100 } = options

  return z.strictObject({
    offset: z
      .number()
      .int()
      .default(0)
      .describe('Pagination offset; must be >= 0')
      .refine((n) => n >= 0, { error: 'offset must be >= 0' }),
    limit: z
      .number()
      .int()
      .default(defaultLimit)
      .describe(`Page size; must be between 1 and ${maxLimit}`)
      .refine((n) => n >= 1 && n <= maxLimit, { error: `limit must be between 1 and ${maxLimit}` })
  })
}

// Default pagination schema (backwards compatible)
export const PaginationSchema = createPaginationSchema()
export type PaginationInput = z.infer<typeof PaginationSchema>

// Specialized variants for different contexts
export const PagesPaginationSchema = createPaginationSchema({ maxLimit: 100, defaultLimit: 50 })
export const RecordsPaginationSchema = createPaginationSchema({ maxLimit: 1000 })

const DOC_ID_RE = /^[1-9A-HJ-NP-Za-km-z]{22}$/

export const DocIdSchema = z
  .string()
  .describe('Grist document ID: 22-char Base58 (excludes 0/O/I/l)')
  .refine((v) => DOC_ID_RE.test(v), {
    error: 'Document ID must be 22 Base58 characters (excludes 0OIl)'
  })
  .brand<'DocId'>()
  .meta({ id: 'DocId' })

/** Branded DocId type - use DocIdSchema.parse() to create */
export type DocId = z.infer<typeof DocIdSchema>

const TABLE_ID_RE = /^[A-Z_][A-Za-z0-9_]*$/

export const TableIdSchema = z
  .string()
  .describe(
    'Grist table ID: Python identifier starting with uppercase letter or underscore (1-64 chars). Cannot be a Python keyword.'
  )
  .refine((v) => v.length >= 1 && v.length <= 64, {
    error: 'Table ID must be 1-64 characters'
  })
  .refine((v) => TABLE_ID_RE.test(v), {
    error:
      'Table ID must start with uppercase letter or underscore, followed by letters, numbers, or underscores'
  })
  .refine((id) => !PYTHON_KEYWORDS.has(id), {
    error: 'Table ID cannot be a Python keyword (Grist uses Python for formulas)'
  })
  .brand<'TableId'>()
  .meta({ id: 'TableId' })

/** Branded TableId type - use TableIdSchema.parse() to create */
export type TableId = z.infer<typeof TableIdSchema>

export const WorkspaceIdSchema = z.coerce
  .number()
  .int()
  .describe('Positive workspace ID')
  .refine((n) => n > 0, { error: 'workspaceId must be positive' })

const COL_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export const ColIdSchema = z
  .string()
  .describe(
    'Grist column ID: Python identifier, 1-64 chars. Cannot be a Python keyword or start with gristHelper_.'
  )
  .refine((v) => v.length >= 1 && v.length <= 64, {
    error: 'Column ID must be 1-64 characters'
  })
  .refine((v) => COL_ID_RE.test(v), {
    error: 'Column ID must be a valid Python identifier'
  })
  .refine((id) => !PYTHON_KEYWORDS.has(id), {
    error: 'Column ID cannot be a Python keyword (Grist uses Python for formulas)'
  })
  .refine((id) => !id.startsWith('gristHelper_'), {
    error: 'Column ID cannot start with gristHelper_ (reserved prefix)'
  })
  .brand<'ColId'>()
  .meta({ id: 'ColId' })

/** Branded ColId type - use ColIdSchema.parse() to create */
export type ColId = z.infer<typeof ColIdSchema>

// Note: Column type schemas are defined in column-types.ts
// ColumnTypeLiteralSchema is registered as 'columnType' for JSON Schema $refs
// Widget option schemas are defined in widget-options.ts

export const RowIdsSchema = z
  .array(
    z
      .number()
      .int()
      .refine((n) => n > 0, { error: 'row id must be positive' })
  )
  .describe('Array of positive row IDs (1-500 elements)')
  .refine((arr) => arr.length >= 1 && arr.length <= 500, {
    error: 'rowIds must have between 1 and 500 elements'
  })

const FilterValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
])

// Handle stringified filter objects from LLMs: '{"Status":"Active"}' → {Status: "Active"}
export const FilterSchema = z
  .preprocess(parseJsonString, z.record(z.string(), FilterValueSchema))
  .optional()

export const ColumnSelectionSchema = z.array(z.string()).optional().describe('omit for all')

export const StandardToolParams = z.object({
  response_format: ResponseFormatSchema
})

export const ListToolParams = StandardToolParams.extend(PaginationSchema.shape)

/**
 * Parse JSON strings to objects for discriminatedUnion parameters.
 * Claude Code may send oneOf parameters as JSON strings instead of objects.
 * Use with z.preprocess() to handle both string and object inputs.
 */
export function parseJsonString(val: unknown): unknown {
  if (typeof val === 'string') {
    try {
      return JSON.parse(val)
    } catch {
      return val
    }
  }
  return val
}

/**
 * Options for jsonSafeArray utility.
 */
export interface JsonSafeArrayOptions {
  min?: number
  max?: number
  description?: string
  /**
   * Optional normalization function applied to each element BEFORE Zod validation.
   * Use for property alias conversion (e.g., tableId → name) without breaking
   * discriminatedUnion() which requires pure ZodObject members.
   */
  normalize?: (val: unknown) => unknown
}

/**
 * Create a JSON-safe array schema that handles MCP client quirks.
 *
 * MCP clients may send arrays as:
 * 1. Native arrays: [{...}, {...}]
 * 2. JSON strings: "[{...}, {...}]" (array-level)
 * 3. Mixed: ["{...}", {...}] (element-level)
 *
 * This handles both levels using the existing codebase pattern of
 * z.preprocess() + parseJsonString, but applied at both levels.
 *
 * @example
 * // Before (only handles element-level):
 * z.array(z.preprocess(parseJsonString, ElementSchema)).min(1).max(10)
 *
 * // After (handles both levels):
 * jsonSafeArray(ElementSchema, { min: 1, max: 10 })
 */
export function jsonSafeArray<T extends z.ZodType>(
  elementSchema: T,
  options: JsonSafeArrayOptions = {}
) {
  const { min, max, description, normalize } = options

  // Build element preprocessor: parse JSON string, then optionally normalize
  const preprocessElement = (val: unknown) => {
    let parsed = parseJsonString(val)
    if (normalize) {
      parsed = normalize(parsed)
    }
    return parsed
  }

  // Build inner array with element-level preprocessing
  // This handles: ["{...}", "{...}"] → [{...}, {...}]
  // Plus normalization for property aliases (e.g., tableId → name)
  let arraySchema = z.array(z.preprocess(preprocessElement, elementSchema))
  if (min !== undefined) arraySchema = arraySchema.min(min)
  if (max !== undefined) arraySchema = arraySchema.max(max)
  if (description) arraySchema = arraySchema.describe(description)

  // Wrap with array-level preprocessing
  // This handles: "[{...}, {...}]" → [{...}, {...}]
  return z.preprocess(parseJsonString, arraySchema)
}

/**
 * Create a JSON-safe schema that handles stringified inputs.
 * Handles: '{"key":"value"}' → {key: "value"} or '[1,2,3]' → [1,2,3]
 *
 * Use for any schema that LLMs might stringify.
 */
export function jsonSafe<T extends z.ZodType>(schema: T) {
  return z.preprocess(parseJsonString, schema)
}
