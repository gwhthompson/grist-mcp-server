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
import { type ApplyResult, DocHandle, WsConnection, withDoc } from '../src/ws.js'
import {
  addRecords,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace,
  intColumns,
  textColumns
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

type Token = { actionNums: number[]; actionHashes: string[] }

/** One access rule on a whole table, as the Grist UI stores it. */
async function addAccessRule(
  docId: string,
  tableId: string,
  aclFormula: string,
  permissionsText: string
): Promise<void> {
  await rest(env, 'POST', `/docs/${docId}/apply`, [
    ['AddRecord', '_grist_ACLResources', -1, { tableId, colIds: '*' }],
    ['AddRecord', '_grist_ACLRules', null, { resource: -1, aclFormula, permissionsText }]
  ])
}

const historyOf = (docId: string) => withDoc(env, docId, (doc) => doc.recentHistory())

const undo = (docId: string, undoToken: Token | undefined) =>
  runApplySpec(env, { docId, mode: 'undo', undoToken })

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
    expect(result.reverted?.note).toMatch(/^Grist applied the rollback as action #\d+\./)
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
      new Error(
        'WS applyUserActionsById: the connection to Grist closed before this request was sent'
      )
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
    expect(result.message).toMatch(/still on the doc; do NOT re-run the spec/)
    expect(result.message).not.toMatch(/\.\./)

    // Nothing was reverted — and the token is real: it takes the whole spec back.
    expect(await tableIds(docId)).toEqual(['Stranded'])
    expect((await undo(docId, result.undoToken)).success).toBe(true)
    expect(await tableIds(docId)).toEqual(['Table1'])
  }, 90_000)

  test('a refused Table1 drop takes the rollback path instead of escaping', async () => {
    const docId = await createTestDoc(env, wsId, 'DocDropThrow')
    const real = DocHandle.prototype.applyUserActions
    const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(function (
      this: DocHandle,
      actions
    ) {
      if (actions[0]?.[0] === 'RemoveTable' && actions[0]?.[1] === 'Table1') {
        return Promise.reject(new Error('simulated refusal of RemoveTable Table1'))
      }
      return real.call(this, actions)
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
      /^The spec \(every operation had committed\) failed: simulated refusal of RemoveTable Table1\. Grist applied the rollback as action #\d+\. Access rules can stop part of an undo/
    )
    expect(await tableIds(docId)).toEqual(['Table1'])
  }, 90_000)

  test('an operation that stopped part-way is not in `applied`; the message says so and the token covers it', async () => {
    const docId = await createTestDoc(env, wsId, 'DocPartOp')
    const real = DocHandle.prototype.applyUserActions
    let sectionCreated = false
    const applySpy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(function (
      this: DocHandle,
      actions
    ) {
      if (sectionCreated) return Promise.reject(new Error('simulated refusal'))
      sectionCreated = actions[0]?.[0] === 'CreateViewSection'
      return real.call(this, actions)
    })
    const undoSpy = spyOn(DocHandle.prototype, 'applyUserActionsById').mockRejectedValue(
      new Error('simulated refusal')
    )
    let result: Awaited<ReturnType<typeof runApplySpec>>
    try {
      result = await runApplySpec(env, {
        docId,
        operations: [
          { op: 'add_table', tableId: 'Paged', columns: [{ colId: 'N', type: 'Int' }] },
          { op: 'create_page', name: 'Half', widgets: [{ tableId: 'Paged' }] }
        ]
      })
    } finally {
      applySpy.mockRestore()
      undoSpy.mockRestore()
    }
    expect(result.failedOpIndex).toBe(1)
    expect(result.applied?.map((s) => s.op)).toEqual(['add_table'])
    expect(result.undoToken?.actionNums).toHaveLength(2)
    expect(result.message).toMatch(
      /`applied` may not list every write of an operation that stopped part-way\. Pass the undoToken back with mode:"undo" to revert them all/
    )

    const pages = () => sql<{ name: string }>(docId, 'SELECT name FROM _grist_Views ORDER BY id')
    expect((await pages()).length).toBe(3) // Table1's, Paged's own, and the half-made one
    expect((await undo(docId, result.undoToken)).success).toBe(true)
    expect(await pages()).toEqual([{ name: 'Table1' }])
  }, 90_000)
})

