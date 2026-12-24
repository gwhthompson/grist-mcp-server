/**
 * Conditional formatting — column rules and table row rules, reconciled against a
 * live document through the orchestrator's recording applier.
 *
 * Wire facts (probed live 2026-09-02 on v1.7.17, useractions.py doAddRule):
 *
 * - A rule is a hidden formula column (`gristHelper_ConditionalRule`, Any/isFormula)
 *   referenced from its owner's `rules` RefList; its style sits at the same index of
 *   the owner's `rulesOptions` — `widgetOptions.rulesOptions` on a column, and
 *   `options.rulesOptions` on a section.
 * - A bare AddHiddenColumn is garbage-collected before the action commits (an
 *   unreferenced helper), so helpers are minted with `AddEmptyRule`, which appends
 *   the reference in the same action. Its formula is set by ModifyColumn in a second
 *   apply, because the helper's colId is only known from the retValue.
 * - RemoveColumn on a helper strips it from `rules` automatically, and helper colRefs
 *   are RECYCLED, so nothing here caches them across applies.
 * - Row rules belong to the TABLE: Grist stores them on its raw view section
 *   (`_grist_Tables.rawViewSectionRef`, `gristHelper_RowConditionalRule`), and every
 *   widget of the table applies them.
 *
 * Both entry points are declarative: `rules` is the complete list, so the existing
 * helpers go and the new ones are minted in one apply, then formulas + styles land in
 * a second. Two applies per owner, whatever the rule count.
 */

import type { ColumnRule } from './compile.js'
import { type ApplyResult, type DocHandle, metaRows, type UserAction } from './ws.js'

export type ApplyFn = (actions: UserAction[]) => Promise<ApplyResult>

export interface RulesSync {
  removed: number
  added: number
}

/** `["L", 3, 7]` → `[3, 7]`; anything else means no rules. */
function refList(value: unknown): number[] {
  return Array.isArray(value) && value[0] === 'L'
    ? value.slice(1).filter((v): v is number => typeof v === 'number')
    : []
}

