/**
 * The process shell (src/bin.ts), spawned for real and driven over stdio with
 * no Grist behind it: the protocol comes up, the identity and instructions are
 * right, tools are listed, a bad call is rejected before any network, closing
 * stdin ends the process cleanly, and a missing key is refused at the door.
 * No Docker — everything here fails before, or instead of, reaching Grist.
 */

import { describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const ENV = {
  ...process.env,
  GRIST_URL: 'http://127.0.0.1:1',
  GRIST_API_KEY: 'boot-test'
} as Record<string, string>

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'boot-test', version: '0' }
  }
})

describe('bin.ts over stdio', () => {
  test('boots, identifies itself, lists the tools, rejects a bad call', async () => {
    const client = new Client({ name: 'boot-test', version: '0.0.0' })
    await client.connect(
      new StdioClientTransport({ command: 'bun', args: ['src/bin.ts'], env: ENV })
    )
    try {
      expect(client.getServerVersion()?.name).toBe('grist-mcp-server')
      expect(client.getInstructions()).toContain('grist_apply_spec')
      // No tool deletes a document; the model must be told before it makes scratch ones.
      expect(client.getInstructions()).toContain('No tool deletes a document')
      const { tools } = await client.listTools()
      expect(tools).toHaveLength(5)

      const rejected = await client.callTool({
        name: 'grist_get_schema',
        arguments: { docId: 'not-a-doc-id' }
      })
      expect(rejected.isError).toBe(true)
      expect((rejected.content as Array<{ text: string }>)[0]?.text).toContain('docId')
    } finally {
      await client.close()
    }
  }, 30_000)

  test('exits 0 when the client closes stdin (spec: exit promptly)', async () => {
    const proc = Bun.spawn(['bun', 'src/bin.ts'], {
      env: ENV,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe'
    })
    proc.stdin.write(`${INITIALIZE}\n`)
    proc.stdin.flush()
    // Wait for the initialize response so we know the transport is up before ending stdin.
    const reader = proc.stdout.getReader()
    let seen = ''
    while (!seen.includes('"serverInfo"')) {
      const { value, done } = await reader.read()
      if (done) break
      seen += new TextDecoder().decode(value)
    }
    expect(seen).toContain('"name":"grist-mcp-server"')
    proc.stdin.end()
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stderr).text()).toContain('on stdio (http://127.0.0.1:1)')
  }, 30_000)

  test('refuses to start without an API key, naming the variable', async () => {
    // An explicit empty value: bun auto-loads the repo's .env into a child, and
    // a variable already present in the environment is what wins over the file.
    const proc = Bun.spawn(['bun', 'src/bin.ts'], {
      env: { ...ENV, GRIST_API_KEY: '' },
      stdin: 'ignore',
      stderr: 'pipe'
    })
    expect(await proc.exited).toBe(1)
    const stderr = await new Response(proc.stderr).text()
    expect(stderr).toContain('failed to start')
    expect(stderr).toContain('GRIST_API_KEY')
  }, 30_000)
})
