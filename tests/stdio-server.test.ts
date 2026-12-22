/**
 * Step-7 stdio round-trip: the REAL server (src/bin.ts) spawned under bun,
 * driven end-to-end by the SDK client over stdio against Docker Grist. This is
 * the ONE test of the MCP layer itself — every tool's behavior is covered by
 * its own suite calling the core directly. It also covers a write whose client
 * cancels it, hangs up on it, or stops the process under it.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { type GristEnv, getEnv } from '../src/env.js'
import { createServer } from '../src/index.js'
import { DocHandle } from '../src/ws.js'
import { createTestDoc, createTestWorkspace, deleteWorkspace, records } from './helpers.js'
import { ensureGrist } from './preload.js'

let client: Client
let env: GristEnv
let wsId: number

beforeAll(async () => {
  const grist = await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsStdio')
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
  await deleteWorkspace(env, wsId)
}, 30_000)

/** createServer() behind an in-memory transport, for what a mock must reach. */
async function inProcessClient(): Promise<Client> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createServer().connect(serverSide)
  const local = new Client({ name: 'v6-stdio-test', version: '0.0.0' })
  await local.connect(clientSide)
  return local
}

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
    const local = await inProcessClient()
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

const tableIds = async (docId: string) =>
  (await records(env, docId, '_grist_Tables')).map((r) => r.fields.tableId)

/** A new table, then one apply per update_where step: long enough to be stopped part-way. */
const longWrite = (docId: string, steps: number) => ({
  docId,
  operations: [
    { op: 'add_table', tableId: 'Marker', columns: [{ colId: 'N', type: 'Int' }] },
    { op: 'add_records', tableId: 'Marker', records: [{ N: 0 }] },
    ...Array.from({ length: steps }, (_, n) => ({
      op: 'update_where',
      tableId: 'Marker',
      where: { N: n },
      set: { N: n + 1 }
    }))
  ]
})

const undelivered = (tool: string) =>
  `${tool}: the client stopped waiting before this report was delivered: `

/** Call a tool the test will cancel through `controller`; answers with what reached stderr instead. */
async function cancelledCall(
  call: { name: string; arguments: Record<string, unknown> },
  controller: AbortController
): Promise<string> {
  const local = await inProcessClient()
  const prefix = undelivered(call.name)
  const outcome = Promise.withResolvers<string>()
  const stderrSpy = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    const line = String(chunk)
    if (line.startsWith(prefix)) outcome.resolve(line.slice(prefix.length))
    return true
  })
  try {
    await local.callTool(call, { signal: controller.signal }).then(
      () => Promise.reject(new Error(`${call.name} answered before it was cancelled`)),
      () => undefined
    )
    return await outcome.promise
  } finally {
    stderrSpy.mockRestore()
    await local.close()
  }
}

describe('a write the client stops waiting for is rolled back', () => {
  test('cancelled through the client signal, in-process: rolled back, report on stderr', async () => {
    const docId = await createTestDoc(env, wsId, 'DocCancel')
    const controller = new AbortController()
    const realApply = DocHandle.prototype.applyUserActions
    let applies = 0
    const applySpy = spyOn(DocHandle.prototype, 'applyUserActions').mockImplementation(
      async function (this: DocHandle, actions) {
        const result = await realApply.call(this, actions)
        if (++applies === 3) {
          controller.abort()
          await Bun.sleep(50) // the cancel reaches the server before the next write
        }
        return result
      }
    )
    let outcome: string
    try {
      outcome = await cancelledCall(
        { name: 'grist_apply_spec', arguments: longWrite(docId, 5) },
        controller
      )
    } finally {
      applySpy.mockRestore()
    }
    const report = JSON.parse(outcome)
    expect(report.success).toBe(false)
    expect(report.reverted).toMatchObject({ attempted: true, reverted: true })
    expect(report.applied.map((s: { op: string }) => s.op)).toEqual([
      'add_table',
      'add_records',
      'update_where'
    ])
    // The recovery facts alone: no failedOpIndex, and nothing of a step but which operation it was.
    expect(Object.keys(report).sort()).toEqual([
      'applied',
      'docId',
      'message',
      'partial',
      'reverted',
      'success'
    ])
    expect(Object.keys(report.applied[1]).sort()).toEqual(['actionNum', 'op', 'opIndex'])
    expect(report.message).toMatch(
      /^The call stopped before operation 3 \(update_where\) finished: the client stopped waiting/
    )
    expect(await tableIds(docId)).toEqual(['Table1'])
  }, 60_000)

  test('a write tool that throws after the client has gone: the error is on stderr', async () => {
    const controller = new AbortController()
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () => {
      controller.abort()
      await Bun.sleep(50) // the cancel reaches the server before the tool fails
      throw new Error('socket hung up')
    }) as unknown as typeof fetch)
    try {
      const outcome = await cancelledCall(
        { name: 'grist_create_document', arguments: { workspaceId: wsId, name: 'NeverMade' } },
        controller
      )
      expect(outcome).toBe('grist_create_document failed: socket hung up\n')
    } finally {
      fetchSpy.mockRestore()
    }
  }, 30_000)

  test('a cancelled validate leaves nothing on stderr: it committed nothing', async () => {
    const docId = await createTestDoc(env, wsId, 'DocCancelValidate')
    const local = await inProcessClient()
    const controller = new AbortController()
    const finished = Promise.withResolvers<void>()
    const realFetch = globalThis.fetch
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (url, init) => {
      const forkDelete = init?.method === 'DELETE' && String(url).includes('~')
      if (forkDelete) controller.abort()
      const response = await realFetch(url, init)
      if (forkDelete) setTimeout(finished.resolve, 50) // the report is built after this answer
      return response
    }) as typeof fetch)
    const stderrSpy = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const { signal } = controller
      const args = { ...longWrite(docId, 1), mode: 'validate' }
      const cancelled = local.callTool({ name: 'grist_apply_spec', arguments: args }, { signal })
      await expect(cancelled).rejects.toThrow()
      await finished.promise
      expect(stderrSpy).not.toHaveBeenCalled()
    } finally {
      stderrSpy.mockRestore()
      fetchSpy.mockRestore()
      await local.close()
    }
  }, 60_000)

  const stops: Array<[string, (proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>) => void]> = [
    ['the client hangs up', (proc) => proc.stdin.end()],
    ['SIGTERM', (proc) => proc.kill('SIGTERM')]
  ]
  test.each(stops)(
    '%s mid-write: rolled back, report on stderr, exit 0',
    async (_, stop) => {
      const docId = await createTestDoc(env, wsId, 'DocHangUp')
      const proc = Bun.spawn(['bun', 'src/bin.ts'], {
        env: { ...process.env, GRIST_URL: env.baseUrl, GRIST_API_KEY: env.apiKey },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe'
      })
      const send = (message: unknown) => proc.stdin.write(`${JSON.stringify(message)}\n`)
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'v6-stdio-test', version: '0' }
        }
      })
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'grist_apply_spec', arguments: longWrite(docId, 300) }
      })
      proc.stdin.flush()
      while (!(await tableIds(docId)).includes('Marker')) await Bun.sleep(25)
      stop(proc)
      expect(await proc.exited).toBe(0)
      const stderr = await new Response(proc.stderr).text()
      expect(stderr).toContain(undelivered('grist_apply_spec'))
      expect(stderr).toMatch(/"reverted":\{"attempted":true,"reverted":true/)
      expect(await tableIds(docId)).toEqual(['Table1'])
    },
    60_000
  )
})
