/**
 * The CRM ship proof — the full product driven END TO END through the real
 * stdio server (`bun src/bin.ts`), exactly as Claude Desktop drives it:
 * SDK client → MCP stdio → tool cores → WS/REST → live Grist.
 *
 * One continuous scenario, in order: create a document; build a three-table
 * CRM with references, choices, a formula column and a page in ONE apply;
 * load related records; read it back through all query lanes; check the
 * schema view; dry-run a broken spec on a fork (validate); force a mid-spec
 * failure and prove the one-call compensating rollback leaves the data
 * untouched; then undo a later apply via its token. Tests share state and
 * MUST run in file order (bun test guarantees declaration order).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { type GristEnv, getEnv } from '../src/env.js'
import { createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

const T = 60_000

let env: GristEnv
let client: Client
let wsId: number
let docId: string
let companyIds: Record<string, number> = {}
let buildToken: { actionNums: number[]; actionHashes: string[] }

/**
 * Call a tool over stdio. A thrown failure arrives as isError text and is
 * rethrown; a REPORTED failure (apply mode's `success: false`, rolled back) is
 * also flagged isError but still carries the report, which is returned. Every
 * report must ride BOTH channels (SDK docs pattern): structuredContent for
 * typed clients, identical JSON as text for backwards compatibility.
 */
async function call<R>(name: string, args: Record<string, unknown>): Promise<R> {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
  if (result.isError && !result.structuredContent) throw new Error(text)
  const parsed = JSON.parse(text) as R
  if (JSON.stringify(result.structuredContent) !== JSON.stringify(parsed)) {
    throw new Error(`${name}: structuredContent diverges from the text content JSON`)
  }
  if (result.isError && (parsed as { success?: boolean }).success !== false) {
    throw new Error(`${name}: isError set on a report that does not say success:false`)
  }
  return parsed
}

interface ApplyReport {
  success: boolean
  applied?: Array<{
    op: string
    actionNum: number
    resolvedViewRef?: number
    resolvedSectionRefs?: number[]
  }>
  undoToken?: { actionNums: number[]; actionHashes: string[] }
  partial?: boolean
  failedOpIndex?: number
  reverted?: { attempted: boolean; reverted: boolean; note: string }
  validation?: {
    ok: boolean
    structuralError: string | null
    formulaErrors: Array<{
      tableId?: string
      colId?: string
      message?: string
      traceback?: string
      count?: number
      rowIds?: number[]
    }>
    scannedTables: string[]
  }
  undoResult?: { reverted: boolean }
  message: string
}

interface QueryReport {
  via: 'records' | 'sql' | 'local'
  records: Array<Record<string, unknown>>
  rowCount: number
}

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsE2E')
  client = new Client({ name: 'e2e-crm', version: '0.0.0' })
  await client.connect(
    new StdioClientTransport({
      command: 'bun',
      args: ['src/bin.ts'],
      env: { ...process.env, GRIST_URL: env.baseUrl, GRIST_API_KEY: env.apiKey } as Record<
        string,
        string
      >
    })
  )
}, 120_000)

afterAll(async () => {
  await client?.close()
  await deleteWorkspace(env, wsId)
})

