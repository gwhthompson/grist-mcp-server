/**
 * Minimal WebSocket client for Grist's request/response RPC.
 *
 * Grist's WebSocket protocol (Comm) carries methods like `openDoc`,
 * `fetchPythonCode`, `fetchTable`, `useQuerySet`. The browser client uses it
 * for everything; for our purposes we just need the read-only RPCs that
 * REST doesn't expose — `fetchPythonCode` in particular gives us the typed
 * Python view of the schema that the data engine compiles.
 *
 * Auth: the WS upgrade request accepts the same Bearer header as the REST
 * API (verified against Grist v1.7.13).
 */

import type { CellValue } from '../types.js'

function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

interface CommRequest {
  reqId: number
  method: string
  args: unknown[]
}

interface CommResponse {
  reqId: number
  data?: unknown
  error?: string
  errorCode?: string
}

interface CommClientConnect {
  type: 'clientConnect'
  clientId: string
  serverVersion?: string
}

interface OpenDocResult {
  docFD: number
  clientId: string
  doc: Record<string, [string, string, number[], Record<string, CellValue[]>]>
}

const DEFAULT_TIMEOUT_MS = 15000

/**
 * Structural type for the WS client surface we use. The global WebSocket (undici
 * on Node, Bun's native one) accepts a `{ headers }` options object as its 2nd
 * constructor arg to set the upgrade request's Authorization header — verified
 * live against Grist v1.7.13 on Bun 1.3 and Node 24. That header is the right
 * channel by design: Grist's Comm WS only authenticates an API key via
 * `Authorization: Bearer` (Authorizer.getApiKeyUser); query params and
 * subprotocols are ignored, and a key in the URL would leak into proxy/access
 * logs — so we keep it in the header.
 *
 * undici types that `{ headers }` arg (`WebSocketInit.headers`), so the
 * construction below needs no cast. Assigning to this narrow `CommSocket` keeps
 * `event.data` typed as `string` — undici's `MessageEvent.data` is otherwise
 * `any` — while leaving the global's wider surface unused.
 */
interface CommSocket {
  send(data: string): void
  close(): void
  addEventListener(type: 'message', listener: (event: { data: string }) => void): void
  addEventListener(type: 'error', listener: (event: { message?: string }) => void): void
  addEventListener(type: 'close', listener: () => void): void
}

/**
 * Open a WS, run `fn(call)` to make one or more RPC calls, then close.
 *
 * `call(method, ...args)` returns the server's `data` for that method, or
 * throws on error/timeout. The first call should typically be `openDoc` to
 * get a docFD; pass that docFD as the first arg to subsequent doc-scoped
 * methods (e.g. `fetchPythonCode`, `fetchTable`).
 */
const HTTP_PREFIX = /^http/

async function withWS<T>(
  baseUrl: string,
  apiKey: string,
  fn: (call: (method: string, ...args: unknown[]) => Promise<unknown>) => Promise<T>,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T> {
  const wsUrl = `${baseUrl.replace(HTTP_PREFIX, 'ws')}/`
  const ws: CommSocket = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${apiKey}` }
  })

  let nextReqId = 0
  const pending = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >()

  // Hoisted so cleanup() can clear it on every exit path (connect-timeout/error included).
  let connectTimer: ReturnType<typeof setTimeout> | undefined

  const cleanup = () => {
    if (connectTimer) clearTimeout(connectTimer)
    for (const { reject } of pending.values()) {
      reject(new Error('WebSocket closed before response'))
    }
    pending.clear()
    try {
      ws.close()
    } catch {
      // already closed
    }
  }

  const handleResponse = (msg: CommResponse) => {
    const slot = pending.get(msg.reqId)
    if (!slot) return
    pending.delete(msg.reqId)
    if (msg.error) slot.reject(new Error(msg.error))
    else slot.resolve(msg.data)
  }

  const ready = new Promise<void>((resolve, reject) => {
    connectTimer = setTimeout(() => reject(new Error('WS clientConnect timeout')), timeoutMs)
    const onMessage = (event: { data: string }) => {
      const msg = safeJsonParse<CommResponse | CommClientConnect>(event.data)
      if (!msg) return
      if ('type' in msg && msg.type === 'clientConnect') {
        clearTimeout(connectTimer)
        resolve()
      } else if ('reqId' in msg) {
        handleResponse(msg)
      }
    }
    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', (event) =>
      reject(new Error(`WS connection error${event.message ? `: ${event.message}` : ''}`))
    )
    ws.addEventListener('close', cleanup)
  })

  const call = (method: string, ...args: unknown[]): Promise<unknown> => {
    const reqId = nextReqId++
    const req: CommRequest = { reqId, method, args }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId)
        reject(new Error(`WS request ${method} timed out`))
      }, timeoutMs)
      pending.set(reqId, {
        resolve: (data) => {
          clearTimeout(timer)
          resolve(data)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        }
      })
      ws.send(JSON.stringify(req))
    })
  }

  // `await ready` lives inside the try so a connect-phase rejection (timeout/error) still
  // runs cleanup() — otherwise the socket + its listeners would leak on a connect stall.
  try {
    await ready
    return await fn(call)
  } finally {
    cleanup()
  }
}

/**
 * Fetch the Grist data engine's compiled Python schema for a document.
 *
 * Returns the verbatim Python that Grist runs: `@grist.UserTable` classes
 * with typed column declarations and formula bodies. This is the closest
 * thing to a "schema view" Grist exposes and is the basis for the typed
 * `.pyi` stubs we synthesize for the model.
 */
export type WSCall = (method: string, ...args: unknown[]) => Promise<unknown>

/**
 * Open a doc over the Comm WS and run `fn(docFD, call)` against it, reusing one
 * socket + docFD for every call, then close. This is the cohesive primitive for the
 * RPCs REST genuinely can't express: `fetchPythonCode` (typed schema), `getFormulaError`
 * (validate traceback depth), and `applyUserActionsById` (undo). All *forward* mutation
 * stays on the hardened REST `/apply` path; WS carries only those two reads plus the one
 * reverse mutation (undo) — a read/undo specialist, never the forward-write transport.
 *
 * `call(method, docFD, ...args)` returns the server's `data` for that method, or
 * throws on error/timeout (e.g. `getFormulaError` on an on-demand table throws
 * "Cannot access cell" — callers that batch should catch per call).
 */
export function withDoc<T>(
  baseUrl: string,
  apiKey: string,
  docId: string,
  fn: (docFD: number, call: WSCall) => Promise<T>,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<T> {
  return withWS(
    baseUrl,
    apiKey,
    async (call) => {
      const open = (await call('openDoc', docId)) as OpenDocResult
      return fn(open.docFD, call)
    },
    timeoutMs
  )
}

export function fetchPythonCode(baseUrl: string, apiKey: string, docId: string): Promise<string> {
  return withDoc(
    baseUrl,
    apiKey,
    docId,
    (docFD, call) => call('fetchPythonCode', docFD) as Promise<string>
  )
}
