/**
 * Step-0 spike (plan risk #3): the MCP SDK's stdio transport must work under Bun
 * on both ends — server spawned with `bun`, client round-trip over stdio.
 * No Docker needed.
 */

import { describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

describe('MCP SDK stdio under Bun', () => {
  test('spawn bun server → list tools → call tool', async () => {
    const client = new Client({ name: 'v6-spike-client', version: '0.0.0' })
    const transport = new StdioClientTransport({
      command: 'bun',
      args: ['tests/v6/fixtures/mini-mcp-server.ts'],
      cwd: process.cwd()
    })

    await client.connect(transport)
    try {
      const tools = await client.listTools()
      expect(tools.tools.map((t) => t.name)).toContain('echo')

      const result = await client.callTool({ name: 'echo', arguments: { message: 'hello' } })
      const content = result.content as Array<{ type: string; text: string }>
      expect(content[0]?.text).toBe('bun says: hello')
    } finally {
      await client.close()
    }
  }, 30_000)
})
