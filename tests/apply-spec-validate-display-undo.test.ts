/**
 * Live tests for runApplySpec's display wiring, rollback and undo (mode "validate" is
 * tests/validate.test.ts):
 *
 *   1. visibleCol display-wiring — add_column Ref:People visibleCol:Email must wire a
 *      gristHelper_Display helper column (formula $Owner.Email) and set the Owner column's
 *      visibleCol/displayCol on the real _grist_Tables_column metadata.
 *   2. compensating rollback — a multi-op spec where op 0 COMMITS and op 1 then fails must revert
 *      op 0. The trigger changed with the v6 compiler: a typo'd column id is now caught at COMPILE
 *      time (before any apply), so forcing a genuinely post-commit failure needs one the engine
 *      rejects at the wire — an update against a row id that does not exist. The assertions are the
 *      v5 assertions: partial:true, reverted:true, and op 0's table actually gone.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import type { ColumnInfo, DocSchema } from '../src/compile.js'
import { getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, OnDemandUndo, runApplySpec } from '../src/tools/apply-spec.js'
import { type ApplyResult, DocHandle, type UserAction, WsConnection, withDoc } from '../src/ws.js'
import {
  addRecords,
  asEditor,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace,
  intColumns,
  records,
  textColumns
} from './helpers.js'
import { ensureGrist } from './preload.js'

await ensureGrist()
const env = getEnv()
const wsId = await createTestWorkspace(env, 'WsApplySpecModes')

/** Read the doc's own metadata over /sql — the ground truth for "did this reach the real doc". */
async function sql<T>(docId: string, query: string, args: unknown[] = []): Promise<T[]> {
  const res = await rest<{ records: Array<{ fields?: T }> }>(env, 'POST', `/docs/${docId}/sql`, {
    sql: query,
    args
  })
  return res.records.map((r) => (r.fields ?? (r as unknown)) as T)
}

