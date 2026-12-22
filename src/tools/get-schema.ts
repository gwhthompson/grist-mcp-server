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
 * which is what grist_apply_spec's set_page / remove_page take. Each widget is
 * set_page's own PageWidget vocabulary plus its sectionRef — a summary widget is
 * its SOURCE tableId + groupBy, a link is `linkTo` = the source widget's index on
 * the page — so a page's `widgets` array passes back into set_page, which refuses
 * what it cannot declare.
 *
 * `includeColumns` adds every column's EDITABLE settings in modify_column's own
 * vocabulary — widgetOptions, conditional rules, description, visibleCol, trigger
 * settings, reverse column — plus each table's row rules. Read before you modify:
 * it is how a model re-declares a rule list or extends a widgetOptions object
 * without guessing what is stored.
 */

import { z } from 'zod'
import type { GristEnv } from '../env.js'
import { type CellValue, type TableDataAction, withDoc } from '../ws.js'
import { resolveLink } from './pages.js'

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

function parseJson(stored: unknown): Record<string, unknown> {
  if (typeof stored !== 'string' || !stored) return {}
  try {
    const parsed: unknown = JSON.parse(stored)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** `["L", 3, 7]` → `[3, 7]`. */
function refList(value: unknown): number[] {
  return Array.isArray(value) && value[0] === 'L'
    ? value.slice(1).filter((v): v is number => typeof v === 'number')
    : []
}

/**
 * A rule owner's conditional rules, zipped from its `rules` helper columns and the
 * index-aligned `rulesOptions` styles — the shape `rules` / set_row_rules take back.
 */
function decodeRules(
  rulesRefs: unknown,
  options: Record<string, unknown>,
  columnsById: Map<number, MetaRow>
): RuleInfo[] {
  const styles = Array.isArray(options.rulesOptions) ? (options.rulesOptions as unknown[]) : []
  return refList(rulesRefs).flatMap((ref, i) => {
    const helper = columnsById.get(ref)
    if (!helper) return []
    const style = styles[i]
    return [
      {
        formula: String(helper.formula ?? ''),
        style: style !== null && typeof style === 'object' ? (style as Record<string, unknown>) : {}
      }
    ]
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
 * the `gristHelper_` display columns are engine plumbing and stay hidden, as is a
 * table the caller's access rules hide, which Grist lists with a blank id.
 */
function readTables(meta: Record<string, TableDataAction>): TableSchema[] {
  const allColumns = metaRows(meta, '_grist_Tables_column')

  return metaRows(meta, '_grist_Tables')
    .map((t) => ({ tableId: String(t.tableId), ref: t.id }))
    .filter((t) => t.tableId)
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

const RECALC_WHEN_LABEL: Readonly<Record<number, ColumnDetail['recalcWhen']>> = {
  0: 'default',
  1: 'never',
  2: 'manual'
}

const isUserColumn = (colId: unknown) =>
  colId !== 'manualSort' && !String(colId).startsWith('gristHelper_')

/** Trigger-formula settings — only meaningful on a DATA column that carries a formula. */
function triggerDetail(
  c: MetaRow,
  columnsById: Map<number, MetaRow>
): Pick<ColumnDetail, 'recalcWhen' | 'recalcDeps'> {
  if (c.isFormula === true || !c.formula) return {}
  const deps = refList(c.recalcDeps).flatMap((ref) => {
    const dep = columnsById.get(ref)
    return dep ? [String(dep.colId)] : []
  })
  return {
    recalcWhen: RECALC_WHEN_LABEL[Number(c.recalcWhen ?? 0)] ?? 'default',
    ...(deps.length > 0 ? { recalcDeps: deps } : {})
  }
}

/** The bound reverse column as "Table.col", when there is one. */
function reverseDetail(
  c: MetaRow,
  columnsById: Map<number, MetaRow>,
  tables: Map<number, MetaRow>
): Pick<ColumnDetail, 'reverseCol'> {
  const reverse = columnsById.get(Number(c.reverseCol ?? 0))
  const table = reverse ? tables.get(Number(reverse.parentId)) : undefined
  return reverse && table ? { reverseCol: `${String(table.tableId)}.${String(reverse.colId)}` } : {}
}

/** One column's editable settings, in modify_column's vocabulary. */
function columnDetail(
  c: MetaRow,
  columnsById: Map<number, MetaRow>,
  tables: Map<number, MetaRow>
): ColumnDetail {
  const { rulesOptions: _rules, ...widgetOptions } = parseJson(c.widgetOptions)
  const visible = columnsById.get(Number(c.visibleCol ?? 0))
  const rules = decodeRules(c.rules, parseJson(c.widgetOptions), columnsById)
  return {
    colId: String(c.colId),
    type: String(c.type),
    label: String(c.label ?? ''),
    isFormula: c.isFormula === true,
    formula: String(c.formula ?? ''),
    ...(c.description ? { description: String(c.description) } : {}),
    ...(Object.keys(widgetOptions).length > 0 ? { widgetOptions } : {}),
    ...(visible?.colId ? { visibleCol: String(visible.colId) } : {}),
    ...(rules.length > 0 ? { rules } : {}),
    ...triggerDetail(c, columnsById),
    ...reverseDetail(c, columnsById, tables)
  }
}

/** Every table with its columns' editable settings and its row rules. */
function readColumnDetails(
  meta: Record<string, TableDataAction>,
  tableIds: ReadonlySet<string>
): TableDetail[] {
  const tables = new Map(metaRows(meta, '_grist_Tables').map((t) => [t.id, t]))
  const columns = metaRows(meta, '_grist_Tables_column')
  const columnsById = new Map(columns.map((c) => [c.id, c]))
  const sections = new Map(metaRows(meta, '_grist_Views_section').map((s) => [s.id, s]))

  return [...tables.values()]
    .filter((t) => tableIds.has(String(t.tableId)))
    .sort((a, b) => String(a.tableId).localeCompare(String(b.tableId)))
    .map((t) => {
      const own = columns
        .filter((c) => c.parentId === t.id)
        .sort((a, b) => Number(a.parentPos) - Number(b.parentPos))
      const source = tables.get(Number(t.summarySourceTable ?? 0))
      const groupBy = own
        .filter((c) => Number(c.summarySourceCol ?? 0) > 0)
        .map((c) => String(c.colId))
      const raw = sections.get(Number(t.rawViewSectionRef ?? 0))
      const rowRules = raw ? decodeRules(raw.rules, parseJson(raw.options), columnsById) : []
      return {
        tableId: String(t.tableId),
        ...(source ? { summarySourceTable: String(source.tableId), groupBy } : {}),
        ...(rowRules.length > 0 ? { rowRules } : {}),
        columns: own
          .filter((c) => isUserColumn(c.colId))
          .map((c) => columnDetail(c, columnsById, tables))
      }
    })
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
 * A summary widget's source is read from `_grist_Tables.summarySourceTable`, NOT
 * from the section (the section has no such column — the v5 SQL join read it there
 * and reported every summary table as a plain one; commit 6e0e979).
 */
/** The meta a page reader needs, indexed once. */
interface PageMeta {
  tables: Map<number, MetaRow>
  columns: Map<number, MetaRow>
  /** All columns, for a table's groupBy / a section's fields. */
  columnRows: MetaRow[]
  fields: MetaRow[]
  filters: MetaRow[]
}

function readPages(meta: Record<string, TableDataAction>): PageInfo[] {
  const views = new Map(metaRows(meta, '_grist_Views').map((v) => [v.id, v]))
  const columnRows = metaRows(meta, '_grist_Tables_column')
  const pm: PageMeta = {
    tables: new Map(metaRows(meta, '_grist_Tables').map((t) => [t.id, t])),
    columns: new Map(columnRows.map((c) => [c.id, c])),
    columnRows,
    fields: metaRows(meta, '_grist_Views_section_field'),
    filters: metaRows(meta, '_grist_Filters')
  }
  const sections = metaRows(meta, '_grist_Views_section')
  // Grist hides a page when access rules hide the table of any widget on it, and sends that ref as 0.
  const hiddenViews = new Set(sections.filter((s) => !s.tableRef).map((s) => s.parentId))

  return metaRows(meta, '_grist_Pages')
    .filter((page) => !hiddenViews.has(page.viewRef))
    .sort((a, b) => Number(a.pagePos) - Number(b.pagePos))
    .map((page) => {
      const viewRef = Number(page.viewRef)
      const onPage = sections.filter((s) => s.parentId === viewRef).sort((a, b) => a.id - b.id)
      return {
        viewRef,
        name: String(views.get(viewRef)?.name ?? ''),
        widgets: onPage.map((s) => pageWidget(s, onPage, pm))
      }
    })
}

const SORT_FLAG_SEPARATOR = /[:;]/

/** `[-5, "3:emptyLast;naturalSort"]` → `["-Amount", "Name:emptyLast;naturalSort"]`. */
function decodeSort(sortColRefs: unknown, columns: Map<number, MetaRow>): string[] {
  if (typeof sortColRefs !== 'string' || !sortColRefs) return []
  try {
    const parsed: unknown = JSON.parse(sortColRefs)
    if (!Array.isArray(parsed)) return []
    return parsed.flatMap((item) => {
      const [head, ...flags] = String(item).split(SORT_FLAG_SEPARATOR)
      const signed = Number(head)
      const column = columns.get(Math.abs(signed))
      if (!column) return []
      return [
        `${signed < 0 ? '-' : ''}${String(column.colId)}${flags.length > 0 ? `:${flags.join(';')}` : ''}`
      ]
    })
  } catch {
    return []
  }
}

/** A stored filter value back in natural form: Date/DateTime cells are epoch seconds → ISO. */
function naturalFilterValue(value: unknown, colType: string): unknown {
  const base = colType.split(':')[0]
  if (typeof value !== 'number') return value
  if (base === 'Date') return new Date(value * 1000).toISOString().slice(0, 10)
  if (base === 'DateTime') return new Date(value * 1000).toISOString()
  return value
}

function decodeFilters(sectionRef: number, pm: PageMeta): WidgetFilterInfo[] {
  return pm.filters
    .filter((f) => f.viewSectionRef === sectionRef)
    .flatMap((f) => {
      const column = pm.columns.get(Number(f.colRef))
      if (!column) return []
      const type = String(column.type)
      // Grist blanks the id of a hidden column but still sends the cell values its filter names.
      const spec = column.colId ? parseJson(f.filter) : {}
      const list = (v: unknown) =>
        Array.isArray(v) ? v.map((x) => naturalFilterValue(x, type)) : undefined
      return [
        {
          colId: String(column.colId),
          ...(spec.included !== undefined ? { included: list(spec.included) } : {}),
          ...(spec.excluded !== undefined ? { excluded: list(spec.excluded) } : {}),
          ...(spec.min !== undefined ? { min: naturalFilterValue(spec.min, type) } : {}),
          ...(spec.max !== undefined ? { max: naturalFilterValue(spec.max, type) } : {}),
          pinned: f.pinned === true
        }
      ]
    })
}

/** The type-specific config block of a section: chart type + options, or the custom widget URL. */
function typeConfig(section: MetaRow, parentKey: string): Pick<PageWidgetInfo, 'chart' | 'custom'> {
  const { rulesOptions: _rules, customView, ...chartOptions } = parseJson(section.options)
  if (parentKey === 'chart')
    return { chart: { type: String(section.chartType || 'bar'), options: chartOptions } }
  if (parentKey === 'custom') {
    const custom = parseJson(customView)
    return { custom: { url: String(custom.url ?? ''), access: String(custom.access || 'none') } }
  }
  return {}
}

/**
 * The table a section shows, as set_page names (and matches) it: a summary section points at the
 * engine's summary table, and the caller sees its SOURCE table + groupBy.
 */
function declaredTable(
  section: MetaRow,
  pm: PageMeta
): Pick<PageWidgetInfo, 'tableId' | 'groupBy'> {
  const table = pm.tables.get(Number(section.tableRef))
  const source = pm.tables.get(Number(table?.summarySourceTable ?? 0))
  if (!source) return { tableId: String(table?.tableId ?? '') }
  const groupBy = pm.columnRows
    .filter((c) => c.parentId === table?.id && Number(c.summarySourceCol ?? 0) > 0)
    .map((c) => String(c.colId))
  return { tableId: String(source.tableId ?? ''), groupBy }
}

/**
 * The cursor link a section follows, in set_page's vocabulary: `linkTo` is the SOURCE
 * widget's index among this page's widgets (what set_page's linkTo means), never a sectionRef.
 * A link that set_page would not resolve back to the stored refs lists both column ids, a form
 * set_page refuses, so giving a page back never rewrites a link.
 */
function linkDetail(
  section: MetaRow,
  onPage: readonly MetaRow[],
  pm: PageMeta
): Pick<PageWidgetInfo, 'linkTo' | 'linkVia'> {
  // linkSrcSectionRef 0 means "not linked" and is never on the page. The engine leaves the
  // column refs behind when it clears a dangling link, so a colId is only meaningful — and
  // only reported — alongside a live source.
  const linkTo = onPage.findIndex((s) => s.id === Number(section.linkSrcSectionRef ?? 0))
  const source = onPage[linkTo]
  if (!source) return {}
  const srcColRef = Number(section.linkSrcColRef ?? 0)
  const targetColRef = Number(section.linkTargetColRef ?? 0)
  const colId = (ref: number) => String(pm.columns.get(ref)?.colId ?? '')
  const via = srcColRef || targetColRef
  const pair = { linkTo, ...(via ? { linkVia: colId(via) } : {}) }
  try {
    const resolved = resolveLink(
      'set_page',
      onPage.indexOf(section),
      { ...declaredTable(section, pm), ...pair },
      declaredTable(source, pm),
      [...pm.tables.values()],
      pm.columnRows
    )
    if (resolved.srcColRef === srcColRef && resolved.targetColRef === targetColRef) return pair
  } catch {
    // set_page refuses the pair, so it cannot declare this link either.
  }
  return { linkTo, linkVia: `${colId(srcColRef)}, ${colId(targetColRef)}` }
}

/** One `_grist_Views_section` row as set_page declares it. */
function pageWidget(section: MetaRow, onPage: readonly MetaRow[], pm: PageMeta): PageWidgetInfo {
  const parentKey = String(section.parentKey)
  const columns = pm.fields
    .filter((f) => f.parentId === section.id)
    .sort((a, b) => Number(a.parentPos) - Number(b.parentPos))
    .flatMap((f) => {
      const column = pm.columns.get(Number(f.colRef))
      return column && isUserColumn(column.colId) ? [String(column.colId)] : []
    })
  const sort = decodeSort(section.sortColRefs, pm.columns)
  const filters = decodeFilters(section.id, pm)
  return {
    sectionRef: section.id,
    ...declaredTable(section, pm),
    widgetType: WIDGET_TYPE_LABEL[parentKey] ?? parentKey,
    title: String(section.title ?? ''),
    ...linkDetail(section, onPage, pm),
    columns,
    ...(sort.length > 0 ? { sort } : {}),
    ...(filters.length > 0 ? { filters } : {}),
    ...typeConfig(section, parentKey)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Core — MCP-free; the surface the tests drive
// ─────────────────────────────────────────────────────────────────────────────

const RuleInfoSchema = z.object({
  formula: z.string(),
  style: z.record(z.string(), z.unknown())
})

const WidgetFilterInfoSchema = z.object({
  colId: z.string(),
  included: z.array(z.unknown()).optional(),
  excluded: z.array(z.unknown()).optional(),
  min: z.unknown().optional(),
  max: z.unknown().optional(),
  pinned: z.boolean()
})

/** set_page’s PageWidget, field for field, plus sectionRef. */
const PageWidgetInfoSchema = z.object({
  sectionRef: z.number().describe('The live widget id set_page reconciles against.'),
  tableId: z
    .string()
    .describe(
      'The data table shown — for a summary widget its SOURCE table, as set_page declares it.'
    ),
  groupBy: z
    .array(z.string())
    .optional()
    .describe(
      'Present only on a summary widget: the source columns it groups by (set_page’s groupBy). ' +
        'The summary table itself is "<tableId>_summary_<groupBy ids, sorted>", listed with the ' +
        'document’s tables; columns/sort/filters below name ITS columns.'
    ),
  widgetType: z.string().describe('grid | card | card_list | form | chart | custom.'),
  title: z.string().describe('"" means Grist shows the table name.'),
  linkTo: z
    .number()
    .optional()
    .describe(
      'Present when this widget follows another widget’s cursor: the 0-based index of that ' +
        'widget in this page’s `widgets` (set_page’s linkTo — an index, not a sectionRef).'
    ),
  linkVia: z
    .string()
    .optional()
    .describe(
      'The colId of the Ref/RefList column the link travels through (with linkTo; absent for ' +
        'a same-table or summary-group link). A stored link that set_page could not declare as it ' +
        'is reads "<source widget’s column>, <this widget’s column>" instead, blank where there is ' +
        'no column or access rules hide it, and set_page refuses it.'
    ),
  columns: z
    .array(z.string())
    .describe('The columns the widget shows, in order (set_page’s columns).'),
  sort: z
    .array(z.string())
    .optional()
    .describe('Widget sort in set_page’s form, e.g. ["-Amount"].'),
  filters: z
    .array(WidgetFilterInfoSchema)
    .optional()
    .describe('Widget filters in set_page’s form.'),
  chart: z
    .object({ type: z.string(), options: z.record(z.string(), z.unknown()) })
    .optional()
    .describe('Chart widgets: type and options.'),
  custom: z
    .object({ url: z.string(), access: z.string() })
    .optional()
    .describe('Custom widgets: URL and access level ("none" when nothing is granted).')
})

const ColumnDetailSchema = z.object({
  colId: z.string(),
  type: z.string(),
  label: z.string(),
  isFormula: z.boolean(),
  formula: z.string(),
  description: z.string().optional(),
  widgetOptions: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Stored widget settings (without rulesOptions — see rules). What modify_column merges over.'
    ),
  visibleCol: z.string().optional().describe('Ref/RefList: the referenced table’s column shown.'),
  rules: z.array(RuleInfoSchema).optional().describe('Conditional cell styles, in order.'),
  recalcWhen: z
    .enum(['default', 'never', 'manual'])
    .optional()
    .describe('Trigger formula timing (data columns with a formula).'),
  recalcDeps: z.array(z.string()).optional(),
  reverseCol: z
    .string()
    .optional()
    .describe('"Table.col" of the two-way reverse column, when bound.')
})

const TableDetailSchema = z.object({
  tableId: z.string(),
  summarySourceTable: z.string().optional(),
  groupBy: z.array(z.string()).optional(),
  rowRules: z.array(RuleInfoSchema).optional().describe('Conditional ROW styles (set_row_rules).'),
  columns: z.array(ColumnDetailSchema)
})

const PageInfoSchema = z.object({
  viewRef: z.number().describe('The page id set_page / remove_page take.'),
  name: z.string(),
  widgets: z
    .array(PageWidgetInfoSchema)
    .describe(
      'In creation order, in set_page’s own vocabulary: pass this array back to set_page ' +
        'as is or edited to re-declare the page, but leave out widgetType "calendar"; a stored ' +
        'link or filter set_page cannot declare is refused, and so is a filter, sort or link on a ' +
        'column that access rules hide from this user, whose id is left blank. To keep what is ' +
        'stored, leave out the widget’s whole filters or sort, or both linkTo and linkVia. linkTo ' +
        'is an index into the array you send: renumber it when you reorder, add or remove ' +
        'widgets. When access rules hide part of the document from this user, columns leaves the ' +
        'hidden ones out, so only this user should give the array back: sent by a user who sees ' +
        'more, it removes those columns from the widget and can re-point a link.'
    )
})

export interface GetSchemaParams {
  docId: string
  tables?: string[]
  includePages?: boolean
  includeColumns?: boolean
}

/** The report shape — declared as the tool's outputSchema, so it is also the type the core returns. */
export const GetSchemaOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string(),
  python: z
    .string()
    .optional()
    .describe(
      'The verbatim Python the data engine compiles for this document: one class per table. ' +
        'Absent when access rules withhold it from this API key’s user; message then says so.'
    ),
  stubs: z
    .string()
    .describe(
      '.pyi-style declarations with Choice values as Literal[...], Ref targets, and lookup signatures.'
    ),
  tableCount: z.number(),
  pages: z.array(PageInfoSchema).optional().describe('Present when includePages was set.'),
  tables: z
    .array(TableDetailSchema)
    .optional()
    .describe('Present when includeColumns was set: every column’s editable settings, per table.'),
  message: z.string()
})

export type PageWidgetInfo = z.infer<typeof PageWidgetInfoSchema>
export type PageInfo = z.infer<typeof PageInfoSchema>
export type WidgetFilterInfo = z.infer<typeof WidgetFilterInfoSchema>
export type RuleInfo = z.infer<typeof RuleInfoSchema>
export type ColumnDetail = z.infer<typeof ColumnDetailSchema>
export type TableDetail = z.infer<typeof TableDetailSchema>
export type GetSchemaOutput = z.infer<typeof GetSchemaOutputSchema>

export function getSchema(env: GristEnv, params: GetSchemaParams): Promise<GetSchemaOutput> {
  const { docId } = params
  return withDoc(env, docId, async (doc) => {
    const all = readTables(doc.meta)
    const known = new Set(all.map((t) => t.tableId))
    const requested = new Set(params.tables ?? known)
    const unknown = [...requested].filter((id) => !known.has(id))
    if (unknown.length > 0)
      throw new Error(
        `"tables" names ${unknown.join(', ')}, which ${docId} does not have. Its tables are ` +
          `${[...known].join(', ')} (ids are case-sensitive).`
      )
    const tables = all.filter((t) => requested.has(t.tableId))
    // One socket: the engine's own Python, and the meta snapshot openDoc already
    // delivered. Nothing writes here, so the snapshot IS the current schema.
    const python = await doc.fetchPythonCode()
    const pages = params.includePages ? readPages(doc.meta) : undefined
    const details = params.includeColumns ? readColumnDetails(doc.meta, requested) : undefined

    return {
      success: true,
      docId,
      python,
      stubs: synthesizeStubs(tables),
      tableCount: tables.length,
      pages,
      tables: details,
      message:
        `Schema for ${tables.length} table(s) in ${docId}` +
        `${pages ? `, ${pages.length} page(s)` : ''}` +
        `${details ? ', with column settings' : ''}` +
        (python === undefined
          ? '. "python" is left out: access rules withhold the document\'s code from this API key\'s ' +
            'user. The stubs, and any columns and pages here, are what that user may see.'
          : '')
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
    .describe(
      'Limit the synthesized stubs to these table IDs; an id the document does not have is ' +
        'refused. Omit for every table in the doc.'
    )
    .optional(),
  includePages: z
    .boolean()
    .describe(
      'Also return the document’s pages and their widgets (viewRef, name; per widget sectionRef, ' +
        'tableId, groupBy, widgetType, title, linkTo, linkVia, columns, sort, filters, chart, ' +
        'custom). Needed to drive grist_apply_spec’s set_page / remove_page, which reference ' +
        'these ids. Each widget is set_page’s own PageWidget plus its sectionRef — a summary ' +
        'widget is its source tableId + groupBy, linkTo is the source widget’s index on the page — ' +
        'so a page’s widgets array can be passed back to set_page (leave out widgetType ' +
        '"calendar"; a stored link or filter it cannot declare is refused). Default false.'
    )
    .optional(),
  includeColumns: z
    .boolean()
    .describe(
      'Also return every column’s editable settings per table (label, formula, description, ' +
        'widgetOptions, visibleCol, conditional rules, trigger settings, reverse column) and each ' +
        'table’s row rules — in modify_column / set_row_rules vocabulary. Read this before changing ' +
        'formatting or rules, so you re-declare what is stored rather than guess. Default false.'
    )
    .optional()
})

export const GET_SCHEMA_TOOL = {
  name: 'grist_get_schema',
  title: 'Get Document Schema',
  description:
    'Typed schema view for a document, read in one WebSocket session: the raw Python the data engine ' +
    'compiles (left out when access rules withhold it from the API key’s user) plus synthesized ' +
    '.pyi stubs with Choice/Ref types and lookupRecords signatures. ' +
    'includePages adds each page’s widgets in the form grist_apply_spec’s set_page takes ' +
    '(ids, links, groupBy, columns, sort, filters, chart, custom); ' +
    'includeColumns adds every column’s formatting, conditional ' +
    'rules and other editable settings for modify_column. Use this before generating formulas, SQL, ' +
    'or schema-changing operations.',
  purpose: 'Typed Python schema view (engine Python + synthesized stubs)',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}
