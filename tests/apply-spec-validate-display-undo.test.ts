/**
 * Live tests for runApplySpec's three hardest paths, ported from
 * tests/integration/tools/apply-spec-validate-display-undo.test.ts:
 *
 *   1. mode:"validate" — the advertised moat. Compiles the same operations, replays them on a
 *      throwaway WS fork, scans for ['E',…] cells and recovers the REAL Python traceback via
 *      getFormulaError, then deletes the fork. A broken formula yields validation.ok:false WITH a
 *      ZeroDivisionError traceback and NOTHING is written to the real doc; a valid formula passes;
 *      nothing is written either way. (v5 forked over REST /copy into an explicit workspace; the WS
 *      fork needs no workspace, which is why the tool no longer resolves one.)
 *   2. visibleCol display-wiring — add_column Ref:People visibleCol:Email must wire a
 *      gristHelper_Display helper column (formula $Owner.Email) and set the Owner column's
 *      visibleCol/displayCol on the real _grist_Tables_column metadata.
 *   3. compensating rollback — a multi-op spec where op 0 COMMITS and op 1 then fails must revert
 *      op 0. The trigger changed with the v6 compiler: a typo'd column id is now caught at COMPILE
 *      time (before any apply), so forcing a genuinely post-commit failure needs one the engine
 *      rejects at the wire — an update against a row id that does not exist. The assertions are the
 *      v5 assertions: partial:true, reverted:true, and op 0's table actually gone.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { runApplySpec } from '../src/tools/apply-spec.js'
import { DocHandle } from '../src/ws.js'
import {
  addRecords,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace
} from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number

/** Read the doc's own metadata over /sql — the ground truth for "did this reach the real doc". */
async function sql<T>(docId: string, query: string, args: unknown[] = []): Promise<T[]> {
  const res = await rest<{ records: Array<{ fields?: T }> }>(env, 'POST', `/docs/${docId}/sql`, {
    sql: query,
    args
  })
  return res.records.map((r) => (r.fields ?? (r as unknown)) as T)
}

const tableIds = async (docId: string): Promise<string[]> =>
  (await sql<{ tableId: string }>(docId, 'SELECT tableId FROM _grist_Tables')).map((t) => t.tableId)

const colIdsOf = async (docId: string, tableId: string): Promise<string[]> =>
  (
    await sql<{ colId: string }>(
      docId,
      'SELECT c.colId AS colId FROM _grist_Tables_column c JOIN _grist_Tables t ON c.parentId = t.id WHERE t.tableId = ?',
      [tableId]
    )
  ).map((c) => c.colId)

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsApplySpecModes')
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
}, 30_000)