/** Grist's reads of the document wait their turn behind this one, which it stops after a second. */
function holdReads(docId: string): void {
  const endless = 'SELECT 1 UNION ALL SELECT n FROM endless'
  sql(docId, `WITH RECURSIVE endless(n) AS (${endless}) SELECT count(*) FROM endless`).catch(
    () => undefined
  )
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

type SpecOperations = Exclude<ApplySpecParams['operations'], string | undefined>
type Token = { actionNums: number[]; actionHashes: string[] }

/** One access rule on a whole table, or on one of its columns, as the Grist UI stores it. */
async function addAccessRule(
  docId: string,
  tableId: string,
  aclFormula: string,
  permissionsText: string,
  colIds = '*'
): Promise<void> {
  await rest(env, 'POST', `/docs/${docId}/apply`, [
    ['AddRecord', '_grist_ACLResources', -1, { tableId, colIds }],
    ['AddRecord', '_grist_ACLRules', null, { resource: -1, aclFormula, permissionsText }]
  ])
}

const historyOf = (docId: string) => withDoc(env, docId, (doc) => doc.recentHistory())

const undo = (docId: string, undoToken: Token | undefined) =>
  runApplySpec(env, { docId, mode: 'undo', undoToken })

/** A document with one table, whose Twice is $N * 2 on every change of N, with rows that hold something else. */
async function doubling(name: string): Promise<string> {
  const own = await createTestDoc(env, wsId, name)
  await runApplySpec(env, {
    docId: own,
    operations: [
      { op: 'add_table', tableId: 'T', columns: [{ colId: 'N', type: 'Int' }] },
      {
        op: 'add_column',
        tableId: 'T',
        column: {
          colId: 'Twice',
          type: 'Int',
          formula: '$N * 2',
          isFormula: false,
          recalcDeps: ['N']
        }
      },
      {
        op: 'add_records',
        tableId: 'T',
        records: [
          { N: 1, Twice: 7 },
          { N: 2, Twice: 8 }
        ]
      }
    ]
  })
  return own
}

afterAll(async () => {
  await deleteWorkspace(env, wsId)
}, 120_000)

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

describe('a column that add_column adds is on the pages that show its table', () => {
  let docId: string
  const addsColumns: SpecOperations = [
    {
      op: 'add_column',
      tableId: 'Deals',
      column: {
        colId: 'Owner',
        type: 'Ref:People',
        visibleCol: 'Name',
        rules: [{ formula: '$Value > 1', style: { fontBold: true } }]
      }
    },
    {
      op: 'modify_column',
      tableId: 'Deals',
      colId: 'Title',
      changes: { type: 'Ref:People', visibleCol: 'Name' }
    },
    { op: 'add_column', tableId: 'Deals', column: { colId: 'Won', type: 'Bool' } },
    {
      op: 'create_page',
      name: 'Won',
      widgets: [{ tableId: 'Deals', columns: ['Won', 'Title'] }]
    }
  ]

  /** The columns each widget on a page shows, as `kind: column column`, in the order the widgets were made. */
  async function shownOnPages(): Promise<string[]> {
    const fields = await sql<{ widget: number; kind: string; colId: string }>(
      docId,
      `SELECT s.id AS widget, s.parentKey AS kind, c.colId AS colId
         FROM _grist_Views_section_field f
         JOIN _grist_Views_section s ON f.parentId = s.id
         JOIN _grist_Tables_column c ON f.colRef = c.id
         JOIN _grist_Tables t ON s.tableRef = t.id
        WHERE t.tableId = 'Deals' AND s.parentId <> 0
        ORDER BY s.id, f.parentPos`
    )
    const widgets = new Map<number, string>()
    for (const { widget, kind, colId } of fields)
      widgets.set(widget, `${widgets.get(widget) ?? `${kind}:`} ${colId}`)
    return [...widgets.values()]
  }
  const widgetsAndFields = async () => [
    await sql(docId, 'SELECT * FROM _grist_Views_section ORDER BY id'),
    await sql(docId, 'SELECT * FROM _grist_Views_section_field ORDER BY id')
  ]

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocVisibleColumn')
    await createTable(env, docId, 'People', textColumns('Name'))
    await createTable(env, docId, 'Deals', [...textColumns('Title'), ...intColumns('Value')])
    const deals = (
      await sql<{ id: number }>(docId, "SELECT id FROM _grist_Tables WHERE tableId = 'Deals'")
    )[0]?.id
    for (const kind of ['record', 'single'])
      await rest(env, 'POST', `/docs/${docId}/apply`, [
        ['CreateViewSection', deals, 0, kind, null, null]
      ])
  }, 60_000)

  test('last in each grid, on no card, and with no helper column; the undo restores every field', async () => {
    const before = await widgetsAndFields()
    const { success, undoToken } = await runApplySpec(env, { docId, operations: addsColumns })
    expect(success).toBe(true)
    expect(await colIdsOf(docId, 'Deals')).toEqual(
      expect.arrayContaining(['gristHelper_Display', 'gristHelper_ConditionalRule'])
    )
    expect(await shownOnPages()).toEqual([
      'record: Title Value Owner Won',
      'record: Title Value Owner Won',
      'single: Title Value',
      'record: Won Title'
    ])
    expect((await undo(docId, undoToken)).success).toBe(true)
    expect(await widgetsAndFields()).toEqual(before)
  }, 60_000)

  test('a rollback restores every field', async () => {
    const before = await widgetsAndFields()
    const { reverted } = await runApplySpec(env, {
      docId,
      operations: [
        ...addsColumns,
        { op: 'update_records', tableId: 'People', updates: [{ id: 99, fields: { Name: 'x' } }] }
      ]
    })
    expect(reverted?.reverted).toBe(true)
    expect(await widgetsAndFields()).toEqual(before)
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
    expect(result.undoToken).toBeUndefined()
    expect(result.atomicityNote).toBeUndefined()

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

describe('a write lost with the connection is reported as one that may be on the document', () => {
  const LOST_WRITE =
    'The connection to Grist closed before it answered a write, so that write may be on the document. ' +
    'No undoToken covers it, and one given here is refused if that write was stored. Read the document ' +
    'before you retry.'
  const LOST_ROLLBACK =
    'The connection to Grist closed before it answered the rollback, so the rollback may have been made. ' +
    'Read the document before you retry. Passing the undoToken back is safe: it is refused if the ' +
    'rollback was made.'

  /** Run `work` with the socket cut as soon as Grist has stored the `nth` call of `method`. */
  async function cutAfter<T>(method: string, nth: number, work: () => Promise<T>): Promise<T> {
    const { call } = WsConnection.prototype
    let calls = 0
    const spy = spyOn(WsConnection.prototype, 'call').mockImplementation(async function (
      this: WsConnection,
      name,
      ...args
    ) {
      if (name !== method || ++calls !== nth) return await call.call(this, name, ...args)
      await call.call(this, name, ...args)
      const lost = call.call(this, 'fetchTable', 0, 'T')
      this.close()
      return await lost
    })
    return await work().finally(() => spy.mockRestore())
  }

  const add = { op: 'add_records' as const, tableId: 'T', records: [{ N: 5 }] }
  const change = {
    op: 'update_where' as const,
    tableId: 'T',
    where: { N: 1 },
    set: { N: 2 }
  }
  const stored = async (docId: string) =>
    (await sql<{ N: number }>(docId, 'SELECT N FROM T ORDER BY id')).map((r) => r.N)

  async function docWithRow(name: string): Promise<string> {
    const docId = await createTestDoc(env, wsId, name)
    await createTable(env, docId, 'T', intColumns('N'))
    await addRecords(env, docId, 'T', [{ N: 1 }])
    return docId
  }

  test('the first write: partial, no token, and never "nothing to undo"', async () => {
    const docId = await docWithRow('DocLostFirst')
    const result = await cutAfter('applyUserActions', 1, () =>
      runApplySpec(env, { docId, operations: [add] })
    )
    expect(await stored(docId)).toEqual([1, 5])
    expect(result).toMatchObject({ success: false, partial: true, unconfirmedWrite: LOST_WRITE })
    expect(result.undoToken).toBeUndefined()
    expect(result.reverted).toEqual({
      attempted: false,
      reverted: false,
      note: 'nothing was rolled back'
    })
    expect(result.message).toBe(
      `Operation 0 (add_records) failed: WebSocket closed before response. nothing was rolled back. ${LOST_WRITE}`
    )
  }, 60_000)

  test('a later write: the token of the writes before it is refused', async () => {
    const docId = await docWithRow('DocLostSecond')
    const result = await cutAfter('applyUserActions', 2, () =>
      runApplySpec(env, { docId, operations: [change, add] })
    )
    expect(await stored(docId)).toEqual([2, 5])
    expect(result).toMatchObject({ success: false, failedOpIndex: 1, unconfirmedWrite: LOST_WRITE })
    expect(result.message).toContain(LOST_WRITE)
    await expect(undo(docId, result.undoToken)).rejects.toThrow(/refused/)
  }, 60_000)

  test('the rollback: the spec is gone, the report says so, and the token is refused', async () => {
    const docId = await doubling('DocLostRollback')
    const missing = {
      op: 'update_records' as const,
      tableId: 'T',
      updates: [{ id: 99, fields: { N: 3 } }]
    }
    const result = await cutAfter('applyUserActionsById', 1, () =>
      runApplySpec(env, { docId, operations: [change, missing] })
    )
    expect(await stored(docId)).toEqual([1, 2])
    expect(result).toMatchObject({ success: false, unconfirmedWrite: LOST_ROLLBACK })
    expect(result.message).toContain(
      'Any change the committed applies made may still be on the doc'
    )
    await expect(undo(docId, result.undoToken)).rejects.toThrow(/refused/)
  }, 60_000)

  test('mode:"undo": told to pass the token again, which is refused because the undo was made', async () => {
    const docId = await docWithRow('DocLostUndo')
    const { undoToken } = await runApplySpec(env, { docId, operations: [add] })
    await expect(cutAfter('applyUserActionsById', 1, () => undo(docId, undoToken))).rejects.toThrow(
      'The connection to Grist closed before it answered the undo, so the undo may have been made. ' +
        'Pass the same token again: it is refused if the undo was made.'
    )
    expect(await stored(docId)).toEqual([1])
    await expect(undo(docId, undoToken)).rejects.toThrow(/refused/)
  }, 60_000)
})

describe('an undo or rollback of a deletion brings back what the trigger columns held', () => {
  let docId: string
  const cells = () => sql<Record<string, unknown>>(docId, 'SELECT * FROM Sold ORDER BY id')

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocTriggers')
    const trigger = (colId: string, type: string, formula: string, recalcDeps: string[]) => ({
      op: 'add_column' as const,
      tableId: 'Sold',
      column: { colId, type, formula, isFormula: false, recalcDeps }
    })
    await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_table', tableId: 'Product', columns: [{ colId: 'Price', type: 'Numeric' }] },
        { op: 'add_records', tableId: 'Product', records: [{ Price: 1.5 }, { Price: 0 }] },
        {
          op: 'add_table',
          tableId: 'Sold',
          columns: [
            { colId: 'Item', type: 'Ref:Product' },
            { colId: 'Qty', type: 'Int' }
          ]
        },
        trigger('PriceAtSale', 'Numeric', '$Item.Price', ['Item']),
        trigger('Updated', 'DateTime:Europe/London', 'NOW()', ['Item', 'Qty']),
        {
          op: 'add_records',
          tableId: 'Sold',
          records: [
            { Item: 1, Qty: 1, Updated: 1700000000 },
            { Item: 2, Qty: 2, Updated: 1700000001 },
            { Item: 1, Qty: 3, Updated: 1700000002 }
          ]
        },
        { op: 'update_where', tableId: 'Product', where: { Price: [0, 1.5] }, set: { Price: 9 } }
      ]
    })
  }, 90_000)

  const missing = {
    op: 'update_records' as const,
    tableId: 'Sold',
    updates: [{ id: 99, fields: { Qty: 3 } }]
  }
  const specs: Array<[string, SpecOperations]> = [
    ['remove_records', [{ op: 'remove_records', tableId: 'Sold', rowIds: [1, 2, 77] }]],
    [
      'remove_records of a repeated row id',
      [{ op: 'remove_records', tableId: 'Sold', rowIds: [1, 1] }]
    ],
    ['delete_where', [{ op: 'delete_where', tableId: 'Sold', where: { Qty: [2, 3] } }]],
    [
      'an edit of a dependency, then the deletion',
      [
        { op: 'update_records', tableId: 'Sold', updates: [{ id: 1, fields: { Qty: 8 } }] },
        { op: 'remove_records', tableId: 'Sold', rowIds: [1, 3] },
        { op: 'add_records', tableId: 'Sold', records: [{ Item: 1, Qty: 1 }] }
      ]
    ]
  ]
  test.each(specs)(
    '%s',
    async (_name, operations) => {
      const before = await cells()
      expect(before.map((r) => [r.PriceAtSale, r.Updated])).toEqual([
        [1.5, 1700000000],
        [0, 1700000001],
        [1.5, 1700000002]
      ])
      const applied = await runApplySpec(env, { docId, operations })
      expect(applied.success).toBe(true)
      expect(await cells()).not.toEqual(before)
      const older = await runApplySpec(env, {
        docId,
        operations: [
          { op: 'update_records', tableId: 'Product', updates: [{ id: 1, fields: { Price: 10 } }] }
        ]
      })
      expect((await undo(docId, older.undoToken)).success).toBe(true)
      expect((await undo(docId, applied.undoToken)).success).toBe(true)
      expect(await cells()).toEqual(before)
      await expect(undo(docId, applied.undoToken)).rejects.toThrow(/already records an undo/)

      const failed = await runApplySpec(env, { docId, operations: [...operations, missing] })
      expect(failed.reverted?.reverted).toBe(true)
      expect(await cells()).toEqual(before)
    },
    60_000
  )

  test('rows a user may delete but not write to are deleted, and the report says what an undo recalculates', async () => {
    await createTable(env, docId, 'Clerk', intColumns('N'))
    await runApplySpec(env, {
      docId,
      operations: [
        {
          op: 'add_column',
          tableId: 'Clerk',
          column: {
            colId: 'Twice',
            type: 'Int',
            formula: '$N * 2',
            isFormula: false,
            recalcDeps: ['N']
          }
        },
        { op: 'add_records', tableId: 'Clerk', records: [{ N: 1, Twice: 7 }] }
      ]
    })
    await addAccessRule(docId, 'Clerk', 'user.Access != OWNER', '-U')
    const asClerk = (operations: SpecOperations) =>
      asEditor(() => runApplySpec(env, { docId, operations }))

    const refused = await asClerk([
      { op: 'add_records', tableId: 'Clerk', records: [{ N: 2, Twice: 9 }] }
    ])
    expect(refused.message).toContain(
      'update access rules. Grist runs the trigger formula of Twice over the value a new row is given, so ' +
        "the tool writes the value again, which access rules refuse to this API key's user. Fix: leave Twice out of the records."
    )
    expect(await sql(docId, 'SELECT N, Twice FROM Clerk')).toEqual([{ N: 1, Twice: 7 }])

    const removed = await asClerk([{ op: 'delete_where', tableId: 'Clerk', where: { N: 1 } }])
    expect(removed.applied?.[0]?.summary).toBe(
      'delete_where Clerk: deleted 1 row(s). An undo or rollback brings these rows back with Twice ' +
        'calculated anew by the trigger formula, because Grist lets you delete these rows but not write to them'
    )
    expect((await undo(docId, removed.undoToken)).success).toBe(true)
    expect(await sql(docId, 'SELECT N, Twice FROM Clerk')).toEqual([{ N: 1, Twice: 2 }])
  }, 60_000)

  test('a trigger value hidden from its writer is not written again, and the report is incomplete', async () => {
    const own = await createTestDoc(env, wsId, 'DocVeiled')
    await createTable(env, own, 'Veiled', intColumns('N'))
    await runApplySpec(env, {
      docId: own,
      operations: [
        {
          op: 'add_column',
          tableId: 'Veiled',
          column: {
            colId: 'Twice',
            type: 'Int',
            formula: '$N * 2',
            isFormula: false,
            recalcDeps: ['N']
          }
        }
      ]
    })
    await addAccessRule(own, 'Veiled', 'user.Access != OWNER and rec.N == 2', '-R', 'Twice')
    const added = await asEditor(() =>
      runApplySpec(env, {
        docId: own,
        operations: [
          {
            op: 'add_records',
            tableId: 'Veiled',
            records: [
              { N: 2, Twice: 9 },
              { N: 3, Twice: 9 }
            ]
          }
        ]
      })
    )
    expect(added.success).toBe(true)
    expect(added.formulaCheckIncomplete).toBe(
      "access rules hide part of this document from this API key's user, so an error, a text Grist could " +
        'not read, or a value a trigger formula replaced can be missing here'
    )
    expect(await sql(own, 'SELECT N, Twice FROM Veiled')).toEqual([
      { N: 2, Twice: 4 },
      { N: 3, Twice: 9 }
    ])
  }, 60_000)

  const HELD = [
    { N: 1, Twice: 7 },
    { N: 2, Twice: 8 }
  ]
  const twice = (own: string) => sql(own, 'SELECT N, Twice FROM T ORDER BY id')
  const removeBoth = { op: 'remove_records' as const, tableId: 'T', rowIds: [1, 2] }
  const SECOND_ROW = 'user.Access != OWNER and rec.N == 2'

  test.each([
    ['delete', '-D', 'nothing to undo'],
    ['update nor delete', '-UD', 'nothing to undo']
  ])(
    'a deletion refused for a row that the user may not %s changes nothing',
    async (_, permissions, note) => {
      const own = await doubling('DocBarredRow')
      await addAccessRule(own, 'T', SECOND_ROW, permissions)
      const refused = await asEditor(() =>
        runApplySpec(env, { docId: own, operations: [removeBoth] })
      )
      expect(refused.message).toBe(
        `Operation 0 (remove_records) failed: Blocked by row delete access rules. ${note}.`
      )
      expect(await twice(own)).toEqual(HELD)
    },
    60_000
  )

  test('a deletion refused for one row, by a user who may write to none: the report says what Grist recalculated', async () => {
    const own = await doubling('DocBarredBoth')
    await addAccessRule(own, 'T', SECOND_ROW, '-D')
    await addAccessRule(own, 'T', 'user.Access != OWNER', '-U', 'Twice')
    const refused = await asEditor(() =>
      runApplySpec(env, { docId: own, operations: [removeBoth] })
    )
    expect(refused.message).toBe(
      'Operation 0 (remove_records) failed: Blocked by row delete access rules. nothing was rolled back. ' +
        'Grist made the deletion before it refused it, and put the rows back with Twice calculated anew by ' +
        'the trigger formula.'
    )
    expect(await twice(own)).toEqual([
      { N: 1, Twice: 2 },
      { N: 2, Twice: 4 }
    ])
  }, 60_000)

  test('a deletion that Grist fails because of the refusal just before it is sent again', async () => {
    const own = await doubling('DocInherited')
    await addAccessRule(own, 'T', SECOND_ROW, '-D')
    await addAccessRule(own, 'T', 'user.Access != OWNER', '-U', 'Twice')
    const rows = Array.from({ length: 40 }, () => ({ N: 5 }))
    const rowIds = await addRecords(env, own, 'T', rows)
    // Grist fails about one in four of them, by a matter of milliseconds.
    const messages = await asEditor(async () => {
      const seen: string[] = []
      for (const rowId of rowIds) {
        const removal = { op: 'remove_records' as const, tableId: 'T', rowIds: [rowId] }
        seen.push((await runApplySpec(env, { docId: own, operations: [removal] })).message)
      }
      return seen
    })
    expect(messages.filter((message) => !message.startsWith('Committed 1 operation'))).toEqual([])
    expect(await twice(own)).toHaveLength(2)
  }, 60_000)

  test('a document over its data limit takes the deletion alone', async () => {
    const own = await doubling('DocDeleteOnly')
    const { applyUserActions } = DocHandle.prototype
    const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(async function (
      this: DocHandle,
      actions
    ) {
      if (actions.some(([name]) => name !== 'BulkRemoveRecord'))
        throw new Error('Document is in delete-only mode')
      return await applyUserActions.call(this, actions)
    })
    const removed = await runApplySpec(env, { docId: own, operations: [removeBoth] }).finally(() =>
      spy.mockRestore()
    )
    expect(removed.applied?.[0]?.summary).toContain('Twice calculated anew by the trigger formula')
    expect(await twice(own)).toEqual([])
  }, 60_000)

  test('no trigger formula runs in an on-demand table, or once it is cleared, so its rows are added and deleted as any other', async () => {
    const add = { op: 'add_records' as const, tableId: 'T', records: [{ N: 3, Twice: 9 }] }
    const settings: UserAction[] = [
      ['UpdateRecord', '_grist_Tables', 2, { onDemand: true }],
      ['ModifyColumn', 'T', 'Twice', { formula: '' }]
    ]
    for (const setting of settings) {
      const own = await doubling('DocNoTrigger')
      await rest(env, 'POST', `/docs/${own}/apply`, [setting])
      await rest(env, 'POST', `/docs/${own}/force-reload`)
      await addAccessRule(own, 'T', 'user.Access != OWNER', '-U')
      const result = await asEditor(() =>
        runApplySpec(env, { docId: own, operations: [removeBoth, add] })
      )
      expect(result.message).toStartWith('Committed 2 operation(s)')
      expect(result.applied?.[0]?.summary).not.toContain('calculated anew')
      expect(await twice(own)).toEqual([{ N: 3, Twice: 9 }])
    }
  }, 90_000)

  test('one token undoes an add and a deletion of the same row in an on-demand table, beside a write to another table', async () => {
    const own = await doubling('DocOnDemandUndo')
    await createTable(env, own, 'Log', textColumns('K'))
    const before = await twice(own)
    await rest(env, 'POST', `/docs/${own}/apply`, [
      ['UpdateRecord', '_grist_Tables', 2, { onDemand: true }]
    ])
    await rest(env, 'POST', `/docs/${own}/force-reload`)
    const { undoToken } = await runApplySpec(env, {
      docId: own,
      operations: [
        { op: 'add_records', tableId: 'T', records: [{ N: 3 }] },
        { op: 'remove_records', tableId: 'T', rowIds: [3] },
        { op: 'add_records', tableId: 'Log', records: [{ K: 'a' }] }
      ]
    })
    await undo(own, undoToken)
    expect(await twice(own)).toEqual(before)
    expect(await sql(own, 'SELECT K FROM Log')).toEqual([])

    const { undoToken: second } = await runApplySpec(env, {
      docId: own,
      operations: [
        { op: 'remove_records', tableId: 'T', rowIds: [1] },
        { op: 'remove_records', tableId: 'T', rowIds: [1] },
        { op: 'add_records', tableId: 'T', records: [{ N: 4 }, { N: 5, Twice: 1 }] },
        { op: 'add_records', tableId: 'T', records: [{ N: 6 }] }
      ]
    })
    expect(await twice(own)).toEqual([
      ...before.slice(1),
      { N: 4, Twice: 0 },
      { N: 5, Twice: 1 },
      { N: 6, Twice: 0 }
    ])
    await undo(own, second)
    expect(await twice(own)).toEqual(before)
  }, 60_000)
})

