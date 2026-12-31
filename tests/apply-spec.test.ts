/**
 * Live tests for runApplySpec — the v6 apply lane, ported from
 * tests/integration/tools/apply-spec.test.ts with every assertion preserved.
 *
 * Three things are locked here:
 *   1. The heterogeneous-shape blanking regression (#17). upsert_records and update_records once
 *      built a single unioned Bulk(AddOr)UpdateRecord, which injects null into columns a row never
 *      named and SILENTLY BLANKS real data (verified live: Alice.Age 99→null). compile.ts groups by
 *      value-key signature; these tests assert the unspecified column survives against real Grist.
 *   2. The conditional where-ops (update_where / delete_where), which subsume the former standalone
 *      grist_bulk_update_where tool including its cheap dryRun preview.
 *   3. Encode-side type validation, the where-encoder, and engine-resolved ids (#28): a value Grist
 *      would silently store as AltText is REJECTED before the wire, values the engine legitimately
 *      coerces ("$5", "1,234") still SUCCEED, a Ref-by-display-text filter throws instead of silently
 *      0-matching, and a collision-suffixed table reports the engine-resolved id.
 *
 * Fixtures are built over REST, never through the code under test.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, idRanges, runApplySpec } from '../src/tools/apply-spec.js'
import { getSchema } from '../src/tools/get-schema.js'
import { runQuery } from '../src/tools/query.js'
import { type UserAction, WsConnection, withDoc } from '../src/ws.js'
import {
  addRecords,
  asEditor,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace,
  records,
  textColumns
} from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number
let docId: string

type Operations = Exclude<ApplySpecParams['operations'], string | undefined>

const apply = (operations: ApplySpecParams['operations']) =>
  runApplySpec(env, { docId, operations })

const people = [
  { id: 'Email', fields: { type: 'Text', label: 'Email' } },
  { id: 'Name', fields: { type: 'Text', label: 'Name' } },
  { id: 'Age', fields: { type: 'Int', label: 'Age' } },
  { id: 'City', fields: { type: 'Text', label: 'City' } }
]

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsApplySpec')
  docId = await createTestDoc(env, wsId)
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
}, 60_000)

describe('heterogeneous-shape blanking', () => {
  test('upsert_records: a heterogeneous batch does not blank the unspecified column', async () => {
    await createTable(env, docId, 'UpsertHet', people)
    await addRecords(env, docId, 'UpsertHet', [
      { Email: 'a@x.com', Name: 'Alice', Age: 99, City: 'NYC' }
    ])

    const result = await apply([
      {
        op: 'upsert_records',
        tableId: 'UpsertHet',
        records: [
          { require: { Email: 'a@x.com' }, fields: { Name: 'AliceUpd' } }, // update Name only
          { require: { Email: 'c@x.com' }, fields: { Age: 30 } } // add, Age only
        ]
      }
    ])
    expect(result.success).toBe(true)

    const rows = await records(env, docId, 'UpsertHet')
    const alice = rows.find((r) => r.fields.Email === 'a@x.com')
    const carol = rows.find((r) => r.fields.Email === 'c@x.com')
    expect(alice?.fields.Name).toBe('AliceUpd')
    expect(alice?.fields.Age).toBe(99) // NOT blanked to null — the regression guard
    expect(carol?.fields.Age).toBe(30)
  }, 60_000)

  test('update_records: a heterogeneous batch does not blank the unspecified column', async () => {
    await createTable(env, docId, 'UpdateHet', people)
    const [aliceId, bobId] = await addRecords(env, docId, 'UpdateHet', [
      { Email: 'a@x.com', Name: 'Alice', Age: 99, City: 'NYC' },
      { Email: 'b@x.com', Name: 'Bob', Age: 88, City: 'LA' }
    ])

    const result = await apply([
      {
        op: 'update_records',
        tableId: 'UpdateHet',
        updates: [
          { id: aliceId as number, fields: { Name: 'AliceUpd' } }, // Name only
          { id: bobId as number, fields: { Age: 30 } } // Age only
        ]
      }
    ])
    expect(result.success).toBe(true)

    const rows = await records(env, docId, 'UpdateHet')
    expect(rows.find((r) => r.id === aliceId)?.fields.Name).toBe('AliceUpd')
    expect(rows.find((r) => r.id === aliceId)?.fields.Age).toBe(99) // NOT blanked — the guard
    expect(rows.find((r) => r.id === bobId)?.fields.Age).toBe(30)
  }, 60_000)

  test('upsert_records: a multi-match under onMany:none surfaces a structured skip count', async () => {
    await createTable(env, docId, 'UpsertSkip', people)
    await addRecords(env, docId, 'UpsertSkip', [
      { Email: 'dup@x.com', Name: 'D1', Age: 1, City: 'X' },
      { Email: 'dup@x.com', Name: 'D2', Age: 2, City: 'Y' }, // duplicate key
      { Email: 'solo@x.com', Name: 'Solo', Age: 5, City: 'Z' }
    ])

    const result = await apply([
      {
        op: 'upsert_records',
        tableId: 'UpsertSkip',
        records: [
          { require: { Email: 'dup@x.com' }, fields: { Age: 100 } }, // multi-match → skip
          { require: { Email: 'solo@x.com' }, fields: { Age: 50 } } // single → update
        ]
      }
    ])
    expect(result.success).toBe(true)
    const step = result.applied?.[0]
    expect(step?.skipped).toBe(1) // the silent no-op is a number, not invisible
    expect(step?.summary).toContain('skipped')

    const rows = await records(env, docId, 'UpsertSkip')
    const dups = rows.filter((r) => r.fields.Email === 'dup@x.com')
    expect(dups.every((r) => r.fields.Age !== 100)).toBe(true) // multi-match rows untouched
    expect(rows.find((r) => r.fields.Email === 'solo@x.com')?.fields.Age).toBe(50)
  }, 60_000)

  test('update_records: a same-value update reports modified:false (no-op detection)', async () => {
    await createTable(env, docId, 'UpdateNoop', people)
    const [id] = await addRecords(env, docId, 'UpdateNoop', [
      { Email: 'n@x.com', Name: 'N', Age: 7, City: 'C' }
    ])

    const result = await apply([
      {
        op: 'update_records',
        tableId: 'UpdateNoop',
        updates: [{ id: id as number, fields: { Age: 7 } }]
      }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.modified).toBe(false) // engine stored nothing — surfaced, not hidden
    expect(result.applied?.[0]?.summary).toContain('already current')
  }, 60_000)
})

describe('conditional where-ops (subsumes bulk_update_where)', () => {
  beforeAll(async () => {
    await createTable(env, docId, 'Invoices', [
      { id: 'Customer', fields: { type: 'Text', label: 'Customer' } },
      { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } },
      { id: 'Status', fields: { type: 'Text', label: 'Status' } },
      { id: 'Flagged', fields: { type: 'Bool', label: 'Flagged' } }
    ])
    await addRecords(env, docId, 'Invoices', [
      { Customer: 'Alice', Amount: 100, Status: 'Overdue', Flagged: false },
      { Customer: 'Bob', Amount: 200, Status: 'Paid', Flagged: false },
      { Customer: 'Carol', Amount: 300, Status: 'Overdue', Flagged: false },
      { Customer: 'Dave', Amount: 400, Status: 'Pending', Flagged: false }
    ])
  }, 60_000)

  test('update_where dryRun: reports matched without writing', async () => {
    const result = await apply([
      {
        op: 'update_where',
        tableId: 'Invoices',
        where: { Status: 'Overdue' },
        set: { Flagged: true },
        dryRun: true
      }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.matched).toBe(2)
    expect(result.applied?.[0]?.summary).toContain('dry run')
    expect(result.message).toContain('previewed')

    const rows = await records(env, docId, 'Invoices')
    for (const r of rows) expect(r.fields.Flagged).toBe(false) // nothing written
  }, 60_000)

  test('a spec that commits nothing (dry runs only) carries no undoToken, and says so', async () => {
    const result = await apply([
      {
        op: 'update_where',
        tableId: 'Invoices',
        where: { Status: 'Overdue' },
        set: { Flagged: true },
        dryRun: true
      },
      { op: 'delete_where', tableId: 'Invoices', where: { Customer: 'Nobody' }, dryRun: true }
    ])
    expect(result.success).toBe(true)
    expect(result.applied).toHaveLength(2)
    // An empty token would promise an undo that does not exist.
    expect(result.undoToken).toBeUndefined()
    expect(result.atomicityNote).toBeUndefined()
    expect(result.message).toMatch(/nothing to undo and no undoToken/)
    expect(result.message).not.toMatch(/Pass the undoToken/)
  }, 60_000)

  test('update_where: applies a single-value filter', async () => {
    const result = await apply([
      {
        op: 'update_where',
        tableId: 'Invoices',
        where: { Status: 'Overdue' },
        set: { Flagged: true }
      }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.matched).toBe(2)
    expect(result.applied?.[0]?.modified).toBe(true)

    const rows = await records(env, docId, 'Invoices')
    const flagged = rows
      .filter((r) => r.fields.Flagged)
      .map((r) => r.fields.Customer as string)
      .sort()
    expect(flagged).toEqual(['Alice', 'Carol'])
  }, 60_000)

  test('update_where: accepts a list of acceptable values (Status IN [...])', async () => {
    const result = await apply([
      {
        op: 'update_where',
        tableId: 'Invoices',
        where: { Status: ['Paid', 'Pending'] },
        set: { Status: 'Closed' }
      }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.matched).toBe(2)
    expect(result.applied?.[0]?.modified).toBe(true)
  }, 60_000)

  test('update_where: zero matches is a clean no-op (matched:0)', async () => {
    const result = await apply([
      {
        op: 'update_where',
        tableId: 'Invoices',
        where: { Status: 'NonExistent' },
        set: { Flagged: true }
      }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.matched).toBe(0)
    expect(result.applied?.[0]?.summary).toContain(
      '0 rows matched. An empty cell can hold null, "" or 0'
    )
  }, 60_000)

  test('delete_where dryRun: reports matched without deleting', async () => {
    const before = await records(env, docId, 'Invoices')
    const result = await apply([
      { op: 'delete_where', tableId: 'Invoices', where: { Customer: 'Alice' }, dryRun: true }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.matched).toBe(1)
    expect(result.applied?.[0]?.summary).toContain('nothing deleted')

    const after = await records(env, docId, 'Invoices')
    expect(after.length).toBe(before.length) // nothing removed
  }, 60_000)

  test('update_where dryRun matching 0 rows is reported as previewed, NOT a 0-match no-op', async () => {
    const result = await apply([
      {
        op: 'update_where',
        tableId: 'Invoices',
        where: { Status: 'NonExistentStatus' },
        set: { Flagged: true },
        dryRun: true
      }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.matched).toBe(0)
    expect(result.applied?.[0]?.dryRun).toBe(true)
    expect(result.applied?.[0]?.summary).toContain('dry run')
    // The honesty guard: a 0-match PREVIEW must read as previewed, not as a real no-op.
    expect(result.message).toContain('previewed')
    expect(result.message).not.toContain('matched 0 rows')
  }, 60_000)

  test('delete_where (committed): actually removes the matched rows', async () => {
    // A dedicated, uniquely-keyed row so this destructive test does not couple to the Status/Flagged
    // mutations the earlier tests applied to the shared Invoices table.
    await addRecords(env, docId, 'Invoices', [
      { Customer: 'ToDelete', Amount: 1, Status: 'Purge', Flagged: false }
    ])
    const before = await records(env, docId, 'Invoices')

    const result = await apply([
      { op: 'delete_where', tableId: 'Invoices', where: { Customer: 'ToDelete' } }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.matched).toBe(1)
    expect(result.applied?.[0]?.summary).toContain('deleted')

    const after = await records(env, docId, 'Invoices')
    expect(after.length).toBe(before.length - 1)
    expect(after.find((r) => r.fields.Customer === 'ToDelete')).toBeUndefined()
  }, 60_000)
})

describe('encode validation, where-encoder, resolved ids (#28)', () => {
  beforeAll(async () => {
    await createTable(env, docId, 'People', textColumns('Name'))
    await addRecords(env, docId, 'People', [{ Name: 'Alice' }]) // rowId 1
  }, 60_000)

  test('a digitless string into a Numeric column is REJECTED, and nothing is written', async () => {
    await createTable(env, docId, 'Bananas', [
      { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } }
    ])
    const result = await apply([
      { op: 'add_records', tableId: 'Bananas', records: [{ Amount: 'banana' }] }
    ])
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(0)
    expect(result.partial).toBe(false) // rejected at compile — nothing reached the engine
    expect(result.message).toMatch(/hidden AltText/i)
    expect(result.message).not.toMatch(/\.\./) // the detail's own full stop is not doubled

    expect((await records(env, docId, 'Bananas')).length).toBe(0)
  }, 60_000)

  test('a display string into a Ref column is REJECTED (no lookup on write)', async () => {
    await createTable(env, docId, 'Memberships', [
      { id: 'Who', fields: { type: 'Ref:People', label: 'Who' } }
    ])
    const result = await apply([
      { op: 'add_records', tableId: 'Memberships', records: [{ Who: 'Alice' }] }
    ])
    expect(result.success).toBe(false)
    expect(result.message).toContain(
      'grist_query with tableId:"People" and where:{<shownColumn>: "Alice"} returns each row that holds ' +
        'it, with its id.'
    )

    const found = await runQuery(env, { docId, tableId: 'People', where: { Name: 'Alice' } })
    const Who = found.records[0]?.id as number
    const ok = await apply([{ op: 'add_records', tableId: 'Memberships', records: [{ Who }] }])
    expect(ok.success).toBe(true)
    const rows = await records(env, docId, 'Memberships')
    expect(rows.map((row) => row.fields.Who)).toEqual([Who])
  }, 60_000)

  test("a typo'd column id is REJECTED, not silently dropped", async () => {
    const result = await apply([
      { op: 'add_records', tableId: 'People', records: [{ Naem: 'Zoe' }] }
    ])
    expect(result.success).toBe(false)
    expect(result.message).toMatch(/does not exist in table "People"/)
    expect(result.message).not.toMatch(/\.\./)
  }, 60_000)

  test('must-not-over-reject: currency/grouping strings the engine coerces still SUCCEED', async () => {
    await createTable(env, docId, 'Coerce', [
      { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } }
    ])
    const result = await apply([
      {
        op: 'add_records',
        tableId: 'Coerce',
        records: [{ Amount: '$5' }, { Amount: '1,234' }, { Amount: '12.5' }]
      }
    ])
    expect(result.success).toBe(true)
    const amounts = (await records(env, docId, 'Coerce'))
      .map((r) => r.fields.Amount)
      .sort((a, b) => (a as number) - (b as number))
    expect(amounts).toEqual([5, 12.5, 1234]) // engine parsed each → typed numbers, not AltText
  }, 60_000)

  test('add_table on an existing tableId is REFUSED at compile — never suffixed to Orders2', async () => {
    const spec: ApplySpecParams['operations'] = [
      { op: 'add_table', tableId: 'Orders', columns: [{ colId: 'Item', type: 'Text' }] },
      { op: 'add_records', tableId: 'Orders', records: [{ Item: 'a' }, { Item: 'b' }] }
    ]
    const first = await apply(spec)
    expect(first.success).toBe(true)
    expect((await records(env, docId, 'Orders')).length).toBe(2)

    // The engine does not fail a collision: it minted Orders2 and reported success while the
    // add_records wrote its rows into the ORIGINAL Orders — a naive retry doubled the table.
    const second = await apply(spec)
    expect(second.success).toBe(false)
    expect(second.failedOpIndex).toBe(0)
    expect(second.partial).toBe(false)
    expect(second.message).toMatch(/Table "Orders" already exists/)
    expect(second.message).toMatch(/retry/)
    expect((await records(env, docId, 'Orders')).length).toBe(2)
    const { tables } = await rest<{ tables: Array<{ id: string }> }>(
      env,
      'GET',
      `/docs/${docId}/tables`
    )
    expect(tables.some((t) => t.id === 'Orders2')).toBe(false)

    // validate mode reports the same refusal as a structural error — never "Validation passed".
    const validated = await runApplySpec(env, { docId, mode: 'validate', operations: spec })
    expect(validated.success).toBe(true)
    expect(validated.validation?.ok).toBe(false)
    expect(validated.validation?.structuralError).toMatch(/^Operation 0 \(add_table\)/)
    expect(validated.validation?.structuralError).toMatch(/Table "Orders" already exists/)
    expect(validated.message).toMatch(/Validation found issues/)
  }, 90_000)

  test('rename_table onto an existing tableId is REFUSED — later ops never land in the original', async () => {
    const spec: ApplySpecParams['operations'] = [
      { op: 'add_table', tableId: 'Staging', columns: [{ colId: 'Name', type: 'Text' }] },
      { op: 'rename_table', tableId: 'Staging', newTableId: 'People' },
      { op: 'add_records', tableId: 'People', records: [{ Name: 'stray' }] }
    ]
    const before = (await records(env, docId, 'People')).length

    // The engine stored the rename as People2 and reported success while the add_records wrote
    // its row into the ORIGINAL People.
    const result = await apply(spec)
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(1)
    expect(result.message).toMatch(
      /Table "People" already exists.*rename_table would store it as "People2"/
    )
    expect((await records(env, docId, 'People')).length).toBe(before)
    const { tables } = await rest<{ tables: Array<{ id: string }> }>(
      env,
      'GET',
      `/docs/${docId}/tables`
    )
    expect(tables.map((t) => t.id).filter((id) => /^(Staging|People2)$/.test(id))).toEqual([])

    const validated = await runApplySpec(env, { docId, mode: 'validate', operations: spec })
    expect(validated.validation?.ok).toBe(false)
    expect(validated.validation?.structuralError).toMatch(/^Operation 1 \(rename_table\)/)
  }, 90_000)

  test('add_column on an existing colId is refused the same way, and nothing is written', async () => {
    const result = await apply([
      { op: 'add_column', tableId: 'People', column: { colId: 'Name', type: 'Text' } }
    ])
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(0)
    expect(result.message).toMatch(/Column "Name" already exists in table "People"/)
    const { columns } = await rest<{ columns: Array<{ id: string }> }>(
      env,
      'GET',
      `/docs/${docId}/tables/People/columns`
    )
    expect(columns.map((c) => c.id).filter((id) => id.startsWith('Name'))).toEqual(['Name'])
  }, 60_000)

  test('a write into an EXISTING formula column is refused before the wire', async () => {
    // isFormula/formula come off the openDoc meta (buildDocSchema), not the spec's own projection.
    await createTable(env, docId, 'Priced', [
      { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } },
      {
        id: 'Double',
        fields: { type: 'Numeric', label: 'Double', isFormula: true, formula: '$Amount * 2' }
      }
    ])
    const result = await apply([
      { op: 'add_records', tableId: 'Priced', records: [{ Amount: 1, Double: 5 }] }
    ])
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBe(0)
    expect(result.partial).toBe(false)
    expect(result.message).toMatch(/"Priced\.Double" is a formula column/)
    expect((await records(env, docId, 'Priced')).length).toBe(0)
  }, 60_000)
})

/**
 * The orchestrator ↔ pages seam. Pages ops are the one op family that does NOT compile to static
 * tuples: they execute against the open DocHandle and write through the session recorder, which is
 * what puts their SEVERAL applies in the same undo token as everything else. tests/pages.test.ts
 * owns the pages semantics; this covers the seam through runApplySpec.
 */
