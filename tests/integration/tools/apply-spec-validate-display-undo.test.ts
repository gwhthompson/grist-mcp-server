/**
 * Integration tests for grist_apply_spec's three previously-uncovered paths — live v1.7.13:
 *
 *   1. mode:"validate" — the advertised moat. Forks the doc (/copy), runs the same operations on the
 *      throwaway fork, breadth-scans touched tables for ['E',…] cells, depth-enriches each via the
 *      WebSocket getFormulaError to recover the REAL Python traceback, then deletes the fork. Asserts a
 *      broken formula yields validation.ok:false WITH a ZeroDivisionError traceback and NOTHING is written
 *      to the real doc; a valid formula passes; nothing is written either way.
 *   2. visibleCol display-wiring — add_column Ref:People visibleCol:Email must wire a gristHelper_Display
 *      helper column (formula $Owner.Email) + set the Owner column's visibleCol/displayCol on the real
 *      _grist_Tables_column metadata. (docs.example #1 — was untested.)
 *   3. compensating-undo rollback — a multi-op spec where op 0 COMMITS then op 1 FAILS post-commit must
 *      best-effort revert op 0 via applyUserActionsById. Asserts partial:true, reverted:true, and that
 *      op 0's table is actually gone (the real rollback path, not the FM4 throw-before-commit branch).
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
  type TestContext
} from '../../helpers/grist-api.js'
import { createMCPTestClient, type MCPTestContext } from '../../helpers/mcp-test-client.js'

// ─────────────────────────────────────────────────────────────────────────────
// mode:"validate" — fork, run, scan for formula errors, return tracebacks, discard.
// ─────────────────────────────────────────────────────────────────────────────

describe('grist_apply_spec mode:"validate" — real-engine formula validation on a throwaway fork', () => {
  let ctx: MCPTestContext
  let testDocId: string | null = null
  let testWorkspaceId: number | null = null
  const apiContext: Partial<TestContext> = {}

  async function sql<T = Record<string, unknown>>(
    query: string,
    args: unknown[] = []
  ): Promise<T[]> {
    const client = ctx.serverInstance.context.client
    const res = await client.post<{ records: Array<Record<string, unknown>> }>(
      `/docs/${testDocId}/sql`,
      { sql: query, args }
    )
    return res.records.map((r) => (r.fields as T) ?? (r as T))
  }

  const validate = async (operations: unknown[]) => {
    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: { docId: testDocId ?? '', mode: 'validate', operations, response_format: 'json' }
    })
    return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}')
  }

  const dealsColIds = async (): Promise<string[]> =>
    (
      await sql<{ colId: string }>(
        'SELECT c.colId AS colId FROM _grist_Tables_column c JOIN _grist_Tables t ON c.parentId = t.id WHERE t.tableId = ?',
        ['Deals']
      )
    ).map((c) => c.colId)

  beforeAll(async () => {
    ctx = await createMCPTestClient()
    const client = ctx.serverInstance.context.client
    const orgId = await getFirstOrg(client)
    testWorkspaceId = await createTestWorkspace(client, orgId)
    apiContext.workspaceId = testWorkspaceId
    apiContext.client = client
    testDocId = await createTestDocument(client, testWorkspaceId)
    apiContext.docId = testDocId
    // A populated table so an added formula column has cells to evaluate (and to error on).
    await createTestTable(client, testDocId as DocId, 'Deals', [
      { id: 'Revenue', fields: { type: 'Numeric', label: 'Revenue' } },
      { id: 'Cost', fields: { type: 'Numeric', label: 'Cost' } }
    ])
    await addTestRecords(client, testDocId as DocId, 'Deals' as TableId, [
      { fields: { Revenue: 100, Cost: 0 } } // Cost 0 → $Revenue/$Cost raises ZeroDivisionError
    ])
  }, 60_000)

  afterAll(async () => {
    if (testDocId && testWorkspaceId) await cleanupTestContext(apiContext as TestContext)
    await ctx?.cleanup?.()
  }, 30_000)

  it('a broken formula returns the real Python traceback and writes NOTHING to the doc', async () => {
    const parsed = await validate([
      {
        op: 'add_column',
        tableId: 'Deals',
        column: { colId: 'Margin', type: 'Numeric', formula: '$Revenue / $Cost' }
      }
    ])

    expect(parsed.success).toBe(true) // the validation RAN successfully…
    expect(parsed.mode).toBe('validate')
    expect(parsed.validation?.ok).toBe(false) // …and found the formula is broken
    expect(parsed.validation?.structuralError).toBeNull()
    expect(parsed.validation?.scannedTables).toContain('Deals')

    const errs = parsed.validation?.formulaErrors as Array<{
      tableId: string
      colId: string
      message: string
      traceback: string
    }>
    expect(errs.length).toBeGreaterThanOrEqual(1)
    const marginErr = errs.find((e) => e.colId === 'Margin')
    expect(marginErr).toBeDefined()
    expect(marginErr?.tableId).toBe('Deals')
    // The moat: a REAL Python traceback recovered over the WebSocket, not a generic string.
    expect(marginErr?.traceback).toContain('ZeroDivisionError')
    expect(parsed.message).toMatch(/Validation found issues/)

    // The real doc is untouched — the Margin column only ever existed on the discarded fork.
    expect(await dealsColIds()).not.toContain('Margin')
  }, 60_000)

  it('a valid formula passes validation and still writes nothing', async () => {
    const parsed = await validate([
      {
        op: 'add_column',
        tableId: 'Deals',
        column: { colId: 'Total', type: 'Numeric', formula: '$Revenue + $Cost' }
      }
    ])

    expect(parsed.success).toBe(true)
    expect(parsed.mode).toBe('validate')
    expect(parsed.validation?.ok).toBe(true)
    expect(parsed.validation?.structuralError).toBeNull()
    expect(parsed.validation?.formulaErrors).toEqual([])
    expect(parsed.message).toMatch(/Validation passed/)

    // Validate never writes, even on success.
    expect(await dealsColIds()).not.toContain('Total')
  }, 60_000)

  it('a structural error (column on a missing table) is reported, not thrown, and writes nothing', async () => {
    const parsed = await validate([
      {
        op: 'add_column',
        tableId: 'NoSuchTable',
        column: { colId: 'X', type: 'Text' }
      }
    ])

    expect(parsed.success).toBe(true)
    expect(parsed.mode).toBe('validate')
    expect(parsed.validation?.ok).toBe(false)
    expect(parsed.validation?.structuralError).toMatch(/operation 0/)
    expect(parsed.message).toMatch(/Validation found issues/)
  }, 60_000)
})

// ─────────────────────────────────────────────────────────────────────────────
// visibleCol display-wiring — gristHelper_Display + visibleCol/displayCol on real metadata.
// ─────────────────────────────────────────────────────────────────────────────

describe('grist_apply_spec — visibleCol wires a readable Ref display column', () => {
  let ctx: MCPTestContext
  let testDocId: string | null = null
  let testWorkspaceId: number | null = null
  const apiContext: Partial<TestContext> = {}

  async function sql<T = Record<string, unknown>>(
    query: string,
    args: unknown[] = []
  ): Promise<T[]> {
    const client = ctx.serverInstance.context.client
    const res = await client.post<{ records: Array<Record<string, unknown>> }>(
      `/docs/${testDocId}/sql`,
      { sql: query, args }
    )
    return res.records.map((r) => (r.fields as T) ?? (r as T))
  }

  const apply = async (operations: unknown[]) => {
    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: { docId: testDocId ?? '', operations, response_format: 'json' }
    })
    return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}')
  }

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

  it('add_column Ref:People visibleCol:Email wires gristHelper_Display + sets visibleCol/displayCol', async () => {
    const parsed = await apply([
      {
        op: 'add_table',
        tableId: 'People',
        columns: [
          { colId: 'Name', type: 'Text' },
          { colId: 'Email', type: 'Text' }
        ]
      },
      { op: 'add_table', tableId: 'Deals', columns: [{ colId: 'Title', type: 'Text' }] },
      {
        op: 'add_column',
        tableId: 'Deals',
        column: { colId: 'Owner', type: 'Ref:People', visibleCol: 'Email' }
      }
    ])
    expect(parsed.success).toBe(true)
    // The tool reports the wiring as an explicit applied step.
    const steps = parsed.applied as Array<{ summary?: string }>
    expect(
      steps.some((s) => /Wired readable display.*Deals\.Owner.*Email/.test(s.summary ?? ''))
    ).toBe(true)

    // Email's colRef (the target of visibleCol).
    const [email] = await sql<{ id: number }>(
      'SELECT c.id AS id FROM _grist_Tables_column c JOIN _grist_Tables t ON c.parentId = t.id WHERE t.tableId = ? AND c.colId = ?',
      ['People', 'Email']
    )
    expect(email?.id).toBeGreaterThan(0)

    // The Owner Ref column carries the wiring.
    const [owner] = await sql<{ visibleCol: number; displayCol: number; type: string }>(
      'SELECT c.visibleCol AS visibleCol, c.displayCol AS displayCol, c.type AS type FROM _grist_Tables_column c JOIN _grist_Tables t ON c.parentId = t.id WHERE t.tableId = ? AND c.colId = ?',
      ['Deals', 'Owner']
    )
    expect(owner?.type).toBe('Ref:People')
    expect(owner?.visibleCol).toBe(email?.id) // points at People.Email
    expect(owner?.displayCol).toBeGreaterThan(0) // points at the helper column

    // The helper column exists, lives on Deals, and holds the readable display formula.
    const [helper] = await sql<{ colId: string; formula: string }>(
      'SELECT colId, formula FROM _grist_Tables_column WHERE id = ?',
      [owner?.displayCol]
    )
    expect(helper?.colId).toMatch(/^gristHelper_Display/)
    expect(helper?.formula).toBe('$Owner.Email')
  }, 60_000)

  it('visibleCol naming a column absent from the referenced table is a clear error', async () => {
    const parsed = await apply([
      {
        op: 'add_column',
        tableId: 'Deals',
        column: { colId: 'Owner2', type: 'Ref:People', visibleCol: 'NoSuchColumn' }
      }
    ])
    expect(parsed.success).toBe(false)
    expect(parsed.message).toMatch(/not found in referenced table/)
  }, 45_000)
})

// ─────────────────────────────────────────────────────────────────────────────
// compensating-undo — op 0 commits, op 1 fails post-commit, op 0 is reverted.
// ─────────────────────────────────────────────────────────────────────────────

describe('grist_apply_spec — mid-spec failure best-effort reverts committed operations', () => {
  let ctx: MCPTestContext
  let testDocId: string | null = null
  let testWorkspaceId: number | null = null
  const apiContext: Partial<TestContext> = {}

  async function sql<T = Record<string, unknown>>(
    query: string,
    args: unknown[] = []
  ): Promise<T[]> {
    const client = ctx.serverInstance.context.client
    const res = await client.post<{ records: Array<Record<string, unknown>> }>(
      `/docs/${testDocId}/sql`,
      { sql: query, args }
    )
    return res.records.map((r) => (r.fields as T) ?? (r as T))
  }

  const apply = async (operations: unknown[]) => {
    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: { docId: testDocId ?? '', operations, response_format: 'json' }
    })
    return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}')
  }

  const tableIds = async (): Promise<string[]> =>
    (await sql<{ tableId: string }>('SELECT tableId FROM _grist_Tables')).map((t) => t.tableId)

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

  it('commits op 0, fails on op 1, then rolls op 0 back so its table no longer exists', async () => {
    expect(await tableIds()).not.toContain('Keepers')

    const parsed = await apply([
      // op 0 commits: a brand-new table (its own atomic /apply, with an undoable actionNum).
      { op: 'add_table', tableId: 'Keepers', columns: [{ colId: 'Name', type: 'Text' }] },
      // op 1 fails AFTER op 0 committed: a typo'd column id is rejected by encode-side validation.
      { op: 'add_records', tableId: 'Keepers', records: [{ Naem: 'oops' }] }
    ])

    expect(parsed.success).toBe(false)
    expect(parsed.failedOpIndex).toBe(1)
    expect(parsed.partial).toBe(true) // op 0 had committed — this is the real rollback path
    expect(parsed.reverted?.attempted).toBe(true)
    expect(parsed.reverted?.reverted).toBe(true)
    expect(parsed.reverted?.note).toMatch(/reverted/)
    expect(parsed.message).toMatch(/Operation 1 .* failed/)

    // The committed op 0 was rolled back: the table is gone.
    expect(await tableIds()).not.toContain('Keepers')
  }, 60_000)
})
