/**
 * An ISO date is stored as that date on every column format, against Docker Grist: first what Grist
 * does with the two forms the compiler sends, then every operation that writes a date.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, runApplySpec } from '../src/tools/apply-spec.js'
import { getSchema } from '../src/tools/get-schema.js'
import { runQuery } from '../src/tools/query.js'
import { DocHandle } from '../src/ws.js'
import {
  addRecords,
  asEditor,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace,
  records,
  typedRecords
} from './helpers.js'
import { ensureGrist } from './preload.js'

type Operations = ApplySpecParams['operations']

/** Bare is a type Grist's interface never stores, but older versions of this server did. */
const TYPES = {
  Day: 'Date',
  Bare: 'DateTime',
  Utc: 'DateTime:UTC',
  Paris: 'DateTime:Europe/Paris'
}
type TypeName = keyof typeof TYPES
/** YYYY-DD-MM reads the ISO text with day and month swapped, DD MMM HHmm reads the year of "01 Feb 2025" as a time. */
const FORMATS = {
  Default: '',
  DayFirst: 'DD/MM/YYYY',
  YearDayMonth: 'YYYY-DD-MM',
  NoYear: 'DD MMM HHmm'
}
const COLUMNS = (Object.keys(TYPES) as TypeName[]).flatMap((type) =>
  Object.entries(FORMATS).map(([format, dateFormat]) => ({
    id: `${type}_${format}`,
    type,
    fields: { type: TYPES[type], widgetOptions: JSON.stringify({ dateFormat }) }
  }))
)

let env: GristEnv
let wsId: number
let docId: string

const epoch = (iso: string) => Date.parse(iso) / 1000
const apply = (operations: Operations) => runApplySpec(env, { docId, operations })
const createDates = (tableId: string) =>
  createTable(env, docId, tableId, [{ id: 'Key', fields: { type: 'Int' } }, ...COLUMNS])
const typeOf = async (tableId: string, colId: string) => {
  const { tables } = await getSchema(env, { docId, tables: [tableId], includeColumns: true })
  return tables?.[0]?.columns.find((column) => column.colId === colId)?.type
}
const setDocumentZone = (timezone: string) =>
  rest(env, 'POST', `/docs/${docId}/apply`, [['UpdateRecord', '_grist_DocInfo', 1, { timezone }]])
const inEveryColumn = (value: string) => Object.fromEntries(COLUMNS.map(({ id }) => [id, value]))
const cells = async (tableId: string, columns = COLUMNS) =>
  (await records(env, docId, tableId)).map(({ fields }) =>
    Object.fromEntries(columns.map(({ id }) => [id, fields[id]]))
  )

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsDates')
  docId = await createTestDoc(env, wsId)
  await setDocumentZone('Europe/Paris')
}, 60_000)

afterAll(async () => {
  if (wsId) await deleteWorkspace(env, wsId)
})

describe('what Grist stores for the forms a date is sent in', () => {
  const send = async (tableId: string, columns: typeof COLUMNS, values: Array<string | number>) => {
    await createTable(env, docId, tableId, columns)
    await rest(env, 'POST', `/docs/${docId}/apply`, [
      [
        'BulkAddRecord',
        tableId,
        values.map(() => null),
        Object.fromEntries(columns.map(({ id }) => [id, values]))
      ]
    ])
    return cells(tableId, columns)
  }

  test('9 or 10 digits, or the name of the month, and a time are that day and time in the column’s zone, on every format', async () => {
    const expected = {
      '1769904000T09:30': '2026-02-01T08:30Z',
      '1783296000T09:30:15': '2026-07-06T07:30:15Z',
      '1738368000T00:00': '2025-01-31T23:00Z',
      '100051200T09:30': '1973-03-04T08:30Z',
      '9999936000T24:00': '2286-11-20T23:00Z',
      'February 1 1960 09:30': '1960-02-01T08:30Z',
      'June 5 1940 00:00': '1940-06-04T23:00Z',
      'December 1 2286 24:00': '2286-12-01T23:00Z'
    }
    const zoned = COLUMNS.filter(({ type }) => type === 'Paris')
    expect(await send('Forms', zoned, Object.keys(expected))).toEqual(
      Object.values(expected).map((moment) =>
        Object.fromEntries(zoned.map(({ id }) => [id, epoch(moment)]))
      )
    )
  })

  test('a number is stored exactly in a Date and a DateTime column', async () => {
    const numbers = [1769904000, 0, -86400, 1769938200.123456, 4118067000.654321, -312906599.999999]
    expect(await send('Numbers', COLUMNS, numbers)).toEqual(
      numbers.map((number) => Object.fromEntries(COLUMNS.map(({ id }) => [id, number])))
    )
  })
})