describe('pages seam through runApplySpec', () => {
  /** Page rows by name — the ground truth for "did the undo really take the page back". */
  const pagesNamed = async (name: string) => {
    const res = await rest<{ records: Array<{ fields: { id: number } }> }>(
      env,
      'POST',
      `/docs/${docId}/sql`,
      { sql: 'SELECT id FROM _grist_Views WHERE name = ?', args: [name] }
    )
    return res.records
  }

  test('create_page after add_table in one spec: minted refs reported, whole spec undoes as one', async () => {
    const result = await apply([
      {
        op: 'add_table',
        tableId: 'SeamTable',
        columns: [
          { colId: 'Name', type: 'Text' },
          { colId: 'Note', type: 'Text' }
        ]
      },
      // Resolves SeamTable against a FRESH _grist_Tables read, so this only works because the
      // compiled segment is flushed to the engine before the pages op runs.
      {
        op: 'create_page',
        name: 'Seam',
        widgets: [{ tableId: 'SeamTable', widgetType: 'grid', title: 'Rows' }]
      }
    ])

    expect(result.success).toBe(true)
    const viewRef = result.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const sectionRefs = result.applied?.find((s) => s.resolvedSectionRefs)?.resolvedSectionRefs
    expect(viewRef).toBeGreaterThan(0)
    expect(sectionRefs).toHaveLength(1)

    // create_page takes several applies; EVERY one must be in the token, not just the first (which
    // is all the AppliedStep names). One schema batch + ≥2 pages applies.
    const token = result.undoToken as { actionNums: number[]; actionHashes: string[] }
    expect(token.actionNums.length).toBeGreaterThanOrEqual(3)
    expect(token.actionHashes.length).toBe(token.actionNums.length)

    const undone = await runApplySpec(env, { docId, mode: 'undo', undoToken: token })
    expect(undone.success).toBe(true)

    // One undo call took back both the page and the table.
    expect(await pagesNamed('Seam')).toEqual([])
    const { tables } = await rest<{ tables: Array<{ id: string }> }>(
      env,
      'GET',
      `/docs/${docId}/tables`
    )
    expect(tables.some((t) => t.id === 'SeamTable')).toBe(false)
  }, 90_000)

  test('a multi-widget create_page is ONE undo token: mode:"undo" removes the page and its sections', async () => {
    await createTable(env, docId, 'SeamA', textColumns('Name'))
    await createTable(env, docId, 'SeamB', textColumns('Title'))

    const created = await apply([
      {
        op: 'create_page',
        name: 'SeamMulti',
        widgets: [
          { tableId: 'SeamA', widgetType: 'grid', title: 'A' },
          { tableId: 'SeamB', widgetType: 'card_list' }
        ],
        layout: [{ columns: [0, 1] }]
      }
    ])
    expect(created.success).toBe(true)
    const viewRef = created.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const sectionRefs = created.applied?.find((s) => s.resolvedSectionRefs)
      ?.resolvedSectionRefs as number[]
    expect(sectionRefs).toHaveLength(2)

    // The op spans mint → remaining widgets → finalize, and one token covers all of it.
    const token = created.undoToken as { actionNums: number[]; actionHashes: string[] }
    expect(token.actionNums.length).toBeGreaterThanOrEqual(2)
    const live = await pagesNamed('SeamMulti')
    expect(live).toHaveLength(1)
    expect(live[0]?.fields.id).toBe(viewRef) // the step named the page the engine actually minted

    const undone = await runApplySpec(env, { docId, mode: 'undo', undoToken: token })
    expect(undone.success).toBe(true)
    expect(await pagesNamed('SeamMulti')).toEqual([])

    // The sections went with it — a half-undone page would leave orphaned widgets behind.
    const sections = await rest<{ records: Array<{ fields: { id: number } }> }>(
      env,
      'POST',
      `/docs/${docId}/sql`,
      {
        sql: `SELECT id FROM _grist_Views_section WHERE id IN (${sectionRefs.join(',')})`
      }
    )
    expect(sections.records).toEqual([])

    // The data tables the widgets showed are untouched — only the view layer was reverted.
    const { tables } = await rest<{ tables: Array<{ id: string }> }>(
      env,
      'GET',
      `/docs/${docId}/tables`
    )
    expect(tables.some((t) => t.id === 'SeamA')).toBe(true)
    expect(tables.some((t) => t.id === 'SeamB')).toBe(true)
  }, 90_000)

  test('set_page joins the same undo bundle: one token restores the page it reconciled', async () => {
    await createTable(env, docId, 'SeamKeep', textColumns('Name'))
    await createTable(env, docId, 'SeamDrop', textColumns('Name'))
    await createTable(env, docId, 'SeamNew', textColumns('Name'))

    /** The page's live widgets, straight from the meta tables — the ground truth for the undo. */
    const widgetsOn = async (viewRef: number) => {
      const res = await rest<{ records: Array<{ fields: { id: number; title: string } }> }>(
        env,
        'POST',
        `/docs/${docId}/sql`,
        {
          sql: 'SELECT id, title FROM _grist_Views_section WHERE parentId = ? ORDER BY id',
          args: [viewRef]
        }
      )
      return res.records.map((r) => r.fields)
    }

    const created = await apply([
      {
        op: 'create_page',
        name: 'SeamSet',
        widgets: [
          { tableId: 'SeamKeep', title: 'Keep' },
          { tableId: 'SeamDrop', title: 'Drop' }
        ]
      }
    ])
    const viewRef = created.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const before = await widgetsOn(viewRef)
    expect(before).toHaveLength(2)

    // One reconcile: rename the page, retitle one widget, drop another, add a third.
    const reconciled = await apply([
      {
        op: 'set_page',
        viewRef,
        name: 'SeamSetReconciled',
        widgets: [
          { sectionRef: before[0]?.id as number, tableId: 'SeamKeep', title: 'Kept' },
          { tableId: 'SeamNew' }
        ]
      }
    ])
    expect(reconciled.success).toBe(true)
    const step = reconciled.applied?.[0]
    expect(step?.op).toBe('set_page')
    expect(step?.summary).toMatch(/1 widget\(s\) added, 1 changed, 1 removed/)
    expect(step?.resolvedSectionRefs).toHaveLength(2)

    const after = await widgetsOn(viewRef)
    expect(after.map((w) => w.title)).toEqual(['Kept', ''])
    expect(after.some((w) => w.id === before[1]?.id)).toBe(false)

    // The reconcile spans two applies (mint, then the atomic batch); both must be in the token.
    const token = reconciled.undoToken as { actionNums: number[]; actionHashes: string[] }
    expect(token.actionNums.length).toBeGreaterThanOrEqual(2)

    const undone = await runApplySpec(env, { docId, mode: 'undo', undoToken: token })
    expect(undone.success).toBe(true)
    expect(await pagesNamed('SeamSetReconciled')).toEqual([])
    expect(await pagesNamed('SeamSet')).toHaveLength(1)
    expect(await widgetsOn(viewRef)).toEqual(before)
  }, 120_000)
})

