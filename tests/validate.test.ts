/**
 * What a spec does to formulas, reported alike by mode "validate" (on a throwaway fork) and mode
 * "apply": src/validate.ts driven through runApplySpec against live Grist. Every test leaves the
 * shared document as it found it, by undoing what it applied.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, runApplySpec } from '../src/tools/apply-spec.js'
import { DocHandle, WsConnection, withDoc } from '../src/ws.js'
import { createTestDoc, createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

type Operations = Exclude<ApplySpecParams['operations'], string>
type Operation = NonNullable<Operations>[number]

let env: GristEnv
let wsId: number
let docId: string

const raw = (id: string, actions: unknown[]) => rest(env, 'POST', `/docs/${id}/apply`, actions)

const validate = async (operations: Operations, id = docId) => {
  const { success, mode, validation, message } = await runApplySpec(env, {
    docId: id,
    mode: 'validate',
    operations
  })
  if (!(success && mode === 'validate' && validation)) throw new Error(`not a report: ${message}`)
  return { ...validation, message }
}

/** Validate, then apply the same operations, then undo them. */
async function both(operations: Operations, id = docId) {
  const validated = await validate(operations, id)
  const applied = await runApplySpec(env, { docId: id, operations })
  const { undoToken } = applied
  if (undoToken) {
    const undone = await runApplySpec(env, { docId: id, mode: 'undo', undoToken })
    if (!undone.success) throw new Error(undone.message)
  }
  return { validated, applied }
}

const summary = (
  errors: { tableId: string; colId: string; name: string; rowIds: number[] }[] = []
) => errors.map((e) => `${e.tableId}.${e.colId} ${e.name} [${e.rowIds.join(', ')}]`).sort()

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsValidate')
  docId = await createTestDoc(env, wsId)
  await raw(docId, [
    [
      'AddTable',
      'Orders',
      [
        { id: 'Region', type: 'Text' },
        { id: 'Qty', type: 'Int' },
        { id: 'Each', type: 'Any', isFormula: true, formula: '10 / $Qty' }
      ]
    ],
    ['BulkAddRecord', 'Orders', [null, null], { Region: ['North', 'South'], Qty: [5, 2] }],
    [
      'AddTable',
      'Totals',
      [{ id: 'All', type: 'Any', isFormula: true, formula: 'sum(o.Qty for o in Orders.all)' }]
    ],
    ['AddRecord', 'Totals', null, {}],
    [
      'AddTable',
      'Old',
      [
        { id: 'N', type: 'Int' },
        { id: 'Note', type: 'Text' },
        { id: 'Broken', type: 'Any', isFormula: true, formula: '1 / $N' },
        { id: 'Stamp', type: 'Numeric', isFormula: false, formula: '1 / $N' }
      ]
    ],
    ['BulkAddRecord', 'Old', [null, null], { N: [0, 1] }]
  ])
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
})