describe('an ISO date is stored as that date on every format', () => {
  /** What each value is in a Date, in a DateTime whose zone is UTC or not named, and in a Paris one. */
  const STORED = {
    '2026-02-01': ['2026-02-01', '2026-02-01T00:00Z', '2026-01-31T23:00Z'],
    '2025-07-06 09:30': ['2025-07-06', '2025-07-06T09:30Z', '2025-07-06T07:30Z'],
    '2025-02-01T09:30:15': ['2025-02-01', '2025-02-01T09:30:15Z', '2025-02-01T08:30:15Z'],
    '0022-04-16 08:42Z': ['0022-04-16', '0022-04-16T08:42Z', '0022-04-16T08:42Z'],
    '2026-02-01T23:30-05:00': ['2026-02-01', '2026-02-02T04:30Z', '2026-02-02T04:30Z'],
    '2026-02-01 09:30:00+05': ['2026-02-01', '2026-02-01T04:30Z', '2026-02-01T04:30Z'],
    '2026-02-01T09:30:00.25': [
      '2026-02-01',
      '2026-02-01T09:30:00.250Z',
      '2026-02-01T08:30:00.250Z'
    ],
    '1970-01-01T09:30': ['1970-01-01', '1970-01-01T09:30Z', '1970-01-01T08:30Z'],
    '1960-02-01': ['1960-02-01', '1960-02-01T00:00Z', '1960-01-31T23:00Z'],
    '2300-07-08T09:30': ['2300-07-08', '2300-07-08T09:30Z', '2300-07-08T08:30Z'],
    // Paris skips the first of these times and has the second twice.
    '2026-03-29T02:30': ['2026-03-29', '2026-03-29T02:30Z', '2026-03-29T01:30Z'],
    '2026-10-25T02:30': ['2026-10-25', '2026-10-25T02:30Z', '2026-10-25T00:30Z']
  } satisfies Record<string, [string, string, string]>
  const values = Object.keys(STORED)
  const stored = Object.values(STORED).map(([day, utc, paris]) => {
    const moments = { Day: day, Bare: utc, Utc: utc, Paris: paris }
    return Object.fromEntries(COLUMNS.map(({ id, type }) => [id, epoch(moments[type])]))
  })
  const keyed = values.map((value, Key) => ({ Key, dates: inEveryColumn(value) }))

  const WAYS: Record<string, (tableId: string) => Operations> = {
    add_records: (tableId) => [
      { op: 'add_records', tableId, records: keyed.map(({ dates }) => dates) }
    ],
    update_records: (tableId) => [
      {
        op: 'update_records',
        tableId,
        updates: keyed.map(({ Key, dates }) => ({ id: Key + 1, fields: dates }))
      }
    ],
    'update_where set': (tableId) =>
      keyed.map(({ Key, dates }) => ({ op: 'update_where', tableId, where: { Key }, set: dates })),
    'upsert_records fields': (tableId) => [
      {
        op: 'upsert_records',
        tableId,
        records: keyed.map(({ Key, dates }) => ({ require: { Key }, fields: dates }))
      }
    ],
    'upsert_records require': (tableId) => [
      {
        op: 'upsert_records',
        tableId,
        records: keyed.map(({ dates }) => ({ require: dates, fields: {} }))
      }
    ]
  }

  test.each(Object.keys(WAYS))('through %s, and again without a change', async (way) => {
    const tableId = `Way${Object.keys(WAYS).indexOf(way)}`
    await createDates(tableId)
    if (way.startsWith('update') || way.endsWith('fields'))
      await addRecords(
        env,
        docId,
        tableId,
        keyed.map(({ Key }) => ({ Key }))
      )
    const operations = WAYS[way]?.(tableId) ?? []
    expect((await apply(operations)).success).toBe(true)
    expect(await cells(tableId)).toEqual(stored)
    if (way === 'add_records') return
    expect((await apply(operations)).undoToken).toBeUndefined()
    expect(await cells(tableId)).toEqual(stored)
  }, 60_000)

  test('an empty time as Postgres prints it is the year 1, not 2001', async () => {
    await createDates('YearOne')
    await apply([
      { op: 'add_records', tableId: 'YearOne', records: [inEveryColumn('0001-01-01 00:00:00+00')] }
    ])
    const YEAR_1 = -62135596800
    expect(await cells('YearOne')).toEqual([
      Object.fromEntries(COLUMNS.map(({ id }) => [id, YEAR_1]))
    ])
  })

  test('a value grist_query reads and an update writes back changes nothing', async () => {
    await createDates('Back')
    await apply(WAYS.add_records?.('Back') ?? [])
    const { records: read } = await runQuery(env, { docId, tableId: 'Back' })
    const { success, applied } = await apply([
      {
        op: 'update_records',
        tableId: 'Back',
        updates: read.map(({ id, ...fields }) => ({ id: id as number, fields })) as never
      }
    ])
    expect(success).toBe(true)
    expect(applied?.[0]?.modified).toBe(false)
    expect(await cells('Back')).toEqual(stored)
  }, 60_000)

  test('a value written, then filtered in the same spec, finds its row in every form a filter takes', async () => {
    const DAYS = ['2026-02-01', '2025-07-06', '1969-12-31', '1970-01-01']
    const MOMENTS = [
      '2026-02-01T09:30Z',
      '2025-07-06 09:30:15-05:00',
      '2026-02-01 09:30+05',
      '2026-02-01T09:30:00.123456Z',
      '1970-01-01T00:00Z'
    ]
    await createDates('Found')
    const forms = COLUMNS.flatMap(({ id, type }) =>
      (type === 'Day' ? DAYS : MOMENTS).map((value) => ({ [id]: value }))
    )
    const { applied } = await apply([
      { op: 'add_records', tableId: 'Found', records: forms },
      ...forms.map((where) => ({
        op: 'delete_where' as const,
        tableId: 'Found',
        where,
        dryRun: true
      }))
    ])
    expect(applied?.slice(1).map(({ matched }) => matched)).toEqual(forms.map(() => 1))
  }, 60_000)

  test('two upsert keys that are one date make one row, and two forms only Grist can match are refused', async () => {
    await createDates('Keys')
    const upsert = (...keys: Array<Record<string, string>>) =>
      apply([
        {
          op: 'upsert_records',
          tableId: 'Keys',
          records: keys.map((require, Key) => ({ require, fields: { Key } }))
        }
      ])
    const rows = async () => (await records(env, docId, 'Keys')).map(({ fields }) => fields.Key)
    await upsert({ Day_YearDayMonth: '2026-02-01' }, { Day_YearDayMonth: '2026-02-01T10:00' })
    expect(await rows()).toEqual([1])

    const refused = await upsert(
      { Paris_Default: '2026-02-01T09:30' },
      { Paris_Default: '2026-02-01T08:30Z' }
    )
    expect(refused.success).toBe(false)
    expect(refused.message).toContain('a time without one and the same moment with Z')
    expect(await rows()).toEqual([1])

    await upsert({ Paris_Default: '2026-02-01T09:30' }, { Paris_Default: '2026-02-01 09:30' })
    expect(await rows()).toEqual([1, 1])
  }, 60_000)
})