describe('pristine-Table1 auto-drop', () => {
  async function tableIds(dId: string): Promise<string[]> {
    const { tables } = await rest<{ tables: Array<{ id: string }> }>(
      env,
      'GET',
      `/docs/${dId}/tables`
    )
    return tables.map((t) => t.id).sort()
  }

  test('first add_table on a fresh doc drops the stock Table1, undoably', async () => {
    const fresh = await createTestDoc(env, wsId, 'T1Drop')
    const r = await runApplySpec(env, {
      docId: fresh,
      operations: [{ op: 'add_table', tableId: 'Real', columns: [{ colId: 'Name', type: 'Text' }] }]
    })
    expect(r.success).toBe(true)
    expect(r.message).toContain('stock empty Table1, so it and its page were removed')
    expect(await tableIds(fresh)).toEqual(['Real'])

    const undone = await runApplySpec(env, { docId: fresh, mode: 'undo', undoToken: r.undoToken })
    expect(undone.success).toBe(true)
    expect(await tableIds(fresh)).toEqual(['Table1'])
  }, 60_000)

  const addReal = {
    op: 'add_table' as const,
    tableId: 'Real',
    columns: [{ colId: 'Name', type: 'Text' }]
  }
  const pagesOf = async (dId: string) => {
    const views = await records(env, dId, '_grist_Views')
    const sections = await records(env, dId, '_grist_Views_section')
    return views.map((v) => [
      v.fields.name,
      sections.filter((s) => s.fields.parentId === v.id).map((s) => s.id)
    ])
  }
  const TABLE1 = 1
  const FIRST_PAGE = 1
  const USES: Array<[string, UserAction[]]> = [
    ['its page renamed', [['UpdateRecord', '_grist_Views', FIRST_PAGE, { name: 'Start' }]]],
    ['its widget titled', [['UpdateRecord', '_grist_Views_section', 1, { title: 'To do' }]]],
    ['a column described', [['ModifyColumn', 'Table1', 'A', { description: 'Who' }]]],
    ['a column typed', [['ModifyColumn', 'Table1', 'A', { type: 'Text' }]]],
    [
      'a filter',
      [
        [
          'AddRecord',
          '_grist_Filters',
          null,
          { viewSectionRef: 1, colRef: 2, filter: '{"excluded":[1]}' }
        ]
      ]
    ],
    [
      'a webhook',
      [
        [
          'AddRecord',
          '_grist_Triggers',
          null,
          { tableRef: TABLE1, eventTypes: ['L', 'add'], actions: '[]' }
        ]
      ]
    ],
    ['a second page that shows it', [['CreateViewSection', TABLE1, 0, 'record', null, null]]],
    [
      'a custom widget on it, on another page',
      [['CreateViewSection', TABLE1, 0, 'custom', null, null]]
    ],
    ['a summary of it', [['CreateViewSection', TABLE1, FIRST_PAGE, 'record', [], null]]],
    ['an empty page', [['AddRecord', '_grist_Views', null, { name: 'Later', type: 'raw_data' }]]],
    ['a Ref to it', [['AddTable', 'Other', [{ id: 'To', type: 'Ref:Table1' }]]]],
    ['a RefList to it', [['AddTable', 'Other', [{ id: 'To', type: 'RefList:Table1' }]]]],
    [
      'a formula that names it',
      [['AddTable', 'Other', [{ id: 'N', isFormula: true, formula: 'len(Table1.all)' }]]]
    ],
    [
      'an access rule on it',
      [
        ['AddRecord', '_grist_ACLResources', -1, { tableId: 'Table1', colIds: '*' }],
        ['AddRecord', '_grist_ACLRules', null, { resource: -1, permissionsText: 'all' }]
      ]
    ]
  ]

  test.each(USES)('a document with %s keeps Table1 and every page', async (_, use) => {
    const used = await createTestDoc(env, wsId, 'T1Used')
    await rest(env, 'POST', `/docs/${used}/apply`, use)
    const before = await pagesOf(used)
    const r = await runApplySpec(env, { docId: used, operations: [addReal] })
    expect(r.success).toBe(true)
    expect(r.message).not.toContain('Table1')
    expect(await tableIds(used)).toContain('Table1')
    expect((await pagesOf(used)).slice(0, before.length)).toEqual(before)
  })

  test.each<[Exclude<NonNullable<ApplySpecParams['operations']>, string>[number], string[]]>([
    [{ op: 'set_page', viewRef: FIRST_PAGE, name: 'Overview' }, ['Overview', 'Real']],
    [{ op: 'remove_page', viewRef: FIRST_PAGE }, ['Real']]
  ])('a spec with %j keeps Table1', async (pageOp, pages) => {
    const paged = await createTestDoc(env, wsId, 'T1Paged')
    const r = await runApplySpec(env, { docId: paged, operations: [addReal, pageOp] })
    expect(r.success).toBe(true)
    expect(r.message).not.toContain('Table1')
    expect((await pagesOf(paged)).map(([name]) => name)).toEqual(pages)
    expect(await tableIds(paged)).toEqual(['Real', 'Table1'])
  })

  test('a spec that also creates a page removes Table1 and leaves that page whole', async () => {
    const built = await createTestDoc(env, wsId, 'T1Built')
    const r = await runApplySpec(env, {
      docId: built,
      operations: [
        addReal,
        {
          op: 'create_page',
          name: 'Overview',
          position: 1,
          widgets: [
            { tableId: 'Real', groupBy: ['Name'] },
            { tableId: 'Real', linkTo: 0 }
          ]
        }
      ]
    })
    expect(r.message).toContain('stock empty Table1, so it and its page were removed')
    expect(await tableIds(built)).toEqual(['Real', 'Real_summary_Name'])
    const { pages } = await getSchema(env, { docId: built, includePages: true })
    const [summary, linked] = r.applied?.[1]?.resolvedSectionRefs ?? []
    expect(pages).toMatchObject([
      {
        name: 'Overview',
        widgets: [
          { sectionRef: summary, tableId: 'Real', groupBy: ['Name'] },
          { sectionRef: linked, tableId: 'Real', linkTo: 0 }
        ]
      },
      { name: 'Real', widgets: [{ tableId: 'Real' }] }
    ])
  })

  test('a row somebody adds to Table1 while the spec runs is kept', async () => {
    const shared = await createTestDoc(env, wsId, 'T1Race')
    const { call } = WsConnection.prototype
    const spy = spyOn(WsConnection.prototype, 'call').mockImplementation(async function (
      this: WsConnection,
      method,
      ...args
    ) {
      const answer = await call.call(this, method, ...args)
      if (method === 'applyUserActions' && JSON.stringify(args).includes('BulkAddRecord'))
        await addRecords(env, shared, 'Table1', [{ A: 'typed' }])
      return answer
    })
    try {
      const r = await runApplySpec(env, {
        docId: shared,
        operations: [addReal, { op: 'add_records', tableId: 'Real', records: [{ Name: 'x' }] }]
      })
      expect(r.success).toBe(true)
      expect(r.message).not.toContain('Table1')
    } finally {
      spy.mockRestore()
    }
    expect((await records(env, shared, 'Table1')).map((row) => row.fields.A)).toEqual(['typed'])
  })

  test('a touched Table1 (any record) is never dropped', async () => {
    const fresh = await createTestDoc(env, wsId, 'T1Keep')
    await addRecords(env, fresh, 'Table1', [{ A: 'kept' }])
    const r = await runApplySpec(env, {
      docId: fresh,
      operations: [{ op: 'add_table', tableId: 'Real', columns: [{ colId: 'Name', type: 'Text' }] }]
    })
    expect(r.success).toBe(true)
    expect(r.message).not.toContain('Table1')
    expect(await tableIds(fresh)).toEqual(['Real', 'Table1'])
  }, 60_000)

  test('a spec that references Table1 keeps it (conservative scan)', async () => {
    const fresh = await createTestDoc(env, wsId, 'T1Ref')
    const r = await runApplySpec(env, {
      docId: fresh,
      operations: [
        { op: 'add_table', tableId: 'Real', columns: [{ colId: 'Name', type: 'Text' }] },
        { op: 'add_records', tableId: 'Table1', records: [{ A: 1 }] }
      ]
    })
    expect(r.success).toBe(true)
    expect(await tableIds(fresh)).toEqual(['Real', 'Table1'])
  }, 60_000)

  test('a spec that creates no table never drops anything', async () => {
    const fresh = await createTestDoc(env, wsId, 'T1NoAdd')
    const r = await runApplySpec(env, {
      docId: fresh,
      operations: [{ op: 'add_records', tableId: 'Table1', records: [{ A: 1 }] }]
    })
    expect(r.success).toBe(true)
    expect(await tableIds(fresh)).toEqual(['Table1'])
  }, 60_000)

  test('a spec that creates and removes its only real table keeps Table1 — never zero tables', async () => {
    // The engine is happy to leave a doc with no table at all (live-proven); the tool is not.
    const fresh = await createTestDoc(env, wsId, 'T1Last')
    const r = await runApplySpec(env, {
      docId: fresh,
      operations: [
        { op: 'add_table', tableId: 'Foo', columns: [{ colId: 'N', type: 'Int' }] },
        { op: 'add_records', tableId: 'Foo', records: [{ N: 1 }] },
        { op: 'remove_table', tableId: 'Foo' }
      ]
    })
    expect(r.success).toBe(true)
    expect(r.message).not.toContain('Table1')
    expect(await tableIds(fresh)).toEqual(['Table1'])
  }, 60_000)
})

describe('review locks — maxRows cap, stringified operations', () => {
  beforeAll(async () => {
    await createTable(env, docId, 'Caps', [{ id: 'N', fields: { type: 'Int', label: 'N' } }])
    await addRecords(env, docId, 'Caps', [{ N: 1 }, { N: 2 }, { N: 3 }, { N: 4 }, { N: 5 }])
  }, 60_000)

  test('a where-op matching more rows than maxRows fails loudly instead of part-deleting', async () => {
    const result = await apply([
      { op: 'delete_where', tableId: 'Caps', where: { N: [1, 2, 3, 4, 5] }, maxRows: 3 }
    ])
    expect(result.success).toBe(false)
    expect(result.message).toMatch(/more than 3 rows match/)
    // The op refused before the wire — every row survives.
    expect((await records(env, docId, 'Caps')).length).toBe(5)
  }, 60_000)

  test('operations accepts the JSON-encoded string form some clients send', async () => {
    const result = await runApplySpec(env, {
      docId,
      operations: JSON.stringify([{ op: 'add_records', tableId: 'Caps', records: [{ N: 9 }] }])
    })
    expect(result.success).toBe(true)
    expect((await records(env, docId, 'Caps')).some((r) => r.fields.N === 9)).toBe(true)
  }, 60_000)

  test('a malformed operations string gets the repair spelled out', async () => {
    expect(runApplySpec(env, { docId, operations: 'add a table please' })).rejects.toThrow(
      /JSON operations array/
    )
  })
})

