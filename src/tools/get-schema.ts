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
 * which is what grist_apply_spec's set_page / remove_page take — and it reports
 * exactly the fields set_page declares, so read → edit → set_page round-trips.
 */

import { z } from 'zod'
import type { GristEnv } from '../env.js'
import { type CellValue, type TableDataAction, withDoc } from '../ws.js'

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

export interface TableSchema {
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

/** One `.pyi` class per table: typed attributes plus the two lookup signatures. Pure; exported for its tests. */
export function synthesizeStubs(tables: TableSchema[]): string {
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
  const columnIds = new Map(
    metaRows(meta, '_grist_Tables_column').map((c) => [c.id, String(c.colId)])
  )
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
          .map((s) => pageWidget(s, tables, columnIds))
      }
    })
}

/** One `_grist_Views_section` row as the caller sees it — the exact field set set_page declares. */
function pageWidget(
  section: MetaRow,
  tables: Map<number, MetaRow>,
  columnIds: Map<number, string>
): PageWidgetInfo {
  const table = tables.get(Number(section.tableRef))
  const source = tables.get(Number(table?.summarySourceTable ?? 0))
  // linkSrcSectionRef 0 means "not linked". The engine leaves linkTargetColRef behind when it
  // clears a dangling link, so the colId is only meaningful — and only reported — alongside a
  // live source section.
  const linkedTo = Number(section.linkSrcSectionRef ?? 0)
  const linkVia = columnIds.get(Number(section.linkTargetColRef ?? 0))
  return {
    sectionRef: section.id,
    tableId: String(table?.tableId ?? ''),
    widgetType: WIDGET_TYPE_LABEL[String(section.parentKey)] ?? String(section.parentKey),
    title: String(section.title ?? ''),
    ...(source ? { summarySourceTable: String(source.tableId) } : {}),
    ...(linkedTo > 0 ? { linkedTo, ...(linkVia ? { linkVia } : {}) } : {})
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Core — MCP-free; the surface the tests drive
// ─────────────────────────────────────────────────────────────────────────────

const PageWidgetInfoSchema = z.object({
  sectionRef: z.number().describe('The widget id set_page reconciles against.'),
  tableId: z.string(),
  widgetType: z.string().describe('grid | card | card_list | form | chart | custom.'),
  title: z.string().describe('"" means Grist shows the table name.'),
  summarySourceTable: z
    .string()
    .optional()
    .describe('Present only when tableId is a summary table: the table it summarizes.'),
  linkedTo: z
    .number()
    .optional()
    .describe('Present when this widget filters by another widget’s cursor: that sectionRef.'),
  linkVia: z
    .string()
    .optional()
    .describe('The colId of the Ref column the link travels through (reported with linkedTo).')
})

const PageInfoSchema = z.object({
  viewRef: z.number().describe('The page id set_page / remove_page take.'),
  name: z.string(),
  widgets: z.array(PageWidgetInfoSchema).describe('In creation order.')
})

export interface GetSchemaParams {
  docId: string
  tables?: string[]
  includePages?: boolean
}

/** The report shape — declared as the tool's outputSchema, so it is also the type the core returns. */
export const GetSchemaOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string(),
  python: z
    .string()
    .describe(
      'The verbatim Python the data engine compiles for this document: one class per table.'
    ),
  stubs: z
    .string()
    .describe(
      '.pyi-style declarations with Choice values as Literal[...], Ref targets, and lookup signatures.'
    ),
  tableCount: z.number(),
  pages: z.array(PageInfoSchema).optional().describe('Present when includePages was set.'),
  message: z.string()
})

export type PageWidgetInfo = z.infer<typeof PageWidgetInfoSchema>
export type PageInfo = z.infer<typeof PageInfoSchema>
export type GetSchemaOutput = z.infer<typeof GetSchemaOutputSchema>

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
// MCP surface — the input schema src/index.ts registers, plus the metadata it
// advertises. The describe() text is the audited product surface.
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
      'Also return the document’s pages and their widgets (viewRef, name, sectionRef, tableId, ' +
        'widgetType, title, and linkedTo/linkVia for cursor-linked widgets). Needed to drive ' +
        'grist_apply_spec’s set_page / remove_page, which reference these ids — the widget fields ' +
        'are the same ones set_page declares, so a page can be read, edited and written back. ' +
        'Default false.'
    )
    .optional()
})

export const GET_SCHEMA_TOOL = {
  name: 'grist_get_schema',
  title: 'Get Document Schema',
  description:
    'Typed schema view for a document, read in one WebSocket session: the raw Python the data engine ' +
    'compiles plus synthesized .pyi stubs with Choice/Ref types and lookupRecords signatures. ' +
    'includePages adds the page/widget ids and link wiring that grist_apply_spec’s set_page takes. ' +
    'Use this before generating formulas, SQL, or schema-changing operations.',
  purpose: 'Typed Python schema view (engine Python + synthesized stubs)',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}
