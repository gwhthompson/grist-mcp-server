/**
 * Pages ops — the three view-layer operations of grist_apply_spec: create_page,
 * set_page, remove_page. Unlike the compile.ts ops these are read/apply-INTERLEAVED
 * orchestrations (create_page threads engine retValues across its applies; set_page
 * reconciles a desired widget set against the page's LIVE sections), so they
 * execute against an open DocHandle instead of compiling to static tuples.
 *
 * Contract with the orchestrator (tools/apply-spec.ts):
 * - `doc` is the trunk DocHandle on the session socket (inside the undo bundle).
 * - Every engine write goes through `apply`, NEVER doc.applyUserActions directly:
 *   the orchestrator's recorder accumulates {actionNum, actionHash} per apply,
 *   which is what makes pages writes part of the one undoToken and of
 *   compensating rollback.
 * - `doc.meta` is the openDoc-time snapshot. Everything here reads fresh via
 *   `doc.fetchTable`, because the current spec may have changed any of it.
 *
 * Wire facts that shape the code (.claude/research/pages-phase-a-probes.md, and
 * the 2026-09-02 probe on 1.7.17 for everything past links):
 * - P-P1: `parentKey` is mutable on a live section — a type change is in place.
 * - P-P2: removing a section leaves `layoutSpec` STALE, so every removal rewrites it.
 * - Removing a section resets a dangling `linkSrcSectionRef` to 0 (no manual cleanup).
 * - The engine accepts any link fields; the CLIENT decides what filters. Four shapes
 *   are proven to filter: same table (0,0 — cursor follows the record), a Ref/RefList
 *   in the target table (0, colRef), a Ref in the SOURCE table (colRef, 0 — the
 *   referenced record), and a summary source (0,0 — the rows of the selected group).
 * - CreateViewSection with groupbyColRefs mints (or reuses) the summary table
 *   `<Source>_summary_<Col>_<Col>` (ids sorted, a taken name suffixed) with group/count and a
 *   SUM per numeric column; the retValue's tableRef is the SOURCE table, the section's is the summary.
 * - A new section gets fields for every visible column (a chart: the first two, a
 *   form: nine). Fields are `_grist_Views_section_field` rows ordered by parentPos;
 *   sort is `sortColRefs` (JSON of signed colRefs, ":flag" suffixed as strings);
 *   filters are `_grist_Filters` rows; chart config is `chartType` + `options` JSON;
 *   a custom widget is `options.customView` (a JSON string inside the JSON).
 * - Page order is `_grist_Pages.pagePos`, a float — a page moves by taking a value
 *   between its new neighbours.
 */

import { isDeepStrictEqual } from 'node:util'
import { baseType, isoToEpochSeconds, STORED_KINDS } from '../compile.js'
import {
  type ApplyResult,
  type CellValue,
  type DocHandle,
  type MetaRow,
  metaRows,
  type UserAction
} from '../ws.js'

/**
 * One row of a page layout: a full-width widget, or 2+ side-by-side columns.
 * `size` / `sizes` are relative weights, not pixels; stored multiplied by 100 as Grist's BoxSpec `size`.
 */
export type LayoutRow = { widget: number; size?: number } | { columns: number[]; sizes?: number[] }

export type WidgetType = 'grid' | 'card' | 'card_list' | 'form' | 'chart' | 'custom'
export type ChartType = 'bar' | 'pie' | 'donut' | 'area' | 'line' | 'scatter' | 'kaplan_meier'

/** A relative date bound as Grist stores it: periods applied in turn to today (RelativeDates.ts). */
interface RelativeDatePeriod {
  quantity: number
  unit: 'day' | 'week' | 'month' | 'year'
  endOf?: boolean
}

/** One widget filter: included values, excluded values, or a min/max range. */
export interface WidgetFilter {
  colId: string
  included?: unknown[]
  excluded?: unknown[]
  min?: number | string | RelativeDatePeriod[]
  max?: number | string | RelativeDatePeriod[]
  pinned?: boolean
}

/** The widget shape create_page and set_page share. */
export interface PageWidget {
  /** The data table shown — the SOURCE table when `groupBy` is set. */
  tableId: string
  widgetType?: WidgetType
  title?: string
  /** 0-based index into this op's `widgets` of the widget to link to; null unlinks. */
  linkTo?: number | null
  /** colId of the Ref/RefList column carrying the link — needed only when several qualify. */
  linkVia?: string
  /** Summary widget: group `tableId` by these columns. */
  groupBy?: string[]
  /** The columns shown, in order (complete). */
  columns?: string[]
  /** Sort spec: "-Col", "Col:flag". Complete; [] clears. */
  sort?: string[]
  /** Complete filter list; [] clears. */
  filters?: WidgetFilter[]
  chart?: { type: ChartType; options?: Record<string, unknown> }
  custom?: { url: string; access?: 'none' | 'read table' | 'full' }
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
      /** 0-based position in the page list. */
      position?: number
    }
  | {
      op: 'set_page'
      viewRef: number
      /** Omitted fields are left alone; `widgets` is the COMPLETE desired set when present. */
      name?: string
      widgets?: DeclaredWidget[]
      /** Leaves are 0-based indexes into `widgets`; requires `widgets`. */
      layout?: LayoutRow[]
      position?: number
    }
  | { op: 'remove_page'; viewRef: number }

export interface PagesOpResult {
  /** create_page: the minted _grist_Views rowId. set_page: the page it reconciled. */
  resolvedViewRef?: number
  /** The page's final sectionRefs, in the op's `widgets` order (minted and matched alike). */
  resolvedSectionRefs?: number[]
  /** Parallel to resolvedSectionRefs: the table each widget shows (a summary widget's minted id). */
  resolvedWidgetTables?: string[]
  /** set_page only: what the reconcile actually did, counted from the diff. */
  changed?: { created: number; updated: number; removed: number }
  /** set_page only: the page had another name before. */
  renamed?: boolean
  /** The custom widgets this op set or changed, each with the access it now has. */
  customWidgets?: Array<{ url: string; access: string }>
}

/** The orchestrator's recording applier: one applyUserActions + one undo entry. */
export type ApplyRecorder = (actions: UserAction[]) => Promise<ApplyResult>

/** User-facing widget type → engine `parentKey` (the _grist_Views_section discriminator). */
const WIDGET_PARENT_KEY: Record<WidgetType, string> = {
  grid: 'record',
  card: 'single',
  card_list: 'detail',
  form: 'form',
  chart: 'chart',
  custom: 'custom'
}

/**
 * Grist's box-tree wire spec (`_grist_Views.layoutSpec`): a leaf is one section,
 * a container holds child boxes, orientation ALTERNATES with depth (root
 * vertical), and `size` weights a box against its siblings.
 */
interface BoxSpec {
  leaf?: number
  size?: number
  children?: BoxSpec[]
  collapsed?: BoxSpec[]
}

