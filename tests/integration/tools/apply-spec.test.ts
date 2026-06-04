/**
 * Integration tests for grist_apply_spec — the heterogeneous-shape blanking regression.
 *
 * Both upsert_records and update_records once built a single unioned Bulk(AddOr)UpdateRecord,
 * which injects null into columns a row never named and SILENTLY BLANKS real data (verified
 * live 2026-06-02: Alice.Age 99→null). The fix groups by value-key signature so every emitted
 * action is homogeneous. These tests assert the unspecified column survives, against live Grist.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DocId, TableId } from '../../../src/types/advanced.js'
import {
  addTestRecords,
  cleanupTestContext,
  createTestDocument,
  createTestTable,
  createTestWorkspace,
  getFirstOrg,
  getTableRecords,
  type TestContext
} from '../../helpers/grist-api.js'
import { createMCPTestClient, type MCPTestContext } from '../../helpers/mcp-test-client.js'

describe('grist_apply_spec — heterogeneous-shape blanking', () => {
  let ctx: MCPTestContext
  let testDocId: string | null = null
  let testWorkspaceId: number | null = null
  const apiContext: Partial<TestContext> = {}

  const people = [
    { id: 'Email', fields: { type: 'Text', label: 'Email' } },
    { id: 'Name', fields: { type: 'Text', label: 'Name' } },
    { id: 'Age', fields: { type: 'Int', label: 'Age' } },
    { id: 'City', fields: { type: 'Text', label: 'City' } }
  ]

  beforeAll(async () => {
    ctx = await createMCPTestClient()
    const client = ctx.serverInstance.context.client
    const orgId = await getFirstOrg(client)
    testWorkspaceId = await createTestWorkspace(client, orgId)
    apiContext.workspaceId = testWorkspaceId
    apiContext.client = client
    testDocId = await createTestDocument(client, testWorkspaceId)
    apiContext.docId = testDocId
  }, 60_000)

  afterAll(async () => {
    if (testDocId && testWorkspaceId) await cleanupTestContext(apiContext as TestContext)
    await ctx?.cleanup?.()
  }, 30_000)

  it('upsert_records: a heterogeneous batch does not blank the unspecified column', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'UpsertHet', people)
    await addTestRecords(client, testDocId as DocId, 'UpsertHet' as TableId, [
      { fields: { Email: 'a@x.com', Name: 'Alice', Age: 99, City: 'NYC' } }
    ])

    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: {
        docId: testDocId ?? '',
        operations: [
          {
            op: 'upsert_records',
            tableId: 'UpsertHet',
            records: [
              { require: { Email: 'a@x.com' }, fields: { Name: 'AliceUpd' } }, // update Name only
              { require: { Email: 'c@x.com' }, fields: { Age: 30 } } // add, Age only
            ]
          }
        ],
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)

    const rows = await getTableRecords(client, testDocId as DocId, 'UpsertHet' as TableId)
    const alice = rows.find((r) => r.fields.Email === 'a@x.com')
    const carol = rows.find((r) => r.fields.Email === 'c@x.com')
    expect(alice?.fields.Name).toBe('AliceUpd')
    expect(alice?.fields.Age).toBe(99) // NOT blanked to null — the regression guard
    expect(carol?.fields.Age).toBe(30)
  }, 30_000)

  it('update_records: a heterogeneous batch does not blank the unspecified column', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'UpdateHet', people)
    await addTestRecords(client, testDocId as DocId, 'UpdateHet' as TableId, [
      { fields: { Email: 'a@x.com', Name: 'Alice', Age: 99, City: 'NYC' } },
      { fields: { Email: 'b@x.com', Name: 'Bob', Age: 88, City: 'LA' } }
    ])
    const seeded = await getTableRecords(client, testDocId as DocId, 'UpdateHet' as TableId)
    const aliceId = seeded.find((r) => r.fields.Email === 'a@x.com')?.id as number
    const bobId = seeded.find((r) => r.fields.Email === 'b@x.com')?.id as number

    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: {
        docId: testDocId ?? '',
        operations: [
          {
            op: 'update_records',
            tableId: 'UpdateHet',
            updates: [
              { id: aliceId, fields: { Name: 'AliceUpd' } }, // Name only
              { id: bobId, fields: { Age: 30 } } // Age only
            ]
          }
        ],
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)

    const rows = await getTableRecords(client, testDocId as DocId, 'UpdateHet' as TableId)
    const alice = rows.find((r) => r.id === aliceId)
    const bob = rows.find((r) => r.id === bobId)
    expect(alice?.fields.Name).toBe('AliceUpd')
    expect(alice?.fields.Age).toBe(99) // NOT blanked — the regression guard
    expect(bob?.fields.Age).toBe(30)
  }, 30_000)

  it('upsert_records: a multi-match under onMany:none surfaces a structured skip count', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'UpsertSkip', people)
    await addTestRecords(client, testDocId as DocId, 'UpsertSkip' as TableId, [
      { fields: { Email: 'dup@x.com', Name: 'D1', Age: 1, City: 'X' } },
      { fields: { Email: 'dup@x.com', Name: 'D2', Age: 2, City: 'Y' } }, // duplicate key
      { fields: { Email: 'solo@x.com', Name: 'Solo', Age: 5, City: 'Z' } }
    ])

    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: {
        docId: testDocId ?? '',
        operations: [
          {
            op: 'upsert_records',
            tableId: 'UpsertSkip',
            records: [
              { require: { Email: 'dup@x.com' }, fields: { Age: 100 } }, // multi-match → skip (onMany:none default)
              { require: { Email: 'solo@x.com' }, fields: { Age: 50 } } // single → update
            ]
          }
        ],
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)
    const step = parsed.applied[0]
    expect(step.skipped).toBe(1) // the silent no-op is now a number, not invisible
    expect(step.summary).toContain('skipped')

    const rows = await getTableRecords(client, testDocId as DocId, 'UpsertSkip' as TableId)
    const dups = rows.filter((r) => r.fields.Email === 'dup@x.com')
    expect(dups.every((r) => r.fields.Age !== 100)).toBe(true) // multi-match rows untouched
    expect(rows.find((r) => r.fields.Email === 'solo@x.com')?.fields.Age).toBe(50)
  }, 30_000)

  it('update_records: a same-value update reports modified:false (no-op detection)', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'UpdateNoop', people)
    await addTestRecords(client, testDocId as DocId, 'UpdateNoop' as TableId, [
      { fields: { Email: 'n@x.com', Name: 'N', Age: 7, City: 'C' } }
    ])
    const seeded = await getTableRecords(client, testDocId as DocId, 'UpdateNoop' as TableId)
    const id = seeded.find((r) => r.fields.Email === 'n@x.com')?.id as number

    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: {
        docId: testDocId ?? '',
        operations: [
          { op: 'update_records', tableId: 'UpdateNoop', updates: [{ id, fields: { Age: 7 } }] } // same value
        ],
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].modified).toBe(false) // engine stored nothing — surfaced, not hidden
    expect(parsed.applied[0].summary).toContain('already current')
  }, 30_000)
})

/**
 * Conditional where-ops (update_where / delete_where) — these subsume the former
 * standalone grist_bulk_update_where tool, including its cheap `dryRun` preview.
 * Ported from tests/integration/tools/bulk-update-where.test.ts (now deleted) and
 * re-asserted against the apply-spec output shape: each op is an AppliedStep with a
 * `matched` count, and dryRun writes nothing. Verified live against Grist.
 */