describe('a DateTime column created with no zone gets the document’s', () => {
  const READ = '$At.strftime("%Y-%m-%d %H:%M")'

  test('so the spec that creates it writes, filters and reads it in local time, winter and summer', async () => {
    const operations: Operations = [
      {
        op: 'add_table',
        tableId: 'Visits',
        columns: [
          { colId: 'At', type: 'DateTime' },
          { colId: 'Read', type: 'Text', formula: READ },
          { colId: 'Seen', type: 'Bool' }
        ]
      },
      { op: 'add_column', tableId: 'Visits', column: { colId: 'Left', type: 'DateTime' } },
      {
        op: 'add_records',
        tableId: 'Visits',
        records: [
          { At: '2026-02-01T09:30', Left: '2026-02-01' },
          { At: '2026-07-06T09:30', Left: '2026-07-06T10:00Z' }
        ]
      },
      {
        op: 'update_where',
        tableId: 'Visits',
        where: { At: '2026-07-06T07:30Z', Left: '2026-07-06T12:00+02:00' },
        set: { Seen: true, Left: '2026-07-06T12:15' }
      }
    ]
    const validated = await runApplySpec(env, { docId, operations, mode: 'validate' })
    expect(validated.validation?.ok).toBe(true)
    const { success, applied } = await apply(operations)
    expect(success).toBe(true)
    expect(applied?.at(-1)?.matched).toBe(1)
    expect((await records(env, docId, 'Visits')).map(({ fields }) => fields)).toMatchObject([
      {
        At: epoch('2026-02-01T08:30Z'),
        Left: epoch('2026-01-31T23:00Z'),
        Read: '2026-02-01 09:30',
        Seen: false
      },
      {
        At: epoch('2026-07-06T07:30Z'),
        Left: epoch('2026-07-06T10:15Z'),
        Read: '2026-07-06 09:30',
        Seen: true
      }
    ])
    const found = (At: string) => runQuery(env, { docId, tableId: 'Visits', where: { At } })
    expect((await found('2026-07-06T09:30+02:00')).rowCount).toBe(1)
    const asUtc = await found('2026-07-06T09:30')
    expect(asUtc.rowCount).toBe(0)
    expect(asUtc.note).toContain('without Z or an offset is UTC to a filter on a DateTime column')
    expect(await typeOf('Visits', 'At')).toBe('DateTime:Europe/Paris')
    expect(await typeOf('Visits', 'Left')).toBe('DateTime:Europe/Paris')
  }, 60_000)

  test('a retype reads the text of its cells in that zone, and giving the type back changes nothing', async () => {
    await createTable(env, docId, 'Retyped', [
      { id: 'At', fields: { type: 'Text' } },
      { id: 'Bare', fields: { type: 'DateTime' } },
      { id: 'Tokyo', fields: { type: 'DateTime:Asia/Tokyo' } }
    ])
    await addRecords(env, docId, 'Retyped', [{ At: '2026-02-01T09:30' }])
    const retype = (types: Record<string, string>) =>
      apply(
        Object.entries(types).map(([colId, type]) => ({
          op: 'modify_column',
          tableId: 'Retyped',
          colId,
          changes: { type }
        }))
      )
    await retype({ At: 'DateTime' })
    const [row] = await records(env, docId, 'Retyped')
    expect(row?.fields.At).toBe(epoch('2026-02-01T08:30Z'))

    const stored = { At: 'DateTime:Europe/Paris', Bare: 'DateTime', Tokyo: 'DateTime:Asia/Tokyo' }
    for (const given of [stored, { At: 'DateTime', Bare: 'DateTime', Tokyo: 'DateTime' }]) {
      const { success, undoToken } = await retype(given)
      expect({ success, undoToken }).toEqual({ success: true, undoToken: undefined })
      for (const [colId, type] of Object.entries(stored))
        expect(await typeOf('Retyped', colId)).toBe(type)
    }
  }, 60_000)
})

