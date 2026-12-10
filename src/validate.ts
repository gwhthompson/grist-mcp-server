/**
 * Validate lane — replay a spec on a throwaway fork and report what the engine
 * actually says, without touching the real document.
 *
 * One socket does the whole job (wire facts locked live on v1.7.14, probe V4 in
 * .claude/research/v6-probe-results.md):
 *
 *   openDoc(trunk) → fork() → openDoc(fork) → replay batches → fetchTable scan
 *   → getFormulaError per error group → closeDoc(fork) → REST DELETE.
 *
 * - A fork is a file copy plus one DB row: no workspace to choose, creator is
 *   auto-owner, formulas recompute normally, the trunk never sees the batches.
 * - The engine rejects forking a fork, so a fork docId is refused upfront.
 * - Error cells are self-describing (`['E', name, …]`), so the scan needs no
 *   schema — but the names are terse, and getFormulaError supplies the message
 *   and traceback. There is no bulk form, so one finding is emitted per
 *   (table, column, exception class) and the engine is asked ONCE per group,
 *   for its lowest row: the traceback is identical across rows of one formula,
 *   and a broken column on a 2000-row table must not cost 2000 round-trips or a
 *   megabyte of report. The rest of the group is a count plus a row sample.
 * - Teardown order is load-bearing: closeDoc BEFORE the REST delete. Deleting a
 *   doc this socket still holds open hangs the socket.
 * - A `[Sandbox] …` throw mid-replay is a validation RESULT, not an outage: the
 *   rejected batch is reported, replay stops, and the scan still runs over
 *   everything that did apply.
 *
 * Helper columns (`gristHelper_Display…`) are scanned like any other: a broken
 * display formula is a real defect in the spec, and hiding it would report a
 * clean bill of health for a doc the user cannot read.
 *
 * The replay is deliberately unbundled — the fork is discarded, so the undo
 * coherence bundling buys on a real doc is worth nothing here.
 */

import type { GristEnv } from './env.js'
import { rest } from './rest.js'
import { type DocHandle, type TableDataAction, type UserAction, WsConnection } from './ws.js'

