/**
 * Live get-schema tests (step 6) — src/tools/get-schema.ts against Docker Grist
 * 1.7.14. Ports the two v5 integration anchors (raw python + synthesized stubs,
 * tables filter) onto the direct lane, driving `getSchema(env, params)` instead
 * of the dead MCP harness.
 *
 * Beyond the anchors: the pages half. `includePages` output has to be usable
 * as-is by grist_apply_spec's layout ops — the DSL text promises exactly that —
 * so the last tests feed getSchema's own viewRef/sectionRefs straight into
 * executePagesOp and check the doc moved.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { getSchema } from '../src/tools/get-schema.js'
import { executePagesOp, type PagesOpResult } from '../src/tools/pages.js'
import { type DocHandle, WsConnection } from '../src/ws.js'
import { createTable, createTestDoc, createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number
let docId: string
let salesViewRef: number
let salesSectionRefs: number[]
let team: PagesOpResult
let dashboard: PagesOpResult

/** Row-major view of an openDoc meta table, for fixture lookups only. */
function metaRows(doc: DocHandle, tableId: string): Array<Record<string, unknown>> {
  const [, , rowIds, columns] = doc.meta[tableId] ?? ['TableData', tableId, [], {}]
  return rowIds.map((id, i) => {
    const row: Record<string, unknown> = { id }
    for (const [colId, values] of Object.entries(columns)) row[colId] = values[i]
    return row
  })
}

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsSchema')
  docId = await createTestDoc(env, wsId)

  // Contacts first so Orders.Contact can reference it — same fixture as the v5 anchor.
  await createTable(env, docId, 'Contacts', [
    { id: 'Name', fields: { type: 'Text', label: 'Name' } },
    { id: 'Email', fields: { type: 'Text', label: 'Email' } },
    { id: 'Age', fields: { type: 'Int', label: 'Age' } },
    {
      id: 'Status',
      fields: {
        type: 'Choice',
        label: 'Status',
        widgetOptions: JSON.stringify({ choices: ['Active', 'Inactive', 'Pending'] })
      }
    },
    { id: 'Born', fields: { type: 'Date', label: 'Born' } }
  ])
  await createTable(env, docId, 'Orders', [
    { id: 'Total', fields: { type: 'Numeric', label: 'Total' } },
    { id: 'Contact', fields: { type: 'Ref:Contacts', label: 'Contact' } },
    {
      id: 'Tags',
      fields: {
        type: 'ChoiceList',
        label: 'Tags',
        widgetOptions: JSON.stringify({ choices: ['urgent', 'shipped', 'returned'] })
      }
    }
  ])

  const conn = await WsConnection.connect(env)
  try {
    const doc = await conn.openDoc(docId)
    const tableRef = (tableId: string) =>
      metaRows(doc, '_grist_Tables').find((t) => t.tableId === tableId)?.id as number
    const colRef = (tableId: string, colId: string) =>
      metaRows(doc, '_grist_Tables_column').find(
        (c) => c.parentId === tableRef(tableId) && c.colId === colId
      )?.id as number

    // A readable Ref display: mints a gristHelper_Display column, which the
    // stubs must hide (REST's /columns hid it; the meta snapshot does not).
    await doc.applyUserActions([
      [
        'UpdateRecord',
        '_grist_Tables_column',
        colRef('Orders', 'Contact'),
        {
          visibleCol: colRef('Contacts', 'Name')
        }
      ],
      ['SetDisplayFormula', 'Orders', null, colRef('Orders', 'Contact'), '$Contact.Name']
    ])

    const apply = (actions: Parameters<DocHandle['applyUserActions']>[0]) =>
      doc.applyUserActions(actions)
    const page = await executePagesOp(
      {
        op: 'create_page',
        name: 'Sales',
        widgets: [
          { tableId: 'Contacts', widgetType: 'grid', title: 'People' },
          { tableId: 'Orders', widgetType: 'card_list' }
        ]
      },
      doc,
      apply
    )
    salesViewRef = page.resolvedViewRef as number
    salesSectionRefs = page.resolvedSectionRefs as number[]

    // A summary widget on the same page: its section points at the summary
    // table, whose source lives in _grist_Tables.summarySourceTable.
    await doc.applyUserActions([
      [
        'CreateViewSection',
        tableRef('Contacts'),
        salesViewRef,
        'record',
        [colRef('Contacts', 'Status')],
        null
      ]
    ])

    // The two page shapes the deleted v5 pages-ops anchor asserted through
    // includePages: a single titled widget, and a multi-widget page. Between
    // them they cover all three engine parentKeys create_page can mint.
    team = await executePagesOp(
      {
        op: 'create_page',
        name: 'Team',
        widgets: [{ tableId: 'Contacts', widgetType: 'grid', title: 'Everyone' }]
      },
      doc,
      apply
    )
    dashboard = await executePagesOp(
      {
        op: 'create_page',
        name: 'Dashboard',
        widgets: [
          { tableId: 'Contacts', widgetType: 'grid' },
          { tableId: 'Orders', widgetType: 'card' },
          { tableId: 'Contacts', widgetType: 'card_list' }
        ]
      },
      doc,
      apply
    )
    // A cursor-linked pair: Orders.Contact is the only Ref:Contacts column, so linkTo needs
    // no linkVia — but includePages must report the resolved colId back as one.
    await executePagesOp(
      {
        op: 'create_page',
        name: 'Linked',
        widgets: [{ tableId: 'Contacts' }, { tableId: 'Orders', linkTo: 0 }]
      },
      doc,
      apply
    )
  } finally {
    conn.close()
  }
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
})