describe('a column changed between Date and DateTime keeps its day', () => {
  const FOURTH = epoch('2026-07-04')
  const PARIS_FOURTH = epoch('2026-07-03T22:00Z')
  const retype = (tableId: string, colId: string, type: string) => ({
    op: 'modify_column' as const,
    tableId,
    colId,
    changes: { type }
  })
  const undo = (undoToken: Awaited<ReturnType<typeof apply>>['undoToken']) =>
    runApplySpec(env, { docId, mode: 'undo', undoToken })
  const column = (colId: string, tableId: string) => async () =>
    (await records(env, docId, tableId)).map(({ fields }) => fields[colId])

  test.each([
    ['Date', FOURTH, 'DateTime', 'DateTime:Europe/Paris', PARIS_FOURTH],
    ['Date', FOURTH, 'DateTime:Asia/Kolkata', 'DateTime:Asia/Kolkata', epoch('2026-07-03T18:30Z')],
    [
      'Date',
      FOURTH,
      'DateTime:America/New_York',
      'DateTime:America/New_York',
      epoch('2026-07-04T04:00Z')
    ],
    ['DateTime:Europe/Paris', epoch('2026-07-03T22:30Z'), 'Date', 'Date', FOURTH],
    ['DateTime:America/New_York', epoch('2026-07-05T01:30Z'), 'Date', 'Date', FOURTH],
    ['DateTime', epoch('2026-07-04T23:30Z'), 'Date', 'Date', FOURTH]
  ])(
    '%s %p to %s, in validate and apply, and undo restores it',
    async (from, cell, type, stored, converted) => {
      const tableId = `Kept${from}${type}`.replaceAll(/\W/g, '_')
      await createTable(env, docId, tableId, [{ id: 'At', fields: { type: from } }])
      const before = [cell, null, 'soon']
      await addRecords(
        env,
        docId,
        tableId,
        before.map((At) => ({ At }))
      )
      const at = column('At', tableId)
      const operations = [
        retype(tableId, 'At', type),
        {
          op: 'update_where' as const,
          tableId,
          where: { At: converted },
          set: { At: converted },
          dryRun: true
        }
      ]
      const { validation } = await runApplySpec(env, { docId, operations, mode: 'validate' })
      expect(validation).toMatchObject({ ok: true, formulaErrors: [] })
      expect(await at()).toEqual(before)

      const { applied, formulaErrors, undoToken } = await apply(operations)
      expect(applied?.[0]?.summary).toBe(
        `Modified column ${tableId}.At (1 cell(s) hold text and no ${stored} value)`
      )
      expect(applied?.[1]?.matched).toBe(1)
      expect(formulaErrors).toEqual([])
      expect(await at()).toEqual([converted, null, 'soon'])
      expect(await typeOf(tableId, 'At')).toBe(stored)

      expect((await undo(undoToken)).success).toBe(true)
      expect(await at()).toEqual(before)
      expect(await typeOf(tableId, 'At')).toBe(from)
    },
    60_000
  )

  /** What Grist can store in a date column that is not a date; its own conversion reads most of the text as one. */
  const NOT_DATES = [
    ...['15 Mar 23', '4 Jul 21', 'Sep 2019', 'Jan 2025', '04/07/26', '1 Feb 26', 'March 1999'],
    ...['2026-02-01', '2026-02-01T09:30Z', '2026-02-01T25:00', '1783123200', 'soon', '', ' '],
    ...[['L', 'a', 'b'], ['L', FOURTH], true, false, ['E', 'ValueError']]
  ]
  /** Values stored as they are given: a plain record write reads "2026-02-01" as a date. */
  const storeAsGiven = (id: string, tableId: string, columns: Record<string, unknown[]>) => {
    const rowIds = Object.values(columns)[0]?.map((_, i) => i + 1) ?? []
    return rest(env, 'POST', `/docs/${id}/apply?noparse=1`, [
      ['BulkAddRecord', tableId, rowIds, {}],
      ['ApplyDocActions', [['BulkUpdateRecord', tableId, rowIds, columns]]]
    ])
  }
  /** A plain read shows a date cell that holds no number as an empty one. */
  const typedColumn = async (colId: string, tableId: string, id = docId) =>
    (await typedRecords(env, id, tableId)).records.map(({ fields }) => fields[colId])
  /** What a run reports, and the names of the actions in each engine call it makes. */
  const watched = async <T>(run: () => Promise<T>) => {
    const spy = spyOn(DocHandle.prototype, 'applyUserActions')
    try {
      const report = await run()
      return { report, calls: spy.mock.calls.map(([actions]) => actions.map(([name]) => name)) }
    } finally {
      spy.mockRestore()
    }
  }

  test.each([
    ['Date', '', 'DateTime', ['D', PARIS_FOURTH, 'Europe/Paris']],
    ['Date', 'DD/MM/YYYY', 'DateTime:UTC', ['D', FOURTH, 'UTC']],
    ['Date:UTC', 'YYYY-MM-DD', 'DateTime', ['D', PARIS_FOURTH, 'Europe/Paris']],
    ['DateTime:Europe/Paris', '', 'Date', ['d', FOURTH]],
    ['DateTime', 'MM/DD/YY', 'Date', ['d', FOURTH]],
    ['DateTime:UTC', 'YYYY-DD-MM', 'Date:UTC', ['d', FOURTH]]
  ])(
    'a cell of a %s column in format %p that holds no date keeps what it holds in %s',
    async (from, dateFormat, type, date) => {
      const tableId = `NotDates${from}${dateFormat}`.replaceAll(/\W/g, '_')
      const widgetOptions = JSON.stringify({ dateFormat })
      await createTable(env, docId, tableId, [{ id: 'At', fields: { type: from, widgetOptions } }])
      await storeAsGiven(docId, tableId, { At: [FOURTH, null, ...NOT_DATES] })
      const before = await typedColumn('At', tableId)
      expect(before.slice(1)).toEqual([null, ...NOT_DATES])

      const operations = [retype(tableId, 'At', type)]
      const { validation } = await runApplySpec(env, { docId, operations, mode: 'validate' })
      expect(validation).toMatchObject({ ok: true, formulaErrors: [] })
      const { applied, formulaErrors, undoToken } = await apply(operations)
      expect(applied).toHaveLength(1)
      expect(applied?.[0]?.summary).toStartWith(
        `Modified column ${tableId}.At (14 cell(s) hold text and no Date`
      )
      expect(formulaErrors).toEqual([])
      expect(await typedColumn('At', tableId)).toEqual([date, null, ...NOT_DATES])
      await undo(undoToken)
      expect(await typedColumn('At', tableId)).toEqual(before)
    },
    60_000
  )

  test.each([
    ['Date', 'DateTime', ['D', PARIS_FOURTH, 'Europe/Paris']],
    ['DateTime:Europe/Paris', 'Date', ['d', FOURTH]]
  ])(
    'a cell of a %s column with no number, or one no date can hold, is a listed error in %s',
    async (from, type, date) => {
      const tableId = `NoDate${type}`
      await apply([
        {
          op: 'add_table',
          tableId,
          columns: [
            { colId: 'N', type: 'Numeric' },
            { colId: 'At', type: from, formula: 'float("nan") if $N == 0 else $N' }
          ]
        },
        { op: 'add_records', tableId, records: [{ N: FOURTH }, { N: 0 }, { N: FOURTH * 1000 }] },
        { op: 'modify_column', tableId, colId: 'At', changes: { isFormula: false, formula: '' } }
      ])
      const { success, formulaErrors } = await apply([retype(tableId, 'At', type)])
      expect(success).toBe(true)
      expect(formulaErrors).toMatchObject([
        { tableId, colId: 'At', name: 'ValueError', rowIds: [2] },
        { tableId, colId: 'At', name: 'OverflowError', rowIds: [3] }
      ])
      expect(await typedColumn('At', tableId)).toEqual([
        date,
        ['E', 'ValueError'],
        ['E', 'OverflowError']
      ])
    },
    60_000
  )

  test('text an earlier operation left is kept too, one token undoes it all, and a later failure rolls it back', async () => {
    const texts = ['15 Mar 23', '2026-07-04', '']
    await createTable(env, docId, 'Chained', [
      { id: 'Day', fields: { type: 'Text' } },
      { id: 'At', fields: { type: 'DateTime:Europe/Paris' } }
    ])
    await storeAsGiven(docId, 'Chained', { Day: texts, At: [PARIS_FOURTH, '1 Feb 26', null] })
    const held = async () => [
      await typedColumn('Day', 'Chained'),
      await typedColumn('At', 'Chained')
    ]
    const before = await held()
    const operations = [
      retype('Chained', 'Day', 'Date'),
      retype('Chained', 'Day', 'DateTime'),
      retype('Chained', 'At', 'Date')
    ]
    const { undoToken } = await apply(operations)
    expect(await held()).toEqual([
      ['15 Mar 23', ['D', PARIS_FOURTH, 'Europe/Paris'], null],
      [['d', FOURTH], '1 Feb 26', null]
    ])
    await undo(undoToken)
    expect(await held()).toEqual(before)

    const missing = {
      op: 'update_records' as const,
      tableId: 'Chained',
      updates: [{ id: 99, fields: { Day: 'x' } }]
    }
    const { success, reverted } = await apply([...operations, missing])
    expect([success, reverted?.reverted]).toEqual([false, true])
    expect(await held()).toEqual(before)
    expect(await typeOf('Chained', 'Day')).toBe('Text')
  }, 60_000)

  test('a column added and filled earlier in the same spec keeps its days', async () => {
    await apply([
      { op: 'add_table', tableId: 'Filled', columns: [{ colId: 'Name', type: 'Text' }] },
      { op: 'add_column', tableId: 'Filled', column: { colId: 'Day', type: 'Date' } },
      {
        op: 'add_records',
        tableId: 'Filled',
        records: [{ Day: '2026-07-04' }, { Day: '2026-07-04', Name: 'x' }]
      },
      retype('Filled', 'Day', 'DateTime')
    ])
    expect(await column('Day', 'Filled')()).toEqual([PARIS_FOURTH, PARIS_FOURTH])
  }, 60_000)

  test('an error the spec left in a cell is still listed after the change', async () => {
    const { formulaErrors } = await apply([
      { op: 'add_table', tableId: 'Erring', columns: [{ colId: 'N', type: 'Int' }] },
      {
        op: 'add_column',
        tableId: 'Erring',
        column: { colId: 'Day', type: 'Date', formula: '1 / $N', isFormula: false }
      },
      { op: 'add_records', tableId: 'Erring', records: [{ N: 0 }] },
      retype('Erring', 'Day', 'DateTime')
    ])
    expect(formulaErrors).toMatchObject([
      { tableId: 'Erring', colId: 'Day', name: 'ZeroDivisionError', rowIds: [1] }
    ])
  }, 60_000)

  test('the column keeps the format and the rules the change gives it', async () => {
    const changes = {
      type: 'DateTime',
      widgetOptions: { dateFormat: 'DD/MM/YYYY' },
      rules: [{ formula: '$Day', style: { fillColor: '#FFE7B1' } }]
    }
    await createTable(env, docId, 'Styled', [{ id: 'Day', fields: { type: 'Date' } }])
    await apply([{ op: 'modify_column', tableId: 'Styled', colId: 'Day', changes }])
    const { tables } = await getSchema(env, { docId, tables: ['Styled'], includeColumns: true })
    expect(tables?.[0]?.columns.find(({ colId }) => colId === 'Day')).toMatchObject({
      ...changes,
      type: 'DateTime:Europe/Paris'
    })
  }, 60_000)

  test('an on-demand table, whose cells Grist does not convert, keeps every one', async () => {
    const id = await createTestDoc(env, wsId, 'DocDatesOnDemand')
    await createTable(env, id, 'T', [{ id: 'Day', fields: { type: 'Date' } }])
    await storeAsGiven(id, 'T', { Day: [FOURTH, '15 Mar 23'] })
    await rest(env, 'POST', `/docs/${id}/apply`, [
      ['UpdateRecord', '_grist_Tables', 2, { onDemand: true }]
    ])
    await rest(env, 'POST', `/docs/${id}/force-reload`)
    const operations = [retype('T', 'Day', 'DateTime:UTC')]
    const { report, calls } = await watched(() => runApplySpec(env, { docId: id, operations }))
    expect(report.success).toBe(true)
    expect(calls).toEqual([['ModifyColumn', 'ConvertFromColumn']])
    expect(await typedColumn('Day', 'T', id)).toEqual([['D', FOURTH, 'UTC'], '15 Mar 23'])
  }, 60_000)

  test('a formula column computes its days anew, also when it becomes data, and an empty table converts', async () => {
    const formula = { type: 'Date', isFormula: true, formula: '$Day or "15 Mar 23"' }
    await createTable(env, docId, 'Computed', [
      { id: 'Day', fields: { type: 'Date' } },
      { id: 'Stays', fields: formula },
      { id: 'Frozen', fields: formula }
    ])
    await createTable(env, docId, 'Empty', [{ id: 'Day', fields: { type: 'Date' } }])
    await addRecords(env, docId, 'Computed', [{ Day: FOURTH }, {}])
    const { success } = await apply([
      retype('Computed', 'Stays', 'DateTime'),
      {
        op: 'modify_column',
        tableId: 'Computed',
        colId: 'Frozen',
        changes: { type: 'DateTime', isFormula: false }
      },
      retype('Empty', 'Day', 'DateTime')
    ])
    expect(success).toBe(true)
    expect((await records(env, docId, 'Computed')).map(({ fields }) => fields)).toMatchObject([
      { Day: FOURTH, Stays: PARIS_FOURTH, Frozen: PARIS_FOURTH },
      { Day: null, Stays: '15 Mar 23', Frozen: '15 Mar 23' }
    ])
    expect(await typeOf('Empty', 'Day')).toBe('DateTime:Europe/Paris')
  }, 60_000)

  test('a trigger formula overwrites neither its converted dates nor its text, and one that depends on it runs', async () => {
    const COUNTS = { OnNew: 10, OnEdit: 10, OnAdd: 10 }
    const all = (value: number | string) => ({
      New: value,
      Never: value,
      Itself: value,
      Manual: value
    })
    const START = { ...all(FOURTH), ...COUNTS, Seen: 'none' }
    const TEXT = { ...START, ...all('15 Mar 23') }
    const ELSEWHEN = { formula: 'datetime.date(2000, 1, 1)', isFormula: false }
    const COUNT = { formula: '(value or 0) + 1', isFormula: false }
    const TRIGGERS = {
      New: ELSEWHEN,
      Never: { ...ELSEWHEN, recalcWhen: 'never' as const },
      Itself: { ...ELSEWHEN, recalcDeps: ['Itself'] },
      Manual: { ...ELSEWHEN, recalcWhen: 'manual' as const },
      OnNew: { ...COUNT, recalcDeps: ['New'] },
      OnEdit: { ...COUNT, recalcWhen: 'manual' as const },
      OnAdd: COUNT,
      Seen: { formula: 'str($New)', isFormula: false, recalcWhen: 'manual' as const }
    }
    await createTable(
      env,
      docId,
      'Triggers',
      Object.entries(START).map(([id, value]) => ({
        id,
        fields: { type: value === FOURTH ? 'Date' : value === 10 ? 'Int' : 'Text' }
      }))
    )
    await addRecords(env, docId, 'Triggers', [START, TEXT])
    await apply(
      Object.entries(TRIGGERS).map(([colId, changes]) => ({
        op: 'modify_column',
        tableId: 'Triggers',
        colId,
        changes
      }))
    )
    const rows = async () => (await records(env, docId, 'Triggers')).map(({ fields }) => fields)
    const manualRuns = async () => {
      const schema = await getSchema(env, { docId, tables: ['Triggers'], includeColumns: true })
      return schema.tables?.[0]?.columns.find(({ colId }) => colId === 'Manual')?.recalcWhen
    }
    expect(await rows()).toMatchObject([START, TEXT])

    for (const colId of ['New', 'Never', 'Itself', 'Manual']) {
      const { undoToken } = await apply([
        retype('Triggers', colId, 'DateTime'),
        { op: 'add_column', tableId: 'Triggers', column: { colId: 'Note' } }
      ])
      // Grist runs a "manual" trigger on every edit of the row, so on this one too.
      const edited = {
        Manual: epoch('2000-01-01'),
        OnEdit: 11,
        OnNew: colId === 'New' ? 11 : 10,
        Seen: expect.any(String)
      }
      expect(await rows()).toMatchObject([
        { ...START, ...edited, [colId]: PARIS_FOURTH },
        { ...TEXT, ...edited, [colId]: '15 Mar 23', Seen: '15 Mar 23' }
      ])
      expect(await manualRuns()).toBe('manual')
      await undo(undoToken)
      expect(await rows()).toMatchObject([START, TEXT])
    }
  }, 60_000)

  test('a summary table that groups by it and a Ref that shows it follow', async () => {
    const zoned = { type: 'DateTime:America/New_York' }
    await createTable(env, docId, 'Trips', [
      { id: 'Day', fields: { type: 'Date' } },
      { id: 'At', fields: zoned }
    ])
    await storeAsGiven(docId, 'Trips', {
      Day: [FOURTH, FOURTH, '15 Mar 23'],
      At: [epoch('2026-07-05T01:30Z'), epoch('2026-07-04T14:00Z'), '15 Mar 23']
    })
    const shows = (colId: string) => ({ colId, type: 'Ref:Trips', visibleCol: colId })
    await apply([
      { op: 'add_table', tableId: 'Bookings', columns: [shows('Day'), shows('At')] },
      {
        op: 'add_records',
        tableId: 'Bookings',
        records: [
          { Day: 1, At: 1 },
          { Day: 3, At: 3 }
        ]
      },
      {
        op: 'create_page',
        name: 'Trip totals',
        widgets: [
          { tableId: 'Trips', groupBy: ['Day'] },
          { tableId: 'Trips', groupBy: ['At'] }
        ]
      }
    ])
    const { success, formulaErrors } = await apply([
      retype('Trips', 'Day', 'DateTime'),
      retype('Trips', 'At', 'Date')
    ])
    expect({ success, formulaErrors }).toEqual({ success: true, formulaErrors: [] })
    const totals = async (colId: string) => {
      const groups = await records(env, docId, `Trips_summary_${colId}`)
      return groups.flatMap(({ fields }) => (fields.count ? [[fields[colId], fields.count]] : []))
    }
    expect(await totals('Day')).toEqual([
      ['15 Mar 23', 1],
      [PARIS_FOURTH, 2]
    ])
    expect(await totals('At')).toEqual([
      [expect.any(Number), 2],
      ['15 Mar 23', 1]
    ])
    const [booking, textBooking] = (
      await rest<{ records: Array<{ fields: Record<string, unknown> }> }>(
        env,
        'GET',
        `/docs/${docId}/tables/Bookings/records?hidden=true`
      )
    ).records
    expect(booking?.fields).toMatchObject({
      gristHelper_Display: ['D', PARIS_FOURTH, 'Europe/Paris'],
      gristHelper_Display2: ['d', FOURTH]
    })
    expect(textBooking?.fields).toMatchObject({
      gristHelper_Display: '15 Mar 23',
      gristHelper_Display2: '15 Mar 23'
    })
  }, 60_000)

  test('the check that the table can be read goes only before a conversion, and leaves no action', async () => {
    await createTable(env, docId, 'Checked', [
      { id: 'Day', fields: { type: 'Date' } },
      { id: 'Computed', fields: { type: 'Date', isFormula: true, formula: '$Day' } }
    ])
    await storeAsGiven(docId, 'Checked', { Day: [FOURTH, '15 Mar 23'] })
    const plain: Operations = [
      retype('Checked', 'Computed', 'DateTime'),
      retype('Checked', 'Day', 'Date'),
      { op: 'modify_column', tableId: 'Checked', colId: 'Day', changes: { label: 'The day' } }
    ]
    const { report, calls } = await watched(() =>
      apply([...plain, retype('Checked', 'Day', 'DateTime')])
    )
    expect(calls.slice(-2)).toEqual([
      ['BulkAddOrUpdateRecord'],
      ['ApplyDocActions', 'ModifyColumn', 'ConvertFromColumn', 'ApplyDocActions']
    ])
    expect(calls.slice(0, -2).flat()).toEqual(['ModifyColumn', 'ModifyColumn', 'ModifyColumn'])
    const actionNums = report.undoToken?.actionNums ?? []
    const [first = 0] = actionNums
    expect(actionNums).toEqual(calls.slice(1).map((_, i) => first + i))
    await undo(report.undoToken)
    expect(await typedColumn('Day', 'Checked')).toEqual([['d', FOURTH], '15 Mar 23'])
  }, 60_000)

  test('a client that stops waiting while the column is read or written gets it back', async () => {
    await createTable(env, docId, 'Stopped', [{ id: 'Day', fields: { type: 'Date' } }])
    await storeAsGiven(docId, 'Stopped', { Day: [FOURTH, '15 Mar 23'] })
    const operations = [retype('Stopped', 'Day', 'DateTime')]
    const stoppedAt = async (method: 'fetchTable' | 'applyUserActions', call = 1) => {
      const controller = new AbortController()
      const real = DocHandle.prototype[method] as (...args: unknown[]) => Promise<never>
      const calls: unknown[][] = []
      const spy = spyOn(DocHandle.prototype, method).mockImplementation(function (
        this: DocHandle,
        ...args: unknown[]
      ) {
        calls.push(args)
        if (calls.length === call) controller.abort()
        return real.apply(this, args)
      })
      const report = await runApplySpec(env, { docId, operations }, controller.signal).finally(() =>
        spy.mockRestore()
      )
      expect(report.success).toBe(false)
      expect(await typedColumn('Day', 'Stopped')).toEqual([['d', FOURTH], '15 Mar 23'])
      expect(await typeOf('Stopped', 'Day')).toBe('Date')
      return { calls, note: report.reverted?.note }
    }
    const check = [['BulkAddOrUpdateRecord', 'Stopped', {}, {}, {}]]
    expect(await stoppedAt('applyUserActions')).toEqual({
      calls: [[check]],
      note: 'nothing to undo'
    })
    expect(await stoppedAt('fetchTable')).toEqual({ calls: [['Stopped']], note: 'nothing to undo' })
    const { calls, note } = await stoppedAt('applyUserActions', 2)
    expect(calls[0]).toEqual([check])
    expect((calls[1]?.[0] as unknown[][]).map(([name]) => name)).toEqual([
      'ApplyDocActions',
      'ModifyColumn',
      'ConvertFromColumn',
      'ApplyDocActions'
    ])
    expect(note).toContain('Grist applied the rollback')
  }, 60_000)

  test('a user whom access rules can hide any of the table from is refused before a write, and no other user is', async () => {
    const id = await createTestDoc(env, wsId, 'DocDatesUnread')
    const EDITOR = 'user.Access != OWNER'
    const part = (tableId: string) =>
      `Access rules can hide part of table "${tableId}" from this API key's user, and Grist does not say which part.`
    const CHECK = [['BulkAddOrUpdateRecord']]
    const why =
      ' A change between Date and DateTime has to read every cell of the column, because Grist can turn text ' +
      'in it into dates and the tool puts that text back. Fix: have a user who can read the whole table ' +
      'make the change, or change the rule. nothing to undo.'
    const REFUSED: Record<string, [string, string, string, string, string[][]]> = {
      Row: ['*', `${EDITOR} and rec.N == 2`, '-R', part('Row') + why, CHECK],
      RowForAll: ['*', 'rec.N == 2', '-R', part('RowForAll') + why, CHECK],
      NoSuchRow: ['*', `${EDITOR} and rec.N == 9`, '-R', part('NoSuchRow') + why, CHECK],
      Cell: ['Day', `${EDITOR} and rec.N == 2`, '-R', part('Cell') + why, CHECK],
      OtherColumn: ['N', EDITOR, '-R', part('OtherColumn') + why, CHECK],
      Column: [
        'Day',
        EDITOR,
        '-R',
        'Column "Column.Day" does not exist (check the id), or access rules hide it from this API key\'s user',
        []
      ],
      // Any other answer to the check stops the change in Grist's own words.
      NoUpdate: ['*', EDITOR, '-U', 'Blocked by table update access rules. nothing to undo.', CHECK]
    }
    const ALLOWED: Record<string, [string, string, string]> = {
      Free: ['*', 'False', '-R'],
      ForViewers: ['*', 'user.Access == VIEWER', '-R'],
      NoAdd: ['*', EDITOR, '-C'],
      NoRemove: ['*', EDITOR, '-D']
    }
    for (const [tableId, [colIds, aclFormula, permissionsText]] of Object.entries({
      ...REFUSED,
      ...ALLOWED
    })) {
      await createTable(env, id, tableId, [
        { id: 'Day', fields: { type: 'Date' } },
        { id: 'N', fields: { type: 'Int' } }
      ])
      await storeAsGiven(id, tableId, { Day: [FOURTH, '15 Mar 23'], N: [1, 2] })
      await rest(env, 'POST', `/docs/${id}/apply`, [
        ['AddRecord', '_grist_ACLResources', -1, { tableId, colIds }],
        ['AddRecord', '_grist_ACLRules', null, { resource: -1, aclFormula, permissionsText }]
      ])
    }
    const params = (tableId: string) => ({
      docId: id,
      operations: [retype(tableId, 'Day', 'DateTime:UTC')]
    })
    const asOwner = <T>(run: () => Promise<T>) => run()

    for (const [tableId, [, , , reason, sent]] of Object.entries(REFUSED)) {
      const before = await typedColumn('Day', tableId, id)
      for (const as of tableId === 'RowForAll' ? [asEditor, asOwner] : [asEditor]) {
        const { report, calls } = await watched(() => as(() => runApplySpec(env, params(tableId))))
        expect(report.message).toStartWith(`Operation 0 (modify_column) failed: ${reason}`)
        expect(calls).toEqual(sent)
      }
      expect(await typedColumn('Day', tableId, id)).toEqual(before)
    }
    const { validation } = await runApplySpec(env, { ...params('RowForAll'), mode: 'validate' })
    expect(validation?.structuralError).toContain(part('RowForAll'))

    const accepting = spyOn(DocHandle.prototype, 'applyUserActions').mockResolvedValueOnce({
      actionNum: 0,
      actionHash: null,
      retValues: [],
      isModification: false
    })
    const { message } = await runApplySpec(env, params('Free')).finally(() =>
      accepting.mockRestore()
    )
    expect(message).toContain('Grist accepted an empty upsert into table "Free"')

    for (const tableId of Object.keys(ALLOWED)) {
      expect((await asEditor(() => runApplySpec(env, params(tableId)))).success).toBe(true)
      expect(await typedColumn('Day', tableId, id)).toEqual([['D', FOURTH, 'UTC'], '15 Mar 23'])
    }
  }, 120_000)

  test('a user access rules bar from the cells, or from the structure, is refused with nothing changed', async () => {
    const limited = await createTestDoc(env, wsId, 'DocDatesLimited')
    const raw = (actions: unknown[]) => rest(env, 'POST', `/docs/${limited}/apply`, actions)
    const bar = (tableId: string, colIds: string, permissionsText: string) =>
      raw([
        ['AddRecord', '_grist_ACLResources', -1, { tableId, colIds }],
        [
          'AddRecord',
          '_grist_ACLRules',
          null,
          { resource: -1, aclFormula: 'user.Access != OWNER', permissionsText }
        ]
      ])
    for (const tableId of ['Open', 'Barred']) {
      await createTable(env, limited, tableId, [{ id: 'Day', fields: { type: 'Date' } }])
      await addRecords(env, limited, tableId, [{ Day: FOURTH }])
    }
    const convert = (tableId: string) =>
      asEditor(() =>
        runApplySpec(env, {
          docId: limited,
          operations: [
            { op: 'add_records', tableId: 'Open', records: [{}] },
            retype(tableId, 'Day', 'DateTime:Europe/Paris')
          ]
        })
      )
    const days = async (tableId: string) =>
      (await records(env, limited, tableId)).map(({ fields }) => fields.Day)

    await bar('Barred', 'Day', '-U')
    expect((await convert('Barred')).message).toMatch(
      /^Operation 1 \(modify_column\) failed: Blocked by column update access rules\. Grist applied the rollback/
    )
    expect(await days('Barred')).toEqual([FOURTH])
    expect(await days('Open')).toEqual([FOURTH])

    expect((await convert('Open')).success).toBe(true)
    expect(await days('Open')).toEqual([PARIS_FOURTH, null])

    await bar('*', '*', '-S')
    expect((await convert('Open')).message).toContain('Blocked by full structure access rules')
    expect(await days('Open')).toEqual([PARIS_FOURTH, null])
  }, 90_000)
})

