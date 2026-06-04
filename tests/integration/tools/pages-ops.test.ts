/**
 * Integration tests for grist_apply_spec pages ops + grist_get_schema includePages — live v1.7.13.
 *
 * Pages are first-class gated apply_spec operations: create_page / set_layout / rename_page /
 * remove_page compile to native CreateViewSection + UpdateRecord(_grist_Views/_grist_Views_section)
 * actions over the same hardened /apply path as every other op. The wire model was probed in Phase 0;
 * these tests exercise the SHIPPED ops end-to-end against a real engine and assert the durable facts:
 *   - create_page mints a page (viewRef) + sections (sectionRefs), sets name/titles, writes a layoutSpec
 *     that actually contains the sections (so they render) — and a real tableRef is resolved (no stray
 *     auto-created table from a 0 tableRef).
 *   - set_layout round-trips a rearranged BoxSpec and refuses to orphan / invent sections.
 *   - rename_page changes _grist_Views.name; remove_page cascades the whole view yet leaves data intact.
 *   - get_schema includePages surfaces viewRef/sectionRef/type/title for the layout ops to consume.
 *   - the multi-apply create_page is one undo token (mode:"undo" removes the page).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DocId, TableId } from '../../../src/types/advanced.js'
import {
  addTestRecords,
  cleanupTestContext,
  createTestDocument,
  createTestTable,
  createTestWorkspace,
  getFirstOrg,
  getTableRecords,
  type TestContext
} from '../../helpers/grist-api.js'
import { createMCPTestClient, type MCPTestContext } from '../../helpers/mcp-test-client.js'

interface AppliedStep {
  resolvedViewRef?: number
  resolvedSectionRefs?: number[]
}
interface ApplyResult {
  success: boolean
  applied?: AppliedStep[]
  undoToken?: { actionNums: number[]; actionHashes: string[] }
  message: string
}

describe('grist_apply_spec pages ops + get_schema includePages (live)', () => {
  let ctx: MCPTestContext
  let testDocId: string | null = null
  let testWorkspaceId: number | null = null
  const apiContext: Partial<TestContext> = {}

  const cols = (...names: string[]) =>
    names.map((n) => ({ id: n, fields: { type: 'Text', label: n } }))

  // Read helper over the raw /sql endpoint (records wrap as {fields:{...}}).
  async function sql<T = Record<string, unknown>>(
    query: string,
    args: unknown[] = []
  ): Promise<T[]> {
    const client = ctx.serverInstance.context.client
    const res = await client.post<{ records: Array<Record<string, unknown>> }>(
      `/docs/${testDocId}/sql`,
      { sql: query, args }
    )
    return res.records.map((r) => (r.fields as T) ?? (r as T))
  }

  async function callApply(operations: unknown[], mode?: string): Promise<ApplyResult> {
    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: {
        docId: testDocId ?? '',
        ...(mode ? { mode } : {}),
        operations,
        response_format: 'json'
      }
    })
    return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}')
  }

  beforeAll(async () => {
    ctx = await createMCPTestClient()
    const client = ctx.serverInstance.context.client
    const orgId = await getFirstOrg(client)
    testWorkspaceId = await createTestWorkspace(client, orgId)
    apiContext.workspaceId = testWorkspaceId
    apiContext.client = client
    testDocId = await createTestDocument(client, testWorkspaceId)
    apiContext.docId = testDocId
    // Two real data tables for widgets to show.
    await createTestTable(client, testDocId as DocId, 'People', cols('Name', 'Email'))
    await createTestTable(client, testDocId as DocId, 'Deals', cols('Title', 'Stage'))
    await addTestRecords(client, testDocId as DocId, 'People' as TableId, [
      { fields: { Name: 'Alice', Email: 'a@x.com' } },
      { fields: { Name: 'Bob', Email: 'b@x.com' } }
    ])
  }, 60_000)

  afterAll(async () => {
    if (testDocId && testWorkspaceId) await cleanupTestContext(apiContext as TestContext)
    await ctx?.cleanup?.()
  }, 30_000)

  it('create_page: mints a page + section, resolves a real tableRef, sets name/title, writes a layoutSpec that contains the section', async () => {
    // Baseline the table set (a fresh doc ships a default Table1) so we can prove create_page adds none.
    const before = (await sql<{ tableId: string }>('SELECT tableId FROM _grist_Tables'))
      .map((t) => t.tableId)
      .sort()
    const parsed = await callApply([
      {
        op: 'create_page',
        name: 'Team',
        widgets: [{ tableId: 'People', widgetType: 'grid', title: 'Everyone' }]
      }
    ])
    expect(parsed.success).toBe(true)
    const viewRef = parsed.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const sectionRefs = parsed.applied?.find((s) => s.resolvedSectionRefs)
      ?.resolvedSectionRefs as number[]
    expect(viewRef).toBeGreaterThan(0)
    expect(sectionRefs).toHaveLength(1)

    // Page exists with the requested name.
    const [view] = await sql<{ name: string; layoutSpec: string }>(
      'SELECT name, layoutSpec FROM _grist_Views WHERE id = ?',
      [viewRef]
    )
    expect(view?.name).toBe('Team')

    // Section exists, points at the REAL People table (no stray auto-created table), title set.
    const [section] = await sql<{ tableRef: number; parentKey: string; title: string }>(
      'SELECT s.tableRef AS tableRef, s.parentKey AS parentKey, s.title AS title FROM _grist_Views_section s WHERE s.id = ?',
      [sectionRefs[0]]
    )
    const [peopleRef] = await sql<{ id: number }>(
      'SELECT id FROM _grist_Tables WHERE tableId = ?',
      ['People']
    )
    expect(section?.tableRef).toBe(peopleRef?.id)
    expect(section?.parentKey).toBe('record')
    expect(section?.title).toBe('Everyone')

    // layoutSpec is the box tree and actually contains the section (else the widget wouldn't render).
    const spec = JSON.parse(view?.layoutSpec ?? '{}')
    expect(JSON.stringify(spec)).toContain(`"leaf":${sectionRefs[0]}`)

    // No stray table was auto-created by a 0/NaN tableRef — the set is unchanged from the baseline.
    const after = (await sql<{ tableId: string }>('SELECT tableId FROM _grist_Tables'))
      .map((t) => t.tableId)
      .sort()
    expect(after).toEqual(before)
    expect(after).toContain('People')
  }, 45_000)

  it('create_page: multiple widgets with a side-by-side layout produce a nested box (columns horizontal)', async () => {
    const parsed = await callApply([
      {
        op: 'create_page',
        name: 'Dashboard',
        widgets: [
          { tableId: 'People', widgetType: 'grid' },
          { tableId: 'Deals', widgetType: 'grid' },
          { tableId: 'People', widgetType: 'card_list' }
        ],
        // Row 0: widgets 0 & 1 side-by-side; Row 1: widget 2 full width.
        layout: [{ columns: [0, 1] }, { widget: 2 }]
      }
    ])
    expect(parsed.success).toBe(true)
    const viewRef = parsed.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const refs = parsed.applied?.find((s) => s.resolvedSectionRefs)?.resolvedSectionRefs as number[]
    expect(refs).toHaveLength(3)

    const [view] = await sql<{ layoutSpec: string }>(
      'SELECT layoutSpec FROM _grist_Views WHERE id = ?',
      [viewRef]
    )
    const spec = JSON.parse(view?.layoutSpec ?? '{}') as {
      children: Array<{ leaf?: number; children?: Array<{ leaf: number }> }>
    }
    // Root is the vertical stack: first child is the horizontal pair, second the full-width leaf.
    expect(spec.children).toHaveLength(2)
    expect(spec.children[0]?.children?.map((c) => c.leaf)).toEqual([refs[0], refs[1]])
    expect(spec.children[1]?.leaf).toBe(refs[2])

    // All three sections live on this one page.
    const sections = await sql<{ id: number }>(
      'SELECT id FROM _grist_Views_section WHERE parentId = ? ORDER BY id',
      [viewRef]
    )
    expect(sections.map((s) => s.id).sort((a, b) => a - b)).toEqual([...refs].sort((a, b) => a - b))
  }, 45_000)

  it('get_schema includePages: surfaces the page, its widgets, ids and types', async () => {
    const result = await ctx.client.callTool({
      name: 'grist_get_schema',
      arguments: { docId: testDocId ?? '', includePages: true, response_format: 'json' }
    })
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '{}') as {
      pages?: Array<{
        viewRef: number
        name: string
        widgets: Array<{ sectionRef: number; tableId: string; widgetType: string; title: string }>
      }>
    }
    expect(parsed.pages).toBeDefined()
    const team = parsed.pages?.find((p) => p.name === 'Team')
    expect(team).toBeDefined()
    expect(team?.widgets).toHaveLength(1)
    expect(team?.widgets[0]?.tableId).toBe('People')
    expect(team?.widgets[0]?.widgetType).toBe('grid') // engine 'record' → user 'grid'
    expect(team?.widgets[0]?.title).toBe('Everyone')

    const dash = parsed.pages?.find((p) => p.name === 'Dashboard')
    expect(dash?.widgets).toHaveLength(3)
  }, 45_000)

  it('set_layout: round-trips a rearranged box, and refuses to orphan or invent a section', async () => {
    // Build a 2-widget page, then reverse its order via set_layout.
    const created = await callApply([
      {
        op: 'create_page',
        name: 'Reorder',
        widgets: [
          { tableId: 'People', widgetType: 'grid' },
          { tableId: 'Deals', widgetType: 'grid' }
        ]
      }
    ])
    const viewRef = created.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const refs = created.applied?.find((s) => s.resolvedSectionRefs)
      ?.resolvedSectionRefs as number[]

    const reordered = await callApply([
      { op: 'set_layout', viewRef, layout: [{ widget: refs[1] }, { widget: refs[0] }] }
    ])
    expect(reordered.success).toBe(true)
    const [view] = await sql<{ layoutSpec: string }>(
      'SELECT layoutSpec FROM _grist_Views WHERE id = ?',
      [viewRef]
    )
    const spec = JSON.parse(view?.layoutSpec ?? '{}') as { children: Array<{ leaf: number }> }
    expect(spec.children.map((c) => c.leaf)).toEqual([refs[1], refs[0]])

    // Orphaning a section (omit one) is rejected.
    const orphan = await callApply([{ op: 'set_layout', viewRef, layout: [{ widget: refs[0] }] }])
    expect(orphan.success).toBe(false)
    expect(orphan.message).toMatch(/omits sectionRef/)

    // Referencing a section not on the page is rejected.
    const bogus = await callApply([
      { op: 'set_layout', viewRef, layout: [{ widget: refs[0] }, { widget: 999999 }] }
    ])
    expect(bogus.success).toBe(false)
    expect(bogus.message).toMatch(/not on page/)
  }, 60_000)

  it('rename_page: changes the page name', async () => {
    const created = await callApply([
      { op: 'create_page', name: 'OldName', widgets: [{ tableId: 'People' }] }
    ])
    const viewRef = created.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const renamed = await callApply([{ op: 'rename_page', viewRef, name: 'NewName' }])
    expect(renamed.success).toBe(true)
    const [view] = await sql<{ name: string }>('SELECT name FROM _grist_Views WHERE id = ?', [
      viewRef
    ])
    expect(view?.name).toBe('NewName')
  }, 45_000)

  it('remove_page: cascades the whole view but leaves the underlying data table intact', async () => {
    const created = await callApply([
      {
        op: 'create_page',
        name: 'Disposable',
        widgets: [{ tableId: 'People' }, { tableId: 'Deals' }]
      }
    ])
    const viewRef = created.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    const peopleBefore = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'People' as TableId
    )

    const removed = await callApply([{ op: 'remove_page', viewRef }])
    expect(removed.success).toBe(true)

    const views = await sql<{ c: number }>('SELECT count(*) AS c FROM _grist_Views WHERE id = ?', [
      viewRef
    ])
    expect(views[0]?.c).toBe(0)
    const sections = await sql<{ c: number }>(
      'SELECT count(*) AS c FROM _grist_Views_section WHERE parentId = ?',
      [viewRef]
    )
    expect(sections[0]?.c).toBe(0)

    // Data table untouched.
    const peopleAfter = await getTableRecords(
      ctx.serverInstance.context.client,
      testDocId as DocId,
      'People' as TableId
    )
    expect(peopleAfter.length).toBe(peopleBefore.length)
  }, 60_000)

  it('create_page then undo: the multi-apply page is reverted as one token', async () => {
    const created = await callApply([
      {
        op: 'create_page',
        name: 'UndoMe',
        widgets: [{ tableId: 'People' }, { tableId: 'Deals' }]
      }
    ])
    const viewRef = created.applied?.find((s) => s.resolvedViewRef)?.resolvedViewRef as number
    expect(created.undoToken?.actionNums.length).toBeGreaterThanOrEqual(2)

    const result = await ctx.client.callTool({
      name: 'grist_apply_spec',
      arguments: {
        docId: testDocId ?? '',
        mode: 'undo',
        undoToken: created.undoToken,
        response_format: 'json'
      }
    })
    const undone = JSON.parse(
      (result.content as Array<{ text: string }>)[0]?.text ?? '{}'
    ) as ApplyResult
    expect(undone.success).toBe(true)
    const views = await sql<{ c: number }>('SELECT count(*) AS c FROM _grist_Views WHERE id = ?', [
      viewRef
    ])
    expect(views[0]?.c).toBe(0)
  }, 60_000)

  it('create_page: an empty widgets list is a clear, actionable error (not a crash)', async () => {
    const parsed = await callApply([{ op: 'create_page', name: 'Empty', widgets: [] }])
    expect(parsed.success).toBe(false)
    expect(parsed.message).toMatch(/at least one widget/)
    expect(parsed.message).not.toMatch(/undefined is not an object|Cannot read propert/)
  }, 30_000)

  it('create_page: a missing table is a clear error, not a silent stray table', async () => {
    const parsed = await callApply([
      { op: 'create_page', name: 'Bad', widgets: [{ tableId: 'Nonexistent' }] }
    ])
    expect(parsed.success).toBe(false)
    expect(parsed.message).toMatch(/not found/)
    // No stray table created.
    const tables = await sql<{ tableId: string }>('SELECT tableId FROM _grist_Tables')
    expect(tables.map((t) => t.tableId)).not.toContain('Nonexistent')
  }, 45_000)

  it('create_page: a layout that orphans or out-of-ranges a widget is rejected before writing', async () => {
    const orphan = await callApply([
      {
        op: 'create_page',
        name: 'BadLayout',
        widgets: [{ tableId: 'People' }, { tableId: 'Deals' }],
        layout: [{ widget: 0 }] // omits widget 1
      }
    ])
    expect(orphan.success).toBe(false)
    expect(orphan.message).toMatch(/omits widget index/)

    const oob = await callApply([
      {
        op: 'create_page',
        name: 'BadLayout2',
        widgets: [{ tableId: 'People' }],
        layout: [{ widget: 5 }]
      }
    ])
    expect(oob.success).toBe(false)
    expect(oob.message).toMatch(/only 1 widget/)
  }, 45_000)
})
