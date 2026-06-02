/**
 * Integration tests for grist_bulk_update_where — the server-side write
 * composition primitive. Verifies filter → update chain compression against
 * live Grist v1.7.13.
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

describe('grist_bulk_update_where', () => {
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
    if (testDocId && testWorkspaceId) {
      await cleanupTestContext(apiContext as TestContext)
    }
    await ctx?.cleanup?.()
  }, 30_000)

  it('dry-run reports matches without writing', async () => {
    const result = await ctx.client.callTool({
      name: 'grist_bulk_update_where',
      arguments: {
        docId: testDocId ?? '',
        tableId: 'Invoices',
        where: { Status: 'Overdue' },
        set: { Flagged: true },
        dryRun: true,
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)
    expect(parsed.dryRun).toBe(true)
    expect(parsed.rowsMatched).toBe(2)
    expect(parsed.rowsUpdated).toBe(0)
    expect(parsed.matchedIds).toHaveLength(2)

    // Verify nothing actually changed
    const records = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'Invoices' as TableId
    )
    for (const r of records) expect(r.fields.Flagged).toBe(false)
  }, 30_000)

  it('applies single-value filter + update', async () => {
    const result = await ctx.client.callTool({
      name: 'grist_bulk_update_where',
      arguments: {
        docId: testDocId ?? '',
        tableId: 'Invoices',
        where: { Status: 'Overdue' },
        set: { Flagged: true },
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)
    expect(parsed.rowsMatched).toBe(2)
    expect(parsed.rowsUpdated).toBe(2)
    expect(parsed.dryRun).toBe(false)

    // Verify the change persisted: exactly the Overdue rows are now flagged.
    const records = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'Invoices' as TableId
    )
    const flagged = records
      .filter((r) => r.fields.Flagged)
      .map((r) => r.fields.Customer as string)
      .sort()
    expect(flagged).toEqual(['Alice', 'Carol'])
  }, 30_000)

  it('accepts list of acceptable values (Status IN [...])', async () => {
    const result = await ctx.client.callTool({
      name: 'grist_bulk_update_where',
      arguments: {
        docId: testDocId ?? '',
        tableId: 'Invoices',
        where: { Status: ['Paid', 'Pending'] },
        set: { Status: 'Closed' },
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)
    expect(parsed.rowsMatched).toBe(2)
    expect(parsed.rowsUpdated).toBe(2)
  }, 30_000)

  it('reports zero matches without erroring', async () => {
    const result = await ctx.client.callTool({
      name: 'grist_bulk_update_where',
      arguments: {
        docId: testDocId ?? '',
        tableId: 'Invoices',
        where: { Status: 'NonExistent' },
        set: { Flagged: true },
        response_format: 'json'
      }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)
    expect(parsed.rowsMatched).toBe(0)
    expect(parsed.rowsUpdated).toBe(0)
  }, 30_000)
})