describe('a spec that an undo may not take back in an on-demand table', () => {
  const warningFor = (tableId: string) =>
    `An undo or rollback of this spec may not restore table(s) ${tableId} exactly, and Grist can refuse it, ` +
    'so check the rows there afterwards.'
  const T = { tableId: 'T' } as const
  const update = (id: number, fields: Record<string, string | number>, tableId = 'T') => ({
    op: 'update_records' as const,
    tableId,
    updates: [{ id, fields }]
  })
  const updateWhere = (id: number, set: Record<string, string>) => ({
    op: 'update_where' as const,
    ...T,
    where: { id },
    set
  })
  const add = { op: 'add_records' as const, ...T, records: [{ K: 'new' }] }
  const remove = (id: number) => ({ op: 'remove_records' as const, ...T, rowIds: [id] })
  const addColumn = {
    op: 'add_column' as const,
    ...T,
    column: { colId: 'Extra', type: 'Text' as const }
  }
  const renameColumn = { op: 'rename_column' as const, ...T, colId: 'K', newColId: 'Kept' }
  const renameTable = { op: 'rename_table' as const, ...T, newTableId: 'Renamed' }
  const toInt = {
    op: 'modify_column' as const,
    ...T,
    colId: 'K',
    changes: { type: 'Int' as const }
  }
  const logged = { op: 'add_records' as const, tableId: 'Log', records: [{ K: 'a' }] }

  /** A document with an ordinary table Log, and an on-demand table T whose K holds "000" and the number 5. */
  async function onDemandDoc(): Promise<string> {
    const own = await createTestDoc(env, wsId, 'DocOnDemandWarning')
    await createTable(env, own, 'T', [...textColumns('K'), ...intColumns('N')])
    await createTable(env, own, 'Log', textColumns('K'))
    await addRecords(env, own, 'Log', [{ K: 'a' }])
    await addRecords(env, own, 'T', [
      { K: '000', N: 1 },
      { K: 'word', N: 2 }
    ])
    await rest(env, 'POST', `/docs/${own}/apply`, [
      ['UpdateRecord', '_grist_Tables', 2, { onDemand: true }]
    ])
    await rest(env, 'POST', `/docs/${own}/force-reload`)
    await addRecords(env, own, 'T', [{ K: 5, N: 3 }])
    return own
  }
  const rows = (docId: string) =>
    Promise.all(
      ['T', 'Log'].map((id) =>
        rest<{ records: unknown[] }>(env, 'GET', `/docs/${docId}/tables/${id}/records`)
      )
    )

  /** The cells of T as SQLite holds them, because a read can show two of its values alike. */
  async function stored(docId: string) {
    const cells = (await colIdsOf(docId, 'T')).map(
      (colId) => `typeof("${colId}") || ' ' || quote("${colId}") AS "${colId}"`
    )
    return await sql<Record<string, string>>(docId, `SELECT ${cells.join()} FROM T ORDER BY id`)
  }

  /** A document with an on-demand table T of an Int column N, which holds 1 and 2, and the columns and cells given. */
  async function onDemandCells(
    columns: Array<{ id: string; fields: Record<string, unknown> }>,
    cells: Record<string, unknown[]>
  ) {
    const own = await createTestDoc(env, wsId, 'DocOnDemandCells')
    await createTable(env, own, 'T', [...intColumns('N'), ...columns])
    await addRecords(env, own, 'T', [{ N: 1 }, { N: 2 }])
    await rest(env, 'POST', `/docs/${own}/apply`, [
      ['ApplyDocActions', [['BulkUpdateRecord', 'T', [1, 2], cells]]],
      ['UpdateRecord', '_grist_Tables', 2, { onDemand: true }]
    ])
    await rest(env, 'POST', `/docs/${own}/force-reload`)
    return own
  }

  /** SQLite stores every cell of a row again when anyone writes one of them, by the types the columns then have. */
  const someoneWrites = (docId: string) =>
    rest(env, 'POST', `/docs/${docId}/apply`, [['BulkUpdateRecord', 'T', [1, 2], { N: [1, 2] }]])

  test.each<[string, 'inexact' | 'refused', SpecOperations]>([
    [
      'one row changed by two calls',
      'inexact',
      [updateWhere(1, { K: 'a' }), updateWhere(1, { K: 'b' })]
    ],
    [
      'one row changed before and after a write to another table',
      'inexact',
      [update(1, { K: 'a' }), logged, update(1, { K: 'b' })]
    ],
    [
      'a row added by one call and deleted by a later one',
      'inexact',
      [add, { op: 'delete_where', ...T, where: { id: 4 } }]
    ],
    [
      'a row changed by one call and deleted by a later one',
      'inexact',
      [update(1, { K: 'a' }), { op: 'delete_where', ...T, where: { id: 1 } }]
    ],
    ['a new row that takes the id of a deleted one', 'refused', [remove(3), logged, add]],
    ['a column removed', 'inexact', [{ op: 'remove_column', ...T, colId: 'K' }]],
    ['a table removed', 'inexact', [{ op: 'remove_table', ...T }]],
    [
      'a table renamed, then a column of it removed',
      'inexact',
      [renameTable, { op: 'remove_column', tableId: 'Renamed', colId: 'K' }]
    ],
    ['text made a number', 'inexact', [toInt]],
    [
      'a number in a text column made untyped, then its row changed',
      'inexact',
      [{ ...toInt, changes: { type: 'Any' } }, update(3, { N: 9 })]
    ],
    [
      'a number made true or false, then its row deleted',
      'inexact',
      [{ ...toInt, colId: 'N', changes: { type: 'Bool' } }, remove(1)]
    ],
    ['a column added, then filled in', 'refused', [addColumn, update(1, { Extra: 'a' })]],
    ['a column added, then a row deleted', 'refused', [addColumn, remove(1)]],
    [
      'a column renamed, then changed in a row',
      'refused',
      [renameColumn, update(1, { Kept: 'a' })]
    ],
    [
      'a column added, then filled in a row that the spec added',
      'refused',
      [addColumn, add, updateWhere(4, { Extra: 'a' })]
    ],
    ['a column renamed, then a row deleted', 'refused', [renameColumn, remove(1)]],
    [
      'two columns that swap names, then one changed: the undo writes into the other',
      'inexact',
      [
        renameColumn,
        { ...renameColumn, colId: 'N', newColId: 'K' },
        { ...renameColumn, colId: 'Kept', newColId: 'N' },
        update(1, { N: 'a' })
      ]
    ],
    ['a table renamed, then a row added', 'refused', [renameTable, { ...add, tableId: 'Renamed' }]],
    [
      'a table renamed, then a row changed',
      'refused',
      [renameTable, update(1, { K: 'a' }, 'Renamed')]
    ],
    [
      'a table renamed, then a row deleted',
      'refused',
      [renameTable, { ...remove(1), tableId: 'Renamed' }]
    ],
    ['a row changed, then the table renamed', 'refused', [update(1, { K: 'a' }), renameTable]]
  ])(
    '%s: the undo is %s, and both validate and apply name the table',
    async (_, outcome, operations) => {
      const own = await onDemandDoc()
      const before = await rows(own)
      const { validation } = await runApplySpec(env, { docId: own, mode: 'validate', operations })
      expect(validation?.ok).toBe(true)
      expect(validation?.note).toEndWith(warningFor('T'))
      const { message, undoToken } = await runApplySpec(env, { docId: own, operations })
      expect(message).toContain(warningFor('T'))
      if (outcome === 'refused') await expect(undo(own, undoToken)).rejects.toThrow()
      else {
        await undo(own, undoToken)
        expect(await rows(own)).not.toEqual(before)
      }
    },
    60_000
  )

  test('a row deleted, then the table renamed: a formula elsewhere reads the row that comes back', async () => {
    const own = await onDemandDoc()
    await rest(env, 'POST', `/docs/${own}/apply`, [
      ['AddColumn', 'Log', 'Rows', { type: 'Int', isFormula: true, formula: 'len(T.all)' }]
    ])
    const before = await rows(own)
    const { message, undoToken } = await runApplySpec(env, {
      docId: own,
      operations: [remove(1), renameTable]
    })
    expect(message).toContain(warningFor('T'))
    await undo(own, undoToken)
    expect(await rows(own)).not.toEqual(before)
  }, 60_000)

  test('an ordinary table whose name an on-demand table takes is named, and its rows do not come back', async () => {
    const own = await onDemandDoc()
    const before = await rows(own)
    const { message, undoToken } = await runApplySpec(env, {
      docId: own,
      operations: [
        { op: 'remove_table', tableId: 'Log' },
        { ...renameTable, newTableId: 'Log' }
      ]
    })
    expect(message).toContain(warningFor('Log'))
    await undo(own, undoToken)
    expect(await rows(own)).not.toEqual(before)
  }, 60_000)

  test('a rollback that did not bring the values back names the table', async () => {
    const own = await onDemandDoc()
    const before = await rows(own)
    const { reverted, message } = await runApplySpec(env, {
      docId: own,
      operations: [
        updateWhere(1, { K: 'a' }),
        updateWhere(1, { K: 'b' }),
        update(9, { K: 'a' }, 'Log')
      ]
    })
    expect(reverted?.reverted).toBe(true)
    expect(message).toContain(warningFor('T'))
    expect(await rows(own)).not.toEqual(before)
  }, 60_000)

  test('a spec that the undo takes back exactly carries no warning', async () => {
    const own = await onDemandDoc()
    const before = [await rows(own), await stored(own)]
    const exact: SpecOperations[] = [
      [add, update(1, { K: 'a' }), remove(2)],
      [updateWhere(1, { K: 'a' }), logged, updateWhere(2, { K: 'b' })],
      [addColumn, add],
      [renameColumn],
      [renameTable],
      [{ ...toInt, changes: { type: 'Choice', choices: ['000'] } }, update(1, { N: 9 })],
      [{ ...toInt, changes: { label: 'Key' } }, update(1, { K: 'a' })],
      [updateWhere(1, { K: 'a' }), update(1, { N: 9 })],
      [add, updateWhere(4, { K: 'a' }), updateWhere(4, { K: 'b' })],
      [addColumn, update(1, { K: 'a' })],
      [renameColumn, update(1, { N: 9 })]
    ]
    for (const operations of exact) {
      const { validation } = await runApplySpec(env, { docId: own, mode: 'validate', operations })
      expect(validation?.ok).toBe(true)
      expect(validation?.note ?? '').not.toContain('may not restore')
      const { message, undoToken } = await runApplySpec(env, { docId: own, operations })
      expect(message).not.toContain('may not restore')
      await undo(own, undoToken)
      expect([await rows(own), await stored(own)]).toEqual(before)
    }
  }, 90_000)

  test('SQLite stores Text as Choice, a number as a reference and a date, and Any as a DateTime with a zone', async () => {
    const alike = [
      ['Text', 'Choice'],
      ['Choice', 'Text'],
      ['Int', 'Numeric'],
      ['Numeric', 'Ref:Table1'],
      ['Ref:Table1', 'Date'],
      ['Date', 'Int'],
      ['Any', 'DateTime:UTC'],
      ['DateTime:UTC', 'Any']
    ] as const
    const columns = alike.map(([type]) => ({ id: type.replace(':', '_'), fields: { type } }))
    const cells = Object.fromEntries(columns.map(({ id }) => [id, ['0', 1]]))
    const own = await onDemandCells(columns, cells)
    const before = await stored(own)
    expect(before[0]).toMatchObject({ Text: "text '0'", Int: "blob X'750100000030'" })
    const operations = alike.map(([, type], i) => ({
      ...toInt,
      colId: columns[i]?.id ?? '',
      changes: { type }
    }))
    const { message, undoToken } = await runApplySpec(env, { docId: own, operations })
    expect(message).not.toContain('may not restore')
    await someoneWrites(own)
    await undo(own, undoToken)
    await someoneWrites(own)
    expect(await stored(own)).toEqual(before)
  }, 60_000)

  test.each<[string, Record<string, unknown>, unknown[], object[], string, string]>([
    [
      'a DateTime that names no zone is given one: text comes back as a number',
      { type: 'DateTime' },
      ['0', 5],
      [{ type: 'DateTime:UTC' }],
      "blob X'750100000030'",
      'integer 0'
    ],
    [
      'an untyped formula column is made data, which Grist types as Text: a number comes back as text',
      { type: 'Any', isFormula: true, formula: '$N' },
      [],
      [{ isFormula: false }],
      'integer 1',
      "text '1'"
    ],
    [
      'a DateTime made an untyped formula and then data in one call: a number comes back as text',
      { type: 'DateTime:UTC' },
      [5, 6],
      [{ type: 'Any', isFormula: true, formula: '$N' }, { isFormula: false }],
      'integer 5',
      "text '5'"
    ]
  ])(
    '%s',
    async (_, column, cells, changes, held, comesBack) => {
      const own = await onDemandCells(
        [{ id: 'C', fields: column }],
        cells.length > 0 ? { C: cells } : {}
      )
      const operations = changes.map((change) => ({ ...toInt, colId: 'C', changes: change }))
      const { validation } = await runApplySpec(env, { docId: own, mode: 'validate', operations })
      expect(validation?.note).toEndWith(warningFor('T'))
      expect((await stored(own))[0]?.C).toBe(held)
      const { message, undoToken } = await runApplySpec(env, { docId: own, operations })
      expect(message).toContain(warningFor('T'))
      await someoneWrites(own)
      await undo(own, undoToken)
      await someoneWrites(own)
      expect((await stored(own))[0]?.C).toBe(comesBack)
    },
    60_000
  )

  test('a column that three calls make untyped, a formula and data counts, though Grist sends no changes for the first', async () => {
    const own = await onDemandCells([{ id: 'C', fields: { type: 'DateTime:UTC' } }], { C: [5, 6] })
    await addRecords(env, own, 'Table1', [{ A: 'x' }])
    await addAccessRule(own, 'Table1', 'rec.A != user.Email', '-R')
    const noChanges = {
      op: 'add_column' as const,
      tableId: 'Table1',
      column: { colId: 'F', formula: '$A' }
    }
    const endsCall = { op: 'add_records' as const, tableId: 'Table1', records: [{ A: 'y' }] }
    const toC = (changes: object) => ({ ...toInt, colId: 'C', changes })
    const untyped = toC({ type: 'Any' })
    const formula = toC({ isFormula: true })
    for (const [first, second] of [
      [untyped, formula],
      [formula, untyped]
    ] as const) {
      const operations = [first, noChanges, endsCall, second, endsCall, toC({ isFormula: false })]
      const { validation } = await runApplySpec(env, { docId: own, mode: 'validate', operations })
      expect(validation?.note).toEndWith(warningFor('T'))
    }
  }, 60_000)

  test('a formula column removed: the values that Grist stored in it, and those typed there while it had no formula, are lost', async () => {
    const own = await onDemandCells(
      [{ id: 'Doubled', fields: { type: 'Numeric', isFormula: true, formula: '$N * 2' } }],
      {}
    )
    await rest(env, 'POST', `/docs/${own}/apply`, [
      ['AddColumn', 'T', 'Typed', { isFormula: true }]
    ])
    await rest(env, 'POST', `/docs/${own}/apply`, [['UpdateRecord', 'T', 1, { Typed: 'mine' }]])
    expect((await stored(own))[0]).toMatchObject({ Doubled: 'integer 2', Typed: "text 'mine'" })
    for (const [colId, comesBack] of [
      ['Doubled', 'integer 0'],
      ['Typed', 'null NULL']
    ] as const) {
      const operations: SpecOperations = [{ op: 'remove_column', ...T, colId }]
      const { message, undoToken } = await runApplySpec(env, { docId: own, operations })
      expect(message).toContain(warningFor('T'))
      await undo(own, undoToken)
      expect((await stored(own))[0]?.[colId]).toBe(comesBack)
    }
  }, 60_000)

  describe('one call at a time', () => {
    const schema: DocSchema = new Map([
      [
        'T',
        { columns: new Map([['At', { type: 'DateTime:UTC', isFormula: true }]]), onDemand: true }
      ],
      ['Log', { columns: new Map() }]
    ])
    type Call = { sent: UserAction[]; retValues?: unknown[]; changes?: UserAction[] }
    const warningOf = (...calls: Call[]) => {
      const onDemand = new OnDemandUndo()
      for (const { sent, retValues = [], changes } of calls)
        onDemand.record(
          sent,
          { actionNum: 1, actionHash: 'a', isModification: true, retValues, changes },
          schema
        )
      return onDemand.warning.trim()
    }
    const change = (tableId: string, ...rowIds: number[]): Call => ({
      sent: [['BulkUpdateRecord', tableId, rowIds, { K: rowIds.map(() => 'a') }]]
    })
    const changeOne = (id: number, colId: string): Call => ({
      sent: [['UpdateRecord', 'T', id, { [colId]: 'b' }]]
    })
    const adds: Call = { sent: [['BulkAddRecord', 'T', [null], {}]], retValues: [[3]] }
    const removes: Call = { sent: [['BulkRemoveRecord', 'T', [3]]] }
    const rename = (from: string, to: string): Call => ({ sent: [['RenameTable', from, to]] })

    test('two changes to one cell count only when they are in two calls, under each name of the table', () => {
      expect(warningOf({ sent: [...change('T', 1, 2).sent, ...change('T', 2).sent] })).toBe('')
      expect(warningOf(change('T', 1, 2), change('T', 3))).toBe('')
      expect(warningOf(change('Log', 1), change('Log', 1))).toBe('')
      expect(warningOf(change('T', 1, 2), changeOne(2, 'N'))).toBe('')
      expect(warningOf(change('T', 1, 2), changeOne(2, 'K'))).toBe(warningFor('T'))
      expect(warningOf(rename('T', 'U'), rename('U', 'V'), change('V', 1))).toBe(warningFor('T'))
    })

    test('a change counts after its column was added or renamed, and no other column does', () => {
      // As sent, which stands in for the changes when Grist sends none.
      const made: Call[] = [
        { sent: [['AddVisibleColumn', 'T', 'New', { type: 'Text' }]] },
        { sent: [['RenameColumn', 'T', 'Old', 'New']] }
      ]
      for (const call of made) {
        expect(warningOf(call, changeOne(1, 'K'))).toBe('')
        expect(warningOf(call, changeOne(1, 'New'))).toBe(warningFor('T'))
        expect(warningOf(call, adds, changeOne(3, 'New'))).toBe(warningFor('T'))
        expect(warningOf(call, removes)).toBe(warningFor('T'))
      }
    })

    test('a row counts when it is changed and then deleted, or deleted and then added, and not when it is new and changed twice', () => {
      expect(warningOf(change('T', 3), removes)).toBe(warningFor('T'))
      expect(warningOf(removes, adds)).toBe(warningFor('T'))
      expect(warningOf(adds, change('T', 3), change('T', 3))).toBe('')
      expect(warningOf(adds, change('T', 3), removes)).toBe(warningFor('T'))
    })

    const warnsOn = (column: ColumnInfo, ...sent: Partial<ColumnInfo>[]) => {
      const onDemand = new OnDemandUndo()
      onDemand.record(
        sent.map((info) => ['ModifyColumn', 'T', 'C', info]),
        { actionNum: 1, actionHash: 'a', isModification: true, retValues: [] },
        new Map([['T', { columns: new Map([['C', column]]), onDemand: true }]])
      )
      return onDemand.warning !== ''
    }

    test('a change of type counts unless the two types are stored alike', () => {
      const classes = [
        ['Text', 'Choice'],
        ['Int', 'Numeric', 'Ref:P', 'Date'],
        ['Any', 'DateTime:UTC', 'DateTime:Europe/London'],
        ['Bool'],
        ['ChoiceList'],
        ['RefList:P', 'RefList:Q']
      ]
      const pairs = (from: string, to: string[]) => to.map((type) => `${from} to ${type}`)
      const alike = classes.flatMap((types) => types.flatMap((from) => pairs(from, types)))
      const silent = classes.flat().flatMap((from) =>
        pairs(
          from,
          classes.flat().filter((type) => !warnsOn({ type: from }, { type }))
        )
      )
      expect(silent).toEqual(alike)
      expect(warnsOn({ type: 'DateTime' }, { type: 'DateTime:UTC' })).toBe(true)
    })

    test('an untyped formula column that becomes data counts, also when the spec made it untyped or a formula', () => {
      const untyped = { type: 'Any', isFormula: true }
      const toData = { isFormula: false }
      expect(warnsOn(untyped, toData)).toBe(true)
      expect(warnsOn({ type: 'Any' }, { isFormula: true, formula: '1' }, toData)).toBe(true)
      expect(warnsOn({ type: 'DateTime:UTC', isFormula: true }, { type: 'Any' }, toData)).toBe(true)
      expect(warnsOn(untyped, { type: 'DateTime:UTC' }, toData)).toBe(false)
      expect(warnsOn(untyped, { type: 'DateTime:UTC', ...toData })).toBe(false)
      expect(warnsOn({ type: 'Any' }, { formula: '1', ...toData })).toBe(false)
      expect(warnsOn({ type: 'Numeric', isFormula: true }, toData)).toBe(false)
      expect(warnsOn(untyped, { widgetOptions: '{}' })).toBe(false)
      // Grist can store a call and send no changes for it.
      const change = (info: Partial<ColumnInfo>): Call => ({
        sent: [['ModifyColumn', 'T', 'At', info]]
      })
      expect(warningOf(change({ type: 'Any' }), change(toData))).toBe(warningFor('T'))
    })

    test('a new row that access rules hide counts by the id Grist returned for it', () => {
      expect(warningOf(adds, removes)).toBe(warningFor('T'))
    })

    test('an on-demand table that takes a name another table gave up by a rename counts', () => {
      expect(warningOf(rename('Log', 'Old'), rename('T', 'Log'))).toBe(warningFor('Log'))
    })

    test('the column Grist removes from a table that showed another through a reference counts', () => {
      const changes: UserAction[] = [['RemoveColumn', 'T', 'gristHelper_Display']]
      expect(warningOf({ sent: [['RemoveTable', 'Log']], changes })).toBe(warningFor('T'))
    })

    test('the type Grist gives a reference while it renames the table it points at does not count', () => {
      const changes: UserAction[] = [['ModifyColumn', 'T', 'Ref', { type: 'Int' }]]
      expect(warningOf({ ...rename('Log', 'Old'), changes })).toBe('')
    })
  })
})

