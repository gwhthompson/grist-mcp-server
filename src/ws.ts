/**
 * WS engine lane — Grist's Comm protocol, over a socket of its own for each document opened.
 *
 * openDoc hands back every `_grist_` meta table for free, then all doc-scoped
 * work (writes, undo, fork, table reads, schema, tracebacks) flows over the
 * same socket. Wire facts live-locked on v1.7.14 in
 * .claude/research/v6-probe-results.md:
 *
 * - Auth is `Authorization: Bearer` on the upgrade request — the only API-key
 *   channel the Comm WS accepts (Authorizer.getApiKeyUser).
 * - Grist Cloud's home address opens no document: a worker does, a fork often on another worker than
 *   its document, and `GET /api/worker/<docId>` names it. So withDoc uses two sockets there.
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
import { END_PUNCTUATION, rest } from './rest.js'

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
  /** Every cell and schema change the apply caused, calculated ones too; absent when Grist sent none. */
  changes?: UserAction[]
  /** Grist stored the action but failed the call: retValues is empty, isModification assumed. */
  resultLost?: true
}

/** Grist's broadcast of one applied action, sent to every socket that has the document open. */
interface DocUserAction {
  /** Absent when the access filter failed on the message: Grist has stored the action and sends `{ error }`. */
  actionGroup?: { actionNum: number }
  docActions: UserAction[]
}

/** The document's last 100 actions, oldest first; none, and censored, when access rules limit the caller's reads. */
export interface RecentHistory {
  actions: {
    actionNum: number
    isUndo: boolean
    /** On an undo, the first action of the set it reverted. */
    otherId: number
    /** Chains the applies of one bundle: 0 on the first, then the previous actionNum. */
    linkId: number
  }[]
  censored: boolean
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
  docFD?: number
  fromSelf?: boolean
  data?: unknown
  error?: string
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
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: string }) => void): void
  addEventListener(type: 'error', listener: (event: { message?: string }) => void): void
  addEventListener(type: 'close', listener: (event: { code: number; reason: string }) => void): void
}

const CONNECT_TIMEOUT_MS = 15_000
const HTTP_PREFIX = /^http/

const CANCELLED = 'the tool call was cancelled by the client'

/** What Grist 1.7.20 throws when writes overlap; it can throw the last after storing this one. */
const OVERLAP_RE =
  /Cannot start a bundle while one is already in progress|Cannot read properties of null \(reading 'isDirect'\)|no active bundle/

export const OVERLAPPED =
  'another write was in progress on this document, so Grist did not apply this one'

/** No close frame: Grist 1.7.20 drops a socket this way for refused credentials and for a restart alike. */
const ABNORMAL_CLOSE = 1006

/** The request was sent, so a write that fails with this may be on the document. */
export const UNANSWERED = 'WebSocket closed before response'

