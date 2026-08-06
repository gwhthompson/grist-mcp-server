/**
 * grist_get_schema — the typed view of a document, from ONE WebSocket session.
 *
 * `openDoc` hands back every `_grist_` meta table and `fetchPythonCode` runs on
 * the same socket, so the whole tool is one connect → openDoc → fetch → close.
 * Zero REST, no schema cache.
 *
 * Two signals the model would otherwise have to assemble itself:
 *
 *   1. `python` — the verbatim source the data engine compiles for this doc:
 *      `@grist.UserTable` classes, typed column declarations, formula bodies,
 *      and `grist.Reference('Other')` targets.
 *   2. `stubs` — `.pyi`-style declarations synthesized from `_grist_Tables_column`.
 *      Additive by probe S1 (.claude/research/v6-probe-results.md): the engine's
 *      Python emits a bare `grist.Choice()` / `grist.ChoiceList()` — the allowed
 *      values live ONLY in `widgetOptions`, which arrives free in the meta above.
 *      So the stubs are where `Literal['Active', 'Inactive', 'Pending']` comes from.
 *
 * `includePages` adds the page tree (real `_grist_Views` rowIds + sectionRefs),
 * which is what grist_apply_spec's rename_page / remove_page / set_layout take.
 */

import { z } from 'zod'
import type { GristEnv } from '../env.js'
import { type CellValue, type TableDataAction, withDoc } from '../ws.js'
import { defineStandardTool } from './factory/index.js'

// ─────────────────────────────────────────────────────────────────────────────
// Meta reading — openDoc's payload is column-major TableData per `_grist_` table
// ─────────────────────────────────────────────────────────────────────────────

type MetaRow = Record<string, CellValue> & { id: number }

