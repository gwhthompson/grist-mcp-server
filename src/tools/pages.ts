/**
 * Pages ops — the three view-layer operations of grist_apply_spec: create_page,
 * set_page, remove_page. Unlike the 13 compile.ts ops these are
 * read/apply-INTERLEAVED orchestrations (create_page threads engine retValues
 * across three applies; set_page reconciles a desired widget set against the
 * page's LIVE sections), so they execute against an open DocHandle instead of
 * compiling to static tuples.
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
 *
 * Three wire facts shape set_page (.claude/research/pages-phase-a-probes.md):
 * - P-P1: `parentKey` is mutable on a live section, so changing a widget's type
 *   happens in place — no remove/re-add dance.
 * - P-P2: removing a section leaves the view's `layoutSpec` STALE (the engine
 *   never cleans it), so every removal rewrites layoutSpec in the same batch.
 * - Probed 2026-08-06 on 1.7.14, extending P-L2 from page removal to plain
 *   SECTION removal: the engine DOES reset a dangling `linkSrcSectionRef` to 0
 *   when its source section goes, so set_page needs no manual link cleanup.
 *   (`linkTargetColRef` survives as inert residue — a section whose
 *   linkSrcSectionRef is 0 has no link at all.)
 */

import type { ApplyResult, CellValue, DocHandle, TableDataAction, UserAction } from '../ws.js'

/**
 * One row of a page layout: a full-width widget, or 2+ side-by-side columns.
 * `size` / `sizes` are relative weights (Grist's BoxSpec `size`), not pixels.
 */
export type LayoutRow = { widget: number; size?: number } | { columns: number[]; sizes?: number[] }

/** The widget shape create_page and set_page share. */
export interface PageWidget {
  tableId: string
  widgetType?: 'grid' | 'card' | 'card_list' | 'form'
  title?: string
  /** 0-based index into this op's `widgets` of the widget to filter by; null unlinks. */
  linkTo?: number | null
  /** colId of the Ref column carrying the link — needed only when several qualify. */
  linkVia?: string
}

/** set_page's widget: a PageWidget that may name the live section it reconciles against. */
export interface DeclaredWidget extends PageWidget {
  sectionRef?: number
}

export type PagesOperation =
  | {
      op: 'create_page'
      name: string
      /** Each shows an EXISTING data table; created in order. */
      widgets: PageWidget[]
      /** Leaves are 0-based indexes into `widgets`; every widget exactly once. */
      layout?: LayoutRow[]
    }
  | {
      op: 'set_page'
      viewRef: number
      /** Omitted fields are left alone; `widgets` is the COMPLETE desired set when present. */
      name?: string
      widgets?: DeclaredWidget[]
      /** Leaves are 0-based indexes into `widgets`; requires `widgets`. */
      layout?: LayoutRow[]
    }
  | { op: 'remove_page'; viewRef: number }