describe('mode:"undo"', () => {
  let docId: string

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocUndo')
  }, 60_000)

  test('one call reverts a whole multi-op spec as one recorded undo; a doctored or malformed token is refused', async () => {
    const applied = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_table', tableId: 'Undoable', columns: [{ colId: 'Name', type: 'Text' }] },
        { op: 'add_records', tableId: 'Undoable', records: [{ Name: 'a' }, { Name: 'b' }] }
      ]
    })
    expect(applied.success).toBe(true)
    const token = applied.undoToken as Token
    // schema batch + data batch + pristine-Table1 drop (fresh doc), oldest-first
    expect(token.actionNums.length).toBe(3)
    expect(applied.message).toContain('stock empty Table1 was removed')
    expect(await tableIds(docId)).toEqual(['Undoable'])

    // The applies of one bundle chain through linkId: 0 on the first, the previous actionNum after.
    const [a, b, c] = token.actionNums as [number, number, number]
    const chain = (await historyOf(docId)).actions.filter((x) =>
      token.actionNums.includes(x.actionNum)
    )
    expect(chain.map((x) => x.linkId)).toEqual([0, a, b])

    // The engine verifies every hash, and records nothing here, so the real token still works.
    await expect(
      undo(docId, {
        actionNums: token.actionNums,
        actionHashes: token.actionHashes.map(() => '0'.repeat(64))
      })
    ).rejects.toThrow(/Hash mismatch/)

    const undone = await undo(docId, token)
    expect(undone.success).toBe(true)
    expect(undone.undoResult?.reverted).toBe(true)
    const undoNum = undone.undoResult?.actionNum as number
    expect(undoNum).toBeGreaterThan(c)
    expect(undone.message).toContain(
      `Grist applied the undo of 3 action(s) on ${docId} as action #${undoNum}. Access rules can stop part of an undo`
    )
    // The one-call undo reverts the drop with everything else: Table1 is back.
    expect(await tableIds(docId)).toEqual(['Table1'])
    // History records it as an undo of the token's first action, and keeps it.
    expect((await historyOf(docId)).actions.find((x) => x.actionNum === undoNum)).toMatchObject({
      isUndo: true,
      otherId: a,
      linkId: 0
    })

    // The same token again is refused from history, before the engine sees it.
    await expect(undo(docId, token)).rejects.toThrow(
      new RegExp(
        `^Undo was refused, so this call reverted nothing: action #${undoNum} already records an undo of this token`
      )
    )

    // Shape errors are refused before the wire.
    expect(undo(docId, { actionNums: [1, 2], actionHashes: ['a'] })).rejects.toThrow(
      /same length and order/
    )
    expect(undo(docId, { actionNums: [], actionHashes: [] })).rejects.toThrow(/empty/)
  }, 90_000)

  test('a second undo is refused: after a later add takes the row ids, and for an update-only token', async () => {
    await createTable(env, docId, 'Reuse', intColumns('N'))
    const added = await runApplySpec(env, {
      docId,
      operations: [{ op: 'add_records', tableId: 'Reuse', records: [{ N: 1 }, { N: 2 }] }]
    })
    const addIds = (await sql<{ id: number }>(docId, 'SELECT id FROM Reuse')).map((r) => r.id)
    expect((await undo(docId, added.undoToken)).success).toBe(true)
    const [unrelated] = await addRecords(env, docId, 'Reuse', [{ N: 99 }])
    expect(addIds).toContain(unrelated as number) // the engine hands the freed id out again

    await expect(undo(docId, added.undoToken)).rejects.toThrow(
      /already records an undo of this token/
    )
    expect(await sql(docId, 'SELECT id, N FROM Reuse')).toEqual([{ id: unrelated, N: 99 }])

    const updated = await runApplySpec(env, {
      docId,
      operations: [
        {
          op: 'update_records',
          tableId: 'Reuse',
          updates: [{ id: unrelated as number, fields: { N: 5 } }]
        }
      ]
    })
    expect((await undo(docId, updated.undoToken)).success).toBe(true)
    await rest(env, 'PATCH', `/docs/${docId}/tables/Reuse/records`, {
      records: [{ id: unrelated, fields: { N: 7 } }]
    })
    await expect(undo(docId, updated.undoToken)).rejects.toThrow(
      /already records an undo of this token/
    )
    expect(await sql(docId, 'SELECT N FROM Reuse')).toEqual([{ N: 7 }])
  }, 90_000)

  test('an undo the engine refuses names why: a row removed since, a row re-added since', async () => {
    await createTable(env, docId, 'Changed', intColumns('N'))
    const [rowA, rowB] = (await addRecords(env, docId, 'Changed', [{ N: 1 }, { N: 2 }])) as [
      number,
      number
    ]
    const updated = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'update_records', tableId: 'Changed', updates: [{ id: rowA, fields: { N: 10 } }] }
      ]
    })
    await rest(env, 'POST', `/docs/${docId}/apply`, [['RemoveRecord', 'Changed', rowA]])
    await expect(undo(docId, updated.undoToken)).rejects.toThrow(
      /^Undo was refused, so this call reverted nothing: .*UpdateRecord for non-existent record.*not recorded against it/
    )

    const removed = await runApplySpec(env, {
      docId,
      operations: [{ op: 'remove_records', tableId: 'Changed', rowIds: [rowB] }]
    })
    await rest(env, 'POST', `/docs/${docId}/apply`, [['AddRecord', 'Changed', rowB, { N: 20 }]])
    await expect(undo(docId, removed.undoToken)).rejects.toThrow(
      /^Undo was refused, so this call reverted nothing: .*AddRecord for existing record.*not recorded against it/
    )
    expect(await sql(docId, 'SELECT id, N FROM Changed')).toEqual([{ id: rowB, N: 20 }])
  }, 90_000)

  test('a token that is not exactly one apply is refused, and leaves the genuine ones usable once', async () => {
    await createTable(env, docId, 'Whole', intColumns('K', 'N'))
    const rowIds = await addRecords(env, docId, 'Whole', [
      { K: 1, N: 1 },
      { K: 2, N: 2 },
      { K: 3, N: 3 }
    ])
    const setEach = async (...values: Array<{ K: number; N: number }>) =>
      (
        await runApplySpec(env, {
          docId,
          operations: values.map(({ K, N }) => ({
            op: 'update_where',
            tableId: 'Whole',
            where: { K },
            set: { N }
          }))
        })
      ).undoToken as Token
    const values = async () =>
      (await sql<{ N: number }>(docId, 'SELECT N FROM Whole ORDER BY id')).map((r) => r.N)
    const join = (...tokens: Token[]): Token => ({
      actionNums: tokens.flatMap((t) => t.actionNums),
      actionHashes: tokens.flatMap((t) => t.actionHashes)
    })
    const pick = (t: Token, ...at: number[]): Token => ({
      actionNums: at.map((i) => t.actionNums[i] as number),
      actionHashes: at.map((i) => t.actionHashes[i] as string)
    })

    const earlier = await setEach({ K: 1, N: 10 })
    const whole = await setEach({ K: 1, N: 11 }, { K: 2, N: 21 }, { K: 3, N: 31 })
    const later = await setEach({ K: 2, N: 22 })
    expect(whole.actionNums).toHaveLength(3)

    const doctored: Record<string, Token> = {
      merged: join(whole, later),
      'padded in front': join(earlier, whole),
      reordered: pick(whole, 0, 2, 1),
      'first action duplicated': pick(whole, 0, 0, 1, 2),
      'later action duplicated': pick(whole, 0, 1, 1, 2),
      'head cut': pick(whole, 1, 2),
      'middle cut': pick(whole, 0, 2),
      'tail cut': pick(whole, 0, 1)
    }
    for (const [how, token] of Object.entries(doctored)) {
      await expect(undo(docId, token), how).rejects.toThrow(
        /^Undo was refused, so this call reverted nothing: the token's actions are not exactly those of one apply/
      )
    }
    expect(await values()).toEqual([11, 22, 31])

    // Undoing the merged token used to leave `later` looking unused, so its second undo went over this edit.
    await rest(env, 'PATCH', `/docs/${docId}/tables/Whole/records`, {
      records: [{ id: rowIds[2], fields: { N: 99 } }]
    })
    expect((await undo(docId, later)).success).toBe(true)
    expect(await values()).toEqual([11, 21, 99])
    await expect(undo(docId, later)).rejects.toThrow(/already records an undo of this token/)
    expect((await undo(docId, whole)).success).toBe(true)
    expect(await values()).toEqual([10, 2, 3])
  }, 90_000)

  test('two undos of one token at the same moment: both told to retry, and the retry works', async () => {
    await createTable(env, docId, 'Raced', intColumns('N'))
    const overlapErrors = [
      "Cannot read properties of null (reading 'isDirect')",
      'Cannot start a bundle while one is already in progress'
    ]
    const real = WsConnection.prototype.call
    let engineErrors: string[] = []
    const spy = spyOn(WsConnection.prototype, 'call').mockImplementation(async function (
      this: WsConnection,
      ...args
    ) {
      try {
        return await real.apply(this, args)
      } catch (err) {
        engineErrors.push((err as Error).message)
        throw err
      }
    })
    try {
      // Whether the two overlap inside Grist is a matter of milliseconds, so race until they do.
      for (let attempt = 0; attempt < 30; attempt++) {
        const added = await runApplySpec(env, {
          docId,
          operations: [{ op: 'add_records', tableId: 'Raced', records: [{ N: attempt }] }]
        })
        const token = added.undoToken as Token
        engineErrors = []
        const outcomes = await Promise.allSettled([undo(docId, token), undo(docId, token)])
        if (!Bun.deepEquals(engineErrors.sort(), overlapErrors)) continue

        expect((await historyOf(docId)).actions.at(-1)?.actionNum).toBe(token.actionNums[0])
        for (const outcome of outcomes) {
          expect(outcome.status === 'rejected' && outcome.reason.message).toBe(
            'Undo was refused, so this call reverted nothing: another write was in progress on ' +
              'this document, so Grist did not apply this one. Retry the undo with the same token; on a ' +
              'document with a volatile formula such as NOW or RAND the retry can be refused as already undone.'
          )
        }
        expect((await undo(docId, token)).success).toBe(true)
        return
      }
      throw new Error('30 pairs of concurrent undos never overlapped inside Grist')
    } finally {
      spy.mockRestore()
    }
  }, 90_000)
})

