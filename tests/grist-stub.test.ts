/**
 * Error paths that need a Grist that MISBEHAVES: a stub HTTP server answering
 * canned statuses and bodies, with the real server driven in-process over the
 * in-memory transport. Covers the status hints the MCP layer adds, the REST
 * error path, the document tool's non-404 rethrow, the SQL lane's non-JSON
 * refusal, the typed-cell decoder's unknown-tag passthrough, and the WS lane's
 * cleanup after a clientConnect timeout — none of which a healthy Docker Grist
 * can be made to produce. No Docker.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { getEnv } from '../src/env.js'
import { createServer } from '../src/index.js'
import { WsConnection } from '../src/ws.js'

/** Per-path canned answers; a test sets what it needs. */
const NO_ORG_IN_URL = { status: 400, body: '{"error":"No organization chosen"}' }
const answers = new Map<string, { status: number; body: string; contentType?: string }>([
  ['/orgs/current', NO_ORG_IN_URL]
])
/** The stub accepts WS upgrades but never sends clientConnect; this fires when a client closes. */
let onWsClose = (): void => {}

let stub: ReturnType<typeof Bun.serve>
let client: Client
const savedEnv = { url: process.env.GRIST_URL, key: process.env.GRIST_API_KEY }

beforeAll(async () => {
  stub = Bun.serve({
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req, { data: undefined })) return
      const path = new URL(req.url).pathname.replace(/^\/api/, '')
      const hit = answers.get(path) ?? { status: 599, body: `no stub for ${path}` }
      return new Response(hit.body, {
        status: hit.status,
        headers: { 'content-type': hit.contentType ?? 'application/json' }
      })
    },
    websocket: {
      message() {
        // silent: the handshake never completes
      },
      close() {
        onWsClose()
      }
    }
  })
  process.env.GRIST_URL = `http://127.0.0.1:${stub.port}`
  process.env.GRIST_API_KEY = 'stub-key'

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createServer().connect(serverSide)
  client = new Client({ name: 'stub-test', version: '0.0.0' })
  await client.connect(clientSide)
})

afterAll(async () => {
  await client?.close()
  stub?.stop(true)
  if (savedEnv.url === undefined) delete process.env.GRIST_URL
  else process.env.GRIST_URL = savedEnv.url
  if (savedEnv.key === undefined) delete process.env.GRIST_API_KEY
  else process.env.GRIST_API_KEY = savedEnv.key
})

/** The text of a failed call; throws (not asserts — Biome) if the call did not fail. */
async function text(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await client.callTool({ name, arguments: args })
  if (!result.isError) throw new Error(`expected an isError result, got ${JSON.stringify(result)}`)
  return (result.content as Array<{ text: string }>).map((c) => c.text).join('\n')
}

const DOC = 'aaaaaaaaaaaaaaaaaaaaaa'

describe('HTTP status hints (index.ts describeError)', () => {
  test('401/403: the key is refused, and the fix names both env vars', async () => {
    answers.set('/orgs', { status: 401, body: '{"error":"invalid API key"}' })
    const t = await text('grist_get_workspaces', {})
    expect(t).toStartWith('grist_get_workspaces failed: GET /orgs → 401')
    expect(t).toContain('GRIST_API_KEY')
    expect(t).toContain('GRIST_URL')

    answers.set('/orgs', { status: 403, body: '{"error":"access denied"}' })
    expect(await text('grist_get_workspaces', {})).toContain('refused the API key')
  })

  test('404 on a records read points at the discovery tools', async () => {
    answers.set(`/docs/${DOC}/tables/T/records/list`, {
      status: 404,
      body: '{"error":"not found"}'
    })
    const t = await text('grist_query', { docId: DOC, tableId: 'T' })
    expect(t).toContain('→ 404')
    expect(t).toContain('grist_get_workspaces')
    expect(t).toContain('grist_get_schema')
  })

  test('429 says to wait; 5xx says the server failed', async () => {
    answers.set('/orgs', { status: 429, body: '{"error":"slow down"}' })
    expect(await text('grist_get_workspaces', {})).toContain('rate-limiting')

    answers.set('/orgs', { status: 503, body: 'upstream down' })
    expect(await text('grist_get_workspaces', {})).toContain('The Grist server failed')
  })

  test('an ordinary 4xx is passed through with its body, no invented advice', async () => {
    answers.set('/orgs', { status: 418, body: 'teapot' })
    const t = await text('grist_get_workspaces', {})
    expect(t).toBe('grist_get_workspaces failed: GET /orgs → 418: teapot')
  })

  test('a 200 that is not JSON says what came back and from which URL', async () => {
    answers.set('/orgs', {
      status: 200,
      body: '<!DOCTYPE html><html><title>Sign in</title></html>',
      contentType: 'text/html; charset=utf-8'
    })
    const t = await text('grist_get_workspaces', {})
    expect(t).toContain(
      `GET http://127.0.0.1:${stub.port}/api/orgs answered 200 (text/html; charset=utf-8) with a ` +
        'body that is not JSON: "<!DOCTYPE html><html><title>Sign in</title></html>"'
    )
    expect(t).toContain('check that GRIST_URL is the Grist server')
  })
})

