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

import type { ApplyResult, DocHandle, UserAction } from '../ws.js'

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

export function executePagesOp(
  op: PagesOperation,
  doc: DocHandle,
  apply: ApplyRecorder
): Promise<PagesOpResult> {
  void doc
  void apply
  throw new Error(`pages op "${op.op}" not implemented yet (v6 step 4 in progress)`)
}
