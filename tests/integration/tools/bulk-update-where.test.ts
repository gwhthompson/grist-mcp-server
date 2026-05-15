/**
 * Integration tests for grist_bulk_update_where — the server-side write
 * composition primitive. Verifies filter → update chain compression against
 * live Grist v1.7.13.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  cleanupTestContext,
  createTestDocument,
  createTestWorkspace,
  getFirstOrg,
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

    await ctx.client.callTool({
      name: 'grist_manage_schema',
      arguments: {
        docId: testDocId,
        operations: [
          {
            action: 'create_table',
            name: 'Invoices',
            columns: [
              { colId: 'Customer', type: 'Text' },
              { colId: 'Amount', type: 'Numeric' },
              { colId: 'Status', type: 'Text' },
              { colId: 'Flagged', type: 'Bool' }
            ]
          }
        ],
        response_format: 'json'
      }
    })

    await ctx.client.callTool({
      name: 'grist_manage_records',
      arguments: {
        docId: testDocId,
        operations: [
          {
            action: 'add',
            tableId: 'Invoices',
            records: [
              { Customer: 'Alice', Amount: 100, Status: 'Overdue', Flagged: false },
              { Customer: 'Bob', Amount: 200, Status: 'Paid', Flagged: false },
              { Customer: 'Carol', Amount: 300, Status: 'Overdue', Flagged: false },
              { Customer: 'Dave', Amount: 400, Status: 'Pending', Flagged: false }
            ]
          }
        ],
        response_format: 'json'
      }
    })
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
    const check = await ctx.client.callTool({
      name: 'grist_get_records',
      arguments: { docId: testDocId ?? '', tableId: 'Invoices', response_format: 'json' }
    })
    const records = JSON.parse((check.content as Array<{ text: string }>)[0]?.text ?? '').items
    for (const r of records) expect(r.Flagged).toBe(false)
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
    const check = await ctx.client.callTool({
      name: 'grist_get_records',
      arguments: { docId: testDocId ?? '', tableId: 'Invoices', response_format: 'json' }
    })
    const records = JSON.parse((check.content as Array<{ text: string }>)[0]?.text ?? '').items
    const flagged = records
      .filter((r: { Flagged: boolean }) => r.Flagged)
      .map((r: { Customer: string }) => r.Customer)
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