describe('mode:"validate" — real-engine formula validation on a throwaway fork', () => {
  let docId: string
  let dealIds: number[]

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocValidate')
    // A populated table, so an added formula column has cells to evaluate (and to error on).
    await createTable(env, docId, 'Deals', [
      { id: 'Revenue', fields: { type: 'Numeric', label: 'Revenue' } },
      { id: 'Cost', fields: { type: 'Numeric', label: 'Cost' } }
    ])
    // Cost 0 on both rows → ZeroDivisionError twice, so the grouping has something to count.
    dealIds = await addRecords(env, docId, 'Deals', [
      { Revenue: 100, Cost: 0 },
      { Revenue: 50, Cost: 0 }
    ])
  }, 60_000)

  test('a broken formula returns the real Python traceback and writes NOTHING to the doc', async () => {
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        {
          op: 'add_column',
          tableId: 'Deals',
          column: { colId: 'Margin', type: 'Numeric', formula: '$Revenue / $Cost' }
        }
      ]
    })

    expect(result.success).toBe(true) // the validation RAN successfully…
    expect(result.mode).toBe('validate')
    expect(result.validation?.ok).toBe(false) // …and found the formula is broken
    expect(result.validation?.structuralError).toBeNull()
    expect(result.validation?.scannedTables).toContain('Deals')

    const errs = result.validation?.formulaErrors ?? []
    expect(errs.length).toBeGreaterThanOrEqual(1)
    const marginErr = errs.find((e) => e.colId === 'Margin')
    expect(marginErr).toBeDefined()
    expect(marginErr?.tableId).toBe('Deals')
    // The moat: a REAL Python traceback recovered over the WebSocket, not a generic string.
    expect(marginErr?.traceback).toContain('ZeroDivisionError')
    // One finding per (table, column, exception) group — not one per cell — counted and sampled.
    expect(errs).toHaveLength(1)
    expect(marginErr?.name).toBe('ZeroDivisionError')
    expect(marginErr?.count).toBe(2)
    expect(marginErr?.rowIds).toEqual(dealIds)
    expect(result.message).toMatch(/Validation found issues/)
    expect(result.message).toMatch(/1 formula error\(s\) across 2 cell\(s\)/)

    // The real doc is untouched — Margin only ever existed on the discarded fork.
    expect(await colIdsOf(docId, 'Deals')).not.toContain('Margin')
  }, 90_000)

  test('a valid formula passes validation and still writes nothing', async () => {
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        {
          op: 'add_column',
          tableId: 'Deals',
          column: { colId: 'Total', type: 'Numeric', formula: '$Revenue + $Cost' }
        }
      ]
    })

    expect(result.success).toBe(true)
    expect(result.mode).toBe('validate')
    expect(result.validation?.ok).toBe(true)
    expect(result.validation?.structuralError).toBeNull()
    expect(result.validation?.formulaErrors).toEqual([])
    expect(result.message).toMatch(/Validation passed/)

    // Validate never writes, even on success.
    expect(await colIdsOf(docId, 'Deals')).not.toContain('Total')
  }, 90_000)

  test('a structural error (column on a missing table) is reported, not thrown, and writes nothing', async () => {
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        { op: 'add_column', tableId: 'NoSuchTable', column: { colId: 'X', type: 'Text' } }
      ]
    })

    expect(result.success).toBe(true)
    expect(result.mode).toBe('validate')
    expect(result.validation?.ok).toBe(false)
    expect(result.validation?.structuralError).toMatch(/operation 0/)
    expect(result.message).toMatch(/Validation found issues/)
  }, 90_000)

  test('a mid-spec engine rejection on the fork is reported against the operation that caused it', async () => {
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        { op: 'add_table', tableId: 'ForkOnly', columns: [{ colId: 'A', type: 'Numeric' }] },
        { op: 'update_records', tableId: 'ForkOnly', updates: [{ id: 99999, fields: { A: 1 } }] }
      ]
    })

    expect(result.success).toBe(true)
    expect(result.validation?.ok).toBe(false)
    expect(result.validation?.structuralError).toMatch(/operation 1 \(update_records\)/)
    expect(result.validation?.structuralError).toMatch(/\[Sandbox\].*non-existent record/)
    expect(await tableIds(docId)).not.toContain('ForkOnly') // the trunk never saw it
  }, 90_000)
})

describe('visibleCol wires a readable Ref display column', () => {
  let docId: string

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocDisplay')
  }, 60_000)

  test('add_column Ref:People visibleCol:Email wires gristHelper_Display + sets visibleCol/displayCol', async () => {
    const result = await runApplySpec(env, {
      docId,
      operations: [
        {
          op: 'add_table',
          tableId: 'People',
          columns: [
            { colId: 'Name', type: 'Text' },
            { colId: 'Email', type: 'Text' }
          ]
        },
        { op: 'add_table', tableId: 'Deals', columns: [{ colId: 'Title', type: 'Text' }] },
        {
          op: 'add_column',
          tableId: 'Deals',
          column: { colId: 'Owner', type: 'Ref:People', visibleCol: 'Email' }
        }
      ]
    })
    expect(result.success).toBe(true)
    // The tool reports the wiring as an explicit applied step.
    expect(
      (result.applied ?? []).some((s) =>
        /Wired readable display.*Deals\.Owner.*Email/.test(s.summary)
      )
    ).toBe(true)

    // Email's colRef (the target of visibleCol).
    const [email] = await sql<{ id: number }>(
      docId,
      'SELECT c.id AS id FROM _grist_Tables_column c JOIN _grist_Tables t ON c.parentId = t.id WHERE t.tableId = ? AND c.colId = ?',
      ['People', 'Email']
    )
    expect(email?.id).toBeGreaterThan(0)

    // The Owner Ref column carries the wiring.
    const [owner] = await sql<{ visibleCol: number; displayCol: number; type: string }>(
      docId,
      'SELECT c.visibleCol AS visibleCol, c.displayCol AS displayCol, c.type AS type FROM _grist_Tables_column c JOIN _grist_Tables t ON c.parentId = t.id WHERE t.tableId = ? AND c.colId = ?',
      ['Deals', 'Owner']
    )
    expect(owner?.type).toBe('Ref:People')
    expect(owner?.visibleCol).toBe(email?.id as number) // points at People.Email
    expect(owner?.displayCol).toBeGreaterThan(0) // points at the helper column

    // The helper column exists, lives on Deals, and holds the readable display formula.
    const [helper] = await sql<{ colId: string; formula: string }>(
      docId,
      'SELECT colId, formula FROM _grist_Tables_column WHERE id = ?',
      [owner?.displayCol]
    )
    expect(helper?.colId).toMatch(/^gristHelper_Display/)
    expect(helper?.formula).toBe('$Owner.Email')
  }, 90_000)

  test('visibleCol naming a column absent from the referenced table is a clear error', async () => {
    const result = await runApplySpec(env, {
      docId,
      operations: [
        {
          op: 'add_column',
          tableId: 'Deals',
          column: { colId: 'Owner2', type: 'Ref:People', visibleCol: 'NoSuchColumn' }
        }
      ]
    })
    expect(result.success).toBe(false)
    // Compile catches this now (validate/apply parity) — nothing is ever written.
    expect(result.message).toMatch(/is not a column of "People"/)
    expect(result.partial).toBe(false)
    expect(await colIdsOf(docId, 'Deals')).not.toContain('Owner2')
  }, 60_000)
})