describe('a refused write leaves the trigger columns of the rows its spec had changed as they were', () => {
  const update = (tableId: string, id: number, fields: Record<string, string | number>) => ({
    op: 'update_records' as const,
    tableId,
    updates: [{ id, fields }]
  })
  const missing = update('T', 999, { K: 'z' })
  const trigger = (colId: string, formula: string, recalc: object) => ({
    op: 'add_column' as const,
    tableId: 'T',
    column: { colId, type: 'Numeric', formula, isFormula: false, ...recalc }
  })
  let docId: string
  const cells = async () => ({
    P: await sql(docId, 'SELECT * FROM P ORDER BY id'),
    T: await sql(docId, 'SELECT * FROM T ORDER BY id')
  })
  /** Grist runs a trigger formula that a refused call left waiting at the next write anyone makes. */
  const anotherWrite = () =>
    rest(env, 'POST', `/docs/${docId}/apply`, [['AddRecord', 'Log', null, { K: 'x' }]])

  beforeAll(async () => {
    docId = await createTestDoc(env, wsId, 'DocRefused')
    await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_table', tableId: 'P', columns: [{ colId: 'X', type: 'Numeric' }] },
        { op: 'add_table', tableId: 'Log', columns: [{ colId: 'K', type: 'Text' }] },
        {
          op: 'add_table',
          tableId: 'T',
          columns: [
            { colId: 'K', type: 'Text' },
            { colId: 'N', type: 'Numeric' },
            { colId: 'Item', type: 'Ref:P' },
            { colId: 'Now', type: 'Any', formula: '$Item.X' }
          ]
        },
        trigger('Price', '($N or 0) * 9', { recalcDeps: ['N'] }),
        trigger('Bought', '$Item.X * 100', { recalcDeps: ['Item'] }),
        trigger('Seen', '$Now * 1000', { recalcDeps: ['Now'] }),
        trigger('Edits', '(value or 0) + 1', { recalcWhen: 'manual' }),
        { op: 'add_records', tableId: 'P', records: [{ X: 1 }, { X: 2 }] },
        {
          op: 'add_records',
          tableId: 'T',
          records: [
            { K: 'a', N: 1, Item: 1 },
            { K: 'b', N: 2, Item: 2 }
          ]
        }
      ]
    })
    const held = { Price: [0.5, 1.5], Bought: [0.5, 1.5], Seen: [0.5, 1.5], Edits: [5, 6] }
    await withDoc(env, docId, (doc) =>
      doc.applyUserActions([['ApplyDocActions', [['BulkUpdateRecord', 'T', [1, 2], held]]]])
    )
  }, 90_000)

  const shapes: Array<[string, SpecOperations]> = [
    [
      'two updates in one operation',
      [
        {
          op: 'update_records',
          tableId: 'T',
          updates: [
            { id: 1, fields: { N: 50 } },
            { id: 999, fields: { K: 'z' } }
          ]
        }
      ]
    ],
    ['two update operations', [update('T', 1, { N: 50 }), missing]],
    ['an update in another table', [update('T', 1, { N: 50 }), update('P', 999, { X: 5 })]],
    [
      'an upsert first',
      [
        {
          op: 'upsert_records',
          tableId: 'T',
          records: [{ require: { K: 'a' }, fields: { N: 50 } }]
        },
        missing
      ]
    ],
    [
      'a referenced row removed first',
      [{ op: 'remove_records', tableId: 'P', rowIds: [1] }, missing]
    ],
    ['a referenced row changed first', [update('P', 1, { X: 7 }), missing]]
  ]
  test.each(shapes)(
    '%s',
    async (_, operations) => {
      const before = await cells()
      const refused = await runApplySpec(env, { docId, operations })
      expect(refused).toMatchObject({ success: false, reverted: { reverted: true } })
      expect(refused.message).toContain('non-existent record #999')
      await anotherWrite()
      expect(await cells()).toEqual(before)
    },
    60_000
  )

  /** Edits row 1 and row 2 in turn, each naming a column of its own, so that no two share an action. */
  const alternating = (count: number): SpecOperations => [
    {
      op: 'update_records',
      tableId: 'T',
      updates: Array.from({ length: count }, (_, i) => ({
        id: 2 - (i % 2),
        fields: Object.fromEntries([i % 2 ? ['N', i + 100] : ['K', `edit ${i}`]])
      }))
    }
  ]

  test('one token undoes every call of a spec, and brings back a trigger value that a later upsert was matched on', async () => {
    const before = await cells()
    const upsertOnPrice = {
      op: 'upsert_records' as const,
      tableId: 'T',
      records: [{ require: { Price: 77 }, fields: { K: 'new' } }]
    }
    for (const operations of [
      [update('T', 2, { N: 50 }), upsertOnPrice],
      [...alternating(40), ...alternating(30)]
    ]) {
      const applied = await runApplySpec(env, { docId, operations })
      expect(applied.success).toBe(true)
      expect(applied.undoToken?.actionNums.length).toBeGreaterThan(1)
      expect((await undo(docId, applied.undoToken)).success).toBe(true)
      await anotherWrite()
      expect(await cells()).toEqual(before)
    }
  }, 60_000)

  test('a client that stops waiting between two of the calls gets every one rolled back', async () => {
    const before = await cells()
    const controller = new AbortController()
    const { applyUserActions } = DocHandle.prototype
    let calls = 0
    const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(async function (
      this: DocHandle,
      actions
    ) {
      if (++calls === 20) controller.abort()
      return await applyUserActions.call(this, actions)
    })
    const stopped = await runApplySpec(
      env,
      { docId, operations: alternating(40) },
      controller.signal
    ).finally(() => spy.mockRestore())
    expect(stopped).toMatchObject({ success: false, reverted: { reverted: true } })
    expect(calls).toBe(20)
    await anotherWrite()
    expect(await cells()).toEqual(before)
  }, 60_000)

  test('a spec of more writes than the document’s history keeps is refused while it can still be rolled back', async () => {
    const before = await cells()
    const refused = await runApplySpec(env, { docId, operations: alternating(1001) })
    expect(refused).toMatchObject({ success: false, reverted: { reverted: true } })
    expect(refused.message).toStartWith(
      'Operation 0 (update_records) failed: the spec needs more than 1000 writes, and Grist keeps only ' +
        "the last 1000 in a document's history, so a longer spec cannot be relied on to undo. Fix: split " +
        'the spec, or put records that name the same columns next to each other in one operation, which ' +
        'sends them in one write.'
    )
    expect(await cells()).toEqual(before)
  }, 60_000)

  test('nor does an upsert that Grist refuses after adding its new rows', async () => {
    const own = await createTestDoc(env, wsId, 'DocPartWay')
    const setUp: UserAction[] = [
      ['AddTable', 'Seat', [{ id: 'Row', type: 'Text', isFormula: false }]],
      [
        'AddTable',
        'Guest',
        [
          { id: 'Name', type: 'Text', isFormula: false },
          { id: 'Seat', type: 'Ref:Seat', isFormula: false }
        ]
      ],
      ['BulkAddRecord', 'Seat', [null], { Row: ['A'] }],
      ['BulkAddRecord', 'Guest', [null], { Name: ['Ann'] }],
      ['AddReverseColumn', 'Guest', 'Seat'],
      ['ModifyColumn', 'Seat', 'Guest', { type: 'Ref:Guest' }]
    ]
    await rest(env, 'POST', `/docs/${own}/apply`, setUp)
    const refusedUpsert = (added: string, matched = 'Ann'): SpecOperations => [
      {
        op: 'upsert_records',
        tableId: 'Guest',
        records: [added, matched].map((Name) => ({ require: { Name }, fields: { Seat: 1 } }))
      }
    ]
    const upsert = refusedUpsert('Bob')
    const refused = 'Operation 0 (upsert_records) failed: [Sandbox] UniqueReferenceError UNIQUE '
    const before = await runApplySpec(env, { docId: own, operations: upsert })
    expect(before.message).toBe(`${refused}reference constraint violated. nothing to undo.`)

    await runApplySpec(env, {
      docId: own,
      operations: [
        {
          op: 'add_column',
          tableId: 'Seat',
          column: {
            colId: 'Taken',
            type: 'Int',
            formula: '$Guest.id',
            isFormula: false,
            recalcDeps: ['Guest']
          }
        },
        { op: 'update_records', tableId: 'Seat', updates: [{ id: 1, fields: { Taken: 7 } }] }
      ]
    })
    const after = await runApplySpec(env, { docId: own, operations: upsert })
    expect(after.message).toStartWith(
      `${refused}reference constraint violated. Grist applied the rollback`
    )
    await rest(env, 'POST', `/docs/${own}/apply`, [['UpdateRecord', 'Guest', 1, { Name: 'An' }]])
    expect(await sql(own, 'SELECT Taken FROM Seat')).toEqual([{ Taken: 7 }])

    const fee = { colId: 'Fee', type: 'Int', formula: '9', isFormula: false }
    await runApplySpec(env, {
      docId: own,
      operations: [
        { op: 'remove_column', tableId: 'Seat', colId: 'Taken' },
        { op: 'add_column', tableId: 'Guest', column: fee },
        update('Guest', 1, { Name: 'Ann' }),
        { op: 'add_records', tableId: 'Guest', records: [{ Name: 'Cy', Fee: 5 }] }
      ]
    })
    const removal = { op: 'remove_records' as const, tableId: 'Guest', rowIds: [2] }
    await runApplySpec(env, { docId: own, operations: [removal, ...upsert] })
    await rest(env, 'POST', `/docs/${own}/apply`, [['UpdateRecord', 'Guest', 1, { Name: 'Al' }]])
    expect(await sql(own, 'SELECT Fee FROM Guest WHERE id = 2')).toEqual([{ Fee: 5 }])

    await runApplySpec(env, { docId: own, operations: upsert })
    const corrected = { Name: 'Bob', Fee: 6 }
    await runApplySpec(env, {
      docId: own,
      operations: [{ op: 'add_records', tableId: 'Guest', records: [corrected] }]
    })
    expect(await sql(own, 'SELECT Fee FROM Guest WHERE id = 3')).toEqual([{ Fee: 6 }])

    const controller = new AbortController()
    const real = DocHandle.prototype.applyUserActions
    const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(async function (
      this: DocHandle,
      actions
    ) {
      return await real.call(this, actions).finally(() => controller.abort())
    })
    const cancelled = await runApplySpec(
      env,
      { docId: own, operations: refusedUpsert('Dee', 'Al') },
      controller.signal
    ).finally(() => spy.mockRestore())
    expect(cancelled.message).toEndWith('so check those rows after it.')

    const { call } = WsConnection.prototype
    const overlap = spyOn(WsConnection.prototype, 'call').mockImplementation(function (
      this: WsConnection,
      method,
      ...args
    ) {
      return method === 'applyUserActionsById'
        ? Promise.reject(new Error('Cannot start a bundle while one is already in progress'))
        : call.call(this, method, ...args)
    })
    const stranded = await runApplySpec(env, {
      docId: own,
      operations: [
        { op: 'add_column', tableId: 'Guest', column: { colId: 'Left', type: 'Text' } },
        ...refusedUpsert('Eve', 'Al')
      ]
    }).finally(() => overlap.mockRestore())
    expect(stranded.reverted?.reverted).toBe(false)
    expect(stranded.undoToken?.actionNums).toHaveLength(1)
  }, 60_000)

  test('nor does a refused spec that adds rows, where trigger formulas run on new rows only, leave one to run on a row with the same id', async () => {
    const own = await createTestDoc(env, wsId, 'DocNewRowsOnly')
    const price = { colId: 'Price', type: 'Numeric', formula: '9', isFormula: false }
    await runApplySpec(env, {
      docId: own,
      operations: [
        { op: 'add_table', tableId: 'T', columns: [{ colId: 'K', type: 'Text' }, price] },
        {
          op: 'add_records',
          tableId: 'T',
          records: [
            { K: 'a', Price: 0.5 },
            { K: 'b', Price: 1.5 }
          ]
        }
      ]
    })
    const prices = () => sql(own, 'SELECT Price FROM T ORDER BY id')
    const held = [{ Price: 0.5 }, { Price: 1.5 }]
    const add = (fields: Record<string, string | number>) => ({
      op: 'add_records' as const,
      tableId: 'T',
      records: [fields]
    })
    const removals: SpecOperations = [
      { op: 'remove_records', tableId: 'T', rowIds: [2] },
      { op: 'delete_where', tableId: 'T', where: { K: 'b' } }
    ]
    const upsert = {
      op: 'upsert_records' as const,
      tableId: 'T',
      records: [{ require: { K: 'c' }, fields: {} }]
    }
    for (const removal of removals) {
      for (const adding of [add({ K: 'c' }), upsert]) {
        const operations = [removal, adding, missing]
        const refused = await runApplySpec(env, { docId: own, operations })
        expect(refused).toMatchObject({ success: false, reverted: { reverted: true } })
        await rest(env, 'POST', `/docs/${own}/apply`, [['UpdateRecord', 'T', 1, { K: 'a' }]])
        expect(await prices()).toEqual(held)
      }
    }
    await runApplySpec(env, { docId: own, operations: [add({ K: 'c' }), missing] })
    await runApplySpec(env, { docId: own, operations: [add({ K: 'c', Price: 2.5 })] })
    expect(await prices()).toEqual([...held, { Price: 2.5 }])
  }, 60_000)

  test('an undo that Grist refuses part-way: the report says what can still change', async () => {
    const own = await doubling('DocUndoPartWay')
    const post = (actions: UserAction[]) => rest(env, 'POST', `/docs/${own}/apply`, actions)
    const refusal = async () => {
      const operations = [update('T', 2, { N: 20 }), update('T', 1, { N: 10, Twice: 7 })]
      const { undoToken } = await runApplySpec(env, { docId: own, operations })
      await post([['BulkRemoveRecord', 'T', [2]]])
      const message = await undo(own, undoToken).then(String, (err: Error) => err.message)
      await post([['AddRecord', 'T', 2, { N: 2 }]])
      return message
    }
    const rowOne = async () => (await sql(own, 'SELECT N, Twice FROM T ORDER BY id'))[0]
    expect(await refusal()).toMatch(
      /^Undo was refused.* with explicit operations\. At the next write to the document Grist can still run trigger formulas again on rows that this had reached before it was refused, so check those rows after it\.$/
    )
    expect(await rowOne()).toEqual({ N: 10, Twice: 20 })

    await post([['ModifyColumn', 'T', 'Twice', { formula: '' }]])
    expect(await refusal()).toMatch(/^Undo was refused.* with explicit operations\.$/)
    expect(await rowOne()).toEqual({ N: 10, Twice: 7 })
  }, 60_000)

  test('a document with no recomputing trigger column has its operations sent together, as before', async () => {
    const own = await createTestDoc(env, wsId, 'DocTogether')
    await createTable(env, own, 'T', textColumns('K', 'N'))
    await addRecords(env, own, 'T', [{ K: 'a' }, { K: 'b' }])
    const calls = async () => {
      const { applyUserActions } = DocHandle.prototype
      const sizes: number[] = []
      const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(async function (
        this: DocHandle,
        actions
      ) {
        sizes.push(actions.length)
        return await applyUserActions.call(this, actions)
      })
      const applied = await runApplySpec(env, { docId: own, operations: alternating(30) })
      spy.mockRestore()
      expect(applied.success).toBe(true)
      return sizes
    }
    expect(await calls()).toEqual([30])

    const stamp = { colId: 'Edited', type: 'Int', formula: '(value or 0) + 1', isFormula: false }
    const newRowsOnly: SpecOperations = [{ op: 'add_column', tableId: 'T', column: stamp }]
    await runApplySpec(env, { docId: own, operations: newRowsOnly })
    expect(await calls()).toEqual([30])

    await runApplySpec(env, {
      docId: own,
      operations: [
        {
          op: 'modify_column',
          tableId: 'T',
          colId: 'Edited',
          changes: { recalcWhen: 'manual' }
        }
      ]
    })
    expect(await calls()).toEqual(Array(30).fill(1))
    const edits = () => sql(own, 'SELECT Edited FROM T ORDER BY id')
    const before = await edits()
    const refused = await runApplySpec(env, {
      docId: own,
      operations: [update('T', 1, { K: 'x' }), missing]
    })
    expect(refused.success).toBe(false)
    await rest(env, 'POST', `/docs/${own}/apply`, [['AddTable', 'Log', [{ id: 'K' }]]])
    expect(await edits()).toEqual(before)

    const formula = ['ModifyColumn', 'T', 'Edited', { isFormula: true }]
    await rest(env, 'POST', `/docs/${own}/apply`, [formula])
    expect(await calls()).toEqual([30])
  }, 60_000)

  test('a schema change that Grist refuses with a later one leaves the trigger columns as they were', async () => {
    const own = await createTestDoc(env, wsId, 'DocSchemaRefused')
    const column = (colId: string, formula: string, recalcDeps?: string[]) => ({
      op: 'add_column' as const,
      tableId: 'T',
      column: {
        colId,
        type: 'Numeric',
        formula,
        isFormula: !recalcDeps,
        ...(recalcDeps ? { recalcDeps } : {})
      }
    })
    const modify = (colId: string, changes: object) => ({
      op: 'modify_column' as const,
      tableId: 'T',
      colId,
      changes
    })
    await rest(env, 'POST', `/docs/${own}/apply`, [
      ['AddTable', 'O', [{ id: 'A', type: 'Text', isFormula: false }]],
      [
        'AddTable',
        'T',
        [
          { id: 'N', type: 'Numeric', isFormula: false },
          { id: 'Mate', type: 'Ref:O', isFormula: false }
        ]
      ],
      ['AddReverseColumn', 'T', 'Mate']
    ])
    await runApplySpec(env, {
      docId: own,
      operations: [
        column('Double', '$N * 2'),
        column('Late', '$H'),
        column('OnN', '$N * 9', ['N']),
        column('OnDouble', '$Double', ['Double']),
        column('OnLate', '3', ['Late']),
        {
          op: 'add_records',
          tableId: 'T',
          records: [{ N: 1, OnN: 0.5, OnDouble: 1.5, OnLate: 2.5 }]
        }
      ]
    })
    const held = () => sql(own, 'SELECT OnN, OnDouble, OnLate FROM T')
    expect(await held()).toEqual([{ OnN: 0.5, OnDouble: 1.5, OnLate: 2.5 }])
    for (const change of [
      modify('Double', { formula: '$N * 1000' }),
      modify('N', { isFormula: true, formula: '7' }),
      { op: 'add_column' as const, tableId: 'T', column: { colId: 'H', type: 'Numeric' } }
    ]) {
      const operations = [change, modify('Mate', { isFormula: true, formula: '1' })]
      const refused = await runApplySpec(env, { docId: own, operations })
      expect(refused.success).toBe(false)
      expect(refused.message).toContain('two-way reference')
      await rest(env, 'POST', `/docs/${own}/apply`, [['AddRecord', 'O', null, { A: 'x' }]])
      expect(await held()).toEqual([{ OnN: 0.5, OnDouble: 1.5, OnLate: 2.5 }])
    }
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
    expect(result.atomicityNote).toStartWith(
      'The undoToken covers every write that Grist confirmed for this spec.'
    )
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

  test('a socket drop at the schema read after an operation keeps that operation in `applied`', async () => {
    const docId = await createTestDoc(env, wsId, 'DocReadThrow')
    await addRecords(env, docId, 'Table1', [{ A: 'x' }])
    const gone = new Error('WebSocket closed before response')
    const spies = [
      spyOn(DocHandle.prototype, 'fetchTable').mockRejectedValue(gone),
      spyOn(DocHandle.prototype, 'applyUserActionsById').mockRejectedValue(gone)
    ]
    const result = await runApplySpec(env, {
      docId,
      operations: [{ op: 'update_where', tableId: 'Table1', where: { A: 'x' }, set: { B: 'y' } }]
    }).finally(() => {
      for (const spy of spies) spy.mockRestore()
    })
    expect(result.success).toBe(false)
    expect(result.applied).toMatchObject([{ opIndex: 0, op: 'update_where', matched: 1 }])
    expect((await undo(docId, result.undoToken)).success).toBe(true)
  }, 60_000)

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
    expect(applied.message).toContain('stock empty Table1, so it and its page were removed')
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
    let undosReady = 0
    let firstMayGo = Promise.withResolvers<void>()
    const spy = spyOn(WsConnection.prototype, 'call').mockImplementation(async function (
      this: WsConnection,
      ...args
    ) {
      const turn = args[0] === 'applyUserActionsById' ? ++undosReady : 0
      if (turn === 1) await Promise.race([firstMayGo.promise, Bun.sleep(5000)])
      if (turn === 2) {
        // So Grist looks up the second undo when it has run the first but not checked it, and refuses both.
        holdReads(docId)
        await Bun.sleep(250)
        firstMayGo.resolve()
        await Bun.sleep(250)
        holdReads(docId)
        await Bun.sleep(250)
      }
      try {
        return await real.apply(this, args)
      } catch (err) {
        engineErrors.push((err as Error).message)
        throw err
      }
    })
    try {
      const deadline = Date.now() + 60_000
      for (let attempt = 0; Date.now() < deadline; attempt++) {
        const added = await runApplySpec(env, {
          docId,
          operations: [{ op: 'add_records', tableId: 'Raced', records: [{ N: attempt }] }]
        })
        const token = added.undoToken as Token
        engineErrors = []
        undosReady = 0
        firstMayGo = Promise.withResolvers<void>()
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
      throw new Error('60 seconds of concurrent undos never overlapped inside Grist')
    } finally {
      spy.mockRestore()
    }
  }, 90_000)
})