export interface PagesOpResult {
  /** create_page: the minted _grist_Views rowId. set_page: the page it reconciled. */
  resolvedViewRef?: number
  /** The page's final sectionRefs, in the op's `widgets` order (minted and matched alike). */
  resolvedSectionRefs?: number[]
  /** set_page only: what the reconcile actually did, counted from the diff. */
  changed?: { created: number; updated: number; removed: number }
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
 * a container holds child boxes, orientation ALTERNATES with depth (root
 * vertical), and `size` weights a box against its siblings.
 */
interface BoxSpec {
  leaf?: number
  size?: number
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
 * intended. `resolve` maps a widget slot to the sectionRef it ended up with.
 */
function buildLayoutSpec(rows: LayoutRow[], resolve: (slot: number) => number): BoxSpec {
  return {
    children: rows.map((r) =>
      'widget' in r
        ? { leaf: resolve(r.widget), ...(r.size === undefined ? {} : { size: r.size }) }
        : {
            children: r.columns.map((w, i) => {
              const size = r.sizes?.[i]
              return { leaf: resolve(w), ...(size === undefined ? {} : { size }) }
            })
          }
    )
  }
}

/** Layout leaves are 0-based widget indexes; every widget placed exactly once, sizes aligned. */
function assertWidgetLayout(opName: string, rows: LayoutRow[], widgetCount: number): void {
  for (const [i, row] of rows.entries()) {
    if ('widget' in row || row.sizes === undefined) continue
    if (row.sizes.length !== row.columns.length)
      throw new Error(
        `${opName} layout row ${i} has ${row.columns.length} column(s) but ${row.sizes.length} size(s). ` +
          'Give one size per column, in the same order, or omit "sizes" for equal widths.'
      )
  }
  const items = layoutItems(rows)
  const bad = items.filter((i) => i < 0 || i >= widgetCount)
  if (bad.length > 0)
    throw new Error(
      `${opName} layout references widget index ${[...new Set(bad)].join(', ')} but there are only ` +
        `${widgetCount} widget(s) (valid indexes 0–${widgetCount - 1}).`
    )
  if (new Set(items).size !== items.length)
    throw new Error(
      `${opName} layout lists a widget more than once; place each widget exactly once.`
    )
  const missing = Array.from({ length: widgetCount }, (_, i) => i).filter((i) => !items.includes(i))
  if (missing.length > 0)
    throw new Error(
      `${opName} layout omits widget index ${missing.join(', ')}; place every widget, or omit ` +
        `"layout" for a default vertical stack.`
    )
}

// ─────────────────────────────────────────────────────────────────────────────
// Cursor links — one widget filtering by another's selected row (P-L1)
// ─────────────────────────────────────────────────────────────────────────────

/** A resolved `linkTo`: which widget is the source, and the Ref column that carries it. */
interface LinkTarget {
  /** Index into the op's `widgets` of the source widget. */
  source: number
  /** colRef of the Ref column in THIS widget's table pointing at the source's table. */
  colRef: number
}

/** Cleared link fields — the engine reads linkSrcSectionRef 0 as "not linked". */
const NO_LINK = { linkSrcSectionRef: 0, linkSrcColRef: 0, linkTargetColRef: 0 } as const

const colIds = (rows: MetaRow[]): string => rows.map((c) => String(c.colId)).join(', ')

/** The Ref column `linkTo` travels through, or an error naming the real candidates. */
function refColumn(
  opName: string,
  index: number,
  widget: PageWidget,
  sourceTableId: string,
  tables: MetaRow[],
  columns: MetaRow[]
): number {
  const tableRef = tables.find((t) => t.tableId === widget.tableId)?.id
  const wanted = `Ref:${sourceTableId}`
  const candidates = columns.filter((c) => c.parentId === tableRef && c.type === wanted)

  if (widget.linkVia !== undefined) {
    const named = candidates.find((c) => c.colId === widget.linkVia)
    if (named) return named.id
    throw new Error(
      `${opName}: widget ${index} sets linkVia "${widget.linkVia}", but ${widget.tableId}.${widget.linkVia} ` +
        `is not a ${wanted} column. Columns in ${widget.tableId} that reference ${sourceTableId}: ` +
        `${colIds(candidates) || '(none)'}.`
    )
  }
  const [only] = candidates
  if (candidates.length === 1 && only) return only.id
  if (candidates.length === 0)
    throw new Error(
      `${opName}: widget ${index} links to widget ${widget.linkTo} (${sourceTableId}), but ${widget.tableId} ` +
        `has no ${wanted} column to filter by. Add one first ` +
        `(op:"add_column", tableId:"${widget.tableId}", column:{colId:"${sourceTableId}", type:"${wanted}"}), ` +
        `or link to a widget whose table ${widget.tableId} already references.`
    )
  throw new Error(
    `${opName}: widget ${index} could link to ${sourceTableId} through ${candidates.length} different columns ` +
      `(${colIds(candidates)}). Set linkVia to the one you mean, e.g. linkVia:"${only?.colId}".`
  )
}

/**
 * Resolve every declared `linkTo` before the op writes anything: an unresolvable link
 * must fail the whole op rather than leave a half-linked page. The map holds one entry
 * per widget that said something about linking — a LinkTarget to wire, or null to clear.
 */
function planLinks(
  opName: string,
  widgets: readonly PageWidget[],
  tables: MetaRow[],
  columns: MetaRow[]
): Map<number, LinkTarget | null> {
  const plan = new Map<number, LinkTarget | null>()
  for (const [i, w] of widgets.entries()) {
    if (w.linkTo === null) {
      plan.set(i, null)
      continue
    }
    if (w.linkTo === undefined) {
      if (w.linkVia !== undefined)
        throw new Error(
          `${opName}: widget ${i} sets linkVia "${w.linkVia}" without linkTo. linkVia only names the Ref ` +
            'column a link travels through — add linkTo with the source widget’s index, or drop linkVia.'
        )
      continue
    }
    if (w.linkTo === i)
      throw new Error(
        `${opName}: widget ${i} links to itself. linkTo is the index of a DIFFERENT widget in this op, whose ` +
          'selected row filters this one.'
      )
    const source = widgets[w.linkTo]
    if (!source)
      throw new Error(
        `${opName}: widget ${i} sets linkTo ${w.linkTo}, but there are only ${widgets.length} widget(s) ` +
          `(valid indexes 0–${widgets.length - 1}). linkTo is an index into this op’s "widgets", not a sectionRef.`
      )
    plan.set(i, {
      source: w.linkTo,
      colRef: refColumn(opName, i, w, source.tableId, tables, columns)
    })
  }
  assertNoLinkCycle(opName, plan)
  return plan
}

/** Each widget links to at most one source, so a cycle is a walk that revisits a node. */
function assertNoLinkCycle(opName: string, plan: Map<number, LinkTarget | null>): void {
  for (const start of plan.keys()) {
    const path = [start]
    let next = plan.get(start)?.source
    while (next !== undefined) {
      if (path.includes(next))
        throw new Error(
          `${opName}: the linkTo chain ${path.join(' → ')} → ${next} is circular. A widget can only filter by ` +
            'a widget that is not itself (indirectly) filtered by it.'
        )
      path.push(next)
      next = plan.get(next)?.source
    }
  }
}

/** The three `_grist_Views_section` fields one resolved link writes (P-L1). */
function linkFields(
  target: LinkTarget | null,
  sectionRefs: readonly number[]
): Record<string, number> {
  if (target === null) return { ...NO_LINK }
  return {
    linkSrcSectionRef: sectionRefs[target.source] as number,
    linkSrcColRef: 0,
    linkTargetColRef: target.colRef
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The set_page diff — pure, so the matching rules are testable without an engine
// ─────────────────────────────────────────────────────────────────────────────

/** One live widget on the page, as the diff sees it. */
export interface ExistingSection {
  sectionRef: number
  tableId: string
  /** Engine parentKey: 'record' | 'single' | 'detail' | 'form' | 'chart' | 'custom' | … */
  parentKey: string
  title: string
  linkSrcSectionRef: number
  linkSrcColRef: number
  linkTargetColRef: number
}

export interface WidgetDiff {
  /** Declared widgets with no live counterpart — CreateViewSection, in declaration order. */
  create: Array<{ index: number; widget: DeclaredWidget }>
  /** Declared widgets reconciled against a live section. */
  update: Array<{
    index: number
    sectionRef: number
    widget: DeclaredWidget
    existing: ExistingSection
  }>
  /** Live sections no declared widget claimed — removed, layoutSpec rewritten with them (P-P2). */
  remove: number[]
}

/** Bind the widgets that named a sectionRef; those are unambiguous by construction. */
function bindExplicit(
  viewRef: number,
  declared: readonly DeclaredWidget[],
  existing: readonly ExistingSection[],
  matched: Array<ExistingSection | null>
): void {
  const byRef = new Map(existing.map((s) => [s.sectionRef, s]))
  const claimedBy = new Map<number, number>()
  for (const [i, w] of declared.entries()) {
    if (w.sectionRef === undefined) continue
    const section = byRef.get(w.sectionRef)
    if (!section)
      throw new Error(
        `set_page: widget ${i} names sectionRef ${w.sectionRef}, which is not a widget on page ${viewRef}. ` +
          `Widgets on this page: ${existing.map((s) => `${s.sectionRef} (${s.tableId})`).join(', ') || '(none)'}.`
      )
    const owner = claimedBy.get(w.sectionRef)
    if (owner !== undefined)
      throw new Error(
        `set_page: widgets ${owner} and ${i} both name sectionRef ${w.sectionRef}. Each live widget can be ` +
          'claimed by one declared widget; drop the sectionRef from the one that should be new.'
      )
    if (section.tableId !== w.tableId)
      throw new Error(
        `set_page: widget ${i} names sectionRef ${w.sectionRef}, which shows ${section.tableId}, not ` +
          `${w.tableId}. A widget's table cannot be changed in place — drop the sectionRef to replace the ` +
          'widget, or correct the tableId.'
      )
    claimedBy.set(w.sectionRef, i)
    matched[i] = section
  }
}

/** Widgets with no sectionRef take the first unclaimed live widget on the same table. */
function bindByTable(
  viewRef: number,
  declared: readonly DeclaredWidget[],
  existing: readonly ExistingSection[],
  matched: Array<ExistingSection | null>
): void {
  const claimed = new Set(matched.flatMap((s) => (s ? [s.sectionRef] : [])))
  const free = existing.filter((s) => !claimed.has(s.sectionRef))
  const anonymous = declared.flatMap((w, i) => (w.sectionRef === undefined ? [{ w, i }] : []))

  // Two ref-less widgets on the same table are only ambiguous when there IS a live widget on
  // that table to fight over; if there is none they are both plainly new.
  const sameTable = new Map<string, number[]>()
  for (const { w, i } of anonymous)
    sameTable.set(w.tableId, [...(sameTable.get(w.tableId) ?? []), i])
  for (const [tableId, indexes] of sameTable) {
    if (indexes.length > 1 && free.some((s) => s.tableId === tableId))
      throw new Error(
        `set_page: widgets ${indexes.join(' and ')} all show ${tableId} with no sectionRef, and page ${viewRef} ` +
          `already has a ${tableId} widget — which one they reconcile against is ambiguous. Give each the ` +
          'sectionRef it means (grist_get_schema with includePages lists them), leaving sectionRef off only ' +
          'the genuinely new ones.'
      )
  }

  const taken = new Set<number>()
  for (const { w, i } of anonymous) {
    const hit = free.find((s) => s.tableId === w.tableId && !taken.has(s.sectionRef))
    if (!hit) continue
    taken.add(hit.sectionRef)
    matched[i] = hit
  }
}

/**
 * Reconcile a declared widget set against a page's live sections. Matching is by explicit
 * sectionRef first, then by tableId in declaration order; whatever no widget claims is
 * removed. Pure: the caller supplies both sides and turns the result into engine batches.
 */
export function diffWidgets(
  viewRef: number,
  declared: readonly DeclaredWidget[],
  existing: readonly ExistingSection[]
): WidgetDiff {
  if (declared.length === 0)
    throw new Error(
      `set_page: "widgets" is the page's COMPLETE widget set, so [] would leave page ${viewRef} with none. ` +
        `Use {op:"remove_page", viewRef:${viewRef}} to delete the page, or omit "widgets" to leave its ` +
        'widgets untouched.'
    )

  const matched: Array<ExistingSection | null> = declared.map(() => null)
  bindExplicit(viewRef, declared, existing, matched)
  bindByTable(viewRef, declared, existing, matched)

  const create = declared.flatMap((widget, index) =>
    matched[index] === null ? [{ index, widget }] : []
  )
  const update = declared.flatMap((widget, index) => {
    const hit = matched[index]
    return hit ? [{ index, sectionRef: hit.sectionRef, widget, existing: hit }] : []
  })
  const kept = new Set(update.map((u) => u.sectionRef))
  return {
    create,
    update,
    remove: existing.filter((s) => !kept.has(s.sectionRef)).map((s) => s.sectionRef)
  }
}

/**
 * The `_grist_Views_section` fields a matched widget actually wants changed — empty when it
 * is already current, which is what makes a faithful re-declaration write nothing. Omitted
 * widget fields are absent from the desired state and so never appear here.
 */
export function sectionChanges(
  widget: DeclaredWidget,
  existing: ExistingSection,
  link: Record<string, number> | null
): Record<string, CellValue> {
  const changes: Record<string, CellValue> = {}
  if (widget.title !== undefined && widget.title !== existing.title) changes.title = widget.title
  const parentKey =
    widget.widgetType === undefined ? undefined : WIDGET_PARENT_KEY[widget.widgetType]
  if (parentKey !== undefined && parentKey !== existing.parentKey) changes.parentKey = parentKey
  if (link) {
    if (link.linkSrcSectionRef !== existing.linkSrcSectionRef)
      changes.linkSrcSectionRef = link.linkSrcSectionRef as number
    if (link.linkSrcColRef !== existing.linkSrcColRef)
      changes.linkSrcColRef = link.linkSrcColRef as number
    if (link.linkTargetColRef !== existing.linkTargetColRef)
      changes.linkTargetColRef = link.linkTargetColRef as number
  }
  return changes
}

// ─────────────────────────────────────────────────────────────────────────────
// layoutSpec preservation — the engine never touches it, so we always must
// ─────────────────────────────────────────────────────────────────────────────

/** Drop the leaves of gone sections, keeping every surviving box's shape and size weights. */
function pruneBox(box: BoxSpec, keep: ReadonlySet<number>, placed: Set<number>): BoxSpec | null {
  if (box.leaf !== undefined) {
    if (!keep.has(box.leaf) || placed.has(box.leaf)) return null
    placed.add(box.leaf)
    return box
  }
  const children = (box.children ?? []).flatMap((child) => {
    const kept = pruneBox(child, keep, placed)
    return kept ? [kept] : []
  })
  return children.length === 0 ? null : { ...box, children }
}

/**
 * Keep the page's live arrangement across a reconcile: prune the leaves of removed sections
 * (the engine leaves layoutSpec stale — P-P2), then append everything not already placed as
 * full-width rows, in declaration order. The append pass also rescues a survivor the stored
 * spec never mentioned, so no widget is left off the page.
 */
function preserveLayout(currentSpec: string, keep: readonly number[]): BoxSpec {
  const wanted = new Set(keep)
  const placed = new Set<number>()
  let root: BoxSpec | null = null
  try {
    const parsed: unknown = JSON.parse(currentSpec)
    if (parsed !== null && typeof parsed === 'object')
      root = pruneBox(parsed as BoxSpec, wanted, placed)
  } catch {
    // layoutSpec is client-owned free-form JSON; an unreadable one just means a fresh stack
  }
  const rows = root === null ? [] : root.leaf === undefined ? (root.children ?? []) : [root]
  return {
    children: [...rows, ...keep.filter((ref) => !placed.has(ref)).map((leaf) => ({ leaf }))]
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Execution
// ─────────────────────────────────────────────────────────────────────────────

/** `CreateViewSection <tableRef> <viewRef> <parentKey> <groupbyColRefs> <tableId>`. */
function sectionAction(widget: PageWidget, viewRef: number, tableRef: number): UserAction {
  return [
    'CreateViewSection',
    tableRef,
    viewRef,
    WIDGET_PARENT_KEY[widget.widgetType ?? 'grid'],
    null,
    widget.tableId
  ]
}

/** tableId → rowId, or an error naming what the document does have. */
function tableRefLookup(opName: string, tables: MetaRow[]): (tableId: string) => number {
  return (tableId) => {
    const match = tables.find((t) => t.tableId === tableId)
    if (!match)
      throw new Error(
        `${opName}: table "${tableId}" not found. Create it first (op:"add_table" earlier in the ` +
          `spec) or fix the id. Tables in this document: ${tables.map((t) => t.tableId).join(', ')}.`
      )
    return match.id
  }
}

/** CreateViewSection's retValue is `{tableRef, viewRef, sectionRef}` (live-locked v1.7.14). */
function viewSectionRet(opName: string, value: unknown): { viewRef: number; sectionRef: number } {
  const rv = value as { viewRef?: unknown; sectionRef?: unknown } | undefined
  if (typeof rv?.viewRef !== 'number' || typeof rv?.sectionRef !== 'number')
    throw new Error(
      `${opName}: the engine returned ${JSON.stringify(value)} for CreateViewSection; ` +
        `expected {tableRef, viewRef, sectionRef}. The page may be half-built — undo the spec.`
    )
  return { viewRef: rv.viewRef, sectionRef: rv.sectionRef }
}

/** `_grist_Tables_column` is only needed when something actually links; skip the round-trip otherwise. */
async function columnsIfLinking(
  doc: DocHandle,
  widgets: readonly PageWidget[]
): Promise<MetaRow[]> {
  return widgets.some((w) => typeof w.linkTo === 'number')
    ? metaRows(await doc.fetchTable('_grist_Tables_column'))
    : []
}

/**
 * Three applies: #1 mints the page (view_ref 0) + its first section, #2 adds the
 * remaining sections to the now-known viewRef, #3 sets name, titles, links and the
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
  if (op.layout) assertWidgetLayout('create_page', op.layout, op.widgets.length)

  // Fresh read: a table added by an earlier op in THIS spec is not in doc.meta.
  const tables = metaRows(await doc.fetchTable('_grist_Tables'))
  const tableRef = tableRefLookup('create_page', tables)
  // Resolve EVERY widget's table and link before the first write: an unknown tableId must
  // fail the whole op rather than leave a half-built page — and a 0 tableRef makes the
  // engine auto-create a stray raw table (live-verified gotcha).
  for (const w of op.widgets) tableRef(w.tableId)
  const links = planLinks(
    'create_page',
    op.widgets,
    tables,
    await columnsIfLinking(doc, op.widgets)
  )

  // #1 — view_ref 0 also mints the page (doAddView → _grist_Views + _grist_Pages + tabBar).
  const r1 = await apply([sectionAction(first, 0, tableRef(first.tableId))])
  const { viewRef, sectionRef } = viewSectionRet('create_page', r1.retValues[0])
  const sectionRefs = [sectionRef]

  // #2 — the remaining widgets against the now-known viewRef, in ONE atomic batch.
  const rest = op.widgets.slice(1)
  if (rest.length > 0) {
    const r2 = await apply(rest.map((w) => sectionAction(w, viewRef, tableRef(w.tableId))))
    for (const rv of r2.retValues) sectionRefs.push(viewSectionRet('create_page', rv).sectionRef)
  }

  // #3 — name, titles (the engine hardcodes '' on CreateViewSection), links and layout.
  const spec = op.layout
    ? buildLayoutSpec(op.layout, (slot) => sectionRefs[slot] as number)
    : { children: sectionRefs.map((ref) => ({ leaf: ref })) }
  await apply([
    ['UpdateRecord', '_grist_Views', viewRef, { name: op.name }],
    ...sectionRefs.flatMap((ref, i): UserAction[] => {
      const target = links.get(i)
      const fields = {
        ...(op.widgets[i]?.title === undefined ? {} : { title: op.widgets[i]?.title }),
        ...(target ? linkFields(target, sectionRefs) : {})
      }
      return Object.keys(fields).length > 0
        ? [['UpdateRecord', '_grist_Views_section', ref, fields]]
        : []
    }),
    ['UpdateRecord', '_grist_Views', viewRef, { layoutSpec: JSON.stringify(spec) }]
  ])

  return { resolvedViewRef: viewRef, resolvedSectionRefs: sectionRefs }
}

/** The page's live sections, oldest first — the shape diffWidgets reconciles against. */
function readSections(sections: MetaRow[], tableIdByRef: Map<number, string>): ExistingSection[] {
  return sections
    .sort((a, b) => a.id - b.id)
    .map((s) => ({
      sectionRef: s.id,
      tableId: tableIdByRef.get(Number(s.tableRef)) ?? '',
      parentKey: String(s.parentKey),
      title: typeof s.title === 'string' ? s.title : '',
      linkSrcSectionRef: Number(s.linkSrcSectionRef ?? 0),
      linkSrcColRef: Number(s.linkSrcColRef ?? 0),
      linkTargetColRef: Number(s.linkTargetColRef ?? 0)
    }))
}

type SetPageOp = Extract<PagesOperation, { op: 'set_page' }>

/**
 * The per-section writes: only what actually differs on a matched widget, plus the title/link a
 * freshly minted one still needs (CreateViewSection hardcodes an empty title and no link).
 */
function fieldActions(
  diff: WidgetDiff,
  links: Map<number, LinkTarget | null>,
  refs: readonly number[]
): { actions: UserAction[]; updated: number } {
  const actions: UserAction[] = []
  let updated = 0
  for (const { index, sectionRef, widget, existing } of diff.update) {
    const link = links.has(index) ? linkFields(links.get(index) ?? null, refs) : null
    const changes = sectionChanges(widget, existing, link)
    if (Object.keys(changes).length === 0) continue
    updated++
    actions.push(['UpdateRecord', '_grist_Views_section', sectionRef, changes])
  }
  for (const { index, widget } of diff.create) {
    const target = links.get(index)
    const fields = {
      ...(widget.title === undefined ? {} : { title: widget.title }),
      ...(target ? linkFields(target, refs) : {})
    }
    if (Object.keys(fields).length > 0)
      actions.push(['UpdateRecord', '_grist_Views_section', refs[index] as number, fields])
  }
  return { actions, updated }
}

/**
 * The single reconcile batch: rename, removals, per-widget field changes, layout. Removals go
 * FIRST — the engine resets a dangling `linkSrcSectionRef` as it removes, which would otherwise
 * clobber a link this same batch just wired — and layoutSpec goes LAST, because the engine leaves
 * it stale after a removal (P-P2) and nothing may overwrite the rewrite.
 */
function reconcileActions(
  op: SetPageOp & { widgets: DeclaredWidget[] },
  diff: WidgetDiff,
  links: Map<number, LinkTarget | null>,
  refs: readonly number[],
  currentSpec: string,
  rename: UserAction[]
): { actions: UserAction[]; updated: number } {
  const { actions: fields, updated } = fieldActions(diff, links, refs)
  const actions: UserAction[] = [...rename]
  if (diff.remove.length > 0)
    actions.push(['BulkRemoveRecord', '_grist_Views_section', diff.remove])
  actions.push(...fields)

  // Unchanged membership and no explicit layout ⇒ the stored arrangement is already right.
  if (op.layout || diff.create.length > 0 || diff.remove.length > 0) {
    const spec = op.layout
      ? buildLayoutSpec(op.layout, (slot) => refs[slot] as number)
      : preserveLayout(currentSpec, refs)
    actions.push(['UpdateRecord', '_grist_Views', op.viewRef, { layoutSpec: JSON.stringify(spec) }])
  }
  return { actions, updated }
}

/**
 * The widgets half of set_page: reconcile the declared set against the page's live sections.
 * Two applies at most — one to mint the new sections (their refs are what everything else is
 * written against), one atomic batch for the rest.
 */
async function reconcileWidgets(
  op: SetPageOp & { widgets: DeclaredWidget[] },
  view: MetaRow,
  live: MetaRow[],
  doc: DocHandle,
  apply: ApplyRecorder,
  rename: UserAction[]
): Promise<PagesOpResult> {
  const tables = metaRows(await doc.fetchTable('_grist_Tables'))
  const tableRef = tableRefLookup('set_page', tables)
  // Resolve every table, match, layout and link BEFORE the first write, so a bad declaration
  // fails the whole op. The widget set is checked first: with `widgets: []` its "use remove_page"
  // error is the useful one, not "layout references widget 0 but there are only 0".
  for (const w of op.widgets) tableRef(w.tableId)
  const existing = readSections(live, new Map(tables.map((t) => [t.id, String(t.tableId)])))
  const diff = diffWidgets(op.viewRef, op.widgets, existing)
  if (op.layout) assertWidgetLayout('set_page', op.layout, op.widgets.length)
  const links = planLinks('set_page', op.widgets, tables, await columnsIfLinking(doc, op.widgets))

  const refs: number[] = new Array(op.widgets.length).fill(0)
  for (const u of diff.update) refs[u.index] = u.sectionRef
  if (diff.create.length > 0) {
    const minted = await apply(
      diff.create.map(({ widget }) => sectionAction(widget, op.viewRef, tableRef(widget.tableId)))
    )
    for (const [k, { index }] of diff.create.entries())
      refs[index] = viewSectionRet('set_page', minted.retValues[k]).sectionRef
  }

  const { actions, updated } = reconcileActions(
    op,
    diff,
    links,
    refs,
    String(view.layoutSpec ?? ''),
    rename
  )
  if (actions.length > 0) await apply(actions)

  return {
    resolvedViewRef: op.viewRef,
    resolvedSectionRefs: refs,
    changed: { created: diff.create.length, updated, removed: diff.remove.length }
  }
}

/**
 * Reconcile a page to a declared state. Field-level partial: an omitted `name` / `widgets` /
 * `layout` leaves that aspect alone, so {viewRef, name} is a pure rename. `widgets` when present
 * is the COMPLETE widget set — unmatched live sections are removed, new ones minted, matched ones
 * diffed in place (P-P1: parentKey is mutable, so a type change needs no remove/re-add).
 */
async function setPage(
  op: SetPageOp,
  doc: DocHandle,
  apply: ApplyRecorder
): Promise<PagesOpResult> {
  if (op.layout && !op.widgets)
    throw new Error(
      'set_page: "layout" leaves are 0-based indexes into "widgets", so it needs "widgets" beside it. ' +
        'Declare the page’s complete widget set (grist_get_schema with includePages lists what is ' +
        'there now).'
    )
  if (op.name === undefined && !op.widgets)
    throw new Error(
      `set_page: nothing to change on page ${op.viewRef}. Set "name" to retitle it, and/or "widgets" ` +
        '(with optional "layout") to reconcile its widgets.'
    )

  const views = metaRows(await doc.fetchTable('_grist_Views'))
  const view = views.find((v) => v.id === op.viewRef)
  if (!view)
    throw new Error(
      `set_page: page ${op.viewRef} does not exist. Pages in this document: ` +
        `${views.map((p) => `${p.id} ("${String(p.name)}")`).join(', ') || '(none)'}.`
    )
  const rename: UserAction[] =
    op.name !== undefined && op.name !== String(view.name)
      ? [['UpdateRecord', '_grist_Views', op.viewRef, { name: op.name }]]
      : []

  const live = metaRows(await doc.fetchTable('_grist_Views_section')).filter(
    (s) => s.parentId === op.viewRef
  )
  if (op.widgets)
    return reconcileWidgets({ ...op, widgets: op.widgets }, view, live, doc, apply, rename)

  if (rename.length > 0) await apply(rename)
  return {
    resolvedViewRef: op.viewRef,
    resolvedSectionRefs: live.map((s) => s.id).sort((a, b) => a - b),
    changed: { created: 0, updated: 0, removed: 0 }
  }
}

export async function executePagesOp(
  op: PagesOperation,
  doc: DocHandle,
  apply: ApplyRecorder
): Promise<PagesOpResult> {
  switch (op.op) {
    case 'create_page':
      return createPage(op, doc, apply)

    case 'set_page':
      return setPage(op, doc, apply)

    // One BulkRemoveRecord: the engine's @override_action cascades the tabBar
    // item, every view section + its fields, and the _grist_Pages entry as ONE
    // action. The underlying DATA tables are untouched.
    case 'remove_page':
      await apply([['BulkRemoveRecord', '_grist_Views', [op.viewRef]]])
      return {}
  }
}
