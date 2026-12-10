/**
 * The ARCHITECT ship proof — a sophisticated multi-page document driven END TO
 * END through the real stdio server (`bun src/bin.ts`), exactly as Claude
 * Desktop drives it: SDK client → MCP stdio → tool cores → WS/REST → live Grist.
 *
 * Where e2e-crm.test.ts proves the transactional spine (bundling, rollback,
 * undo), this file proves the DOCUMENT-DESIGN surface a real architect needs:
 *
 *  - four related tables with Ref/RefList/Choice/ChoiceList/Date/Bool columns,
 *    cross-table lookupRecords formulas, and readable Ref displays (visibleCol)
 *  - column FORMATTING via widgetOptions: currency, percent, decimals, date
 *    format, alignment, wrap, hyperlink/markdown/switch/checkbox widgets,
 *    per-choice colours, header colours
 *  - two pages with WIDGET LINKING: a 3-deep cursor chain (Clients → Projects →
 *    Tasks), an unlinked sidebar, and two widgets on the SAME table linked to one
 *    source through DIFFERENT Ref columns (linkVia)
 *  - a 2-level layout with row heights and column widths
 *  - set_page reconciliation that retitles, unlinks, re-links, drops a widget and
 *    mints a form in one op, and the undo that puts it all back
 *  - CONDITIONAL FORMATTING (cell rules, row rules), a summary + chart dashboard
 *    with per-widget columns/sort/filters and a same-record detail card, read back
 *    through get_schema includeColumns, and undone as one unit
 *
 * Every wire fact is verified INDEPENDENTLY of the code under test: the meta
 * tables (_grist_Tables_column, _grist_Views_section, _grist_Views) are read
 * back over plain REST, never through the tools. Tests share state and MUST run
 * in file order (bun test guarantees declaration order).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

const T = 60_000

let env: GristEnv
let client: Client
let wsId: number
let docId: string

/** Meta row ids the build produces — resolved once, asserted against everywhere. */
let tableRef: Record<string, number> = {}
let colRef: Record<string, number> = {} // "Table.col" → _grist_Tables_column id
let portfolio: { viewRef: number; sections: number[] }
let team: { viewRef: number; sections: number[] }
const ids = {
  clients: {} as Record<string, number>,
  people: {} as Record<string, number>,
  projects: {} as Record<string, number>
}
let reconcileToken: { actionNums: number[]; actionHashes: string[] }
let dashboardToken: { actionNums: number[]; actionHashes: string[] }

async function call<R>(name: string, args: Record<string, unknown>): Promise<R> {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
  if (result.isError && !result.structuredContent) throw new Error(text)
  const parsed = JSON.parse(text) as R
  if (JSON.stringify(result.structuredContent) !== JSON.stringify(parsed)) {
    throw new Error(`${name}: structuredContent diverges from the text content JSON`)
  }
  return parsed
}

interface ApplyReport {
  success: boolean
  applied?: Array<{
    op: string
    resolvedViewRef?: number
    resolvedSectionRefs?: number[]
    resolvedWidgetTables?: string[]
  }>
  undoToken?: { actionNums: number[]; actionHashes: string[] }
  validation?: {
    ok: boolean
    structuralError: string | null
    formulaErrors: Array<{ tableId?: string; colId?: string; message?: string; traceback?: string }>
  }
  undoResult?: { reverted: boolean }
  message: string
}

interface QueryReport {
  via: string
  records: Array<Record<string, unknown>>
  rowCount: number
}

interface SchemaReport {
  python: string
  stubs: string
  pages?: Array<{
    viewRef: number
    name: string
    widgets: Array<{
      sectionRef: number
      tableId: string
      widgetType: string
      title: string
      groupBy?: string[]
      linkTo?: number
      linkVia?: string
    }>
  }>
}

type MetaRow = { id: number; fields: Record<string, unknown> }

/** Narrow an optional lookup, naming what was expected — the assertion the test would fail on anyway. */
function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`expected ${what}`)
  return value
}

/** The Portfolio page's _grist_Views row, read fresh. */
async function portfolioView(): Promise<MetaRow> {
  return must(
    (await meta('_grist_Views')).find((v) => v.id === portfolio.viewRef),
    'the Portfolio view'
  )
}

/** Plain REST read of a meta table — the independent witness, never the code under test. */
async function meta(table: string): Promise<MetaRow[]> {
  const res = await rest<{ records: MetaRow[] }>(
    env,
    'GET',
    `/docs/${docId}/tables/${table}/records`
  )
  return res.records ?? []
}

