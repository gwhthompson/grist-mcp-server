/**
 * A change of column type stores what Grist's own interface stores, against Docker Grist. The values
 * expected here were compared with the interface's own action sequence sent raw.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, runApplySpec } from '../src/tools/apply-spec.js'
import { DocHandle, metaRows, withDoc } from '../src/ws.js'
import {
  asEditor,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace,
  typedRecords
} from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number
let docId: string

const FEB_1 = Date.parse('2026-02-01') / 1000
const JAN_31 = FEB_1 - 86400
const GBP = { numMode: 'currency', currency: 'GBP', decimals: 2 }

type SpecOperations = Exclude<ApplySpecParams['operations'], string | undefined>

const apply = (operations: ApplySpecParams['operations']) =>
  runApplySpec(env, { docId, operations })
const modify = (tableId: string, colId: string, changes: Record<string, unknown>) => ({
  op: 'modify_column' as const,
  tableId,
  colId,
  changes
})
const raw = (actions: unknown[]) => rest(env, 'POST', `/docs/${docId}/apply?noparse=1`, actions)
const reopen = () => rest(env, 'POST', `/docs/${docId}/force-reload`)
/** A table whose column A holds the values exactly as given. */
const tableOf = async (tableId: string, fields: Record<string, unknown>, values: unknown[]) => {
  const { widgetOptions, ...rest } = fields
  const options = widgetOptions ? { widgetOptions: JSON.stringify(widgetOptions) } : {}
  await createTable(env, docId, tableId, [{ id: 'A', fields: { ...rest, ...options } }])
  const rowIds = values.map((_, i) => i + 1)
  await raw([
    ['BulkAddRecord', tableId, rowIds, {}],
    ['ApplyDocActions', [['BulkUpdateRecord', tableId, rowIds, { A: values }]]]
  ])
}
const cells = async (tableId: string) =>
  (await typedRecords(env, docId, tableId)).records.map(({ fields }) => fields.A)
const column = (tableId: string, colId = 'A') =>
  withDoc(env, docId, async (doc) => {
    const table = metaRows(await doc.fetchTable('_grist_Tables')).find((t) => t.tableId === tableId)
    return metaRows(await doc.fetchTable('_grist_Tables_column')).find(
      (c) => c.parentId === table?.id && c.colId === colId
    )
  })
const sql = async (statement: string) =>
  (
    await rest<{ records: Array<{ fields: Record<string, unknown> }> }>(
      env,
      'POST',
      `/docs/${docId}/sql`,
      { sql: statement }
    )
  ).records.map(({ fields }) => fields)
/** Each cell of column A as SQLite holds it. */
const stored = async (tableId: string) =>
  (await sql(`SELECT typeof(A) || ' ' || quote(A) AS cell FROM ${tableId} ORDER BY id`)).map(
    ({ cell }) => String(cell)
  )
const groupByA = (tableId: string) => ({
  op: 'create_page' as const,
  name: `By ${tableId}`,
  widgets: [{ tableId, widgetType: 'grid' as const, groupBy: ['A'] }]
})
const optionsOf = async (tableId: string) =>
  JSON.parse(String((await column(tableId))?.widgetOptions))

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsRetype')
  docId = await createTestDoc(env, wsId)
  await createTable(env, docId, 'People', [
    { id: 'Name', fields: { type: 'Text' } },
    { id: 'Pay', fields: { type: 'Numeric', widgetOptions: JSON.stringify(GBP) } }
  ])
  await createTable(env, docId, 'Cities', [{ id: 'Name', fields: { type: 'Text' } }])
  await raw([
    ['BulkAddRecord', 'People', [1, 2], { Name: ['Alice', 'Bob'], Pay: [5.5, 1234] }],
    ['BulkAddRecord', 'Cities', [1, 2], { Name: ['Paris', 'Alice'] }]
  ])
}, 60_000)

afterAll(async () => {
  if (wsId) await deleteWorkspace(env, wsId)
})