describe('a write Grist stores and then fails, because another undo overlapped it', () => {
  const rowCount = async (docId: string) =>
    (await sql<{ n: number }>(docId, 'SELECT count(*) AS n FROM Mine'))[0]?.n as number

  async function docWithTwoTables(name: string): Promise<string> {
    const docId = await createTestDoc(env, wsId, name)
    await createTable(env, docId, 'Mine', intColumns('N'))
    await createTable(env, docId, 'Theirs', intColumns('N'))
    await addRecords(env, docId, 'Mine', [{ N: 1 }])
    await addRecords(env, docId, 'Theirs', [{ N: 1 }])
    return docId
  }

  /** Another client undoes its own change over and over while the target call of `run` is in flight. */
  async function overlapped(
    docId: string,
    isTarget: (method: string, args: unknown[]) => boolean,
    run: () => ReturnType<typeof runApplySpec>
  ) {
    const other = await WsConnection.connect(env)
    const { docFD } = (await other.call('openDoc', docId)) as { docFD: number }
    const theirs = (await other.call('applyUserActions', docFD, [
      ['UpdateRecord', 'Theirs', 1, { N: 2 }]
    ])) as ApplyResult
    const real = WsConnection.prototype.call
    let targetSeen = false
    let engineError: string | undefined
    const spy = spyOn(WsConnection.prototype, 'call').mockImplementation(async function (
      this: WsConnection,
      method,
      ...args
    ) {
      const call = real.call(this, method, ...args)
      if (targetSeen || !isTarget(method, args)) return call
      targetSeen = true
      let inFlight = true
      call
        .catch((err: Error) => {
          engineError = err.message
        })
        .finally(() => {
          inFlight = false
        })
      const undos: Promise<unknown>[] = []
      while (inFlight) {
        const undoOfTheirs = [docFD, [theirs.actionNum], [theirs.actionHash], true]
        undos.push(real.call(other, 'applyUserActionsById', ...undoOfTheirs).catch(() => undefined))
        await Bun.sleep(1)
      }
      await Promise.all(undos)
      return call
    })
    try {
      const [outcome] = await Promise.allSettled([run()])
      return { outcome, engineError }
    } finally {
      spy.mockRestore()
      other.close()
    }
  }

  test('an apply: rolled back with the applies before it, though access rules censor the history', async () => {
    const docId = await docWithTwoTables('DocOverlappedApply')
    await addAccessRule(docId, 'Theirs', 'rec.N == 12345', '-R')
    expect((await historyOf(docId)).censored).toBe(true)

    for (let attempt = 0; attempt < 30; attempt++) {
      const { outcome, engineError } = await overlapped(
        docId,
        (method, args) =>
          method === 'applyUserActions' && JSON.stringify(args).includes('BulkAddRecord'),
        () =>
          runApplySpec(env, {
            docId,
            operations: [
              { op: 'update_where', tableId: 'Mine', where: { N: 1 }, set: { N: 2 } },
              {
                op: 'add_records',
                tableId: 'Mine',
                records: Array.from({ length: 1000 }, () => ({ N: 7 }))
              }
            ]
          })
      )
      if (outcome.status === 'rejected') throw outcome.reason
      const result = outcome.value
      if (result.success) {
        const { actionNums, actionHashes } = result.undoToken as Token
        await withDoc(env, docId, (doc) => doc.applyUserActionsById(actionNums, actionHashes, true))
        continue
      }
      expect(result.failedOpIndex).toBe(1)
      expect(result.reverted?.reverted).toBe(true)
      expect(await sql(docId, 'SELECT N FROM Mine')).toEqual([{ N: 1 }])
      if (engineError !== 'no active bundle') {
        expect(result.message).toMatch(
          /^Operation 1 \(add_records\) failed: another write was in progress on this document, so Grist did not apply this one\. Grist applied the rollback/
        )
        continue
      }
      expect(result.message).toMatch(
        /^Operation 1 \(add_records\) failed: another undo on this document overlapped this write, so Grist stored it as action #\d+ but returned an error in place of its result\. Grist applied the rollback/
      )
      return
    }
    throw new Error('Grist never failed a stored apply in 30 overlaps')
  }, 120_000)

  test('an undo: reported as landed, and the token is spent', async () => {
    const docId = await docWithTwoTables('DocOverlappedUndo')
    for (let attempt = 0; attempt < 30; attempt++) {
      const before = await rowCount(docId)
      const added = await runApplySpec(env, {
        docId,
        operations: [
          {
            op: 'add_records',
            tableId: 'Mine',
            records: Array.from({ length: 200 }, () => ({ N: 7 }))
          }
        ]
      })
      const token = added.undoToken as Token
      const { outcome, engineError } = await overlapped(
        docId,
        (method) => method === 'applyUserActionsById',
        () => undo(docId, token)
      )
      const landed = outcome.status === 'fulfilled'
      expect(await rowCount(docId)).toBe(before + (landed ? 0 : 200))
      if (engineError !== 'no active bundle' || !landed) continue

      expect(outcome.value.success).toBe(true)
      const recordedUndo = (await historyOf(docId)).actions.find(
        (action) => action.isUndo && action.otherId === token.actionNums[0]
      )
      expect(outcome.value.undoResult?.actionNum).toBe(recordedUndo?.actionNum as number)
      await expect(undo(docId, token)).rejects.toThrow(/already records an undo of this token/)
      return
    }
    throw new Error('Grist never failed a stored undo in 30 overlaps')
  }, 120_000)
})