test('a DateTime column is UTC in a document that names no zone', async () => {
  await setDocumentZone('')
  await apply([
    { op: 'add_table', tableId: 'Zoneless', columns: [{ colId: 'At', type: 'DateTime' }] }
  ])
  await setDocumentZone('Europe/Paris')
  expect(await typeOf('Zoneless', 'At')).toBe('DateTime:UTC')
})

test('a time that does not exist is refused in apply and validate, and the cell keeps its value', async () => {
  await createDates('Unreal')
  await addRecords(env, docId, 'Unreal', [
    { Paris_Default: 1769938200, Day_YearDayMonth: 1769904000 }
  ])
  const before = await cells('Unreal')
  const unreal: Array<Record<string, string>> = [
    { Paris_Default: '2026-02-01T09:30:60' },
    { Day_YearDayMonth: '2026-13-01' }
  ]
  for (const fields of unreal) {
    const operations: Operations = [
      { op: 'update_records', tableId: 'Unreal', updates: [{ id: 1, fields }] }
    ]
    const refusal = 'names a day, time or offset that does not exist'
    expect((await apply(operations)).message).toContain(refusal)
    const { validation } = await runApplySpec(env, { docId, operations, mode: 'validate' })
    expect(validation?.structuralError).toContain(refusal)
    expect(await cells('Unreal')).toEqual(before)
  }
}, 60_000)
