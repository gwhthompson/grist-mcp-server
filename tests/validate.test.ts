/**
 * Live validate-lane tests (step 3) — src/validate.ts against Docker Grist
 * 1.7.14. Locks the V4 fork semantics as regressions: the trunk never sees the
 * batches, formula errors come back explained, a mid-replay sandbox rejection is
 * a result rather than an exception, and the fork is always torn down.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { validateActions } from '../src/validate.js'
import { type UserAction, WsConnection } from '../src/ws.js'
import { createTestDoc, createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number
let docId: string

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsValidate')
  docId = await createTestDoc(env, wsId)
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
})

/**
 * How openDoc answers for a fork id — the only real deletion check, since
 * GET /docs/:forkId still 200s by resolving against the trunk.
 */
async function openForkOutcome(forkDocId: string): Promise<string> {
  const conn = await WsConnection.connect(env)
  try {
    await conn.openDoc(forkDocId)
    return 'opened'
  } catch (err) {
    return (err as Error).message
  } finally {
    conn.close()
  }
}

async function trunkHasTable(tableId: string): Promise<boolean> {
  const { tables } = await rest<{ tables: Array<{ id: string }> }>(
    env,
    'GET',
    `/docs/${docId}/tables`
  )
  return tables.some((t) => t.id === tableId)
}