describe('an apply that changes nothing', () => {
  let docId: string
  let row: number

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocNoOp')
    await createTable(env, docId, 'Same', [...textColumns('Name'), ...intColumns('N')])
    row = (await addRecords(env, docId, 'Same', [{ Name: 'ann', N: 1 }]))[0] as number
  }, 60_000)

  const setN = (N: number) => ({
    op: 'update_where' as const,
    tableId: 'Same',
    where: { Name: 'ann' },
    set: { N }
  })

  test('an upsert whose row already matches carries no undoToken and is counted as no change', async () => {
    const result = await runApplySpec(env, {
      docId,
      operations: [
        {
          op: 'upsert_records',
          tableId: 'Same',
          records: [{ require: { Name: 'ann' }, fields: { N: 1 } }]
        }
      ]
    })
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.modified).toBe(false)
    expect(result.undoToken).toBeUndefined()
    expect(result.message).toBe(
      `Committed 0 operation(s) to ${docId}; 1 op(s) changed nothing (0 rows matched, or ` +
        'already current). Nothing changed, so there is nothing to undo and no undoToken.'
    )
  }, 90_000)

  test('followed by a failure: nothing to roll back, nothing left on the document', async () => {
    const result = await runApplySpec(env, {
      docId,
      operations: [
        setN(1),
        { op: 'update_records', tableId: 'Same', updates: [{ id: 99999, fields: { N: 3 } }] }
      ]
    })
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(1)
    expect(result.partial).toBe(false)
    expect(result.reverted).toEqual({
      attempted: false,
      reverted: false,
      note: 'nothing to undo'
    })
    expect(result.undoToken).toBeUndefined()
    expect(result.message).not.toMatch(/still on the doc/)
  }, 90_000)

  test('a remove_records of rows already gone, which Grist reports as a change: the messages allow for no change', async () => {
    const removeGone = { op: 'remove_records' as const, tableId: 'Same', rowIds: [555] }
    const before = await sql(docId, 'SELECT * FROM Same')

    const alone = await runApplySpec(env, { docId, operations: [removeGone] })
    expect(alone.message).toMatch(/^Committed 1 operation\(s\)/)
    const undone = await undo(docId, alone.undoToken)
    expect(undone.success).toBe(false)
    expect(undone.message).toMatch(
      /stored no change, so nothing was reverted \(access rules can stop an undo without an error, and an apply that only removed rows already gone leaves nothing to revert\)/
    )

    const failed = await runApplySpec(env, {
      docId,
      operations: [removeGone, { op: 'create_page', name: 'P', widgets: [{ tableId: 'Nope' }] }]
    })
    expect(failed.success).toBe(false)
    expect(failed.message).toMatch(
      /only removed rows already gone leaves nothing to revert\)\. Any change the committed applies made is still on the doc; do NOT re-run the spec/
    )
    expect(await sql(docId, 'SELECT * FROM Same')).toEqual(before)
  }, 90_000)

  test('among applies that do: Grist links the next apply to it, so the token keeps it and undoes in one call', async () => {
    const applied = await runApplySpec(env, {
      docId,
      operations: [setN(1), setN(2), setN(2), setN(3), setN(3)]
    })
    expect(applied.applied?.map((s) => s.modified)).toEqual([false, true, false, true, false])
    expect(applied.message).toMatch(/^Committed 2 operation\(s\).*; 3 op\(s\) changed nothing/)
    const token = applied.undoToken as Token
    const steps = applied.applied?.map((s) => s.actionNum)
    expect(token.actionNums).toEqual(steps as number[])
    const links = (await historyOf(docId)).actions.slice(-5).map((a) => [a.actionNum, a.linkId])
    expect(links).toEqual(token.actionNums.map((n, i) => [n, token.actionNums[i - 1] ?? 0]))

    expect((await undo(docId, token)).undoResult?.reverted).toBe(true)
    expect(await sql(docId, 'SELECT id, N FROM Same')).toEqual([{ id: row, N: 1 }])
  }, 90_000)
})