describe('CRM end to end over stdio', () => {
  test(
    'create the document',
    async () => {
      const r = await call<{ success: boolean; docId: string }>('grist_create_document', {
        name: 'E2E CRM',
        workspaceId: wsId
      })
      expect(r.success).toBe(true)
      docId = r.docId
      expect(docId).toMatch(/^[1-9A-HJ-NP-Za-km-z]{22}$/)
    },
    T
  )

  test(
    'one apply builds the CRM: 3 tables, refs, choices, a formula, records, a page',
    async () => {
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'add_table',
            tableId: 'Companies',
            columns: [
              { colId: 'Name', type: 'Text' },
              { colId: 'Industry', type: 'Choice', choices: ['Retail', 'Software', 'Media'] },
              { colId: 'Website', type: 'Text' }
            ]
          },
          {
            op: 'add_table',
            tableId: 'Contacts',
            columns: [
              { colId: 'Name', type: 'Text' },
              { colId: 'Email', type: 'Text' },
              { colId: 'Company', type: 'Ref:Companies', visibleCol: 'Name' }
            ]
          },
          {
            op: 'add_table',
            tableId: 'Deals',
            columns: [
              { colId: 'Title', type: 'Text' },
              { colId: 'Company', type: 'Ref:Companies', visibleCol: 'Name' },
              { colId: 'Amount', type: 'Numeric' },
              { colId: 'Stage', type: 'Choice', choices: ['Lead', 'Won', 'Lost'] },
              { colId: 'CloseDate', type: 'Date' },
              {
                colId: 'Weighted',
                formula: "$Amount * (1.0 if $Stage == 'Won' else 0.0 if $Stage == 'Lost' else 0.3)"
              }
            ]
          },
          {
            op: 'add_records',
            tableId: 'Companies',
            records: [
              { Name: 'Acme', Industry: 'Retail', Website: 'https://acme.example' },
              { Name: 'Globex', Industry: 'Software' },
              { Name: 'Initech', Industry: 'Software' }
            ]
          },
          {
            op: 'create_page',
            name: 'Pipeline',
            widgets: [
              { tableId: 'Deals', widgetType: 'grid', title: 'Open deals' },
              { tableId: 'Companies', widgetType: 'card_list' }
            ],
            layout: [{ widget: 0 }, { widget: 1 }]
          }
        ]
      })
      expect(r.success).toBe(true)
      expect(r.undoToken?.actionNums.length).toBeGreaterThanOrEqual(3)
      expect(r.undoToken?.actionNums.length).toBe(r.undoToken?.actionHashes.length ?? -1)
      const page = r.applied?.find((s) => s.op === 'create_page')
      expect(page?.resolvedViewRef).toBeGreaterThan(0)
      expect(page?.resolvedSectionRefs?.length).toBe(2)
      buildToken = r.undoToken as typeof buildToken
    },
    T
  )

  test(
    'load related data: refs by row id via upsert + adds',
    async () => {
      const companies = await call<QueryReport>('grist_query', {
        docId,
        tableId: 'Companies',
        columns: ['Name']
      })
      expect(companies.via).toBe('records')
      companyIds = Object.fromEntries(companies.records.map((c) => [String(c.Name), Number(c.id)]))
      expect(Object.keys(companyIds).sort()).toEqual(['Acme', 'Globex', 'Initech'])

      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'upsert_records',
            tableId: 'Contacts',
            records: [
              {
                require: { Email: 'jane@acme.example' },
                fields: { Name: 'Jane', Company: companyIds.Acme }
              },
              {
                require: { Email: 'sam@globex.example' },
                fields: { Name: 'Sam', Company: companyIds.Globex }
              }
            ]
          },
          {
            op: 'add_records',
            tableId: 'Deals',
            records: [
              {
                Title: 'Acme renewal',
                Company: companyIds.Acme,
                Amount: 12000,
                Stage: 'Won',
                CloseDate: '2026-06-30'
              },
              {
                Title: 'Acme expansion',
                Company: companyIds.Acme,
                Amount: 8000,
                Stage: 'Lead',
                CloseDate: '2026-09-15'
              },
              {
                Title: 'Globex pilot',
                Company: companyIds.Globex,
                Amount: 5000,
                Stage: 'Lost',
                CloseDate: '2026-05-01'
              }
            ]
          }
        ]
      })
      expect(r.success).toBe(true)
    },
    T
  )

  test(
    'records lane reads back decoded natural values (dates ISO, refs as ids, formula computed)',
    async () => {
      const r = await call<QueryReport>('grist_query', {
        docId,
        tableId: 'Deals',
        where: { Stage: 'Won' }
      })
      expect(r.via).toBe('records')
      expect(r.rowCount).toBe(1)
      const deal = r.records[0] as Record<string, unknown>
      expect(deal.Title).toBe('Acme renewal')
      expect(deal.Company).toBe(companyIds.Acme)
      expect(String(deal.CloseDate)).toStartWith('2026-06-30')
      expect(deal.Weighted).toBe(12000)
    },
    T
  )

  test(
    'sql lane answers a JOIN aggregate',
    async () => {
      const r = await call<QueryReport>('grist_query', {
        docId,
        sql:
          'select c.Name as company, sum(d.Amount) as total from Deals d ' +
          'join Companies c on c.id = d.Company group by c.Name order by total desc'
      })
      expect(r.via).toBe('sql')
      expect(r.records[0]).toEqual({ company: 'Acme', total: 20000 })
      expect(r.records[1]).toEqual({ company: 'Globex', total: 5000 })
    },
    T
  )

  test(
    'schema view: typed stubs with Literal choices + Ref classes, and the page tree',
    async () => {
      const r = await call<{
        python: string
        stubs: string
        pages?: Array<{ viewRef: number; name: string; widgets: Array<Record<string, unknown>> }>
      }>('grist_get_schema', { docId, includePages: true })
      expect(r.python).toContain('class Deals')
      expect(r.stubs).toContain("Literal['Lead', 'Won', 'Lost']")
      expect(r.stubs).toContain('Company: Companies')
      const pipeline = r.pages?.find((p) => p.name === 'Pipeline')
      expect(pipeline).toBeDefined()
      expect(pipeline?.widgets.map((w) => w.tableId)).toEqual(['Deals', 'Companies'])
      expect(pipeline?.widgets[0]?.title).toBe('Open deals')
      expect(pipeline?.widgets[1]?.widgetType).toBe('card_list')
    },
    T
  )

  test(
    'validate mode reports a real traceback from a fork and writes nothing',
    async () => {
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        mode: 'validate',
        operations: [
          {
            op: 'add_table',
            tableId: 'Forecast',
            columns: [{ colId: 'Broken', formula: 'undefined_symbol + $id' }]
          },
          { op: 'add_records', tableId: 'Forecast', records: [{}] }
        ]
      })
      // success means "the validation ran"; the verdict lives in validation.ok.
      expect(r.success).toBe(true)
      expect(r.validation?.ok).toBe(false)
      const fe = r.validation?.formulaErrors[0]
      expect(`${fe?.message}${fe?.traceback}`).toContain('undefined_symbol')
      expect(fe?.traceback).toContain('NameError')
      // Grouped per (table, column, exception) over the stdio round-trip: one row, counted.
      expect(r.validation?.formulaErrors).toHaveLength(1)
      expect(fe?.count).toBe(1)
      expect(fe?.rowIds).toHaveLength(1)

      const schema = await call<{ python: string }>('grist_get_schema', { docId })
      expect(schema.python).not.toContain('Forecast')
    },
    T
  )

  test(
    'consecutive data ops share one engine apply: a failing batch-mate takes nothing with it',
    async () => {
      const before = await call<QueryReport>('grist_query', { docId, tableId: 'Deals' })

      // add_records + update_records are both data ops → ONE atomic applyUserActions.
      // The bad update fails the whole batch, so the add never lands and there is
      // nothing to roll back — stronger than per-op semantics, and reported honestly.
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'add_records',
            tableId: 'Deals',
            records: [{ Title: 'Doomed deal', Amount: 999, Stage: 'Lead' }]
          },
          {
            op: 'update_records',
            tableId: 'Deals',
            updates: [{ id: 99999, fields: { Amount: 1 } }]
          }
        ]
      })
      expect(r.success).toBe(false)
      expect(r.partial).toBe(false)
      expect(r.reverted?.note).toContain('nothing to undo')

      const after = await call<QueryReport>('grist_query', { docId, tableId: 'Deals' })
      expect(after.rowCount).toBe(before.rowCount)
      expect(after.records.map((d) => d.Title)).not.toContain('Doomed deal')
    },
    T
  )

  test(
    'mid-spec failure ACROSS batches: compensating rollback reverts the committed ones',
    async () => {
      const before = await call<QueryReport>('grist_query', { docId, tableId: 'Deals' })

      // A schema op between the data ops splits the batches, so the add COMMITS
      // before the bad update fails — the compensating rollback must revert both
      // the committed add and the committed column, in one history action.
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'add_records',
            tableId: 'Deals',
            records: [{ Title: 'Doomed deal', Amount: 999, Stage: 'Lead' }]
          },
          { op: 'add_column', tableId: 'Deals', column: { colId: 'Doomed', type: 'Text' } },
          {
            op: 'update_records',
            tableId: 'Deals',
            updates: [{ id: 99999, fields: { Amount: 1 } }]
          }
        ]
      })
      expect(r.success).toBe(false)
      expect(r.partial).toBe(true)
      expect(r.failedOpIndex).toBe(2)
      expect(r.reverted?.reverted).toBe(true)

      const after = await call<QueryReport>('grist_query', { docId, tableId: 'Deals' })
      expect(after.rowCount).toBe(before.rowCount)
      expect(after.records.map((d) => d.Title)).not.toContain('Doomed deal')
      const schema = await call<{ stubs: string }>('grist_get_schema', { docId })
      expect(schema.stubs).not.toContain('Doomed')
    },
    T
  )

  test(
    'undo mode reverts a whole apply via its token — schema and data together',
    async () => {
      const applied = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          { op: 'add_column', tableId: 'Deals', column: { colId: 'Notes', type: 'Text' } },
          {
            op: 'update_where',
            tableId: 'Deals',
            where: { Stage: 'Lead' },
            set: { Notes: 'call back' }
          }
        ]
      })
      expect(applied.success).toBe(true)

      const undo = await call<ApplyReport>('grist_apply_spec', {
        docId,
        mode: 'undo',
        undoToken: applied.undoToken
      })
      expect(undo.success).toBe(true)
      expect(undo.undoResult?.reverted).toBe(true)

      const schema = await call<{ stubs: string }>('grist_get_schema', { docId })
      expect(schema.stubs).not.toContain('Notes')
    },
    T
  )

  test(
    'the original build token still stands: the whole CRM is one reversible unit',
    async () => {
      // Not executed against the doc we keep asserting on — prove it on the wire
      // by validating the token is intact and parallel. (A full build-undo is
      // exercised at the tool level in apply-spec tests; here the token's
      // provenance through stdio JSON round-trips is what e2e adds.)
      expect(buildToken.actionNums.length).toBe(buildToken.actionHashes.length)
      expect(buildToken.actionNums.every((n) => Number.isInteger(n) && n > 0)).toBe(true)
      expect(buildToken.actionHashes.every((h) => /^[0-9a-f]{40,64}$/i.test(h))).toBe(true)
    },
    T
  )
})