describe('validateActions', () => {
  test('clean batches: no findings, trunk untouched, fork deleted', async () => {
    const batches: UserAction[][] = [
      [
        [
          'AddTable',
          'People',
          [
            { id: 'Name', type: 'Text', isFormula: false, formula: '' },
            { id: 'Shout', type: 'Any', isFormula: true, formula: '$Name.upper()' }
          ]
        ]
      ],
      [['AddRecord', 'People', null, { Name: 'ada' }]]
    ]

    const result = await validateActions(env, docId, batches)

    expect(result.ok).toBe(true)
    expect(result.failure).toBeNull()
    expect(result.findings).toEqual([])
    expect(result.scannedTables).toEqual(['People'])
    expect(await trunkHasTable('People')).toBe(false)
    expect(await openForkOutcome(result.forkDocId)).toMatch(/fork not found/)
  }, 60_000)

  test('bad formula: finding carries table/col/rowIds + traceback naming the symbol', async () => {
    const batches: UserAction[][] = [
      [
        [
          'AddTable',
          'Broken',
          [
            { id: 'A', type: 'Numeric', isFormula: false, formula: '' },
            { id: 'Bad', type: 'Any', isFormula: true, formula: 'unknown_variable + 1' }
          ]
        ]
      ],
      [['AddRecord', 'Broken', null, { A: 1 }]]
    ]

    const result = await validateActions(env, docId, batches)

    expect(result.ok).toBe(false)
    expect(result.failure).toBeNull()
    const finding = result.findings.find((f) => f.colId === 'Bad')
    expect(finding).toBeDefined()
    expect(finding?.tableId).toBe('Broken')
    expect(finding?.count).toBe(1)
    expect(finding?.rowIds).toEqual([1])
    expect(finding?.name).toBe('NameError')
    expect(`${finding?.message}\n${finding?.traceback}`).toContain('unknown_variable')
    expect(await trunkHasTable('Broken')).toBe(false)
    expect(await openForkOutcome(result.forkDocId)).toMatch(/fork not found/)
  }, 60_000)

  test('200 errored rows collapse to one finding: count 200, a 10-row ascending sample', async () => {
    const n = 200
    const batches: UserAction[][] = [
      [
        [
          'AddTable',
          'Many',
          [
            { id: 'A', type: 'Numeric', isFormula: false, formula: '' },
            { id: 'Bad', type: 'Any', isFormula: true, formula: 'unknown_variable + $A' }
          ]
        ]
      ],
      [
        [
          'BulkAddRecord',
          'Many',
          new Array(n).fill(null),
          { A: Array.from({ length: n }, (_, i) => i) }
        ]
      ]
    ]

    const result = await validateActions(env, docId, batches)

    expect(result.ok).toBe(false)
    expect(result.findings).toHaveLength(1)
    const [finding] = result.findings
    expect(finding?.tableId).toBe('Many')
    expect(finding?.colId).toBe('Bad')
    expect(finding?.name).toBe('NameError')
    expect(finding?.count).toBe(n)
    expect(finding?.rowIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(finding?.traceback).toContain('unknown_variable')
    // The whole report stays small no matter how many rows share the defect.
    expect(JSON.stringify(result).length).toBeLessThan(10_000)
    expect(await openForkOutcome(result.forkDocId)).toMatch(/fork not found/)
  }, 60_000)

  test('two broken columns: one finding per column', async () => {
    const batches: UserAction[][] = [
      [
        [
          'AddTable',
          'TwoBad',
          [
            { id: 'A', type: 'Numeric', isFormula: false, formula: '' },
            { id: 'Bad1', type: 'Any', isFormula: true, formula: 'unknown_variable' },
            { id: 'Bad2', type: 'Any', isFormula: true, formula: '1 / 0' }
          ]
        ]
      ],
      [['BulkAddRecord', 'TwoBad', [null, null, null], { A: [1, 2, 3] }]]
    ]

    const result = await validateActions(env, docId, batches)

    const summary = result.findings
      .map((f) => [f.colId, f.name, f.count, f.rowIds])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    expect(summary).toEqual([
      ['Bad1', 'NameError', 3, [1, 2, 3]],
      ['Bad2', 'ZeroDivisionError', 3, [1, 2, 3]]
    ])
  }, 60_000)

  test('one column raising two exception classes: one finding per class with its own rows', async () => {
    const batches: UserAction[][] = [
      [
        [
          'AddTable',
          'Split',
          [
            { id: 'A', type: 'Numeric', isFormula: false, formula: '' },
            {
              id: 'Bad',
              type: 'Any',
              isFormula: true,
              formula: '1 / $A if $A < 100 else $A + "x"'
            }
          ]
        ]
      ],
      [['BulkAddRecord', 'Split', [null, null, null, null, null], { A: [0, 100, 0, 100, 0] }]]
    ]

    const result = await validateActions(env, docId, batches)

    const summary = result.findings
      .map((f) => [f.colId, f.name, f.count, f.rowIds])
      .sort((a, b) => String(a[1]).localeCompare(String(b[1])))
    expect(summary).toEqual([
      ['Bad', 'TypeError', 2, [2, 4]],
      ['Bad', 'ZeroDivisionError', 3, [1, 3, 5]]
    ])
    for (const f of result.findings) expect(f.traceback).toContain(f.name)
  }, 60_000)

  test('a fork docId is refused upfront with the trunk id spelled out', async () => {
    await expect(validateActions(env, `${docId}~abc123~1`, [])).rejects.toThrow(
      new RegExp(`already a fork.*${docId}`, 's')
    )
  })

  test('mid-replay sandbox rejection is a result, not a throw; later batches never run', async () => {
    const batches: UserAction[][] = [
      [
        ['AddTable', 'Mid', [{ id: 'A', type: 'Numeric', isFormula: false, formula: '' }]],
        ['AddRecord', 'Mid', null, { A: 1 }]
      ],
      [['UpdateRecord', 'Mid', 99999, { A: 2 }]],
      [['AddTable', 'NeverRuns', [{ id: 'B', type: 'Numeric', isFormula: false, formula: '' }]]]
    ]

    const result = await validateActions(env, docId, batches)

    expect(result.ok).toBe(false)
    expect(result.failure?.batchIndex).toBe(1)
    expect(result.failure?.message).toMatch(/\[Sandbox\].*non-existent record/)
    // Batch 0 applied and was scanned clean; batch 2 never ran.
    expect(result.scannedTables).toEqual(['Mid'])
    expect(result.findings).toEqual([])
    expect(await openForkOutcome(result.forkDocId)).toMatch(/fork not found/)
  }, 60_000)
})