async function widgetOptions(table: string, col: string): Promise<Record<string, unknown>> {
  const row = (await meta('_grist_Tables_column')).find(
    (c) => c.fields.parentId === tableRef[table] && c.fields.colId === col
  )
  if (!row) throw new Error(`no column ${table}.${col}`)
  const raw = String(row.fields.widgetOptions ?? '')
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

async function section(sectionRef: number): Promise<Record<string, unknown>> {
  const row = (await meta('_grist_Views_section')).find((s) => s.id === sectionRef)
  if (!row) throw new Error(`no section ${sectionRef}`)
  return row.fields
}

async function refreshRefs(): Promise<void> {
  tableRef = Object.fromEntries(
    (await meta('_grist_Tables')).map((t) => [String(t.fields.tableId), t.id])
  )
  const byRef = Object.fromEntries(Object.entries(tableRef).map(([k, v]) => [v, k]))
  colRef = Object.fromEntries(
    (await meta('_grist_Tables_column')).map((c) => [
      `${byRef[Number(c.fields.parentId)]}.${String(c.fields.colId)}`,
      c.id
    ])
  )
}

const money = { numMode: 'currency', currency: 'GBP', decimals: 2, alignment: 'right' }

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsArch')
  client = new Client({ name: 'e2e-architect', version: '0.0.0' })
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

describe('Architect end to end over stdio', () => {
  test(
    'create the document',
    async () => {
      const r = await call<{ success: boolean; docId: string }>('grist_create_document', {
        name: 'E2E Portfolio',
        workspaceId: wsId
      })
      expect(r.success).toBe(true)
      docId = r.docId
    },
    T
  )

  test(
    'ONE apply: 4 tables, refs + displays, formatted columns, lookup formulas, 2 linked pages',
    async () => {
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'add_table',
            tableId: 'Clients',
            columns: [
              {
                colId: 'Name',
                type: 'Text',
                widgetOptions: {
                  fontBold: true,
                  headerFillColor: '#16B378',
                  headerTextColor: '#FFFFFF'
                }
              },
              {
                colId: 'Tier',
                type: 'Choice',
                choices: ['Gold', 'Silver', 'Bronze'],
                widgetOptions: {
                  choiceOptions: {
                    Gold: { fillColor: '#FFD700', textColor: '#000000', fontBold: true },
                    Silver: { fillColor: '#C0C0C0' },
                    Bronze: { fillColor: '#CD7F32', textColor: '#FFFFFF' }
                  }
                }
              },
              {
                colId: 'Region',
                type: 'Choice',
                choices: ['EMEA', 'AMER', 'APAC'],
                widgetOptions: { alignment: 'center' }
              },
              { colId: 'Website', type: 'Text', widgetOptions: { widget: 'HyperLink' } },
              { colId: 'Notes', type: 'Text', widgetOptions: { widget: 'Markdown', wrap: true } }
            ]
          },
          {
            op: 'add_table',
            tableId: 'People',
            columns: [
              { colId: 'Name', type: 'Text' },
              { colId: 'Email', type: 'Text' },
              { colId: 'Role', type: 'Choice', choices: ['PM', 'Engineer', 'Designer'] },
              { colId: 'Active', type: 'Bool', widgetOptions: { widget: 'Switch' } }
            ]
          },
          {
            op: 'add_table',
            tableId: 'Projects',
            columns: [
              { colId: 'Name', type: 'Text', label: 'Project name' },
              { colId: 'Client', type: 'Ref:Clients', visibleCol: 'Name' },
              { colId: 'Lead', type: 'Ref:People', visibleCol: 'Name' },
              {
                colId: 'Status',
                type: 'Choice',
                choices: ['Planned', 'Active', 'On hold', 'Done'],
                widgetOptions: {
                  choiceOptions: {
                    Active: { fillColor: '#B1FFE2', textColor: '#0A5438' },
                    'On hold': { fillColor: '#FFE7B1' },
                    Done: { fillColor: '#E8E8E8', fontStrikethrough: true }
                  }
                }
              },
              { colId: 'Budget', type: 'Numeric', widgetOptions: money },
              {
                colId: 'Start',
                type: 'Date',
                widgetOptions: { dateFormat: 'DD/MM/YYYY', alignment: 'center' }
              },
              {
                colId: 'Tags',
                type: 'ChoiceList',
                choices: ['urgent', 'client-facing', 'internal']
              },
              {
                colId: 'Spent',
                type: 'Numeric',
                formula: 'SUM(Tasks.lookupRecords(Project=$id).Cost)',
                widgetOptions: money
              },
              {
                colId: 'Remaining',
                type: 'Numeric',
                formula: '$Budget - $Spent',
                widgetOptions: money
              },
              {
                colId: 'PctSpent',
                type: 'Numeric',
                formula: '$Spent / $Budget if $Budget else 0',
                widgetOptions: { numMode: 'percent', decimals: 1 }
              },
              {
                colId: 'OpenTasks',
                type: 'Int',
                formula: 'len([t for t in Tasks.lookupRecords(Project=$id) if not t.Done])'
              },
              {
                colId: 'Health',
                type: 'Text',
                formula:
                  '"Over budget" if $Spent > $Budget else ("Late" if any(t.Overdue for t in Tasks.lookupRecords(Project=$id)) else "OK")'
              }
            ]
          },
          {
            op: 'add_table',
            tableId: 'Tasks',
            columns: [
              { colId: 'Title', type: 'Text', widgetOptions: { wrap: true } },
              { colId: 'Project', type: 'Ref:Projects', visibleCol: 'Name' },
              { colId: 'Assignee', type: 'Ref:People', visibleCol: 'Name' },
              { colId: 'Reviewer', type: 'Ref:People', visibleCol: 'Email' },
              { colId: 'Status', type: 'Choice', choices: ['Todo', 'Doing', 'Done'] },
              { colId: 'Cost', type: 'Numeric', widgetOptions: money },
              { colId: 'Due', type: 'Date', widgetOptions: { dateFormat: 'DD/MM/YYYY' } },
              { colId: 'Done', type: 'Bool', widgetOptions: { widget: 'CheckBox' } },
              {
                colId: 'Overdue',
                type: 'Bool',
                formula: 'bool($Due) and not $Done and $Due < DATE(2026, 9, 2)'
              }
            ]
          },
          {
            op: 'add_records',
            tableId: 'Clients',
            records: [
              {
                Name: 'Acme',
                Tier: 'Gold',
                Region: 'EMEA',
                Website: 'https://acme.example',
                Notes: '**Key** account'
              },
              { Name: 'Globex', Tier: 'Silver', Region: 'AMER' },
              { Name: 'Initech', Tier: 'Bronze', Region: 'APAC' }
            ]
          },
          {
            op: 'add_records',
            tableId: 'People',
            records: [
              { Name: 'Ada', Email: 'ada@example.com', Role: 'PM', Active: true },
              { Name: 'Linus', Email: 'linus@example.com', Role: 'Engineer', Active: true },
              { Name: 'Grace', Email: 'grace@example.com', Role: 'Designer', Active: false }
            ]
          },
          {
            op: 'create_page',
            name: 'Portfolio',
            widgets: [
              { tableId: 'Clients', widgetType: 'grid', title: 'Clients' },
              { tableId: 'Projects', widgetType: 'grid', title: 'Projects for client', linkTo: 0 },
              { tableId: 'Tasks', widgetType: 'grid', title: 'Tasks for project', linkTo: 1 },
              { tableId: 'People', widgetType: 'card_list', title: 'Team' }
            ],
            layout: [{ widget: 0 }, { columns: [1, 3], sizes: [3, 1] }, { widget: 2, size: 2 }]
          },
          {
            op: 'create_page',
            name: 'Team',
            widgets: [
              { tableId: 'People', widgetType: 'grid', title: 'People' },
              {
                tableId: 'Tasks',
                widgetType: 'grid',
                title: 'Assigned',
                linkTo: 0,
                linkVia: 'Assignee'
              },
              {
                tableId: 'Tasks',
                widgetType: 'grid',
                title: 'Reviewing',
                linkTo: 0,
                linkVia: 'Reviewer'
              }
            ],
            layout: [{ widget: 0 }, { columns: [1, 2] }]
          }
        ]
      })
      expect(r.message).not.toContain('failed')
      expect(r.success).toBe(true)
      const pages = (r.applied ?? []).filter((s) => s.op === 'create_page')
      expect(pages.length).toBe(2)
      const [p0, p1] = pages
      portfolio = {
        viewRef: must(p0?.resolvedViewRef, 'Portfolio viewRef'),
        sections: must(p0?.resolvedSectionRefs, 'Portfolio sectionRefs')
      }
      team = {
        viewRef: must(p1?.resolvedViewRef, 'Team viewRef'),
        sections: must(p1?.resolvedSectionRefs, 'Team sectionRefs')
      }
      expect(portfolio.sections.length).toBe(4)
      expect(team.sections.length).toBe(3)
      await refreshRefs()
    },
    T
  )

  test(
    'REST witness: widgetOptions landed verbatim — currency, percent, date, choice colours, widgets',
    async () => {
      expect(await widgetOptions('Projects', 'Budget')).toEqual(money)
      expect(await widgetOptions('Projects', 'Spent')).toEqual(money)
      expect(await widgetOptions('Projects', 'PctSpent')).toEqual({
        numMode: 'percent',
        decimals: 1
      })
      expect(await widgetOptions('Projects', 'Start')).toEqual({
        dateFormat: 'DD/MM/YYYY',
        alignment: 'center'
      })
      expect(await widgetOptions('Clients', 'Website')).toEqual({ widget: 'HyperLink' })
      expect(await widgetOptions('Clients', 'Notes')).toEqual({ widget: 'Markdown', wrap: true })
      expect(await widgetOptions('People', 'Active')).toEqual({ widget: 'Switch' })
      expect(await widgetOptions('Tasks', 'Done')).toEqual({ widget: 'CheckBox' })
      expect(await widgetOptions('Clients', 'Name')).toEqual({
        fontBold: true,
        headerFillColor: '#16B378',
        headerTextColor: '#FFFFFF'
      })
      const tier = await widgetOptions('Clients', 'Tier')
      expect(tier.choices).toEqual(['Gold', 'Silver', 'Bronze'])
      expect((tier.choiceOptions as Record<string, unknown>).Gold).toEqual({
        fillColor: '#FFD700',
        textColor: '#000000',
        fontBold: true
      })
      const status = await widgetOptions('Projects', 'Status')
      expect(status.choices).toEqual(['Planned', 'Active', 'On hold', 'Done'])
      expect(
        (status.choiceOptions as Record<string, Record<string, unknown>>).Done?.fontStrikethrough
      ).toBe(true)
      expect((await widgetOptions('Projects', 'Tags')).choices).toEqual([
        'urgent',
        'client-facing',
        'internal'
      ])
    },
    T
  )

  test(
    'REST witness: every Ref column has a readable display wired (visibleCol + displayCol)',
    async () => {
      const cols = await meta('_grist_Tables_column')
      const check = (table: string, col: string, target: string, shown: string) => {
        const c = must(
          cols.find((x) => x.id === colRef[`${table}.${col}`]),
          `${table}.${col}`
        )
        expect(c.fields.type).toBe(`Ref:${target}`)
        expect(c.fields.visibleCol).toBe(colRef[`${target}.${shown}`])
        const display = cols.find((x) => x.id === c.fields.displayCol)
        expect(String(display?.fields.colId)).toStartWith('gristHelper_Display')
        expect(display?.fields.formula).toBe(`$${col}.${shown}`)
      }
      check('Projects', 'Client', 'Clients', 'Name')
      check('Projects', 'Lead', 'People', 'Name')
      check('Tasks', 'Project', 'Projects', 'Name')
      check('Tasks', 'Assignee', 'People', 'Name')
      check('Tasks', 'Reviewer', 'People', 'Email')
    },
    T
  )

  test(
    'REST witness: the Portfolio cursor chain Clients → Projects → Tasks, sidebar unlinked',
    async () => {
      const [clients, projects, tasks, people] = portfolio.sections as [
        number,
        number,
        number,
        number
      ]
      const p = await section(projects)
      expect(p.linkSrcSectionRef).toBe(clients)
      expect(p.linkTargetColRef).toBe(colRef['Projects.Client'])
      expect(p.linkSrcColRef).toBe(0)
      expect(p.title).toBe('Projects for client')
      const t = await section(tasks)
      expect(t.linkSrcSectionRef).toBe(projects)
      expect(t.linkTargetColRef).toBe(colRef['Tasks.Project'])
      const s = await section(people)
      expect(s.linkSrcSectionRef).toBe(0)
      expect(s.parentKey).toBe('detail')
      expect(s.title).toBe('Team')
      expect((await section(clients)).parentKey).toBe('record')
    },
    T
  )

  test(
    'REST witness: Team page — same table twice, linked to one source via DIFFERENT Ref columns',
    async () => {
      const [people, assigned, reviewing] = team.sections as [number, number, number]
      const a = await section(assigned)
      const r = await section(reviewing)
      expect(a.linkSrcSectionRef).toBe(people)
      expect(a.linkTargetColRef).toBe(colRef['Tasks.Assignee'])
      expect(r.linkSrcSectionRef).toBe(people)
      expect(r.linkTargetColRef).toBe(colRef['Tasks.Reviewer'])
    },
    T
  )

  test(
    'REST witness: the 2-level layout with row height and column widths',
    async () => {
      const view = await portfolioView()
      const spec = JSON.parse(String(view.fields.layoutSpec)) as {
        children: Array<Record<string, unknown>>
      }
      const [clients, projects, tasks, people] = portfolio.sections as [
        number,
        number,
        number,
        number
      ]
      expect(spec.children.length).toBe(3)
      expect(spec.children[0]?.leaf).toBe(clients)
      const row = spec.children[1] as { children: Array<{ leaf: number; size?: number }> }
      expect(row.children.map((c) => c.leaf)).toEqual([projects, people])
      expect(row.children.map((c) => c.size)).toEqual([3, 1])
      expect(spec.children[2]?.leaf).toBe(tasks)
      expect(spec.children[2]?.size).toBe(2)
      expect(view.fields.name).toBe('Portfolio')
    },
    T
  )

  test(
    'load related rows by id: refs, choice lists, dates, booleans',
    async () => {
      const byName = async (table: string) => {
        const q = await call<QueryReport>('grist_query', {
          docId,
          tableId: table,
          columns: ['Name']
        })
        return Object.fromEntries(q.records.map((r) => [String(r.Name), Number(r.id)]))
      }
      ids.clients = await byName('Clients')
      ids.people = await byName('People')
      const r1 = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'add_records',
            tableId: 'Projects',
            records: [
              {
                Name: 'Acme rebrand',
                Client: ids.clients.Acme,
                Lead: ids.people.Grace,
                Status: 'Active',
                Budget: 50000,
                Start: '2026-06-01',
                Tags: ['client-facing', 'urgent']
              },
              {
                Name: 'Acme portal',
                Client: ids.clients.Acme,
                Lead: ids.people.Linus,
                Status: 'Planned',
                Budget: 120000,
                Start: '2026-10-01',
                Tags: ['client-facing']
              },
              {
                Name: 'Globex migration',
                Client: ids.clients.Globex,
                Lead: ids.people.Linus,
                Status: 'Active',
                Budget: 30000,
                Start: '2026-03-15',
                Tags: ['internal']
              },
              {
                Name: 'Initech audit',
                Client: ids.clients.Initech,
                Lead: ids.people.Ada,
                Status: 'Done',
                Budget: 8000,
                Start: '2026-01-10'
              }
            ]
          }
        ]
      })
      expect(r1.success).toBe(true)
      ids.projects = await byName('Projects')
      const P = (name: string) => must(ids.projects[name], `project ${name}`)
      const H = (name: string) => must(ids.people[name], `person ${name}`)
      const task = (
        Title: string,
        Project: number,
        Assignee: number,
        Reviewer: number,
        Status: string,
        Cost: number,
        Due: string,
        Done: boolean
      ) => ({ Title, Project, Assignee, Reviewer, Status, Cost, Due, Done })
      const r2 = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'add_records',
            tableId: 'Tasks',
            records: [
              task(
                'Logo concepts',
                P('Acme rebrand'),
                H('Grace'),
                H('Ada'),
                'Done',
                12000,
                '2026-06-20',
                true
              ),
              task(
                'Brand guidelines',
                P('Acme rebrand'),
                H('Grace'),
                H('Ada'),
                'Doing',
                18000,
                '2026-09-30',
                false
              ),
              task(
                'Website refresh',
                P('Acme rebrand'),
                H('Linus'),
                H('Grace'),
                'Todo',
                25000,
                '2026-08-15',
                false
              ),
              task(
                'Requirements',
                P('Acme portal'),
                H('Ada'),
                H('Linus'),
                'Todo',
                5000,
                '2026-10-15',
                false
              ),
              task(
                'Data export',
                P('Globex migration'),
                H('Linus'),
                H('Ada'),
                'Done',
                9000,
                '2026-04-01',
                true
              ),
              task(
                'Cutover',
                P('Globex migration'),
                H('Linus'),
                H('Ada'),
                'Doing',
                15000,
                '2026-08-01',
                false
              ),
              task(
                'Fieldwork',
                P('Initech audit'),
                H('Ada'),
                H('Grace'),
                'Done',
                6000,
                '2026-02-01',
                true
              ),
              task(
                'Report',
                P('Initech audit'),
                H('Ada'),
                H('Grace'),
                'Done',
                1500,
                '2026-02-20',
                true
              )
            ]
          }
        ]
      })
      expect(r2.success).toBe(true)
    },
    T
  )

  test(
    'records lane: cross-table lookup formulas computed, natural values decoded',
    async () => {
      const r = await call<QueryReport>('grist_query', {
        docId,
        tableId: 'Projects',
        sort: ['Name']
      })
      expect(r.via).toBe('records')
      const by = Object.fromEntries(r.records.map((p) => [String(p.Name), p]))
      expect(by['Acme rebrand']).toMatchObject({
        Spent: 55000,
        Remaining: -5000,
        PctSpent: 1.1,
        OpenTasks: 2,
        Health: 'Over budget',
        Tags: ['client-facing', 'urgent'],
        Client: ids.clients.Acme
      })
      expect(by['Acme portal']).toMatchObject({
        Spent: 5000,
        Remaining: 115000,
        OpenTasks: 1,
        Health: 'OK'
      })
      expect(by['Globex migration']).toMatchObject({
        Spent: 24000,
        Remaining: 6000,
        PctSpent: 0.8,
        OpenTasks: 1,
        Health: 'Late'
      })
      expect(by['Initech audit']).toMatchObject({
        Spent: 7500,
        Remaining: 500,
        PctSpent: 0.9375,
        OpenTasks: 0,
        Health: 'OK'
      })
      expect(String(by['Acme rebrand']?.Start)).toStartWith('2026-06-01')

      const overdue = await call<QueryReport>('grist_query', {
        docId,
        tableId: 'Tasks',
        where: { Overdue: true }
      })
      expect(overdue.records.map((t) => t.Title).sort()).toEqual(['Cutover', 'Website refresh'])
    },
    T
  )

  test(
    'sql lane: a 3-table join with a filter on a Ref display value',
    async () => {
      const r = await call<QueryReport>('grist_query', {
        docId,
        sql:
          'select c.Name as client, p.Name as project, count(t.id) as tasks, sum(t.Cost) as cost ' +
          'from Tasks t join Projects p on p.id = t.Project join Clients c on c.id = p.Client ' +
          "where c.Tier = 'Gold' group by c.Name, p.Name order by cost desc"
      })
      expect(r.via).toBe('sql')
      expect(r.records).toEqual([
        { client: 'Acme', project: 'Acme rebrand', tasks: 3, cost: 55000 },
        { client: 'Acme', project: 'Acme portal', tasks: 1, cost: 5000 }
      ])
    },
    T
  )

  test(
    'schema view reports the pages, links and linkVia the way set_page consumes them',
    async () => {
      const r = await call<SchemaReport>('grist_get_schema', { docId, includePages: true })
      expect(r.stubs).toContain("Literal['Gold', 'Silver', 'Bronze']")
      expect(r.stubs).toContain('Client: Clients')
      expect(r.python).toContain('Tasks.lookupRecords(Project=rec.id)')
      const pf = must(
        r.pages?.find((p) => p.name === 'Portfolio'),
        'Portfolio page'
      )
      expect(pf.viewRef).toBe(portfolio.viewRef)
      // linkTo is the source widget's INDEX on the page — set_page's own vocabulary, so the
      // array can go straight back in — never a sectionRef.
      expect(pf.widgets.map((w) => w.sectionRef)).toEqual(portfolio.sections)
      expect(
        pf.widgets.map((w) => [w.tableId, w.widgetType, w.linkTo ?? null, w.linkVia ?? ''])
      ).toEqual([
        ['Clients', 'grid', null, ''],
        ['Projects', 'grid', 0, 'Client'],
        ['Tasks', 'grid', 1, 'Project'],
        ['People', 'card_list', null, '']
      ])
      const tm = must(
        r.pages?.find((p) => p.name === 'Team'),
        'Team page'
      )
      expect(tm.widgets.map((w) => w.linkVia)).toEqual([undefined, 'Assignee', 'Reviewer'])
    },
    T
  )

  test(
    'validate: a bad formula in a spec that also builds a page — traceback reported, pages op skipped, nothing written',
    async () => {
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        mode: 'validate',
        operations: [
          {
            op: 'add_column',
            tableId: 'Projects',
            column: { colId: 'BurnRate', type: 'Numeric', formula: '$Spent / ($Budget - $Budget)' }
          },
          { op: 'create_page', name: 'Burn', widgets: [{ tableId: 'Projects' }] }
        ]
      })
      expect(r.success).toBe(true)
      expect(r.validation?.ok).toBe(false)
      expect(
        r.validation?.formulaErrors.some(
          (e) => e.colId === 'BurnRate' && /ZeroDivisionError/.test(`${e.message}${e.traceback}`)
        )
      ).toBe(true)
      expect(r.message).toContain('pages op')
      expect((await meta('_grist_Views')).some((v) => v.fields.name === 'Burn')).toBe(false)
      expect(colRef['Projects.BurnRate']).toBeUndefined()
      await refreshRefs()
      expect(colRef['Projects.BurnRate']).toBeUndefined()
    },
    T
  )

  test(
    'set_page reconciles in ONE op: unlink, re-link, retitle, drop a widget, mint a form, relayout',
    async () => {
      const [clients, projects, tasks] = portfolio.sections as [number, number, number, number]
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'set_page',
            viewRef: portfolio.viewRef,
            name: 'Portfolio (review)',
            widgets: [
              { sectionRef: clients, tableId: 'Clients' },
              { sectionRef: projects, tableId: 'Projects', title: 'All projects', linkTo: null },
              {
                sectionRef: tasks,
                tableId: 'Tasks',
                title: 'Tasks for client',
                linkTo: 0,
                linkVia: 'Project'
              }
            ]
          }
        ]
      })
      // Tasks has no Ref:Clients column, so that re-link must be refused up front — nothing half-applied.
      expect(r.success).toBe(false)
      expect(r.message).toContain('Ref:Clients')
      expect((await section(projects)).linkSrcSectionRef).toBe(clients)

      const ok = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'set_page',
            viewRef: portfolio.viewRef,
            name: 'Portfolio (review)',
            widgets: [
              { sectionRef: clients, tableId: 'Clients' },
              { sectionRef: projects, tableId: 'Projects', title: 'All projects', linkTo: null },
              { sectionRef: tasks, tableId: 'Tasks', title: 'Tasks for project', linkTo: 1 },
              { tableId: 'Tasks', widgetType: 'form', title: 'Log a task' }
            ],
            layout: [{ columns: [0, 1] }, { columns: [2, 3], sizes: [2, 1] }]
          }
        ]
      })
      expect(ok.success).toBe(true)
      reconcileToken = must(ok.undoToken, 'undoToken')
      const refs = ok.applied?.[0]?.resolvedSectionRefs ?? []
      expect(refs.length).toBe(4)
      const form = must(
        refs.find((s) => !portfolio.sections.includes(s)),
        'the new form section'
      )
      expect((await section(form)).parentKey).toBe('form')
      expect((await section(projects)).linkSrcSectionRef).toBe(0)
      expect((await section(projects)).title).toBe('All projects')
      expect((await section(tasks)).linkSrcSectionRef).toBe(projects)
      const sections = await meta('_grist_Views_section')
      expect(sections.some((s) => s.id === portfolio.sections[3])).toBe(false)
      const view = await portfolioView()
      expect(view.fields.name).toBe('Portfolio (review)')
      const spec = JSON.parse(String(view.fields.layoutSpec)) as {
        children: Array<{ children: Array<{ leaf: number; size?: number }> }>
      }
      expect(spec.children[0]?.children.map((c) => c.leaf)).toEqual([clients, projects])
      expect(spec.children[1]?.children.map((c) => [c.leaf, c.size])).toEqual([
        [tasks, 2],
        [form, 1]
      ])
    },
    T
  )

  test(
    'undo of the reconcile restores the link, the title, the dropped widget and the layout',
    async () => {
      const undo = await call<ApplyReport>('grist_apply_spec', {
        docId,
        mode: 'undo',
        undoToken: reconcileToken
      })
      expect(undo.success).toBe(true)
      expect(undo.undoResult?.reverted).toBe(true)
      const [clients, projects, tasks, people] = portfolio.sections as [
        number,
        number,
        number,
        number
      ]
      expect((await section(projects)).linkSrcSectionRef).toBe(clients)
      expect((await section(projects)).title).toBe('Projects for client')
      expect((await section(people)).parentKey).toBe('detail')
      expect((await section(tasks)).linkSrcSectionRef).toBe(projects)
      const sections = await meta('_grist_Views_section')
      expect(sections.filter((s) => s.fields.parentId === portfolio.viewRef).length).toBe(4)
      const view = await portfolioView()
      expect(view.fields.name).toBe('Portfolio')
      const spec = JSON.parse(String(view.fields.layoutSpec)) as {
        children: Array<Record<string, unknown>>
      }
      expect(spec.children[0]?.leaf).toBe(clients)
    },
    T
  )

  test(
    'formatting can be changed after the fact and a Ref display re-pointed, in one reversible apply',
    async () => {
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'modify_column',
            tableId: 'Projects',
            colId: 'Budget',
            changes: { type: 'Numeric', widgetOptions: { ...money, decimals: 0 } }
          },
          {
            op: 'modify_column',
            tableId: 'Tasks',
            colId: 'Reviewer',
            changes: { type: 'Ref:People', visibleCol: 'Name' }
          },
          {
            op: 'add_column',
            tableId: 'Projects',
            column: {
              colId: 'Team',
              type: 'RefList:People',
              visibleCol: 'Name',
              formula: 'set(Tasks.lookupRecords(Project=$id).Assignee)'
            }
          }
        ]
      })
      expect(r.success).toBe(true)
      expect(await widgetOptions('Projects', 'Budget')).toEqual({ ...money, decimals: 0 })
      const cols = await meta('_grist_Tables_column')
      const reviewer = must(
        cols.find((c) => c.id === colRef['Tasks.Reviewer']),
        'Tasks.Reviewer'
      )
      expect(reviewer.fields.visibleCol).toBe(colRef['People.Name'])
      expect(cols.find((c) => c.id === reviewer.fields.displayCol)?.fields.formula).toBe(
        '$Reviewer.Name'
      )
      const q = await call<QueryReport>('grist_query', {
        docId,
        tableId: 'Projects',
        where: { Name: 'Acme rebrand' }
      })
      expect((q.records[0]?.Team as number[]).sort()).toEqual(
        [must(ids.people.Grace, 'Grace'), must(ids.people.Linus, 'Linus')].sort()
      )
    },
    T
  )
  test(
    'conditional formatting, row rules, a summary + chart dashboard and a same-record card in ONE apply',
    async () => {
      const r = await call<ApplyReport>('grist_apply_spec', {
        docId,
        operations: [
          {
            op: 'modify_column',
            tableId: 'Projects',
            colId: 'Health',
            changes: {
              rules: [
                {
                  formula: '$Health == "Over budget"',
                  style: { fillColor: '#FFB1B1', fontBold: true }
                },
                { formula: '$Health == "Late"', style: { fillColor: '#FFE7B1' } }
              ]
            }
          },
          {
            op: 'modify_column',
            tableId: 'Projects',
            colId: 'PctSpent',
            changes: {
              rules: [{ formula: '$PctSpent > 1', style: { textColor: '#B00020', fontBold: true } }]
            }
          },
          {
            op: 'set_row_rules',
            tableId: 'Tasks',
            rules: [{ formula: '$Overdue', style: { fillColor: '#FFF3E0' } }]
          },
          {
            op: 'create_page',
            name: 'Dashboard',
            position: 0,
            widgets: [
              {
                tableId: 'Projects',
                groupBy: ['Status'],
                title: 'By status',
                columns: ['Status', 'count', 'Budget', 'Spent']
              },
              {
                tableId: 'Projects',
                title: 'Projects in status',
                linkTo: 0,
                columns: ['Name', 'Client', 'Budget', 'Spent', 'Health'],
                sort: ['-Budget'],
                filters: [{ colId: 'Budget', min: 10000 }]
              },
              { tableId: 'Projects', widgetType: 'card', title: 'Project detail', linkTo: 1 },
              {
                tableId: 'Tasks',
                widgetType: 'chart',
                title: 'Cost by status',
                chart: { type: 'bar', options: { stacked: true } },
                columns: ['Status', 'Cost']
              }
            ],
            layout: [{ columns: [0, 3] }, { columns: [1, 2], sizes: [2, 1] }]
          }
        ]
      })
      expect(r.message).not.toContain('failed')
      expect(r.success).toBe(true)
      const dash = must(
        r.applied?.find((s) => s.op === 'create_page'),
        'dashboard step'
      )
      expect(dash.resolvedWidgetTables).toEqual([
        'Projects_summary_Status',
        'Projects',
        'Projects',
        'Tasks'
      ])
      dashboardToken = must(r.undoToken, 'undoToken')
      await refreshRefs()

      // REST witness: helpers + aligned styles on Health, a row rule on Tasks' raw section.
      const cols = await meta('_grist_Tables_column')
      const health = must(
        cols.find((c) => c.id === colRef['Projects.Health']),
        'Health'
      )
      const healthRules = (health.fields.rules as unknown[]).slice(1) as number[]
      expect(healthRules).toHaveLength(2)
      expect(healthRules.map((ref) => cols.find((c) => c.id === ref)?.fields.formula)).toEqual([
        '$Health == "Over budget"',
        '$Health == "Late"'
      ])
      expect((await widgetOptions('Projects', 'Health')).rulesOptions).toEqual([
        { fillColor: '#FFB1B1', fontBold: true },
        { fillColor: '#FFE7B1' }
      ])
      const tasksTable = must(
        (await meta('_grist_Tables')).find((t) => t.fields.tableId === 'Tasks'),
        'Tasks'
      )
      const raw = await section(Number(tasksTable.fields.rawViewSectionRef))
      expect((raw.rules as unknown[]).length).toBe(2)
      expect(JSON.parse(String(raw.options)).rulesOptions).toEqual([{ fillColor: '#FFF3E0' }])

      // The dashboard: summary section on the minted table, the chain summary → grid → card, chart config.
      const [summary, grid, card, chart] = must(dash.resolvedSectionRefs, 'sections') as [
        number,
        number,
        number,
        number
      ]
      expect((await section(grid)).linkSrcSectionRef).toBe(summary)
      expect(await section(card)).toMatchObject({
        linkSrcSectionRef: grid,
        linkSrcColRef: 0,
        linkTargetColRef: 0,
        parentKey: 'single'
      })
      expect(await section(chart)).toMatchObject({ parentKey: 'chart', chartType: 'bar' })
      expect((await section(grid)).sortColRefs).toBe(
        JSON.stringify([-must(colRef['Projects.Budget'], 'Budget')])
      )
      const pages = (await meta('_grist_Pages')).sort(
        (a, b) => Number(a.fields.pagePos) - Number(b.fields.pagePos)
      )
      expect(pages[0]?.fields.viewRef).toBe(dash.resolvedViewRef)
    },
    T
  )

  test(
    'get_schema hands the formatting, rules and widget config back in the vocabulary that wrote them',
    async () => {
      const r = await call<
        SchemaReport & {
          tables?: Array<{
            tableId: string
            rowRules?: unknown[]
            columns: Array<Record<string, unknown>>
          }>
        }
      >('grist_get_schema', { docId, includeColumns: true, includePages: true })
      const projects = must(
        r.tables?.find((t) => t.tableId === 'Projects'),
        'Projects detail'
      )
      expect(projects.columns.find((c) => c.colId === 'Health')?.rules).toEqual([
        { formula: '$Health == "Over budget"', style: { fillColor: '#FFB1B1', fontBold: true } },
        { formula: '$Health == "Late"', style: { fillColor: '#FFE7B1' } }
      ])
      expect(projects.columns.find((c) => c.colId === 'Budget')?.widgetOptions).toEqual({
        ...money,
        decimals: 0
      })
      expect(projects.columns.find((c) => c.colId === 'Client')?.visibleCol).toBe('Name')
      expect(r.tables?.find((t) => t.tableId === 'Tasks')?.rowRules).toEqual([
        { formula: '$Overdue', style: { fillColor: '#FFF3E0' } }
      ])
      const dashboard = must(
        r.pages?.find((p) => p.name === 'Dashboard'),
        'Dashboard page'
      )
      const widgets = dashboard.widgets as Array<Record<string, unknown>>
      // A summary widget reads back as set_page declared it: SOURCE table + groupBy (the
      // physical Projects_summary_Status stays in the table list, not in the widget).
      expect(widgets[0]).toMatchObject({
        tableId: 'Projects',
        groupBy: ['Status'],
        columns: ['Status', 'count', 'Budget', 'Spent']
      })
      expect(widgets[0]).not.toHaveProperty('summarySourceTable')
      expect(widgets[1]).toMatchObject({
        linkTo: 0,
        sort: ['-Budget'],
        filters: [{ colId: 'Budget', min: 10000, pinned: true }],
        columns: ['Name', 'Client', 'Budget', 'Spent', 'Health']
      })
      expect(widgets[2]).toMatchObject({ widgetType: 'card', linkTo: 1 })
      expect(widgets[3]).toMatchObject({
        widgetType: 'chart',
        chart: { type: 'bar', options: { stacked: true } },
        columns: ['Status', 'Cost']
      })
    },
    T
  )

  test(
    'undo of that apply removes the rules, their helpers and the dashboard together',
    async () => {
      const undo = await call<ApplyReport>('grist_apply_spec', {
        docId,
        mode: 'undo',
        undoToken: dashboardToken
      })
      expect(undo.success).toBe(true)
      const cols = await meta('_grist_Tables_column')
      expect(
        cols.some(
          (c) =>
            String(c.fields.colId).startsWith('gristHelper_Cond') ||
            String(c.fields.colId).startsWith('gristHelper_Row')
        )
      ).toBe(false)
      expect((await widgetOptions('Projects', 'Health')).rulesOptions).toBeUndefined()
      expect((await meta('_grist_Views')).some((v) => v.fields.name === 'Dashboard')).toBe(false)
      expect(
        (await meta('_grist_Tables')).some((t) => t.fields.tableId === 'Projects_summary_Status')
      ).toBe(false)
    },
    T
  )
})