describe('a type change converts the values as Grist’s interface does', () => {
  const CHANGES: Array<[Record<string, unknown>, unknown[], Record<string, unknown>, unknown[]]> = [
    [{ type: 'ChoiceList' }, [['L', 'VIP', 'New'], null], { type: 'Text' }, ['VIP, New', '']],
    [{ type: 'Date' }, [FEB_1, null], { type: 'Text' }, ['2026-02-01', '']],
    [
      { type: 'Date', widgetOptions: { dateFormat: 'DD/MM/YYYY' } },
      [FEB_1],
      { type: 'Text', widgetOptions: { dateFormat: 'MM/DD/YYYY' } },
      ['01/02/2026']
    ],
    [{ type: 'Bool' }, [true, false], { type: 'Text' }, ['true', 'false']],
    [{ type: 'Numeric', widgetOptions: GBP }, [5.5], { type: 'Text' }, ['£5.50']],
    [{ type: 'Text' }, ['1,234', '$5.00', 'soon'], { type: 'Numeric' }, [1234, 5, 'soon']],
    [
      { type: 'Text' },
      ['a, b', 'c'],
      { type: 'ChoiceList' },
      [
        ['L', 'a', 'b'],
        ['L', 'c']
      ]
    ],
    [
      { type: 'Text' },
      ['31/01/2026', '01/02/2026'],
      { type: 'Date', widgetOptions: { dateFormat: 'DD/MM/YYYY' } },
      [
        ['d', JAN_31],
        ['d', FEB_1]
      ]
    ],
    [{ type: 'Int' }, [2, 5], { type: 'Ref:People' }, [['R', 'People', 2], '5']],
    [{ type: 'Text' }, ['Bob'], { type: 'Ref:People', visibleCol: 'Name' }, [['R', 'People', 2]]],
    [{ shows: 'Name', type: 'Ref:People' }, [1, 0], { type: 'Text' }, ['Alice', '']],
    [{ shows: 'Pay', type: 'Ref:People' }, [1], { type: 'Numeric' }, [5.5]],
    [
      { shows: 'Name', type: 'Ref:People' },
      [1, 2],
      { type: 'Ref:Cities', visibleCol: 'Name' },
      [['R', 'Cities', 2], 'Bob']
    ],
    [
      { shows: 'Name', type: 'RefList:People' },
      [
        ['L', 2],
        ['L', 1, 2]
      ],
      { type: 'Ref:People' },
      [['R', 'People', 2], 'Alice, Bob']
    ]
  ]

  test('in validate and in one spec, which undo and a later failure restore', async () => {
    for (const [i, [{ shows, ...fields }, before]] of CHANGES.entries()) {
      await tableOf(`T${i}`, fields, before)
      if (!shows) continue
      const [own, shown] = [await column(`T${i}`), await column('People', String(shows))]
      await raw([
        ['SetDisplayFormula', `T${i}`, null, own?.id, `$A.${shows}`],
        ['UpdateRecord', '_grist_Tables_column', own?.id, { visibleCol: shown?.id }]
      ])
    }
    // One at a time: Grist refuses more than ten requests on a document at once.
    const all = async () => {
      const read: unknown[][] = []
      for (const i of CHANGES.keys()) read.push(await cells(`T${i}`))
      return read
    }
    const before = await all()
    const operations = CHANGES.map(([, , changes], i) => modify(`T${i}`, 'A', changes))

    const { validation } = await runApplySpec(env, { docId, operations, mode: 'validate' })
    expect(validation?.structuralError).toBeNull()
    expect(validation?.formulaErrors.map(({ tableId, message }) => [tableId, message])).toEqual([
      ['T12', expect.stringContaining('Invalid Ref: Bob')],
      ['T13', expect.stringContaining('Invalid Ref: Alice, Bob')]
    ])
    const UNREAD: Array<[number, string]> = [
      [5, '1 cell(s) hold text and no Numeric value'],
      [8, '1 cell(s) hold text and no Ref:People value'],
      [12, '1 cell(s) hold text and no Ref:Cities value'],
      [13, '1 cell(s) hold text and no Ref:People value']
    ]
    expect(validation?.note).toBe(
      UNREAD.map(([i, cells]) => `Operation ${i} (modify_column): ${cells}.`).join(' ')
    )
    const failed = await apply([...operations, modify('T0', 'Nope', { label: 'x' })])
    expect(failed.success).toBe(false)
    expect(await all()).toEqual(before)

    const { success, applied, undoToken } = await apply(operations)
    expect(success).toBe(true)
    expect(await all()).toEqual(CHANGES.map(([, , , after]) => after))
    const unread = (applied ?? []).map(({ summary }) => summary).filter((s) => s.includes('text'))
    expect(unread).toEqual(UNREAD.map(([i, cells]) => `Modified column T${i}.A (${cells})`))
    await runApplySpec(env, { docId, mode: 'undo', undoToken })
    expect(await all()).toEqual(before)
  }, 120_000)

  test('also when the same spec gave an untyped column its first value', async () => {
    await raw([['AddEmptyTable', 'Blank']])
    const { success } = await apply([
      { op: 'add_records', tableId: 'Blank', records: [{ A: '31/01/2026' }] },
      modify('Blank', 'A', { type: 'Text' })
    ])
    expect(success).toBe(true)
    expect(await cells('Blank')).toEqual(['31/01/2026'])
  }, 60_000)

  test('and unread text that is a number is still text once the document is reopened', async () => {
    const TEXTS: Array<[string, Record<string, unknown>, string[], unknown[]]> = [
      [
        'ToRef',
        { type: 'Ref:People', visibleCol: 'Name' },
        ['Bob', '1', '999', ' 5'],
        [['R', 'People', 2], '1', '999', ' 5']
      ],
      ['ToDate', { type: 'Date' }, ['2026-02-01', '99'], [['d', FEB_1], '99']],
      ['ToBool', { type: 'Bool' }, ['yes', '5'], [true, '5']]
    ]
    for (const [tableId, , before] of TEXTS) {
      await tableOf(tableId, { type: 'Text' }, before)
      await raw([['AddColumn', tableId, 'Gone', { type: 'Text', isFormula: false }]])
    }
    const holds = async (at: 2 | 3) => {
      for (const when of ['as written', 'reopened']) {
        if (when === 'reopened') await reopen()
        for (const change of TEXTS)
          expect([when, await cells(change[0])]).toEqual([when, change[at]])
      }
    }
    const operations = TEXTS.flatMap(([tableId, changes]) => [
      modify(tableId, 'A', changes),
      { op: 'remove_column' as const, tableId, colId: 'Gone' }
    ])

    const failed = await apply([...operations, modify('ToRef', 'Nope', { label: 'x' })])
    expect(failed.reverted?.reverted).toBe(true)
    await holds(2)
    const { undoToken } = await apply(operations)
    await holds(3)
    await runApplySpec(env, { docId, mode: 'undo', undoToken })
    await holds(2)
  }, 120_000)

  test('and is what an undo stores again, where a formula makes Grist write the row or the column held it', async () => {
    const back = async (tableId: string, before: unknown[]) => {
      const N = before.map(() => 1)
      await raw([['BulkUpdateRecord', tableId, before.map((_, i) => i + 1), { N }]])
      await reopen()
      expect([tableId, await cells(tableId)]).toEqual([tableId, before])
    }
    const real = DocHandle.prototype.applyUserActions
    for (const [i, type] of ['Bool', 'Ref:People', 'Date'].entries()) {
      await tableOf(`Stopped${i}`, { type: 'Text' }, ['yes', '99'])
      await raw([
        ['AddColumn', `Stopped${i}`, 'N', { type: 'Int', isFormula: false }],
        ['AddColumn', `Stopped${i}`, 'Read', { type: 'Any', isFormula: true, formula: 'len($A)' }]
      ])
      const controller = new AbortController()
      const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(function (
        this: DocHandle,
        actions
      ) {
        if (actions.some(([name]) => name === 'ConvertFromColumn')) controller.abort()
        return real.call(this, actions)
      })
      const operations = [modify(`Stopped${i}`, 'A', { type })]
      const { reverted } = await runApplySpec(
        env,
        { docId, operations },
        controller.signal
      ).finally(() => spy.mockRestore())
      expect(reverted?.reverted).toBe(true)
      await back(`Stopped${i}`, ['yes', '99'])
    }
    for (const [tableId, from, type] of [
      ['Held', 'Ref:People', 'Text'],
      ['HeldDay', 'Date', 'DateTime']
    ] as const) {
      await tableOf(tableId, { type: from }, ['Zed', '99'])
      await raw([['AddColumn', tableId, 'N', { type: 'Int', isFormula: false }]])
      const { undoToken } = await apply([modify(tableId, 'A', { type })])
      await runApplySpec(env, { docId, mode: 'undo', undoToken })
      await back(tableId, ['Zed', '99'])
    }
  }, 120_000)

  test('and it does not refuse the records written after it, though a text of their own that Grist cannot read does', async () => {
    await tableOf('Later', { type: 'Text' }, ['yes', '5'])
    const operations = [
      modify('Later', 'A', { type: 'Bool' }),
      {
        op: 'update_records' as const,
        tableId: 'Later',
        updates: [{ id: 1, fields: { A: false } }]
      },
      { op: 'add_records' as const, tableId: 'Later', records: [{ A: 'yes' }] }
    ]
    expect((await apply(operations)).success).toBe(true)
    expect(await cells('Later')).toEqual([false, '5', true])

    await tableOf('LaterText', { type: 'Text' }, ['soon', '4'])
    const refused = await apply([
      modify('LaterText', 'A', { type: 'Numeric' }),
      { op: 'add_records', tableId: 'LaterText', records: [{ A: '1,5' }] }
    ])
    expect(refused).toMatchObject({ failedOpIndex: 1, reverted: { reverted: true } })
    expect(refused.message).toContain('Grist could not read "1,5" as one')
    expect(await cells('LaterText')).toEqual(['soon', '4'])
  }, 60_000)

  test('a user whom access rules bar from writing that text again is refused before anything changes', async () => {
    await tableOf('Barred', { type: 'Text' }, ['yes', '5'])
    await tableOf('BarredBlank', { type: 'Text' }, ['yes', ''])
    await raw([
      ['AddColumn', 'Barred', 'Read', { type: 'Any', isFormula: true, formula: 'len($A)' }]
    ])
    const aclFormula = 'user.Access != OWNER and rec.A == "5"'
    await raw([
      ['AddRecord', '_grist_ACLResources', -1, { tableId: 'Barred', colIds: '*' }],
      ['AddRecord', '_grist_ACLRules', null, { resource: -1, aclFormula, permissionsText: '-U' }]
    ])
    await raw([
      ['AddRecord', '_grist_ACLResources', -1, { tableId: 'BarredBlank', colIds: '*' }],
      [
        'AddRecord',
        '_grist_ACLRules',
        null,
        { resource: -1, aclFormula: 'user.Access != OWNER', permissionsText: '-U' }
      ]
    ])
    const refused = await asEditor(() => apply([modify('Barred', 'A', { type: 'Bool' })]))
    expect(refused).toMatchObject({
      success: false,
      failedOpIndex: 0,
      applied: [],
      reverted: { attempted: false }
    })
    expect(refused.message).toBe(
      'Operation 0 (modify_column) failed: Blocked by row update access rules. Fix: have a user who can ' +
        'change every cell of the column make the change. nothing to undo.'
    )
    await reopen()
    expect(await cells('Barred')).toEqual(['yes', '5'])
    // Int needs no such write, because Grist reads the text as its number.
    const { success } = await asEditor(() => apply([modify('Barred', 'A', { type: 'Int' })]))
    expect(success).toBe(true)
    expect(
      (await asEditor(() => apply([modify('BarredBlank', 'A', { type: 'Bool' })]))).success
    ).toBe(true)
  }, 60_000)

  test('that text has no write of its own in a list or between Date and DateTime, and stays in an on-demand table', async () => {
    await tableOf('ToList', { type: 'Text' }, ['3'])
    await tableOf('Days', { type: 'Date' }, ['3'])
    for (const [tableId, type] of [
      ['ToList', 'RefList:People'],
      ['Days', 'DateTime:Europe/Paris']
    ] as const)
      expect((await apply([modify(tableId, 'A', { type })])).undoToken?.actionNums).toHaveLength(1)
    await tableOf('Stored', { type: 'Text' }, ['3'])
    const tableRef = (await column('Stored'))?.parentId
    await raw([['UpdateRecord', '_grist_Tables', tableRef, { onDemand: true }]])
    await reopen()
    expect((await apply([modify('Stored', 'A', { type: 'Bool' })])).success).toBe(true)
    for (const tableId of ['ToList', 'Days', 'Stored']) expect(await cells(tableId)).toEqual(['3'])
  }, 60_000)

  test('but the values of a formula with no type are taken as they are', async () => {
    await createTable(env, docId, 'Untyped', [
      { id: 'Tags', fields: { type: 'ChoiceList' } },
      { id: 'List', fields: { type: 'Any', isFormula: true, formula: '$Tags' } }
    ])
    await raw([['AddRecord', 'Untyped', null, { Tags: ['L', 'VIP', 'New'] }]])
    const formula = 'People.lookupOne(Name="Bob")'
    const { success } = await apply([
      modify('Untyped', 'List', { type: 'ChoiceList', isFormula: false }),
      { op: 'add_column', tableId: 'Untyped', column: { colId: 'Who', formula } },
      modify('Untyped', 'Who', { type: 'Ref:People', isFormula: false })
    ])
    expect(success).toBe(true)
    const { records } = await typedRecords(env, docId, 'Untyped')
    expect(records[0]?.fields).toMatchObject({
      List: ['L', 'VIP', 'New'],
      Who: ['R', 'People', 2]
    })
  }, 60_000)

  test('and a reference changed twice is not matched on the column it first showed', async () => {
    await tableOf('Twice', { type: 'Text' }, ['Alice'])
    await apply([modify('Twice', 'A', { type: 'Ref:People', visibleCol: 'Name' })])
    const { success } = await apply([
      modify('Twice', 'A', { type: 'Ref:Cities' }),
      modify('Twice', 'A', { type: 'RefList:Cities' })
    ])
    expect(success).toBe(true)
    expect(await cells('Twice')).toEqual(['Alice'])
  }, 60_000)

  test('and a trigger formula of the column does not replace them', async () => {
    await tableOf('Trigger', { type: 'Text' }, ['1,234', 'soon'])
    const own = await column('Trigger')
    await raw([
      ['UpdateRecord', '_grist_Tables_column', own?.id, { formula: '"99"', recalcWhen: 2 }]
    ])
    const changes = { type: 'Numeric', widgetOptions: { decimals: 1 } }
    expect((await apply([modify('Trigger', 'A', changes)])).success).toBe(true)
    expect(await cells('Trigger')).toEqual([1234, 'soon'])
    expect((await column('Trigger'))?.recalcWhen).toBe(2)
    await apply([
      modify('Trigger', 'A', { type: 'Text' }),
      modify('Trigger', 'A', { type: 'Bool' })
    ])
    expect(await cells('Trigger')).toEqual(['1234.0', 'soon'])
  }, 60_000)

  test('and the options stay, but for the widget in a Bool', async () => {
    const choices = { choices: ['VIP'], choiceOptions: { VIP: { fillColor: '#FF0000' } } }
    await tableOf('Kept', { type: 'Choice', widgetOptions: choices }, ['VIP'])
    await apply([
      modify('Kept', 'A', { type: 'ChoiceList', widgetOptions: { alignment: 'right' } })
    ])
    expect(await optionsOf('Kept')).toEqual({ ...choices, alignment: 'right' })
    const widgetOptions = { widget: 'Spinner', alignment: 'right' }
    await tableOf('Widget', { type: 'Numeric', widgetOptions }, [1])
    await apply([modify('Widget', 'A', { type: 'Bool' })])
    expect(await optionsOf('Widget')).toEqual({ alignment: 'right' })
    expect(await cells('Widget')).toEqual([true])
  }, 60_000)
})

