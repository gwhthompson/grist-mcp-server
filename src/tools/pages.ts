/**
 * Pages ops — the 4 view-layer operations of grist_apply_spec: create_page,
 * rename_page, remove_page, set_layout. Unlike the 13 compile.ts ops these are
 * read/apply-INTERLEAVED orchestrations (create_page threads engine retValues
 * across three applies; set_layout must read the page's live sections), so they
 * execute against an open DocHandle instead of compiling to static tuples.
 *
 * Contract with the orchestrator (tools/apply-spec.ts):
 * - `doc` is the trunk DocHandle on the session socket (inside the undo bundle).
 * - Every engine write goes through `apply`, NEVER doc.applyUserActions directly:
 *   the orchestrator's recorder accumulates {actionNum, actionHash} per apply,
 *   which is what makes pages writes part of the one undoToken and of
 *   compensating rollback.
 * - `doc.meta` is the openDoc-time snapshot. For anything the current spec may
 *   have changed (tables created earlier in the spec, sections just minted),
 *   read fresh via `doc.fetchTable('_grist_Tables')` / `('_grist_Views_section')`.
 */

import type { ApplyResult, CellValue, DocHandle, TableDataAction, UserAction } from '../ws.js'

/** One row of a page layout: a full-width widget, or 2+ side-by-side columns. */
export type LayoutRow = { widget: number } | { columns: number[] }

export type PagesOperation =
  | {
      op: 'create_page'
      name: string
      /** Each shows an EXISTING data table; created in order. */
      widgets: Array<{
        tableId: string
        widgetType?: 'grid' | 'card' | 'card_list' | 'form'
        title?: string
      }>
      /** Leaves are 0-based indexes into `widgets`; every widget exactly once. */
      layout?: LayoutRow[]
    }
  | { op: 'rename_page'; viewRef: number; name: string }
  | { op: 'remove_page'; viewRef: number }
  /** Leaves are existing sectionRefs on the page; every section exactly once. */
  | { op: 'set_layout'; viewRef: number; layout: LayoutRow[] }

export interface PagesOpResult {
  /** create_page only: the minted _grist_Views rowId. */
  resolvedViewRef?: number
  /** create_page only: minted sectionRefs, in `widgets` order. */
  resolvedSectionRefs?: number[]
}

/** The orchestrator's recording applier: one applyUserActions + one undo entry. */
export type ApplyRecorder = (actions: UserAction[]) => Promise<ApplyResult>

/** User-facing widget type → engine `parentKey` (the _grist_Views_section discriminator). */
const WIDGET_PARENT_KEY = {
  grid: 'record',
  card: 'single',
  card_list: 'detail',
  form: 'form'
} as const

/**
 * Grist's box-tree wire spec (`_grist_Views.layoutSpec`): a leaf is one section,
 * a container holds child boxes, and orientation ALTERNATES with depth (root
 * vertical). `size` weighting is unused here.
 */
interface BoxSpec {
  leaf?: number
  children?: BoxSpec[]
}

/** A fetched meta table is column-major; zip it into plain rows for lookups. */
type MetaRow = Record<string, CellValue> & { id: number }

function metaRows(table: TableDataAction): MetaRow[] {
  const [, , rowIds, columns] = table
  return rowIds.map((id, i) => {
    const row: MetaRow = { id }
    for (const [colId, values] of Object.entries(columns)) row[colId] = values[i] ?? null
    return row
  })
}

/** Every widget id a layout references, in order (a row contributes its widget, or all its columns). */
function layoutItems(rows: LayoutRow[]): number[] {
  return rows.flatMap((r) => ('widget' in r ? [r.widget] : r.columns))
}

/**
 * Compile the bounded row/columns layout to a BoxSpec. The root is always a
 * vertical container (Grist's depth-0 box), so each row becomes a depth-1 box
 * that is therefore HORIZONTAL and lays its widgets out side-by-side exactly as
 * intended. `resolve` maps a layout id to a real sectionRef (identity for
 * set_layout; widget slot → minted sectionRef for create_page).
 */
