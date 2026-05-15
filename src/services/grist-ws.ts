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
  // biome-ignore lint/suspicious/noExplicitAny: WebSocket constructor differs between Node and browser
  const ws = new (globalThis.WebSocket as any)(wsUrl, {
    headers: { Authorization: `Bearer ${apiKey}` }
  })

  let nextReqId = 0
  const pending = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >()

  const cleanup = () => {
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
    const timer = setTimeout(() => reject(new Error('WS clientConnect timeout')), timeoutMs)
    const onMessage = (event: { data: string }) => {
      const msg = safeJsonParse<CommResponse | CommClientConnect>(event.data)
      if (!msg) return
      if ('type' in msg && msg.type === 'clientConnect') {
        clearTimeout(timer)
        resolve()
      } else if ('reqId' in msg) {
        handleResponse(msg)
      }
    }
    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', () => reject(new Error('WS connection error')))
    ws.addEventListener('close', cleanup)
  })

  await ready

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

  try {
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
export function fetchPythonCode(baseUrl: string, apiKey: string, docId: string): Promise<string> {
  return withWS(baseUrl, apiKey, async (call) => {
    const open = (await call('openDoc', docId)) as OpenDocResult
    return (await call('fetchPythonCode', open.docFD)) as string
  })
}
