/**
 * MCP Integration Tests - grist_get_schema
 *
 * Exercises the full stack: MCP → tool → WebSocket fetchPythonCode +
 * REST column metadata → synthesized .pyi stubs.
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

describe('grist_get_schema', () => {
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

    // Create tables with a variety of column types so the synthesis output
    // has something interesting to assert against.
    await ctx.client.callTool({
      name: 'grist_manage_schema',
      arguments: {
        docId: testDocId,
        operations: [
          {
            action: 'create_table',
            name: 'Contacts',
            columns: [
              { colId: 'Name', type: 'Text' },
              { colId: 'Email', type: 'Text' },
              { colId: 'Age', type: 'Int' },
              { colId: 'Status', type: 'Choice', choices: ['Active', 'Inactive', 'Pending'] },
              { colId: 'Born', type: 'Date' }
            ]
          },
          {
            action: 'create_table',
            name: 'Orders',
            columns: [
              { colId: 'Total', type: 'Numeric' },
              { colId: 'Contact', type: 'Ref', refTable: 'Contacts' },
              { colId: 'Tags', type: 'ChoiceList', choices: ['urgent', 'shipped', 'returned'] }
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

  it('returns both raw python and synthesized stubs', async () => {
    const result = await ctx.client.callTool({
      name: 'grist_get_schema',
      arguments: { docId: testDocId ?? '', response_format: 'json' }
    })

    const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
    const parsed = JSON.parse(text)

    expect(parsed.success).toBe(true)
    expect(parsed.docId).toBe(testDocId)
    expect(parsed.tableCount).toBeGreaterThanOrEqual(2)

    // Raw fetchPythonCode output: should contain Grist's @grist.UserTable
    // class declarations for the tables we just created.
    expect(parsed.python).toContain('@grist.UserTable')
    expect(parsed.python).toContain('class Contacts')
    expect(parsed.python).toContain('class Orders')
    expect(parsed.python).toContain('grist.Text()')
    expect(parsed.python).toContain('grist.Choice()')
    expect(parsed.python).toContain('grist.ChoiceList()')
    expect(parsed.python).toContain('grist.Date()')
    expect(parsed.python).toContain("grist.Reference('Contacts')")

    // Synthesized stubs: typed declarations with Literal[...] for Choice.
    expect(parsed.stubs).toContain('class Contacts:')
    expect(parsed.stubs).toContain('class Orders:')
    expect(parsed.stubs).toContain('Name: str')
    expect(parsed.stubs).toContain('Age: int')
    expect(parsed.stubs).toContain('Born: datetime.date')
    expect(parsed.stubs).toContain("Status: Literal['Active', 'Inactive', 'Pending']")
    expect(parsed.stubs).toContain('Contact: Contacts')
    // ChoiceList with parsed choices (single quotes match grist-core formula_prompt.py repr() output)
    expect(parsed.stubs).toContain("Tags: list[Literal['urgent', 'shipped', 'returned']]")
    // lookupRecords / lookupOne signatures
    expect(parsed.stubs).toContain('lookupOne(')
    expect(parsed.stubs).toContain('lookupRecords(')
  }, 30_000)

  it('respects the tables filter', async () => {
    const result = await ctx.client.callTool({
      name: 'grist_get_schema',
      arguments: { docId: testDocId ?? '', tables: ['Contacts'], response_format: 'json' }
    })

    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')
    expect(parsed.success).toBe(true)
    expect(parsed.tableCount).toBe(1)
    expect(parsed.stubs).toContain('class Contacts:')
    expect(parsed.stubs).not.toContain('class Orders:')
  }, 30_000)
})