/** The stored meta of a table's columns, by column id, over the REST columns endpoint. */
async function columnMeta(
  tableId: string,
  doc = docId
): Promise<Record<string, Record<string, unknown>>> {
  const { columns } = await rest<{
    columns: Array<{ id: string; fields: Record<string, unknown> }>
  }>(env, 'GET', `/docs/${doc}/tables/${tableId}/columns`)
  return Object.fromEntries(columns.map((c) => [c.id, c.fields]))
}

describe('engine facts the compiler relies on (probed on 1.7.20)', () => {
  test('AddColumn and RenameColumn strip a leading underscore; "id" and "manualSort" are stored with a 2', async () => {
    await createTable(env, docId, 'EngineIds', textColumns('Name'))
    await withDoc(env, docId, async (doc) => {
      const { retValues } = await doc.applyUserActions([
        ['AddColumn', 'EngineIds', '_lead', {}],
        ['AddColumn', 'EngineIds', 'id', {}],
        ['RenameColumn', 'EngineIds', 'Name', '_name'],
        ['AddTable', 'EngineSort', [{ id: 'manualSort', type: 'Text' }]]
      ])
      expect(retValues).toEqual([
        expect.objectContaining({ colId: 'lead' }),
        expect.objectContaining({ colId: 'id2' }),
        'name',
        expect.objectContaining({ columns: ['manualSort2'] })
      ])
    })
  }, 60_000)

  test('a Ref column AddTable makes before its target table exists stays broken after it arrives', async () => {
    await withDoc(env, docId, async (doc) => {
      await doc.applyUserActions([
        ['AddTable', 'EarlyRef', [{ id: 'Target', type: 'Ref:LateTarget', isFormula: false }]],
        ['AddTable', 'LateTarget', [{ id: 'N', type: 'Text', isFormula: false }]],
        ['AddRecord', 'LateTarget', null, { N: 'x' }]
      ])
      expect(
        doc.applyUserActions([['AddRecord', 'EarlyRef', null, { Target: 1 }]])
      ).rejects.toThrow(/AttributeError.*table_id/)
    })
  }, 60_000)

  test('BulkAddRecord returns its row ids; an omitted column takes its trigger formula or type default, an explicit null neither', async () => {
    await createTable(env, docId, 'EngineDefaults', [
      { id: 'Name', fields: { type: 'Text' } },
      { id: 'Num', fields: { type: 'Numeric' } },
      { id: 'Stamp', fields: { type: 'Text', isFormula: false, formula: '"auto"' } }
    ])
    await withDoc(env, docId, async (doc) => {
      const { retValues } = await doc.applyUserActions([
        ['BulkAddRecord', 'EngineDefaults', [null, null], { Name: ['a', 'b'] }],
        ['BulkAddRecord', 'EngineDefaults', [null], { Name: ['c'], Num: [null], Stamp: [null] }]
      ])
      expect(retValues).toEqual([[1, 2], [3]])
    })
    const rows = await records(env, docId, 'EngineDefaults')
    expect(rows.map((r) => [r.fields.Num, r.fields.Stamp])).toEqual([
      [0, 'auto'],
      [0, 'auto'],
      [null, null]
    ])
  }, 60_000)

  test('BulkUpdateRecord drops a value equal to the one stored before it, so a repeated row loses its last write', async () => {
    await createTable(env, docId, 'EngineTrim', textColumns('Status'))
    await addRecords(env, docId, 'EngineTrim', [{ Status: 'Open' }, { Status: 'Open' }])
    await withDoc(env, docId, (doc) =>
      doc.applyUserActions([
        ['BulkUpdateRecord', 'EngineTrim', [1, 2, 1], { Status: ['Closed', 'Closed', 'Open'] }]
      ])
    )
    expect((await records(env, docId, 'EngineTrim')).map((r) => r.fields.Status)).toEqual([
      'Closed',
      'Closed'
    ])
  }, 60_000)

  test('a value given to a trigger column outlasts its recalculation only in the last action of a call', async () => {
    await createTable(env, docId, 'EngineTrigger', [{ id: 'Qty', fields: { type: 'Int' } }])
    await addRecords(env, docId, 'EngineTrigger', [{ Qty: 1 }])
    await apply([
      {
        op: 'add_column',
        tableId: 'EngineTrigger',
        column: { colId: 'By', formula: '"auto"', isFormula: false, recalcDeps: ['Qty'] }
      }
    ])
    const update = (Qty: number): UserAction => [
      'BulkUpdateRecord',
      'EngineTrigger',
      [1],
      { Qty: [Qty], By: ['given'] }
    ]
    const by = async () => (await records(env, docId, 'EngineTrigger'))[0]?.fields.By
    await withDoc(env, docId, async (doc) => {
      await doc.applyUserActions([update(2)])
      expect(await by()).toBe('given')
      await doc.applyUserActions([update(3), ['BulkAddRecord', 'EngineTrigger', [null], {}]])
      expect(await by()).toBe('auto')
    })
  }, 60_000)

  test('an undo runs a trigger with recalcDeps over a restored row, but not over a cell it also updates', async () => {
    await createTable(env, docId, 'EngineUndo', [{ id: 'Qty', fields: { type: 'Int' } }])
    await addRecords(env, docId, 'EngineUndo', [{ Qty: 1 }, { Qty: 2 }])
    await apply([
      {
        op: 'add_column',
        tableId: 'EngineUndo',
        column: {
          colId: 'By',
          type: 'Text',
          formula: '"auto"',
          isFormula: false,
          recalcDeps: ['Qty']
        }
      }
    ])
    const by = async () => (await records(env, docId, 'EngineUndo')).map((r) => r.fields.By)
    const give = { By: ['given', ''] }
    await withDoc(env, docId, async (doc) => {
      await doc.applyUserActions([['BulkUpdateRecord', 'EngineUndo', [1, 2], give]])
      const asTheyAre: UserAction = [
        'ApplyDocActions',
        [['BulkUpdateRecord', 'EngineUndo', [1, 2], give]]
      ]
      const removal: UserAction = ['BulkRemoveRecord', 'EngineUndo', [1, 2]]
      for (const [actions, restored] of [
        [
          [asTheyAre, removal],
          ['given', '']
        ],
        [[removal], ['auto', 'auto']]
      ] as const) {
        const { actionNum, actionHash } = await doc.applyUserActions([...actions])
        await doc.applyUserActionsById([actionNum], [actionHash as string], true)
        expect(await by()).toEqual([...restored])
      }
    })
  }, 60_000)

  test('an empty Any formula column is typed by the first action that writes a value; an Any data column never is', async () => {
    await withDoc(env, docId, async (doc) => {
      await doc.applyUserActions([
        ['AddTable', 'EngineGuess', [{ id: 'Data', type: 'Any' }]],
        ['AddColumn', 'EngineGuess', 'Split', { type: 'Any' }],
        ['AddColumn', 'EngineGuess', 'Whole', { type: 'Any' }],
        ['AddColumn', 'EngineGuess', 'BlankFirst', { type: 'Any' }]
      ])
      const meta = async () => {
        const columns = Object.entries(await columnMeta('EngineGuess'))
        return columns.map(([id, { type, isFormula }]) => [id, type, isFormula])
      }
      expect(await meta()).toEqual([
        ['Data', 'Any', false],
        ['Split', 'Any', true],
        ['Whole', 'Any', true],
        ['BlankFirst', 'Any', true]
      ])
      const add = (columns: Record<string, unknown[]>, rows: null[] = [null]): UserAction => [
        'BulkAddRecord',
        'EngineGuess',
        rows,
        columns
      ]
      await doc.applyUserActions([
        add({ Data: ['1001'], Split: ['1001'], BlankFirst: [''] }),
        add({ Data: ['N/A'], Split: ['N/A'], BlankFirst: ['N/A'] }),
        add({ Whole: ['1001', 'N/A'] }, [null, null])
      ])
      expect(await meta()).toEqual([
        ['Data', 'Any', false],
        ['Split', 'Numeric', false],
        ['Whole', 'Text', false],
        ['BlankFirst', 'Text', false]
      ])
    })
  }, 60_000)

  test('a source column id held by one of its summary tables is stored with a 2; renaming a table to its own id does nothing', async () => {
    await createTable(env, docId, 'EngineSummary', textColumns('Name', 'Team'))
    await apply([
      {
        op: 'create_page',
        name: 'EngineSummary',
        widgets: [{ tableId: 'EngineSummary', groupBy: ['Team'] }]
      }
    ])
    await withDoc(env, docId, async (doc) => {
      const { retValues } = await doc.applyUserActions([
        ['AddColumn', 'EngineSummary', 'Count', { type: 'Int' }],
        ['RenameColumn', 'EngineSummary', 'Name', 'group']
      ])
      expect(retValues).toEqual([expect.objectContaining({ colId: 'Count2' }), 'group2'])
      const same = await doc.applyUserActions([['RenameTable', 'EngineSummary', 'EngineSummary']])
      expect([same.retValues, same.isModification]).toEqual([['EngineSummary'], false])

      const reverse = await doc.applyUserActions([
        ['AddTable', 'EngineRef', [{ id: 'To', type: 'Ref:EngineSummary' }]],
        ['AddReverseColumn', 'EngineRef', 'To'],
        ['RenameColumn', 'EngineSummary', 'EngineRef', 'team']
      ])
      expect(reverse.retValues[2]).toBe('team2')
    })
  }, 60_000)
})