describe('a client that stops waiting is not reported as a failed operation', () => {
  const operations = [
    { op: 'add_table' as const, tableId: 'Gone', columns: [{ colId: 'N', type: 'Int' as const }] }
  ]

  test('before the first write: the call stopped before operation 0, nothing written', async () => {
    const docId = await createTestDoc(env, wsId, 'DocGoneFirst')
    const result = await runApplySpec(env, { docId, operations }, AbortSignal.abort())
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBeUndefined()
    expect(result.applied).toEqual([])
    expect(result.message).toBe(
      'The call stopped before operation 0 (add_table) finished: the client stopped waiting for ' +
        'this call (it cancelled, timed out or disconnected). nothing to undo.'
    )
    expect(await tableIds(docId)).toEqual(['Table1'])
  }, 60_000)

  test('after the last write: the call stopped after its last operation, rolled back', async () => {
    const docId = await createTestDoc(env, wsId, 'DocGoneLast')
    const controller = new AbortController()
    const real = DocHandle.prototype.stopBundle
    const spy = spyOn(DocHandle.prototype, 'stopBundle').mockImplementation(async function (
      this: DocHandle
    ) {
      await real.call(this)
      controller.abort()
    })
    let result: Awaited<ReturnType<typeof runApplySpec>>
    try {
      result = await runApplySpec(env, { docId, operations }, controller.signal)
    } finally {
      spy.mockRestore()
    }
    expect(result.failedOpIndex).toBeUndefined()
    expect(result.message).toMatch(
      /^The call stopped after its last operation: the client stopped waiting .*\. Grist applied the rollback as action #\d+\./
    )
    expect(await tableIds(docId)).toEqual(['Table1'])
  }, 60_000)
})