describe('the formula cells a spec puts in error', () => {
  test.each<[string, Operations, string[]]>([
    [
      'removing a column a formula in another table reads',
      [{ op: 'remove_column', tableId: 'Orders', colId: 'Qty' }],
      ['Orders.Each AttributeError [1, 2]', 'Totals.All AttributeError [1]']
    ],
    [
      'a broken formula replaced by another of the same exception class, which Grist sends no cell for',
      [
        { op: 'modify_column', tableId: 'Old', colId: 'Broken', changes: { formula: '2 / $N' } },
        { op: 'rename_column', tableId: 'Old', colId: 'Broken', newColId: 'Still' }
      ],
      ['Old.Still ZeroDivisionError [1]']
    ],
    [
      'a typo in a cell rule and in a row rule',
      [
        {
          op: 'modify_column',
          tableId: 'Orders',
          colId: 'Qty',
          changes: { rules: [{ formula: '$Qtty > 1', style: { fontBold: true } }] }
        },
        {
          op: 'set_row_rules',
          tableId: 'Totals',
          rules: [{ formula: '$Al > 1', style: { fontBold: true } }]
        }
      ],
      [
        'Orders.gristHelper_ConditionalRule AttributeError [1, 2]',
        'Totals.gristHelper_RowConditionalRule AttributeError [1]'
      ]
    ],
    [
      'one group per column and exception class',
      [
        {
          op: 'add_table',
          tableId: 'Split',
          columns: [
            { colId: 'A', type: 'Int' },
            { colId: 'Mixed', formula: '1 / $A if $A < 9 else $A + "x"' },
            { colId: 'Name', formula: 'unknown_variable' }
          ]
        },
        { op: 'add_records', tableId: 'Split', records: [{ A: 0 }, { A: 9 }, { A: 1 }, { A: 0 }] }
      ],
      [
        'Split.Mixed TypeError [2]',
        'Split.Mixed ZeroDivisionError [1, 4]',
        'Split.Name NameError [1, 2, 3, 4]'
      ]
    ],
    [
      'errors follow a later rename, and go with the rows, column or table that held them',
      [
        {
          op: 'add_table',
          tableId: 'Moves',
          columns: [
            { colId: 'A', type: 'Int' },
            { colId: 'Bad', formula: '1 / $A' },
            { colId: 'Gone', formula: '1 / $A' }
          ]
        },
        { op: 'add_records', tableId: 'Moves', records: [{ A: 0 }, { A: 0 }, { A: 0 }] },
        { op: 'remove_records', tableId: 'Moves', rowIds: [2] },
        { op: 'update_records', tableId: 'Moves', updates: [{ id: 3, fields: { A: 1 } }] },
        { op: 'remove_column', tableId: 'Moves', colId: 'Gone' },
        { op: 'rename_table', tableId: 'Moves', newTableId: 'Moved' },
        { op: 'rename_column', tableId: 'Moved', colId: 'Bad', newColId: 'Worse' },
        { op: 'add_table', tableId: 'Brief', columns: [{ colId: 'X', formula: '1 / 0' }] },
        { op: 'add_records', tableId: 'Brief', records: [{}] },
        { op: 'remove_table', tableId: 'Brief' }
      ],
      ['Moved.Worse ZeroDivisionError [1]']
    ],
    [
      'a trigger formula error goes with its deleted row, and with the value given in its place',
      [
        { op: 'add_table', tableId: 'Rates', columns: [{ colId: 'A', type: 'Int' }] },
        {
          op: 'add_column',
          tableId: 'Rates',
          column: { colId: 'Rate', formula: '1 / $A', isFormula: false, recalcDeps: ['A'] }
        },
        { op: 'add_records', tableId: 'Rates', records: [{ A: 0 }, { A: 0 }] },
        { op: 'add_records', tableId: 'Rates', records: [{ A: 0, Rate: 5 }] },
        { op: 'remove_records', tableId: 'Rates', rowIds: [1] }
      ],
      ['Rates.Rate ZeroDivisionError [2]']
    ],
    [
      'a row that update_where matches in a table the spec makes',
      [
        { op: 'add_table', tableId: 'Fresh', columns: [{ colId: 'N', type: 'Int' }] },
        { op: 'add_records', tableId: 'Fresh', records: [{ N: 1 }] },
        { op: 'add_column', tableId: 'Fresh', column: { colId: 'Inverse', formula: '1 / $N' } },
        { op: 'update_where', tableId: 'Fresh', where: { N: 1 }, set: { N: 0 } }
      ],
      ['Fresh.Inverse ZeroDivisionError [1]']
    ],
    [
      'an error that was there before is not blamed on a spec that writes its row',
      [
        { op: 'update_records', tableId: 'Old', updates: [{ id: 1, fields: { Note: 'x' } }] },
        { op: 'rename_column', tableId: 'Old', colId: 'N', newColId: 'M' }
      ],
      []
    ],
    [
      'nor on a new trigger formula, which leaves the stored values as they are',
      [{ op: 'modify_column', tableId: 'Old', colId: 'Stamp', changes: { formula: '2 / $N' } }],
      []
    ],
    [
      'nor on a column sent the formula it has',
      [
        {
          op: 'modify_column',
          tableId: 'Old',
          colId: 'Broken',
          changes: { formula: '1 / $N', label: 'Share' }
        }
      ],
      []
    ]
  ])(
    '%s',
    async (_name, operations, expected) => {
      const { validated, applied } = await both(operations)
      expect(validated.structuralError).toBeNull()
      expect(summary(validated.formulaErrors)).toEqual(expected)
      expect(validated.ok).toBe(expected.length === 0)
      expect(applied.success).toBe(true)
      expect(applied.formulaErrors).toEqual(validated.formulaErrors)
      expect(applied.formulaCheckIncomplete).toBeUndefined()
      for (const error of validated.formulaErrors) expect(error.traceback).toContain(error.name)
    },
    60_000
  )

  test('a summary table formula is checked in every summary table Grist changes with it', async () => {
    const id = await createTestDoc(env, wsId, 'DocSisters')
    const bad = (tableId: string): Operation => ({
      op: 'add_column',
      tableId,
      column: { colId: 'Bad', formula: '1 / ($count - 2)' }
    })
    const base = await runApplySpec(env, {
      docId: id,
      operations: [
        {
          op: 'add_table',
          tableId: 'S',
          columns: [
            { colId: 'Team', type: 'Text' },
            { colId: 'Area', type: 'Text' }
          ]
        },
        {
          op: 'add_records',
          tableId: 'S',
          records: [{ Area: 'x' }, { Area: 'x' }, { Area: 'y' }]
        },
        {
          op: 'create_page',
          name: 'P',
          widgets: [
            { tableId: 'S', groupBy: ['Team'] },
            { tableId: 'S', groupBy: ['Area'] }
          ]
        },
        bad('S_summary_Team'),
        bad('S_summary_Area')
      ]
    })
    expect(base.success).toBe(true)
    const { validated, applied } = await both(
      [
        {
          op: 'modify_column',
          tableId: 'S_summary_Team',
          colId: 'Bad',
          changes: { formula: '2 / ($count - 2)' }
        }
      ],
      id
    )
    expect(summary(validated.formulaErrors)).toEqual(['S_summary_Area.Bad ZeroDivisionError [1]'])
    expect(applied.formulaErrors).toEqual(validated.formulaErrors)
  }, 60_000)

  test('a syntax error quotes the formula as it was written, with the marks under the same characters', async () => {
    const errorOf = async (formula: string) =>
      (await validate([{ op: 'add_column', tableId: 'Orders', column: { colId: 'Bad', formula } }]))
        .formulaErrors[0]
    const error = await errorOf('($Qty + ($Each]')
    expect(error?.message).toContain('    1: ($Qty + ($Each]\n               ^     ^\n')
    expect(error?.message + String(error?.traceback)).not.toContain('DOLLAR')
    // Which of the names the user wrote with a $ is then a guess, so Grist's own text stands.
    expect((await errorOf('DOLLARS = 1\nreturn SUM($Qty, DOLLARS'))?.message).toContain('DOLLARQty')
  }, 60_000)

  test('200 broken rows are one entry: the count, a sample of 10 and one traceback', async () => {
    const validated = await validate([
      {
        op: 'add_table',
        tableId: 'Many',
        columns: [
          { colId: 'A', type: 'Int' },
          { colId: 'Bad', formula: 'unknown_variable + $A' }
        ]
      },
      {
        op: 'add_records',
        tableId: 'Many',
        records: Array.from({ length: 200 }, (_, A) => ({ A }))
      }
    ])
    expect(validated.formulaErrors).toEqual([
      {
        tableId: 'Many',
        colId: 'Bad',
        name: 'NameError',
        message: expect.stringContaining('unknown_variable'),
        traceback: expect.stringContaining('unknown_variable'),
        count: 200,
        rowIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
      }
    ])
  }, 60_000)

  test('what a spec reports is what reading the whole document finds, summary and trigger columns included', async () => {
    const id = await createTestDoc(env, wsId, 'DocOracle')
    const applied = await runApplySpec(env, {
      docId: id,
      operations: [
        {
          op: 'add_table',
          tableId: 'Sales',
          columns: [
            { colId: 'Team', type: 'Text' },
            { colId: 'Won', type: 'Int' },
            { colId: 'Rate', type: 'Numeric', formula: '100 / $Won' },
            { colId: 'First', type: 'Numeric', formula: '100 / $Won', isFormula: false }
          ]
        },
        {
          op: 'add_records',
          tableId: 'Sales',
          records: [
            { Team: 'A', Won: 0 },
            { Team: 'A', Won: 4 },
            { Team: 'B', Won: 5 }
          ]
        },
        { op: 'create_page', name: 'Teams', widgets: [{ tableId: 'Sales', groupBy: ['Team'] }] },
        {
          op: 'add_column',
          tableId: 'Sales_summary_Team',
          column: { colId: 'Best', formula: 'max(100 / r.Won for r in $group)' }
        },
        { op: 'update_records', tableId: 'Sales', updates: [{ id: 3, fields: { Won: 0 } }] },
        { op: 'update_where', tableId: 'Sales', where: { Won: 4 }, set: { Won: 2 } },
        { op: 'add_records', tableId: 'Sales', records: [{ Team: 'C', Won: 0 }] }
      ]
    })
    expect(applied.success).toBe(true)
    const stored = await validate([], id)
    expect(summary(applied.formulaErrors)).toEqual([
      'Sales.First ZeroDivisionError [1, 4]',
      'Sales.Rate ZeroDivisionError [1, 3, 4]',
      'Sales_summary_Team.Best ZeroDivisionError [1, 2, 3]',
      'Sales_summary_Team.First ZeroDivisionError [1, 3]',
      'Sales_summary_Team.Rate ZeroDivisionError [1, 2, 3]'
    ])
    expect(summary(stored.formulaErrors)).toEqual(summary(applied.formulaErrors))
    expect(applied.message).toMatch(/The spec left 5 formula error\(s\) across 13 cell\(s\)/)
  }, 60_000)
})