describe('grist_apply_spec — conditional where-ops (subsumes bulk_update_where)', () => {
  let ctx: MCPTestContext
  let testDocId: string | null = null
  let testWorkspaceId: number | null = null
  const apiContext: Partial<TestContext> = {}

  beforeAll(async () => {
    ctx = await createMCPTestClient()
    const client = ctx.serverInstance.context.client
    const orgId = await getFirstOrg(client)
    testWorkspaceId = await createTestWorkspace(client, orgId)
    apiContext.workspaceId = testWorkspaceId
    apiContext.client = client
    testDocId = await createTestDocument(client, testWorkspaceId)
    apiContext.docId = testDocId

    await createTestTable(client, testDocId as DocId, 'Invoices', [
      { id: 'Customer', fields: { type: 'Text', label: 'Customer' } },
      { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } },
      { id: 'Status', fields: { type: 'Text', label: 'Status' } },
      { id: 'Flagged', fields: { type: 'Bool', label: 'Flagged' } }
    ])
    await addTestRecords(client, testDocId as DocId, 'Invoices' as TableId, [
      { fields: { Customer: 'Alice', Amount: 100, Status: 'Overdue', Flagged: false } },
      { fields: { Customer: 'Bob', Amount: 200, Status: 'Paid', Flagged: false } },
      { fields: { Customer: 'Carol', Amount: 300, Status: 'Overdue', Flagged: false } },
      { fields: { Customer: 'Dave', Amount: 400, Status: 'Pending', Flagged: false } }
    ])
  }, 60_000)

  afterAll(async () => {
    if (testDocId && testWorkspaceId) await cleanupTestContext(apiContext as TestContext)
    await ctx?.cleanup?.()
  }, 30_000)

  const callWhere = async (op: Record<string, unknown>) => {
    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: { docId: testDocId ?? '', operations: [op], response_format: 'json' }
    })
    return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
  }

  it('update_where dryRun: reports matched without writing', async () => {
    const parsed = await callWhere({
      op: 'update_where',
      tableId: 'Invoices',
      where: { Status: 'Overdue' },
      set: { Flagged: true },
      dryRun: true
    })
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].matched).toBe(2)
    expect(parsed.applied[0].summary).toContain('dry run')
    expect(parsed.message).toContain('previewed')

    const rows = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'Invoices' as TableId
    )
    for (const r of rows) expect(r.fields.Flagged).toBe(false) // nothing written
  }, 30_000)

  it('update_where: applies a single-value filter', async () => {
    const parsed = await callWhere({
      op: 'update_where',
      tableId: 'Invoices',
      where: { Status: 'Overdue' },
      set: { Flagged: true }
    })
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].matched).toBe(2)
    expect(parsed.applied[0].modified).toBe(true)

    const rows = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'Invoices' as TableId
    )
    const flagged = rows
      .filter((r) => r.fields.Flagged)
      .map((r) => r.fields.Customer as string)
      .sort()
    expect(flagged).toEqual(['Alice', 'Carol'])
  }, 30_000)

  it('update_where: accepts a list of acceptable values (Status IN [...])', async () => {
    const parsed = await callWhere({
      op: 'update_where',
      tableId: 'Invoices',
      where: { Status: ['Paid', 'Pending'] },
      set: { Status: 'Closed' }
    })
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].matched).toBe(2)
    expect(parsed.applied[0].modified).toBe(true)
  }, 30_000)

  it('update_where: zero matches is a clean no-op (matched:0)', async () => {
    const parsed = await callWhere({
      op: 'update_where',
      tableId: 'Invoices',
      where: { Status: 'NonExistent' },
      set: { Flagged: true }
    })
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].matched).toBe(0)
    expect(parsed.applied[0].summary).toContain('0 rows matched')
  }, 30_000)

  it('delete_where dryRun: reports matched without deleting', async () => {
    const before = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'Invoices' as TableId
    )
    const parsed = await callWhere({
      op: 'delete_where',
      tableId: 'Invoices',
      where: { Customer: 'Alice' },
      dryRun: true
    })
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].matched).toBe(1)
    expect(parsed.applied[0].summary).toContain('nothing deleted')

    const after = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'Invoices' as TableId
    )
    expect(after.length).toBe(before.length) // nothing removed
  }, 30_000)

  it('update_where dryRun matching 0 rows is reported as previewed, NOT a 0-match no-op', async () => {
    const parsed = await callWhere({
      op: 'update_where',
      tableId: 'Invoices',
      where: { Status: 'NonExistentStatus' },
      set: { Flagged: true },
      dryRun: true
    })
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].matched).toBe(0)
    expect(parsed.applied[0].dryRun).toBe(true)
    expect(parsed.applied[0].summary).toContain('dry run')
    // The honesty guard: a 0-match PREVIEW must read as previewed, not as a real no-op.
    expect(parsed.message).toContain('previewed')
    expect(parsed.message).not.toContain('matched 0 rows')
  }, 30_000)

  it('delete_where (committed): actually removes the matched rows', async () => {
    const client = ctx.serverInstance.context.client
    // Insert a dedicated, uniquely-keyed row so this destructive test does not couple to the
    // Status/Flagged mutations earlier tests applied to the shared Invoices table.
    await addTestRecords(client, testDocId as DocId, 'Invoices' as TableId, [
      { fields: { Customer: 'ToDelete', Amount: 1, Status: 'Purge', Flagged: false } }
    ])
    const before = await getTableRecords(client, testDocId as DocId, 'Invoices' as TableId)

    const parsed = await callWhere({
      op: 'delete_where',
      tableId: 'Invoices',
      where: { Customer: 'ToDelete' }
    })
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].matched).toBe(1)
    expect(parsed.applied[0].summary).toContain('deleted')

    const after = await getTableRecords(client, testDocId as DocId, 'Invoices' as TableId)
    expect(after.length).toBe(before.length - 1)
    expect(after.find((r) => r.fields.Customer === 'ToDelete')).toBeUndefined()
  }, 30_000)
})