describe('the cells that a type change stores', () => {
  const undo = (undoToken: ApplySpecParams['undoToken']) =>
    runApplySpec(env, { docId, mode: 'undo', undoToken })

  test('SQL reads the converted cells, in every pair of types', async () => {
    const VALUES: Array<[string, unknown[]]> = [
      ['Text', ['2', '99', '0', 'x', '2026-02-01', 'true', '', null, '3000000000', '3.5']],
      ['Choice', ['2', '99', 'x', '2026-02-01', 'false']],
      ['Int', [2, 99, 0, 1, null, 'x']],
      ['Numeric', [2, 5.5, 0, -0.5, null, 'x']],
      ['Bool', [true, false, 'x']],
      ['Date', [FEB_1, null, 'x']],
      ['DateTime:UTC', [FEB_1, FEB_1 + 0.5, null, 'x']],
      ['Ref:People', [2, 0, 'x']],
      ['ChoiceList', [['L', '2'], ['L', 'a', 'b'], null]],
      ['RefList:People', [['L', 2], ['L', 1, 2], null, 'x']],
      ['Any', [2, 'x', '2', null]]
    ]
    for (const [i, [from, values]] of VALUES.entries()) {
      const changes = VALUES.flatMap(([to], k) =>
        to === from ? [] : [{ to, tableId: `Pair${i}To${k}` }]
      )
      const all = async () => {
        const read: Array<{ change: string; asStored: string[]; typed: unknown[] }> = []
        for (const { to, tableId } of changes) {
          const change = `${from} to ${to}`
          read.push({ change, asStored: await stored(tableId), typed: await cells(tableId) })
        }
        return read
      }
      for (const { tableId } of changes) await tableOf(tableId, { type: from }, values)
      const before = await all()
      const { success, undoToken } = await apply(
        changes.map(({ to, tableId }) => modify(tableId, 'A', { type: to }))
      )
      expect(success).toBe(true)
      const unreadable = (await all()).flatMap(({ change, asStored, typed }) =>
        asStored.flatMap((cell, row) =>
          cell.startsWith('blob') && typeof typed[row] !== 'string' ? [`${change}: ${cell}`] : []
        )
      )
      expect(unreadable).toEqual([])
      await undo(undoToken)
      expect(await all()).toEqual(before)
    }
  }, 180_000)

  test('and a summary table that groups by the column', async () => {
    await tableOf('Sums', { type: 'Text' }, ['3', '5', '3'])
    await apply([groupByA('Sums')])
    const { undoToken } = await apply([modify('Sums', 'A', { type: 'Int' })])
    expect(await stored('Sums_summary_A')).toEqual(['integer 3', 'integer 5'])
    await undo(undoToken)
    expect(await stored('Sums_summary_A')).toEqual(["text '3'", "text '5'"])
  }, 60_000)

  test('and a grouped column made a list', async () => {
    for (const [tableId, from, values, to, source, group] of [
      [
        'Labels',
        'Text',
        ['a', 'b', 'a'],
        'ChoiceList',
        [`text '["a"]'`, `text '["b"]'`, `text '["a"]'`],
        ["text 'a'", "text 'b'"]
      ],
      [
        'Staff',
        'Ref:People',
        [1, 2, 1],
        'RefList:People',
        ["text '[1]'", "text '[2]'", "text '[1]'"],
        ['integer 1', 'integer 2']
      ]
    ] as const) {
      await tableOf(tableId, { type: from }, [...values])
      await apply([groupByA(tableId)])
      const summary = `${tableId}_summary_A`
      const look = async () => ({
        source: await stored(tableId),
        group: await stored(summary),
        counts: await sql(`SELECT "count" AS n FROM ${summary} ORDER BY id`)
      })
      const before = await look()
      const operations = [modify(tableId, 'A', { type: to })]
      const { validation } = await runApplySpec(env, { docId, operations, mode: 'validate' })
      expect(validation).toMatchObject({ ok: true, structuralError: null })
      const { success, undoToken } = await apply(operations)
      expect(success).toBe(true)
      expect(await look()).toEqual({
        source: [...source],
        group: [...group],
        counts: [{ n: 2 }, { n: 1 }]
      })
      await undo(undoToken)
      expect(await look()).toEqual(before)
    }
  }, 60_000)

  test('and a grouped formula column whose type changes', async () => {
    await createTable(env, docId, 'Worked', [
      { id: 'N', fields: { type: 'Int' } },
      { id: 'A', fields: { type: 'Text', isFormula: true, formula: 'str($N)' } }
    ])
    await raw([['BulkAddRecord', 'Worked', [1, 2, 3], { N: [3, 5, 3] }]])
    await apply([groupByA('Worked')])
    const { undoToken } = await apply([modify('Worked', 'A', { type: 'Int' })])
    expect(
      await sql(
        'SELECT SUM(A) AS s, SUM(A = 3) AS three, SUM(A > 100) AS big FROM Worked_summary_A'
      )
    ).toEqual([{ s: 8, three: 1, big: 0 }])
    await undo(undoToken)
    expect(await stored('Worked_summary_A')).toEqual(["text '3'", "text '5'"])
  }, 60_000)

  test('and a formula with no type made a reference list', async () => {
    const formula = 'People.lookupRecords(Name="Bob")'
    await createTable(env, docId, 'Found', [
      { id: 'A', fields: { type: 'Any', isFormula: true, formula } }
    ])
    await raw([['AddRecord', 'Found', null, {}]])
    await apply([modify('Found', 'A', { type: 'RefList:People', isFormula: false })])
    expect(await stored('Found')).toEqual(["text '[2]'"])
  }, 60_000)

  test('and text equal to the new type’s empty value stays text', async () => {
    for (const [i, type] of ['DateTime:UTC', 'RefList:People'].entries()) {
      await tableOf(`Zero${i}`, { type: 'Text' }, ['0'])
      await apply([modify(`Zero${i}`, 'A', { type })])
      await reopen()
      expect(await cells(`Zero${i}`)).toEqual(['0'])
    }
  }, 60_000)

  test('and text that is a number the new type cannot hold stays text once its row is written and the document reopened', async () => {
    for (const [tableId, from, value, to, text] of [
      ['Large', 'Text', '3000000000', 'Int', '3000000000.0'],
      ['NoSuchRow', 'ChoiceList', ['L', '99'], 'Ref:People', '99']
    ] as const) {
      await tableOf(tableId, { type: from }, [value])
      await raw([['AddColumn', tableId, 'N', { type: 'Int', isFormula: false }]])
      await apply([modify(tableId, 'A', { type: to })])
      await raw([['UpdateRecord', tableId, 1, { N: 1 }]])
      await reopen()
      expect(await cells(tableId)).toEqual([text])
    }
  }, 60_000)

  test('and a rule that bars storing that text again leaves the change in place, and the report says so, also where the tool stores other text again', async () => {
    for (const [tableId, from, values, condition, to, texts, after] of [
      [
        'LargeBarred',
        'Text',
        ['3', '3000000000'],
        'rec.A == "3000000000.0"',
        'Int',
        1,
        [3, '3000000000.0']
      ],
      ['Mixed', 'Any', ['99', 3.5], 'rec.N == 2', 'Ref:People', 2, ['99', '3.5']]
    ] as const) {
      await tableOf(tableId, { type: from }, [...values])
      const aclFormula = `user.Access != OWNER and ${condition}`
      await raw([
        ['AddColumn', tableId, 'N', { type: 'Int', isFormula: false }],
        ['BulkUpdateRecord', tableId, [1, 2], { N: [1, 2] }],
        ['AddRecord', '_grist_ACLResources', -1, { tableId, colIds: '*' }],
        ['AddRecord', '_grist_ACLRules', null, { resource: -1, aclFormula, permissionsText: '-U' }]
      ])
      const operations: ApplySpecParams['operations'] = [
        modify(tableId, 'A', { type: to }),
        { op: 'add_column', tableId, column: { colId: 'Later', type: 'Text' } }
      ]
      const { success, applied, undoToken } = await asEditor(() => apply(operations))
      expect([tableId, success, applied?.[1]?.op]).toEqual([tableId, true, 'add_column'])
      expect(applied?.[0]?.summary).toBe(
        `Modified column ${tableId}.A (${texts} cell(s) hold text and no ${to} value; access rules stopped ` +
          'the tool from storing 1 of them again, so Grist can turn that text into a number, or in a ' +
          'reference into a link, when its row next changes. Fix: have a user who can change those rows ' +
          'undo this spec with its undoToken, if it was applied, and run it, which keeps the text, or ' +
          `write a value of type ${to} or null there)`
      )
      expect(await cells(tableId)).toEqual([...after])
      await raw([['UpdateRecord', tableId, 1, { N: 3 }]])
      await reopen()
      expect((await cells(tableId))[0]).toBe(after[0])
      await undo(undoToken)
      await apply(operations)
      await raw([['UpdateRecord', tableId, 2, { N: 3 }]])
      await reopen()
      expect(await cells(tableId)).toEqual([...after])
    }
  }, 60_000)
})