describe('mid-spec failure reverts committed operations in one compensating undo', () => {
  let docId: string

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocRollback')
  }, 60_000)

  test('commits op 0, fails on op 1, then rolls op 0 back so its table no longer exists', async () => {
    expect(await tableIds(docId)).not.toContain('Keepers')

    const result = await runApplySpec(env, {
      docId,
      operations: [
        // op 0 commits: a brand-new table (its own schema batch, with an undoable actionNum).
        { op: 'add_table', tableId: 'Keepers', columns: [{ colId: 'Name', type: 'Text' }] },
        // op 1 fails AFTER op 0 committed: it compiles cleanly and the ENGINE rejects it, which is
        // the only way to reach the post-commit path now that the compiler catches shape errors.
        {
          op: 'update_records',
          tableId: 'Keepers',
          updates: [{ id: 99999, fields: { Name: 'x' } }]
        }
      ]
    })

    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(1)
    expect(result.partial).toBe(true) // op 0 had committed — this is the real rollback path
    expect(result.reverted?.attempted).toBe(true)
    expect(result.reverted?.reverted).toBe(true)
    expect(result.reverted?.note).toMatch(/reverted/)
    expect(result.message).toMatch(/Operation 1 .* failed/)

    // The committed op 0 was rolled back: the table is gone.
    expect(await tableIds(docId)).not.toContain('Keepers')
  }, 90_000)

  test('a spec that fails before any write reports partial:false with nothing to undo', async () => {
    const result = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_table', tableId: 'NeverBorn', columns: [{ colId: 'N', type: 'Numeric' }] },
        { op: 'add_records', tableId: 'NeverBorn', records: [{ Nope: 1 }] } // unknown column
      ]
    })

    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(1)
    expect(result.partial).toBe(false)
    expect(result.reverted?.attempted).toBe(false)
    expect(result.reverted?.note).toBe('nothing to undo')
    expect(result.message).not.toMatch(/\.\./)
    // The whole segment compiles before anything is applied, so op 0 never reached the engine.
    expect(await tableIds(docId)).not.toContain('NeverBorn')
  }, 60_000)
})

