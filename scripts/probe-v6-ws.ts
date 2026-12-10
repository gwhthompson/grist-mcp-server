/**
 * v6 step-0 live probes — originally locked on gristlabs/grist:1.7.14,
 * re-verified verbatim on 1.7.17 (2026-08-07) and 1.7.20 (2026-10-06). Run with:
 *   bun scripts/probe-v6-ws.ts
 *
 * Probes (results recorded in .claude/research/v6-probe-results.md):
 *   P1  parseStrings over WS: default-false trap; explicit true matches REST parsing
 *   A2  WS sandbox-error envelope (full raw frame) for a known-bad action
 *   A3  startBundle/stopBundle → one-call undo via applyUserActionsById (hash-enforced)
 *   V4  fork() → openDoc fork → apply → raw fetchTable ['E'] scan → getFormulaError
 *       → REST DELETE hard-removes; trunk untouched
 *   S1  does _grist_Tables_column.widgetOptions (from openDoc meta) add typing
 *       beyond fetchPythonCode?
 *
 * The WS client here captures FULL response frames (error/errorCode/details/status)
 * — it is the design embryo of src/ws.ts.
 */

import { testContainer } from './grist-docker.js'

// ---------- minimal full-frame Comm client ----------

interface CommFrame {
  reqId?: number
  type?: string
  data?: unknown
  error?: string
  errorCode?: string
  details?: unknown
  status?: number
  shouldFork?: boolean
  dup?: boolean
}

class CommClient {
  private ws!: WebSocket
  private nextReqId = 0
  private pending = new Map<number, (frame: CommFrame) => void>()

  static async connect(baseUrl: string, apiKey: string): Promise<CommClient> {
    const client = new CommClient()
    const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/`
    client.ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${apiKey}` }
    } as unknown as string[])
    await new Promise<void>((resolve, reject) => {
      const onMessage = (event: MessageEvent) => {
        const frame = JSON.parse(String(event.data)) as CommFrame
        if (frame.type === 'clientConnect' && !frame.dup) resolve()
        else if (frame.reqId !== undefined) client.pending.get(frame.reqId)?.(frame)
      }
      client.ws.addEventListener('message', onMessage)
      client.ws.addEventListener('error', () => reject(new Error('WS connect error')))
    })
    return client
  }

  /** Returns the FULL response frame — caller decides how to treat errors. */
  callRaw(method: string, ...args: unknown[]): Promise<CommFrame> {
    const reqId = this.nextReqId++
    return new Promise((resolve) => {
      this.pending.set(reqId, resolve)
      this.ws.send(JSON.stringify({ reqId, method, args }))
    })
  }

  async call<T>(method: string, ...args: unknown[]): Promise<T> {
    const frame = await this.callRaw(method, ...args)
    if (frame.error) throw new Error(`${method}: ${frame.error}`)
    return frame.data as T
  }

  close() {
    this.ws.close()
  }
}

// ---------- REST helpers ----------

const env = await testContainer.start()

