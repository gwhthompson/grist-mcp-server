/**
 * Integration tests for grist_query — the typed read primitive. Verifies
 * filter (equality + IN), column selection, sort, pagination, and column-type
 * decoding against live Grist v1.7.13.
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

interface QueryResult {
  success: boolean
  records: Array<Record<string, unknown>>
  rowCount: number
  hasMore: boolean
  nextOffset: number | null
}

function parse(result: { content: unknown }): QueryResult {
  const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
  return JSON.parse(text) as QueryResult
}

describe('grist_query', () => {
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
      { id: 'Due', fields: { type: 'Date', label: 'Due' } }
    ])

    // Due as epoch seconds — grist_query must decode it back to a string, not a number.
    await addTestRecords(client, testDocId as DocId, 'Invoices' as TableId, [
      { fields: { Customer: 'Alice', Amount: 100, Status: 'Overdue', Due: 1705276800 } },
      { fields: { Customer: 'Bob', Amount: 200, Status: 'Paid', Due: 1708387200 } },
      { fields: { Customer: 'Carol', Amount: 300, Status: 'Overdue', Due: 1709985600 } },
      { fields: { Customer: 'Dave', Amount: 400, Status: 'Pending', Due: 1711526400 } }
    ])
  }, 60_000)

  afterAll(async () => {
    if (testDocId && testWorkspaceId) {
      await cleanupTestContext(apiContext as TestContext)
    }
    await ctx?.cleanup?.()
  }, 30_000)

  async function query(args: Record<string, unknown>): Promise<QueryResult> {
    const result = await ctx.client.callTool({
      name: 'grist_query',
      arguments: { docId: testDocId ?? '', tableId: 'Invoices', response_format: 'json', ...args }
    })
    return parse(result)
  }

  it('returns all rows with decoded values', async () => {
    const r = await query({})
    expect(r.success).toBe(true)
    expect(r.rowCount).toBe(4)
    const alice = r.records.find((x) => x.Customer === 'Alice')
    expect(alice).toBeDefined()
    expect(typeof alice?.id).toBe('number')
    // Date column decoded to a string (ISO), not the raw epoch number.
    expect(typeof alice?.Due).toBe('string')
  })

  it('filters by equality', async () => {
    const r = await query({ where: { Status: 'Overdue' } })
    expect(r.rowCount).toBe(2)
    expect(r.records.every((x) => x.Status === 'Overdue')).toBe(true)
  })

  it('filters by list (IN)', async () => {
    const r = await query({ where: { Status: ['Paid', 'Pending'] } })
    expect(r.rowCount).toBe(2)
    const customers = r.records.map((x) => x.Customer).sort()
    expect(customers).toEqual(['Bob', 'Dave'])
  })

  it('selects a column subset (id always included)', async () => {
    const r = await query({ columns: ['Customer', 'Amount'] })
    expect(r.rowCount).toBe(4)
    for (const rec of r.records) {
      expect(Object.keys(rec).sort()).toEqual(['Amount', 'Customer', 'id'])
    }
  })

  it('sorts descending by Amount', async () => {
    const r = await query({ sort: ['-Amount'] })
    const amounts = r.records.map((x) => x.Amount as number)
    expect(amounts).toEqual([400, 300, 200, 100])
  })

  it('paginates with limit + offset and reports hasMore/nextOffset', async () => {
    const page1 = await query({ sort: ['Amount'], limit: 2, offset: 0 })
    expect(page1.rowCount).toBe(2)
    expect(page1.records.map((x) => x.Amount)).toEqual([100, 200])
    expect(page1.hasMore).toBe(true)
    expect(page1.nextOffset).toBe(2)

    const page2 = await query({ sort: ['Amount'], limit: 2, offset: 2 })
    expect(page2.rowCount).toBe(2)
    expect(page2.records.map((x) => x.Amount)).toEqual([300, 400])
    expect(page2.hasMore).toBe(false)
    expect(page2.nextOffset).toBeNull()
  })
})