describe('a throw after the last commit keeps the report and the undoToken', () => {
  test('a socket drop at stopBundle: success:false with the token covering every committed apply', async () => {
    const docId = await createTestDoc(env, wsId, 'DocLateThrow')
    // The drop lands after the walk: the bundle close fails and, the socket being gone, so does
    // the compensating rollback. The fully committed spec must come back as a stranded token —
    // not as a bare error that loses it, which a model would answer by retrying (double-apply).
    const stopSpy = spyOn(DocHandle.prototype, 'stopBundle').mockRejectedValue(
      new Error('WebSocket closed before response')
    )
    const undoSpy = spyOn(DocHandle.prototype, 'applyUserActionsById').mockRejectedValue(
      new Error('WS applyUserActionsById: connection to Grist is closed — retry the tool call')
    )
    let result: Awaited<ReturnType<typeof runApplySpec>>
    try {
      result = await runApplySpec(env, {
        docId,
        operations: [
          { op: 'add_table', tableId: 'Stranded', columns: [{ colId: 'Name', type: 'Text' }] },
          { op: 'add_records', tableId: 'Stranded', records: [{ Name: 'a' }, { Name: 'b' }] }
        ]
      })
    } finally {
      stopSpy.mockRestore()
      undoSpy.mockRestore()
    }
    expect(result.success).toBe(false)
    expect(result.partial).toBe(true)
    expect(result.failedOpIndex).toBeUndefined()
    expect(result.applied?.map((s) => s.op)).toEqual(['add_table', 'add_records'])
    expect(result.reverted).toEqual({
      attempted: true,
      reverted: false,
      note: expect.stringMatching(/compensating undo failed/)
    })
    // schema batch + data batch + the pristine-Table1 drop: all committed before the failure.
    expect(result.undoToken?.actionNums).toHaveLength(3)
    expect(result.message).toMatch(
      /^The spec \(every operation had committed\) failed: WebSocket closed before response\. compensating undo failed/
    )
    expect(result.message).toMatch(/still on the doc — do NOT re-run the spec/)
    expect(result.message).not.toMatch(/\.\./)

    // Nothing was reverted — and the token is real: it takes the whole spec back.
    expect(await tableIds(docId)).toEqual(['Stranded'])
    const undone = await runApplySpec(env, { docId, mode: 'undo', undoToken: result.undoToken })
    expect(undone.success).toBe(true)
    expect(await tableIds(docId)).toEqual(['Table1'])
  }, 90_000)

  test('a refused Table1 drop takes the rollback path instead of escaping', async () => {
    const docId = await createTestDoc(env, wsId, 'DocDropThrow')
    const real = DocHandle.prototype.applyUserActions
    const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(function (
      this: DocHandle,
      actions,
      options
    ) {
      if (actions[0]?.[0] === 'RemoveTable' && actions[0]?.[1] === 'Table1') {
        return Promise.reject(new Error('simulated refusal of RemoveTable Table1'))
      }
      return real.call(this, actions, options)
    })
    let result: Awaited<ReturnType<typeof runApplySpec>>
    try {
      result = await runApplySpec(env, {
        docId,
        operations: [
          { op: 'add_table', tableId: 'Dropped', columns: [{ colId: 'N', type: 'Int' }] }
        ]
      })
    } finally {
      spy.mockRestore()
    }
    expect(result.success).toBe(false)
    expect(result.partial).toBe(true)
    expect(result.reverted?.reverted).toBe(true)
    expect(result.undoToken).toBeUndefined()
    expect(result.message).toMatch(
      /^The spec \(every operation had committed\) failed: simulated refusal of RemoveTable Table1\. reverted 1 committed/
    )
    expect(await tableIds(docId)).toEqual(['Table1'])
  }, 90_000)
})

describe('mode:"undo"', () => {
  let docId: string

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocUndo')
  }, 60_000)

  test('one call reverts a whole multi-op spec, and a malformed token is refused', async () => {
    const applied = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_table', tableId: 'Undoable', columns: [{ colId: 'Name', type: 'Text' }] },
        { op: 'add_records', tableId: 'Undoable', records: [{ Name: 'a' }, { Name: 'b' }] }
      ]
    })
    expect(applied.success).toBe(true)
    const token = applied.undoToken as { actionNums: number[]; actionHashes: string[] }
    // schema batch + data batch + pristine-Table1 drop (fresh doc), oldest-first
    expect(token.actionNums.length).toBe(3)
    expect(applied.message).toContain('stock empty Table1 was removed')
    expect(await tableIds(docId)).toEqual(['Undoable'])

    const undone = await runApplySpec(env, { docId, mode: 'undo', undoToken: token })
    expect(undone.success).toBe(true)
    expect(undone.undoResult?.reverted).toBe(true)
    // The one-call undo reverts the drop with everything else: Table1 is back.
    expect(await tableIds(docId)).toEqual(['Table1'])

    // The same token AGAIN trips the engine's own assert (the inverse of the Table1 drop:
    // "Table Table1 already exists"); the tool names the situation instead of leaking it.
    await expect(runApplySpec(env, { docId, mode: 'undo', undoToken: token })).rejects.toThrow(
      /Undo was refused, so this call reverted nothing: .*Table Table1 already exists.*already undone/
    )

    // The engine verifies every hash: a doctored token is refused, not partially applied.
    expect(
      runApplySpec(env, {
        docId,
        mode: 'undo',
        undoToken: {
          actionNums: token.actionNums,
          actionHashes: token.actionHashes.map(() => '0'.repeat(64))
        }
      })
    ).rejects.toThrow(/Hash mismatch/)

    // Shape errors are refused before the wire.
    expect(
      runApplySpec(env, {
        docId,
        mode: 'undo',
        undoToken: { actionNums: [1, 2], actionHashes: ['a'] }
      })
    ).rejects.toThrow(/same length and order/)
    expect(
      runApplySpec(env, { docId, mode: 'undo', undoToken: { actionNums: [], actionHashes: [] } })
    ).rejects.toThrow(/empty/)
  }, 90_000)

  test('a token whose rows are already gone is refused with the reason, not a raw engine assert', async () => {
    await createTable(env, docId, 'Twice', [{ id: 'N', fields: { type: 'Int', label: 'N' } }])
    const applied = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_records', tableId: 'Twice', records: [{ N: 1 }, { N: 1 }] },
        { op: 'update_where', tableId: 'Twice', where: { N: 1 }, set: { N: 2 } }
      ]
    })
    expect(applied.success).toBe(true)
    const token = applied.undoToken as { actionNums: number[]; actionHashes: string[] }
    expect(token.actionNums).toHaveLength(2)

    const undone = await runApplySpec(env, { docId, mode: 'undo', undoToken: token })
    expect(undone.undoResult?.reverted).toBe(true)
    expect(await sql(docId, 'SELECT id FROM Twice')).toEqual([])

    // The inverse of the update targets rows the first undo already removed.
    await expect(runApplySpec(env, { docId, mode: 'undo', undoToken: token })).rejects.toThrow(
      /Undo was refused, so this call reverted nothing: .*non-existent record.*already undone/
    )
  }, 90_000)
})

