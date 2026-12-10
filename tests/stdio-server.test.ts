/**
 * Step-7 stdio round-trip: the REAL server (src/bin.ts) spawned under bun,
 * driven end-to-end by the SDK client over stdio against Docker Grist. This is
 * the ONE test of the MCP layer itself — every tool's behavior is covered by
 * its own suite calling the core directly.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { createServer } from '../src/index.js'
import { ensureGrist } from './preload.js'

let client: Client

beforeAll(async () => {
  const grist = await ensureGrist()
  client = new Client({ name: 'v6-stdio-test', version: '0.0.0' })
  await client.connect(
    new StdioClientTransport({
      command: 'bun',
      args: ['src/bin.ts'],
      env: {
        ...process.env,
        GRIST_URL: grist.url,
        GRIST_API_KEY: grist.apiKey
      } as Record<string, string>
    })
  )
}, 120_000)

afterAll(async () => {
  await client?.close()
}, 30_000)

describe('stdio server', () => {
  test('initialize carries the server identity and the instructions', () => {
    expect(client.getServerVersion()?.name).toBe('grist-mcp-server')
    expect(client.getServerVersion()?.title).toBe('Grist')
    expect(client.getInstructions()).toContain('grist_apply_spec')
  })

  test('serves exactly the five v6 tools, each with an output schema', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      'grist_apply_spec',
      'grist_create_document',
      'grist_get_schema',
      'grist_get_workspaces',
      'grist_query'
    ])
    for (const tool of tools) expect(tool.outputSchema?.type).toBe('object')
    const applySpec = tools.find((t) => t.name === 'grist_apply_spec')
    expect(applySpec?.description).toContain('undo')
    expect(applySpec?.inputSchema.properties).toHaveProperty('operations')
  })

  test('a real call round-trips: the report on both channels, identical', async () => {
    const result = await client.callTool({ name: 'grist_get_workspaces', arguments: {} })
    expect(result.isError).toBeFalsy()
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
    const parsed = JSON.parse(text) as { items: Array<{ name: string }>; total: number }
    expect(parsed.total).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(parsed.items)).toBe(true)
    // structuredContent is what the declared outputSchema validated server-side.
    expect(result.structuredContent).toEqual(parsed)
  }, 30_000)

  test('a tool failure comes back as isError text, not a protocol error', async () => {
    const result = await client.callTool({
      name: 'grist_get_schema',
      arguments: { docId: 'aaaaaaaaaaaaaaaaaaaaaa' }
    })
    expect(result.isError).toBe(true)
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
    expect(text).toContain('grist_get_schema failed')
  }, 30_000)

  test('a non-Error throw is reported by its text, not as "undefined"', async () => {
    // rest.ts rethrows whatever fetch threw; a mocked fetch cannot reach the
    // spawned process, so this one case drives createServer() in-process.
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await createServer().connect(serverSide)
    const local = new Client({ name: 'v6-stdio-test', version: '0.0.0' })
    await local.connect(clientSide)
    const fetchSpy = spyOn(globalThis, 'fetch').mockRejectedValue('socket hung up')
    try {
      const result = await local.callTool({ name: 'grist_get_workspaces', arguments: {} })
      expect(result.isError).toBe(true)
      expect((result.content as Array<{ text: string }>)[0]?.text).toBe(
        'grist_get_workspaces failed: socket hung up'
      )
    } finally {
      fetchSpy.mockRestore()
      await local.close()
    }
  }, 30_000)
})