test('no change to a column that access rules hide from the caller is made', async () => {
  await tableOf('Hidden', { type: 'Numeric', widgetOptions: GBP }, [5])
  await raw([
    ['AddRecord', '_grist_ACLResources', -1, { tableId: 'Hidden', colIds: 'A' }],
    [
      'AddRecord',
      '_grist_ACLRules',
      null,
      { resource: -1, aclFormula: 'user.Access != OWNER', permissionsText: '-R' }
    ]
  ])
  for (const changes of [{ widgetOptions: { alignment: 'right' } }, { formula: '1' }]) {
    const { success, message } = await asEditor(() => apply([modify('Hidden', 'A', changes)]))
    expect(success).toBe(false)
    expect(message).toContain('or access rules hide it from this API key')
  }
  expect(await optionsOf('Hidden')).toEqual(GBP)
  expect(await cells('Hidden')).toEqual([5])
}, 60_000)

test('a column that a summary table groups by is not made Attachments, which Grist cannot group by', async () => {
  await tableOf('Grouped', { type: 'Text' }, ['a', 'b'])
  const widgets = [{ tableId: 'Grouped', widgetType: 'grid' as const, groupBy: ['A'] }]
  const operations = [
    { op: 'create_page' as const, name: 'By A', widgets },
    modify('Grouped', 'A', { type: 'Attachments' })
  ]
  const refusal =
    /Column "Grouped\.A" cannot become Attachments: the summary table "Grouped_summary_A" groups by it/
  const { validation } = await runApplySpec(env, { docId, operations, mode: 'validate' })
  expect(validation?.structuralError).toMatch(refusal)
  expect((await apply(operations.slice(0, 1))).success).toBe(true)
  expect((await apply(operations.slice(1))).message).toMatch(refusal)
  const records = [{ A: 'c' }]
  expect((await apply([{ op: 'add_records', tableId: 'Grouped', records }])).success).toBe(true)
}, 60_000)