export class WsConnection {
  private nextReqId = 0
  private cancelled = false
  /** docFD → the last action this socket applied there; Grist sends it before the apply's answer. */
  readonly ownActions = new Map<number, DocUserAction>()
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
    workerUrl?: string,
    connectTimeoutMs = CONNECT_TIMEOUT_MS
  ): Promise<WsConnection> {
    if (isCancelled(env)) throw new Error(CANCELLED)
    const address = workerUrl ?? `${env.baseUrl}/`
    const ws: CommSocket = new WebSocket(address.replace(HTTP_PREFIX, 'ws'), {
      // Read only when nothing else names an org; Grist opens no document without one.
      headers: { Authorization: `Bearer ${env.apiKey}`, Organization: 'docs' }
    })
    const conn = new WsConnection(ws, env.signal)
    env.signal?.addEventListener('abort', conn.cancel)

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(`WS clientConnect timeout after ${connectTimeoutMs}ms from ${address}`)
            ),
          connectTimeoutMs
        )
        ws.addEventListener('message', (event) => {
          const frame = JSON.parse(event.data) as CommFrame
          if (frame.type === 'clientConnect') {
            if (!frame.dup) {
              clearTimeout(timer)
              resolve()
            }
          } else {
            conn.dispatch(frame)
          }
        })
        let opened = false
        ws.addEventListener('open', () => {
          opened = true
        })
        ws.addEventListener('error', (event) => {
          // Node 24 and newer report a dropped socket here, with no message, before its close event.
          if (opened && !event.message) return
          clearTimeout(timer)
          const text = event.message?.replace(END_PUNCTUATION, '')
          reject(
            new Error(
              `WS connection error${text ? `: ${text}` : ''}. Check that ` +
                (workerUrl
                  ? `${workerUrl}, which Grist names as the address that opens this document, can be ` +
                    'reached from here and that any proxy in front of it passes WebSockets.'
                  : 'GRIST_URL is the address Grist itself answers at and that any proxy in front of it ' +
                    'passes WebSockets. A WebSocket does not follow a redirect, such as from http:// to https://.')
            )
          )
        })
        ws.addEventListener('close', ({ code, reason }) => {
          clearTimeout(timer)
          const closed = new Error(conn.cancelled ? CANCELLED : UNANSWERED)
          for (const slot of conn.pending.values()) slot.reject(closed)
          conn.pending.clear()
          const cause =
            code === ABNORMAL_CLOSE
              ? '. It does this when it refuses the credentials (an invalid or revoked ' +
                'GRIST_API_KEY, or a disabled user), and when it restarts or drops the connection. ' +
                'Retry; if it happens again, check the key on your Grist profile page.'
              : ` (close code ${code}${reason && `: ${reason}`}). Wait a moment and retry.`
          reject(
            conn.cancelled
              ? closed
              : new Error(`Grist closed the WebSocket to ${address} before its handshake${cause}`)
          )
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
    if (frame.type === 'docUserAction' && frame.fromSelf) {
      this.ownActions.set(frame.docFD as number, frame.data as DocUserAction)
    }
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
        new Error(`WS ${method}: the connection to Grist closed before this request was sent`)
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
    return new DocHandle(this, docId, open.docFD, open.doc)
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
  private lastStored = 0

  constructor(
    private readonly conn: WsConnection,
    private readonly docId: string,
    private readonly fd: number,
    /** Every `_grist_` meta table, delivered by openDoc. */
    readonly meta: Record<string, TableDataAction>
  ) {}

  private async write(method: string, ...args: unknown[]): Promise<ApplyResult> {
    let result: ApplyResult
    try {
      result = (await this.conn.call(method, this.fd, ...args)) as ApplyResult
    } catch (err) {
      if (!OVERLAP_RE.test((err as Error).message)) throw err
      // openDoc's log, because access rules censor getActionSummaries and not this.
      const { docFD, log } = (await this.conn.call('openDoc', this.docId)) as {
        docFD: number
        log: { actionNum: number; actionHash: string; fromSelf: boolean }[]
      }
      await this.conn.call('closeDoc', docFD)
      const stored = log.filter((a) => a.fromSelf && a.actionNum > this.lastStored).at(-1)
      if (!stored) throw new Error(OVERLAPPED, { cause: err })
      const { actionNum, actionHash } = stored
      result = { actionNum, actionHash, retValues: [], isModification: true, resultLost: true }
    }
    // Grist numbers a Calculate that stores nothing 0.
    this.lastStored = result.actionNum || this.lastStored
    const own = this.conn.ownActions.get(this.fd)
    return own?.actionGroup?.actionNum === result.actionNum
      ? { ...result, changes: own.docActions }
      : result
  }

  /**
   * An access check that outlives the call it refused makes Grist 1.7.20 fail the next write, whoever
   * sends it, with "no active bundle". An undo is not sent again: another one of its token may have landed.
   */
  async applyUserActions(actions: UserAction[]): Promise<ApplyResult> {
    const send = () => this.write('applyUserActions', actions, { parseStrings: true })
    return await send().catch(async (err: Error) => {
      if ((err.cause as Error | undefined)?.message !== 'no active bundle') throw err
      return await send()
    })
  }

  /** Undo (or redo) by history reference; actionNums oldest-first, hashes enforced. */
  applyUserActionsById(
    actionNums: number[],
    actionHashes: string[],
    undo: boolean
  ): Promise<ApplyResult> {
    return this.write('applyUserActionsById', actionNums, actionHashes, undo, {
      otherId: actionNums[0]
    })
  }

  recentHistory(): Promise<RecentHistory> {
    return this.conn.call('getActionSummaries', this.fd) as Promise<RecentHistory>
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

  /** Undefined when access rules withhold the document's code from the caller. */
  async fetchPythonCode(): Promise<string | undefined> {
    try {
      return (await this.conn.call('fetchPythonCode', this.fd)) as string
    } catch (err) {
      if ((err as Error).message.startsWith('Cannot view code')) return undefined
      throw err
    }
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

/** What an address answers to openDoc for a document that opens at another one. */
const OPENS_ELSEWHERE_RE = /^(?:Unknown method openDoc$|Doc belongs to a different DocWorker)/

/**
 * Where the answer to `GET /api/worker/<docId>` sends the API key next: only to an https address, or to
 * GRIST_URL's own scheme, host and port.
 */
export function workerAddress(gristUrl: string, refusal: string, answer: unknown): string {
  const { docWorkerUrl } = (answer ?? {}) as { docWorkerUrl?: unknown }
  const worker = typeof docWorkerUrl === 'string' ? URL.parse(docWorkerUrl) : null
  if (!worker) {
    throw new Error(
      `${refusal}. ${gristUrl} does not open this document itself, and its answer to ` +
        'GET /api/worker names no address that does. Check that GRIST_URL is the address your browser ' +
        'shows with the document open.'
    )
  }
  const { protocol, host, origin, pathname } = worker
  const address = `${protocol}//${host}${pathname}`
  const isGristUrl = protocol === 'http:' && origin === URL.parse(gristUrl)?.origin
  if (protocol !== 'https:' && !isGristUrl) {
    throw new Error(
      `${gristUrl} does not open this document itself and names ${address} for it. The API key is not ` +
        'sent there, because that is neither https nor the scheme, host and port of GRIST_URL. Give that ' +
        'worker an https address in its APP_DOC_URL setting.'
    )
  }
  return address
}

/**
 * Open the doc, at the worker Grist names when GRIST_URL does not open it, run `fn`, close both. Grist
 * keeps a document loaded for a client whose socket merely dropped, so the doc is closed first.
 */
export async function withDoc<T>(
  env: GristEnv,
  docId: string,
  fn: (doc: DocHandle, conn: WsConnection) => Promise<T>
): Promise<T> {
  let conn = await WsConnection.connect(env)
  try {
    const doc = await conn.openDoc(docId).catch(async (refusal: Error) => {
      if (!OPENS_ELSEWHERE_RE.test(refusal.message)) throw refusal
      conn.close()
      const answer = await rest(env, 'GET', `/worker/${docId}`)
      const worker = workerAddress(env.baseUrl, refusal.message, answer)
      conn = await WsConnection.connect(env, worker)
      return await conn.openDoc(docId).catch((err: Error) => {
        if (!OPENS_ELSEWHERE_RE.test(err.message)) throw err
        throw new Error(
          `${worker}, which Grist names as the address that opens this document, answered ` +
            `"${err.message}". Grist may have just moved the document to another worker: try again.`
        )
      })
    })
    try {
      return await fn(doc, conn)
    } finally {
      await doc.closeDoc().catch(() => undefined)
    }
  } finally {
    conn.close()
  }
}