describe('validate answers what apply does', () => {
  let id: string
  const page = (tableId: string, ...groupBy: string[]): Operation => ({
    op: 'create_page',
    name: 'New',
    widgets: [{ tableId, groupBy }]
  })
  const column = (tableId: string, colId: string, type: string, more: object = {}): Operation => ({
    op: 'add_column',
    tableId,
    column: { colId, type, ...more }
  })
  const add = (tableId: string, ...records: Record<string, string | number>[]): Operation => ({
    op: 'add_records',
    tableId,
    records
  })
  const people: Operation = { op: 'rename_table', tableId: 'People', newTableId: 'Staff' }
  const noPeople: Operation = { op: 'remove_table', tableId: 'People' }

  beforeAll(async () => {
    id = await createTestDoc(env, wsId, 'DocParity')
    const base = await runApplySpec(env, {
      docId: id,
      operations: [
        {
          op: 'add_table',
          tableId: 'People',
          columns: [
            { colId: 'Name', type: 'Text' },
            { colId: 'Team', type: 'Text' },
            { colId: 'Pay', type: 'Numeric' }
          ]
        },
        add('People', { Name: 'Ann', Team: 'X', Pay: 5 }, { Name: 'Bob', Team: 'Y', Pay: 6 }),
        {
          op: 'add_table',
          tableId: 'Tasks',
          columns: [
            { colId: 'Item', type: 'Text' },
            { colId: 'Who', type: 'Ref:People', visibleCol: 'Name' }
          ]
        },
        add('Tasks', { Item: 'i', Who: 1 }),
        page('People', 'Team')
      ]
    })
    if (!base.success) throw new Error(base.message)
    // The spec above drops the stock Table1; its columns have no type until a value is written.
    await raw(id, [['AddEmptyTable', 'Blank']])
  }, 60_000)

  test.each<[string, Operations, RegExp | null]>([
    [
      'a Ref to the summary table a page op makes',
      [page('Tasks', 'Item'), column('Tasks', 'S', 'Ref:Tasks_summary_Item')],
      null
    ],
    [
      'a column id that summary table holds',
      [page('Tasks', 'Item'), column('Tasks', 'count', 'Int')],
      /^Operation 1 \(add_column\).*"Tasks_summary_Item" has a column "count"/
    ],
    [
      'a Ref to a summary table under the id its source table’s rename gives it',
      [people, column('Tasks', 'S', 'Ref:Staff_summary_Team')],
      null
    ],
    [
      'a Ref to a summary table under the id that rename took away',
      [people, column('Tasks', 'S', 'Ref:People_summary_Team')],
      /^Operation 1 \(add_column\).*"People_summary_Team", which does not exist/
    ],
    [
      'a column id the renamed table’s summary holds',
      [people, column('Staff', 'count', 'Int')],
      /^Operation 1 \(add_column\).*"Staff_summary_Team" has a column "count"/
    ],
    [
      'a Ref to a summary table under the id its group-by column’s rename gives it',
      [
        { op: 'rename_column', tableId: 'People', colId: 'Team', newColId: 'Squad' },
        column('Tasks', 'S', 'Ref:People_summary_Squad')
      ],
      null
    ],
    [
      'a Ref to the summary of a removed table',
      [noPeople, column('Tasks', 'S', 'Ref:People_summary_Team')],
      /^Operation 1 \(add_column\).*"People_summary_Team", which does not exist/
    ],
    ['text into the Ref to a removed table', [noPeople, add('Tasks', { Who: 'Cy' })], null],
    [
      'a change to a reverse column',
      [
        column('Tasks', 'Boss', 'Ref:People', { reverseCol: 'Bossed' }),
        { op: 'modify_column', tableId: 'People', colId: 'Bossed', changes: { label: 'L' } }
      ],
      null
    ],
    [
      'text into a column that update_where typed',
      [
        add('Blank', { B: 'x' }),
        { op: 'update_where', tableId: 'Blank', where: { B: 'x' }, set: { A: '1001' } },
        add('Blank', { A: 'N/A' })
      ],
      /^Operation 2 \(add_records\).*type Numeric but received the string "N\/A"/
    ],
    [
      'text into a column that an earlier record typed, a described column between them',
      [
        add('Blank', { A: '1001' }),
        column('Blank', 'Q', 'Text', { description: 'd' }),
        add('Blank', { A: 'N/A' })
      ],
      /^Operation 2 \(add_records\).*type Numeric but received the string "N\/A"/
    ],
    [
      'ids that a removal and a rename freed, taken again',
      [
        { op: 'remove_column', tableId: 'Tasks', colId: 'Item' },
        column('Tasks', 'Item', 'Int'),
        people,
        { op: 'add_table', tableId: 'People', columns: [{ colId: 'N', type: 'Int' }] },
        add('People', { N: 1 })
      ],
      null
    ],
    [
      'a later schema operation at fault',
      [column('Tasks', 'Z1', 'Text'), { op: 'remove_column', tableId: 'Tasks', colId: 'Nope' }],
      /^Operations 0 to 1 \(2 operations: add_column, remove_column\).*Nope/
    ],
    [
      'a later record operation at fault',
      [
        add('Tasks', { Item: 'x' }),
        { op: 'update_records', tableId: 'Tasks', updates: [{ id: 99999, fields: { Item: 'y' } }] }
      ],
      /^Operations 0 to 1 \(2 operations: add_records, update_records\).*#99999/
    ],
    [
      'one upsert key in two forms',
      [
        {
          op: 'upsert_records',
          tableId: 'People',
          records: [
            { require: { Pay: 5 }, fields: { Name: 'a' } },
            { require: { Pay: '5.0' }, fields: { Name: 'b' } }
          ]
        }
      ],
      /^Operation 0 \(upsert_records\).*write the key in the same form/
    ],
    ['a page on a table that does not exist', [page('Nope')], /^Operation 0 \(create_page\).*Nope/],
    [
      'a filter on a column the spec adds',
      [
        column('People', 'Grade', 'Text'),
        { op: 'update_where', tableId: 'People', where: { Grade: '' }, set: { Grade: 'A' } }
      ],
      null
    ],
    [
      'a filter whose rows the spec removed',
      [
        { op: 'remove_records', tableId: 'People', rowIds: [1] },
        { op: 'update_where', tableId: 'People', where: { Team: ['X', 'Y'] }, set: { Pay: 7 } }
      ],
      null
    ],
    [
      'a mistyped set on a filter that matches nothing',
      [{ op: 'update_where', tableId: 'People', where: { Name: 'Nobody' }, set: { Pay: 'lots' } }],
      /^Operation 0 \(update_where\).*contains no digits/
    ],
    [
      'a mistyped filter',
      [{ op: 'update_where', tableId: 'People', where: { Pay: 'one' }, set: { Pay: 7 } }],
      /^Operation 0 \(update_where\).*filter by a number/
    ],
    [
      'a mistyped set on a dry run',
      [
        {
          op: 'update_where',
          tableId: 'People',
          where: { Name: 'Ann' },
          set: { Pay: 'lots' },
          dryRun: true
        }
      ],
      /^Operation 0 \(update_where\).*contains no digits/
    ]
  ])(
    '%s',
    async (_name, operations, refusal) => {
      const { validated, applied } = await both(operations, id)
      expect(applied.success).toBe(refusal === null)
      if (refusal === null) expect(validated.structuralError).toBeNull()
      else expect(validated.structuralError).toMatch(refusal)
      expect(applied.message).toStartWith(validated.structuralError ?? 'Committed')
      expect(applied.formulaErrors ?? validated.formulaErrors).toEqual(validated.formulaErrors)
    },
    60_000
  )
})

