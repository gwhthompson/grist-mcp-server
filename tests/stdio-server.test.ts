/**
 * Step-7 stdio round-trip: the REAL server (src/index.ts) spawned under bun,
 * driven end-to-end by the SDK client over stdio against Docker Grist. This is
 * the ONE test of the MCP layer itself — every tool's behavior is covered by
 * its own suite calling the core directly.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ensureGrist } from './preload.js'

let client: Client

beforeAll(async () => {
  const grist = await ensureGrist()
  client = new Client({ name: 'v6-stdio-test', version: '0.0.0' })
  await client.connect(
    new StdioClientTransport({
      command: 'bun',
      args: ['src/index.ts'],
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
})

describe('stdio server', () => {
  test('serves exactly the five v6 tools', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      'grist_apply_spec',
      'grist_create_document',
      'grist_get_schema',
      'grist_get_workspaces',
      'grist_query'
    ])
    const applySpec = tools.find((t) => t.name === 'grist_apply_spec')
    expect(applySpec?.description).toContain('undo')
    expect(applySpec?.inputSchema.properties).toHaveProperty('operations')
  })

  test('a real call round-trips: get_workspaces answers with the core report', async () => {
    const result = await client.callTool({ name: 'grist_get_workspaces', arguments: {} })
    expect(result.isError).toBeFalsy()
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
    const parsed = JSON.parse(text) as { items: Array<{ name: string }>; total: number }
    expect(parsed.total).toBeGreaterThanOrEqual(0)
    expect(Array.isArray(parsed.items)).toBe(true)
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
})