describe('a text Grist cannot read as the column’s type is refused, and the spec rolled back', () => {
  const columns = ['Numeric', 'Int', 'Bool', 'Date', 'DateTime:Europe/London', 'Text', 'Choice']
  const colOf = (type: string) => type.split(':')[0] as string
  const whole = async (tableId: string) => await records(env, docId, tableId)

  beforeAll(async () => {
    await createTable(env, docId, 'Typed', [
      { id: 'K', fields: { type: 'Text' } },
      ...columns.map((type) => ({ id: colOf(type), fields: { type } }))
    ])
    await addRecords(env, docId, 'Typed', [{ K: 'a' }, { K: 'b' }])
  }, 60_000)

  const routes = (fields: Record<string, string>): Operations => [
    { op: 'add_records', tableId: 'Typed', records: [{ K: 'c' }, { K: 'd', ...fields }] },
    { op: 'update_records', tableId: 'Typed', updates: [{ id: 2, fields }] },
    { op: 'upsert_records', tableId: 'Typed', records: [{ require: { K: 'a' }, fields }] },
    { op: 'upsert_records', tableId: 'Typed', records: [{ require: { K: 'new' }, fields }] },
    { op: 'update_where', tableId: 'Typed', where: { K: 'b' }, set: fields }
  ]

  test.each([
    ['Numeric', ['1,5', '£5', '12abc']],
    ['Int', ['3000000000', '12abc']],
    ['Date', ['N/A', 'today', '31/01/2026', '2026-W05']],
    ['DateTime', ['N/A', '31/01/2026']]
  ])(
    '%s',
    async (colId, texts) => {
      const before = await whole('Typed')
      for (const [i, text] of texts.entries()) {
        // Every route for the first text of the type; the others go through one, in turn.
        const all = routes({ [colId]: text })
        for (const op of i === 0 ? all : [all[i] as Operations[number]]) {
          const result = await apply([
            { op: 'update_records', tableId: 'Typed', updates: [{ id: 1, fields: { K: 'z' } }] },
            { op: 'update_records', tableId: 'Typed', updates: [{ id: 1, fields: { K: 'a' } }] },
            op
          ])
          expect(result).toMatchObject({ success: false, failedOpIndex: 2 })
          expect(result.reverted?.reverted).toBe(true)
          const type = colId === 'DateTime' ? 'DateTime:Europe/London' : colId
          expect(result.message).toStartWith(
            `Operation 2 (${op.op}) failed: Column "Typed.${colId}" has type ${type}, and Grist could not read "${text}" as one: it stored it as text in row `
          )
          expect(result.message).toMatch(
            /as text in row \d+\. Fix: send a value of the column's type, like [^,]+, or null for an empty cell; or first make the column Text, with modify_column\./
          )
          expect(await whole('Typed')).toEqual(before)
        }
      }
    },
    90_000
  )

  test.each([
    [
      'DateTime',
      '"2026-01-31T09:30:00Z"',
      ['31 Jan 2026 25:00', '31 Jan 2026 9:75', '2026-1-31 25:00']
    ],
    ['Numeric', '1.5', ['1e400']]
  ])(
    'a text for which Grist empties the cell: %s',
    async (colId, given, texts) => {
      const held: Operations[number] = {
        op: 'update_where',
        tableId: 'Typed',
        where: { K: ['a', 'b'] },
        set: { [colId]: JSON.parse(given) }
      }
      const before = await whole('Typed')
      const type = colId === 'DateTime' ? 'DateTime:Europe/London' : colId
      for (const text of texts) {
        for (const op of routes({ [colId]: text })) {
          const result = await apply([held, op])
          expect(result).toMatchObject({ success: false, failedOpIndex: 1 })
          expect(result.message).toMatch(/it left the cell of row \d+ empty\. Fix:/)
          expect(result.message).toContain(
            `Column "Typed.${colId}" has type ${type}, and Grist could not read "${text}" as one: it left`
          )
          expect(result.message).toContain(
            `Fix: send a value of the column's type, like ${given}, or null for an empty cell`
          )
          expect(await whole('Typed')).toEqual(before)
        }
      }
      for (const value of [null, '']) {
        const emptied = await apply([
          held,
          {
            op: 'update_where',
            tableId: 'Typed',
            where: { K: 'a' },
            set: { [colId]: value }
          }
        ])
        expect(emptied.success).toBe(true)
        expect((await whole('Typed'))[0]?.fields[colId]).toBeNull()
      }
      const cleared = { [colId]: null }
      await apply([
        { op: 'update_where', tableId: 'Typed', where: { K: ['a', 'b'] }, set: cleared }
      ])
    },
    90_000
  )

  test('" yes " in a Bool is refused before the write; a text on several rows is counted', async () => {
    const bool = await apply(routes({ Bool: ' yes ' }).slice(0, 1) as Operations)
    expect(bool).toMatchObject({ success: false, partial: false })
    const many = await apply([
      { op: 'update_where', tableId: 'Typed', where: { K: ['a', 'b'] }, set: { Date: 'soon' } }
    ])
    expect(many.message).toContain(
      '"soon" as one: it stored it as text in row 1 (and 1 more like it).'
    )
  }, 60_000)

  test('a text Grist reads is stored as the typed value, and any text in a Text or Choice column stays', async () => {
    const result = await apply([
      {
        op: 'add_records',
        tableId: 'Typed',
        records: [
          {
            K: 'read',
            Numeric: '$5',
            Int: '1,234',
            Bool: 'YES',
            Date: '31 Jan 2026',
            DateTime: '2026-01-31 09:30',
            Text: 'N/A',
            Choice: '31/01/2026'
          },
          {
            K: 'pct',
            Numeric: '5%',
            Int: '',
            Bool: '',
            Date: '2026-01-31',
            DateTime: '',
            Text: '',
            Choice: ''
          }
        ]
      }
    ])
    expect(result.success).toBe(true)
    const [read, percent] = (await whole('Typed')).slice(-2).map((r) => r.fields)
    expect(read).toMatchObject({
      Numeric: 5,
      Int: 1234,
      Bool: true,
      Date: 1769817600,
      DateTime: 1769851800,
      Text: 'N/A',
      Choice: '31/01/2026'
    })
    expect(percent).toMatchObject({
      Numeric: 0.05,
      Int: null,
      Bool: false,
      Date: 1769817600,
      DateTime: null
    })
  }, 60_000)

  test('a column Grist types itself, by a first value or as its formula is dropped, refuses a later text it cannot read', async () => {
    const add = (...values: string[]): Operations[number] => ({
      op: 'add_records',
      tableId: 'Guessed',
      records: values.map((V) => ({ K: 'k', V }))
    })
    const dates = Array.from({ length: 19 }, (_, i) => `2026-01-${10 + i}`)
    const upsert = (V: string, K: string) => ({ require: { K }, fields: { V } })
    const cases: Array<[string, string, string, Operations, number]> = [
      ['two operations', '', '"N/A"', [add('1001'), add('N/A')], 1],
      ['nineteen dates, then a word', '', '"unknown"', [add(...dates), add('unknown')], 1],
      [
        'one upsert that adds and updates',
        '',
        '"N/A"',
        [
          {
            op: 'upsert_records',
            tableId: 'Guessed',
            records: [upsert('1001', 'new'), upsert('N/A', 'old')]
          }
        ],
        0
      ],
      [
        'a formula column turned into data',
        '1.5',
        '"N/A"',
        [
          { op: 'modify_column', tableId: 'Guessed', colId: 'V', changes: { isFormula: false } },
          add('N/A')
        ],
        1
      ]
    ]
    for (const [name, formula, text, operations, failedOpIndex] of cases) {
      await withDoc(env, docId, (doc) =>
        doc.applyUserActions([
          [
            'AddTable',
            'Guessed',
            [
              { id: 'K', type: 'Text', isFormula: false },
              { id: 'V', type: 'Any', isFormula: true, formula }
            ]
          ],
          ['BulkAddRecord', 'Guessed', [null], { K: ['old'] }]
        ])
      )
      const before = await whole('Guessed')
      const result = await apply(operations)
      expect([name, result.success, result.failedOpIndex]).toEqual([name, false, failedOpIndex])
      expect(result.message).toContain(text)
      expect(await whole('Guessed')).toEqual(before)
      await withDoc(env, docId, (doc) => doc.applyUserActions([['RemoveTable', 'Guessed']]))
    }
  }, 90_000)

  test('a text or empty cell the spec did not give is not refused: a formula’s, one the cell already held, a trigger’s', async () => {
    await createTable(env, docId, 'Mixed', [
      { id: 'N', fields: { type: 'Numeric' } },
      {
        id: 'Out',
        fields: { type: 'Numeric', isFormula: true, formula: '"none" if not $N else $N' }
      },
      { id: 'Flag', fields: { type: 'Numeric', isFormula: false, formula: '"n/a"' } },
      { id: 'Self', fields: { type: 'Numeric', isFormula: false, formula: '"none"' } },
      { id: 'Blank', fields: { type: 'Numeric', isFormula: false, formula: 'None' } },
      { id: 'Same', fields: { type: 'Int', isFormula: false, formula: 'value' } }
    ])
    await addRecords(env, docId, 'Mixed', [
      { N: 1, Flag: 1, Self: 2, Blank: 2, Same: 2 },
      { N: 2, Flag: 2, Self: 2, Blank: 2, Same: 2 },
      { N: 'junk', Flag: 3, Self: 2, Blank: 2, Same: 2 }
    ])
    const cleaning = (colId: string) => ({
      op: 'modify_column' as const,
      tableId: 'Mixed',
      colId,
      changes: { recalcDeps: [colId] }
    })
    const result = await apply([
      {
        op: 'modify_column',
        tableId: 'Mixed',
        colId: 'Flag',
        changes: { recalcDeps: ['N'] }
      },
      cleaning('Self'),
      cleaning('Blank'),
      cleaning('Same'),
      {
        op: 'update_records',
        tableId: 'Mixed',
        updates: [
          { id: 1, fields: { N: 0 } },
          { id: 2, fields: { Flag: 7 } },
          { id: 3, fields: { Flag: 8, Self: '1', Blank: '1' } }
        ]
      },
      {
        op: 'upsert_records',
        tableId: 'Mixed',
        records: [{ require: { Out: '2' }, fields: { N: 0 } }]
      }
    ])
    expect(result.message).toStartWith('Committed 6 operation(s)')
    const kept = [
      [0, 'none', 'n/a', 2, 2],
      [0, 'none', 'n/a', 2, 2],
      ['junk', 'junk', 8, 'none', null]
    ]
    const cells = async () =>
      (await whole('Mixed')).map(({ fields: f }) => [f.N, f.Out, f.Flag, f.Self, f.Blank])
    expect(await cells()).toEqual(kept)
    const tooBig = await apply([
      {
        op: 'update_records',
        tableId: 'Mixed',
        updates: [{ id: 1, fields: { Same: '3000000000' } }]
      }
    ])
    expect(tooBig.message).toContain('could not read "3000000000" as one: it stored it as text')
    expect(await cells()).toEqual(kept)
  }, 60_000)

  test('a trigger column refuses a text Grist cannot read, and takes a good value whatever its formula makes of it', async () => {
    const trigger = (colId: string, type: string, formula: string, recalcDeps = ['Status']) => ({
      op: 'add_column' as const,
      tableId: 'Ticket',
      column: { colId, type, formula, isFormula: false, recalcDeps }
    })
    const held = { Closed: '2026-01-31T09:30:00Z', Price: 5, Count: 3, Checked: 1 }
    await apply([
      { op: 'add_table', tableId: 'Ticket', columns: [{ colId: 'Status', type: 'Text' }] },
      trigger('Closed', 'DateTime:Europe/London', 'NOW()'),
      trigger('Price', 'Numeric', 'None'),
      trigger('Count', 'Int', '9'),
      trigger('Checked', 'Numeric', 'value if value > 0 else "check"', ['Checked']),
      { op: 'add_records', tableId: 'Ticket', records: [{ Status: 'open', ...held }] }
    ])
    const before = await whole('Ticket')
    for (const [colId, text, outcome] of [
      ['Closed', '31 Jan 2026 25:00', 'left the cell of row'],
      ['Price', '1e400', 'left the cell of row'],
      ['Count', '3,000,000,000', 'stored it as text in row']
    ] as const) {
      const fields = { [colId]: text }
      for (const op of [
        { op: 'update_records' as const, tableId: 'Ticket', updates: [{ id: 1, fields }] },
        { op: 'add_records' as const, tableId: 'Ticket', records: [fields] }
      ]) {
        const { message } = await apply([op])
        expect(message).toContain(`Grist could not read "${text}" as one: it ${outcome}`)
        expect(await whole('Ticket')).toEqual(before)
      }
    }

    // Grist sends no change for a value the cell already holds, so the first one is the formula's.
    const fields = { Status: 'done', Price: '5', Checked: '-1' }
    const taken = await apply([
      { op: 'update_records', tableId: 'Ticket', updates: [{ id: 1, fields }] }
    ])
    expect(taken.message).toStartWith('Committed 1 operation(s)')
    const [row] = await whole('Ticket')
    expect(row?.fields).toMatchObject({ Price: null, Checked: 'check' })
  }, 60_000)

  test('a trigger column’s given text is told from its formula’s result when Grist changes the row first, and when another row runs the formula', async () => {
    const column = (colId: string, type: string, extra: object = {}) => ({
      op: 'add_column' as const,
      tableId: 'Job',
      column: { colId, type, ...extra }
    })
    const columns = [
      { colId: 'Key', type: 'Text' },
      { colId: 'Hours', type: 'Numeric' }
    ]
    const records = [
      { Key: 'a', Hours: 1, Cost: 5 },
      { Key: 'b', Hours: 2, Cost: 5 }
    ]
    await apply([
      { op: 'add_table', tableId: 'Job', columns },
      column('After', 'Ref:Job'),
      column('Total', 'Numeric', { formula: 'sum(Job.all.Hours)' }),
      column('Cost', 'Numeric', { formula: 'None', isFormula: false, recalcDeps: ['Total'] }),
      { op: 'add_records', tableId: 'Job', records }
    ])
    await withDoc(env, docId, (doc) =>
      doc.applyUserActions([
        ['AddReverseColumn', 'Job', 'After'],
        ['AddColumn', 'Job', 'Spare', {}]
      ])
    )
    const before = await whole('Job')
    const cases: [string, object][] = [
      ['1,5', { After: 1 }],
      ['1e400', { After: 1, Job: [1] }],
      ['1,5', { Spare: 0 }]
    ]
    for (const [Cost, others] of cases) {
      const updates = [{ id: 1, fields: { Cost, ...others } }]
      const { message } = await apply([{ op: 'update_records', tableId: 'Job', updates }])
      expect(message).toContain(`Grist could not read "${Cost}" as one`)
      expect(await whole('Job')).toEqual(before)
    }

    // Row 2 keeps the values it has, so Grist sends only what the formula makes of its Cost.
    const same = { Hours: 2, Cost: '5' }
    for (const op of [
      {
        op: 'update_records' as const,
        tableId: 'Job',
        updates: [
          { id: 1, fields: { Hours: 6, Cost: '5' } },
          { id: 2, fields: same }
        ]
      },
      {
        op: 'upsert_records' as const,
        tableId: 'Job',
        records: [
          { require: { Key: 'new' }, fields: { Hours: 9, Cost: '7' } },
          { require: { Key: 'b' }, fields: same }
        ]
      }
    ]) {
      const { message, undoToken } = await apply([op])
      expect(message).toStartWith('Committed 1 operation(s)')
      await runApplySpec(env, { docId, mode: 'undo', undoToken })
      expect(await whole('Job')).toEqual(before)
    }
  }, 60_000)
})