describe('a ChoiceList column that a summary table groups by is not made Any', () => {
  const refused = (tableId: string) => {
    const refusal = expect.stringContaining(
      `Column "${tableId}.A" cannot become Any: the summary table "${tableId}_summary_A" groups by it. Grist ` +
        'cannot group by a list in an Any column, and the attempt can make it refuse every write to the ' +
        'document. Fix: leave it a ChoiceList, or, if it is not a formula column, make it Text, which turns ' +
        'each list into one text such as "blue, red".'
    )
    return [refusal, refusal, true]
  }
  const LISTS = [
    ['L', 'red'],
    ['L', 'blue', 'red']
  ]
  const attempt = async (...operations: SpecOperations) => {
    const { validation } = await runApplySpec(env, { docId, operations, mode: 'validate' })
    const { message } = await apply(operations)
    const other = await apply([{ op: 'add_records', tableId: 'Cities', records: [{}] }])
    return [validation?.structuralError, message, other.success]
  }

  test('a data column, which becomes Text instead', async () => {
    await tableOf('Tags', { type: 'ChoiceList' }, LISTS)
    await apply([groupByA('Tags')])
    expect(await attempt(modify('Tags', 'A', { type: 'Any' }))).toEqual(refused('Tags'))
    expect(await cells('Tags')).toEqual(LISTS)
    expect((await apply([modify('Tags', 'A', { type: 'Text' })])).success).toBe(true)
    expect(await cells('Tags_summary_A')).toEqual(['red', 'blue, red'])
  }, 60_000)

  test('a formula column, with no rows yet', async () => {
    await createTable(env, docId, 'Copied', [
      { id: 'B', fields: { type: 'ChoiceList' } },
      { id: 'A', fields: { type: 'ChoiceList', isFormula: true, formula: '$B' } }
    ])
    await apply([groupByA('Copied')])
    expect(await attempt(modify('Copied', 'A', { type: 'Any' }))).toEqual(refused('Copied'))
    const added = await apply([{ op: 'add_records', tableId: 'Copied', records: [{ B: ['red'] }] }])
    expect(added.success).toBe(true)
    expect(await cells('Copied_summary_A')).toEqual(['red'])
  }, 60_000)

  test('a column that the same spec makes a ChoiceList, or renames', async () => {
    for (const type of ['Choice', 'Text']) {
      const tableId = `From${type}`
      await tableOf(tableId, { type }, ['red', 'blue'])
      await apply([groupByA(tableId)])
      expect(
        await attempt(
          modify(tableId, 'A', { type: 'ChoiceList' }),
          modify(tableId, 'A', { type: 'Any' })
        )
      ).toEqual(refused(tableId))
      expect(await cells(tableId)).toEqual(['red', 'blue'])
    }
    await createTable(env, docId, 'Renamed', [{ id: 'Old', fields: { type: 'ChoiceList' } }])
    await raw([['BulkAddRecord', 'Renamed', [1, 2], { Old: LISTS }]])
    await apply([
      { op: 'create_page', name: 'By Old', widgets: [{ tableId: 'Renamed', groupBy: ['Old'] }] }
    ])
    expect(
      await attempt(
        { op: 'rename_column', tableId: 'Renamed', colId: 'Old', newColId: 'A' },
        modify('Renamed', 'A', { type: 'Any' })
      )
    ).toEqual(refused('Renamed'))
  }, 90_000)

  test('but one that no summary table groups by is', async () => {
    await createTable(env, docId, 'Loose', [
      { id: 'A', fields: { type: 'ChoiceList' } },
      { id: 'C', fields: { type: 'Text' } }
    ])
    await raw([['BulkAddRecord', 'Loose', [1, 2], { A: LISTS, C: ['x', 'y'] }]])
    await apply([
      { op: 'create_page', name: 'By C', widgets: [{ tableId: 'Loose', groupBy: ['C'] }] }
    ])
    expect((await apply([modify('Loose', 'A', { type: 'Any' })])).success).toBe(true)
    expect((await column('Loose'))?.type).toBe('Any')
  }, 60_000)
})
