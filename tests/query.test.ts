/** grist_query against Docker Grist: the typed records lane, and the /sql lane with each refusal's next step. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listMemberSql } from '../src/compile.js'
import { type GristEnv, getEnv } from '../src/env.js'
import { RestError, rest } from '../src/rest.js'
import { ApplySpecSchema } from '../src/tools/apply-spec.js'
import { QuerySchema, runQuery } from '../src/tools/query.js'
import {
  addRecords,
  asEditor,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace
} from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number
let docId: string

const TIMEOUT = 60_000

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsQuery')
  docId = await createTestDoc(env, wsId)

  await createTable(env, docId, 'People', [{ id: 'Name', fields: { type: 'Text', label: 'Name' } }])
  await addRecords(env, docId, 'People', [{ Name: 'Alice' }, { Name: 'Bob' }])

  await createTable(env, docId, 'Invoices', [
    { id: 'Customer', fields: { type: 'Text', label: 'Customer' } },
    { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } },
    { id: 'Status', fields: { type: 'Text', label: 'Status' } },
    { id: 'Due', fields: { type: 'Date', label: 'Due' } },
    { id: 'Seen', fields: { type: 'DateTime:UTC', label: 'Seen' } },
    { id: 'Tags', fields: { type: 'ChoiceList', label: 'Tags' } },
    { id: 'Broken', fields: { type: 'Any', isFormula: true, formula: '1/0', label: 'Broken' } }
  ])
  // Ref/RefList have to follow People's creation, so they go on as their own action.
  await rest(env, 'POST', `/docs/${docId}/apply`, [
    ['AddColumn', 'Invoices', 'Owner', { type: 'Ref:People' }],
    ['AddColumn', 'Invoices', 'Watchers', { type: 'RefList:People' }]
  ])

  // Due/Seen as epoch seconds — the lane must hand them back as strings, not numbers.
  await addRecords(env, docId, 'Invoices', [
    {
      Customer: 'Alice',
      Amount: 100,
      Status: 'Overdue',
      Due: 1705276800,
      Seen: 1705276800,
      Tags: ['L', 'urgent', 'new'],
      Owner: 1,
      Watchers: ['L', 1, 2]
    },
    { Customer: 'Bob', Amount: 200, Status: 'Paid', Due: 1708387200, Owner: 2 },
    { Customer: 'Carol', Amount: 300, Status: 'Overdue', Due: 1709985600 },
    { Customer: 'Dave', Amount: 400, Status: 'Pending', Due: 1711526400 }
  ])

  // Title holds date-shaped text, which must not be converted; the last Due is text in a Date column.
  await createTable(env, docId, 'Deadlines', [
    { id: 'Title', fields: { type: 'Text', label: 'Title' } },
    { id: 'Due', fields: { type: 'Date', label: 'Due' } },
    { id: 'At', fields: { type: 'DateTime:UTC', label: 'At' } }
  ])
  await addRecords(env, docId, 'Deadlines', [
    { Title: 'Launch', Due: 1769817600, At: 1769851800 }, // 2026-01-31, 09:30Z
    { Title: '2026-02-14', Due: 1771027200, At: 1771091100 }, // 2026-02-14, 17:45Z
    { Title: '2026-03-01', Due: 'Q3 2026' }
  ])
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
})

function query(params: Record<string, unknown>) {
  return runQuery(env, { docId, ...params } as Parameters<typeof runQuery>[1])
}

describe('records lane (ported v5 anchors)', () => {
  test(
    'returns all rows with decoded values',
    async () => {
      const r = await query({ tableId: 'Invoices' })
      expect(r.success).toBe(true)
      expect(r.via).toBe('records')
      expect(r.tableId).toBe('Invoices')
      expect(r.rowCount).toBe(4)
      const alice = r.records.find((x) => x.Customer === 'Alice')
      expect(alice).toBeDefined()
      expect(typeof alice?.id).toBe('number')
      // Date column decoded to a string (ISO), not the raw epoch number.
      expect(typeof alice?.Due).toBe('string')
    },
    TIMEOUT
  )

  test(
    'filters by equality',
    async () => {
      const r = await query({ tableId: 'Invoices', where: { Status: 'Overdue' } })
      expect(r.rowCount).toBe(2)
      expect(r.records.every((x) => x.Status === 'Overdue')).toBe(true)
    },
    TIMEOUT
  )

  test(
    'filters by list (IN)',
    async () => {
      const r = await query({ tableId: 'Invoices', where: { Status: ['Paid', 'Pending'] } })
      expect(r.rowCount).toBe(2)
      expect(r.records.map((x) => x.Customer).sort()).toEqual(['Bob', 'Dave'])
    },
    TIMEOUT
  )

  test(
    'selects a column subset (id always included)',
    async () => {
      const r = await query({ tableId: 'Invoices', columns: ['Customer', 'Amount'] })
      expect(r.rowCount).toBe(4)
      for (const record of r.records) {
        expect(Object.keys(record).sort()).toEqual(['Amount', 'Customer', 'id'])
      }
    },
    TIMEOUT
  )

  test(
    'sorts descending by Amount',
    async () => {
      const r = await query({ tableId: 'Invoices', sort: ['-Amount'] })
      expect(r.records.map((x) => x.Amount)).toEqual([400, 300, 200, 100])
    },
    TIMEOUT
  )

  test(
    'paginates with limit + offset and reports hasMore/nextOffset',
    async () => {
      const page1 = await query({ tableId: 'Invoices', sort: ['Amount'], limit: 2, offset: 0 })
      expect(page1.rowCount).toBe(2)
      expect(page1.records.map((x) => x.Amount)).toEqual([100, 200])
      expect(page1.hasMore).toBe(true)
      expect(page1.nextOffset).toBe(2)

      const page2 = await query({ tableId: 'Invoices', sort: ['Amount'], limit: 2, offset: 2 })
      expect(page2.rowCount).toBe(2)
      expect(page2.records.map((x) => x.Amount)).toEqual([300, 400])
      expect(page2.hasMore).toBe(false)
      expect(page2.nextOffset).toBeNull()
    },
    TIMEOUT
  )
})

describe('records lane: a wrong id names itself', () => {
  test(
    'sort on a column the table does not have names it, not a server failure',
    async () => {
      await expect(query({ tableId: 'Invoices', sort: ['-Amout'] })).rejects.toThrow(
        /"sort" names "Amout", which Invoices does not have.*grist_get_schema/s
      )
    },
    TIMEOUT
  )

  test.each([
    ['a numeric key (Grist: invalid column id)', ['99'], '"99"'],
    ['a quoted key', ['"A"'], '"\\"A\\""'],
    ['an empty key', ['Amount', ''], '""']
  ])(
    'sort with %s names that key as given',
    async (_, sort, named) => {
      await expect(query({ tableId: 'Invoices', sort })).rejects.toThrow(
        `"sort" names ${named}, which Invoices does not have`
      )
    },
    TIMEOUT
  )

  test.each([
    'Amount desc',
    'Amount DESC',
    'Amount:desc',
    'Amount.desc',
    'Amount;desc',
    'Amount-desc',
    'Customer:naturalSort:emptyLast'
  ])('sort "%s", which Grist would read as ascending or not at all, is refused', async (key) => {
    await expect(query({ tableId: 'Invoices', sort: ['Customer', key] })).rejects.toThrow(
      `"sort" names "${key}", which Invoices does not have. Sort by column ids (case-sensitive), each ` +
        'optionally prefixed with "-" for descending and followed by ":emptyLast", ":naturalSort" or ' +
        '":orderByChoice", several joined by ";", e.g. ["-Amount", "Name:emptyLast;naturalSort"]; list ' +
        'them with grist_get_schema.'
    )
  })

  test(
    'every sort form Grist reads still sorts',
    async () => {
      const size = { choices: ['S', 'M', 'L'] }
      await createTable(env, docId, 'Sizes', [
        { id: 'Label', fields: { type: 'Text' } },
        { id: 'Size', fields: { type: 'Choice', widgetOptions: JSON.stringify(size) } }
      ])
      await addRecords(env, docId, 'Sizes', [
        { Label: 'a10', Size: 'L' },
        { Label: 'a2', Size: 'S' },
        { Label: '', Size: 'M' }
      ])
      const order = async (...sort: string[]) =>
        (await query({ tableId: 'Sizes', sort })).records.map((r) => r.id)
      expect(await order('Label')).toEqual([3, 1, 2])
      expect(await order('-Label')).toEqual([2, 1, 3])
      expect(await order('-id')).toEqual([3, 2, 1])
      expect(await order('Label:naturalSort')).toEqual([3, 2, 1])
      expect(await order('Label:emptyLast')).toEqual([1, 2, 3])
      expect(await order('Label:emptyLast;naturalSort')).toEqual([2, 1, 3])
      expect(await order('-Size:orderByChoice')).toEqual([1, 3, 2])
    },
    TIMEOUT
  )

  test(
    'a misspelt column in `columns` is refused with the table’s columns; `id` is always allowed',
    async () => {
      await expect(query({ tableId: 'Invoices', columns: ['Custmer', 'Amount'] })).rejects.toThrow(
        /"columns" names Custmer, which Invoices does not have\. Its columns are manualSort, Customer, Amount/
      )
      const r = await query({ tableId: 'Invoices', columns: ['id', 'Customer'] })
      expect(Object.keys(r.records[0] ?? {}).sort()).toEqual(['Customer', 'id'])
      const empty = await query({
        tableId: 'Invoices',
        where: { Status: 'Nope' },
        columns: ['Custmer']
      })
      expect(empty.rowCount).toBe(0)
    },
    TIMEOUT
  )

  test(
    'a `where` key naming no column is refused with the table’s columns, not Grist’s KeyError',
    async () => {
      await expect(
        query({ tableId: 'Invoices', where: { Customer: 'Alice', Custmer: 'Alice' } })
      ).rejects.toThrow(
        /"where" names "Custmer", which Invoices does not have\. Its columns are Customer, Amount, Status/
      )
      await expect(query({ tableId: 'Invoices', where: { "Client's ref": 'x' } })).rejects.toThrow(
        /"where" names "Client's ref", which Invoices does not have/
      )
      const quoted = `5' 6" \\ x`
      await expect(query({ tableId: 'Invoices', where: { [quoted]: 'x' } })).rejects.toThrow(
        `"where" names ${JSON.stringify(quoted)}, which Invoices does not have`
      )
      await expect(
        query({ tableId: '_grist_Tables', where: { tableid: 'Invoices' } })
      ).rejects.toThrow(
        /"where" names "tableid", which _grist_Tables does not have\. List its columns with sql: SELECT name FROM pragma_table_info\('_grist_Tables'\)/
      )
    },
    TIMEOUT
  )

  test(
    'a hidden column can be named in `columns`; a read without `columns` leaves it out',
    async () => {
      const named = await query({ tableId: 'Invoices', columns: ['manualSort', 'Customer'] })
      expect(Object.keys(named.records[0] ?? {}).sort()).toEqual(['Customer', 'id', 'manualSort'])
      const all = await query({ tableId: 'Invoices' })
      expect(all.records[0]).not.toHaveProperty('manualSort')
    },
    TIMEOUT
  )

  test(
    'paging past the end of a filtered read is not reported as "no rows matched"',
    async () => {
      const r = await query({ tableId: 'Invoices', where: { Status: 'Overdue' }, offset: 5 })
      expect(r.rowCount).toBe(0)
      expect(r.hasMore).toBe(false)
      expect(r.note).toBeUndefined()
    },
    TIMEOUT
  )
})

describe('records lane — typed decode (closed tag set)', () => {
  test(
    'every wire-ambiguous type comes back in natural form',
    async () => {
      const r = await query({ tableId: 'Invoices', where: { Customer: 'Alice' } })
      const alice = r.records[0]
      expect(alice).toBeDefined()
      expect(alice?.Due).toBe('2024-01-15') // ["d", ts]
      expect(alice?.Seen).toBe('2024-01-15T00:00:00.000Z') // ["D", ts, tz]
      expect(alice?.Owner).toBe(1) // ["R", "People", 1]
      expect(alice?.Watchers).toEqual([1, 2]) // ["r", "People", [1,2]]
      expect(alice?.Tags).toEqual(['urgent', 'new']) // ["L", ...]
      // A broken formula is named, not silently null the way the untyped read leaves it.
      expect(alice?.Broken).toEqual({ error: 'ZeroDivisionError' })
    },
    TIMEOUT
  )

  test(
    'an unset Ref/RefList keeps its natural empty form',
    async () => {
      const r = await query({ tableId: 'Invoices', where: { Customer: 'Carol' } })
      expect(r.records[0]?.Owner).toBe(0)
      expect(r.records[0]?.Watchers).toEqual([])
    },
    TIMEOUT
  )

  test(
    'a filter that matches nothing explains the stored-vs-displayed trap',
    async () => {
      const r = await query({ tableId: 'Invoices', where: { Owner: 'Alice' } })
      expect(r.rowCount).toBe(0)
      expect(r.note).toMatch(/STORED value/)
    },
    TIMEOUT
  )
})

describe('records lane: values a caller could take for something else', () => {
  test(
    'a cell access rules hide is marked as hidden, and no write takes the marker for a value',
    async () => {
      const id = await createTestDoc(env, wsId)
      const cells: Record<string, [type: string, value: unknown]> = {
        Words: ['Text', 'secret'],
        Amount: ['Numeric', 1.5],
        Count: ['Int', 7],
        Done: ['Bool', true],
        Due: ['Date', 1769817600],
        At: ['DateTime:UTC', 1769851800],
        Pick: ['Choice', 'A'],
        Tags: ['ChoiceList', ['L', 'VIP']],
        Owner: ['Ref:People', 1],
        Watchers: ['RefList:People', ['L', 1]],
        Files: ['Attachments', null],
        Free: ['Any', 'secret']
      }
      const colIds = Object.keys(cells)
      await createTable(env, id, 'People', [{ id: 'Name', fields: { type: 'Text' } }])
      await createTable(env, id, 'Deals', [
        { id: 'Hidden', fields: { type: 'Bool' } },
        ...Object.entries(cells).map(([colId, [type]]) => ({ id: colId, fields: { type } }))
      ])
      const values = Object.fromEntries(colIds.map((colId) => [colId, cells[colId]?.[1]]))
      await addRecords(env, id, 'Deals', [
        { Hidden: true, ...values },
        { Hidden: false, Tags: ['L', 'C'] }
      ])
      await rest(env, 'POST', `/docs/${id}/apply`, [
        ['AddRecord', '_grist_ACLResources', -1, { tableId: 'Deals', colIds: colIds.join(',') }],
        [
          'AddRecord',
          '_grist_ACLRules',
          null,
          {
            resource: -1,
            aclFormula: 'user.Access != OWNER and rec.Hidden',
            permissionsText: '-R'
          }
        ]
      ])
      const [hidden, shown] = await asEditor(async () => {
        return (await runQuery(env, { docId: id, tableId: 'Deals' })).records
      })
      const marker = { error: 'Censored', message: 'Access rules hide this cell from you.' }
      expect(hidden).toEqual({
        id: 1,
        Hidden: true,
        ...Object.fromEntries(colIds.map((colId) => [colId, marker]))
      })
      expect(shown?.Tags).toEqual(['C'])
      for (const colId of colIds) {
        const fields = { [colId]: hidden?.[colId] }
        for (const operation of [
          { op: 'update_records', tableId: 'Deals', updates: [{ id: 1, fields }] },
          { op: 'add_records', tableId: 'Deals', records: [fields] },
          { op: 'upsert_records', tableId: 'Deals', records: [{ require: { id: 1 }, fields }] },
          { op: 'upsert_records', tableId: 'Deals', records: [{ require: fields, fields: {} }] },
          { op: 'update_where', tableId: 'Deals', where: { id: 1 }, set: fields }
        ]) {
          const { error } = ApplySpecSchema.safeParse({ docId: id, operations: [operation] })
          expect(error?.message).toContain(
            'marks a hidden or failed cell, is not a value. Send text'
          )
        }
      }
    },
    TIMEOUT
  )

  test(
    'seconds no date can show come back as the stored number, which finds its row',
    async () => {
      await createTable(env, docId, 'Stamps', [
        { id: 'Day', fields: { type: 'Date' } },
        { id: 'At', fields: { type: 'DateTime:UTC' } },
        { id: 'DayNaN', fields: { type: 'Date', isFormula: true, formula: 'float("nan")' } },
        { id: 'AtInf', fields: { type: 'DateTime:UTC', isFormula: true, formula: 'float("inf")' } }
      ])
      // The first and last second that show, one past each, milliseconds for seconds, and past any date.
      const stamps = [-62167219200, 253402300799, -62167219201, 253402300800, 1783123200000, 9e15]
      await addRecords(
        env,
        docId,
        'Stamps',
        stamps.map((seconds) => ({ Day: seconds, At: seconds }))
      )
      const { records } = await query({ tableId: 'Stamps' })
      expect(records.map(({ Day, At }) => [Day, At])).toEqual([
        ['0000-01-01', '0000-01-01T00:00:00.000Z'],
        ['9999-12-31', '9999-12-31T23:59:59.000Z'],
        ...stamps.slice(2).map((seconds) => [seconds, seconds])
      ])
      expect(records.map(({ DayNaN, AtInf }) => [DayNaN, AtInf])).toEqual(
        stamps.map(() => [null, null])
      )
      for (const colId of ['Day', 'At']) {
        const found = await query({ tableId: 'Stamps', where: { [colId]: 1783123200000 } })
        expect(found.records.map((r) => r.id)).toEqual([5])
      }
    },
    TIMEOUT
  )

  test(
    'values nested in a column of type Any are decoded like those of any other column',
    async () => {
      const formulas = {
        Matrix: '[[1, 2], [3]]',
        Dates: '[DATE(2026, 1, 31), DTIME("2026-01-31T09:30", "UTC")]',
        Records: '[People.lookupOne(Name="Bob"), People.all]',
        Dict: '{"due": DATE(2026, 1, 31), "tags": ["L", "C"], "none": None}',
        Tagged: '("L", "a")',
        Letter: '("C",)',
        Big: '3000000000',
        Bigger: '10 ** 20',
        Blank: 'type("Blank", (), {"__repr__": lambda self: ""})()',
        Broken: '[1 / 0]'
      }
      await createTable(
        env,
        docId,
        'Nested',
        Object.entries(formulas).map(([id, formula]) => ({
          id,
          fields: { type: 'Any', isFormula: true, formula }
        }))
      )
      await addRecords(env, docId, 'Nested', [{}])
      const { records } = await query({ tableId: 'Nested' })
      expect(records[0]).toEqual({
        id: 1,
        Matrix: [[1, 2], [3]],
        Dates: ['2026-01-31', '2026-01-31T09:30:00.000Z'],
        Records: [2, [1, 2]],
        Dict: { due: '2026-01-31', tags: ['L', 'C'], none: null },
        Tagged: ['L', 'a'],
        Letter: ['C'],
        Big: 3000000000,
        Bigger: '100000000000000000000',
        Blank: '',
        Broken: { error: 'ZeroDivisionError' }
      })
    },
    TIMEOUT
  )
})

describe('records lane — Date/DateTime filters round-trip the decoded form', () => {
  test(
    'a Date column filtered by the ISO date string it reads back as',
    async () => {
      const r = await query({ tableId: 'Deadlines', where: { Due: '2026-01-31' } })
      expect(r.records.map((x) => x.Title)).toEqual(['Launch'])
      expect(r.records[0]?.Due).toBe('2026-01-31')
      expect(r.note).toBeUndefined()
    },
    TIMEOUT
  )

  test(
    'a DateTime column filtered by an ISO datetime string, zoned or not (zone-less is UTC)',
    async () => {
      const zoned = await query({ tableId: 'Deadlines', where: { At: '2026-01-31T09:30:00Z' } })
      expect(zoned.records.map((x) => x.Title)).toEqual(['Launch'])
      const bare = await query({ tableId: 'Deadlines', where: { At: '2026-02-14T17:45:00' } })
      expect(bare.records.map((x) => x.Title)).toEqual(['2026-02-14'])
    },
    TIMEOUT
  )

  test(
    'the epoch-seconds number still matches, and mixes with strings in an IN list',
    async () => {
      const epoch = await query({ tableId: 'Deadlines', where: { Due: 1769817600 } })
      expect(epoch.records.map((x) => x.Title)).toEqual(['Launch'])
      const mixed = await query({
        tableId: 'Deadlines',
        where: { Due: [1769817600, '2026-02-14'] },
        sort: ['Due']
      })
      expect(mixed.records.map((x) => x.Title)).toEqual(['Launch', '2026-02-14'])
    },
    TIMEOUT
  )

  test(
    'a date-shaped string against a Text column is matched as text, not converted',
    async () => {
      const r = await query({ tableId: 'Deadlines', where: { Title: '2026-02-14' } })
      expect(r.rowCount).toBe(1)
      expect(r.records[0]?.Due).toBe('2026-02-14')
    },
    TIMEOUT
  )

  test.each(['01/31/2026', '2026-02-30', 'today'])(
    'a date written another way, or a day that does not exist, matches nothing and the note says how to write it: %s',
    async (value) => {
      const r = await query({ tableId: 'Deadlines', where: { Due: value, Title: 'Launch' } })
      expect(r.rowCount).toBe(0)
      expect(r.note).toContain('by an ISO date ("2026-01-31", not "01/31/2026")')
    },
    TIMEOUT
  )

  test(
    'text stored in a Date column is found by that text, whatever else is filtered, and mixes with ISO dates',
    async () => {
      const alone = await query({ tableId: 'Deadlines', where: { Due: 'Q3 2026' } })
      expect(alone.records.map((x) => x.Due)).toEqual(['Q3 2026'])
      const both = await query({
        tableId: 'Deadlines',
        where: { Due: 'Q3 2026', Title: '2026-03-01' }
      })
      expect(both.rowCount).toBe(1)
      const mixed = await query({
        tableId: 'Deadlines',
        where: { Due: ['2026-01-31', 'Q3 2026'] }
      })
      expect(mixed.records.map((x) => x.Title)).toEqual(['Launch', '2026-03-01'])
    },
    TIMEOUT
  )

  test(
    'a metatable is filtered like any table, digits and dates in the value included',
    async () => {
      const r = await query({ tableId: '_grist_Tables', where: { tableId: 'Table1' } })
      expect(r.records.map((x) => x.tableId)).toEqual(['Table1'])
      const dated = await query({ tableId: '_grist_Tables', where: { tableId: '2026-01-31' } })
      expect(dated.rowCount).toBe(0)
    },
    TIMEOUT
  )
})

describe('records lane: list columns', () => {
  test(
    'one choice or reference matches no row; the note gives the SQL that finds it',
    async () => {
      for (const [column, value] of [
        ['Tags', 'urgent'],
        ['Watchers', 1]
      ] as const) {
        const none = await query({ tableId: 'Invoices', where: { [column]: value } })
        expect(none.rowCount).toBe(0)
        expect(none.note).toContain(listMemberSql('Contacts', 'Tags'))
        const r = await query({ sql: listMemberSql('Invoices', column), sqlArgs: [value] })
        expect(r.records).toEqual([{ id: 1 }])
      }
      const empty = await query({ tableId: 'Invoices', where: { Tags: null } })
      expect(empty.records.map((row) => row.Tags)).toEqual([[], [], []])
    },
    TIMEOUT
  )
})

describe('lane exclusion', () => {
  test('sql and tableId together are refused, naming the field', async () => {
    await expect(query({ sql: 'select 1', tableId: 'Invoices' })).rejects.toThrow(
      /"sql" cannot be combined with tableId/
    )
  })

  test('sql with records-lane filters is refused, naming each field', async () => {
    await expect(query({ sql: 'select 1', where: { Status: 'Paid' }, limit: 5 })).rejects.toThrow(
      /where, limit/
    )
  })

  test('sqlArgs without sql is refused', async () => {
    await expect(query({ tableId: 'Invoices', sqlArgs: ['x'] })).rejects.toThrow(
      /only applies to the sql lane/
    )
  })

  test('neither lane is refused with both options spelled out', async () => {
    await expect(query({})).rejects.toThrow(/needs either "tableId".*or "sql"/s)
  })

  test('an empty or whitespace-only statement is refused by the input schema', () => {
    for (const sql of ['', ' \n ']) {
      expect(QuerySchema.safeParse({ docId, sql }).error?.issues[0]?.message).toMatch(
        /Empty statement\. Pass one SELECT, or use tableId/
      )
    }
  })
})

describe('sql lane', () => {
  test(
    'answers a join + aggregate the records lane cannot express',
    async () => {
      const r = await query({
        sql: 'select p.Name, count(*) as invoices, sum(i.Amount) as total from Invoices i join People p on p.id = i.Owner group by p.Name order by total desc'
      })
      expect(r.via).toBe('sql')
      expect(r.statement).toContain('group by')
      expect(r.records).toEqual([
        { Name: 'Bob', invoices: 1, total: 200 },
        { Name: 'Alice', invoices: 1, total: 100 }
      ])
      expect(r.hasMore).toBe(false)
    },
    TIMEOUT
  )

  test(
    'waits for a document that is opening, also for a user whose metatable reads do not',
    async () => {
      const id = await createTestDoc(env, wsId)
      await createTable(env, id, 'Clock', [
        { id: 'Time', fields: { type: 'Text', isFormula: true, formula: 'NOW().isoformat()' } }
      ])
      await createTable(env, id, 'Secret', [{ id: 'A', fields: { type: 'Text' } }])
      await addRecords(env, id, 'Clock', [{}])
      const rule = (resource: number, aclFormula: string, permissionsText: string) => [
        'AddRecord',
        '_grist_ACLRules',
        null,
        { resource, aclFormula, permissionsText }
      ]
      await rest(env, 'POST', `/docs/${id}/apply`, [
        ['AddRecord', '_grist_ACLResources', -1, { tableId: '*SPECIAL', colIds: 'FullCopies' }],
        rule(-1, 'user.Access == EDITOR', '+R'),
        ['AddRecord', '_grist_ACLResources', -2, { tableId: 'Secret', colIds: '*' }],
        rule(-2, 'user.Access != OWNER', 'none')
      ])
      const times = new Set<unknown>()
      for (let reload = 0; reload < 4; reload++) {
        await rest(env, 'POST', `/docs/${id}/force-reload`, {})
        const sql = 'select Time from Clock'
        const { records, note } = await asEditor(() => runQuery(env, { docId: id, sql }))
        expect(note).toBeUndefined()
        times.add(records[0]?.Time)
      }
      expect(times.size).toBe(4)
    },
    TIMEOUT
  )

  test(
    'binds sqlArgs to ? placeholders',
    async () => {
      const r = await query({
        sql: 'select Customer from Invoices where Status = ? and Amount > ?',
        sqlArgs: ['Overdue', 150]
      })
      expect(r.via).toBe('sql')
      expect(r.records).toEqual([{ Customer: 'Carol' }])
    },
    TIMEOUT
  )

  test(
    'more sqlArgs than placeholders names the mismatch; fewer bind NULL, as described',
    async () => {
      await expect(
        query({ sql: 'select Customer from Invoices where Status = ?', sqlArgs: ['Overdue', 150] })
      ).rejects.toThrow(
        /SQLITE_RANGE: column index out of range\. "sqlArgs" has more values than the statement has "\?" placeholders/
      )
      const fewer = await query({
        sql: 'select Customer from Invoices where Status = ? and Amount > ?',
        sqlArgs: ['Overdue']
      })
      expect(fewer.records).toEqual([])
    },
    TIMEOUT
  )

  test(
    'rows are raw stored values — no marker decode on this lane',
    async () => {
      const r = await query({
        sql: 'select Due, Owner, Tags from Invoices where Customer = ?',
        sqlArgs: ['Alice']
      })
      expect(r.records[0]).toEqual({ Due: 1705276800, Owner: 1, Tags: '["urgent","new"]' })
    },
    TIMEOUT
  )

  test(
    'truncates a large result and says so',
    async () => {
      const r = await query({
        sql: 'with recursive c(x) as (select 1 union all select x+1 from c where x < 1500) select x from c'
      })
      expect(r.via).toBe('sql')
      expect(r.rowCount).toBe(1000)
      expect(r.hasMore).toBe(true)
      expect(r.message).toMatch(/truncated at 1000/)
    },
    TIMEOUT
  )

  test.each([
    ['a semicolon', ';'],
    ['a semicolon and a newline', ';\n'],
    ['a -- comment', ' -- why'],
    ['a -- comment and a newline', ' -- why\n']
  ])(
    'a statement ending in %s runs, reported trimmed',
    async (_, ending) => {
      const sql = `select Customer from Invoices where Amount = 100${ending}`
      const r = await query({ sql })
      expect(r.records).toEqual([{ Customer: 'Alice' }])
      expect(r.statement).toBe(sql.trim())
    },
    TIMEOUT
  )

  test(
    "a table's columns read through pragma_table_info inside a SELECT",
    async () => {
      const r = await query({ sql: "select name from pragma_table_info('Invoices')" })
      expect(r.records.map((row) => row.name)).toContain('Customer')
    },
    TIMEOUT
  )

  test(
    'a missing document propagates as the REST error',
    async () => {
      const missing = runQuery(env, {
        docId: 'zzzzzzzzzzzzzzzzzzzzzz',
        sql: 'select 1'
      })
      await expect(missing).rejects.toBeInstanceOf(RestError)
    },
    TIMEOUT
  )
})

describe('sql lane: Grist is the only interpreter, and each refusal names the next step', () => {
  const READ_ONLY =
    /only select statements are supported\. The sql lane is read-only.*grist_apply_spec.*pragma_table_info/s
  const ONE_SELECT = /must be ONE SELECT, or WITH \.\.\. SELECT\. Grist refused it: SQLITE_ERROR:/

  test(
    'a comment-led VACUUM INTO is refused and writes no file',
    async () => {
      const path = join(tmpdir(), `grist-query-vacuum-${Date.now()}.grist`)
      await expect(query({ sql: `/* note */ VACUUM INTO '${path}'` })).rejects.toThrow(READ_ONLY)
      expect(existsSync(path)).toBe(false)
    },
    TIMEOUT
  )

  test.each([
    ['ATTACH', "ATTACH DATABASE 'attached.grist' AS x"],
    ['PRAGMA', 'PRAGMA table_info(Invoices)'],
    ['VALUES', 'VALUES (1), (2)'],
    ['INSERT', "insert into Invoices (Customer) values ('X')"]
  ])(
    '%s gets the read-only message',
    async (_, sql) => {
      await expect(query({ sql })).rejects.toThrow(READ_ONLY)
    },
    TIMEOUT
  )

  test.each([
    ['two statements', 'select 1; select 2', 'near ";"'],
    ['a comment after a semicolon', 'select 1; -- why', 'near ";"'],
    ['a writable CTE', 'with x as (select 1) delete from Invoices', 'near "delete"'],
    [
      'a table named like the time-limit refusal',
      'select * from [database interrupt]',
      'no such table'
    ],
    [
      'a table named like the read-only refusal',
      'select * from [only select statements are supported]',
      'no such table'
    ]
  ])(
    '%s gets the one-SELECT message with Grist’s own text',
    async (_, sql, engineText) => {
      const refusal = query({ sql })
      await expect(refusal).rejects.toThrow(ONE_SELECT)
      await expect(refusal).rejects.toThrow(engineText)
    },
    TIMEOUT
  )

  test(
    'an unknown table gets the one-SELECT message, Grist’s text and the schema check',
    async () => {
      await expect(query({ sql: 'select * from Nope' })).rejects.toThrow(
        /no such table: Nope\. Check table and column ids against grist_get_schema/
      )
    },
    TIMEOUT
  )

  test(
    'a statement past Grist’s time limit names the limit and how to narrow it',
    async () => {
      await expect(
        query({
          sql: 'with recursive c(x) as (select 1 union all select x+1 from c where x < 20000000) select count(*) as n from c'
        })
      ).rejects.toThrow(/database interrupt\. The limit is GRIST_SQL_TIMEOUT_MSEC.*records lane/s)
    },
    TIMEOUT
  )
})

describe('review locks: stringified where', () => {
  test(
    'where accepts the JSON-encoded string form some clients send',
    async () => {
      const r = await query({ tableId: 'Invoices', where: '{"Status": "Overdue"}' })
      expect(r.rowCount).toBe(2)
      expect(r.records.every((x) => x.Status === 'Overdue')).toBe(true)
    },
    TIMEOUT
  )

  test(
    'a malformed where string gets the repair spelled out',
    async () => {
      for (const where of ['Status = Overdue', '{"Tags": [["urgent"]]}'])
        await expect(query({ tableId: 'Invoices', where })).rejects.toThrow(
          /JSON filter object\. "where" takes one value for each column/
        )
    },
    TIMEOUT
  )
})
