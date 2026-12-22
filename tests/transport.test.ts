/**
 * Live transport-spine tests (step 1) — src/env.ts, src/rest.ts, src/ws.ts
 * against Docker Grist 1.7.14. Locks the step-0 probe facts as regressions:
 * parseStrings hardcoded (P1), sandbox-error envelope (A2), bundled one-call
 * undo with hash enforcement (A3), fork lane incl. cleanup order (V4).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { RestError, rest } from '../src/rest.js'
import { type DocHandle, WsConnection, withDoc } from '../src/ws.js'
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

  test('fetchPythonCode returns the engine schema view', async () => {
    await withDoc(env, docId, async (doc) => {
      const code = await doc.fetchPythonCode()
      expect(code).toContain('class T1')
      expect(code).toContain('grist.Numeric()')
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