describe('what the engine stores matches the spec', () => {
  test('a value given to a trigger column of a new row is kept, whatever the row and the spec hold', async () => {
    await createTable(env, docId, 'Invoiced', [
      { id: 'K', fields: { type: 'Text' } },
      { id: 'Qty', fields: { type: 'Int' } }
    ])
    const trigger = (colId: string, formula: string, recalcDeps: string[]) => ({
      op: 'add_column' as const,
      tableId: 'Invoiced',
      column: { colId, type: 'Numeric', formula, isFormula: false, recalcDeps }
    })
    const result = await apply([
      trigger('Price', '$Qty * 9', ['Qty']),
      trigger('Double', '$Price * 2', ['Price']),
      trigger('Clean', 'round(value)', ['Clean']),
      {
        op: 'add_column',
        tableId: 'Invoiced',
        column: {
          colId: 'By',
          type: 'Text',
          formula: '"auto"',
          isFormula: false,
          recalcWhen: 'manual'
        }
      },
      {
        op: 'add_records',
        tableId: 'Invoiced',
        records: [
          { K: 'a', Qty: 1, Price: 1.5, Clean: 2.7, By: 'me' },
          { K: 'b', Qty: 2, Price: 0, Clean: 3, By: 'me' },
          { K: 'c', Qty: 3 }
        ]
      },
      {
        op: 'upsert_records',
        tableId: 'Invoiced',
        records: [
          { require: { K: 'd' }, fields: { Qty: 4, Price: 2.5 } },
          { require: { K: 'c' }, fields: { Qty: 5, Price: 3.5 } }
        ]
      },
      { op: 'update_records', tableId: 'Invoiced', updates: [{ id: 1, fields: { K: 'A' } }] }
    ])
    expect(result.message).toStartWith('Committed 7 operation(s)')
    expect(result.applied?.map((s) => s.summary)).toContain(
      'Upserted into Invoiced (1 added, 1 updated or unchanged)'
    )
    expect(
      (await records(env, docId, 'Invoiced')).map(({ fields: f }) => [
        f.K,
        f.Price,
        f.Double,
        f.Clean,
        f.By
      ])
    ).toEqual([
      ['A', 1.5, 3, 3, 'auto'],
      ['b', 0, 0, 3, 'me'],
      ['c', 3.5, 7, 0, 'auto'],
      ['d', 2.5, 5, 0, 'auto']
    ])
    const unread = await apply([
      { op: 'add_records', tableId: 'Invoiced', records: [{ K: 'e', Qty: 1, Price: '1,5' }] }
    ])
    expect(unread.message).toMatch(/Grist could not read "1,5" as one/)
    expect(await records(env, docId, 'Invoiced')).toHaveLength(4)

    const priceFormula = (formula: string) => ({
      op: 'modify_column' as const,
      tableId: 'Invoiced',
      colId: 'Price',
      changes: { formula, isFormula: false }
    })
    await apply([priceFormula('')])
    await apply([
      priceFormula('$Qty * 9'),
      { op: 'add_records', tableId: 'Invoiced', records: [{ K: 'f', Qty: 1, Price: 6.5 }] }
    ])
    expect((await records(env, docId, 'Invoiced')).at(-1)?.fields.Price).toBe(6.5)
  }, 60_000)

  test('operations on a column Grist has just typed store what they store in specs of their own', async () => {
    const stored = async (specs: Operations[]) => {
      const own = await createTestDoc(env, wsId, 'Typing')
      await withDoc(env, own, (doc) =>
        doc.applyUserActions([
          [
            'AddTable',
            'T',
            ['A', 'B', 'C'].map((id) => ({ id, type: 'Any', isFormula: true, formula: '' }))
          ]
        ])
      )
      for (const operations of specs)
        expect((await runApplySpec(env, { docId: own, operations })).success).toBe(true)
      const tables = (await withDoc(env, own, (doc) => doc.fetchTable('T')))[3]
      const meta = (await withDoc(env, own, (doc) => doc.fetchTable('_grist_Tables_column')))[3]
      const { A, B, C } = tables
      return { A, B, C, types: meta.type, options: meta.widgetOptions }
    }
    const change = (colId: string, changes: object) => ({
      op: 'modify_column' as const,
      tableId: 'T',
      colId,
      changes
    })
    const spec: Operations = [
      {
        op: 'add_records',
        tableId: 'T',
        records: [{ A: '2026-02-01', B: '$5.00', C: '31/01/2026' }]
      },
      change('A', { type: 'DateTime:America/New_York' }),
      change('B', { widgetOptions: { alignment: 'right' } }),
      { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { C: '01/02/2026' } }] }
    ]
    const together = await stored([spec])
    expect(together).toEqual(await stored(spec.map((op) => [op])))
    expect(together).toMatchObject({ A: [1769922000], C: [Date.parse('2026-02-01') / 1000] })
    expect(together.options?.at(-2)).toMatch(/currency.*alignment/)
  }, 120_000)

  test('an upsert counts every row that onMany:"all" updates', async () => {
    await createTable(env, docId, 'Repeated', textColumns('K', 'V'))
    await addRecords(env, docId, 'Repeated', [{ K: 'a' }, { K: 'a' }, { K: 'a' }, { K: 'b' }])
    const result = await apply([
      {
        op: 'upsert_records',
        tableId: 'Repeated',
        onMany: 'all',
        records: [
          { require: { K: 'a' }, fields: { V: 'x' } },
          { require: { K: 'b' }, fields: { V: 'x' } }
        ]
      }
    ])
    expect(result.applied?.[0]?.summary).toBe(
      'Upserted into Repeated (0 added, 4 updated or unchanged)'
    )
  }, 60_000)

  test('a missing row given only default values does not read as updated or already current', async () => {
    await createTable(env, docId, 'Sparse', [{ id: 'N', fields: { type: 'Int' } }])
    const result = await apply([
      { op: 'update_records', tableId: 'Sparse', updates: [{ id: 99, fields: { N: 0 } }] }
    ])
    expect(result.applied?.[0]).toMatchObject({
      modified: false,
      summary:
        'update_records Sparse: 0 cells changed, submitted values already current for all 1 row(s), or a ' +
        'row does not exist and was given only empty or default values'
    })
  }, 60_000)

  test('a table or column id that something hidden holds fails the spec, and nothing reaches its holder', async () => {
    const own = await createTestDoc(env, wsId, 'Hidden')
    await createTable(env, own, 'Intake', textColumns('Name'))
    await createTable(env, own, 'Open', textColumns('Name', 'Secret'))
    await addRecords(env, own, 'Intake', [{ Name: 'theirs' }])
    await addRecords(env, own, 'Open', [{ Name: 'x', Secret: 'theirs' }])
    const hide = (tableId: string, colIds: string): UserAction[] => [
      ['AddRecord', '_grist_ACLResources', -1, { tableId, colIds }],
      [
        'AddRecord',
        '_grist_ACLRules',
        null,
        { resource: -1, aclFormula: 'user.Access != OWNER', permissionsText: '-R' }
      ]
    ]
    await withDoc(env, own, async (doc) => {
      await doc.applyUserActions(hide('Intake', '*'))
      await doc.applyUserActions(hide('Open', 'Secret'))
    })
    const cases: Array<[string, Operations]> = [
      [
        'Intake',
        [
          { op: 'add_table', tableId: 'Intake', columns: [{ colId: 'Name', type: 'Text' }] },
          { op: 'add_records', tableId: 'Intake', records: [{ Name: 'mine' }] }
        ]
      ],
      [
        'Secret',
        [
          { op: 'add_column', tableId: 'Open', column: { colId: 'Secret', type: 'Text' } },
          {
            op: 'update_records',
            tableId: 'Open',
            updates: [{ id: 1, fields: { Secret: 'mine' } }]
          }
        ]
      ]
    ]
    for (const [id, operations] of cases) {
      const result = await asEditor(() => runApplySpec(env, { docId: own, operations }))
      expect(result).toMatchObject({ success: false, failedOpIndex: 0 })
      expect(result.message).toContain(
        `Grist stored "${id}" as "${id}2", because "${id}" is already the id of something that access rules ` +
          "hide from this API key's user, or that someone else made while this call ran. Later operations " +
          `that name "${id}" would reach that one. Fix: choose another id.`
      )
    }
    expect((await records(env, own, 'Intake')).map((r) => r.fields.Name)).toEqual(['theirs'])
    expect((await records(env, own, 'Open')).map((r) => r.fields)).toEqual([
      { Name: 'x', Secret: 'theirs' }
    ])
  }, 90_000)

  test('a label change keeps the column id, so a later op in the spec still finds it', async () => {
    await createTable(env, docId, 'Labelled', textColumns('Email'))
    const result = await apply([
      { op: 'modify_column', tableId: 'Labelled', colId: 'Email', changes: { label: 'E-mail' } },
      { op: 'add_records', tableId: 'Labelled', records: [{ Email: 'a@x.com' }] }
    ])
    expect(result.success).toBe(true)
    expect((await columnMeta('Labelled')).Email).toMatchObject({
      label: 'E-mail',
      untieColIdFromLabel: true
    })
    expect((await records(env, docId, 'Labelled')).map((r) => r.fields.Email)).toEqual(['a@x.com'])
  }, 60_000)

  test('records of mixed shapes: an omitted column takes its trigger formula or default, and rowIds come back in record order', async () => {
    await createTable(env, docId, 'Triggered', [
      { id: 'Name', fields: { type: 'Text' } },
      { id: 'Num', fields: { type: 'Numeric' } },
      { id: 'Stamp', fields: { type: 'Text', isFormula: false, formula: '"auto"' } }
    ])
    const result = await apply([
      {
        op: 'add_records',
        tableId: 'Triggered',
        records: [
          { Name: 'a', Num: 5, Stamp: 'manual' },
          { Name: 'b' },
          { Name: 'c', Num: 7, Stamp: 'typed' }
        ]
      }
    ])
    expect(result.success).toBe(true)
    const rows = await records(env, docId, 'Triggered')
    const byId = new Map(rows.map((r) => [r.id, r.fields]))
    const rowIds = result.applied?.[0]?.rowIds ?? []
    expect(rowIds.map((id) => byId.get(id)?.Name)).toEqual(['a', 'b', 'c'])
    expect(byId.get(rowIds[1] as number)).toMatchObject({ Num: 0, Stamp: 'auto' })
  }, 60_000)

  test('a formula set on a trigger-formula column keeps it a data column and its values', async () => {
    await createTable(env, docId, 'Retrigger', [
      { id: 'Stamp', fields: { type: 'Text', isFormula: false, formula: '"auto"' } }
    ])
    await addRecords(env, docId, 'Retrigger', [{ Stamp: 'manual-1' }, { Stamp: 'manual-2' }])
    const result = await apply([
      { op: 'modify_column', tableId: 'Retrigger', colId: 'Stamp', changes: { formula: '"auto2"' } }
    ])
    expect(result.success).toBe(true)
    expect(result.applied?.[0]?.summary).toMatch(/stays a data column.*Pass isFormula:true/)
    expect((await columnMeta('Retrigger')).Stamp).toMatchObject({
      isFormula: false,
      formula: '"auto2"'
    })
    expect((await records(env, docId, 'Retrigger')).map((r) => r.fields.Stamp)).toEqual([
      'manual-1',
      'manual-2'
    ])
  }, 60_000)

  test('add_column with no type is Text, so a code like "1001" stays text', async () => {
    await createTable(env, docId, 'Codes', textColumns('Name'))
    const result = await apply([
      { op: 'add_column', tableId: 'Codes', column: { colId: 'Code' } },
      { op: 'add_records', tableId: 'Codes', records: [{ Name: 'x', Code: '1001' }] }
    ])
    expect(result.success).toBe(true)
    expect((await columnMeta('Codes')).Code?.type).toBe('Text')
    expect((await records(env, docId, 'Codes'))[0]?.fields.Code).toBe('1001')
  }, 60_000)

  test('a choice list that starts with the choice "L" reads back as written, and writes back as read', async () => {
    await createTable(env, docId, 'Shirts', [
      { id: 'Sizes', fields: { type: 'ChoiceList', widgetOptions: '{"choices":["S","M","L"]}' } }
    ])
    const add = (Sizes: string[]) =>
      apply([{ op: 'add_records', tableId: 'Shirts', records: [{ Sizes }] }])
    expect((await add(['L', 'M'])).success).toBe(true)
    const [read] = (await runQuery(env, { docId, tableId: 'Shirts' })).records
    expect(read?.Sizes).toEqual(['L', 'M'])
    expect((await add(read?.Sizes as string[])).success).toBe(true)
    const stored = (await records(env, docId, 'Shirts')).map((r) => r.fields.Sizes)
    expect(stored).toEqual([
      ['L', 'L', 'M'],
      ['L', 'L', 'M']
    ])
  }, 60_000)

  test('a reference or reference list reads the same after the document is reopened; one Grist would turn into text is refused and writes nothing', async () => {
    await createTable(env, docId, 'Readers', textColumns('Name'))
    await createTable(env, docId, 'Loans', [
      { id: 'Item', fields: { type: 'Text' } },
      { id: 'Reader', fields: { type: 'Ref:Readers' } },
      { id: 'Shared', fields: { type: 'RefList:Readers' } },
      { id: 'Files', fields: { type: 'Attachments' } }
    ])
    const read = async () => (await runQuery(env, { docId, tableId: 'Loans' })).records
    const kept = [
      { Reader: 1, list: [2, 1] },
      { Reader: 0, list: [1, 1] },
      { Reader: 99, list: [99] },
      { Reader: 2 ** 31 - 1, list: [] }
    ]
    const added = await apply([
      {
        op: 'add_records',
        tableId: 'Loans',
        records: kept.map(({ Reader, list }) => ({
          Item: 'kept',
          Reader,
          Shared: list,
          Files: list
        }))
      }
    ])
    expect(added.success).toBe(true)
    const written = await read()
    expect(written.map((row) => [row.Reader, row.Shared, row.Files])).toEqual(
      kept.map(({ Reader, list }) => [Reader, list, list])
    )

    const refusedLists = [
      [0, 1],
      [1, '']
    ]
    const refused = {
      Reader: [2 ** 31, -(2 ** 31) - 1],
      Shared: refusedLists,
      Files: refusedLists
    }
    for (const [colId, values] of Object.entries(refused))
      for (const value of values) {
        const cell = { [colId]: value }
        const writes: Operations = [
          { op: 'add_records', tableId: 'Loans', records: [{ Item: 'new' }, cell] },
          { op: 'update_records', tableId: 'Loans', updates: [{ id: 1, fields: cell }] },
          { op: 'update_where', tableId: 'Loans', where: { Item: 'kept' }, set: cell },
          {
            op: 'upsert_records',
            tableId: 'Loans',
            records: [{ require: { Item: 'kept' }, fields: cell }]
          }
        ]
        for (const write of writes)
          expect(await apply([write])).toMatchObject({
            success: false,
            message: expect.stringContaining(`Column "${colId}" is a reference`)
          })
      }
    await rest(env, 'POST', `/docs/${docId}/force-reload`)
    expect(await read()).toEqual(written)
  }, 60_000)

  test('a ChoiceList stores the same list after the document is reopened; a number or boolean is refused and writes nothing; a null key finds the empty cell', async () => {
    const tableId = 'Garments'
    await createTable(env, docId, tableId, [
      { id: 'Name', fields: { type: 'Text' } },
      { id: 'Sizes', fields: { type: 'ChoiceList' } }
    ])
    const stored = async () =>
      (await runQuery(env, { docId, sql: 'SELECT id, Name, Sizes FROM Garments ORDER BY id' }))
        .records
    const records = [
      { Name: 'listed', Sizes: ['S', 5, 2 ** 31] },
      { Name: 'empty', Sizes: [] }
    ]
    expect((await apply([{ op: 'add_records', tableId, records }])).success).toBe(true)
    const listed = { id: 1, Name: 'listed', Sizes: '["S","5","2147483648"]' }
    const kept = [listed, { id: 2, Name: 'empty', Sizes: null }]
    expect(await stored()).toEqual(kept)

    for (const Sizes of [5, true, 0, false]) {
      const cell = { Sizes }
      const writes: Operations = [
        { op: 'add_records', tableId, records: [{ Name: 'new' }, cell] },
        { op: 'update_records', tableId, updates: [{ id: 1, fields: cell }] },
        { op: 'update_where', tableId, where: { Name: 'listed' }, set: cell },
        { op: 'upsert_records', tableId, records: [{ require: { Name: 'listed' }, fields: cell }] },
        { op: 'upsert_records', tableId, records: [{ require: cell, fields: { Name: 'new' } }] }
      ]
      for (const write of writes)
        expect(await apply([write])).toMatchObject({
          success: false,
          message: expect.stringContaining('Column "Sizes"')
        })
    }
    await rest(env, 'POST', `/docs/${docId}/force-reload`)
    expect(await stored()).toEqual(kept)

    const byNull = { require: { Sizes: null }, fields: { Name: 'found' } }
    expect((await apply([{ op: 'upsert_records', tableId, records: [byNull] }])).success).toBe(true)
    expect(await stored()).toEqual([listed, { id: 2, Name: 'found', Sizes: null }])
  }, 60_000)

  test('two writes to one row apply in spec order, and an upsert may repeat a key', async () => {
    await createTable(env, docId, 'Ordered', textColumns('Name', 'Note'))
    const [rowId, otherId] = await addRecords(env, docId, 'Ordered', [
      { Name: 'orig', Note: 'Open' },
      { Name: 'other', Note: 'Open' }
    ])
    const id = rowId as number
    const result = await apply([
      {
        op: 'update_records',
        tableId: 'Ordered',
        updates: [
          { id, fields: { Note: 'Open', Name: 'first' } },
          { id, fields: { Name: 'last' } }
        ]
      },
      {
        op: 'update_records',
        tableId: 'Ordered',
        updates: [
          { id, fields: { Note: 'Closed' } },
          { id: otherId as number, fields: { Note: 'Closed' } },
          { id, fields: { Note: 'Open' } }
        ]
      },
      {
        op: 'upsert_records',
        tableId: 'Ordered',
        records: [
          { require: { Name: 'key' }, fields: { Note: 'first' } },
          { require: { Name: 'key' }, fields: { Note: 'last' } }
        ]
      }
    ])
    expect(result.success).toBe(true)
    const rows = await records(env, docId, 'Ordered')
    expect(rows.map((r) => [r.fields.Name, r.fields.Note])).toEqual([
      ['last', 'Open'],
      ['other', 'Closed'],
      ['key', 'last']
    ])
  }, 60_000)

  test('a repeated row in one update_records leaves the values other rows give a trigger column', async () => {
    await createTable(env, docId, 'Signed', [{ id: 'Qty', fields: { type: 'Int' } }])
    await addRecords(env, docId, 'Signed', [{ Qty: 1 }, { Qty: 1 }])
    const by = (colId: string, trigger: { recalcWhen: 'manual' } | { recalcDeps: string[] }) => ({
      op: 'add_column' as const,
      tableId: 'Signed',
      column: { colId, type: 'Text', formula: '"auto"', isFormula: false, ...trigger }
    })
    const result = await apply([
      by('ByHand', { recalcWhen: 'manual' }),
      by('ByQty', { recalcDeps: ['Qty'] }),
      {
        op: 'update_records',
        tableId: 'Signed',
        updates: [
          { id: 1, fields: { Qty: 2, ByHand: 'one', ByQty: 'one' } },
          { id: 2, fields: { Qty: 2, ByHand: 'two', ByQty: 'two' } },
          { id: 1, fields: { Qty: 3, ByHand: 'three', ByQty: 'three' } }
        ]
      }
    ])
    expect(result.success).toBe(true)
    expect(
      (await records(env, docId, 'Signed')).map((r) => [
        r.fields.Qty,
        r.fields.ByHand,
        r.fields.ByQty
      ])
    ).toEqual([
      [3, 'three', 'three'],
      [2, 'two', 'two']
    ])
  }, 60_000)

  test('a value given to a trigger column is kept whatever the spec writes after it', async () => {
    await createTable(env, docId, 'Stamped', [
      { id: 'K', fields: { type: 'Text' } },
      { id: 'Qty', fields: { type: 'Int' } }
    ])
    await addRecords(env, docId, 'Stamped', [
      { K: '7', Qty: 1 },
      { K: '8', Qty: 1 }
    ])
    const by = (colId: string, trigger: { recalcWhen: 'manual' } | { recalcDeps: string[] }) => ({
      op: 'add_column' as const,
      tableId: 'Stamped',
      column: { colId, type: 'Text', formula: '"auto"', isFormula: false, ...trigger }
    })
    const given = (Qty: number, text: string) => ({ Qty, ByHand: text, ByQty: text })
    const elsewhere = { op: 'add_records' as const, tableId: 'Signed', records: [{ Qty: 1 }] }
    const stamped = async () =>
      (await records(env, docId, 'Stamped')).map(({ fields: f }) => [f.K, f.ByHand, f.ByQty])

    const upserted = await apply([
      by('ByHand', { recalcWhen: 'manual' }),
      by('ByQty', { recalcDeps: ['Qty'] }),
      {
        op: 'upsert_records',
        tableId: 'Stamped',
        records: [
          { require: { K: 8 }, fields: given(2, 'x') },
          { require: { K: '7' }, fields: given(2, 'me') },
          { require: { K: '8' }, fields: given(3, 'y') }
        ]
      },
      elsewhere
    ])
    expect(upserted.message).toStartWith('Committed 4 operation(s)')
    expect(await stamped()).toEqual([
      ['7', 'me', 'me'],
      ['8', 'y', 'y']
    ])

    await apply([
      {
        op: 'update_records',
        tableId: 'Stamped',
        updates: [
          { id: 1, fields: given(4, 'one') },
          { id: 2, fields: { K: 'eight', ...given(4, 'two') } }
        ]
      },
      elsewhere
    ])
    expect(await stamped()).toEqual([
      ['7', 'one', 'one'],
      ['eight', 'two', 'two']
    ])
  }, 60_000)

  test('add_records lists the new row ids up to 1,000 records and gives ranges above', async () => {
    await createTable(env, docId, 'Loaded', [
      { id: 'N', fields: { type: 'Int' } },
      { id: 'Note', fields: { type: 'Text' } }
    ])
    const load = async (rows: Array<Record<string, string | number>>) => {
      const result = await apply([{ op: 'add_records', tableId: 'Loaded', records: rows }])
      const { rowIds, rowIdRanges } = result.applied?.[0] ?? {}
      return { rowIds, rowIdRanges }
    }
    const numbered = (count: number, from: number) =>
      Array.from({ length: count }, (_, i) => ({ N: from + i }))

    expect(await load(numbered(2, 0))).toEqual({ rowIds: [1, 2], rowIdRanges: undefined })
    expect((await load(numbered(1000, 2))).rowIds).toHaveLength(1000)
    expect(await load(numbered(1001, 1002))).toEqual({
      rowIds: undefined,
      rowIdRanges: [[1003, 2003]]
    })

    const { rowIds, rowIdRanges } = await load(
      numbered(1200, 2003).map((r, i) => (i % 3 === 0 ? { ...r, Note: 'x' } : r))
    )
    expect(rowIds).toBeUndefined()
    const expanded = (rowIdRanges ?? []).flatMap(([first, last]) =>
      Array.from(
        { length: (last as number) - (first as number) + 1 },
        (_, i) => (first as number) + i
      )
    )
    const stored = new Map(
      (await records(env, docId, 'Loaded')).map((r) => [r.id, r.fields.N as number])
    )
    expect(expanded.map((id) => stored.get(id))).toEqual(numbered(1200, 2003).map((r) => r.N))
  }, 60_000)

  test('row id ranges keep the order and break at every gap', () => {
    expect(idRanges([4, 5, 6, 9, 2, 3])).toEqual([
      [4, 6],
      [9, 9],
      [2, 3]
    ])
  })

  test('an upsert key repeated in another written form: as text it applies in order, otherwise the refusal says what to do', async () => {
    await createTable(env, docId, 'Keyed', [
      { id: 'Code', fields: { type: 'Text' } },
      { id: 'Num', fields: { type: 'Numeric' } },
      { id: 'Note', fields: { type: 'Text' } }
    ])
    type Key = Record<string, string | number>
    const upsert = (first: Key, last: Key) =>
      apply([
        {
          op: 'upsert_records',
          tableId: 'Keyed',
          records: [
            { require: first, fields: { Note: 'first' } },
            { require: last, fields: { Note: 'last' } }
          ]
        }
      ])
    expect((await upsert({ Code: 1001 }, { Code: '1001' })).success).toBe(true)
    expect((await upsert({ Num: 5 }, { Num: '5' })).success).toBe(true)
    const rows = async () =>
      (await records(env, docId, 'Keyed')).map((r) => [r.fields.Code, r.fields.Num, r.fields.Note])
    const written = [
      ['1001', 0, 'last'],
      ['', 5, 'last']
    ]
    expect(await rows()).toEqual(written)

    const refused = await upsert({ Num: '7' }, { Num: '7.0' })
    expect(refused.success).toBe(false)
    expect(refused.message).toMatch(
      /same require key once Grist reads the values.*"require values must be unique".*Fix: write the key in the same form/
    )
    expect(await rows()).toEqual(written)
  }, 60_000)

  test('mixed records into a column with no type yet are refused; typed first, they load', async () => {
    const stock = await createTestDoc(env, wsId)
    const mixed: Operations = [
      {
        op: 'add_records',
        tableId: 'Table1',
        records: [{ A: '1001' }, { A: 'N/A', B: 'x' }, { A: 'AB-7' }]
      }
    ]
    const refused = await runApplySpec(env, { docId: stock, operations: mixed })
    expect(refused).toMatchObject({ success: false, partial: false, failedOpIndex: 0 })
    expect(refused.message).toMatch(/Column "Table1\.A" has no type yet.*modify_column/)

    const loaded = await runApplySpec(env, {
      docId: stock,
      operations: [
        { op: 'modify_column', tableId: 'Table1', colId: 'A', changes: { type: 'Text' } },
        ...mixed
      ]
    })
    expect(loaded.success).toBe(true)
    expect((await records(env, stock, 'Table1')).map((r) => r.fields.A)).toEqual([
      '1001',
      'N/A',
      'AB-7'
    ])

    // C is typed by the update_where, so the mixed records after it are not its first write.
    const typedByUpdate = await runApplySpec(env, {
      docId: stock,
      operations: [
        { op: 'update_where', tableId: 'Table1', where: { A: 'N/A' }, set: { C: 'c' } },
        { op: 'add_records', tableId: 'Table1', records: [{ C: '1' }, { A: 'z', C: '2' }] }
      ]
    })
    expect(typedByUpdate.success).toBe(true)
  }, 60_000)

  test('rename_table then a Ref op on a column pointing at it, in apply and validate', async () => {
    await createTable(env, docId, 'Owners', textColumns('Name'))
    await createTable(env, docId, 'Pets', [{ id: 'Owner', fields: { type: 'Ref:Owners' } }])
    const spec: ApplySpecParams['operations'] = [
      { op: 'rename_table', tableId: 'Owners', newTableId: 'Keepers' },
      { op: 'modify_column', tableId: 'Pets', colId: 'Owner', changes: { visibleCol: 'Name' } }
    ]
    const validated = await runApplySpec(env, { docId, mode: 'validate', operations: spec })
    expect(validated.validation?.structuralError ?? null).toBeNull()
    const result = await apply(spec)
    expect(result.success).toBe(true)
    const { Owner } = await columnMeta('Pets')
    expect(Owner?.type).toBe('Ref:Keepers')
    expect(Owner?.visibleCol).toBeGreaterThan(0)
  }, 90_000)

  test('a Ref to a summary table an earlier create_page made in the same spec (session schema refresh)', async () => {
    await createTable(env, docId, 'Sales', [
      { id: 'Region', fields: { type: 'Text' } },
      { id: 'Amount', fields: { type: 'Numeric' } }
    ])
    const result = await apply([
      {
        op: 'create_page',
        name: 'ByRegion',
        widgets: [{ tableId: 'Sales', widgetType: 'grid', groupBy: ['Region'] }]
      },
      {
        op: 'add_column',
        tableId: 'Sales',
        column: { colId: 'RegionTotals', type: 'Ref:Sales_summary_Region' }
      }
    ])
    expect(result.success).toBe(true)
    expect((await columnMeta('Sales')).RegionTotals?.type).toBe('Ref:Sales_summary_Region')
  }, 90_000)

  test('after a rename or removal, later ops see the summary tables and references as Grist left them', async () => {
    const doc = await createTestDoc(env, wsId)
    const run = (operations: Operations) => runApplySpec(env, { docId: doc, operations })
    await createTable(env, doc, 'Staff', textColumns('Name', 'Team'))
    await addRecords(env, doc, 'Staff', [{ Name: 'Ann', Team: 'X' }])
    await createTable(env, doc, 'Jobs', [
      { id: 'Item', fields: { type: 'Text' } },
      { id: 'Lead', fields: { type: 'Ref:Staff' } }
    ])
    const built = await run([
      { op: 'create_page', name: 'ByTeam', widgets: [{ tableId: 'Staff', groupBy: ['Team'] }] },
      { op: 'modify_column', tableId: 'Jobs', colId: 'Lead', changes: { visibleCol: 'Name' } }
    ])
    expect(built.success).toBe(true)
    const types = async () =>
      Object.fromEntries(
        Object.entries(await columnMeta('Jobs', doc)).map(([id, { type }]) => [id, type])
      )
    const before = await types()
    const refTo = (table: string): Operations[number] => ({
      op: 'add_column',
      tableId: 'Jobs',
      column: { colId: 'Group', type: `Ref:${table}` }
    })
    const cases: Array<{ first: Operations[number]; summaryBecomes?: string }> = [
      {
        first: { op: 'rename_table', tableId: 'Staff', newTableId: 'People' },
        summaryBecomes: 'People_summary_Team'
      },
      {
        first: { op: 'rename_column', tableId: 'Staff', colId: 'Team', newColId: 'Squad' },
        summaryBecomes: 'Staff_summary_Squad'
      },
      {
        first: { op: 'remove_column', tableId: 'Staff', colId: 'Team' },
        summaryBecomes: 'Staff_summary'
      },
      { first: { op: 'remove_table', tableId: 'Staff' } }
    ]
    for (const { first, summaryBecomes } of cases) {
      const refused = await run([first, refTo('Staff_summary_Team')])
      expect(refused).toMatchObject({ success: false, failedOpIndex: 1 })
      expect(refused.message).toMatch(/"Staff_summary_Team", which does not exist/)
      expect(await types()).toEqual(before)
      if (summaryBecomes === undefined) continue
      const applied = await run([
        first,
        refTo(summaryBecomes),
        { op: 'add_records', tableId: 'Jobs', records: [{ Item: first.op, Group: 1 }] }
      ])
      expect(applied.success).toBe(true)
      expect((await types()).Group).toBe(`Ref:${summaryBecomes}`)
      await runApplySpec(env, { docId: doc, mode: 'undo', undoToken: applied.undoToken })
      expect(await types()).toEqual(before)
    }

    // Grist gives a Ref to a removed table the type of the column it displayed.
    const removed = await run([
      { op: 'remove_table', tableId: 'Staff' },
      { op: 'add_records', tableId: 'Jobs', records: [{ Item: 'after', Lead: 'Cy' }] }
    ])
    expect(removed.success).toBe(true)
    expect((await types()).Lead).toBe('Text')
    expect((await records(env, doc, 'Jobs')).map((r) => r.fields.Lead)).toEqual(['Cy'])
  }, 120_000)

  test('a new column id that a summary table of the document already holds is refused before the write', async () => {
    await createTable(env, docId, 'Visits', textColumns('Name', 'Site'))
    await apply([
      { op: 'create_page', name: 'BySite', widgets: [{ tableId: 'Visits', groupBy: ['Site'] }] }
    ])
    const result = await apply([
      { op: 'add_column', tableId: 'Visits', column: { colId: 'count', type: 'Int' } },
      { op: 'add_records', tableId: 'Visits', records: [{ Name: 'x', count: 4 }] }
    ])
    expect(result).toMatchObject({ success: false, partial: false, failedOpIndex: 0 })
    expect(result.message).toMatch(/its summary table "Visits_summary_Site" has a column "count"/)
  }, 60_000)

  test('operations sharing a failed engine call are reported as a range, never as the first', async () => {
    const own = await createTestDoc(env, wsId, 'Failing')
    const run = (operations: Operations) => runApplySpec(env, { docId: own, operations })
    await createTable(env, own, 'Failing', textColumns('Name'))
    const result = await run([
      { op: 'add_records', tableId: 'Failing', records: [{ Name: 'kept out' }] },
      { op: 'update_records', tableId: 'Failing', updates: [{ id: 99999, fields: { Name: 'y' } }] }
    ])
    expect(result.success).toBe(false)
    expect(result.failedOpIndex).toBeUndefined()
    expect(result.message).toMatch(
      /^Operations 0 to 1 \(2 operations: add_records, update_records\), applied together in one engine call, failed: .*non-existent record #99999.*not which of them caused it/
    )
    expect(await records(env, own, 'Failing')).toEqual([])

    const many = await run(
      Array.from({ length: 200 }, () => ({
        op: 'update_records' as const,
        tableId: 'Failing',
        updates: [{ id: 99999, fields: { Name: 'y' } }]
      }))
    )
    expect(many.message).toMatch(/^Operations 0 to 199 \(200 operations: update_records\), applied/)
  }, 60_000)
})

