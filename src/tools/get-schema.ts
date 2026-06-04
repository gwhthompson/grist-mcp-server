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
import { READ_ONLY_ANNOTATIONS, type ToolContext } from '../registry/types.js'
import { DocIdSchema, ResponseFormatSchema } from '../schemas/common.js'
import { fetchPythonCode } from '../services/grist-ws.js'
import type { ColumnMetadata } from '../services/schema-cache.js'
import { synthesizeStubs, type TableSchema } from '../services/schema-synth.js'
import { toDocId, toTableId } from '../types/advanced.js'
import { defineStandardTool } from './factory/index.js'

export const GetSchemaSchema = z.strictObject({
  docId: DocIdSchema,
  /** Limit synthesis to specific tables (default: all user tables). */
  tables: z.array(z.string()).optional(),
  includePages: z
    .boolean()
    .describe(
      'Also return the document’s pages and their widgets (viewRef, name, sectionRef, table, type, ' +
        'title). Needed to drive grist_apply_spec’s set_layout / rename_page / remove_page, which ' +
        'reference these ids. Default false.'
    )
    .optional(),
  response_format: ResponseFormatSchema
})

export type GetSchemaInput = z.infer<typeof GetSchemaSchema>

const PageWidgetSchema = z.object({
  sectionRef: z.number(),
  tableId: z.string(),
  widgetType: z.string(),
  title: z.string()
})

const PageSchema = z.object({
  viewRef: z.number(),
  name: z.string(),
  widgets: z.array(PageWidgetSchema)
})

export const GetSchemaOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string(),
  python: z.string().describe('Verbatim Python compiled by the Grist data engine'),
  stubs: z.string().describe('Synthesized .pyi-style typed stubs with Literal/Ref types'),
  tableCount: z.number(),
  pages: z
    .array(PageSchema)
    .describe(
      'Present only when includePages:true — pages with their widgets (ids for layout ops).'
    )
    .optional(),
  message: z.string()
})

interface PageInfo {
  viewRef: number
  name: string
  widgets: Array<{ sectionRef: number; tableId: string; widgetType: string; title: string }>
}

interface GetSchemaOutput {
  success: boolean
  docId: string
  python: string
  stubs: string
  tableCount: number
  pages?: PageInfo[]
  message: string
}

/** Engine `parentKey` → user-facing widget type (inverse of grist_apply_spec’s create_page enum). */
const WIDGET_TYPE_LABEL: Record<string, string> = {
  record: 'grid',
  single: 'card',
  detail: 'card_list',
  chart: 'chart',
  form: 'form',
  custom: 'custom'
}

/**
 * Read the document’s pages (left-nav views) and their widgets. A page is a `_grist_Views` row with a
 * `_grist_Pages` entry (the canonical "is a page" signal — excludes the per-table raw-data views);
 * ordered by the page tree’s pagePos. Sections come from the cache’s page-section reader (already
 * joins `_grist_Tables` for the tableId).
 */
async function readPages(ctx: ToolContext, docId: string): Promise<PageInfo[]> {
  const res = await ctx.client.post<{ records: Array<Record<string, unknown>> }>(
    `/docs/${docId}/sql`,
    {
      sql:
        'SELECT v.id AS viewRef, v.name AS name FROM _grist_Views v ' +
        'JOIN _grist_Pages p ON p.viewRef = v.id ORDER BY p.pagePos',
      args: []
    }
  )
  const pages: PageInfo[] = []
  for (const rec of res.records) {
    const f = (rec.fields as Record<string, unknown> | undefined) ?? rec
    const viewRef = f.viewRef as number
    const sections = await ctx.schemaCache.getPageSections(toDocId(docId), viewRef)
    pages.push({
      viewRef,
      name: (f.name as string) ?? '',
      widgets: sections.map((s) => ({
        sectionRef: s.sectionId,
        tableId: s.tableId,
        widgetType: WIDGET_TYPE_LABEL[s.widgetType] ?? s.widgetType,
        title: s.title
      }))
    })
  }
  return pages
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
        toTableId(tableId)
      )
      tables.push({ tableId, columns })
    }

    const stubs = synthesizeStubs(tables)
    const pages = params.includePages ? await readPages(ctx, docId) : undefined

    return {
      success: true,
      docId,
      python,
      stubs,
      tableCount: tables.length,
      ...(pages ? { pages } : {}),
      message: `Schema for ${tables.length} table(s) in ${docId}${pages ? `, ${pages.length} page(s)` : ''}`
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
