/**
 * One `where` across grist_query, update_where and delete_where, against Docker Grist: a write
 * refuses a filter or selects exactly the rows the read shows. Also what the endpoint both tools read
 * through, `POST /docs/:id/tables/:table/records/list`, answers to what they send.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { listMemberSql, wholeListSql } from '../src/compile.js'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, runApplySpec } from '../src/tools/apply-spec.js'
import { runQuery } from '../src/tools/query.js'
import {
  addRecords,
  asEditor,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace,
  records
} from './helpers.js'
import { ensureGrist } from './preload.js'

type Where = Exclude<Parameters<typeof runQuery>[1]['where'], string | undefined>
type FilterValue = Where[string]
type Operations = ApplySpecParams['operations']

const TIMEOUT = 60_000
const JAN_31 = 1769817600
const JAN_31_0930 = 1769851800

let env: GristEnv
let wsId: number
let docId: string

const raw = (actions: unknown[], noParse = false) =>
  rest(env, 'POST', `/docs/${docId}/apply${noParse ? '?noparse=true' : ''}`, actions)
const query = (tableId: string, where?: Where) =>
  runQuery(env, { docId, tableId, limit: 1000, ...(where ? { where } : {}) })
const sql = (statement: string, ...sqlArgs: Array<string | number>) =>
  runQuery(env, { docId, sql: statement, sqlArgs }).then((r) => r.records.map((row) => row.id))
const apply = (operations: Operations) => runApplySpec(env, { docId, operations })
const validate = async (operations: Operations) =>
  (await runApplySpec(env, { docId, mode: 'validate', operations })).validation

/** Mark the rows a filter finds, then delete the unmarked: a filter that finds nothing deletes them all. */
async function markThenDeleteTheRest(tableId: string, where: Where) {
  const operations: Operations = [
    { op: 'update_where', tableId, where, set: { Keep: true } },
    { op: 'delete_where', tableId, where: { Keep: false } }
  ]
  const validation = await validate(operations)
  const { success, partial, message, applied } = await apply(operations)
  return {
    refusal: validation?.structuralError ?? '',
    sameInApply: message.startsWith(validation?.structuralError ?? 'not refused'),
    success,
    partial: partial ?? false,
    matched: applied?.map((step) => step.matched),
    rowsLeft: (await records(env, docId, tableId)).map((row) => row.id)
  }
}
const preview = (tableId: string, where: Where) => ({
  op: 'delete_where' as const,
  tableId,
  where,
  dryRun: true
})
const column = (id: string, type: string, formula?: string) => ({
  id,
  type,
  isFormula: formula !== undefined,
  formula: formula ?? ''
})

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsWhere')
  docId = await createTestDoc(env, wsId)
  await raw([
    ['AddTable', 'People', [column('Name', 'Text')]],
    ['BulkAddRecord', 'People', [null, null], { Name: ['Ann', 'Bob'] }],
    [
      'AddTable',
      'Every',
      [
        column('Text', 'Text'),
        column('Numeric', 'Numeric'),
        column('Int', 'Int'),
        column('Bool', 'Bool'),
        column('Date', 'Date'),
        column('DateTime', 'DateTime:UTC'),
        column('Choice', 'Choice'),
        column('ChoiceList', 'ChoiceList'),
        column('Ref', 'Ref:People'),
        column('RefList', 'RefList:People'),
        column('Attachments', 'Attachments'),
        column('Twice', 'Numeric', '$Numeric * 2 if $Numeric else None'),
        column(
          'Found',
          'RefList:People',
          "People.lookupRecords(Name='Ann' if $Numeric == 5 else '')"
        ),
        column('Picked', 'ChoiceList', "['VIP'] if $Numeric == 5 else []"),
        column('Label', 'Any', '$Text or None'),
        column('Mark', 'Int')
      ]
    ]
  ])
  const full = {
    Text: 'a',
    Numeric: 5,
    Int: 5,
    Bool: true,
    Date: JAN_31,
    DateTime: JAN_31_0930,
    Choice: 'Gold',
    ChoiceList: ['L', 'VIP', 'new'],
    Ref: 1,
    RefList: ['L', 1, 2],
    Attachments: ['L', 1]
  }
  const noValue = (value: unknown) =>
    Object.fromEntries(Object.keys(full).map((colId) => [colId, value]))
  // Row 4 takes every type's default; row 5 holds, in every column, a text its type cannot read.
  for (const fields of [
    full,
    {
      ...full,
      Text: '5',
      Numeric: 7.5,
      Int: 0,
      Date: JAN_31 + 86400,
      Ref: 2,
      ChoiceList: ['L', 'VIP']
    },
    noValue(null),
    {},
    noValue('Q3 2026')
  ])
    await raw([['AddRecord', 'Every', null, fields]], true)
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
})