describe('a check that could not see everything says so and never reads as clean', () => {
  const rename: Operations = [
    { op: 'update_records', tableId: 'Orders', updates: [{ id: 1, fields: { Region: 'East' } }] }
  ]

  test('a change Grist did not send back', async () => {
    const real = DocHandle.prototype.applyUserActions
    const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(async function (
      this: DocHandle,
      actions
    ) {
      const { changes: _dropped, ...result } = await real.call(this, actions)
      return result
    })
    try {
      const { validated, applied } = await both(rename)
      expect(validated.ok).toBe(false)
      expect(validated.formulaCheckIncomplete).toMatch(/did not send back/)
      expect(validated.message).toMatch(/it is not a pass\. The formula check is incomplete/)
      expect(applied.success).toBe(true)
      expect(applied.formulaCheckIncomplete).toMatch(/did not send back/)
      expect(applied.message).toMatch(/The formula check is incomplete/)
    } finally {
      spy.mockRestore()
    }
  }, 60_000)

  test('a text Grist could not read, in a change it did not send back: stored, and the check says it is incomplete', async () => {
    const real = DocHandle.prototype.applyUserActions
    const spy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(async function (
      this: DocHandle,
      actions
    ) {
      const { changes: _dropped, ...result } = await real.call(this, actions)
      return result
    })
    const { validated, applied } = await both([
      { op: 'update_records', tableId: 'Orders', updates: [{ id: 1, fields: { Qty: '1,5 kg' } }] }
    ]).finally(() => spy.mockRestore())
    expect([validated.ok, applied.success]).toEqual([false, true])
    for (const report of [validated, applied]) {
      expect(report.formulaCheckIncomplete).toBe(
        'Grist did not send back everything the spec changed, so an error, a text Grist could not read, ' +
          'or a value a trigger formula replaced can be missing here'
      )
    }
  }, 60_000)

  test('access rules that hide cells, on the document, on its fork and in a plain read', async () => {
    const id = await createTestDoc(env, wsId, 'DocHidden')
    await raw(id, [
      ['AddTable', 'T', [{ id: 'N', type: 'Int' }]],
      ['BulkAddRecord', 'T', [null, null], { N: [0, 1] }],
      ['AddRecord', '_grist_ACLResources', -1, { tableId: 'T', colIds: '*' }],
      [
        'AddRecord',
        '_grist_ACLRules',
        null,
        { resource: -1, aclFormula: 'rec.N == 0', permissionsText: '-R' }
      ]
    ])
    const operations: Operations = [
      { op: 'add_column', tableId: 'T', column: { colId: 'Bad', formula: '1 / $N' } }
    ]
    const validated = await validate(operations, id)
    const applied = await runApplySpec(env, { docId: id, operations })
    const read = await validate([], id)
    for (const report of [validated, applied, read]) {
      expect(report.formulaCheckIncomplete).toMatch(/access rules hide part of this document/)
    }
    expect([validated.ok, applied.success, read.ok]).toEqual([false, true, false])
  }, 60_000)

  test('a change message Grist could not filter: the write is reported and its token undoes it', async () => {
    const id = await createTestDoc(env, wsId, 'DocErrorFrame')
    const { retValues } = await rest<{ retValues: number[] }>(env, 'POST', `/docs/${id}/apply`, [
      [
        'AddTable',
        'T',
        [
          { id: 'Email', type: 'Text' },
          { id: 'N', type: 'Int' }
        ]
      ],
      ['BulkAddRecord', 'T', [null, null], { Email: ['a@b.c', 'x@y.z'], N: [1, 2] }],
      ['AddRecord', '_grist_ACLResources', -1, { tableId: 'T', colIds: '*' }],
      [
        'AddRecord',
        '_grist_ACLRules',
        null,
        { resource: -1, aclFormula: 'rec.Email != user.Email', permissionsText: '-R' }
      ]
    ])
    const schema = () => rest(env, 'GET', `/docs/${id}/tables/T/columns`)
    const before = await schema()
    const operations: Operations = [
      { op: 'add_column', tableId: 'T', column: { colId: 'Thrice', formula: '$N * 3' } }
    ]
    const validated = await validate(operations, id)
    expect(validated.structuralError).toBeNull()
    expect(validated.formulaCheckIncomplete).toMatch(/access rules hide part of this document/)
    expect(validated.ok).toBe(false)

    // The rollback that puts the table back comes with the same message.
    const failed = await runApplySpec(env, {
      docId: id,
      operations: [
        { op: 'remove_table', tableId: 'T' },
        { op: 'create_page', name: 'P', widgets: [{ tableId: 'Nope' }] }
      ]
    })
    expect(failed.reverted?.reverted).toBe(true)
    expect(await schema()).toEqual(before)

    const applied = await runApplySpec(env, { docId: id, operations })
    expect(applied.message).toMatch(/^Committed 1 operation\(s\).*formula check is incomplete/)
    const { undoToken } = applied
    expect(undoToken?.actionNums).toEqual([applied.applied?.[0]?.actionNum as number])
    // The rule also hides the history that mode "undo" checks a token against.
    await raw(id, [['RemoveRecord', '_grist_ACLRules', retValues.at(-1)]])
    expect((await runApplySpec(env, { docId: id, mode: 'undo', undoToken })).success).toBe(true)
    expect(await schema()).toEqual(before)
  }, 60_000)

  test('a connection lost during apply’s check keeps the report and the undo token', async () => {
    const spy = spyOn(DocHandle.prototype, 'recentHistory').mockRejectedValue(
      new Error('socket gone')
    )
    const applied = await runApplySpec(env, { docId, operations: rename }).finally(() =>
      spy.mockRestore()
    )
    expect(applied.success).toBe(true)
    expect(applied.formulaCheckIncomplete).toMatch(/socket gone/)
    const { undoToken } = applied
    expect((await runApplySpec(env, { docId, mode: 'undo', undoToken })).success).toBe(true)
  }, 60_000)
})