function parseOptions(stored: unknown): Record<string, unknown> {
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

/** What a rule owner looks like to the reconcile: where its helpers and styles live. */
interface RuleOwner {
  /** `_grist_Tables_column` for a column, `_grist_Views_section` for the raw section. */
  metaTable: '_grist_Tables_column' | '_grist_Views_section'
  /** The owner's rowId in `metaTable`. */
  ownerRef: number
  /** The `rules` RefList's helper column ids, in rule order. */
  helperColIds: string[]
  /** The owner's options field name, and its current parsed value. */
  optionsField: 'widgetOptions' | 'options'
  options: Record<string, unknown>
  /** The AddEmptyRule tuple that mints a helper for this owner. */
  mint: UserAction
}

/**
 * Replace the owner's rules with `rules`. Apply #1 removes the old helpers and mints the new
 * ones (RemoveColumn auto-strips `rules`; AddEmptyRule appends); apply #2 sets each helper's
 * formula and writes the aligned styles. No rules ⇒ one apply that removes and clears.
 */
async function reconcile(
  apply: ApplyFn,
  tableId: string,
  owner: RuleOwner,
  rules: ColumnRule[]
): Promise<RulesSync> {
  const removals: UserAction[] = owner.helperColIds.map((id) => ['RemoveColumn', tableId, id])
  const { rulesOptions: _stored, ...options } = owner.options

  if (rules.length === 0) {
    const clear: UserAction[] = [
      ...removals,
      [
        'UpdateRecord',
        owner.metaTable,
        owner.ownerRef,
        { [owner.optionsField]: JSON.stringify(options) }
      ]
    ]
    // Nothing stored and nothing asked: a faithful re-declaration writes nothing.
    if (removals.length > 0 || owner.options.rulesOptions !== undefined) await apply(clear)
    return { removed: removals.length, added: 0 }
  }

  const minted = await apply([...removals, ...rules.map(() => owner.mint)])
  const helpers = minted.retValues.slice(removals.length).map((rv, i) => {
    const colId = (rv as { colId?: unknown } | null)?.colId
    if (typeof colId !== 'string')
      throw new Error(
        `AddEmptyRule for rule ${i} returned ${JSON.stringify(rv)}; expected {colRef, colId}. ` +
          'Grist Core before 1.7.16 returns nothing here, so conditional formatting needs Grist ≥ 1.7.16 ' +
          '(every other operation works on older engines). The rule helpers may be half-minted — undo the spec.'
      )
    return colId
  })
  const styled = { ...options, rulesOptions: rules.map((r) => r.style) }
  await apply([
    ...helpers.map(
      (colId, i): UserAction => [
        'ModifyColumn',
        tableId,
        colId,
        { formula: rules[i]?.formula ?? '' }
      ]
    ),
    [
      'UpdateRecord',
      owner.metaTable,
      owner.ownerRef,
      { [owner.optionsField]: JSON.stringify(styled) }
    ]
  ])
  return { removed: removals.length, added: rules.length }
}

/** Fresh meta: a column minted earlier in this spec is not in the openDoc snapshot. */
async function tableAndColumns(doc: DocHandle, tableId: string) {
  const [tables, columns] = await Promise.all([
    doc.fetchTable('_grist_Tables'),
    doc.fetchTable('_grist_Tables_column')
  ])
  const table = metaRows(tables).find((t) => t.tableId === tableId)
  if (!table)
    throw new Error(
      `table "${tableId}" not found. Tables in this document: ${metaRows(tables)
        .map((t) => t.tableId)
        .join(', ')}.`
    )
  const own = metaRows(columns).filter((c) => c.parentId === table.id)
  return { table, columns: own }
}

/** Set the conditional cell styles of one column (the complete list; [] clears them). */
export async function syncColumnRules(
  doc: DocHandle,
  apply: ApplyFn,
  tableId: string,
  colId: string,
  rules: ColumnRule[]
): Promise<RulesSync> {
  const { table, columns } = await tableAndColumns(doc, tableId)
  const column = columns.find((c) => c.colId === colId)
  if (!column)
    throw new Error(
      `column "${tableId}.${colId}" not found to attach rules to. Columns: ` +
        `${columns.map((c) => c.colId).join(', ')}.`
    )
  const helperColIds = refList(column.rules).flatMap((ref) => {
    const helper = columns.find((c) => c.id === ref)
    return helper ? [String(helper.colId)] : []
  })
  return reconcile(
    apply,
    tableId,
    {
      metaTable: '_grist_Tables_column',
      ownerRef: column.id,
      helperColIds,
      optionsField: 'widgetOptions',
      options: parseOptions(column.widgetOptions),
      mint: ['AddEmptyRule', String(table.tableId), 0, column.id]
    },
    rules
  )
}

/** Set the conditional ROW styles of a table — every widget of the table shows them. */
export async function syncRowRules(
  doc: DocHandle,
  apply: ApplyFn,
  tableId: string,
  rules: ColumnRule[]
): Promise<RulesSync> {
  const { table, columns } = await tableAndColumns(doc, tableId)
  const rawRef = Number(table.rawViewSectionRef ?? 0)
  const raw = metaRows(await doc.fetchTable('_grist_Views_section')).find((s) => s.id === rawRef)
  if (!raw)
    throw new Error(
      `table "${tableId}" has no raw view section to hold row rules (rawViewSectionRef ${rawRef}). ` +
        'Summary tables and freshly imported tables sometimes lack one — open the table in Grist once, or report this.'
    )
  const helperColIds = refList(raw.rules).flatMap((ref) => {
    const helper = columns.find((c) => c.id === ref)
    return helper ? [String(helper.colId)] : []
  })
  return reconcile(
    apply,
    tableId,
    {
      metaTable: '_grist_Views_section',
      ownerRef: raw.id,
      helperColIds,
      optionsField: 'options',
      options: parseOptions(raw.options),
      mint: ['AddEmptyRule', String(table.tableId), 0, 0]
    },
    rules
  )
}