describe('mode:"validate" — where-ops on tables the spec itself creates', () => {
  let docId: string

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocValidateWhere')
  }, 60_000)

  test('validates instead of 404ing against the trunk', async () => {
    // The trunk has no FreshT; resolving the filter over REST would 404 on a spec
    // that mode:"apply" runs fine. Typing is still checked, row matching is not.
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        { op: 'add_table', tableId: 'FreshT', columns: [{ colId: 'N', type: 'Int' }] },
        { op: 'add_records', tableId: 'FreshT', records: [{ N: 1 }] },
        { op: 'update_where', tableId: 'FreshT', where: { N: 1 }, set: { N: 2 } }
      ]
    })
    expect(result.success).toBe(true)
    expect(result.validation?.ok).toBe(true)
    expect(result.validation?.structuralError).toBeNull()
    expect(result.message).toMatch(/row matching was not simulated/)
  }, 90_000)

  test('a where-op on an EXISTING table resolves real rows on the trunk and replays them', async () => {
    // The trunk table exists, so the filter is resolved for real (unlike the
    // spec-created case above) and the matched rows are what the fork replays.
    await createTable(env, docId, 'Existing', [{ id: 'N', fields: { type: 'Int', label: 'N' } }])
    await addRecords(env, docId, 'Existing', [{ N: 1 }, { N: 1 }, { N: 5 }])
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [{ op: 'update_where', tableId: 'Existing', where: { N: 1 }, set: { N: 2 } }]
    })
    expect(result.success).toBe(true)
    expect(result.validation?.ok).toBe(true)
    expect(result.validation?.scannedTables).toEqual(['Existing'])
    expect(result.message).not.toMatch(/row matching was not simulated/)
    // Nothing reached the trunk.
    const rows = await sql<{ N: number }>(docId, 'SELECT N FROM Existing ORDER BY id')
    expect(rows.map((r) => r.N)).toEqual([1, 1, 5])
  }, 90_000)

  test('a filter the trunk table cannot match is a structural error naming the fix', async () => {
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [{ op: 'update_where', tableId: 'Existing', where: { N: 'one' }, set: { N: 2 } }]
    })
    expect(result.success).toBe(true)
    expect(result.validation?.ok).toBe(false)
    expect(result.validation?.structuralError).toMatch(/operation 0 \(update_where\)/)
    expect(result.validation?.structuralError).toMatch(/filter by a number/)
  }, 90_000)

  test('a table the spec creates and then removes is not scanned (nothing left to scan)', async () => {
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        { op: 'add_table', tableId: 'Ephemeral', columns: [{ colId: 'N', type: 'Int' }] },
        { op: 'add_records', tableId: 'Ephemeral', records: [{ N: 1 }] },
        { op: 'remove_table', tableId: 'Ephemeral' }
      ]
    })
    expect(result.success).toBe(true)
    expect(result.validation?.ok).toBe(true)
    expect(result.validation?.scannedTables).toEqual([])
  }, 90_000)

  test('a mistyped set on the spec-created table still fails validation', async () => {
    const result = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        { op: 'add_table', tableId: 'FreshU', columns: [{ colId: 'N', type: 'Int' }] },
        { op: 'update_where', tableId: 'FreshU', where: { N: 1 }, set: { N: 'not a number' } }
      ]
    })
    expect(result.success).toBe(true)
    expect(result.validation?.ok).toBe(false)
    expect(result.validation?.structuralError).toMatch(/contains no digits/)
  }, 90_000)
})