describe('a write Grist stores and then fails, because another undo overlapped it', () => {
  async function docWithTwoTables(name: string, rows = 1): Promise<string> {
    const docId = await createTestDoc(env, wsId, name)
    await createTable(env, docId, 'Mine', intColumns('N'))
    await createTable(env, docId, 'Theirs', intColumns('N'))
    await addRecords(
      env,
      docId,
      'Mine',
      Array.from({ length: rows }, () => ({ N: 1 }))
    )
    await addRecords(env, docId, 'Theirs', [{ N: 1 }])
    return docId
  }

  /**
   * Another client undoes its own change while the target call of `run` is in flight: once the document
   * shows a row in which that call stores N = `stored`, or, without `stored`, just before it stores any.
   * An undo sent sooner than that leaves the call alone, and holds one of the 10 requests Grist takes at once.
   */
  async function overlapped(
    docId: string,
    isTarget: (method: string, args: unknown[]) => boolean,
    run: () => ReturnType<typeof runApplySpec>,
    stored?: number
  ) {
    const other = await WsConnection.connect(env)
    const { docFD } = (await other.call('openDoc', docId)) as { docFD: number }
    const theirs = (await other.call('applyUserActions', docFD, [
      ['UpdateRecord', 'Theirs', 1, { N: 2 }]
    ])) as ApplyResult
    const real = WsConnection.prototype.call
    const undoTheirs = () =>
      real
        .call(other, 'applyUserActionsById', docFD, [theirs.actionNum], [theirs.actionHash], true)
        .catch(() => undefined)
    let targetSeen = false
    let engineError: string | undefined
    const spy = spyOn(WsConnection.prototype, 'call').mockImplementation(async function (
      this: WsConnection,
      method,
      ...args
    ) {
      if (targetSeen || !isTarget(method, args)) return real.call(this, method, ...args)
      targetSeen = true
      if (stored === undefined) {
        holdReads(docId)
        await Bun.sleep(500)
        undoTheirs()
      }
      const call = real.call(this, method, ...args)
      let inFlight = true
      call
        .catch((err: Error) => {
          engineError = err.message
        })
        .finally(() => {
          inFlight = false
        })
      while (stored !== undefined && inFlight) {
        const rows = await sql(docId, 'SELECT id FROM Mine WHERE N = ? LIMIT 1', [stored])
        if (rows.length > 0) break
        await Bun.sleep(1)
      }
      await undoTheirs()
      // Stored right after the call, so that the document's newest action is not the call's own.
      await undoTheirs()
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

  test.each<[string, number, number | undefined, string, RegExp]>([
    [
      'an apply: rolled back with the applies before it, though access rules censor the history',
      5000,
      7,
      'no active bundle',
      /^Operation 1 \(add_records\) failed: another undo on this document overlapped this write, so Grist stored it as action #\d+ but returned an error in place of its result\. Grist applied the rollback/
    ],
    [
      'an apply overlapped before Grist stores it: refused, and rolled back with the applies before it',
      1,
      undefined,
      "Cannot read properties of null (reading 'isDirect')",
      /^Operation 1 \(add_records\) failed: another write was in progress on this document, so Grist did not apply this one\. Grist applied the rollback/
    ]
  ])(
    '%s',
    async (_name, length, stored, gristError, message) => {
      const docId = await docWithTwoTables('DocOverlappedApply')
      await addAccessRule(docId, 'Theirs', 'rec.N == 12345', '-R')
      expect((await historyOf(docId)).censored).toBe(true)

      const deadline = Date.now() + 90_000
      while (Date.now() < deadline) {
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
                  records: Array.from({ length }, () => ({ N: 7 }))
                }
              ]
            }),
          stored
        )
        if (outcome.status === 'rejected') throw outcome.reason
        const result = outcome.value
        if (result.success) {
          expect(engineError).toBeUndefined()
          const { actionNums, actionHashes } = result.undoToken as Token
          await withDoc(env, docId, (doc) =>
            doc.applyUserActionsById(actionNums, actionHashes, true)
          )
          continue
        }
        expect(result.failedOpIndex).toBe(1)
        expect(result.reverted?.reverted).toBe(true)
        expect(await sql(docId, 'SELECT N FROM Mine')).toEqual([{ N: 1 }])
        expect(engineError).toBe(gristError)
        expect(result.message).toMatch(message)
        return
      }
      throw new Error('Grist never failed an overlapped apply in 90 seconds of overlaps')
    },
    120_000
  )

  test('an undo: reported as landed, and the token is spent', async () => {
    const docId = await docWithTwoTables('DocOverlappedUndo', 5000)
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      const changed = await runApplySpec(env, {
        docId,
        operations: [
          {
            op: 'update_where',
            tableId: 'Mine',
            where: { N: 1 },
            set: { N: 2 },
            maxRows: 5000
          }
        ]
      })
      const token = changed.undoToken as Token
      const { outcome, engineError } = await overlapped(
        docId,
        (method) => method === 'applyUserActionsById',
        () => undo(docId, token),
        1
      )
      if (outcome.status === 'rejected') throw outcome.reason
      expect(outcome.value.success).toBe(true)
      expect(await sql(docId, 'SELECT N, count(*) AS total FROM Mine GROUP BY N')).toEqual([
        { N: 1, total: 5000 }
      ])
      if (engineError !== 'no active bundle') continue

      const recordedUndo = (await historyOf(docId)).actions.find(
        (action) => action.isUndo && action.otherId === token.actionNums[0]
      )
      expect(outcome.value.undoResult?.actionNum).toBe(recordedUndo?.actionNum as number)
      await expect(undo(docId, token)).rejects.toThrow(/already records an undo of this token/)
      return
    }
    throw new Error('Grist never failed a stored undo in 90 seconds of overlaps')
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
    note: `Grist applied the rollback as action #${result.reverted?.actionNum}. Access rules can stop part of an undo without an error, and a trigger formula can run again where the undo restores a column it depends on (recalcDeps). Grist reports neither, nor the resulting values, so check the document before re-running`
  })
  expect(result.undoToken).toBeUndefined()
}, 90_000)