/** What a widget shows, told apart without the summary table's own name, which Grist can suffix. */
function shown({ tableId, groupBy }: Pick<PageWidget, 'tableId' | 'groupBy'>): string {
  return groupBy ? `${tableId} grouped by [${[...groupBy].sort().join(', ')}]` : tableId
}

/** What a stored section shows, as set_page declares it: a summary is its source table and groupBy. */
export function declaredTable(
  section: MetaRow,
  tables: readonly MetaRow[],
  columns: readonly MetaRow[]
): Pick<PageWidget, 'tableId' | 'groupBy'> {
  const table = tables.find((t) => t.id === section.tableRef)
  const source = tables.find((t) => t.id === table?.summarySourceTable)
  if (!source) return { tableId: String(table?.tableId ?? '') }
  const groupBy = columns
    .filter((c) => c.parentId === table?.id && c.summarySourceCol)
    .map((c) => String(c.colId))
  return { tableId: String(source.tableId ?? ''), groupBy }
}

const UNSIZED_BOX_WEIGHT = 100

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
  const box = (slot: number, size: number | undefined): BoxSpec => ({
    leaf: resolve(slot),
    ...(size === undefined ? {} : { size: size * UNSIZED_BOX_WEIGHT })
  })
  return {
    children: rows.map((r) =>
      'widget' in r
        ? box(r.widget, r.size)
        : { children: r.columns.map((w, i) => box(w, r.sizes?.[i])) }
    )
  }
}

/** Layout leaves are 0-based widget indexes; every widget placed exactly once, sizes aligned and above 0. */
function assertWidgetLayout(opName: string, rows: LayoutRow[], widgetCount: number): void {
  for (const [i, row] of rows.entries()) {
    const unusable = ('widget' in row ? [row.size ?? 1] : (row.sizes ?? [])).find((s) => s <= 0)
    if (unusable !== undefined)
      throw new Error(
        `${opName} layout row ${i} has a size of ${unusable}, but a size is a share of the page and ` +
          'must be above 0. Give a number such as 0.5, 1 or 2, or omit "size" or "sizes" for equal shares.'
      )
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

/** Every widget's own consistency: the type-specific blocks match the type, groupBy columns exist. */
function assertWidgetShape(opName: string, index: number, w: PageWidget): void {
  const type = w.widgetType
  if (w.chart && type !== undefined && type !== 'chart')
    throw new Error(
      `${opName}: widget ${index} sets "chart" but widgetType is "${type}". Set widgetType:"chart" (or drop "chart").`
    )
  if (w.custom && type !== undefined && type !== 'custom')
    throw new Error(
      `${opName}: widget ${index} sets "custom" but widgetType is "${type}". Set widgetType:"custom" (or drop "custom").`
    )
  if (type === 'custom' && !w.custom && w.linkTo === undefined)
    throw new Error(
      `${opName}: widget ${index} is a custom widget with no "custom" block. Give it {custom:{url:"https://…", access?}}.`
    )
}

// ─────────────────────────────────────────────────────────────────────────────
// Cursor links — one widget following another's selected row
// ─────────────────────────────────────────────────────────────────────────────

/** A resolved `linkTo`: the source widget and the two column refs the section fields take. */
interface LinkTarget {
  /** Index into the op's `widgets` of the source widget. */
  source: number
  /** `linkSrcColRef`: a Ref in the SOURCE table pointing at this widget's table, else 0. */
  srcColRef: number
  /** `linkTargetColRef`: a Ref/RefList in THIS widget's table pointing at the source's, else 0. */
  targetColRef: number
}

/** Cleared link fields — the engine reads linkSrcSectionRef 0 as "not linked". */
const NO_LINK = { linkSrcSectionRef: 0, linkSrcColRef: 0, linkTargetColRef: 0 } as const

const REF_TYPE_RE = /^(?:Ref|RefList):(.+)$/

const colIds = (rows: MetaRow[]): string => rows.map((c) => String(c.colId)).join(', ')

/** Reference columns of `tableRef` pointing at `targetTableId` (Ref and RefList alike). */
function refsTo(
  columns: MetaRow[],
  tableRef: number | undefined,
  targetTableId: string
): MetaRow[] {
  return columns.filter(
    (c) => c.parentId === tableRef && REF_TYPE_RE.exec(String(c.type))?.[1] === targetTableId
  )
}

/**
 * The link fields `widget` needs to follow `source`, from the two tables' shapes: a summary
 * source selects its group's rows; the same table follows the record; a Ref in either table
 * carries the link, `linkVia` choosing when several could. grist_get_schema calls it too, to
 * report as a pair only a stored link that the pair resolves back to.
 */
export function resolveLink(
  opName: string,
  index: number,
  widget: PageWidget,
  source: PageWidget,
  tables: MetaRow[],
  columns: MetaRow[]
): Omit<LinkTarget, 'source'> {
  if (widget.groupBy)
    throw new Error(
      `${opName}: widget ${index} groups ${widget.tableId} and sets linkTo. A groupBy widget can be linked ` +
        'FROM (its selected group filters other widgets) but not linked TO — drop linkTo here, or link the other way.'
    )
  if (source.groupBy) {
    if (widget.tableId !== source.tableId)
      throw new Error(
        `${opName}: widget ${index} links to widget ${widget.linkTo}, a groupBy widget on ${source.tableId}, ` +
          `but shows ${widget.tableId}. A summary widget filters widgets on its OWN source table.`
      )
    return { srcColRef: 0, targetColRef: 0 }
  }

  const table = (id: string) => tables.find((t) => t.tableId === id)
  const summarised = table(source.tableId)?.summarySourceTable
  // A summary named by its own table id selects its group's rows too.
  if (widget.linkVia === undefined && summarised === table(widget.tableId)?.id)
    return { srcColRef: 0, targetColRef: 0 }
  const inTarget = refsTo(columns, table(widget.tableId)?.id, source.tableId)
  const inSource = refsTo(columns, table(source.tableId)?.id, widget.tableId)
  const listing =
    `Columns in ${widget.tableId} referencing ${source.tableId}: ${colIds(inTarget) || '(none)'}; ` +
    `in ${source.tableId} referencing ${widget.tableId}: ${colIds(inSource) || '(none)'}.`

  if (widget.linkVia !== undefined) {
    const viaTarget = inTarget.find((c) => c.colId === widget.linkVia)
    if (viaTarget) return { srcColRef: 0, targetColRef: viaTarget.id }
    const viaSource = inSource.find((c) => c.colId === widget.linkVia)
    if (viaSource) return { srcColRef: viaSource.id, targetColRef: 0 }
    throw new Error(
      `${opName}: widget ${index} sets linkVia "${widget.linkVia}", but ${widget.tableId}.${widget.linkVia} is not a ` +
        `Ref:${source.tableId} column (nor is ${source.tableId}.${widget.linkVia} a Ref:${widget.tableId} column). ${listing}`
    )
  }
  // Same table: the cursor follows the selected record (the classic grid → detail card).
  if (widget.tableId === source.tableId) return { srcColRef: 0, targetColRef: 0 }
  return throughOneRef(opName, index, widget, source, inTarget, inSource, listing)
}

/**
 * The one reference column connecting the two tables, or the error for none / several. A
 * reference IN this widget's table wins (rows referencing the selection — the usual filter);
 * one in the source table is the fallback (the referenced record, a detail card).
 */
function throughOneRef(
  opName: string,
  index: number,
  widget: PageWidget,
  source: PageWidget,
  inTarget: MetaRow[],
  inSource: MetaRow[],
  listing: string
): Omit<LinkTarget, 'source'> {
  const [onlyTarget] = inTarget
  const [onlySource] = inSource
  if (inTarget.length === 1 && onlyTarget) return { srcColRef: 0, targetColRef: onlyTarget.id }
  if (inTarget.length === 0 && inSource.length === 1 && onlySource)
    return { srcColRef: onlySource.id, targetColRef: 0 }
  if (inTarget.length + inSource.length === 0)
    throw new Error(
      `${opName}: widget ${index} links to widget ${widget.linkTo} (${source.tableId}), but ${widget.tableId} ` +
        `has no Ref:${source.tableId} column to filter by, and ${source.tableId} has no Ref:${widget.tableId} ` +
        `column to follow either. Add one first (op:"add_column", tableId:"${widget.tableId}", ` +
        `column:{colId:"${source.tableId}", type:"Ref:${source.tableId}"}), or link to a widget whose table ` +
        `${widget.tableId} already references.`
    )
  const several = inTarget.length > 1 ? inTarget : inSource
  const where = inTarget.length > 1 ? widget.tableId : source.tableId
  throw new Error(
    `${opName}: widget ${index} could link to ${source.tableId} through ${several.length} different columns ` +
      `(${colIds(several)}) of ${where}. ${listing} Set linkVia to the one you mean, e.g. ` +
      `linkVia:"${several[0]?.colId}".`
  )
}

/** The live section each declared widget keeps, by its index; none for a widget being created. */
type KeptSections = ReadonlyMap<number, ExistingSection>

/** The link a kept widget has now, its source as an index into the op's widgets. */
function storedLink(kept: KeptSections, index: number): LinkTarget | undefined {
  const section = kept.get(index)
  const source = [...kept].find(([, s]) => s.sectionRef === section?.linkSrcSectionRef)?.[0]
  if (!section || source === undefined) return undefined
  return { source, srcColRef: section.linkSrcColRef, targetColRef: section.linkTargetColRef }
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
  columns: MetaRow[],
  kept: KeptSections = new Map()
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
      const stored = storedLink(kept, i)
      if (stored) assertLinkSource(opName, i, stored, widgets[stored.source] as PageWidget, kept)
      continue
    }
    if (w.linkTo === i)
      throw new Error(
        `${opName}: widget ${i} links to itself. linkTo is the index of a DIFFERENT widget in this op, whose ` +
          'selected row filters this one. To keep a link already stored, leave out linkTo and linkVia.'
      )
    const source = widgets[w.linkTo]
    if (!source)
      throw new Error(
        `${opName}: widget ${i} sets linkTo ${w.linkTo}, but there are only ${widgets.length} widget(s) ` +
          `(valid indexes 0–${widgets.length - 1}). linkTo is an index into this op’s "widgets", not a sectionRef.`
      )
    const target = { source: w.linkTo, ...resolveLink(opName, i, w, source, tables, columns) }
    assertLinkSource(opName, i, target, source, kept)
    plan.set(i, target)
  }
  assertNoLinkCycle(opName, plan, kept)
  return plan
}