describe('get_workspaces lists the orgs whose documents open at GRIST_URL', () => {
  const orgsOf = async () => {
    const result = await client.callTool({ name: 'grist_get_workspaces', arguments: {} })
    return (result.structuredContent as { items: Array<{ org: string }> }).items.map((w) => w.org)
  }

  test('every org with no org in the URL or the merged personal org; only the one a URL names', async () => {
    answers.set('/orgs', {
      status: 200,
      body: '[{"id":2,"name":"Personal"},{"id":3,"name":"Team"}]'
    })
    answers.set('/orgs/2/workspaces', {
      status: 200,
      body: '[{"id":10,"name":"Home","access":"owners","docs":[]}]'
    })
    answers.set('/orgs/3/workspaces', {
      status: 200,
      body: '[{"id":11,"name":"Shared","access":"editors","docs":[]}]'
    })
    expect(await orgsOf()).toEqual(['Personal', 'Team'])
    answers.set('/orgs/current', { status: 200, body: '{"id":0,"name":"Personal"}' })
    expect(await orgsOf()).toEqual(['Personal', 'Team'])
    answers.set('/orgs/current', { status: 200, body: '{"id":3,"name":"Team"}' })
    expect(await orgsOf()).toEqual(['Team'])
    answers.set('/orgs/current', NO_ORG_IN_URL)
  })

  test('an org the server does not have names the URL; any other failure is reported, not read as "no org"', async () => {
    answers.set('/orgs/current', { status: 404, body: '{"error":"organization not found"}' })
    expect(await text('grist_get_workspaces', {})).toContain(
      `GRIST_URL http://127.0.0.1:${stub.port} names no org that server has (404: {"error":"organization not found"})`
    )
    for (const status of [403, 429, 503]) {
      answers.set('/orgs/current', { status, body: '{"error":"busy"}' })
      expect(await text('grist_get_workspaces', {})).toContain(`GET /orgs/current → ${status}`)
    }
    answers.set('/orgs/current', NO_ORG_IN_URL)
  })
})

describe('tool-specific error paths', () => {
  test('create_document rethrows a non-404 (only 404 has a tool-specific reading)', async () => {
    answers.set('/workspaces/7/docs', { status: 500, body: 'boom' })
    const t = await text('grist_create_document', { name: 'x', workspaceId: 7 })
    expect(t).toContain('POST /workspaces/7/docs → 500')
    expect(t).toContain('The Grist server failed')
  })

  test('sql lane: a 400 whose body is not JSON is surfaced as-is, not read as a refusal', async () => {
    answers.set(`/docs/${DOC}/sql`, { status: 400, body: '<html>bad gateway</html>' })
    const t = await text('grist_query', { docId: DOC, sql: 'select 1' })
    expect(t).toContain('→ 400')
    expect(t).not.toContain('ONE SELECT')
  })

  test('records lane: an unknown typed-cell tag passes through verbatim', async () => {
    answers.set(`/docs/${DOC}/tables/T/records/list`, {
      status: 200,
      body: JSON.stringify({ records: [{ id: 1, fields: { X: ['Z', 'mystery'], Y: 2 } }] })
    })
    const result = await client.callTool({
      name: 'grist_query',
      arguments: { docId: DOC, tableId: 'T' }
    })
    expect(result.isError).toBeFalsy()
    const report = result.structuredContent as { records: Array<Record<string, unknown>> }
    expect(report.records[0]).toEqual({ id: 1, X: ['Z', 'mystery'], Y: 2 })
  })
})

describe('env + transport edges (pure)', () => {
  test('getEnv: only the API key has no default', () => {
    const key = process.env.GRIST_API_KEY
    delete process.env.GRIST_API_KEY
    try {
      expect(() => getEnv()).toThrow(/GRIST_API_KEY must be set/)
    } finally {
      process.env.GRIST_API_KEY = key
    }
    const url = process.env.GRIST_URL
    delete process.env.GRIST_URL
    try {
      process.env.GRIST_BASE_URL = 'https://alias.example/'
      expect(getEnv().baseUrl).toBe('https://alias.example')
      delete process.env.GRIST_BASE_URL
      expect(getEnv().baseUrl).toBe('https://docs.getgrist.com')
    } finally {
      process.env.GRIST_URL = url
    }
  })

  test('ws: a connection failure is reported as one, not as a hang', async () => {
    await expect(
      WsConnection.connect({ baseUrl: 'http://127.0.0.1:1', apiKey: 'x' })
    ).rejects.toThrow(/WS connection error/)
  }, 20_000)

  test('ws: a clientConnect timeout closes the socket and stops listening to its signal', async () => {
    const ac = new AbortController()
    const closed = new Promise<void>((resolve) => {
      onWsClose = resolve
    })
    const env = { baseUrl: `http://127.0.0.1:${stub.port}`, apiKey: 'x', signal: ac.signal }
    await expect(WsConnection.connect(env, 200)).rejects.toThrow(/clientConnect timeout/)
    // The upgrade was accepted and the server stayed silent: the failed connect must
    // close its own socket (one leaked per tool call would pile up in the stdio server)…
    await closed
    // …and drop its abort listener, so a later cancel has nothing left to touch.
    expect(() => ac.abort()).not.toThrow()
  }, 2_000)

  test('a socket closed with a code before the handshake says so and does not blame the key', async () => {
    const restarting = Bun.serve({
      port: 0,
      fetch: (req, server) => (server.upgrade(req) ? undefined : new Response('')),
      websocket: { open: (ws) => ws.close(1012, 'Service Restart'), message() {} }
    })
    const baseUrl = `http://127.0.0.1:${restarting.port}`
    // Not expect().rejects: it spins the event loop this stub shares, and the close reads as 1006.
    const refusal = await WsConnection.connect({ baseUrl, apiKey: 'x' }).catch(String)
    expect(refusal).toContain('before its handshake (close code 1012: Service Restart)')
    expect(refusal).not.toContain('GRIST_API_KEY')
    restarting.stop(true)
  })
})