describe('a write refuses a filter or selects exactly the rows the read shows', () => {
  const UNREADABLE = 'Q3 2026'
  const REFUSAL =
    /^Operation 0 \(delete_where\) failed: Column "\w+" \(.*\) (?:stores .* "where" compares with the stored value|has no type|received an empty list)/
  const isReadableScalar = (value: unknown): value is string | number | boolean | null =>
    value === null || (typeof value !== 'object' && value !== UNREADABLE)

  /** The rows read, and the write's count for the filter alone and for it within those rows, or its refusal. */
  async function bothTools(where: Where) {
    const id = (await query('Every', where)).records.map((row) => row.id as number)
    const { success, applied, message } = await apply([
      preview('Every', where),
      preview('Every', 'id' in where ? { id } : { ...where, id })
    ])
    return { read: id.length, write: success ? applied?.map((step) => step.matched) : message }
  }

  test.each<[colId: string, selects: FilterValue[], refused: FilterValue[]]>([
    ['Text', ['a', '5', '', null, ['a', null], UNREADABLE], [5, true, ['a', 5], []]],
    [
      'Numeric',
      [5, 0, null, [5, 7.5], [5, null]],
      ['5', true, UNREADABLE, [5, UNREADABLE], '1970-01-01']
    ],
    ['Int', [5, 0, null, [5, 0]], ['5', false, 2.5, 3e9, UNREADABLE, [0, UNREADABLE]]],
    ['Bool', [true, false, [true, false]], ['true', 1, 0, null, UNREADABLE, [true, UNREADABLE]]],
    [
      'Date',
      ['2026-01-31', JAN_31, null, ['2026-01-31', '2026-02-01'], ['2026-01-31', null]],
      [
        '31/01/2026',
        '2026-02-29',
        '2026-01-31T00:00:00Z',
        '',
        true,
        UNREADABLE,
        ['2026-01-31', '01/02/2026']
      ]
    ],
    [
      'DateTime',
      ['2026-01-31T09:30:00.000Z', '2026-01-31T10:30:00+01:00', JAN_31_0930, null],
      [
        '2026-01-31 09:30',
        '31/01/2026 09:30',
        'today',
        UNREADABLE,
        ['2026-01-31T09:30:00Z', 'today']
      ]
    ],
    ['Choice', ['Gold', '', null, ['Gold', ''], UNREADABLE], [5, false]],
    ['ChoiceList', [null, [null]], ['VIP', ['VIP', 'new'], ['VIP', null], [], UNREADABLE]],
    ['Ref', [1, 0, [1, 2], [2, 0]], ['Ann', '1', null, true, 1.5, -1, UNREADABLE, [1, 'Bob'], []]],
    ['RefList', [null], [1, [1, 2], [1, null], [], 'Ann', UNREADABLE]],
    ['Attachments', [null], [1, [1], [], UNREADABLE]],
    ['Twice', [10, null, [10, 15]], ['10', true]],
    ['Found', [null], [1, [1], [], 'Ann']],
    ['Picked', [null], ['VIP', []]],
    ['Label', [], ['a', '5', null, ['a', UNREADABLE], []]],
    ['id', [1, [1, 2]], ['1', null, 1.5, 0, -5, [1, '2'], []]]
  ])(
    '%s',
    async (colId, selects, refused) => {
      const shown = (await query('Every')).records.map((row) => row[colId])
      const typed = selects.length > 0
      for (const value of typed ? [...selects, ...shown.filter(isReadableScalar)] : []) {
        const { read, write } = await bothTools({ [colId]: value })
        expect({ value, read, write }).toEqual({ value, read, write: [read, read] })
        expect(read).toBeGreaterThan(0)
      }
      for (const value of refused) {
        const { write } = await bothTools({ [colId]: value })
        expect({ value, write }).toEqual({ value, write: expect.stringMatching(REFUSAL) })
      }
    },
    TIMEOUT
  )

  test('null finds every list cell a read shows as []', async () => {
    const every = (await query('Every')).records
    for (const colId of ['ChoiceList', 'RefList', 'Attachments', 'Found', 'Picked']) {
      const empty = every.filter((row) => JSON.stringify(row[colId]) === '[]').map((row) => row.id)
      expect(empty.length).toBeGreaterThan(1)
      expect((await query('Every', { [colId]: null })).records.map((row) => row.id)).toEqual(empty)
    }
  })

  test('update_where changes the rows `id` names, as grist_query shows them', async () => {
    const where = { id: [1, 3], Text: ['a', null] }
    expect((await query('Every', where)).records.map((row) => row.id)).toEqual([1, 3])
    const done = await apply([{ op: 'update_where', tableId: 'Every', where, set: { Mark: 1 } }])
    expect(done.applied?.[0]?.matched).toBe(2)
    expect((await query('Every', { Mark: 1 })).records.map((row) => row.id)).toEqual([1, 3])
  })
})