/** The sources Grist's "Select by" never offers (LinkNode.ts isValidLink). One already stored stays. */
function assertLinkSource(
  opName: string,
  index: number,
  target: LinkTarget,
  source: PageWidget,
  kept: KeptSections
): void {
  const from = kept.get(target.source)
  const parentKey = source.widgetType ? WIDGET_PARENT_KEY[source.widgetType] : from?.parentKey
  const chart = parentKey === 'chart'
  if (!chart && !(parentKey === 'custom' && target.srcColRef !== 0)) return
  const to = kept.get(index)
  const unchanged =
    from?.parentKey === parentKey &&
    to?.linkSrcSectionRef === from.sectionRef &&
    to.linkSrcColRef === target.srcColRef &&
    to.linkTargetColRef === target.targetColRef
  if (unchanged) return
  throw new Error(
    `${opName}: widget ${index} links to widget ${target.source}, ` +
      (chart
        ? 'a chart. No row can be selected in a chart, so this widget would stay on the first one. '
        : 'a custom widget, through a reference column of its table, which Grist does not support. ') +
      'Link to a grid or card of the same table instead, or clear the link with linkTo:null.'
  )
}

/**
 * A widget that says nothing about linking keeps its stored link, so the walk follows those too,
 * but only a circle that holds a declared link is refused.
 */
function assertNoLinkCycle(
  opName: string,
  plan: Map<number, LinkTarget | null>,
  kept: KeptSections
): void {
  const sourceOf = (index: number): number | undefined =>
    (plan.has(index) ? plan.get(index) : storedLink(kept, index))?.source
  for (const [start, target] of plan) {
    const path = [start]
    for (let next = target?.source; next !== undefined; next = sourceOf(next)) {
      if (next === start)
        throw new Error(
          `${opName}: the linkTo chain ${path.join(' → ')} → ${next} is circular. A widget can only filter by ` +
            'a widget that is not itself (indirectly) filtered by it. To keep a circle already stored, leave out ' +
            'linkTo and linkVia on its widgets.'
        )
      if (path.includes(next)) break
      path.push(next)
    }
  }
}