describe('python + stubs', () => {
  test('returns both raw python and synthesized stubs', async () => {
    const result = await getSchema(env, { docId })

    expect(result.success).toBe(true)
    expect(result.docId).toBe(docId)
    expect(result.tableCount).toBeGreaterThanOrEqual(2)

    // Raw fetchPythonCode output: the engine's own @grist.UserTable classes.
    expect(result.python).toContain('@grist.UserTable')
    expect(result.python).toContain('class Contacts')
    expect(result.python).toContain('class Orders')
    expect(result.python).toContain('grist.Text()')
    expect(result.python).toContain('grist.Choice()')
    expect(result.python).toContain('grist.ChoiceList()')
    expect(result.python).toContain('grist.Date()')
    expect(result.python).toContain("grist.Reference('Contacts')")

    // Synthesized stubs: typed declarations with Literal[...] for Choice.
    expect(result.stubs).toContain('class Contacts:')
    expect(result.stubs).toContain('class Orders:')
    expect(result.stubs).toContain('Name: str')
    expect(result.stubs).toContain('Age: int')
    expect(result.stubs).toContain('Born: datetime.date')
    expect(result.stubs).toContain("Status: Literal['Active', 'Inactive', 'Pending']")
    expect(result.stubs).toContain('Contact: Contacts')
    // ChoiceList with parsed choices (single quotes match grist-core's repr() output)
    expect(result.stubs).toContain("Tags: tuple[Literal['urgent', 'shipped', 'returned'], ...]")
    // lookupRecords / lookupOne signatures
    expect(result.stubs).toContain('lookupOne(')
    expect(result.stubs).toContain('lookupRecords(')
  }, 30_000)

  test('the choice values exist ONLY in the stubs (probe S1 — why .pyi survives)', async () => {
    const result = await getSchema(env, { docId })
    expect(result.python).not.toContain('Active')
    expect(result.stubs).toContain("'Active'")
  }, 30_000)

  test('hides engine plumbing columns', async () => {
    const result = await getSchema(env, { docId })
    expect(result.stubs).not.toContain('manualSort')
    expect(result.stubs).not.toContain('gristHelper_')
  }, 30_000)

  test('respects the tables filter', async () => {
    const result = await getSchema(env, { docId, tables: ['Contacts'] })

    expect(result.success).toBe(true)
    expect(result.tableCount).toBe(1)
    expect(result.stubs).toContain('class Contacts:')
    expect(result.stubs).not.toContain('class Orders:')
  }, 30_000)

  test('omits pages unless asked', async () => {
    const result = await getSchema(env, { docId })
    expect(result.pages).toBeUndefined()
    expect(result.message).toContain('table(s)')
    expect(result.message).not.toContain('page(s)')
  }, 30_000)
})