describe('a filter that cannot match stops the spec before a later operation relies on it', () => {
  test.each<[string, Where, RegExp]>([
    ['a name on a reference', { Owner: 'Ann' }, /"Owner" \(Ref:People\) stores a row id/],
    ['null on a reference, which holds 0', { Owner: null }, /or by 0, the default of an empty/],
    ['no value at all', { Owner: [] }, /"Owner" \(Ref:People\) received an empty list/],
    ['one member of a list', { Tags: ['VIP'] }, /"Tags" \(ChoiceList\) stores a list/],
    ['the row id an untyped formula reads as', { Manager: 1 }, /"Manager" \(Any\) has no type/]
  ])(
    '%s',
    async (_name, where, refusal) => {
      const tableId = `Jobs${Math.random().toString(36).slice(2)}`
      await raw([
        [
          'AddTable',
          tableId,
          [
            column('Owner', 'Ref:People'),
            column('Tags', 'ChoiceList'),
            column('Manager', 'Any', '$Owner'),
            column('Keep', 'Bool')
          ]
        ],
        [
          'BulkAddRecord',
          tableId,
          [null, null, null, null],
          { Owner: [1, 2, 1, 0], Tags: [['L', 'VIP'], ['L', 'VIP', 'x'], null, ['L', 'y']] }
        ]
      ])
      expect(await markThenDeleteTheRest(tableId, where)).toEqual({
        refusal: expect.stringMatching(refusal),
        sameInApply: true,
        success: false,
        partial: false,
        matched: [],
        rowsLeft: [1, 2, 3, 4]
      })
    },
    TIMEOUT
  )

  test(
    'null marks the rows whose formula finds nothing, so the delete that follows spares them',
    async () => {
      await raw([
        [
          'AddTable',
          'Teams',
          [
            column('Lead', 'Text'),
            column('Members', 'RefList:People', 'People.lookupRecords(Name=$Lead)'),
            column('Keep', 'Bool')
          ]
        ],
        ['BulkAddRecord', 'Teams', [null, null, null], { Lead: ['Ann', 'nobody', 'none'] }]
      ])
      expect(await markThenDeleteTheRest('Teams', { Members: null })).toMatchObject({
        success: true,
        matched: [2, 1],
        rowsLeft: [2, 3]
      })
    },
    TIMEOUT
  )

  test(
    'a column typed earlier in the spec takes a filter; one that loses its type does not',
    async () => {
      await raw([
        ['AddTable', 'Retyping', [column('Boss', 'Any', "People.lookupOne(Name='Ann')")]],
        ['AddRecord', 'Retyping', null, {}]
      ])
      const retype = (type: string) => ({
        op: 'modify_column' as const,
        tableId: 'Retyping',
        colId: 'Boss',
        changes: { type }
      })
      const byBoss = preview('Retyping', { Boss: 1 })
      const typed = await apply([retype('Ref:People'), byBoss])
      expect(typed.applied?.[1]?.matched).toBe(1)
      expect((await apply([retype('Any'), byBoss])).message).toContain('"Boss" (Any) has no type')
    },
    TIMEOUT
  )

  test(
    'a date written and then filtered in one spec finds its row, or the filter is refused',
    async () => {
      const seen = (where: Where) => ({
        op: 'update_where' as const,
        tableId: 'Visits',
        where,
        set: { Seen: true }
      })
      const done = await apply([
        {
          op: 'add_table',
          tableId: 'Visits',
          columns: [
            { colId: 'Day', type: 'Date' },
            { colId: 'Utc', type: 'DateTime:UTC' },
            { colId: 'NewYork', type: 'DateTime:America/New_York' },
            { colId: 'Seen', type: 'Bool' }
          ]
        },
        {
          op: 'add_records',
          tableId: 'Visits',
          records: [
            { Day: '2026-02-01', Utc: '2026-02-01 09:30', NewYork: '2026-02-01T09:30:00-05:00' },
            { Day: '2026-02-02T09:30:00Z', Utc: null, NewYork: '2026-02-01 09:30' },
            { Day: null, Utc: null, NewYork: '2026-02-01T09:30:00Z' }
          ]
        },
        seen({ Day: '2026-02-01' }),
        seen({ Utc: '2026-02-01T09:30:00Z' }),
        seen({ NewYork: '2026-02-01T09:30:00-05:00' })
      ])
      expect(done.applied?.slice(2).map((step) => step.matched)).toEqual([1, 1, 2])
      expect((await query('Visits')).records.map((row) => [row.Day, row.NewYork])).toEqual([
        ['2026-02-01', '2026-02-01T14:30:00.000Z'],
        ['2026-02-02', '2026-02-01T14:30:00.000Z'],
        [null, '2026-02-01T09:30:00.000Z']
      ])
      for (const [colId, given] of [
        ['Day', '2026-02-02T09:30:00Z'],
        ['Utc', '2026-02-01 09:30'],
        ['NewYork', '2026-02-01 09:30'],
        ['NewYork', '2026-02-01']
      ] as const)
        expect((await apply([seen({ [colId]: given })])).message).toContain('is not such a value')
    },
    TIMEOUT
  )
})

