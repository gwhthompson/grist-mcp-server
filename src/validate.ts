/**
 * What a spec does to formulas, and the throwaway fork validate runs a spec on.
 *
 * Wire facts, locked on 1.7.20 in tests/transport.test.ts:
 *
 * - Every apply comes back with all it changed, calculated cells of other tables included, so
 *   the check follows the spec instead of reading tables afterwards, and an error that was there
 *   before is not blamed on it. A renamed table or column keeps its cells.
 * - Grist sends no cell for a broken formula replaced by another of the same exception class, nor
 *   any calculated in an on-demand table, so the columns whose formula the spec changed are read
 *   back at the end: the ones Grist names, which are every summary table that shares the formula,
 *   and none when it is the formula the column had.
 * - An error cell holds only its class. getFormulaError gives the message and traceback, the
 *   same for every row of one formula, so it is asked once per (table, column, class).
 * - A fork is a copy of the document whose creator owns it; formulas recompute normally and the
 *   real document sees nothing. closeDoc comes BEFORE the REST delete: deleting a document this
 *   socket holds open hangs the socket.
 *
 * Helper columns (`gristHelper_…`: display and conditional rule formulas) count like any other.
 */

import type { GristEnv } from './env.js'
import { rest } from './rest.js'
import {
  type ApplyResult,
  type CellValue,
  type DocHandle,
  metaRows,
  type UserAction,
  withDoc
} from './ws.js'

/** One (table, column, exception class) group of errored cells. */
export interface FormulaErrorGroup {
  tableId: string
  colId: string
  /** Exception class, straight off the `['E', name]` cells — always present. */
  name: string
  /** Full message from getFormulaError on the lowest errored row; a note if the engine refused to explain. */
  message: string
  traceback: string
  /** Errored cells in this group — the whole column when every row is broken. */
  count: number
  /** Up to 10 errored row ids, ascending. A sample, not the full set, once count exceeds 10. */
  rowIds: number[]
}

export interface FormulaReport {
  formulaErrors: FormulaErrorGroup[]
  /** Why formulaErrors may not hold every cell in error; absent when it does. */
  formulaCheckIncomplete?: string
}

/** Grist parses `$A` as `DOLLARA`, and its message for a syntax error can quote the formula in that form. */
const PARSED_DOLLAR = /DOLLAR(?=[A-Za-z_])/g

/** Puts each `$` back, and takes the same columns out of a line of `^` marks below. */
function withDollars(text: string): string {
  return text
    .replace(/^(.*)\n([ ^]*\^)$/gm, (_, line: string, marks: string) => {
      const kept = [...line.matchAll(PARSED_DOLLAR)].reduceRight(
        (rest, { index }) => rest.slice(0, index + 1) + rest.slice(index + 'DOLLAR'.length),
        marks
      )
      return `${line}\n${kept}`
    })
    .replaceAll(PARSED_DOLLAR, '$')
}

/** Whether a message quotes a formula as Grist parsed it, and no formula has such a name of its own. */
async function quotesParsedDollar(doc: DocHandle, message: string): Promise<boolean> {
  if (!message.includes('(usercode, line ') || message.search(PARSED_DOLLAR) < 0) return false
  const columns = metaRows(await doc.fetchTable('_grist_Tables_column'))
  return !columns.some(({ formula }) => String(formula).search(PARSED_DOLLAR) >= 0)
}

/** getFormulaError → `['E', name, message, traceback]`. */
async function explain(
  doc: DocHandle,
  tableId: string,
  colId: string,
  rowId: number
): Promise<{ message: string; traceback: string }> {
  try {
    const fe = await doc.getFormulaError(tableId, colId, rowId)
    if (!Array.isArray(fe)) return { message: String(fe), traceback: '' }
    const message = typeof fe[2] === 'string' ? fe[2] : ''
    const traceback = typeof fe[3] === 'string' ? fe[3] : ''
    return (await quotesParsedDollar(doc, message))
      ? { message: withDollars(message), traceback: withDollars(traceback) }
      : { message, traceback }
  } catch (err) {
    return { message: `(traceback unavailable: ${(err as Error).message})`, traceback: '' }
  }
}

