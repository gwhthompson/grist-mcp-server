/**
 * MCP Integration Tests - grist_get_schema
 *
 * Exercises the full stack: MCP → tool → WebSocket fetchPythonCode +
 * REST column metadata → synthesized .pyi stubs.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DocId } from '../../../src/types/advanced.js'
import {
  cleanupTestContext,
  createTestDocument,
  createTestTable,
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

    // Create tables with a variety of column types (via REST) so the synthesis
    // output has something interesting to assert against. Contacts is created
    // first so Orders.Contact can reference it.
    await createTestTable(client, testDocId as DocId, 'Contacts', [
      { id: 'Name', fields: { type: 'Text', label: 'Name' } },
      { id: 'Email', fields: { type: 'Text', label: 'Email' } },
      { id: 'Age', fields: { type: 'Int', label: 'Age' } },
      {
        id: 'Status',
        fields: {
          type: 'Choice',
          label: 'Status',
          widgetOptions: JSON.stringify({ choices: ['Active', 'Inactive', 'Pending'] })
        }
      },
      { id: 'Born', fields: { type: 'Date', label: 'Born' } }
    ])
    await createTestTable(client, testDocId as DocId, 'Orders', [
      { id: 'Total', fields: { type: 'Numeric', label: 'Total' } },
      { id: 'Contact', fields: { type: 'Ref:Contacts', label: 'Contact' } },
      {
        id: 'Tags',
        fields: {
          type: 'ChoiceList',
          label: 'Tags',
          widgetOptions: JSON.stringify({ choices: ['urgent', 'shipped', 'returned'] })
        }
      }
    ])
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
    expect(parsed.stubs).toContain("Tags: tuple[Literal['urgent', 'shipped', 'returned'], ...]")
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