function metaRows(meta: Record<string, TableDataAction>, tableId: string): MetaRow[] {
  const table = meta[tableId]
  if (!table) return []
  const [, , rowIds, columns] = table
  return rowIds.map((id, i) => {
    const row: MetaRow = { id }
    for (const [colId, values] of Object.entries(columns)) row[colId] = values[i] ?? null
    return row
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// .pyi synthesis — Grist column type → Python type
// Ported from grist-core's `formula_prompt.column_type` (the mapping Grist's own
// assistant feeds its model), so `repr()`-style single quotes are deliberate.
// ─────────────────────────────────────────────────────────────────────────────

interface StubColumn {
  colId: string
  type: string
  widgetOptions: string
}

interface TableSchema {
  tableId: string
  columns: StubColumn[]
}

const BASIC_TYPE_MAP: Readonly<Record<string, string>> = {
  Text: 'str',
  Numeric: 'float',
  Int: 'int',
  Bool: 'bool',
  Date: 'datetime.date',
  DateTime: 'datetime.datetime',
  Any: 'Any',
  Attachments: 'Any'
}

/** Python's default str repr for primitives: single quotes, escaped. */
function pythonRepr(value: unknown): string {
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  if (value === null) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** `{"choices":["a","b"]}` → `Literal['a', 'b']`; `str` when absent or malformed. */
function literalForChoices(widgetOptions: string): string {
  if (!widgetOptions) return 'str'
  try {
    const parsed = JSON.parse(widgetOptions) as { choices?: unknown }
    if (Array.isArray(parsed.choices))
      return `Literal[${parsed.choices.map(pythonRepr).join(', ')}]`
  } catch {
    // widgetOptions is free-form JSON; a bad value just means no Literal
  }
  return 'str'
}

function pythonType(column: StubColumn): string {
  const colonIdx = column.type.indexOf(':')
  const base = colonIdx === -1 ? column.type : column.type.slice(0, colonIdx)
  const arg = colonIdx === -1 ? '' : column.type.slice(colonIdx + 1)

  if (base === 'Ref') return arg
  if (base === 'RefList') return `list[${arg}]`
  if (column.type === 'Choice') return literalForChoices(column.widgetOptions)
  if (column.type === 'ChoiceList') return `tuple[${literalForChoices(column.widgetOptions)}, ...]`
  return BASIC_TYPE_MAP[base] ?? 'Any'
}

/** One `.pyi` class per table: typed attributes plus the two lookup signatures. */
function synthesizeStubs(tables: TableSchema[]): string {
  const lines: string[] = ['import datetime', 'from typing import Any, Literal', '']

  for (const table of tables) {
    lines.push(`class ${table.tableId}:`)
    if (table.columns.length === 0) {
      lines.push('    pass', '')
      continue
    }
    lines.push('    id: int')
    for (const column of table.columns) lines.push(`    ${column.colId}: ${pythonType(column)}`)

    const kwargs = table.columns.map((c) => `${c.colId}: ${pythonType(c)} = ...`).join(', ')
    lines.push(
      '',
      '    @classmethod',
      `    def lookupOne(cls, ${kwargs}) -> '${table.tableId}': ...`,
      '    @classmethod',
      `    def lookupRecords(cls, ${kwargs}) -> 'list[${table.tableId}]': ...`,
      ''
    )
  }
  return lines.join('\n')
}

/**
 * Every table in `_grist_Tables` (summary tables included — they are queryable
 * tables, and the engine's Python only shows them as a nested `_Summary` class),
 * alphabetical, with their user-facing columns in display order. `manualSort` and
 * the `gristHelper_` display columns are engine plumbing and stay hidden.
 */
function readTables(meta: Record<string, TableDataAction>, only?: string[]): TableSchema[] {
  const requested = only ? new Set(only) : null
  const allColumns = metaRows(meta, '_grist_Tables_column')

  return metaRows(meta, '_grist_Tables')
    .map((t) => ({ tableId: String(t.tableId), ref: t.id }))
    .filter((t) => !requested || requested.has(t.tableId))
    .sort((a, b) => a.tableId.localeCompare(b.tableId))
    .map(({ tableId, ref }) => ({
      tableId,
      columns: allColumns
        .filter((c) => c.parentId === ref)
        .filter((c) => c.colId !== 'manualSort' && !String(c.colId).startsWith('gristHelper_'))
        .sort((a, b) => Number(a.parentPos) - Number(b.parentPos))
        .map((c) => ({
          colId: String(c.colId),
          type: String(c.type),
          widgetOptions: typeof c.widgetOptions === 'string' ? c.widgetOptions : ''
        }))
    }))
}

/** Engine `parentKey` → user-facing widget type (inverse of create_page's enum). */
const WIDGET_TYPE_LABEL: Readonly<Record<string, string>> = {
  record: 'grid',
  single: 'card',
  detail: 'card_list',
  chart: 'chart',
  form: 'form',
  custom: 'custom'
}

/**
 * The document's pages in nav order. A page is a `_grist_Pages` row (ordered by
 * pagePos) pointing at a `_grist_Views` row; its widgets are the sections whose
 * `parentId` is that view — the raw-data and record-card sections carry
 * `parentId: 0` and are correctly excluded.
 *
 * `summarySourceTable` is read from `_grist_Tables`, NOT from the section (the
 * section has no such column — the v5 SQL join read it there and reported every
 * summary table as a plain one; commit 6e0e979).
 */
function readPages(meta: Record<string, TableDataAction>): PageInfo[] {
  const tables = new Map(metaRows(meta, '_grist_Tables').map((t) => [t.id, t]))
  const views = new Map(metaRows(meta, '_grist_Views').map((v) => [v.id, v]))
  const sections = metaRows(meta, '_grist_Views_section')

  return metaRows(meta, '_grist_Pages')
    .sort((a, b) => Number(a.pagePos) - Number(b.pagePos))
    .map((page) => {
      const viewRef = Number(page.viewRef)
      return {
        viewRef,
        name: String(views.get(viewRef)?.name ?? ''),
        widgets: sections
          .filter((s) => s.parentId === viewRef)
          .sort((a, b) => a.id - b.id)
          .map((s) => {
            const table = tables.get(Number(s.tableRef))
            const source = tables.get(Number(table?.summarySourceTable ?? 0))
            return {
              sectionRef: s.id,
              tableId: String(table?.tableId ?? ''),
              widgetType: WIDGET_TYPE_LABEL[String(s.parentKey)] ?? String(s.parentKey),
              title: String(s.title ?? ''),
              ...(source ? { summarySourceTable: String(source.tableId) } : {})
            }
          })
      }
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// Core — MCP-free; the surface the tests drive
// ─────────────────────────────────────────────────────────────────────────────

export interface PageWidgetInfo {
  sectionRef: number
  tableId: string
  widgetType: string
  title: string
  /** Present only when `tableId` is a summary table: the tableId it summarizes. */
  summarySourceTable?: string
}

export interface PageInfo {
  viewRef: number
  name: string
  widgets: PageWidgetInfo[]
}

export interface GetSchemaParams {
  docId: string
  tables?: string[]
  includePages?: boolean
}

export interface GetSchemaOutput {
  success: boolean
  docId: string
  python: string
  stubs: string
  tableCount: number
  pages?: PageInfo[]
  message: string
}

export function getSchema(env: GristEnv, params: GetSchemaParams): Promise<GetSchemaOutput> {
  const { docId } = params
  return withDoc(env, docId, async (doc) => {
    // One socket: the engine's own Python, and the meta snapshot openDoc already
    // delivered. Nothing writes here, so the snapshot IS the current schema.
    const python = await doc.fetchPythonCode()
    const tables = readTables(doc.meta, params.tables)
    const pages = params.includePages ? readPages(doc.meta) : undefined

    return {
      success: true,
      docId,
      python,
      stubs: synthesizeStubs(tables),
      tableCount: tables.length,
      ...(pages ? { pages } : {}),
      message: `Schema for ${tables.length} table(s) in ${docId}${pages ? `, ${pages.length} page(s)` : ''}`
    }
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool definition — a thin adapter over getSchema. The v5 registry/factory it
// plugs into is scheduled for deletion (step 7/8); getSchema is what survives.
// Schemas are defined here so the tool keeps no dependency on the v5 schema layer.
// ─────────────────────────────────────────────────────────────────────────────

const DOC_ID_RE = /^[1-9A-HJ-NP-Za-km-z]{22}$/

export const GetSchemaSchema = z.strictObject({
  docId: z
    .string()
    .describe('Grist document ID: 22-char Base58 (excludes 0/O/I/l)')
    .refine((v) => DOC_ID_RE.test(v), {
      error: 'Document ID must be 22 Base58 characters (excludes 0OIl)'
    }),
  tables: z
    .array(z.string())
    .describe('Limit the synthesized stubs to these table IDs. Omit for every table in the doc.')
    .optional(),
  includePages: z
    .boolean()
    .describe(
      'Also return the document’s pages and their widgets (viewRef, name, sectionRef, table, type, ' +
        'title). Needed to drive grist_apply_spec’s set_layout / rename_page / remove_page, which ' +
        'reference these ids. Default false.'
    )
    .optional(),
  response_format: z
    .enum(['json', 'markdown', 'concise'])
    .default('json')
    .describe('json: programmatic. markdown: display. concise: IDs only')
})

const PageWidgetSchema = z.object({
  sectionRef: z.number(),
  tableId: z.string(),
  widgetType: z.string(),
  title: z.string(),
  summarySourceTable: z.string().optional()
})

const GetSchemaOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string(),
  python: z.string().describe('Verbatim Python compiled by the Grist data engine'),
  stubs: z.string().describe('Synthesized .pyi-style typed stubs with Literal/Ref types'),
  tableCount: z.number(),
  pages: z
    .array(
      z.object({
        viewRef: z.number(),
        name: z.string(),
        widgets: z.array(PageWidgetSchema)
      })
    )
    .describe(
      'Present only when includePages:true — pages with their widgets (ids for layout ops).'
    )
    .optional(),
  message: z.string()
})

export const GET_SCHEMA_TOOL = defineStandardTool<typeof GetSchemaSchema, GetSchemaOutput>({
  name: 'grist_get_schema',
  title: 'Get Document Schema',
  description:
    'Typed schema view for a document, read in one WebSocket session: the raw Python the data engine ' +
    'compiles plus synthesized .pyi stubs with Choice/Ref types and lookupRecords signatures. ' +
    'includePages adds the page/widget ids that grist_apply_spec’s layout ops take. ' +
    'Use this before generating formulas, SQL, or schema-changing operations.',
  purpose: 'Typed Python schema view (engine Python + synthesized stubs)',
  category: 'reading',
  inputSchema: GetSchemaSchema,
  outputSchema: GetSchemaOutputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  },

  execute(ctx, params): Promise<GetSchemaOutput> {
    return getSchema({ baseUrl: ctx.client.getBaseUrl(), apiKey: ctx.client.getApiKey() }, params)
  },

  docs: {
    overview:
      'Returns a typed Python view of a Grist document for grounding code generation: the data ' +
      "engine's verbatim compiled Python (formula bodies, Reference targets) and synthesized .pyi " +
      'stubs with Literal[...] choices, Ref class names, and lookupRecords signatures. The choices ' +
      'exist only in the stubs — the engine emits a bare grist.Choice(). With includePages it also ' +
      'returns each page’s viewRef and its widgets’ sectionRefs, which are the ids ' +
      'rename_page / remove_page / set_layout take. Call this once per task that touches formulas, ' +
      'SQL, or schema changes.',
    examples: [
      { desc: 'Full schema for a doc', input: { docId: 'qBbArddFDSrKd2jpv3uZTj' } },
      {
        desc: 'Specific tables only',
        input: { docId: 'qBbArddFDSrKd2jpv3uZTj', tables: ['Contacts', 'Orders'] }
      },
      {
        desc: 'Schema plus the page/widget ids needed for layout ops',
        input: { docId: 'qBbArddFDSrKd2jpv3uZTj', includePages: true }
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
