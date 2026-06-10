/**
 * Minimal MCP stdio server — the step-0 spike proving @modelcontextprotocol/sdk's
 * StdioServerTransport works under the Bun runtime (node:stream/process.stdin compat).
 * Run with: bun tests/v6/fixtures/mini-mcp-server.ts
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const server = new McpServer({ name: 'mini-v6-spike', version: '0.0.0' })

server.registerTool(
  'echo',
  {
    description: 'Echo the input back',
    inputSchema: { message: z.string() }
  },
  async ({ message }) => ({
    content: [{ type: 'text', text: `bun says: ${message}` }]
  })
)

await server.connect(new StdioServerTransport())