describe('validate with no operations: the document as it stands', () => {
  test('lists the errors already there, [] and omitted alike, without a fork', async () => {
    const fork = spyOn(DocHandle.prototype, 'fork')
    const empty = await validate([])
    const omitted = await validate(undefined)
    expect(fork).not.toHaveBeenCalled()
    fork.mockRestore()
    expect(empty).toEqual(omitted)
    expect(empty.ok).toBe(false)
    expect(empty.formulaErrors).toEqual([
      expect.objectContaining({ colId: 'Stamp', count: 1 }),
      {
        tableId: 'Old',
        colId: 'Broken',
        name: 'ZeroDivisionError',
        message: expect.stringContaining('division by zero'),
        traceback: expect.stringContaining('ZeroDivisionError'),
        count: 1,
        rowIds: [1]
      }
    ])
    expect(empty.message).toMatch(/read as it stands: 2 formula error\(s\) across 2 cell\(s\)\.$/)
  }, 60_000)

  test('an on-demand table is left out; a formula that a spec sets in one is checked', async () => {
    const id = await createTestDoc(env, wsId, 'DocOnDemand')
    await raw(id, [
      [
        'AddTable',
        'Big',
        [
          { id: 'A', type: 'Int' },
          { id: 'B', type: 'Any', isFormula: true, formula: '$A + 1' }
        ]
      ],
      ['AddRecord', 'Big', null, { A: 1 }],
      ['UpdateRecord', '_grist_Tables', 2, { onDemand: true }]
    ])
    await rest(env, 'POST', `/docs/${id}/force-reload`)
    await withDoc(env, id, async (doc) => {
      expect((await doc.fetchTable('Big'))[3].B).toEqual([['E', 'Formula not supported']])
    })
    expect((await validate([], id)).ok).toBe(true)
    const { validated, applied } = await both(
      [{ op: 'add_column', tableId: 'Big', column: { colId: 'C', formula: '1 / 0' } }],
      id
    )
    expect(summary(validated.formulaErrors)).toEqual(['Big.C Formula not supported [1]'])
    expect(applied.formulaErrors).toEqual(validated.formulaErrors)
  }, 60_000)

  test('a table that cannot be read fails the call', async () => {
    const real = DocHandle.prototype.fetchTable
    const spy = spyOn(DocHandle.prototype, 'fetchTable').mockImplementation(function (
      this: DocHandle,
      tableId
    ) {
      return tableId === 'Orders'
        ? Promise.reject(new Error('no answer'))
        : real.call(this, tableId)
    })
    await expect(validate([]).finally(() => spy.mockRestore())).rejects.toThrow('no answer')
  }, 60_000)
})