/** What each action that adds or modifies a column, as sent or as Grist reports it, says of the column. */
function columnInfos(actions: UserAction[]) {
  return actions.flatMap(([name, tableId, colId, info]) =>
    ['AddVisibleColumn', 'AddColumn', 'ModifyColumn'].includes(name)
      ? [{ key: `${tableId}.${colId}`, ...(info as { formula?: string; isFormula?: boolean }) }]
      : []
  )
}

const STORES_CELLS = /^(?:Bulk)?(?:Add|Update)Record$/

interface StoredCells {
  tableId: string
  rowIds: number[]
  cells: Record<string, CellValue[]>
}

/** The cells one change stores, in the bulk form; undefined for a change of any other kind. */
export function storedCells([name, table, target, detail]: UserAction): StoredCells | undefined {
  if (!STORES_CELLS.test(name)) return undefined
  const tableId = String(table)
  if (Array.isArray(target))
    return { tableId, rowIds: target, cells: detail as StoredCells['cells'] }
  const row = Object.entries(detail as Record<string, CellValue>)
  return {
    tableId,
    rowIds: [target as number],
    cells: Object.fromEntries(row.map(([colId, value]) => [colId, [value]]))
  }
}

/** The cells an apply writes back as they were: the text a change between Date and DateTime keeps. */
function writtenBack(sent: UserAction[]) {
  return sent
    .flatMap(([name, updates]) => (name === 'ApplyDocActions' ? (updates as UserAction[]) : []))
    .flatMap(([, tableId, rowIds, cells]) =>
      Object.keys(cells as object).flatMap((colId) =>
        (rowIds as number[]).map((rowId) => ({ key: `${tableId}.${colId}`, rowId }))
      )
    )
}

const SAMPLE_ROWS = 10

/** The cells in error as a run of applies leaves them. */
export class FormulaCheck {
  /** `Table.column` → its errored rows with their exception class, and whether the spec set its formula. */
  private readonly columns = new Map<string, { errors: Map<number, string>; formulaSet: boolean }>()
  private missedChange = false

  /** Take in one apply. */
  record(sent: UserAction[], { isModification, changes }: ApplyResult): void {
    const formulas = new Set<string>()
    for (const { formula, isFormula } of columnInfos(sent)) {
      // A trigger formula leaves the stored values alone, so an error among them is an old one.
      if (formula && isFormula !== false) formulas.add(formula)
    }
    // Matched on the text sent, because a rename in the same call also sends the formulas it rewrote.
    for (const { key, formula } of columnInfos(changes ?? sent)) {
      if (formula && formulas.has(formula)) this.column(key).formulaSet = true
    }
    this.foldAll(changes ?? [], writtenBack(sent))
    if (isModification && !changes) this.missedChange = true
  }

  /** Take in every cell stored in the document but those of on-demand tables, where Grist runs no Python. */
  async readDocument(doc: DocHandle): Promise<void> {
    for (const { tableId, onDemand } of metaRows(await doc.fetchTable('_grist_Tables'))) {
      if (!tableId || onDemand) continue
      const [, , rowIds, cells] = await doc.fetchTable(String(tableId))
      this.readCells(String(tableId), rowIds, cells)
    }
  }

  async report(doc: DocHandle): Promise<FormulaReport> {
    await this.readSetFormulas(doc)
    const formulaErrors: FormulaErrorGroup[] = []
    for (const [key, { errors }] of this.columns) {
      const [tableId, colId] = key.split('.') as [string, string]
      for (const name of new Set(errors.values())) {
        const rowIds = [...errors.keys()].filter((id) => errors.get(id) === name)
        rowIds.sort((a, b) => a - b)
        formulaErrors.push({
          tableId,
          colId,
          name,
          ...(await explain(doc, tableId, colId, rowIds[0] as number)),
          count: rowIds.length,
          rowIds: rowIds.slice(0, SAMPLE_ROWS)
        })
      }
    }
    const { censored } = await doc.recentHistory()
    if (!censored && !this.missedChange) return { formulaErrors }
    const reason = censored
      ? "access rules hide part of this document from this API key's user"
      : 'Grist did not send back everything the spec changed'
    return {
      formulaErrors,
      formulaCheckIncomplete:
        `${reason}, so an error, a text Grist could not read, or a value a trigger formula replaced can ` +
        'be missing here'
    }
  }

