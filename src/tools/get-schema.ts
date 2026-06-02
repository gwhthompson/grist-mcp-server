/**
 * grist_get_schema — typed schema view for a document.
 *
 * Combines two signals the model otherwise has to assemble itself:
 *
 *   1. The verbatim Python the data engine compiles for this doc, fetched
 *      via the WebSocket `fetchPythonCode` RPC. Contains `@grist.UserTable`
 *      classes, typed column declarations, and formula bodies.
 *
 *   2. Synthesized `.pyi`-style typed stubs derived from column metadata:
 *      `Literal[...]` for Choice columns (from widgetOptions.choices),
 *      `Ref:Other` → `Other` class names, `lookupRecords` signatures, etc.
 *
 * Together they give the model a single typed view of the document
 * suitable for grounding formula/SQL/UserAction generation — the same role
 * Grist's internal `assistanceSchemaPromptV1` plays for its assistant.
 *
 * This is the highest-leverage write-once read-many tool: one call returns
 * everything a model needs to reason about the doc's structure.
 */

import { z } from 'zod'
import { READ_ONLY_ANNOTATIONS } from '../registry/types.js'
import { DocIdSchema, ResponseFormatSchema } from '../schemas/common.js'
import { fetchPythonCode } from '../services/grist-ws.js'
import type { ColumnMetadata } from '../services/schema-cache.js'
import { synthesizeStubs, type TableSchema } from '../services/schema-synth.js'
import { toDocId } from '../types/advanced.js'
import { defineStandardTool } from './factory/index.js'

export const GetSchemaSchema = z.strictObject({
  docId: DocIdSchema,
  /** Limit synthesis to specific tables (default: all user tables). */
  tables: z.array(z.string()).optional(),
  response_format: ResponseFormatSchema
})

export type GetSchemaInput = z.infer<typeof GetSchemaSchema>

export const GetSchemaOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string(),
  python: z.string().describe('Verbatim Python compiled by the Grist data engine'),
  stubs: z.string().describe('Synthesized .pyi-style typed stubs with Literal/Ref types'),
  tableCount: z.number(),
  message: z.string()
})

interface GetSchemaOutput {
  success: boolean
  docId: string
  python: string
  stubs: string
  tableCount: number
  message: string
}

export const GET_SCHEMA_TOOL = defineStandardTool<typeof GetSchemaSchema, GetSchemaOutput>({
  name: 'grist_get_schema',
  title: 'Get Document Schema',
  description:
    'Typed schema view for a document: the raw Python the data engine compiles ' +
    '(via WebSocket fetchPythonCode) plus synthesized .pyi stubs with Choice/Ref types ' +
    'and lookupRecords signatures. Use this before generating formulas, SQL, or schema-changing UserActions.',
  purpose: 'Typed Python schema view (fetchPythonCode + synthesized stubs)',
  category: 'reading',
  inputSchema: GetSchemaSchema,
  outputSchema: GetSchemaOutputSchema,
  annotations: READ_ONLY_ANNOTATIONS,

  async execute(ctx, params) {
    const docId = params.docId
    const docIdBranded = toDocId(docId)

    // Fetch the data engine's Python via WebSocket RPC. This is the
    // authoritative compiled view including formula bodies.
    const python = await fetchPythonCode(ctx.client.getBaseUrl(), ctx.client.getApiKey(), docId)

    // Pull table list + columns via REST for the synthesis side.
    // Force-invalidate the cache: tables created moments before this call
    // would otherwise miss the cache's freshness window.
    ctx.schemaCache.invalidateDocument(docIdBranded)
    const tableRefs = await ctx.schemaCache.getTableRefs(docIdBranded)
    const requested = params.tables ? new Set(params.tables) : null
    const tableIds = [...tableRefs.keys()]
      .filter((id) => !id.startsWith('_grist_'))
      .filter((id) => !requested || requested.has(id))
      .sort()

    const tables: TableSchema[] = []
    for (const tableId of tableIds) {
      const columns: ColumnMetadata[] = await ctx.schemaCache.getFreshColumns(
        docIdBranded,
        // biome-ignore lint/suspicious/noExplicitAny: tableId is a validated string
        tableId as any
      )
      tables.push({ tableId, columns })
    }

    const stubs = synthesizeStubs(tables)

    return {
      success: true,
      docId,
      python,
      stubs,
      tableCount: tables.length,
      message: `Schema for ${tables.length} table(s) in ${docId}`
    }
  },

  docs: {
    overview:
      'Returns a typed Python view of a Grist document for grounding code generation. ' +
      "Includes the data engine's verbatim compiled Python (fetchPythonCode) and synthesized " +
      '.pyi stubs with Literal[...] choices, Ref class names, and lookupRecords signatures. ' +
      'Call this once per task that touches formulas, SQL, or schema changes.',
    examples: [
      { desc: 'Full schema for a doc', input: { docId: 'qBbArddFDSrKd2jpv3uZTj' } },
      {
        desc: 'Specific tables only',
        input: { docId: 'qBbArddFDSrKd2jpv3uZTj', tables: ['Contacts', 'Orders'] }
      }
    ],
    errors: [
      {
        error: 'Document not found',
        solution: 'Verify docId via grist_get_workspaces'
      },
      {
        error: 'WebSocket connection failed',
        solution: 'Check that the Grist instance is reachable and the API key has read access'
      }
    ]
  }
})
