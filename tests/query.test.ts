/**
 * Live query-lane tests (step 5) — src/tools/query.ts against Docker Grist
 * 1.7.14. Ports every assertion from the v5 integration anchor
 * (tests/integration/tools/query.test.ts) onto runQuery directly, then locks the
 * two lanes the v5 tool did not have: Grist's /sql endpoint, and the local
 * fallback for statements that endpoint structurally cannot run.
 *
 * The decode assertions are the point of the records lane: they read
 * cellFormat=typed, so a Date, a Ref and a broken formula are each distinguished
 * on the wire without any schema read.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { type GristEnv, getEnv } from '../src/env.js'
import { RestError, rest } from '../src/rest.js'
import { runQuery } from '../src/tools/query.js'
import { createTable, createTestDoc, createTestWorkspace, deleteWorkspace } from './helpers.js'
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
  await rest(env, 'POST', `/docs/${docId}/tables/People/records`, {
    records: [{ fields: { Name: 'Alice' } }, { fields: { Name: 'Bob' } }]
  })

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
  await rest(env, 'POST', `/docs/${docId}/tables/Invoices/records`, {
    records: [
      {
        fields: {
          Customer: 'Alice',
          Amount: 100,
          Status: 'Overdue',
          Due: 1705276800,
          Seen: 1705276800,
          Tags: ['L', 'urgent', 'new'],
          Owner: 1,
          Watchers: ['L', 1, 2]
        }
      },
      { fields: { Customer: 'Bob', Amount: 200, Status: 'Paid', Due: 1708387200, Owner: 2 } },
      { fields: { Customer: 'Carol', Amount: 300, Status: 'Overdue', Due: 1709985600 } },
      { fields: { Customer: 'Dave', Amount: 400, Status: 'Pending', Due: 1711526400 } }
    ]
  })

  // Date-filter fixtures: a Date, a DateTime, and a Text column holding a date-shaped
  // string (which must NOT be converted).
  await createTable(env, docId, 'Deadlines', [
    { id: 'Title', fields: { type: 'Text', label: 'Title' } },
    { id: 'Due', fields: { type: 'Date', label: 'Due' } },
    { id: 'At', fields: { type: 'DateTime:UTC', label: 'At' } }
  ])
  await rest(env, 'POST', `/docs/${docId}/tables/Deadlines/records`, {
    records: [
      { fields: { Title: 'Launch', Due: 1769817600, At: 1769851800 } }, // 2026-01-31, 09:30Z
      { fields: { Title: '2026-02-14', Due: 1771027200, At: 1771091100 } } // 2026-02-14, 17:45Z
    ]
  })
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
      expect(r.note).toMatch(/Date\/DateTime column by an ISO date/)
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

  test(
    'a non-ISO string on a Date column still 0-matches with the hint naming the accepted forms',
    async () => {
      const r = await query({ tableId: 'Deadlines', where: { Due: '31/01/2026' } })
      expect(r.rowCount).toBe(0)
      expect(r.note).toMatch(/epoch-seconds number/)
    },
    TIMEOUT
  )

  test(
    'an IN list on a Date column refuses a non-ISO member rather than dropping it',
    async () => {
      await expect(
        query({ tableId: 'Deadlines', where: { Due: ['2026-01-31', '02/14/2026'] } })
      ).rejects.toThrow(
        /Column "Due" has type Date but received the string "02\/14\/2026", which is not an ISO date/
      )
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

  test(
    'an unknown table surfaces the engine error with a fix',
    async () => {
      await expect(query({ sql: 'select * from Nope' })).rejects.toThrow(
        /Grist rejected the SQL: SQLITE_ERROR: no such table: Nope.*grist_get_schema/s
      )
    },
    TIMEOUT
  )

  test(
    'multi-statement input is rejected, not silently half-answered',
    async () => {
      await expect(query({ sql: 'select 1; select 2' })).rejects.toThrow(/Send ONE statement/)
    },
    TIMEOUT
  )

  test('a write statement is refused before any request', async () => {
    await expect(query({ sql: "insert into Invoices (Customer) values ('X')" })).rejects.toThrow(
      /read-only.*grist_apply_spec/s
    )
  })

  test(
    'a missing document propagates instead of falling back to a local copy',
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

describe('local lane (materialize)', () => {
  async function tmpLeftovers(): Promise<string[]> {
    const names = await readdir(tmpdir())
    return names.filter((name) => name.startsWith('grist-query-'))
  }

  test(
    'PRAGMA — valid SQLite the endpoint cannot wrap — is answered locally and disclosed',
    async () => {
      const before = await tmpLeftovers()
      const r = await query({ sql: 'PRAGMA table_info(Invoices)' })
      expect(r.via).toBe('local')
      expect(r.note).toMatch(/only runs statements containing SELECT/)
      expect(r.note).toMatch(/point-in-time snapshot/)
      expect(r.records.map((row) => row.name)).toContain('Customer')
      // The downloaded copy is removed in a finally, whatever the statement did.
      expect(await tmpLeftovers()).toEqual(before)
    },
    TIMEOUT
  )

  test(
    'EXPLAIN — broken only by the endpoint wrapper — is answered locally',
    async () => {
      const r = await query({ sql: 'EXPLAIN QUERY PLAN select * from Invoices' })
      expect(r.via).toBe('local')
      expect(r.note).toMatch(/select \* from/)
      expect(r.rowCount).toBeGreaterThan(0)
    },
    TIMEOUT
  )

  test(
    'a statement past the server SQL timeout completes locally',
    async () => {
      const r = await query({
        sql: 'with recursive c(x) as (select 1 union all select x+1 from c where x < 20000000) select count(*) as n from c'
      })
      expect(r.via).toBe('local')
      expect(r.note).toMatch(/GRIST_SQL_TIMEOUT_MSEC/)
      expect(r.records).toEqual([{ n: 20000000 }])
    },
    TIMEOUT
  )

  test(
    'a non-SELECT read shape the endpoint refuses outright is answered locally',
    async () => {
      const r = await query({ sql: 'values (1),(2)' })
      expect(r.via).toBe('local')
      expect(r.rowCount).toBe(2)
    },
    TIMEOUT
  )

  test(
    'multi-statement input never reaches the local lane, even leading with PRAGMA',
    async () => {
      // SQLite would prepare only the first statement and drop the rest in
      // silence, so this must be an error rather than a partial answer.
      await expect(query({ sql: 'PRAGMA table_info(Invoices); select 1' })).rejects.toThrow(
        /Send ONE statement/
      )
    },
    TIMEOUT
  )
})

describe('review locks — stringified where, literal-safe multi-statement check', () => {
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
      await expect(query({ tableId: 'Invoices', where: 'Status = Overdue' })).rejects.toThrow(
        /JSON filter object/
      )
    },
    TIMEOUT
  )

  test(
    'a semicolon inside a string literal is ONE statement, answered locally',
    async () => {
      // The engine refuses VALUES at the wrapper; the multi-statement check must not
      // mistake the quoted semicolon for a second statement and block the fallback.
      const r = await query({ sql: "values ('a; b')" })
      expect(r.via).toBe('local')
      expect(r.rowCount).toBe(1)
      expect(Object.values(r.records[0] ?? {})).toContain('a; b')
    },
    TIMEOUT
  )
})