describe('the throwaway fork', () => {
  const operations: Operations = [
    { op: 'add_table', tableId: 'OnlyOnFork', columns: [{ colId: 'A', formula: '1 / 0' }] },
    { op: 'add_records', tableId: 'OnlyOnFork', records: [{}] },
    { op: 'remove_column', tableId: 'Orders', colId: 'Nope' },
    { op: 'add_table', tableId: 'NeverRuns', columns: [{ colId: 'A' }] }
  ]

  /** How opening the first fork made since `forks` was set up ends. */
  async function openForkAgain(forks: { mock: { results: { value: unknown }[] } }) {
    const fork = (await forks.mock.results[0]?.value) as Awaited<ReturnType<DocHandle['fork']>>
    const conn = await WsConnection.connect(env)
    // The only real deletion check: GET /docs/:forkId still answers 200, off the trunk.
    return conn.openDoc(fork.docId).finally(() => conn.close())
  }

  test('a text Grist cannot read as the column’s type is refused in both modes, in the same words', async () => {
    const { validated, applied } = await both([
      { op: 'add_records', tableId: 'Orders', records: [{ Qty: 1 }, { Qty: '1,5 kg' }] }
    ])
    expect(validated.ok).toBe(false)
    expect(validated.structuralError).toMatch(
      /^Operation 0 \(add_records\) failed: Column "Orders\.Qty" has type Int, and Grist could not read "1,5 kg" as one/
    )
    expect(applied.success).toBe(false)
    expect(applied.message).toContain(
      (validated.structuralError as string).split(' in row ')[0] as string
    )
  }, 60_000)

  test('a refused operation ends the run; what ran before it is checked, and the document is untouched', async () => {
    const history = () => withDoc(env, docId, (doc) => doc.recentHistory())
    const before = await history()
    const forks = spyOn(DocHandle.prototype, 'fork')
    const validated = await validate(operations)
    expect(validated.structuralError).toMatch(
      /^Operation 2 \(remove_column\) failed: \[Sandbox\].*No such column/
    )
    expect(summary(validated.formulaErrors)).toEqual(['OnlyOnFork.A ZeroDivisionError [1]'])
    expect(validated.message).toMatch(/1 structural error; 1 formula error\(s\)/)
    expect(validated.note).toBeUndefined()
    await expect(openForkAgain(forks)).rejects.toThrow(/fork not found/)
    forks.mockRestore()
    expect(await history()).toEqual(before)
  }, 60_000)

  test('both modes close every document they open, so Grist unloads it after 30 idle seconds', async () => {
    const close = spyOn(DocHandle.prototype, 'closeDoc')
    const page: Operation = { op: 'create_page', name: 'P', widgets: [{ tableId: 'Orders' }] }
    const validated = await validate([page])
    expect(validated.ok).toBe(true)
    expect(validated.message).toMatch(/^Validation passed: 1 operation/)
    expect(close).toHaveBeenCalledTimes(2)
    const { undoToken } = await runApplySpec(env, { docId, operations: [page] })
    expect(close).toHaveBeenCalledTimes(3)
    close.mockRestore()
    expect((await runApplySpec(env, { docId, mode: 'undo', undoToken })).success).toBe(true)
  }, 60_000)

  test('is deleted even when it cannot be closed; one that cannot be deleted is reported', async () => {
    const real = DocHandle.prototype.closeDoc
    const forks = spyOn(DocHandle.prototype, 'fork')
    const close = spyOn(DocHandle.prototype, 'closeDoc').mockImplementation(async function (
      this: DocHandle
    ) {
      await real.call(this)
      throw new Error('no answer')
    })
    try {
      expect((await validate(operations)).note).toBeUndefined()
      await expect(openForkAgain(forks)).rejects.toThrow(/fork not found/)

      forks.mockClear()
      close.mockImplementation(async function (this: DocHandle) {
        await real.call(this)
        const fork = (await forks.mock.results[0]?.value) as { docId: string }
        await rest(env, 'DELETE', `/docs/${fork.docId}`)
      })
      const { note, structuralError } = await validate(operations)
      expect(note).toMatch(/^The throwaway fork \S+~\S+ could not be deleted \(DELETE .* 404/)
      expect(structuralError).toMatch(/^Operation 2/)
    } finally {
      close.mockRestore()
      forks.mockRestore()
    }
  }, 60_000)
})