describe('mode:"undo" when history cannot show the token is unused', () => {
  test('a token older than the document’s last 100 actions is refused', async () => {
    const docId = await createTestDoc(env, wsId, 'DocUndoWindow')
    await createTable(env, docId, 'Busy', intColumns('N'))
    const [row] = (await addRecords(env, docId, 'Busy', [{ N: 0 }])) as [number]
    const applied = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'update_records', tableId: 'Busy', updates: [{ id: row, fields: { N: 1 } }] }
      ]
    })
    const token = applied.undoToken as Token
    await withDoc(env, docId, async (doc) => {
      for (let n = 2; n <= 101; n++)
        await doc.applyUserActions([['UpdateRecord', 'Busy', row, { N: n }]])
    })
    const history = await historyOf(docId)
    expect(history.actions).toHaveLength(100)
    expect(history.actions[0]?.actionNum).toBeGreaterThan(token.actionNums[0] as number)

    await expect(undo(docId, token)).rejects.toThrow(
      `the token's last action (#${token.actionNums[0]}) is older than the document's last 100 actions`
    )
    expect(await sql(docId, 'SELECT N FROM Busy')).toEqual([{ N: 101 }])
  }, 90_000)

  test('access rules that depend on row values censor the history, for the owner too: undo is refused, rollback is not affected', async () => {
    const docId = await createTestDoc(env, wsId, 'DocUndoCensored')
    await createTable(env, docId, 'Ledger', [...textColumns('Owner'), ...intColumns('N')])
    const [row] = (await addRecords(env, docId, 'Ledger', [{ Owner: 'x', N: 1 }])) as [number]
    await addAccessRule(docId, 'Ledger', "rec.Owner == 'nobody'", '-R')
    expect(await historyOf(docId)).toEqual({ actions: [], censored: true })

    const applied = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'update_records', tableId: 'Ledger', updates: [{ id: row, fields: { N: 2 } }] }
      ]
    })
    await expect(undo(docId, applied.undoToken)).rejects.toThrow(
      /^Undo was refused, so this call reverted nothing: Grist withholds this document's action history/
    )
    expect(await sql(docId, 'SELECT N FROM Ledger')).toEqual([{ N: 2 }])

    // The in-call rollback runs on the same socket and needs no history.
    const failed = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_table', tableId: 'Scratch', columns: [{ colId: 'N', type: 'Int' }] },
        { op: 'update_records', tableId: 'Ledger', updates: [{ id: 99999, fields: { N: 3 } }] }
      ]
    })
    expect(failed.reverted?.reverted).toBe(true)
    expect(await tableIds(docId)).not.toContain('Scratch')
  }, 90_000)
})