describe('the SQL a refusal gives', () => {
  test(
    'finds the rows a read shows as a list with one member or as the whole list, whatever else the column holds',
    async () => {
      const choices = [['VIP', 'x'], ['x', 'VIP'], ['VIP']]
      const rowIds = [[1, 2], [2, 1], [1]]
      const types = { Tags: 'ChoiceList', Type: 'ChoiceList', Atom: 'ChoiceList' }
      const refTypes = { Refs: 'RefList:People', Files: 'Attachments' }
      const colIds = [...Object.keys(types), ...Object.keys(refTypes)]
      const listsOf = (colId: string) => (colId in refTypes ? rowIds : choices)
      const texts = [
        'free, text',
        '[broken',
        '{"a":',
        '1',
        'true',
        '{"a":1}',
        '{"a":"VIP"}',
        '"VIP"',
        ' ["VIP","x"]',
        ' [1,2]',
        '[ 1 , 2 ]',
        '[1,1]',
        '[]',
        '[1,"x"]',
        '[1,null]',
        '[1,false]',
        '[1,[2]]',
        '[1.0]',
        '[1,1.5]',
        '[["VIP"]]',
        '["Ann"]'
      ]
      const errorBlob = ['E', 'ValueError']
      await raw([
        [
          'AddTable',
          'Lists',
          Object.entries({ ...types, ...refTypes }).map(([id, type]) => column(id, type))
        ]
      ])
      for (const cell of [0, 1, 2, ...texts, errorBlob, null]) {
        const stored = (colId: string) =>
          typeof cell === 'number' ? ['L', ...(listsOf(colId)[cell] ?? [])] : cell
        await raw(
          [['AddRecord', 'Lists', null, Object.fromEntries(colIds.map((id) => [id, stored(id)]))]],
          true
        )
      }
      const { records: rows } = await query('Lists')
      for (const colId of colIds) {
        const [members = []] = listsOf(colId)
        const [member = ''] = members
        const shownAs = (matches: (list: unknown[]) => boolean) =>
          rows.flatMap(({ id, [colId]: cell }) =>
            Array.isArray(cell) && matches(cell) ? [id] : []
          )
        const refused = await apply([preview('Lists', { [colId]: members })])
        const given = /to the document: (SELECT .*)\. /.exec(refused.message)?.[1] ?? ''
        expect(given).toBe(listMemberSql('Lists', colId))
        const holders = shownAs((list) => list.includes(member))
        expect(holders.slice(0, 3)).toEqual([1, 2, 3])
        expect(await sql(given, member)).toEqual(holders)
        expect(await sql(wholeListSql('Lists', colId), ...members)).toEqual(
          shownAs((list) => JSON.stringify(list) === JSON.stringify(members))
        )
        expect(await sql(wholeListSql('Lists', colId), 1, 'x')).toEqual([])
      }
      for (const colId of Object.keys(refTypes)) {
        const allTextsShownAsText = rows.filter((row) => row[colId] === '["Ann"]')
        expect(allTextsShownAsText).toHaveLength(1)
        expect(await sql(listMemberSql('Lists', colId), 'Ann')).toEqual(
          allTextsShownAsText.map((row) => row.id)
        )
      }
      expect(await sql(listMemberSql('Every', 'Attachments'), 1)).toEqual([1, 2])
      const failsInRow2 =
        "1/0 if $id == 2 else People.lookupRecords(Name='Ann' if $id == 1 else '')"
      await raw([['AddColumn', 'Lists', 'Fails', column('Fails', 'RefList:People', failsInRow2)]])
      expect(await sql(listMemberSql('Lists', 'Fails'), 1)).toEqual([1])
    },
    TIMEOUT
  )

  test(
    'takes [0,1] for a list, because a formula list and a text cell store it alike',
    async () => {
      await raw([
        [
          'AddTable',
          'Pairs',
          [
            column('Owner', 'Ref:People'),
            column('Reviewer', 'Ref:People'),
            column('Both', 'RefList:People', '[$Owner, $Reviewer]'),
            column('Typed', 'RefList:People')
          ]
        ]
      ])
      await raw([['AddRecord', 'Pairs', null, { Owner: 0, Reviewer: 1, Typed: '[0,1]' }]], true)
      const [row] = (await query('Pairs')).records
      expect(row).toMatchObject({ Both: [0, 1], Typed: '[0,1]' })
      for (const colId of ['Both', 'Typed'])
        expect(await sql(listMemberSql('Pairs', colId), 1)).toEqual([1])
    },
    TIMEOUT
  )

  test(
    'fails on a list a retype or an undone removal left as a blob, and says to read the column, which finds every row',
    async () => {
      const retype = (colId: string, type: string) => ({
        op: 'modify_column' as const,
        tableId: 'Owned',
        colId,
        changes: { type }
      })
      const built = await apply([
        {
          op: 'add_table',
          tableId: 'Owned',
          columns: [
            { colId: 'Owners', type: 'Ref:People' },
            { colId: 'Tags', type: 'Text' },
            { colId: 'Tier', type: 'Choice' },
            { colId: 'Labels', type: 'ChoiceList' },
            { colId: 'Keep', type: 'Bool' }
          ]
        },
        {
          op: 'add_records',
          tableId: 'Owned',
          records: [
            { Owners: 1, Tags: '["VIP"]', Tier: '["VIP"]', Labels: ['VIP'] },
            { Owners: 1, Tags: '["VIP"]', Tier: '["VIP"]', Labels: ['VIP', 'new'] },
            { Owners: 2, Tags: '["new"]', Tier: '["new"]', Labels: ['new'] }
          ]
        },
        retype('Owners', 'RefList:People'),
        retype('Tags', 'ChoiceList'),
        retype('Tier', 'ChoiceList'),
        {
          op: 'update_records',
          tableId: 'Owned',
          updates: [
            { id: 2, fields: { Owners: [1, 2], Tags: ['VIP', 'new'], Tier: ['VIP', 'new'] } }
          ]
        }
      ])
      expect(built.success).toBe(true)
      const { undoToken } = await apply([
        { op: 'remove_column', tableId: 'Owned', colId: 'Labels' }
      ])
      await runApplySpec(env, { docId, mode: 'undo', undoToken })
      const explained =
        /malformed JSON\. .* a list stored in Grist's binary form, which SQL cannot read: read the column/
      const { records: rows } = await query('Owned')
      for (const [colId, member, other] of [
        ['Owners', 1, 2],
        ['Tags', 'VIP', 'new'],
        ['Tier', 'VIP', 'new'],
        ['Labels', 'VIP', 'new']
      ] as const) {
        const holders = rows.filter((row) => (row[colId] as unknown[]).includes(member))
        expect(holders.map((row) => row.id)).toEqual([1, 2])
        await expect(sql(listMemberSql('Owned', colId), member)).rejects.toThrow(explained)
        await expect(sql(wholeListSql('Owned', colId), member, other)).rejects.toThrow(explained)
      }
      expect((await markThenDeleteTheRest('Owned', { id: [1, 2] })).rowsLeft).toEqual([1, 2])
    },
    TIMEOUT
  )
})

