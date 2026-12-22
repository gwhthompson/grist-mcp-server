/**
 * Live transport-spine tests (step 1) — src/env.ts, src/rest.ts, src/ws.ts
 * against Docker Grist 1.7.14. Locks the step-0 probe facts as regressions:
 * parseStrings hardcoded (P1), sandbox-error envelope (A2), bundled one-call
 * undo with hash enforcement (A3), fork lane incl. cleanup order (V4).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { RestError, rest } from '../src/rest.js'
import { type DocHandle, type UserAction, WsConnection, withDoc } from '../src/ws.js'
import { createTestDoc, createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number
let docId: string

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsTransport')
  docId = await createTestDoc(env, wsId)
  await rest(env, 'POST', `/docs/${docId}/apply`, [
    ['AddTable', 'T1', [{ id: 'N', type: 'Numeric', isFormula: false, formula: '' }]]
  ])
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
})

describe('rest', () => {
  test('GET /orgs answers with the example org', async () => {
    const orgs = await rest<Array<{ domain: string }>>(env, 'GET', '/orgs')
    expect(orgs.some((o) => o.domain === 'example')).toBe(true)
  })

  test('errors carry status + body', async () => {
    expect.assertions(2)
    try {
      await rest(env, 'GET', '/docs/aaaaaaaaaaaaaaaaaaaaaa')
    } catch (err) {
      expect(err).toBeInstanceOf(RestError)
      expect((err as RestError).status).toBe(404)
    }
  })
})

describe('ws', () => {
  test('openDoc exposes the meta tables', async () => {
    await withDoc(env, docId, async (doc) => {
      expect(Object.keys(doc.meta)).toContain('_grist_Tables_column')
      expect(Object.keys(doc.meta)).toContain('_grist_Views')
    })
  })

  test('withDoc closes the document before its socket, so Grist can unload it', async () => {
    const closeSpy = spyOn(WsConnection.prototype, 'close').mockImplementation(() => undefined)
    let doc: DocHandle
    let conn: WsConnection
    try {
      ;[doc, conn] = await withDoc(env, docId, async (...opened) => opened)
    } finally {
      closeSpy.mockRestore()
    }
    // The socket is still open here, so this refusal is Grist's own answer.
    await expect(doc.fetchTable('T1')).rejects.toThrow(/docFD/)
    conn.close()
  })

  test('a refused API key: Grist drops the socket as it does for a restart, and the message names both', async () => {
    await expect(
      withDoc({ ...env, apiKey: 'not-a-real-key' }, docId, async () => undefined)
    ).rejects.toThrow(
      /closed the WebSocket .* before its handshake.*invalid or revoked GRIST_API_KEY.*it restarts/
    )
  })

  test('P1 lock: applyUserActions parses rich strings (parseStrings hardcoded)', async () => {
    await withDoc(env, docId, async (doc) => {
      const applied = await doc.applyUserActions([['AddRecord', 'T1', null, { N: '$5' }]])
      const rowId = applied.retValues[0] as number
      const typed = await rest<{ records: Array<{ id: number; fields: { N: unknown } }> }>(
        env,
        'GET',
        `/docs/${docId}/tables/T1/records?cellFormat=typed`
      )
      expect(typed.records.find((r) => r.id === rowId)?.fields.N).toBe(5)
    })
  })

  test('A2 lock: sandbox errors surface as [Sandbox] text', async () => {
    await withDoc(env, docId, async (doc) => {
      expect(doc.applyUserActions([['UpdateRecord', 'T1', 99999, { N: 1 }]])).rejects.toThrow(
        /\[Sandbox\].*non-existent record/
      )
    })
  })

  test('A3 lock: bundle → one-call undo by id+hash; hash enforced', async () => {
    await withDoc(env, docId, async (doc) => {
      await doc.startBundle()
      const a = await doc.applyUserActions([['AddRecord', 'T1', null, { N: 100 }]])
      const b = await doc.applyUserActions([['AddRecord', 'T1', null, { N: 200 }]])
      await doc.stopBundle()

      const before = await rest<{ records: unknown[] }>(
        env,
        'GET',
        `/docs/${docId}/tables/T1/records`
      )
      const undone = await doc.applyUserActionsById(
        [a.actionNum, b.actionNum],
        [a.actionHash as string, b.actionHash as string],
        true
      )
      expect(undone.isModification).toBe(true)
      const after = await rest<{ records: unknown[] }>(
        env,
        'GET',
        `/docs/${docId}/tables/T1/records`
      )
      expect(after.records.length).toBe(before.records.length - 2)

      expect(doc.applyUserActionsById([a.actionNum], ['0'.repeat(64)], true)).rejects.toThrow(
        /Hash mismatch/
      )
    })
  })

  test('fetchPythonCode returns the engine schema view, and a failed read throws', async () => {
    await withDoc(env, docId, async (doc) => {
      const code = await doc.fetchPythonCode()
      expect(code).toContain('class T1')
      expect(code).toContain('grist.Numeric()')
      await doc.closeDoc()
      await expect(doc.fetchPythonCode()).rejects.toThrow('Invalid docFD')
    })
  })

  test('V4 lock: fork → apply → [E] scan → traceback → closeDoc → DELETE', async () => {
    await withDoc(env, docId, async (doc, conn) => {
      const fork = await doc.fork()
      expect(fork.docId).toContain('~')

      const forkDoc = await conn.openDoc(fork.docId)
      await forkDoc.applyUserActions([
        [
          'AddTable',
          'T2',
          [
            { id: 'A', type: 'Numeric', isFormula: false, formula: '' },
            { id: 'Bad', type: 'Any', isFormula: true, formula: 'unknown_variable + 1' }
          ]
        ],
        ['AddRecord', 'T2', null, { A: 1 }]
      ])

      const tableData = await forkDoc.fetchTable('T2')
      const [, , rowIds, colValues] = tableData
      const badCell = colValues.Bad?.[0]
      expect(Array.isArray(badCell) && badCell[0] === 'E').toBe(true)

      const fe = (await forkDoc.getFormulaError('T2', 'Bad', rowIds[0] as number)) as unknown[]
      expect(String(fe[2])).toContain('unknown_variable')

      // Cleanup order is load-bearing: close our handle BEFORE deleting the fork.
      await forkDoc.closeDoc()
      await rest(env, 'DELETE', `/docs/${fork.docId}`)
      expect(conn.openDoc(fork.docId)).rejects.toThrow(/fork not found/)

      // Trunk untouched.
      const trunkTables = await rest<{ tables: Array<{ id: string }> }>(
        env,
        'GET',
        `/docs/${docId}/tables`
      )
      expect(trunkTables.tables.some((t) => t.id === 'T2')).toBe(false)
    })
  }, 60_000)
})

/** 1.7.20: what an apply did reaches the applying socket before the apply's own answer. */
describe('what an apply changed (docUserAction frames)', () => {
  let ordersDoc: string
  const E = (name: string) => ['E', name]
  /** The data and schema changes, without the `_grist_` metadata rows beside them. */
  const changed = async (actions: UserAction[], id = ordersDoc) =>
    withDoc(env, id, async (doc) =>
      (await doc.applyUserActions(actions)).changes?.filter(
        ([, tableId]) => !String(tableId).startsWith('_grist_')
      )
    )

  beforeAll(async () => {
    ordersDoc = await createTestDoc(env, wsId, 'DocChanges')
    await rest(env, 'POST', `/docs/${ordersDoc}/apply`, [
      [
        'AddTable',
        'Orders',
        [
          { id: 'Region', type: 'Text' },
          { id: 'Qty', type: 'Int' },
          { id: 'Per', type: 'Any', isFormula: true, formula: '10 / $Qty' }
        ]
      ],
      [
        'AddTable',
        'Totals',
        [
          {
            id: 'All',
            type: 'Any',
            isFormula: true,
            formula: 'sum(o.Qty for o in Orders.all)'
          }
        ]
      ],
      ['AddRecord', 'Totals', null, {}],
      // Orders is table 2 of a new document and Region column 6: a summary by region.
      ['CreateViewSection', 2, 0, 'record', [6], null]
    ])
  }, 60_000)

  test('stored and calculated cells of every table, an error as ["E", class]', async () => {
    const changes = await changed([
      ['BulkAddRecord', 'Orders', [null, null], { Region: ['North', 'North'], Qty: [5, 0] }]
    ])
    expect(changes).toContainEqual([
      'BulkUpdateRecord',
      'Orders',
      [1, 2],
      { Per: [2, E('ZeroDivisionError')] }
    ])
    expect(changes).toContainEqual(['UpdateRecord', 'Totals', 1, { All: 5 }])
    expect(changes?.some(([, tableId]) => tableId === 'Orders_summary_Region')).toBe(true)
    // A cell that leaves error arrives as its value.
    expect(await changed([['UpdateRecord', 'Orders', 2, { Qty: 2 }]])).toContainEqual([
      'UpdateRecord',
      'Orders',
      2,
      { Per: 5 }
    ])
  })

  test('renames carry both ids and no cells; a removal carries the errors it causes elsewhere', async () => {
    expect(await changed([['RenameColumn', 'Orders', 'Per', 'Each']])).toEqual([
      ['RenameColumn', 'Orders', 'Per', 'Each']
    ])
    expect(await changed([['RenameTable', 'Totals', 'Sums']])).toEqual([
      ['RenameTable', 'Totals', 'Sums']
    ])
    const removed = await changed([['RemoveColumn', 'Orders', 'Qty']])
    expect(removed).toContainEqual(['RemoveColumn', 'Orders', 'Qty'])
    expect(removed).toContainEqual(['UpdateRecord', 'Sums', 1, { All: E('AttributeError') }])
    expect(await changed([['RemoveTable', 'Sums']])).toEqual([['RemoveTable', 'Sums']])
  })

  test('one broken formula for another of the same class sends no cell', async () => {
    await changed([['AddColumn', 'Orders', 'Bad', { type: 'Any', formula: '1/0' }]])
    const changes = await changed([['ModifyColumn', 'Orders', 'Bad', { formula: '2/0' }]])
    expect(changes?.map(([name]) => name)).toEqual(['ModifyColumn'])
  })

  test('nothing changed: empty without access rules, none at all with them; another socket is not ours', async () => {
    const same: UserAction[] = [['UpdateRecord', 'Orders', 1, { Region: 'North' }]]
    expect(await changed(same)).toEqual([])
    await withDoc(env, ordersDoc, async (_doc, other) => {
      await changed([['UpdateRecord', 'Orders', 1, { Region: 'South' }]])
      await other.call('fetchTable', 0, 'Orders')
      expect(other.ownActions.size).toBe(0)
    })
    await rest(env, 'POST', `/docs/${ordersDoc}/apply`, [
      ['AddRecord', '_grist_ACLResources', -1, { tableId: 'Orders', colIds: '*' }],
      [
        'AddRecord',
        '_grist_ACLRules',
        null,
        { resource: -1, aclFormula: 'rec.Region == "Hidden"', permissionsText: '-R' }
      ]
    ])
    expect(await changed([['UpdateRecord', 'Orders', 1, { Region: 'South' }]])).toBeUndefined()
  })

  test('an access filter that fails sends { error } for an action Grist has stored', async () => {
    const id = await createTestDoc(env, wsId, 'DocErrorFrame')
    await withDoc(env, id, async (doc, conn) => {
      await doc.applyUserActions([
        ['AddRecord', 'Table1', null, { A: 'x' }],
        ['AddRecord', '_grist_ACLResources', -1, { tableId: 'Table1', colIds: '*' }],
        [
          'AddRecord',
          '_grist_ACLRules',
          null,
          { resource: -1, aclFormula: 'rec.A != user.Email', permissionsText: '-R' }
        ]
      ])
      const { isModification, changes } = await doc.applyUserActions([
        ['AddColumn', 'Table1', 'F', { type: 'Any', formula: '$A + "y"' }]
      ])
      expect([...conn.ownActions.values()]).toEqual([{ error: expect.any(String) }] as never)
      expect({ isModification, changes }).toEqual({ isModification: true, changes: undefined })
    })
  })

  test('a fork shut down under its session closes the whole socket', async () => {
    const fork = await withDoc(env, docId, async (doc, conn) => {
      const { docId: forkId } = await doc.fork()
      const forkDoc = await conn.openDoc(forkId)
      await rest(env, 'POST', `/docs/${forkId}/force-reload`)
      await expect(forkDoc.fetchTable('T1')).rejects.toThrow(/closed/)
      return forkId
    })
    await rest(env, 'DELETE', `/docs/${fork}`)
  })
})