describe('an undo or rollback that access rules stop entirely reverts nothing, and says so', () => {
  let docId: string

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocUndoBlocked')
    await createTable(env, docId, 'Locked', intColumns('N'))
    await addAccessRule(docId, 'Locked', 'True', '-D') // nobody, the owner included, may delete
  }, 60_000)

  test('mode:"undo" of an add: success false, the token spent', async () => {
    const applied = await runApplySpec(env, {
      docId,
      operations: [{ op: 'add_records', tableId: 'Locked', records: [{ N: 1 }] }]
    })
    const undone = await undo(docId, applied.undoToken)
    expect(undone.success).toBe(false)
    expect(undone.undoResult?.reverted).toBe(false)
    expect(undone.message).toMatch(
      /^Grist recorded the undo of 1 action\(s\) on \w+ as action #\d+ but stored no change, so nothing was reverted/
    )
    expect(await sql(docId, 'SELECT N FROM Locked')).toEqual([{ N: 1 }])
    // Grist recorded it as an undo of the token, so a retry is refused with that case named.
    await expect(undo(docId, applied.undoToken)).rejects.toThrow(
      /already records an undo of this token \(one that may have reverted nothing/
    )
  }, 90_000)

  test('the in-call rollback: reverted false, no undoToken, explicit operations named', async () => {
    const result = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_records', tableId: 'Locked', records: [{ N: 2 }] },
        { op: 'delete_where', tableId: 'Locked', where: { N: 2 } }
      ]
    })
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(1)
    expect(result.reverted).toEqual({
      attempted: true,
      reverted: false,
      actionNum: expect.any(Number),
      note: expect.stringMatching(/stored no change/)
    })
    expect(result.undoToken).toBeUndefined()
    expect(result.message).toMatch(/Revert them all with explicit operations/)
    expect(await sql(docId, 'SELECT N FROM Locked ORDER BY id')).toEqual([{ N: 1 }, { N: 2 }])
  }, 90_000)
})