/**
 * #28 — encode-side type validation (FM4), where-encoder (FM6), engine-resolved ids (FM7).
 * Every assertion is grounded in the live coercion probe (.claude/research/wire-validation-results.md):
 * a value Grist would silently store as AltText is REJECTED before /apply (nothing written), values the
 * engine legitimately coerces ("$5", "1,234") still SUCCEED, a Ref-by-display-text filter throws instead
 * of silently 0-matching, and a collision-suffixed table reports the engine-resolved id.
 */
describe('grist_apply_spec — encode validation, where-encoder, resolved ids (#28)', () => {
  let ctx: MCPTestContext
  let testDocId: string | null = null
  let testWorkspaceId: number | null = null
  const apiContext: Partial<TestContext> = {}

  beforeAll(async () => {
    ctx = await createMCPTestClient()
    const client = ctx.serverInstance.context.client
    const orgId = await getFirstOrg(client)
    testWorkspaceId = await createTestWorkspace(client, orgId)
    apiContext.workspaceId = testWorkspaceId
    apiContext.client = client
    testDocId = await createTestDocument(client, testWorkspaceId)
    apiContext.docId = testDocId

    await createTestTable(client, testDocId as DocId, 'People', [
      { id: 'Name', fields: { type: 'Text', label: 'Name' } }
    ])
    await addTestRecords(client, testDocId as DocId, 'People' as TableId, [
      { fields: { Name: 'Alice' } } // rowId 1
    ])
  }, 60_000)

  afterAll(async () => {
    if (testDocId && testWorkspaceId) await cleanupTestContext(apiContext as TestContext)
    await ctx?.cleanup?.()
  }, 30_000)

  const call = async (operations: Record<string, unknown>[]) => {
    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: { docId: testDocId ?? '', operations, response_format: 'json' }
    })
    return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
  }

  it('FM4: a digitless string into a Numeric column is REJECTED, and nothing is written', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'Bananas', [
      { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } }
    ])
    const parsed = await call([
      { op: 'add_records', tableId: 'Bananas', records: [{ Amount: 'banana' }] }
    ])
    expect(parsed.success).toBe(false)
    expect(parsed.failedOpIndex).toBe(0)
    expect(parsed.partial).toBe(false) // threw before /apply — no compensating undo needed
    expect(parsed.message).toMatch(/hidden AltText/i)

    const rows = await getTableRecords(client, testDocId as DocId, 'Bananas' as TableId)
    expect(rows.length).toBe(0) // the AltText row never reached the engine
  }, 30_000)

  it('FM4: a display string into a Ref column is REJECTED (no lookup on write)', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'Memberships', [
      { id: 'Who', fields: { type: 'Ref:People', label: 'Who' } }
    ])
    const parsed = await call([
      { op: 'add_records', tableId: 'Memberships', records: [{ Who: 'Alice' }] }
    ])
    expect(parsed.success).toBe(false)
    expect(parsed.message).toMatch(/numeric row id/i)

    // The numeric rowId form still works.
    const ok = await call([{ op: 'add_records', tableId: 'Memberships', records: [{ Who: 1 }] }])
    expect(ok.success).toBe(true)
    const rows = await getTableRecords(client, testDocId as DocId, 'Memberships' as TableId)
    expect(rows.length).toBe(1)
    expect(rows[0]?.fields.Who).toBe(1)
  }, 30_000)

  it("FM4: a typo'd column id is REJECTED, not silently dropped", async () => {
    const parsed = await call([
      { op: 'add_records', tableId: 'People', records: [{ Naem: 'Zoe' }] }
    ])
    expect(parsed.success).toBe(false)
    expect(parsed.message).toMatch(/does not exist in table "People"/)
  }, 30_000)

  it('FM4 must-not-over-reject: currency/grouping strings the engine coerces still SUCCEED', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'Coerce', [
      { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } }
    ])
    const parsed = await call([
      {
        op: 'add_records',
        tableId: 'Coerce',
        records: [{ Amount: '$5' }, { Amount: '1,234' }, { Amount: '12.5' }]
      }
    ])
    expect(parsed.success).toBe(true)
    const rows = await getTableRecords(client, testDocId as DocId, 'Coerce' as TableId)
    const amounts = rows.map((r) => r.fields.Amount).sort((a, b) => (a as number) - (b as number))
    expect(amounts).toEqual([5, 12.5, 1234]) // engine parsed each → typed numbers, not AltText
  }, 30_000)

  it('FM6: filtering a Ref column by display text THROWS instead of silently matching 0 rows', async () => {
    const client = ctx.serverInstance.context.client
    await createTestTable(client, testDocId as DocId, 'Assignments', [
      { id: 'Who', fields: { type: 'Ref:People', label: 'Who' } },
      { id: 'Done', fields: { type: 'Bool', label: 'Done' } }
    ])
    await addTestRecords(client, testDocId as DocId, 'Assignments' as TableId, [
      { fields: { Who: 1, Done: false } }
    ])
    const parsed = await call([
      { op: 'update_where', tableId: 'Assignments', where: { Who: 'Alice' }, set: { Done: true } }
    ])
    expect(parsed.success).toBe(false)
    expect(parsed.message).toMatch(/numeric row id/i)
    // The real row is untouched (the throw precedes any write).
    const rows = await getTableRecords(client, testDocId as DocId, 'Assignments' as TableId)
    expect(rows[0]?.fields.Done).toBe(false)
  }, 30_000)

  it('FM7: a name-colliding add_table reports the engine-resolved id (People → People2)', async () => {
    // People already exists (created in beforeAll); ask for it again.
    const parsed = await call([
      { op: 'add_table', tableId: 'People', columns: [{ colId: 'Name', type: 'Text' }] }
    ])
    expect(parsed.success).toBe(true)
    expect(parsed.applied[0].resolvedTableId).toBe('People2')
    expect(parsed.applied[0].summary).toMatch(/auto-renamed to avoid a name collision/)
  }, 30_000)
})