describe('POST /tables/:id/records/list, the read both tools use', () => {
  beforeAll(async () => {
    await raw([
      [
        'AddTable',
        'Orders',
        [column('Item', 'Text'), column('Margin', 'Numeric'), column('Owner', 'Ref:People')]
      ],
      [
        'BulkAddRecord',
        'Orders',
        [null, null, null, null],
        {
          Item: ['a', 'b', 'secret', 'd'],
          Margin: [10, 20, 30, 10],
          Owner: [1, 2, 1, 0]
        }
      ],
      ['AddRecord', '_grist_ACLResources', -1, { tableId: 'Orders', colIds: '*' }],
      ['AddRecord', '_grist_ACLResources', -2, { tableId: 'Orders', colIds: 'Margin' }],
      [
        'AddRecord',
        '_grist_ACLRules',
        null,
        {
          resource: -1,
          aclFormula: "user.Access != OWNER and rec.Item == 'secret'",
          permissionsText: '-R'
        }
      ],
      [
        'AddRecord',
        '_grist_ACLRules',
        null,
        { resource: -2, aclFormula: 'user.Access != OWNER', permissionsText: '-R' }
      ]
    ])
  }, TIMEOUT)

  test(
    'an unsorted read keeps row id order, so its pages neither repeat nor skip a dragged row',
    async () => {
      const page = async (params: { limit?: number; offset?: number; sort?: string[] }) =>
        (await runQuery(env, { docId, tableId: 'Dragged', ...params })).records.map((row) => row.id)
      await raw([
        ['AddTable', 'Dragged', [column('Item', 'Text')]],
        [
          'BulkAddRecord',
          'Dragged',
          [null, null, null],
          { Item: ['a', 'b', 'c'], manualSort: [30, 20, 10] }
        ]
      ])
      expect(await page({})).toEqual([1, 2, 3])
      expect(await page({ sort: ['manualSort'] })).toEqual([3, 2, 1])
      expect(await page({ limit: 2 })).toEqual([1, 2])
      await raw([['UpdateRecord', 'Dragged', 2, { manualSort: 40 }]])
      expect(await page({ limit: 2, offset: 2 })).toEqual([3])
    },
    TIMEOUT
  )

  test('a sort entry naming two columns sorts by both', async () => {
    const sorted = await runQuery(env, { docId, tableId: 'Orders', sort: ['Owner,-Margin'] })
    expect(sorted.records.map((row) => row.Margin)).toEqual([10, 30, 10, 20])
  })

  test(
    'a restricted editor writes only what they are shown, and a filter on a hidden column is refused',
    async () => {
      await asEditor(async () => {
        expect((await query('Orders', { Item: ['a', 'secret'] })).records.map((r) => r.id)).toEqual(
          [1]
        )
        const shown = await apply([preview('Orders', { Item: ['a', 'secret'] })])
        expect(shown.applied?.[0]?.matched).toBe(1)
        const hidden = await apply([preview('Orders', { Margin: 10 })])
        expect(hidden.message).toMatch(/Column "Margin" does not exist in table "Orders"/)
      })
    },
    TIMEOUT
  )

  test(
    'Grist ignores the filter on a metatable for a restricted editor, as the description says',
    async () => {
      const named = { tableId: 'Orders' }
      expect((await query('_grist_Tables', named)).rowCount).toBe(1)
      const everyTable = (await query('_grist_Tables')).rowCount
      expect(everyTable).toBeGreaterThan(1)
      expect((await asEditor(() => query('_grist_Tables', named))).rowCount).toBe(everyTable)
    },
    TIMEOUT
  )

  test(
    '400 email addresses and 1,300 dates are answered in both tools, and over 1 MB is explained',
    async () => {
      await raw([['AddTable', 'Mail', [column('Email', 'Text'), column('Sent', 'Date')]]])
      await addRecords(env, docId, 'Mail', [
        { Email: 'person-7@department.example.com', Sent: JAN_31 },
        { Email: 'nobody@example.com', Sent: 0 }
      ])
      const people = (length: number) =>
        Array.from({ length }, (_, i) => `person-${i}@department.example.com`)
      const dates = Array.from({ length: 1300 }, (_, i) =>
        new Date((JAN_31 + i * 86400) * 1000).toISOString().slice(0, 10)
      )
      for (const where of [{ Email: people(400) }, { Sent: dates }] satisfies Where[] as Where[]) {
        expect((await query('Mail', where)).records.map((row) => row.id)).toEqual([1])
        expect((await apply([preview('Mail', where)])).applied?.[0]?.matched).toBe(1)
      }
      const tooMany = { Email: people(30_000) }
      const explained = /413: the list of values .* too large .* Split the list over several calls/
      await expect(query('Mail', tooMany)).rejects.toThrow(explained)
      expect((await apply([preview('Mail', tooMany)])).message).toMatch(explained)
    },
    TIMEOUT
  )
})