test('a rollback that access rules stop in part does not claim the document is back as it was', async () => {
  const docId = await createTestDoc(env, wsId, 'DocRollbackPart')
  await createTable(env, docId, 'NoDelete', intColumns('N'))
  await createTable(env, docId, 'Free', intColumns('N'))
  const [row] = (await addRecords(env, docId, 'Free', [{ N: 1 }])) as [number]
  await addAccessRule(docId, 'NoDelete', 'True', '-D')

  const result = await runApplySpec(env, {
    docId,
    operations: [
      { op: 'add_records', tableId: 'NoDelete', records: [{ N: 7 }] },
      { op: 'update_where', tableId: 'Free', where: { N: 1 }, set: { N: 2 } },
      { op: 'update_records', tableId: 'Free', updates: [{ id: 99999, fields: { N: 3 } }] }
    ]
  })
  expect(await sql(docId, 'SELECT id, N FROM Free')).toEqual([{ id: row, N: 1 }])
  expect(await sql(docId, 'SELECT N FROM NoDelete')).toEqual([{ N: 7 }]) // the part Grist left
  expect(result.reverted).toEqual({
    attempted: true,
    reverted: true,
    actionNum: expect.any(Number),
    note: `Grist applied the rollback as action #${result.reverted?.actionNum}. Access rules can stop part of an undo without an error, and Grist reports neither that nor the resulting values, so check the document before re-running`
  })
  expect(result.undoToken).toBeUndefined()
}, 90_000)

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
    await createTable(env, docId, 'Existing', intColumns('N'))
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