function buildLayoutSpec(rows: LayoutRow[], resolve: (id: number) => number): BoxSpec {
  return {
    children: rows.map((r) =>
      'widget' in r
        ? { leaf: resolve(r.widget) }
        : { children: r.columns.map((w) => ({ leaf: resolve(w) })) }
    )
  }
}

/** create_page layout: every index in range, every widget placed exactly once. */
function assertWidgetLayout(rows: LayoutRow[], widgetCount: number): void {
  const items = layoutItems(rows)
  const bad = items.filter((i) => i < 0 || i >= widgetCount)
  if (bad.length > 0)
    throw new Error(
      `create_page layout references widget index ${[...new Set(bad)].join(', ')} but there are only ` +
        `${widgetCount} widget(s) (valid indexes 0–${widgetCount - 1}).`
    )
  if (new Set(items).size !== items.length)
    throw new Error(
      'create_page layout lists a widget more than once; place each widget exactly once.'
    )
  const missing = Array.from({ length: widgetCount }, (_, i) => i).filter((i) => !items.includes(i))
  if (missing.length > 0)
    throw new Error(
      `create_page layout omits widget index ${missing.join(', ')}; place every widget, or omit ` +
        `"layout" for a default vertical stack.`
    )
}

/** set_layout layout: every leaf is a section on THIS page, each listed exactly once. */
function assertSectionLayout(rows: LayoutRow[], viewRef: number, sections: number[]): void {
  const items = layoutItems(rows)
  const unknown = items.filter((i) => !sections.includes(i))
  if (unknown.length > 0)
    throw new Error(
      `set_layout references sectionRef ${[...new Set(unknown)].join(', ')} not on page ${viewRef}. ` +
        `Sections on this page: ${sections.join(', ')}.`
    )
  if (new Set(items).size !== items.length)
    throw new Error(
      'set_layout lists a section more than once; reference each section exactly once.'
    )
  const missing = sections.filter((r) => !items.includes(r))
  if (missing.length > 0)
    throw new Error(
      `set_layout omits sectionRef ${missing.join(', ')} currently on page ${viewRef}; include every ` +
        `section (orphaning a widget is not supported here — use remove_page to drop the whole page).`
    )
}

type PageWidget = Extract<PagesOperation, { op: 'create_page' }>['widgets'][number]

/** CreateViewSection's retValue is `{tableRef, viewRef, sectionRef}` (live-locked v1.7.14). */
function viewSectionRet(value: unknown): { viewRef: number; sectionRef: number } {
  const rv = value as { viewRef?: unknown; sectionRef?: unknown } | undefined
  if (typeof rv?.viewRef !== 'number' || typeof rv?.sectionRef !== 'number')
    throw new Error(
      `create_page: the engine returned ${JSON.stringify(value)} for CreateViewSection; ` +
        `expected {tableRef, viewRef, sectionRef}. The page may be half-built — undo the spec.`
    )
  return { viewRef: rv.viewRef, sectionRef: rv.sectionRef }
}

/**
 * Three applies: #1 mints the page (view_ref 0) + its first section, #2 adds the
 * remaining sections to the now-known viewRef, #3 sets name, titles and the
 * layout. A fresh section is NOT auto-added to the view layout (doAddView seeds
 * none), so writing layoutSpec in #3 is what makes every widget actually render.
 */