describe('includePages', () => {
  test('returns the page tree with the real view/section ids', async () => {
    const result = await getSchema(env, { docId, includePages: true })
    const pages = result.pages ?? []

    // Every table's own page, in nav order, then the ones we built.
    expect(pages.map((p) => p.name)).toEqual([
      'Table1',
      'Contacts',
      'Orders',
      'Sales',
      'Team',
      'Dashboard',
      'Linked'
    ])
    expect(result.message).toContain(`${pages.length} page(s)`)

    const sales = pages.find((p) => p.name === 'Sales')
    expect(sales?.viewRef).toBe(salesViewRef)
    expect(sales?.widgets.map((w) => w.sectionRef).slice(0, 2)).toEqual(salesSectionRefs)
    expect(sales?.widgets.slice(0, 2)).toMatchObject([
      {
        sectionRef: salesSectionRefs[0] as number,
        tableId: 'Contacts',
        widgetType: 'grid',
        title: 'People'
      },
      {
        sectionRef: salesSectionRefs[1] as number,
        tableId: 'Orders',
        widgetType: 'card_list',
        title: ''
      }
    ])
    // A widget reports the columns it shows, in field order — a fresh section shows them all.
    expect(sales?.widgets[0]?.columns).toEqual(['Name', 'Email', 'Age', 'Status', 'Born'])

    // A table's own page carries exactly its raw-data widget; the record-card
    // and raw sections (parentId 0) are not widgets on any page.
    const contactsPage = pages.find((p) => p.name === 'Contacts')
    expect(contactsPage?.widgets).toHaveLength(1)
    expect(contactsPage?.widgets[0]?.tableId).toBe('Contacts')
  }, 30_000)

  test('surfaces each page, its widgets, ids and types (ported v5 pages-ops anchor)', async () => {
    const result = await getSchema(env, { docId, includePages: true })
    expect(result.pages).toBeDefined()

    const teamPage = result.pages?.find((p) => p.name === 'Team')
    expect(teamPage).toBeDefined()
    expect(teamPage?.viewRef).toBe(team.resolvedViewRef as number)
    expect(teamPage?.widgets).toHaveLength(1)
    expect(teamPage?.widgets[0]?.sectionRef).toBe(
      (team.resolvedSectionRefs as number[])[0] as number
    )
    expect(teamPage?.widgets[0]?.tableId).toBe('Contacts')
    expect(teamPage?.widgets[0]?.widgetType).toBe('grid') // engine 'record' → user 'grid'
    expect(teamPage?.widgets[0]?.title).toBe('Everyone')

    const dash = result.pages?.find((p) => p.name === 'Dashboard')
    expect(dash?.widgets).toHaveLength(3)
    expect(dash?.widgets.map((w) => w.sectionRef)).toEqual(
      dashboard.resolvedSectionRefs as number[]
    )
    // 'record' → grid, 'single' → card, 'detail' → card_list.
    expect(dash?.widgets.map((w) => w.widgetType)).toEqual(['grid', 'card', 'card_list'])
    expect(dash?.widgets.map((w) => w.title)).toEqual(['', '', ''])
  }, 30_000)

  test('summary widgets name their source table (from _grist_Tables, not the section)', async () => {
    const result = await getSchema(env, { docId, includePages: true })
    const sales = result.pages?.find((p) => p.name === 'Sales')
    const summary = sales?.widgets[2]

    expect(summary?.tableId).toBe('Contacts_summary_Status')
    expect(summary?.summarySourceTable).toBe('Contacts')
    // Non-summary widgets carry no such key at all.
    expect(sales?.widgets[0]).not.toHaveProperty('summarySourceTable')
  }, 30_000)

  test('the summary table is in the stubs, though the engine Python nests it', async () => {
    const result = await getSchema(env, { docId })
    expect(result.stubs).toContain('class Contacts_summary_Status:')
    expect(result.stubs).toContain('count: int')
    expect(result.python).toContain('class _Summary:')
  }, 30_000)

  test('reports the cursor link a widget filters by, in set_page’s own vocabulary', async () => {
    const result = await getSchema(env, { docId, includePages: true })
    const linked = result.pages?.find((p) => p.name === 'Linked')
    expect(linked?.widgets).toHaveLength(2)

    // The source widget is unlinked, so it carries neither key at all.
    expect(linked?.widgets[0]).not.toHaveProperty('linkedTo')
    expect(linked?.widgets[0]).not.toHaveProperty('linkVia')
    // The child names the section it follows and the Ref column the link travels through —
    // exactly what set_page's linkTo/linkVia take back.
    expect(linked?.widgets[1]?.linkedTo).toBe(linked?.widgets[0]?.sectionRef as number)
    expect(linked?.widgets[1]?.linkVia).toBe('Contact')

    // Unlinked widgets everywhere else stay clean — no residue leaks into the report.
    const sales = result.pages?.find((p) => p.name === 'Sales')
    expect(sales?.widgets.every((w) => w.linkedTo === undefined)).toBe(true)
  }, 30_000)

  test('its ids and widget fields feed straight back into set_page', async () => {
    const before = await getSchema(env, { docId, includePages: true })
    const sales = before.pages?.find((p) => p.name === 'Sales')
    const widgets = sales?.widgets ?? []
    expect(widgets).toHaveLength(3)

    const conn = await WsConnection.connect(env)
    try {
      const doc = await conn.openDoc(docId)
      const apply = (actions: Parameters<DocHandle['applyUserActions']>[0]) =>
        doc.applyUserActions(actions)

      // The reported widgets are declared back verbatim; only the layout and the page name
      // change. Leaves are indexes into that declared array — two side by side over one.
      await executePagesOp(
        {
          op: 'set_page',
          viewRef: sales?.viewRef as number,
          name: 'Sales Review',
          widgets: widgets.map((w) => ({ sectionRef: w.sectionRef, tableId: w.tableId })),
          layout: [{ columns: [0, 1] }, { widget: 2 }]
        },
        doc,
        apply
      )

      const layoutSpec = metaRows(await conn.openDoc(docId), '_grist_Views').find(
        (v) => v.id === sales?.viewRef
      )?.layoutSpec as string
      expect(JSON.parse(layoutSpec)).toEqual({
        children: [
          { children: [{ leaf: widgets[0]?.sectionRef }, { leaf: widgets[1]?.sectionRef }] },
          { leaf: widgets[2]?.sectionRef }
        ]
      })
    } finally {
      conn.close()
    }

    const after = await getSchema(env, { docId, includePages: true })
    expect(after.pages?.map((p) => p.name)).toContain('Sales Review')
    // A faithful round-trip changes nothing about the widgets themselves.
    expect(after.pages?.find((p) => p.name === 'Sales Review')?.widgets).toEqual(widgets)
  }, 60_000)
})