async function rest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${env.url}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text}`)
  return text ? (JSON.parse(text) as T) : (undefined as T)
}

function section(name: string) {
  console.log(`\n${'='.repeat(70)}\n${name}\n${'='.repeat(70)}`)
}

// ---------- setup: workspace + doc + table ----------

const wsId = await rest<number>('POST', '/orgs/3/workspaces', { name: `ProbeV6_${Date.now()}` })
const docId = await rest<string>('POST', `/workspaces/${wsId}/docs`, { name: 'probe-doc' })
console.log(`setup: workspace ${wsId}, doc ${docId}`)

await rest('POST', `/docs/${docId}/apply`, [
  [
    'AddTable',
    'T1',
    [
      { id: 'N', type: 'Numeric', isFormula: false, formula: '' },
      {
        id: 'C',
        type: 'Choice',
        isFormula: false,
        formula: '',
        widgetOptions: JSON.stringify({ choices: ['Red', 'Green'] })
      },
      { id: 'R', type: 'Ref:T1', isFormula: false, formula: '' }
    ]
  ]
])

const trunk = await CommClient.connect(env.url, env.apiKey)
const openTrunk = await trunk.call<{
  docFD: number
  doc: Record<string, unknown[]>
}>('openDoc', docId)
const fd = openTrunk.docFD
console.log(`openDoc: docFD=${fd}, meta tables: ${Object.keys(openTrunk.doc).length}`)

// ---------- P1: parseStrings ----------
// "5" is too weak a test: the engine's own usertypes coercion parses plain numeric
// strings regardless. The Node-side ValueParser (what parseStrings gates) handles the
// richer formats — currency "$5", thousands "1,234" — which the engine stores as AltText.

section('P1 — parseStrings over WS')
const noParse = await trunk.call<{ retValues: number[] }>('applyUserActions', fd, [
  ['AddRecord', 'T1', null, { N: '$5' }]
])
const withParse = await trunk.call<{ retValues: number[] }>(
  'applyUserActions',
  fd,
  [['AddRecord', 'T1', null, { N: '$5' }]],
  { parseStrings: true }
)
const typed = await rest<{ records: Array<{ id: number; fields: Record<string, unknown> }> }>(
  'GET',
  `/docs/${docId}/tables/T1/records?cellFormat=typed`
)
const row1 = typed.records.find((r) => r.id === noParse.retValues[0])
const row2 = typed.records.find((r) => r.id === withParse.retValues[0])
console.log(`no parseStrings:  N="$5" stored as`, JSON.stringify(row1?.fields.N))
console.log(`parseStrings:true N="$5" stored as`, JSON.stringify(row2?.fields.N))
console.log(
  `verdict: ${row1?.fields.N === '$5' && row2?.fields.N === 5 ? 'TRAP CONFIRMED — ws.ts must hardcode parseStrings:true' : 'UNEXPECTED — investigate'}`
)

// ---------- A2: error envelope ----------

section('A2 — WS sandbox-error envelope (raw frame)')
const badUpdate = await trunk.callRaw('applyUserActions', fd, [
  ['UpdateRecord', 'T1', 99999, { N: 1 }]
])
console.log('UpdateRecord on missing row →', JSON.stringify(badUpdate, null, 2))
const badTable = await trunk.callRaw('applyUserActions', fd, [
  ['AddRecord', 'NoSuchTable', null, { X: 1 }]
])
console.log('AddRecord on missing table →', JSON.stringify(badTable, null, 2))

// ---------- A3: bundling + one-call undo ----------

section('A3 — startBundle → 2 applies → stopBundle → one-call undo by id+hash')
await trunk.call('startBundleUserActions', fd)
const b1 = await trunk.call<{ actionNum: number; actionHash: string; isModification: boolean }>(
  'applyUserActions',
  fd,
  [['AddRecord', 'T1', null, { N: 100 }]],
  { parseStrings: true }
)
const b2 = await trunk.call<{ actionNum: number; actionHash: string }>(
  'applyUserActions',
  fd,
  [['AddRecord', 'T1', null, { N: 200 }]],
  { parseStrings: true }
)
await trunk.call('stopBundleUserActions', fd)
console.log(`bundle: actionNums=[${b1.actionNum},${b2.actionNum}], hashes captured`)

const before = await rest<{ records: unknown[] }>('GET', `/docs/${docId}/tables/T1/records`)
const undoRes = await trunk.callRaw(
  'applyUserActionsById',
  fd,
  [b1.actionNum, b2.actionNum],
  [b1.actionHash, b2.actionHash],
  true
)
const after = await rest<{ records: unknown[] }>('GET', `/docs/${docId}/tables/T1/records`)
console.log(
  `records before undo: ${before.records.length}, after: ${after.records.length} (expect -2)`
)
console.log(
  `undo result: actionNum=${(undoRes.data as { actionNum: number })?.actionNum}, error=${undoRes.error ?? 'none'}`
)

const badHash = await trunk.callRaw(
  'applyUserActionsById',
  fd,
  [b1.actionNum],
  ['0000000000000000000000000000000000000000'],
  true
)
console.log(`hash-mismatch undo → error: ${JSON.stringify(badHash.error)}`)

// ---------- S1: .pyi enrichment value (before V4 so a fork-lane hiccup can't mask it) ----------

section('S1 — fetchPythonCode vs _grist_Tables_column widgetOptions')
const pythonCode = await trunk.call<string>('fetchPythonCode', fd)
const t1Section = pythonCode
  .split('\n')
  .filter((l) => /class T1|N\s*=|C\s*=|R\s*=/.test(l))
  .join('\n')
console.log(`python code (T1 column lines):\n${t1Section}`)
const metaCols = openTrunk.doc._grist_Tables_column as
  | [string, string, number[], Record<string, unknown[]>]
  | undefined
if (metaCols) {
  const cols = metaCols[3]
  const ids = cols.colId as string[]
  const widgetOptions = cols.widgetOptions as string[]
  const types = cols.type as string[]
  ids.forEach((id, i) => {
    if (['N', 'C', 'R'].includes(id)) {
      console.log(`meta: ${id} type=${types[i]} widgetOptions=${widgetOptions[i]}`)
    }
  })
}

// ---------- V4: fork lane ----------

section('V4 — fork → apply → raw [E] scan → getFormulaError → REST DELETE')
const fork = await trunk.call<{ forkId: string; docId: string; urlId: string }>('fork', fd)
console.log(`fork: ${JSON.stringify(fork)}`)

const openFork = await trunk.call<{ docFD: number }>('openDoc', fork.docId)
const ffd = openFork.docFD
await trunk.call(
  'applyUserActions',
  ffd,
  [
    [
      'AddTable',
      'T2',
      [
        { id: 'A', type: 'Numeric', isFormula: false, formula: '' },
        { id: 'Bad', type: 'Any', isFormula: true, formula: 'unknown_variable + 1' }
      ]
    ],
    ['AddRecord', 'T2', null, { A: 1 }]
  ],
  { parseStrings: true }
)
const fetched = await trunk.call<{ tableData: [string, string, number[], Record<string, unknown[]>] }>(
  'fetchTable',
  ffd,
  'T2',
  true
)
const colValues = fetched.tableData[3]
const errCells: Array<{ col: string; rowIdx: number; cell: unknown }> = []
for (const [col, values] of Object.entries(colValues)) {
  values.forEach((v, i) => {
    if (Array.isArray(v) && v[0] === 'E') errCells.push({ col, rowIdx: i, cell: v })
  })
}
console.log(`raw fetchTable error cells: ${JSON.stringify(errCells)}`)
const rowId = fetched.tableData[2][errCells[0]?.rowIdx ?? 0]
const fe = await trunk.call<unknown>('getFormulaError', ffd, 'T2', 'Bad', rowId)
console.log(`getFormulaError → ${JSON.stringify(fe).slice(0, 300)}`)

const trunkTables = await rest<{ tables: Array<{ id: string }> }>('GET', `/docs/${docId}/tables`)
console.log(
  `trunk isolation: T2 on trunk? ${trunkTables.tables.some((t) => t.id === 'T2')} (expect false)`
)

// Close our handle on the fork before deleting it — deleting a doc that this same
// socket holds open is what we want to AVOID in validate.ts, so prove the clean order.
await trunk.call('closeDoc', ffd)
await rest('DELETE', `/docs/${fork.docId}`)

// GET /docs/:forkId after deletion resolves the composite id against the trunk, so it
// is NOT a reliable deletion check. The reliable checks: openDoc fails, and the trunk's
// forks list no longer carries the fork row.
const reopen = await trunk.callRaw('openDoc', fork.docId)
console.log(
  `openDoc(fork) after DELETE → ${reopen.error ? `error: ${reopen.error}` : 'UNEXPECTED SUCCESS'}`
)

// ---------- cleanup ----------

trunk.close()
await rest('DELETE', `/workspaces/${wsId}`)
console.log('\ncleanup: workspace deleted. Probes complete.')