async function createPage(
  op: Extract<PagesOperation, { op: 'create_page' }>,
  doc: DocHandle,
  apply: ApplyRecorder
): Promise<PagesOpResult> {
  const first = op.widgets[0]
  if (!first)
    throw new Error(
      'create_page needs at least one widget. Add one: {tableId:"YourTable", widgetType?:"grid", title?}.'
    )
  if (op.layout) assertWidgetLayout(op.layout, op.widgets.length)

  // Fresh read: a table added by an earlier op in THIS spec is not in doc.meta.
  const tables = metaRows(await doc.fetchTable('_grist_Tables'))
  const tableRef = (tableId: string): number => {
    const match = tables.find((t) => t.tableId === tableId)
    if (!match)
      throw new Error(
        `create_page: table "${tableId}" not found. Create it first (op:"add_table" earlier in the ` +
          `spec) or fix the id. Tables in this document: ${tables.map((t) => t.tableId).join(', ')}.`
      )
    return match.id
  }
  const sectionAction = (w: PageWidget, viewRef: number): UserAction => [
    'CreateViewSection',
    tableRef(w.tableId),
    viewRef,
    WIDGET_PARENT_KEY[w.widgetType ?? 'grid'],
    null,
    w.tableId
  ]
  // Resolve EVERY widget's table before the first write: an unknown tableId must
  // fail the whole op rather than leave a half-built page — and a 0 tableRef
  // makes the engine auto-create a stray raw table (live-verified gotcha).
  for (const w of op.widgets) tableRef(w.tableId)

  // #1 — view_ref 0 also mints the page (doAddView → _grist_Views + _grist_Pages + tabBar).
  const r1 = await apply([sectionAction(first, 0)])
  const { viewRef, sectionRef } = viewSectionRet(r1.retValues[0])
  const sectionRefs = [sectionRef]

  // #2 — the remaining widgets against the now-known viewRef, in ONE atomic batch.
  const rest = op.widgets.slice(1)
  if (rest.length > 0) {
    const r2 = await apply(rest.map((w) => sectionAction(w, viewRef)))
    for (const rv of r2.retValues) sectionRefs.push(viewSectionRet(rv).sectionRef)
  }

  // #3 — name, titles (the engine hardcodes '' on CreateViewSection) and layout.
  const spec = op.layout
    ? buildLayoutSpec(op.layout, (slot) => sectionRefs[slot] as number)
    : { children: sectionRefs.map((ref) => ({ leaf: ref })) }
  await apply([
    ['UpdateRecord', '_grist_Views', viewRef, { name: op.name }],
    ...sectionRefs.flatMap((ref, i): UserAction[] => {
      const title = op.widgets[i]?.title
      return title ? [['UpdateRecord', '_grist_Views_section', ref, { title }]] : []
    }),
    ['UpdateRecord', '_grist_Views', viewRef, { layoutSpec: JSON.stringify(spec) }]
  ])

  return { resolvedViewRef: viewRef, resolvedSectionRefs: sectionRefs }
}

/** Rearrange an existing page, validated against its LIVE sections. */
async function setLayout(
  op: Extract<PagesOperation, { op: 'set_layout' }>,
  doc: DocHandle,
  apply: ApplyRecorder
): Promise<PagesOpResult> {
  const sections = metaRows(await doc.fetchTable('_grist_Views_section'))
    .filter((s) => s.parentId === op.viewRef)
    .map((s) => s.id)
  if (sections.length === 0) {
    const pages = metaRows(await doc.fetchTable('_grist_Views'))
    throw new Error(
      `set_layout: page ${op.viewRef} has no widgets (or does not exist). Pages in this document: ` +
        `${pages.map((p) => `${p.id} ("${String(p.name)}")`).join(', ') || '(none)'}.`
    )
  }
  assertSectionLayout(op.layout, op.viewRef, sections)

  const spec = buildLayoutSpec(op.layout, (ref) => ref)
  await apply([['UpdateRecord', '_grist_Views', op.viewRef, { layoutSpec: JSON.stringify(spec) }]])
  return {}
}

export async function executePagesOp(
  op: PagesOperation,
  doc: DocHandle,
  apply: ApplyRecorder
): Promise<PagesOpResult> {
  switch (op.op) {
    case 'create_page':
      return createPage(op, doc, apply)

    // The engine does NOT collision-suffix view names, so there is no resolved
    // id to read back (unlike rename_table).
    case 'rename_page':
      await apply([['UpdateRecord', '_grist_Views', op.viewRef, { name: op.name }]])
      return {}

    // One BulkRemoveRecord: the engine's @override_action cascades the tabBar
    // item, every view section + its fields, and the _grist_Pages entry as ONE
    // action. The underlying DATA tables are untouched.
    case 'remove_page':
      await apply([['BulkRemoveRecord', '_grist_Views', [op.viewRef]]])
      return {}

    case 'set_layout':
      return setLayout(op, doc, apply)
  }
}