const { validation: grouping } = await runApplySpec(env, {
  docId: await createTestDoc(env, wsId, 'DocGroupedByLists'),
  mode: 'validate',
  operations: [
    { op: 'add_table', tableId: 'T', columns: [{ colId: 'A', type: 'ChoiceList' }] },
    { op: 'add_records', tableId: 'T', records: [{ A: ['red'] }, { A: ['blue', 'red'] }] },
    { op: 'modify_column', tableId: 'T', colId: 'A', changes: { type: 'Any' } },
    { op: 'create_page', name: 'S', widgets: [{ tableId: 'T', groupBy: ['A'] }] }
  ]
})
const groups = grouping?.structuralError === null

test('Grist has not shipped gristlabs/grist-core pull request 2884, after which the refusal to make a grouped ChoiceList Any can go', () => {
  expect(
    [grouping?.structuralError, ...(grouping?.formulaErrors ?? [])],
    'This Grist groups a summary table by a list in an Any column, so pull request 2884 has shipped. ' +
      'The refusal in assertNotGrouped can go once every supported Grist has it. Until then, remove this test.'
  ).not.toEqual([null])
})

describe.skipIf(groups)('Grist fails to group a summary table by a list in an Any column', () => {
  const FAILS = '[Sandbox] CellError KeyError in referenced cell T_summary_A['
  const RELOAD =
    'Grist failed to group a summary table, as it does by a list in a column of type Any or by an ' +
    'Attachments column, and what it holds in memory may no longer match what is stored. Until it loads ' +
    'the document again it can refuse every write, accept a write without storing it, and show refused ' +
    'writes in a read with tableId. ' +
    'Fix: before any other write or undo, have a user with edit access choose "Reload data engine" in ' +
    'Document Settings, or send POST /api/docs/{docId}/force-reload.'
  const GROUP_BY_CHOICE_LIST =
    'Before you repeat the change, make sure that it does not leave a summary table grouped by a list in a ' +
    'column of type Any. Make that column a ChoiceList instead.'
  const LISTS = [
    ['L', 'red'],
    ['L', 'blue', 'red']
  ]

  const page = {
    op: 'create_page' as const,
    name: 'S',
    widgets: [{ tableId: 'T', groupBy: ['A'] }]
  }
  const retype = (type: string) => ({
    op: 'modify_column' as const,
    tableId: 'T',
    colId: 'A',
    changes: { type }
  })
  const writeP = (B: string, id = 1) => ({
    op: 'update_records' as const,
    tableId: 'P',
    updates: [{ id, fields: { B } }]
  })
  const reload = (docId: string) => rest(env, 'POST', `/docs/${docId}/force-reload`)
  const run = (docId: string, ...operations: SpecOperations) =>
    runApplySpec(env, { docId, operations })
  const shown = async (docId: string, tableId: string, colId: string) =>
    (await records(env, docId, tableId)).map(({ fields }) => fields[colId])
  const undoRefusal = (docId: string, token: Token | undefined) =>
    undo(docId, token).then(
      () => 'undone',
      (err: Error) => err.message
    )

  async function documentOf(name: string, columns: Parameters<typeof createTable>[3]) {
    const docId = await createTestDoc(env, wsId, name)
    await createTable(env, docId, 'P', textColumns('B'))
    await addRecords(env, docId, 'P', [{ B: 'x' }])
    await createTable(env, docId, 'T', columns)
    return docId
  }
  async function listsIn(type: string, name: string) {
    const docId = await documentOf(name, [{ id: 'A', fields: { type } }])
    await addRecords(
      env,
      docId,
      'T',
      LISTS.map((A) => ({ A }))
    )
    return docId
  }

  test('it then refuses every write, and the reload and the ChoiceList that the message names put it right', async () => {
    const docId = await listsIn('ChoiceList', 'DocStuck')
    await run(docId, retype('Any'))
    const grouped = await run(docId, page)
    expect(grouped.message).toContain(FAILS)
    expect(grouped.message).toEndWith(`. ${RELOAD} ${GROUP_BY_CHOICE_LIST} nothing to undo.`)

    const refused = await run(docId, writeP('refused'))
    expect(refused.success).toBe(false)
    expect(refused.message).toContain(RELOAD)
    expect(await shown(docId, 'P', 'B')).toEqual(['refused'])
    expect(await sql(docId, 'SELECT B FROM P')).toEqual([{ B: 'x' }])

    const regrouped = await run(docId, page)
    expect(regrouped.message).toContain('OrderError Cell value not available yet')
    expect(regrouped.message).toContain(RELOAD)

    await asEditor(() => reload(docId))
    expect(await shown(docId, 'P', 'B')).toEqual(['x'])
    expect((await run(docId, retype('ChoiceList'), page, writeP('stored'))).success).toBe(true)
    expect(await shown(docId, 'T_summary_A', 'A')).toEqual(['red', 'blue'])
    expect(await sql(docId, 'SELECT B FROM P')).toEqual([{ B: 'stored' }])
  }, 90_000)

  test('after a rollback that it applied, it accepts a write and does not store it, and the message says so', async () => {
    const docId = await documentOf('DocUnstored', [
      { id: 'B', fields: { type: 'ChoiceList' } },
      { id: 'A', fields: { type: 'Any', isFormula: true, formula: '$B' } }
    ])
    const add = { op: 'add_records' as const, tableId: 'T', records: [{ B: ['red'] }] }
    const failed = await run(docId, page, writeP('unstored'), add)
    expect(failed.message).toContain(FAILS)
    expect(failed.reverted?.reverted).toBe(true)
    expect(failed.message).toContain(`${RELOAD} ${GROUP_BY_CHOICE_LIST} Grist applied the rollback`)

    expect((await run(docId, writeP('unstored'))).success).toBe(true)
    expect(await shown(docId, 'P', 'B')).toEqual(['unstored'])
    expect(await sql(docId, 'SELECT B FROM P')).toEqual([{ B: 'x' }])

    await reload(docId)
    expect((await run(docId, writeP('unstored'))).success).toBe(true)
    expect(await sql(docId, 'SELECT B FROM P')).toEqual([{ B: 'unstored' }])
  }, 90_000)

  test('an undo that brings the Any column back is refused until the widgets are removed, as its message says', async () => {
    const docId = await listsIn('Any', 'DocStuckUndo')
    const { undoToken } = await run(docId, retype('ChoiceList'))
    await run(docId, page)
    const message = await undoRefusal(docId, undoToken)
    expect(message).toContain(FAILS)
    expect(message).toEndWith(
      `. ${RELOAD} Then pass the same token again. If it fails in the same way, reload again, remove the ` +
        'widgets that show the summary table, and pass the token once more. If Grist then refuses it ' +
        'because the summary table is gone, revert the changes with explicit operations.'
    )
    await reload(docId)
    expect(await undoRefusal(docId, undoToken)).toBe(message)
    await reload(docId)
    const [view] = await sql<{ id: number }>(docId, "SELECT id FROM _grist_Views WHERE name = 'S'")
    const removed = await run(docId, { op: 'remove_page', viewRef: view?.id as number })
    expect(removed.success).toBe(true)
    expect((await undo(docId, undoToken)).success).toBe(true)
    expect(await shown(docId, 'T', 'A')).toEqual(LISTS)
  }, 90_000)

  test('a rollback that brings the Any column back is refused, and the message says how to load the document again', async () => {
    const docId = await listsIn('Any', 'DocStuckRollback')
    await run(docId, page)
    const failed = await run(docId, retype('ChoiceList'), writeP('y', 999))
    expect(failed.reverted?.note).toContain(FAILS)
    expect(failed.message).toContain(
      `non-existent record #999. ${RELOAD} compensating undo failed: ${FAILS}`
    )
    expect(failed.undoToken).toBeDefined()
  }, 90_000)

  test('a summary table that another client grouped by an Attachments column fails the same way, and the message names its widgets', async () => {
    const docId = await documentOf('DocStuckFiles', [{ id: 'A', fields: { type: 'Attachments' } }])
    const [column] = await sql<{ id: number; parentId: number }>(
      docId,
      "SELECT c.id, c.parentId FROM _grist_Tables_column c JOIN _grist_Tables t ON c.parentId = t.id WHERE t.tableId = 'T' AND c.colId = 'A'"
    )
    await rest(env, 'POST', `/docs/${docId}/apply`, [
      ['CreateViewSection', column?.parentId, 0, 'record', [column?.id], null]
    ])
    const failed = await run(docId, { op: 'add_records', tableId: 'T', records: [{}] })
    expect(failed.message).toContain("unhashable type: 'RecordSet'")
    expect(failed.message).toEndWith(
      `. ${RELOAD} Before you repeat the change, remove any widgets that show the summary table, because ` +
        'Grist cannot group by an Attachments column. nothing to undo.'
    )
  }, 90_000)

  test('validate says what to change, and leaves out the reload that the document does not need', async () => {
    const docId = await listsIn('ChoiceList', 'DocStuckValidate')
    const { validation } = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [retype('Any'), page]
    })
    expect(validation?.structuralError).toContain(FAILS)
    expect(validation?.structuralError).toEndWith(`].A. ${GROUP_BY_CHOICE_LIST}`)
    expect((await run(docId, writeP('stored'))).success).toBe(true)
    expect(await sql(docId, 'SELECT B FROM P')).toEqual([{ B: 'stored' }])
  }, 90_000)
})