/** One (table, column, exception class) group of errored cells. */
export interface ValidationFinding {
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

export interface ValidationResult {
  ok: boolean
  /** The batch the engine rejected. Replay stopped there; later batches never ran. */
  failure: { batchIndex: number; message: string } | null
  findings: ValidationFinding[]
  /** Touched tables that still existed to be scanned, in first-touch order. */
  scannedTables: string[]
  /** The throwaway fork the batches ran on. Deleted before this returns — unless `forkCleanupError` says otherwise. */
  forkDocId: string
  /** Why the fork is still there, or null when teardown succeeded. A leaked fork is GC'd after 30 days. */
  forkCleanupError: string | null
}

/** Data tables a batch touches. Meta (`_grist_*`) tables hold no formulas we author. */
function collectTouched(actions: UserAction[], into: Set<string>): void {
  for (const [name, first, second] of actions) {
    const tableId = name === 'RenameTable' ? second : first
    if (typeof tableId === 'string' && !tableId.startsWith('_grist_')) into.add(tableId)
  }
}

/** getFormulaError → `['E', name, message, traceback]`; on-demand tables throw instead. */
async function explain(
  doc: DocHandle,
  tableId: string,
  colId: string,
  rowId: number
): Promise<{ message: string; traceback: string }> {
  try {
    const fe = await doc.getFormulaError(tableId, colId, rowId)
    if (!Array.isArray(fe)) return { message: String(fe), traceback: '' }
    return {
      message: typeof fe[2] === 'string' ? fe[2] : '',
      traceback: typeof fe[3] === 'string' ? fe[3] : ''
    }
  } catch (err) {
    return { message: `(traceback unavailable: ${(err as Error).message})`, traceback: '' }
  }
}

const SAMPLE_ROWS = 10

/** Exception class → the rows it hit in one column, ascending, from the raw `['E', name]` cells alone. */
function errorRowsByName(
  rowIds: readonly number[],
  values: readonly unknown[]
): Map<string, number[]> {
  const groups = new Map<string, number[]>()
  for (const [i, cell] of values.entries()) {
    if (!Array.isArray(cell) || cell[0] !== 'E') continue
    const name = typeof cell[1] === 'string' ? cell[1] : 'Error'
    const rows = groups.get(name) ?? []
    rows.push(rowIds[i] as number)
    groups.set(name, rows)
  }
  for (const rows of groups.values()) rows.sort((a, b) => a - b)
  return groups
}

/** Explained error groups in one table, or null if the batches left no such table. */
async function scanTable(doc: DocHandle, tableId: string): Promise<ValidationFinding[] | null> {
  let table: TableDataAction
  try {
    table = await doc.fetchTable(tableId)
  } catch {
    return null
  }
  const [, , rowIds, colValues] = table
  const findings: ValidationFinding[] = []
  for (const [colId, values] of Object.entries(colValues)) {
    for (const [name, rows] of errorRowsByName(rowIds as number[], values)) {
      findings.push({
        tableId,
        colId,
        name,
        ...(await explain(doc, tableId, colId, rows[0] as number)),
        count: rows.length,
        rowIds: rows.slice(0, SAMPLE_ROWS)
      })
    }
  }
  return findings
}

/**
 * Dry-run `batches` (each one applyUserActions) on a fork of `docId` and report
 * every formula error they produce, grouped per (table, column, exception class).
 * The real document is never touched.
 */
export async function validateActions(
  env: GristEnv,
  docId: string,
  batches: UserAction[][]
): Promise<ValidationResult> {
  if (docId.includes('~')) {
    throw new Error(
      `Cannot validate against '${docId}': it is already a fork (fork ids contain '~'), and Grist ` +
        `refuses to fork a fork. Validate against the trunk document instead — the id before the ` +
        `first '~', here '${docId.split('~')[0]}'.`
    )
  }

  const conn = await WsConnection.connect(env)
  let fork: DocHandle | null = null
  let forkDocId = ''
  let cleaned = false
  try {
    const trunk = await conn.openDoc(docId)
    forkDocId = (await trunk.fork()).docId
    fork = await conn.openDoc(forkDocId)

    const touched = new Set<string>()
    let failure: ValidationResult['failure'] = null
    for (const [batchIndex, batch] of batches.entries()) {
      try {
        await fork.applyUserActions(batch)
      } catch (err) {
        failure = { batchIndex, message: (err as Error).message }
        break
      }
      collectTouched(batch, touched)
    }

    const findings: ValidationFinding[] = []
    const scannedTables: string[] = []
    for (const tableId of touched) {
      const found = await scanTable(fork, tableId)
      if (found === null) continue
      scannedTables.push(tableId)
      findings.push(...found)
    }

    // Teardown BEFORE returning, so its outcome is part of the result: a leaked fork
    // is invisible (no workspace), self-owned and Housekeeper-GC'd after 30 days, but
    // the caller deserves to hear about it rather than have it swallowed.
    const forkCleanupError = await deleteFork(env, fork, forkDocId)
    cleaned = true
    return {
      ok: failure === null && findings.length === 0,
      failure,
      findings,
      scannedTables,
      forkDocId,
      forkCleanupError
    }
  } finally {
    // Reached uncleaned only when the fork/replay itself threw; teardown must never
    // mask that error, so its own failure is dropped here.
    if (forkDocId && !cleaned) await deleteFork(env, fork, forkDocId)
    conn.close()
  }
}

/** closeDoc (if the fork was opened) then REST DELETE — that order, see the header. Failure text, or null. */
async function deleteFork(
  env: GristEnv,
  fork: DocHandle | null,
  forkDocId: string
): Promise<string | null> {
  try {
    if (fork) await fork.closeDoc()
    await rest(env, 'DELETE', `/docs/${forkDocId}`)
    return null
  } catch (err) {
    return (err as Error).message
  }
}
