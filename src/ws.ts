/**
 * WS engine lane — Grist's Comm protocol over one socket per tool call.
 *
 * openDoc hands back every `_grist_` meta table for free, then all doc-scoped
 * work (writes, undo, fork, validate scan, schema, tracebacks) flows over the
 * same socket. Wire facts live-locked on v1.7.14 in
 * .claude/research/v6-probe-results.md:
 *
 * - Auth is `Authorization: Bearer` on the upgrade request — the only API-key
 *   channel the Comm WS accepts (Authorizer.getApiKeyUser).
 * - The server sends a duplicate clientConnect ~250ms after the first; dedupe.
 * - WS applyUserActions defaults parseStrings to FALSE (REST defaults true):
 *   without it `"$5"` into a Numeric column stores as silent AltText. The
 *   handle hardcodes parseStrings:true.
 * - Sandbox failures arrive as a plain `{error: "[Sandbox] …"}` frame — same
 *   text REST wraps in a 500. Callers assert patterns, not exact strings.
 * - applyUserActionsById verifies actionHashes (mismatch throws) and undoes
 *   all listed actions as ONE new history action. Pass actionNums oldest-first.
 * - closeDoc a fork docFD BEFORE deleting the fork over REST — deleting a doc
 *   this socket holds open hangs subsequent calls.
 *
 * No per-call timeout: the engine makes no latency promise and a timer would
 * kill slow large-doc fetches. Connect has one and closes its socket when it
 * fires; socket close rejects pending.
 * A client cancel (env.signal — read-only tools only, see env.ts) closes the
 * socket and rejects everything in flight with a message that says so.
 */

import { type GristEnv, isCancelled } from './env.js'

export type CellValue = number | string | boolean | null | [string, ...unknown[]]
export type UserAction = [string, ...unknown[]]
/** ['TableData', tableId, rowIds, colValues] */
export type TableDataAction = [string, string, number[], Record<string, CellValue[]>]

/** A fetched meta table zipped into plain rows — the lookup shape every meta reader wants. */
export type MetaRow = Record<string, CellValue> & { id: number }

export function metaRows(table: TableDataAction): MetaRow[] {
  const [, , rowIds, columns] = table
  return rowIds.map((id, i) => {
    const row: MetaRow = { id }
    for (const [colId, values] of Object.entries(columns)) row[colId] = values[i] ?? null
    return row
  })
}

export interface ApplyResult {
  actionNum: number
  actionHash: string | null
  retValues: unknown[]
  isModification: boolean
}

export interface ApplyOptions {
  desc?: string
  linkId?: number
  otherId?: number
}

export interface ForkResult {
  forkId: string
  docId: string
  urlId: string
}

interface CommFrame {
  reqId?: number
  type?: string
  dup?: boolean
  data?: unknown
  error?: string
  errorCode?: string
}

/**
 * Narrow structural view of the global WebSocket (undici on Node, Bun's native
 * one). Both accept `{ headers }` as the 2nd constructor arg to set the upgrade
 * request's Authorization header; assigning to this interface keeps
 * `event.data` typed as string without casts.
 */
interface CommSocket {
  readonly readyState: number
  send(data: string): void
  close(): void
  addEventListener(type: 'message', listener: (event: { data: string }) => void): void
  addEventListener(type: 'error', listener: (event: { message?: string }) => void): void
  addEventListener(type: 'close', listener: () => void): void
}

const CONNECT_TIMEOUT_MS = 15_000
const HTTP_PREFIX = /^http/

const CANCELLED = 'the tool call was cancelled by the client'

export class WsConnection {
  private nextReqId = 0
  private cancelled = false
  private readonly pending = new Map<
    number,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >()

  private constructor(
    private readonly ws: CommSocket,
    private readonly signal: AbortSignal | undefined
  ) {}

