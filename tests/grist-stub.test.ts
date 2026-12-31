/**
 * Error paths that need a Grist that MISBEHAVES: a stub HTTP server answering
 * canned statuses and bodies, with the real server driven in-process over the
 * in-memory transport. Covers the status hints the MCP layer adds, the REST
 * error path, the document tool's non-404 rethrow, the SQL lane's non-JSON
 * refusal, the typed-cell decoder's unknown-tag passthrough, a redirect, a document
 * that opens at a worker, and the WS lane's cleanup after a clientConnect timeout,
 * none of which a healthy Docker Grist can be made to produce. No Docker.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { type GristEnv, getEnv } from '../src/env.js'
import { createServer } from '../src/index.js'
import { rest } from '../src/rest.js'
import { runQuery } from '../src/tools/query.js'
import { onFork } from '../src/validate.js'
import { WsConnection, withDoc, workerAddress } from '../src/ws.js'

/** Per-path canned answers; a test sets what it needs. */
const NO_ORG_IN_URL = { status: 400, body: '{"error":"No organization chosen"}' }
const answers = new Map<
  string,
  { status: number; body: string; contentType?: string; location?: string }
>([['/orgs/current', NO_ORG_IN_URL]])
/** The stub accepts WS upgrades, and is silent on them unless a test opens documents. */
let opensDocuments = false
/** Fires when a client closes its socket. */
let onWsClose = (): void => {}

let stub: ReturnType<typeof Bun.serve>
let client: Client
const savedEnv = { url: process.env.GRIST_URL, key: process.env.GRIST_API_KEY }