describe('client cancellation (env.signal)', () => {
  const aborted = () => {
    const ac = new AbortController()
    ac.abort('user cancelled')
    return { ...env, signal: ac.signal }
  }

  test('rest: an already-cancelled request never leaves the process', async () => {
    expect(rest(aborted(), 'GET', '/orgs')).rejects.toThrow(/cancelled by the client/)
  })

  test('ws: connect refuses an already-cancelled request', async () => {
    expect(WsConnection.connect(aborted())).rejects.toThrow(/cancelled by the client/)
  })

  test('ws: a cancel mid-call rejects the pending call and every later one', async () => {
    const ac = new AbortController()
    const conn = await WsConnection.connect({ ...env, signal: ac.signal })
    const inFlight = conn.call('openDoc', docId)
    ac.abort()
    expect(inFlight).rejects.toThrow(/cancelled by the client/)
    expect(conn.call('openDoc', docId)).rejects.toThrow(/cancelled by the client/)
  })

  test('ws: a connection closed normally stops listening to its signal', async () => {
    const ac = new AbortController()
    const conn = await WsConnection.connect({ ...env, signal: ac.signal })
    conn.close()
    // Aborting after close must not throw or touch the closed socket.
    expect(() => ac.abort()).not.toThrow()
    expect(conn.call('openDoc', docId)).rejects.toThrow(/closed/)
  })
})

describe('closed-socket guard', () => {
  test('call() on a closed connection rejects instead of hanging forever', async () => {
    // send() on a non-OPEN WebSocket is silently discarded (WHATWG), and the close
    // event has already drained the pending map — without the readyState guard this
    // promise would never settle and the tool call would hang the MCP client.
    const conn = await WsConnection.connect(env)
    conn.close()
    // No "retry": the caller decides that, and a write's caller must not re-run its spec.
    expect(conn.call('openDoc', docId)).rejects.toThrow(
      /^WS openDoc: the connection to Grist closed before this request was sent$/
    )
  })
})