type Row = { id: number; fields: Record<string, unknown> }

describe('includeColumns + widget config (the read half of formatting/rules round-trips)', () => {
  let own: DocHandle
  let ownConn: WsConnection
  let viewRef = 0
  let sectionRefs: number[] = []

  beforeAll(async () => {
    ownConn = await WsConnection.connect(env)
    own = await ownConn.openDoc(docId)
    const apply = (actions: unknown[]) =>
      rest<{ retValues: unknown[] }>(env, 'POST', `/docs/${docId}/apply`, actions)
    const colRefOf = async (tableId: string, colId: string) => {
      const tables = await rest<{ records: Row[] }>(
        env,
        'GET',
        `/docs/${docId}/tables/_grist_Tables/records`
      )
      const tref = tables.records.find((t) => t.fields.tableId === tableId)?.id
      const cols = await rest<{ records: Row[] }>(
        env,
        'GET',
        `/docs/${docId}/tables/_grist_Tables_column/records`
      )
      return cols.records.find((c) => c.fields.parentId === tref && c.fields.colId === colId)
        ?.id as number
    }
    // A coloured, described Age with one cell rule; a row rule on Contacts; a trigger column;
    // a reverse column on Orders.Contact — the settings includeColumns must hand back.
    const age = await colRefOf('Contacts', 'Age')
    const rule = await apply([['AddEmptyRule', 'Contacts', 0, age]])
    const helper = (rule.retValues[0] as { colId: string }).colId
    await apply([
      ['ModifyColumn', 'Contacts', helper, { formula: '$Age > 60' }],
      [
        'UpdateRecord',
        '_grist_Tables_column',
        age,
        {
          description: 'Years',
          widgetOptions: JSON.stringify({
            alignment: 'right',
            rulesOptions: [{ fillColor: '#FFE7B1' }]
          })
        }
      ],
      ['AddEmptyRule', 'Contacts', 0, 0],
      [
        'AddColumn',
        'Contacts',
        'Touched',
        { type: 'DateTime:UTC', isFormula: false, formula: 'NOW()', recalcWhen: 1 }
      ],
      ['AddReverseColumn', 'Orders', 'Contact']
    ])
    const rowHelper = (await colRefOf('Contacts', 'gristHelper_RowConditionalRule')) as number
    const raw = (
      await rest<{ records: Row[] }>(env, 'GET', `/docs/${docId}/tables/_grist_Tables/records`)
    ).records.find((t) => t.fields.tableId === 'Contacts')?.fields.rawViewSectionRef
    await apply([
      [
        'ModifyColumn',
        'Contacts',
        'gristHelper_RowConditionalRule',
        { formula: "$Status == 'Active'" }
      ],
      [
        'UpdateRecord',
        '_grist_Views_section',
        raw,
        { options: JSON.stringify({ rulesOptions: [{ fontBold: true }] }) }
      ]
    ])
    if (!rowHelper) throw new Error('the row rule helper was not minted')

    const result = await executePagesOp(
      {
        op: 'create_page',
        name: 'Configured',
        widgets: [
          {
            tableId: 'Contacts',
            columns: ['Name', 'Age'],
            sort: ['-Age', 'Name:naturalSort'],
            filters: [
              { colId: 'Status', included: ['Active'] },
              { colId: 'Born', min: '2000-01-01', pinned: false }
            ]
          },
          {
            tableId: 'Contacts',
            widgetType: 'chart',
            chart: { type: 'pie', options: { showTotal: true } },
            columns: ['Status', 'Age']
          },
          {
            tableId: 'Contacts',
            widgetType: 'custom',
            custom: { url: 'https://example.com/w', access: 'none' }
          },
          { tableId: 'Orders', groupBy: ['Contact'] },
          { tableId: 'Contacts', widgetType: 'card', linkTo: 0 }
        ]
      },
      own,
      (actions) => own.applyUserActions(actions)
    )
    viewRef = result.resolvedViewRef as number
    sectionRefs = result.resolvedSectionRefs as number[]
  }, 60_000)

  afterAll(() => ownConn?.close())

  test('every column’s editable settings, in modify_column vocabulary', async () => {
    const result = await getSchema(env, {
      docId,
      includeColumns: true,
      tables: ['Contacts', 'Orders']
    })
    expect(result.message).toContain('with column settings')
    const contacts = result.tables?.find((t) => t.tableId === 'Contacts')
    expect(contacts?.rowRules).toEqual([
      { formula: "$Status == 'Active'", style: { fontBold: true } }
    ])
    // 'Orders' is the reverse column AddReverseColumn minted on Contacts.
    expect(contacts?.columns.map((c) => c.colId)).toEqual([
      'Name',
      'Email',
      'Age',
      'Status',
      'Born',
      'Touched',
      'Orders'
    ])
    const age = contacts?.columns.find((c) => c.colId === 'Age')
    expect(age).toMatchObject({
      type: 'Int',
      isFormula: false,
      description: 'Years',
      widgetOptions: { alignment: 'right' },
      rules: [{ formula: '$Age > 60', style: { fillColor: '#FFE7B1' } }]
    })
    expect(age?.widgetOptions).not.toHaveProperty('rulesOptions')
    expect(contacts?.columns.find((c) => c.colId === 'Status')?.widgetOptions).toEqual({
      choices: ['Active', 'Inactive', 'Pending']
    })
    expect(contacts?.columns.find((c) => c.colId === 'Touched')).toMatchObject({
      formula: 'NOW()',
      isFormula: false,
      recalcWhen: 'never'
    })
    const orders = result.tables?.find((t) => t.tableId === 'Orders')
    const contact = orders?.columns.find((c) => c.colId === 'Contact')
    expect(contact?.visibleCol).toBe('Name')
    expect(contact?.reverseCol).toMatch(/^Contacts\./)
    // Helper columns never surface as columns of their own.
    expect(contacts?.columns.some((c) => c.colId.startsWith('gristHelper_'))).toBe(false)
  }, 30_000)

  test('widgets report columns, sort, filters, chart, custom, groupBy and the link shape', async () => {
    const result = await getSchema(env, { docId, includePages: true })
    const page = result.pages?.find((p) => p.viewRef === viewRef)
    const [grid, chart, custom, summary, card] = page?.widgets ?? []
    expect(grid).toMatchObject({
      sectionRef: sectionRefs[0],
      widgetType: 'grid',
      columns: ['Name', 'Age'],
      sort: ['-Age', 'Name:naturalSort'],
      filters: [
        { colId: 'Status', included: ['Active'], pinned: true },
        { colId: 'Born', min: '2000-01-01', pinned: false }
      ]
    })
    expect(chart).toMatchObject({
      widgetType: 'chart',
      chart: { type: 'pie', options: { showTotal: true } },
      columns: ['Status', 'Age']
    })
    expect(custom).toMatchObject({
      widgetType: 'custom',
      custom: { url: 'https://example.com/w', access: 'none' }
    })
    expect(summary).toMatchObject({
      tableId: 'Orders_summary_Contact',
      summarySourceTable: 'Orders',
      groupBy: ['Contact']
    })
    expect(summary?.columns).toEqual(expect.arrayContaining(['Contact', 'count']))
    // A same-record link has no column: linkedTo without linkVia.
    expect(card).toMatchObject({ widgetType: 'card', linkedTo: sectionRefs[0] })
    expect(card?.linkVia).toBeUndefined()
  }, 30_000)
})