beforeAll(async () => {
  stub = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, server) {
      if (server.upgrade(req, { data: undefined })) return
      const path = new URL(req.url).pathname.replace(/^\/api/, '')
      const hit = answers.get(path) ?? { status: 599, body: `no stub for ${path}` }
      return new Response(hit.body, {
        status: hit.status,
        headers: {
          'content-type': hit.contentType ?? 'application/json',
          ...(hit.location === undefined ? {} : { location: hit.location })
        }
      })
    },
    websocket: {
      open(ws) {
        if (opensDocuments) ws.send(JSON.stringify({ type: 'clientConnect' }))
      },
      message(ws, frame) {
        const { reqId } = JSON.parse(String(frame)) as { reqId: number }
        ws.send(JSON.stringify({ reqId, data: { docFD: 0 } }))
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

  test('429 for the monthly limit of a site does not say to retry in a moment', async () => {
    answers.set('/orgs', {
      status: 429,
      body: '{"error":"Exceeded monthly API limit for this site","details":{}}'
    })
    const t = await text('grist_get_workspaces', {})
    expect(t).toEndWith(
      'The site has used its API calls for this calendar month (UTC), so do not retry until the limit lifts.'
    )
    expect(t).not.toContain('rate-limiting')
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

describe('a redirect is refused, because following one loses the API key or the body', () => {
  test.each([
    301, 302, 303, 307, 308
  ])('%i to another server names it, and nothing is sent there', async (status) => {
    let reached = 0
    const elsewhere = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        reached++
        return Response.json([])
      }
    })
    const target = `http://127.0.0.1:${elsewhere.port}`
    answers.set('/orgs/current', { status, body: '', location: `${target}/api/orgs/current` })
    const t = await text('grist_get_workspaces', {})
    answers.set('/orgs/current', NO_ORG_IN_URL)
    elsewhere.stop(true)
    expect(t).toBe(
      `grist_get_workspaces failed: GET http://127.0.0.1:${stub.port}/api/orgs/current is redirected ` +
        `(${status}) to ${target}/api/orgs/current. A redirect is not followed, because it can lose ` +
        `the API key or the request body. Set GRIST_URL to ${target}.`
    )
    expect(reached).toBe(0)
  })

  test('a relative Location is read against the request; one that is not the API path names no address', async () => {
    const path = `/docs/${DOC}/tables/T/records/list`
    answers.set(path, { status: 302, body: '', location: `/grist/api${path}` })
    expect(await text('grist_query', { docId: DOC, tableId: 'T' })).toContain(
      `Set GRIST_URL to http://127.0.0.1:${stub.port}/grist.`
    )
    for (const target of [
      'https://sso.example.com/login',
      `https://sso.example.com/login?next=/api${path}`,
      `https://grist.example.com/#/api${path}`
    ]) {
      answers.set(path, { status: 302, body: '', location: target })
      expect(await text('grist_query', { docId: DOC, tableId: 'T' })).toContain(
        `to ${target}. A redirect is not followed, because it can lose the API key or the request body. ` +
          'Set GRIST_URL to an address where the Grist API answers without a redirect.'
      )
    }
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

  test('"No documents" is said of the whole list, not of a page whose documents are on the next one', async () => {
    answers.set('/orgs', { status: 200, body: '[{"id":4,"name":"Paged"}]' })
    const [empty, stocked] = ['[]', `[{"id":"${DOC}","name":"Crm"}]`].map(
      (docs, id) => `{"id":${id},"name":"W","access":"owners","docs":${docs}}`
    )
    const stepsOf = async (workspaces: string) => {
      answers.set('/orgs/4/workspaces', { status: 200, body: workspaces })
      const result = await client.callTool({
        name: 'grist_get_workspaces',
        arguments: { limit: 1 }
      })
      return (result.structuredContent as { nextSteps: string[] }).nextSteps
    }
    const nextPage = 'Use offset=1 to get more workspaces'
    expect(await stepsOf(`[${empty},${stocked}]`)).toEqual([nextPage])
    expect(await stepsOf(`[${empty},${empty}]`)).toEqual([
      'No documents in these workspaces yet: use grist_create_document to create one',
      nextPage
    ])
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

  test('create_document that times out says the document may exist, and how to look for it', async () => {
    const timeout = spyOn(AbortSignal, 'timeout').mockReturnValueOnce(
      AbortSignal.abort(new DOMException('', 'TimeoutError'))
    )
    const t = await text('grist_create_document', { name: 'Budget', workspaceId: 7 })
    timeout.mockRestore()
    expect(t).toEndWith(
      'The document may still have been created: look for "Budget" with grist_get_workspaces before you retry.'
    )
  })

  test.each([
    ['a proxy that gives up waiting', 504, '<html>Gateway Time-out</html>\n'],
    ['a page that something else answers with', 200, '<html>']
  ])('create_document says the same after %s', async (_what, status, body) => {
    answers.set('/workspaces/7/docs', { status, body })
    expect(await text('grist_create_document', { name: 'Budget', workspaceId: 7 })).toMatch(
      /[^\s.]\. The document may still have been created: look for "Budget" with [^.]*\.$/
    )
  })

  test('sql lane: rows from a document it could not wait for come with a note that says so', async () => {
    const records = [{ fields: { N: 7 } }]
    const noSockets = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ records })
    })
    const env = { baseUrl: `http://127.0.0.1:${noSockets.port}`, apiKey: 'x' }
    const report = await runQuery(env, { docId: DOC, sql: 'select N from T' })
    noSockets.stop(true)
    expect(report.records).toEqual([{ N: 7 }])
    expect(report.note).toBe(
      'The document could not be opened over a WebSocket, so this read did not wait for it to finish ' +
        'opening. If nobody had it open, NOW() and TODAY() may show their last values: run the ' +
        'statement again a moment later for current ones.'
    )
  })

  test('sql lane: a 400 whose body is not JSON is surfaced as-is, not read as a refusal', async () => {
    answers.set(`/docs/${DOC}/sql`, { status: 400, body: '<html>bad gateway</html>' })
    opensDocuments = true
    const t = await text('grist_query', { docId: DOC, sql: 'select 1' })
    opensDocuments = false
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

describe('the address a worker lookup may send the API key to (pure)', () => {
  const named = (docWorkerUrl: unknown, gristUrl = 'http://nas:8484') => {
    try {
      return workerAddress(gristUrl, 'Unknown method openDoc', { docWorkerUrl })
    } catch (err) {
      return String(err)
    }
  }

  test.each([
    ['http://nas:8484/dw/w1/v/1/', 'http://nas:8484/dw/w1/v/1/'],
    ['HTTP://NAS:8484/dw/w1/', 'http://nas:8484/dw/w1/'],
    ['http://nas:8484/dw/../../w1/', 'http://nas:8484/w1/'],
    ['http://user:pass@nas:8484/dw/w1/?a=1#b', 'http://nas:8484/dw/w1/'],
    ['https://worker.example.com/dw/w1/', 'https://worker.example.com/dw/w1/'],
    ['https://user:pass@worker.example.com:8443/', 'https://worker.example.com:8443/']
  ])('%s is used as %s', (docWorkerUrl, address) => {
    expect(named(docWorkerUrl)).toBe(address)
  })

  test.each([
    ['http://nas/dw/w1/', 'http://nas'],
    ['http://nas:80/dw/w1/', 'http://nas:80'],
    ['http://[::1]:8484/dw/w1/', 'http://[0:0:0:0:0:0:0:1]:8484'],
    ['http://nas:8484/dw/w1/', 'http://nas:8484/o/team']
  ])('%s is the server of GRIST_URL %s', (docWorkerUrl, gristUrl) => {
    expect(named(docWorkerUrl, gristUrl)).toBe(docWorkerUrl.replace(':80/', '/'))
  })

  test.each([
    ['http://worker:8484/dw/w1/', 'http://nas:8484'],
    ['http://nas:9999/dw/w1/', 'http://nas:8484'],
    ['http://nas.:8484/dw/w1/', 'http://nas:8484'],
    ['http://nas:8484@evil.example/dw/w1/', 'http://nas:8484'],
    ['http://docs.example.com/dw/w1/', 'https://docs.example.com'],
    ['ws://nas:8484/dw/w1/', 'ws://nas:8484'],
    ['wss://worker.example.com/dw/w1/', 'https://docs.example.com'],
    ['file:///dw/w1/', 'nas:8484'],
    ['javascript:alert(1)', 'nas:8484']
  ])('%s is refused for GRIST_URL %s, and both are named', (docWorkerUrl, gristUrl) => {
    const refusal = named(docWorkerUrl, gristUrl)
    expect(refusal).toStartWith(
      `Error: ${gristUrl} does not open this document itself and names ${docWorkerUrl.split(':')[0]}://`
    )
    expect(refusal).toContain('The API key is not sent there')
  })

  test.each([
    { selfPrefix: '/dw/self/v/1', docWorkerUrl: null, docWorkerId: null },
    { docWorkerUrl: '/dw/w1/' },
    { docWorkerUrl: '' },
    { docWorkerUrl: 7 },
    { docWorkerUrl: { href: 'https://worker.example.com/' } },
    ['https://worker.example.com/'],
    'https://worker.example.com/',
    null,
    undefined
  ])('%j names no address, so the first refusal is reported', (answer) => {
    expect(() => workerAddress('http://nas:8484', 'Unknown method openDoc', answer)).toThrow(
      /^Unknown method openDoc\. http:\/\/nas:8484 .* names no address that does\. Check that GRIST_URL/
    )
  })
})

describe('a document that opens at a worker', () => {
  const UNKNOWN_METHOD = 'Unknown method openDoc'
  const WORKER = '/dw/w1/v/1/'
  let grist: ReturnType<typeof Bun.serve<{ path: string }>>
  let env: GristEnv
  /** Every request, socket and socket call the stub got, in order. */
  let seen: string[]
  /** What openDoc answers at GRIST_URL itself; undefined opens the document there. */
  let refusal: string | undefined
  /** What openDoc answers at a worker; undefined opens the document there. */
  let workerRefusal: string | undefined
  let onOpenDoc = (_path: string): void => {}
  let lookup: (docId: string) => Response

  const namesPath = (path: string) => () => Response.json({ docWorkerUrl: env.baseUrl + path })

  beforeEach(() => {
    seen = []
    refusal = UNKNOWN_METHOD
    workerRefusal = undefined
    onOpenDoc = () => {}
    lookup = namesPath(WORKER)
    grist = Bun.serve<{ path: string }>({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const { pathname: path } = new URL(req.url)
        if (req.headers.has('upgrade') && path !== '/dead/') {
          seen.push(
            `socket ${path} ${req.headers.get('authorization')} ${req.headers.get('organization')}`
          )
          return server.upgrade(req, { data: { path } }) ? undefined : new Response('')
        }
        seen.push(`${req.method} ${path}`)
        return path.startsWith('/api/worker/')
          ? lookup(path.replace('/api/worker/', ''))
          : new Response('null')
      },
      websocket: {
        open(ws) {
          if (ws.data.path === '/closing/') ws.close(1012, 'Service Restart')
          else if (ws.data.path !== '/silent/') ws.send(JSON.stringify({ type: 'clientConnect' }))
        },
        message(ws, frame) {
          const { reqId, method } = JSON.parse(String(frame)) as { reqId: number; method: string }
          seen.push(`${method} ${ws.data.path}`)
          if (method === 'openDoc') onOpenDoc(ws.data.path)
          const refused = ws.data.path === '/' ? refusal : workerRefusal
          const error = method === 'openDoc' ? refused : undefined
          const data = method === 'fork' ? { docId: `${DOC}~fork` } : { docFD: 0, doc: {} }
          ws.send(JSON.stringify(error ? { reqId, error } : { reqId, data }))
        }
      }
    })
    env = { baseUrl: `http://127.0.0.1:${grist.port}`, apiKey: 'k' }
  })

  // Not awaited: on Bun 1.3 it never settles once the stub itself has closed a socket.
  afterEach(() => void grist.stop(true))

  /** Not expect().rejects: it spins the event loop this stub shares. */
  const open = () => withDoc(env, DOC, () => Promise.resolve('opened')).catch(String)

  test('one that GRIST_URL opens is never looked up', async () => {
    refusal = undefined
    expect(await open()).toBe('opened')
    expect(seen).toEqual(['socket / Bearer k docs', 'openDoc /', 'closeDoc /'])
  })

  test.each([
    UNKNOWN_METHOD,
    `Doc belongs to a different DocWorker (w1): ${DOC}`
  ])('%s: it opens at the address the lookup names, with the same headers', async (answer) => {
    refusal = answer
    expect(await open()).toBe('opened')
    expect(seen).toEqual([
      'socket / Bearer k docs',
      'openDoc /',
      `GET /api/worker/${DOC}`,
      `socket ${WORKER} Bearer k docs`,
      `openDoc ${WORKER}`,
      `closeDoc ${WORKER}`
    ])
    while (grist.pendingWebSockets) await Bun.sleep(5)
  })

  test('any other refusal is reported as it is, with no lookup', async () => {
    refusal = 'document not found'
    expect(await open()).toBe('Error: document not found')
    expect(seen).toEqual(['socket / Bearer k docs', 'openDoc /'])
  })

  test('an http address on another port gets no request, by a lookup or by a redirect of one', async () => {
    let reached = 0
    const elsewhere = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        reached++
        return new Response('')
      }
    })
    const other = `http://127.0.0.1:${elsewhere.port}`
    lookup = () => Response.json({ docWorkerUrl: `${other}${WORKER}` })
    expect(await open()).toStartWith(
      `Error: ${env.baseUrl} does not open this document itself and names ${other}${WORKER} for it.`
    )
    lookup = (docId) => Response.redirect(`${other}/api/worker/${docId}`, 307)
    expect(await open()).toContain(`is redirected (307) to ${other}/api/worker/${DOC}`)
    elsewhere.stop(true)
    expect(reached).toBe(0)
  })

  test('a lookup that fails says what was asked, and no other socket is opened', async () => {
    lookup = () => new Response('<html>', { headers: { 'content-type': 'text/html' } })
    expect(await open()).toContain(
      `GET ${env.baseUrl}/api/worker/${DOC} answered 200 (text/html) with a body that is not JSON`
    )
    lookup = () => new Response('no worker', { status: 500 })
    expect(await open()).toBe(`RestError: GET /worker/${DOC} → 500: no worker`)
    expect(seen.filter((line) => line.startsWith('socket'))).toEqual([
      'socket / Bearer k docs',
      'socket / Bearer k docs'
    ])
  })

  test('a worker that cannot be reached is named, not GRIST_URL', async () => {
    lookup = namesPath('/dead/')
    const failure = await open()
    expect(failure).toContain(
      `Check that ${env.baseUrl}/dead/, which Grist names as the address that opens this document`
    )
    expect(failure).not.toContain('GRIST_URL')
  })

  test('so is one that never greets the socket, or closes it first', async () => {
    const timedOut = WsConnection.connect(env, `${env.baseUrl}/silent/`, 50).catch(String)
    expect(await timedOut).toBe(
      `Error: WS clientConnect timeout after 50ms from ${env.baseUrl}/silent/`
    )
    lookup = namesPath('/closing/')
    expect(await open()).toContain(
      `Grist closed the WebSocket to ${env.baseUrl}/closing/ before its handshake (close code 1012`
    )
  })

  test.each([
    UNKNOWN_METHOD,
    `Doc belongs to a different DocWorker (w2): ${DOC}`
  ])('a worker that answers %s is named, with the advice to try again', async (answer) => {
    workerRefusal = answer
    expect(await open()).toBe(
      `Error: ${env.baseUrl}${WORKER}, which Grist names as the address that opens this document, ` +
        `answered "${answer}". Grist may have just moved the document to another worker: try again.`
    )
    workerRefusal = 'document not found'
    expect(await open()).toBe('Error: document not found')
  })

  test('a cancel drops the lookup, or the worker socket, and nothing follows it', async () => {
    const cancelled = async (cancelIn: (abort: () => void) => void) => {
      const controller = new AbortController()
      cancelIn(() => controller.abort())
      seen = []
      const signalled = { ...env, signal: controller.signal }
      const outcome = await withDoc(signalled, DOC, () => Promise.resolve('opened')).catch(String)
      while (grist.pendingWebSockets) await Bun.sleep(5)
      return { outcome, last: seen.at(-1) }
    }
    expect(
      await cancelled((abort) => {
        lookup = () => {
          abort()
          return namesPath(WORKER)()
        }
      })
    ).toEqual({
      outcome: `Error: GET /worker/${DOC} was cancelled by the client`,
      last: `GET /api/worker/${DOC}`
    })
    expect(
      await cancelled((abort) => {
        lookup = namesPath(WORKER)
        onOpenDoc = (path) => {
          if (path === WORKER) abort()
        }
      })
    ).toEqual({
      outcome: 'Error: the tool call was cancelled by the client',
      last: `openDoc ${WORKER}`
    })
  })

  test('a fork that cannot be opened is deleted all the same', async () => {
    lookup = (docId) =>
      docId === DOC ? namesPath(WORKER)() : new Response('no worker', { status: 500 })
    expect(await onFork(env, DOC, () => Promise.resolve('ran')).catch(String)).toBe(
      `RestError: GET /worker/${DOC}~fork → 500: no worker`
    )
    expect(seen).toContain(`DELETE /api/docs/${DOC}~fork`)
  })

  test('a fork opens at its own worker, and is deleted once its socket has closed it', async () => {
    lookup = (docId) => namesPath(docId === DOC ? '/dw/doc/' : '/dw/fork/')()
    const { result, note } = await onFork(env, DOC, (_fork, forkDocId) =>
      Promise.resolve(forkDocId)
    )
    expect({ result, note }).toEqual({ result: `${DOC}~fork`, note: undefined })
    expect(seen.filter((line) => !line.startsWith('socket') && !line.endsWith(' /'))).toEqual([
      `GET /api/worker/${DOC}`,
      'openDoc /dw/doc/',
      'fork /dw/doc/',
      `GET /api/worker/${DOC}~fork`,
      'openDoc /dw/fork/',
      'closeDoc /dw/fork/',
      `DELETE /api/docs/${DOC}~fork`,
      'closeDoc /dw/doc/'
    ])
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

  test('a password in GRIST_URL is never sent, so getEnv drops it and no message shows it', async () => {
    const sent: Array<string | null> = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        sent.push(req.headers.get('authorization'))
        return Response.json([])
      }
    })
    const host = `127.0.0.1:${server.port}`
    const env = { baseUrl: `http://user:p@ss@${host}`, apiKey: 'k' }
    await rest(env, 'GET', '/orgs')
    await WsConnection.connect(env).catch(String)
    server.stop(true)
    expect(sent).toEqual(['Bearer k', 'Bearer k'])

    const url = process.env.GRIST_URL
    try {
      process.env.GRIST_URL = `${env.baseUrl}/o/team/`
      expect(getEnv().baseUrl).toBe(`http://${host}/o/team`)
    } finally {
      process.env.GRIST_URL = url
    }
  })

  test('getEnv accepts only an address whose host is the text after its ://', () => {
    const slash = ['', '/', '\\']
    const pieces = [
      ['https:', 'http:\t', 'http://https:'],
      slash,
      slash,
      slash,
      ['', 'user:p@ss@', 'nas me@', 'user:12/pw@', 'user:12\\pw@', 'user:?pw@', 'user:#pw@'],
      ['', 'nas', 'nas:8484', '[::1]:8484'],
      [
        '',
        '/',
        '/o/team/',
        '/..',
        '/%2e%2e',
        '\\..',
        '\\o/team',
        '//o',
        '/a@b',
        '/?x=1',
        '/#x',
        '/\t/'
      ]
    ]
    const values = pieces.reduce(
      (starts, ends) => [...new Set(starts.flatMap((start) => ends.map((end) => start + end)))],
      ['']
    )
    const wrong: string[] = []
    let accepted = 0
    const url = process.env.GRIST_URL
    for (const value of values) {
      process.env.GRIST_URL = value
      let baseUrl: string
      try {
        baseUrl = getEnv().baseUrl
      } catch {
        continue
      }
      accepted++
      const written = /:\/\/(?:[^\s/\\?#]*@)?([^/\\?#@]*)/.exec(value)?.[1]
      if (URL.parse(baseUrl)?.host !== written || /[@?#\p{Cc}]/u.test(baseUrl)) wrong.push(value)
    }
    process.env.GRIST_URL = url
    expect(wrong).toEqual([])
    expect(accepted).toBe(49)
  })

  test('ws: a connection failure is reported as one, not as a hang', async () => {
    await expect(
      WsConnection.connect({ baseUrl: 'http://127.0.0.1:1', apiKey: 'x' })
    ).rejects.toThrow(/WS connection error/)
  }, 20_000)

  test('ws: a server that redirects says a WebSocket follows none', async () => {
    const redirecting = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.redirect('https://grist.example.com/', 301)
    })
    const baseUrl = `http://127.0.0.1:${redirecting.port}`
    const refusal = await WsConnection.connect({ baseUrl, apiKey: 'x' }).catch(String)
    redirecting.stop(true)
    expect(refusal).toEndWith(
      'Expected 101 status code. Check that GRIST_URL is the address Grist itself answers at and that any ' +
        'proxy in front of it passes WebSockets. A WebSocket does not follow a redirect, such as from ' +
        'http:// to https://.'
    )
  }, 20_000)

  test('ws: a clientConnect timeout closes the socket and stops listening to its signal', async () => {
    const ac = new AbortController()
    const closed = new Promise<void>((resolve) => {
      onWsClose = resolve
    })
    const env = { baseUrl: `http://127.0.0.1:${stub.port}`, apiKey: 'x', signal: ac.signal }
    await expect(WsConnection.connect(env, undefined, 200)).rejects.toThrow(/clientConnect timeout/)
    // The upgrade was accepted and the server stayed silent: the failed connect must
    // close its own socket (one leaked per tool call would pile up in the stdio server)…
    await closed
    // …and drop its abort listener, so a later cancel has nothing left to touch.
    expect(() => ac.abort()).not.toThrow()
  }, 2_000)

  test('a socket closed with a code before the handshake says so and does not blame the key', async () => {
    const restarting = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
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