describe('the summary of a page operation', () => {
  test('names a custom widget it sets or changes, with its access, and a new page name', async () => {
    const custom = await createTestDoc(env, wsId, 'CustomSummary')
    const run = async (
      operation: Extract<Operations[number], { op: 'create_page' | 'set_page' }>
    ) => (await runApplySpec(env, { docId: custom, operations: [operation] })).applied?.[0]
    const url = 'https://example.com/map'
    const made = await run({
      op: 'create_page',
      name: 'Map',
      widgets: [{ tableId: 'Table1', custom: { url } }]
    })
    expect(made?.summary).toEndWith(`. Custom widget ${url} has access "none"`)
    const set = (name: string, access?: 'full') =>
      run({
        op: 'set_page',
        viewRef: made?.resolvedViewRef as number,
        name,
        widgets: [{ tableId: 'Table1', custom: { url, access } }]
      })
    expect((await set('Map'))?.summary).toEndWith(': 0 widget(s) added, 0 changed, 0 removed')
    expect((await set('Sites', 'full'))?.summary).toEndWith(
      `: renamed to "Sites", 0 widget(s) added, 1 changed, 0 removed. Custom widget ${url} has access "full"`
    )
  }, 60_000)

  test('remove_table takes its widgets, summaries and every page left empty, and converts references', async () => {
    const removal = await createTestDoc(env, wsId, 'RemoveTable')
    const actions: UserAction[] = [
      ['AddTable', 'P', [{ id: 'Name', type: 'Text' }]],
      ['BulkAddRecord', 'P', [null, null], { Name: ['Ann', 'Bob'] }],
      [
        'AddTable',
        'O',
        [
          { id: 'R', type: 'Ref:P' },
          { id: 'L', type: 'RefList:P' }
        ]
      ],
      ['AddRecord', 'O', null, { R: 2, L: ['L', 1, 2] }],
      ['AddRecord', '_grist_Views', null, { name: 'Blank', type: 'raw_data' }]
    ]
    await rest(env, 'POST', `/docs/${removal}/apply`, actions)
    await runApplySpec(env, {
      docId: removal,
      operations: [
        { op: 'create_page', name: 'Summary', widgets: [{ tableId: 'P', groupBy: ['Name'] }] },
        { op: 'create_page', name: 'Both', widgets: [{ tableId: 'P' }, { tableId: 'O' }] },
        {
          op: 'add_column',
          tableId: 'O',
          column: { colId: 'Shown', type: 'Ref:P', visibleCol: 'Name' }
        },
        { op: 'update_records', tableId: 'O', updates: [{ id: 1, fields: { Shown: 1 } }] },
        { op: 'remove_table', tableId: 'P' }
      ]
    })
    const [tables, views, rows] = await Promise.all([
      records(env, removal, '_grist_Tables'),
      records(env, removal, '_grist_Views'),
      records(env, removal, 'O')
    ])
    expect(tables.map((t) => t.fields.tableId)).toEqual(['Table1', 'O'])
    expect(views.map((v) => v.fields.name)).toEqual(['Table1', 'O', 'Both'])
    expect(rows.map((row) => row.fields)).toEqual([{ R: 2, L: '1,2', Shown: 'Ann' }])
  }, 60_000)
})