describe('the exceptions the descriptions name', () => {
  test('two cells read alike, and the value shown finds only the one stored as its type stores it', async () => {
    await raw([
      [
        'AddTable',
        'Alike',
        [
          column('Day', 'Date'),
          column('Tags', 'Text'),
          column('Ratio', 'Numeric', "[None, float('nan'), float('inf')][$id - 1]"),
          column('Open', 'ChoiceList', "None if $id == 1 else (t for t in $Tags if t != 'done')")
        ]
      ]
    ])
    await addRecords(env, docId, 'Alike', [
      { Day: JAN_31, Tags: '' },
      { Day: JAN_31_0930, Tags: '[]' }
    ])
    await raw([['ModifyColumn', 'Alike', 'Tags', { type: 'ChoiceList' }]])
    await raw([['AddRecord', 'Alike', null, { Day: JAN_31_0930, Tags: '[]' }]], true)
    const shown = { Day: '2026-01-31', Tags: [], Ratio: null, Open: [] }
    expect((await query('Alike')).records).toEqual([
      { id: 1, ...shown },
      { id: 2, ...shown },
      { id: 3, ...shown }
    ])
    for (const where of [
      { Day: '2026-01-31' },
      { Tags: null },
      { Ratio: null },
      { Open: null }
    ] as Where[])
      expect((await query('Alike', where)).records.map((row) => row.id)).toEqual([1])
  })

  test('a record, a date or a list an untyped formula returns is not found by what it reads as', async () => {
    await raw([
      [
        'AddTable',
        'Untyped',
        [
          column('Who', 'Any', "People.lookupOne(Name='Ann')"),
          column('Day', 'Any', 'datetime.date(2026, 1, 31)'),
          column('Found', 'Any', "People.lookupRecords(Name='nobody')")
        ]
      ],
      ['AddRecord', 'Untyped', null, {}]
    ])
    expect((await query('Untyped')).records).toEqual([
      { id: 1, Who: 1, Day: '2026-01-31', Found: [] }
    ])
    for (const [colId, shown] of [
      ['Who', 1],
      ['Day', '2026-01-31'],
      ['Found', null]
    ] as const)
      expect((await query('Untyped', { [colId]: shown })).rowCount).toBe(0)
  })

  test('a time stored to the microsecond is shown to the millisecond, which does not find it as its full text does', async () => {
    await raw([['AddTable', 'Stamps', [column('At', 'DateTime:UTC')]]])
    await addRecords(env, docId, 'Stamps', [{ At: JAN_31_0930 + 0.123456 }])
    const [row] = (await query('Stamps')).records
    expect(row?.At).toBe('2026-01-31T09:30:00.123Z')
    expect((await query('Stamps', { At: row?.At as string })).rowCount).toBe(0)
    for (const At of ['2026-01-31T09:30:00.123456Z', JAN_31_0930 + 0.123456])
      expect((await query('Stamps', { At })).rowCount).toBe(1)
  })

  test(
    'in an on-demand table null matches no row and "5" finds 5, and a write filters it only by id',
    async () => {
      await raw([['AddTable', 'Archive', [column('Qty', 'Numeric'), column('Keep', 'Bool')]]])
      await addRecords(env, docId, 'Archive', [{ Qty: 5 }, { Qty: null }])
      expect((await query('Archive', { Qty: null })).rowCount).toBe(1)
      expect((await query('Archive', { Qty: '5' })).rowCount).toBe(0)
      const [table] = (await query('_grist_Tables', { tableId: 'Archive' })).records
      await raw([['UpdateRecord', '_grist_Tables', table?.id, { onDemand: true }]])
      await rest(env, 'POST', `/docs/${docId}/force-reload`)
      expect((await query('Archive', { Qty: null })).rowCount).toBe(0)
      expect((await query('Archive', { Qty: '5' })).rowCount).toBe(1)

      expect(await markThenDeleteTheRest('Archive', { Qty: null })).toMatchObject({
        refusal: expect.stringContaining('"Qty" (Numeric) is in an on-demand table'),
        sameInApply: true,
        success: false,
        rowsLeft: [1, 2]
      })
      const byValue = await apply([preview('Archive', { Qty: 5 })])
      expect(byValue.message).toContain('A write can filter here only by "id"')
      const byId = await apply([preview('Archive', { id: [1, 2] })])
      expect(byId.applied?.[0]?.matched).toBe(2)
    },
    TIMEOUT
  )
})