  private async readSetFormulas(doc: DocHandle): Promise<void> {
    const set = [...this.columns].flatMap(([key, c]) => (c.formulaSet ? [key.split('.')] : []))
    if (set.length === 0) return
    for (const { tableId } of metaRows(await doc.fetchTable('_grist_Tables'))) {
      const colIds = set.flatMap(([table, colId]) => (table === tableId ? [String(colId)] : []))
      if (colIds.length === 0) continue
      const [, , rowIds, cells] = await doc.fetchTable(String(tableId))
      const own = colIds.map((colId) => [colId, cells[colId] ?? []])
      this.readCells(String(tableId), rowIds, Object.fromEntries(own))
    }
  }

  /** An error in a cell that was written back is no newer than the cell, so what was known of it stands. */
  private foldAll(changes: UserAction[], kept: ReturnType<typeof writtenBack>): void {
    const known = kept.map(({ key, rowId }) => this.column(key).errors.get(rowId))
    for (const change of changes) this.fold(change)
    for (const [i, { key, rowId }] of kept.entries()) {
      const { errors } = this.column(key)
      if (!errors.has(rowId)) continue
      const name = known[i]
      if (name === undefined) errors.delete(rowId)
      else errors.set(rowId, name)
    }
  }

  private column(key: string) {
    const column = this.columns.get(key) ?? { errors: new Map<number, string>(), formulaSet: false }
    this.columns.set(key, column)
    return column
  }

  private readCells(tableId: string, rowIds: number[], cells: Record<string, unknown[]>): void {
    for (const [colId, values] of Object.entries(cells)) {
      const { errors } = this.column(`${tableId}.${colId}`)
      for (const [i, rowId] of rowIds.entries()) {
        const cell = values[i]
        if (Array.isArray(cell) && cell[0] === 'E') errors.set(rowId, String(cell[1]))
        else errors.delete(rowId)
      }
    }
  }

  private dropRows(tableId: string, rowIds: number[]): void {
    for (const [key, { errors }] of this.columns) {
      if (key.startsWith(`${tableId}.`)) for (const rowId of rowIds) errors.delete(rowId)
    }
  }

  private fold(change: UserAction): void {
    const stored = storedCells(change)
    if (stored) this.readCells(stored.tableId, stored.rowIds, stored.cells)
    const [name, table, target, detail] = change
    const tableId = String(table)
    switch (name) {
      case 'RemoveRecord':
        this.dropRows(tableId, [target as number])
        break
      case 'BulkRemoveRecord':
        this.dropRows(tableId, target as number[])
        break
      case 'RemoveColumn':
        this.move(`${tableId}.${target}`)
        break
      case 'RenameColumn':
        this.move(`${tableId}.${target}`, `${tableId}.${detail}`)
        break
      case 'RemoveTable':
        this.move(tableId)
        break
      case 'RenameTable':
        this.move(tableId, String(target))
    }
  }

  /** Re-key a table or a column that was renamed; forget it when it was removed. */
  private move(from: string, to?: string): void {
    for (const [key, column] of [...this.columns]) {
      if (key !== from && !key.startsWith(`${from}.`)) continue
      this.columns.delete(key)
      if (to !== undefined) this.columns.set(to + key.slice(from.length), column)
    }
  }
}

/** Run `fn` on a throwaway copy of the document, then delete the copy; `note` says when that failed. */
export function onFork<T>(
  env: GristEnv,
  docId: string,
  fn: (fork: DocHandle, forkDocId: string) => Promise<T>
): Promise<{ result: T; note?: string }> {
  return withDoc(env, docId, async (trunk, conn) => {
    const { docId: forkDocId } = await trunk.fork()
    const [outcome] = await Promise.allSettled([
      conn
        .openDoc(forkDocId)
        .then((fork) => fn(fork, forkDocId).finally(() => fork.closeDoc().catch(() => undefined)))
    ])
    const note = await rest(env, 'DELETE', `/docs/${forkDocId}`).then(
      () => undefined,
      (err: Error) =>
        `The throwaway fork ${forkDocId} could not be deleted (${err.message}). It belongs to no ` +
        'workspace and holds a copy of the document; Grist garbage-collects it after 30 days.'
    )
    if (outcome.status === 'rejected') throw outcome.reason
    return { result: outcome.value, note }
  })
}