  static async connect(
    env: GristEnv,
    connectTimeoutMs = CONNECT_TIMEOUT_MS
  ): Promise<WsConnection> {
    if (isCancelled(env)) throw new Error(CANCELLED)
    const ws: CommSocket = new WebSocket(`${env.baseUrl.replace(HTTP_PREFIX, 'ws')}/`, {
      headers: { Authorization: `Bearer ${env.apiKey}` }
    })
    const conn = new WsConnection(ws, env.signal)
    env.signal?.addEventListener('abort', conn.cancel)

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`WS clientConnect timeout after ${connectTimeoutMs}ms`)),
          connectTimeoutMs
        )
        ws.addEventListener('message', (event) => {
          const frame = JSON.parse(event.data) as CommFrame
          if (frame.type === 'clientConnect') {
            if (!frame.dup) {
              clearTimeout(timer)
              resolve()
            }
          } else if (frame.reqId !== undefined) {
            conn.dispatch(frame)
          }
        })
        ws.addEventListener('error', (event) => {
          clearTimeout(timer)
          reject(new Error(`WS connection error${event.message ? `: ${event.message}` : ''}`))
        })
        ws.addEventListener('close', () => {
          clearTimeout(timer)
          const closed = new Error(conn.cancelled ? CANCELLED : 'WebSocket closed before response')
          for (const slot of conn.pending.values()) slot.reject(closed)
          conn.pending.clear()
          reject(closed)
        })
      })
    } catch (err) {
      // A timed-out handshake leaves the socket open (the upgrade succeeded) and the
      // abort listener attached; nobody else holds `conn`, so release both here.
      conn.close()
      throw err
    }
    return conn
  }

  /** Client cancel: fail everything in flight with the cancel message, then drop the socket. */
  private readonly cancel = (): void => {
    this.cancelled = true
    const err = new Error(CANCELLED)
    for (const slot of this.pending.values()) slot.reject(err)
    this.pending.clear()
    this.close()
  }

  private dispatch(frame: CommFrame): void {
    const slot = this.pending.get(frame.reqId as number)
    if (!slot) return
    this.pending.delete(frame.reqId as number)
    if (frame.error) slot.reject(new Error(frame.error))
    else slot.resolve(frame.data)
  }

  call(method: string, ...args: unknown[]): Promise<unknown> {
    if (this.cancelled) return Promise.reject(new Error(CANCELLED))
    // send() on a closing/closed socket is silently discarded (WHATWG), and the
    // close event has already drained `pending` — without this guard the promise
    // would never settle and the tool call would hang forever.
    if (this.ws.readyState !== 1 /* OPEN */) {
      return Promise.reject(
        new Error(`WS ${method}: connection to Grist is closed — retry the tool call`)
      )
    }
    const reqId = this.nextReqId++
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject })
      this.ws.send(JSON.stringify({ reqId, method, args }))
    })
  }

  async openDoc(docId: string): Promise<DocHandle> {
    const open = (await this.call('openDoc', docId)) as {
      docFD: number
      doc: Record<string, TableDataAction>
    }
    return new DocHandle(this, open.docFD, open.doc)
  }

  close(): void {
    this.signal?.removeEventListener('abort', this.cancel)
    try {
      this.ws.close()
    } catch {
      // already closed
    }
  }
}

export class DocHandle {
  constructor(
    private readonly conn: WsConnection,
    private readonly fd: number,
    /** Every `_grist_` meta table, delivered by openDoc. */
    readonly meta: Record<string, TableDataAction>
  ) {}

  applyUserActions(actions: UserAction[], options?: ApplyOptions): Promise<ApplyResult> {
    return this.conn.call('applyUserActions', this.fd, actions, {
      parseStrings: true,
      ...options
    }) as Promise<ApplyResult>
  }

  /** Undo (or redo) by history reference; actionNums oldest-first, hashes enforced. */
  applyUserActionsById(
    actionNums: number[],
    actionHashes: string[],
    undo: boolean
  ): Promise<ApplyResult> {
    return this.conn.call(
      'applyUserActionsById',
      this.fd,
      actionNums,
      actionHashes,
      undo
    ) as Promise<ApplyResult>
  }

  async fetchTable(tableId: string, waitForFormulas = true): Promise<TableDataAction> {
    const result = (await this.conn.call('fetchTable', this.fd, tableId, waitForFormulas)) as {
      tableData: TableDataAction
    }
    return result.tableData
  }

  getFormulaError(tableId: string, colId: string, rowId: number): Promise<CellValue> {
    return this.conn.call('getFormulaError', this.fd, tableId, colId, rowId) as Promise<CellValue>
  }

  fetchPythonCode(): Promise<string> {
    return this.conn.call('fetchPythonCode', this.fd) as Promise<string>
  }

  fork(): Promise<ForkResult> {
    return this.conn.call('fork', this.fd) as Promise<ForkResult>
  }

  /** Auto-chain linkIds across subsequent applies on this docFD (one undo unit). */
  async startBundle(): Promise<void> {
    await this.conn.call('startBundleUserActions', this.fd)
  }

  async stopBundle(): Promise<void> {
    await this.conn.call('stopBundleUserActions', this.fd)
  }

  async closeDoc(): Promise<void> {
    await this.conn.call('closeDoc', this.fd)
  }
}

/** Open a socket, open the doc, run `fn`, close the socket — the per-tool-call shape. */
export async function withDoc<T>(
  env: GristEnv,
  docId: string,
  fn: (doc: DocHandle, conn: WsConnection) => Promise<T>
): Promise<T> {
  const conn = await WsConnection.connect(env)
  try {
    const doc = await conn.openDoc(docId)
    return await fn(doc, conn)
  } finally {
    conn.close()
  }
}
