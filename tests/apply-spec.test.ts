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

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, runApplySpec } from '../src/tools/apply-spec.js'
import {
  addRecords,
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
}, 30_000)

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
    expect(result.applied?.[0]?.summary).toContain('0 rows matched')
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
    expect(result.message).toMatch(/numeric row id/i)

    // The numeric rowId form still works.
    const ok = await apply([{ op: 'add_records', tableId: 'Memberships', records: [{ Who: 1 }] }])
    expect(ok.success).toBe(true)
    const rows = await records(env, docId, 'Memberships')
    expect(rows.length).toBe(1)
    expect(rows[0]?.fields.Who).toBe(1)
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

  test('filtering a Ref column by display text THROWS instead of silently matching 0 rows', async () => {
    await createTable(env, docId, 'Assignments', [
      { id: 'Who', fields: { type: 'Ref:People', label: 'Who' } },
      { id: 'Done', fields: { type: 'Bool', label: 'Done' } }
    ])
    await addRecords(env, docId, 'Assignments', [{ Who: 1, Done: false }])

    const result = await apply([
      { op: 'update_where', tableId: 'Assignments', where: { Who: 'Alice' }, set: { Done: true } }
    ])
    expect(result.success).toBe(false)
    expect(result.message).toMatch(/numeric row id/i)
    // The real row is untouched (the throw precedes any write).
    expect((await records(env, docId, 'Assignments'))[0]?.fields.Done).toBe(false)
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
    expect(validated.validation?.structuralError).toMatch(/operation 0 \(add_table\)/)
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
    expect(validated.validation?.structuralError).toMatch(/operation 1 \(rename_table\)/)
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
    expect(r.message).toContain('stock empty Table1 was removed')
    expect(await tableIds(fresh)).toEqual(['Real'])

    const undone = await runApplySpec(env, { docId: fresh, mode: 'undo', undoToken: r.undoToken })
    expect(undone.success).toBe(true)
    expect(await tableIds(fresh)).toEqual(['Table1'])
  }, 60_000)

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