/** The three `_grist_Views_section` fields one resolved link writes. */
function linkFields(
  target: LinkTarget | null,
  sectionRefs: readonly number[]
): Record<string, number> {
  if (target === null) return { ...NO_LINK }
  return {
    linkSrcSectionRef: sectionRefs[target.source] as number,
    linkSrcColRef: target.srcColRef,
    linkTargetColRef: target.targetColRef
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The set_page diff — pure, so the matching rules are testable without an engine
// ─────────────────────────────────────────────────────────────────────────────

/** One live widget on the page, as the diff sees it. */
export interface ExistingSection {
  sectionRef: number
  /** The source table of a summary, as a declared widget names it. */
  tableId: string
  groupBy?: string[]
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
          `Widgets on this page: ${existing.map((s) => `${s.sectionRef} (${shown(s)})`).join(', ') || '(none)'}.`
      )
    const owner = claimedBy.get(w.sectionRef)
    if (owner !== undefined)
      throw new Error(
        `set_page: widgets ${owner} and ${i} both name sectionRef ${w.sectionRef}. Each live widget can be ` +
          'claimed by one declared widget; drop the sectionRef from the one that should be new.'
      )
    if (shown(section) !== shown(w))
      throw new Error(
        `set_page: widget ${i} names sectionRef ${w.sectionRef}, which shows ${shown(section)}, not ` +
          `${shown(w)}. A widget's table cannot be changed in place: drop the sectionRef to replace the ` +
          'widget, or correct the tableId or groupBy.'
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
  for (const { w, i } of anonymous) sameTable.set(shown(w), [...(sameTable.get(shown(w)) ?? []), i])
  for (const [table, indexes] of sameTable) {
    if (indexes.length > 1 && free.some((s) => shown(s) === table))
      throw new Error(
        `set_page: widgets ${indexes.join(' and ')} all show ${table} with no sectionRef, and page ${viewRef} ` +
          `already has a widget that shows it, so which one they reconcile against is ambiguous. Give each the ` +
          'sectionRef it means (grist_get_schema with includePages lists them), leaving sectionRef off only ' +
          'the genuinely new ones.'
      )
  }

  const taken = new Set<number>()
  for (const { w, i } of anonymous) {
    const hit = free.find((s) => shown(s) === shown(w) && !taken.has(s.sectionRef))
    if (!hit) continue
    taken.add(hit.sectionRef)
    matched[i] = hit
  }
}

/**
 * Reconcile a declared widget set against a page's live sections. Matching is by explicit
 * sectionRef first, then by shown table in declaration order; whatever no widget claims is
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
 * spec never mentioned, so no widget is left off the page. Collapsed widgets stay collapsed
 * unless nothing else would show, a state Grist's own menu never allows.
 */
function preserveLayout(currentSpec: string, keep: readonly number[]): BoxSpec {
  const wanted = new Set(keep)
  const placed = new Set<number>()
  let root: BoxSpec | null = null
  let collapsed: BoxSpec[] = []
  try {
    const parsed = JSON.parse(currentSpec) as BoxSpec | null
    if (parsed !== null && typeof parsed === 'object') {
      root = pruneBox(parsed, wanted, placed)
      collapsed = (parsed.collapsed ?? []).filter((box) => pruneBox(box, wanted, placed))
    }
  } catch {
    // layoutSpec is client-owned free-form JSON; an unreadable one just means a fresh stack
  }
  const rows = root?.leaf === undefined ? (root?.children ?? []) : [{ leaf: root.leaf }]
  const children = [...rows, ...keep.filter((ref) => !placed.has(ref)).map((leaf) => ({ leaf }))]
  return children.length > 0 ? { children, collapsed } : { children: collapsed }
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-widget configuration — columns, sort, filters, chart, custom
// ─────────────────────────────────────────────────────────────────────────────

/** The live meta a config pass reads, fresh, AFTER the sections it configures exist. */
interface LiveMeta {
  tables: MetaRow[]
  columns: MetaRow[]
  sections: MetaRow[]
  fields: MetaRow[]
  filters: MetaRow[]
  pages: MetaRow[]
}

async function readLive(doc: DocHandle): Promise<LiveMeta> {
  const [tables, columns, sections, fields, filters, pages] = await Promise.all([
    doc.fetchTable('_grist_Tables'),
    doc.fetchTable('_grist_Tables_column'),
    doc.fetchTable('_grist_Views_section'),
    doc.fetchTable('_grist_Views_section_field'),
    doc.fetchTable('_grist_Filters'),
    doc.fetchTable('_grist_Pages')
  ])
  return {
    tables: metaRows(tables),
    columns: metaRows(columns),
    sections: metaRows(sections),
    fields: metaRows(fields),
    filters: metaRows(filters),
    pages: metaRows(pages)
  }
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

/** colId → column row of the table a section shows, with an error that names the real columns. */
function sectionColumn(
  opName: string,
  index: number,
  live: LiveMeta,
  section: MetaRow,
  colId: string,
  what: string
): MetaRow {
  const own = live.columns.filter((c) => c.parentId === section.tableRef)
  const hit = own.find((c) => c.colId === colId)
  if (hit) return hit
  const tableId = live.tables.find((t) => t.id === section.tableRef)?.tableId
  throw new Error(
    `${opName}: widget ${index} ${what} names "${colId}", which is not a column of ${String(tableId)}. ` +
      `Columns: ${own
        .map((c) => String(c.colId))
        .filter((c) => c !== 'manualSort' && !c.startsWith('gristHelper_'))
        .join(', ')}.`
  )
}

/** Fields the widget shows, in `columns` order — removes, adds and re-positions only what differs. */
function fieldActions(
  opName: string,
  index: number,
  widget: PageWidget,
  section: MetaRow,
  live: LiveMeta
): UserAction[] {
  if (!widget.columns) return []
  const wanted = widget.columns.map(
    (colId) => sectionColumn(opName, index, live, section, colId, '"columns"').id
  )
  if (new Set(wanted).size !== wanted.length)
    throw new Error(`${opName}: widget ${index} lists a column twice in "columns".`)
  const current = live.fields
    .filter((f) => f.parentId === section.id)
    .sort((a, b) => Number(a.parentPos) - Number(b.parentPos))
  const currentOrder = current.map((f) => Number(f.colRef))
  if (currentOrder.length === wanted.length && currentOrder.every((c, i) => c === wanted[i]))
    return []
  const parentKey = widget.widgetType ? WIDGET_PARENT_KEY[widget.widgetType] : section.parentKey
  if (parentKey === 'form' && parseJson(section.layoutSpec).type === 'Layout')
    throw new Error(
      `${opName}: widget ${index} is a form whose layout is saved in Grist, and its questions come from ` +
        'that layout, not from "columns". Change its questions in Grist, or leave "columns" out.'
    )

  const actions: UserAction[] = []
  const gone = current.filter((f) => !wanted.includes(Number(f.colRef))).map((f) => f.id)
  if (gone.length > 0) actions.push(['BulkRemoveRecord', '_grist_Views_section_field', gone])
  // parentPos is a PositionNumber, not an index: the engine bisects the requested value into the
  // DOC-WIDE sorted positions of every field and stores a value between the neighbours it finds,
  // so a value only lands where it says when it is above everything stored. Every field is
  // therefore re-placed above the document's highest position, one action per field in
  // `columns` order — each appends to the end as the engine sees it at that moment.
  const base = Math.max(0, ...live.fields.map((f) => Number(f.parentPos))) + 1
  const byCol = new Map(current.map((f) => [Number(f.colRef), f.id]))
  for (const [pos, colRef] of wanted.entries()) {
    const fieldId = byCol.get(colRef)
    actions.push(
      fieldId === undefined
        ? [
            'AddRecord',
            '_grist_Views_section_field',
            null,
            { parentId: section.id, colRef, parentPos: base + pos }
          ]
        : ['UpdateRecord', '_grist_Views_section_field', fieldId, { parentPos: base + pos }]
    )
  }
  return actions
}

const SORT_FLAGS = new Set(['emptyLast', 'naturalSort', 'orderByChoice'])
const SORT_FLAG_SEPARATOR = /[:;]/

/** `["-Amount", "Name:emptyLast;naturalSort"]` → Grist's `sortColRefs` JSON (`[-5, "3:emptyLast;naturalSort"]`). */
function sortSpec(
  opName: string,
  index: number,
  sort: readonly string[],
  section: MetaRow,
  live: LiveMeta
): string {
  const entries = sort.map((item) => {
    const [head, ...flags] = item.split(SORT_FLAG_SEPARATOR)
    const descending = head?.startsWith('-') ?? false
    const colId = descending ? (head as string).slice(1) : (head ?? '')
    for (const flag of flags)
      if (!SORT_FLAGS.has(flag))
        throw new Error(
          `${opName}: widget ${index} sort entry "${item}" has unknown flag "${flag}". ` +
            'Flags are emptyLast, naturalSort and orderByChoice, e.g. "Name:naturalSort".'
        )
    const colRef = sectionColumn(opName, index, live, section, colId, '"sort"').id
    const signed = descending ? -colRef : colRef
    return flags.length > 0 ? `${signed}:${flags.join(';')}` : signed
  })
  return JSON.stringify(entries)
}

type FilterCondition = Omit<WidgetFilter, 'colId' | 'pinned'>

const DATE_TYPES = new Set(['Date', 'DateTime'])

/** A date as ISO only when that converts back to the stored number, so a filter given back is the one stored. */
function naturalFilterValue(value: unknown, base: string): unknown {
  if (typeof value !== 'number' || !DATE_TYPES.has(base)) return value
  const date = new Date(value * 1000)
  if (Number.isNaN(date.getTime())) return value
  const iso = date.toISOString().slice(0, base === 'Date' ? 10 : undefined)
  return isoToEpochSeconds(iso) === value ? iso : value
}

/** A stored filter in the form set_page declares it, which grist_get_schema reports. */
export function naturalFilter(stored: unknown, colType: string): Record<string, unknown> {
  const spec = parseJson(stored)
  const natural = (value: unknown) => naturalFilterValue(value, baseType(colType))
  return {
    ...(Array.isArray(spec.included) ? { included: spec.included.map(natural) } : {}),
    ...(Array.isArray(spec.excluded) ? { excluded: spec.excluded.map(natural) } : {}),
    ...(spec.min == null ? {} : { min: natural(spec.min) }),
    ...(spec.max == null ? {} : { max: natural(spec.max) })
  }
}

type StoredKind = (typeof STORED_KINDS)[string]

const LISTED_ROW_ID: StoredKind = {
  stores: 'row ids',
  accepts: (value) => value === null || (Number.isInteger(value) && Number(value) >= 1),
  fix: "the referenced row's numeric row id, never the text it shows, or by null for empty cells"
}

/** What one filter value must be, by column type: a list cell is matched item by item. */
const FILTER_KINDS: Readonly<Record<string, StoredKind | undefined>> = {
  ...STORED_KINDS,
  ChoiceList: STORED_KINDS.Text,
  RefList: LISTED_ROW_ID,
  Attachments: LISTED_ROW_ID
}

function storedFilterValue(label: string, base: string, value: unknown): unknown {
  if (Array.isArray(value))
    throw new Error(
      `${label} received the list ${JSON.stringify(value)} as one value, which matches no cell. Give ` +
        'each item as a value of its own.'
    )
  const kind = FILTER_KINDS[base]
  if (kind && !kind.accepts(value))
    throw new Error(
      `${label} (${base}) received ${JSON.stringify(value)}, but the column stores ${kind.stores}, so ` +
        'it would match no cell, or only a formula error or a text that Grist could not read as this type. ' +
        `Filter it by ${kind.fix}.`
    )
  return DATE_TYPES.has(base) && typeof value === 'string' ? isoToEpochSeconds(value) : value
}

function storedFilterBound(label: string, base: string, bound: WidgetFilter['min']): unknown {
  if (bound === undefined || typeof bound === 'number') return bound
  if (!DATE_TYPES.has(base))
    throw new Error(
      `${label} (${base}) received ${JSON.stringify(bound)} as min or max. Give a number: only a Date ` +
        'or DateTime column takes a date.'
    )
  if (Array.isArray(bound)) return bound
  const seconds = isoToEpochSeconds(bound)
  if (seconds === null)
    throw new Error(
      `${label} (${base}) received the string ${JSON.stringify(bound)}, which is not an ISO date. Use ` +
        'an ISO date like "2026-01-31" or epoch seconds.'
    )
  return seconds
}

/** A new filter as Grist stores it, refusing what Grist would save and then ignore or match nothing by. */
function storedFilter(label: string, base: string, condition: FilterCondition): string {
  const { included, excluded, min, max } = condition
  const values = included ?? excluded
  const ranged = min !== undefined || max !== undefined
  if (!values && !ranged)
    throw new Error(`${label} sets no condition. Give included, excluded, min and/or max.`)
  if (included && excluded) throw new Error(`${label} sets both included and excluded: pick one.`)
  if (values && ranged)
    throw new Error(
      `${label} sets a range beside included or excluded, and Grist would use only the range: pick one.`
    )
  if (ranged && !DATE_TYPES.has(base) && base !== 'Numeric' && base !== 'Int')
    throw new Error(
      `${label} (${base}) sets min or max, which Grist ignores on any column that is not Numeric, Int, ` +
        'Date or DateTime. List the values in included or excluded instead.'
    )
  const [listed, empty] = base === 'ChoiceList' ? ['', null] : [null, '']
  if (
    ['Text', 'Choice', 'ChoiceList'].includes(base) &&
    values?.includes(listed) &&
    !values.includes(empty)
  )
    throw new Error(
      `${label} (${base}) lists ${JSON.stringify(listed)} without ${JSON.stringify(empty)}, which an ` +
        'empty cell of this type normally holds. List both, ["", null], for every empty cell.'
    )
  const list = (given: unknown[]) => given.map((value) => storedFilterValue(label, base, value))
  return JSON.stringify({
    ...(included ? { included: list(included) } : {}),
    ...(excluded ? { excluded: list(excluded) } : {}),
    min: storedFilterBound(label, base, min),
    max: storedFilterBound(label, base, max)
  })
}

/**
 * The `_grist_Filters` rows a widget wants, as {colRef, filter JSON, pinned}. A filter given back
 * as grist_get_schema reads it keeps its stored JSON, whatever an older document holds.
 */
function filterRows(
  opName: string,
  index: number,
  filters: readonly WidgetFilter[],
  section: MetaRow,
  live: LiveMeta
): Array<{ colRef: number; filter: string; pinned: boolean }> {
  const stored = live.filters.filter((f) => f.viewSectionRef === section.id)
  return filters.map(({ colId, pinned = true, ...condition }) => {
    const column = sectionColumn(opName, index, live, section, colId, '"filters"')
    const type = String(column.type)
    const same = stored.findIndex(
      (f) => f.colRef === column.id && isDeepStrictEqual(naturalFilter(f.filter, type), condition)
    )
    const [kept] = same === -1 ? [] : stored.splice(same, 1)
    if (kept) return { colRef: column.id, filter: String(kept.filter), pinned }
    const label = `${opName}: widget ${index} filter on "${colId}"`
    if (filters.filter((f) => f.colId === colId).length > 1)
      throw new Error(
        `${label} is one of several on that column, and Grist would use only the last. Give one filter ` +
          'per column.'
      )
    return { colRef: column.id, filter: storedFilter(label, baseType(type), condition), pinned }
  })
}

/** Replace the section's filters when the declared set differs from what is stored. */
function filterActions(
  opName: string,
  index: number,
  widget: PageWidget,
  section: MetaRow,
  live: LiveMeta
): UserAction[] {
  if (!widget.filters) return []
  const wanted = filterRows(opName, index, widget.filters, section, live)
  const existing = live.filters.filter((f) => f.viewSectionRef === section.id)
  const key = (f: Record<string, unknown>) =>
    `${Number(f.colRef)}|${String(f.filter)}|${Boolean(f.pinned)}`
  const same =
    existing.length === wanted.length &&
    existing.map(key).sort().join('\n') === wanted.map(key).sort().join('\n')
  if (same) return []
  const actions: UserAction[] = []
  if (existing.length > 0)
    actions.push(['BulkRemoveRecord', '_grist_Filters', existing.map((f) => f.id)])
  for (const f of wanted)
    actions.push(['AddRecord', '_grist_Filters', null, { viewSectionRef: section.id, ...f }])
  return actions
}

/**
 * The same URL changes only access. A new URL resets a configured widget, access included, as the
 * Grist UI does (CustomWidgetGallery.ts `_saveCustomUrlWidget`): Grist prefers widgetId over url.
 */
function customView(custom: NonNullable<PageWidget['custom']>, stored: unknown): unknown {
  const view = parseJson(stored)
  if (custom.url === String(view.url ?? '')) {
    const { access } = custom
    return access === undefined || access === (view.access || 'none')
      ? stored
      : JSON.stringify({ ...view, access })
  }
  return JSON.stringify({
    ...view,
    mode: 'url',
    url: custom.url,
    access: custom.access ?? 'none',
    widgetId: null,
    widgetDef: null,
    pluginId: '',
    widgetOptions: null,
    columnsMapping: null,
    renderAfterReady: false
  })
}

/** The custom widgets a declared set changes, read against the sections as they stand before the writes. */
function customWidgets(
  widgets: readonly PageWidget[],
  sectionRefs: readonly number[],
  live: LiveMeta
): Array<{ url: string; access: string }> {
  return widgets.flatMap(({ custom }, i) => {
    const section = live.sections.find((s) => s.id === sectionRefs[i])
    if (!custom || !section) return []
    const stored = parseJson(section.options).customView
    const next = customView(custom, stored)
    if (next === stored && section.parentKey === 'custom') return []
    return [{ url: custom.url, access: String(parseJson(next).access || 'none') }]
  })
}

/** chartType, chart options and custom widget config — all on the section row, options merged. */
function sectionOptionChanges(widget: PageWidget, section: MetaRow): Record<string, CellValue> {
  const changes: Record<string, CellValue> = {}
  if (widget.chart && widget.chart.type !== String(section.chartType || 'bar'))
    changes.chartType = widget.chart.type
  const current = parseJson(section.options)
  const next = { ...current }
  if (widget.chart?.options) Object.assign(next, widget.chart.options)
  if (widget.custom) next.customView = customView(widget.custom, current.customView)
  if (JSON.stringify(next) !== JSON.stringify(current)) changes.options = JSON.stringify(next)
  return changes
}

/** Everything a widget's config blocks want written, given the section as it now stands. */
function configActions(
  opName: string,
  index: number,
  widget: PageWidget,
  sectionRef: number,
  live: LiveMeta
): UserAction[] {
  const section = live.sections.find((s) => s.id === sectionRef)
  if (!section)
    throw new Error(`${opName}: section ${sectionRef} vanished while configuring widget ${index}.`)
  const actions = [
    ...fieldActions(opName, index, widget, section, live),
    ...filterActions(opName, index, widget, section, live)
  ]
  const changes = sectionOptionChanges(widget, section)
  if (widget.sort) {
    const spec = sortSpec(opName, index, widget.sort, section, live)
    if (
      spec !== String(section.sortColRefs ?? '') &&
      !(widget.sort.length === 0 && !section.sortColRefs)
    )
      changes.sortColRefs = spec
  }
  if (Object.keys(changes).length > 0)
    actions.push(['UpdateRecord', '_grist_Views_section', sectionRef, changes])
  return actions
}

/** Each page's parent page, as Grist reads the tree from order and indentation (TreeModel.ts fixIndents). */
function pageParents(ordered: readonly MetaRow[]): Map<number, number | undefined> {
  const path: number[] = []
  return new Map(
    ordered.map(({ id, indentation }) => {
      path.length = Math.min(path.length, Number(indentation))
      const parent = path.at(-1)
      path.push(id)
      return [id, parent]
    })
  )
}

/** Move a page to a 0-based position: a pagePos between its new neighbours (float PositionNumber). */
function positionAction(
  opName: string,
  viewRef: number,
  position: number,
  pages: MetaRow[]
): UserAction[] {
  const ordered = [...pages].sort((a, b) => Number(a.pagePos) - Number(b.pagePos))
  const self = ordered.find((p) => p.viewRef === viewRef)
  if (!self) throw new Error(`${opName}: page ${viewRef} has no _grist_Pages entry to position.`)
  const others = ordered.filter((p) => p.id !== self.id)
  if (position < 0 || position > others.length)
    throw new Error(
      `${opName}: position ${position} is out of range — the document has ${ordered.length} page(s), so valid ` +
        `positions are 0–${others.length}.`
    )
  if (ordered.indexOf(self) === position) return []
  const parents = pageParents(ordered)
  const moved = pageParents([...others.slice(0, position), self, ...others.slice(position)])
  if (ordered.some(({ id }) => moved.get(id) !== parents.get(id)))
    throw new Error(
      `${opName}: with the page at position ${position}, a page would become a subpage of another page or ` +
        'stop being one, because pages are nested there. Arrange nested pages in Grist, or leave ' +
        '"position" out.'
    )
  const before = others[position - 1]
  const after = others[position]
  const pagePos =
    before === undefined
      ? Number(after?.pagePos ?? 0) - 1
      : after === undefined
        ? Number(before.pagePos) + 1
        : (Number(before.pagePos) + Number(after.pagePos)) / 2
  return [['UpdateRecord', '_grist_Pages', self.id, { pagePos }]]
}

// ─────────────────────────────────────────────────────────────────────────────
// Execution
// ─────────────────────────────────────────────────────────────────────────────

/** `CreateViewSection <tableRef> <viewRef> <parentKey> <groupbyColRefs> <tableId>`. */
function sectionAction(
  widget: PageWidget,
  viewRef: number,
  tableRef: number,
  groupBy: number[] | null
): UserAction {
  return [
    'CreateViewSection',
    tableRef,
    viewRef,
    WIDGET_PARENT_KEY[widget.widgetType ?? 'grid'],
    groupBy,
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

/** The groupby colRefs of a NEW summary widget, resolved in its SOURCE table; null for a plain widget. */
function groupByRefs(
  opName: string,
  index: number,
  widget: PageWidget,
  tableRef: number,
  tables: MetaRow[],
  columns: MetaRow[]
): number[] | null {
  if (!widget.groupBy) return null
  const summarised = declaredTable({ id: 0, tableRef }, tables, columns)
  if (summarised.groupBy)
    throw new Error(
      `${opName}: widget ${index} groups ${widget.tableId}, which is itself a summary table. Grist removes a ` +
        'summary table with the last widget that shows it, and a summary made from it goes too. Name its ' +
        `source table instead, tableId:"${summarised.tableId}", and group by that table's own columns.`
    )
  const own = columns.filter((c) => c.parentId === tableRef)
  return widget.groupBy.map((colId) => {
    const hit = own.find((c) => c.colId === colId)
    if (!hit)
      throw new Error(
        `${opName}: widget ${index} groups ${widget.tableId} by "${colId}", which is not one of its columns: ` +
          `${own
            .map((c) => String(c.colId))
            .filter((c) => c !== 'manualSort' && !c.startsWith('gristHelper_'))
            .join(', ')}.`
      )
    if (colId.toLowerCase() === 'group')
      throw new Error(
        `${opName}: widget ${index} groups ${widget.tableId} by "${colId}", but every summary table has a ` +
          'column "group" of its own, so the summary would have no rows. Rename the column first, with ' +
          'op:"rename_column".'
      )
    if (hit.type === 'Attachments')
      throw new Error(
        `${opName}: widget ${index} groups ${widget.tableId} by "${colId}", an Attachments column. Grist ` +
          'cannot group by one, and the attempt would make it fail every later write to the document. ' +
          'Group by another column.'
      )
    return hit.id
  })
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

/** The table each section shows, by its live tableRef — a summary widget's minted id included. */
function shownTables(live: LiveMeta, sectionRefs: readonly number[]): string[] {
  return sectionRefs.map((ref) => {
    const section = live.sections.find((s) => s.id === ref)
    return String(live.tables.find((t) => t.id === section?.tableRef)?.tableId ?? '')
  })
}

/**
 * Four applies at most: #1 mints the page (view_ref 0) + its first section, #2 adds the
 * remaining sections to the now-known viewRef, then a fresh read (the summary tables and
 * default fields now exist), and #3 sets name, titles, links, per-widget config, layout and
 * position. A fresh section is NOT auto-added to the view layout (doAddView seeds none), so
 * writing layoutSpec in #3 is what makes every widget actually render.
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
  for (const [i, w] of op.widgets.entries()) assertWidgetShape('create_page', i, w)

  // Fresh read: a table added by an earlier op in THIS spec is not in doc.meta.
  const [tables, columns] = await Promise.all([
    doc.fetchTable('_grist_Tables').then(metaRows),
    doc.fetchTable('_grist_Tables_column').then(metaRows)
  ])
  const tableRef = tableRefLookup('create_page', tables)
  // Resolve EVERY widget's table, groupby and link before the first write: an unknown id must
  // fail the whole op rather than leave a half-built page — and a 0 tableRef makes the engine
  // auto-create a stray raw table (live-verified gotcha).
  const mint = op.widgets.map((w, i) => {
    const ref = tableRef(w.tableId)
    return { ref, groupBy: groupByRefs('create_page', i, w, ref, tables, columns) }
  })
  const links = planLinks('create_page', op.widgets, tables, columns)

  // #1 — view_ref 0 also mints the page (doAddView → _grist_Views + _grist_Pages + tabBar).
  const r1 = await apply([
    sectionAction(first, 0, mint[0]?.ref as number, mint[0]?.groupBy ?? null)
  ])
  const { viewRef, sectionRef } = viewSectionRet('create_page', r1.retValues[0])
  const sectionRefs = [sectionRef]

  // #2 — the remaining widgets against the now-known viewRef, in ONE atomic batch.
  const rest = op.widgets.slice(1)
  if (rest.length > 0) {
    const r2 = await apply(
      rest.map((w, k) =>
        sectionAction(w, viewRef, mint[k + 1]?.ref as number, mint[k + 1]?.groupBy ?? null)
      )
    )
    for (const rv of r2.retValues) sectionRefs.push(viewSectionRet('create_page', rv).sectionRef)
  }

  // #3 — name, titles (the engine hardcodes '' on CreateViewSection), links, config, layout, position.
  const live = await readLive(doc)
  const spec = op.layout
    ? buildLayoutSpec(op.layout, (slot) => sectionRefs[slot] as number)
    : { children: sectionRefs.map((ref) => ({ leaf: ref })) }
  await apply([
    ['UpdateRecord', '_grist_Views', viewRef, { name: op.name }],
    ...sectionRefs.flatMap((ref, i): UserAction[] => {
      const widget = op.widgets[i] as PageWidget
      const target = links.get(i)
      const fields = {
        ...(widget.title === undefined ? {} : { title: widget.title }),
        ...(target ? linkFields(target, sectionRefs) : {})
      }
      return [
        ...(Object.keys(fields).length > 0
          ? [['UpdateRecord', '_grist_Views_section', ref, fields] satisfies UserAction]
          : []),
        ...configActions('create_page', i, widget, ref, live)
      ]
    }),
    ['UpdateRecord', '_grist_Views', viewRef, { layoutSpec: JSON.stringify(spec) }],
    ...(op.position === undefined
      ? []
      : positionAction('create_page', viewRef, op.position, live.pages))
  ])

  return {
    resolvedViewRef: viewRef,
    resolvedSectionRefs: sectionRefs,
    resolvedWidgetTables: shownTables(live, sectionRefs),
    customWidgets: customWidgets(op.widgets, sectionRefs, live)
  }
}

/** The page's live sections, oldest first — the shape diffWidgets reconciles against. */
function readSections(
  sections: MetaRow[],
  tables: MetaRow[],
  columns: MetaRow[]
): ExistingSection[] {
  return sections
    .sort((a, b) => a.id - b.id)
    .map((s) => ({
      sectionRef: s.id,
      ...declaredTable(s, tables, columns),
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
 * freshly minted one still needs (CreateViewSection hardcodes an empty title and no link), and
 * every widget's config blocks against the sections as they now stand.
 */
function widgetActions(
  diff: WidgetDiff,
  links: Map<number, LinkTarget | null>,
  refs: readonly number[],
  live: LiveMeta
): { actions: UserAction[]; updated: number } {
  const updates = diff.update.map(({ index, sectionRef, widget, existing }) => {
    const link = links.has(index) ? linkFields(links.get(index) ?? null, refs) : null
    return sectionWrites(index, sectionRef, widget, sectionChanges(widget, existing, link), live)
  })
  const creates = diff.create.map(({ index, widget }) => {
    const target = links.get(index)
    const fields: Record<string, CellValue> = {
      ...(widget.title === undefined ? {} : { title: widget.title }),
      ...(target ? linkFields(target, refs) : {})
    }
    return sectionWrites(index, refs[index] as number, widget, fields, live)
  })
  return {
    actions: [...updates, ...creates].flat(),
    updated: updates.filter((a) => a.length > 0).length
  }
}

/** One section's field changes (if any) followed by its config writes. */
function sectionWrites(
  index: number,
  sectionRef: number,
  widget: PageWidget,
  fields: Record<string, CellValue>,
  live: LiveMeta
): UserAction[] {
  return [
    ...(Object.keys(fields).length > 0
      ? [['UpdateRecord', '_grist_Views_section', sectionRef, fields] satisfies UserAction]
      : []),
    ...configActions('set_page', index, widget, sectionRef, live)
  ]
}

/**
 * The single reconcile batch: rename, removals, per-widget changes, layout, position. Removals go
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
  rename: UserAction[],
  live: LiveMeta
): { actions: UserAction[]; updated: number } {
  const { actions: fields, updated } = widgetActions(diff, links, refs, live)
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
  if (op.position !== undefined)
    actions.push(...positionAction('set_page', op.viewRef, op.position, live.pages))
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
  liveSections: MetaRow[],
  doc: DocHandle,
  apply: ApplyRecorder,
  rename: UserAction[]
): Promise<PagesOpResult> {
  const [tables, columns] = await Promise.all([
    doc.fetchTable('_grist_Tables').then(metaRows),
    doc.fetchTable('_grist_Tables_column').then(metaRows)
  ])
  const tableRef = tableRefLookup('set_page', tables)
  // Resolve every table, match, layout and link BEFORE the first write, so a bad declaration
  // fails the whole op. The widget set is checked first: with `widgets: []` its "use remove_page"
  // error is the useful one, not "layout references widget 0 but there are only 0".
  for (const [i, w] of op.widgets.entries()) assertWidgetShape('set_page', i, w)
  // Matched by what each shows, so a summary named by its own table id is its source and groupBy here.
  const declared = op.widgets.map((w) => {
    const table = { id: 0, tableRef: tableRef(w.tableId) }
    return w.groupBy ? w : { ...w, ...declaredTable(table, tables, columns) }
  })
  const diff = diffWidgets(op.viewRef, declared, readSections(liveSections, tables, columns))
  const mint = diff.create.map(({ index }) => {
    const widget = op.widgets[index] as DeclaredWidget
    const ref = tableRef(widget.tableId)
    const groupBy = groupByRefs('set_page', index, widget, ref, tables, columns)
    return sectionAction(widget, op.viewRef, ref, groupBy)
  })
  if (op.layout) assertWidgetLayout('set_page', op.layout, op.widgets.length)
  const kept = new Map(diff.update.map((u) => [u.index, u.existing]))
  const links = planLinks('set_page', op.widgets, tables, columns, kept)

  const refs: number[] = new Array(op.widgets.length).fill(0)
  for (const u of diff.update) refs[u.index] = u.sectionRef
  if (mint.length > 0) {
    const minted = await apply(mint)
    for (const [k, { index }] of diff.create.entries())
      refs[index] = viewSectionRet('set_page', minted.retValues[k]).sectionRef
  }

  const live = await readLive(doc)
  const { actions, updated } = reconcileActions(
    op,
    diff,
    links,
    refs,
    String(view.layoutSpec ?? ''),
    rename,
    live
  )
  if (actions.length > 0) await apply(actions)

  return {
    resolvedViewRef: op.viewRef,
    resolvedSectionRefs: refs,
    resolvedWidgetTables: shownTables(live, refs),
    changed: { created: diff.create.length, updated, removed: diff.remove.length },
    renamed: rename.length > 0,
    customWidgets: customWidgets(op.widgets, refs, live)
  }
}

/**
 * Reconcile a page to a declared state. Field-level partial: an omitted `name` / `widgets` /
 * `layout` / `position` leaves that aspect alone, so {viewRef, name} is a pure rename. `widgets`
 * when present is the COMPLETE widget set — unmatched live sections are removed, new ones
 * minted, matched ones diffed in place (P-P1: parentKey is mutable, so a type change needs no
 * remove/re-add).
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
  if (op.name === undefined && !op.widgets && op.position === undefined)
    throw new Error(
      `set_page: nothing to change on page ${op.viewRef}. Set "name" to retitle it, "position" to move it, ` +
        'and/or "widgets" (with optional "layout") to reconcile its widgets.'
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

  const actions = [
    ...rename,
    ...(op.position === undefined
      ? []
      : positionAction(
          'set_page',
          op.viewRef,
          op.position,
          metaRows(await doc.fetchTable('_grist_Pages'))
        ))
  ]
  if (actions.length > 0) await apply(actions)
  return {
    resolvedViewRef: op.viewRef,
    resolvedSectionRefs: live.map((s) => s.id).sort((a, b) => a - b),
    changed: { created: 0, updated: 0, removed: 0 },
    renamed: rename.length > 0
  }
}

/** A widget with a chart or custom block and no widgetType is that kind of widget. */
function withImpliedType<W extends PageWidget>(widget: W): W {
  if (widget.widgetType !== undefined || !(widget.chart || widget.custom)) return widget
  return { ...widget, widgetType: widget.chart ? 'chart' : 'custom' }
}

export async function executePagesOp(
  op: PagesOperation,
  doc: DocHandle,
  apply: ApplyRecorder
): Promise<PagesOpResult> {
  if (
    (op.op === 'remove_page' || (op.op === 'set_page' && op.widgets)) &&
    metaRows(await doc.fetchTable('_grist_Views_section')).some(
      (s) => s.parentId === op.viewRef && !s.tableRef
    )
  )
    throw new Error(
      `${op.op}: page ${op.viewRef} holds a widget whose table access rules hide from this API key's ` +
        "user, so this operation cannot change or remove the page's widgets with this key. Fix: have a " +
        'user who can see the table make the change, or change the rule. To rename or move the page, ' +
        'use set_page with "name" or "position" and no "widgets".'
    )

  switch (op.op) {
    case 'create_page':
      return createPage({ ...op, widgets: op.widgets.map(withImpliedType) }, doc, apply)

    case 'set_page':
      return setPage({ ...op, widgets: op.widgets?.map(withImpliedType) }, doc, apply)

    // One BulkRemoveRecord: the engine's @override_action cascades the tabBar
    // item, every view section + its fields, and the _grist_Pages entry as ONE
    // action. Data tables stay, except a summary table no other widget shows
    // (docmodel.py setAutoRemove), which goes with its last widget.
    case 'remove_page':
      await apply([['BulkRemoveRecord', '_grist_Views', [op.viewRef]]])
      return {}
  }
}
