/**
 * Live pages-lane tests (step 4a) — src/tools/pages.ts against Docker Grist
 * 1.7.14. The nine v5 pages-ops anchors, ported onto the direct lane:
 * executePagesOp is driven with a real DocHandle and a recording applier,
 * exactly as the apply-spec orchestrator will drive it.
 *
 * The recorder is the point: every write MUST arrive through it, which the undo
 * test proves — replaying the recorded {actionNum, actionHash} pairs backwards
 * has to erase the whole page, so a write that bypassed `apply` would survive.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type GristEnv, getEnv } from '../../src/env.js'
import { executePagesOp, type PagesOperation, type PagesOpResult } from '../../src/tools/pages.js'
import { type ApplyResult, type DocHandle, WsConnection } from '../../src/ws.js'
import {
  addRecords,
  createTable,
  createTestDoc,
  createTestWorkspace,
  deleteWorkspace,
  records,
  textColumns
} from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let conn: WsConnection
let doc: DocHandle
let wsId: number
let docId: string

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsPages')
  docId = await createTestDoc(env, wsId)
  await createTable(env, docId, 'People', textColumns('Name', 'Email'))
  await createTable(env, docId, 'Deals', textColumns('Title', 'Stage'))
  await addRecords(env, docId, 'People', [
    { Name: 'Alice', Email: 'a@x.com' },
    { Name: 'Bob', Email: 'b@x.com' }
  ])
  conn = await WsConnection.connect(env)
  doc = await conn.openDoc(docId)
}, 120_000)

afterAll(async () => {
  conn?.close()
  await deleteWorkspace(env, wsId)
})

/** Drive one op through the frozen entry point, capturing what the recorder saw. */
async function run(op: PagesOperation): Promise<{ result: PagesOpResult; applies: ApplyResult[] }> {
  const applies: ApplyResult[] = []
  const result = await executePagesOp(op, doc, async (actions) => {
    const applied = await doc.applyUserActions(actions)
    applies.push(applied)
    return applied
  })
  return { result, applies }
}

/** The Error an op rejects with — fails loudly if it unexpectedly succeeds. */
async function failure(op: PagesOperation): Promise<Error> {
  try {
    await run(op)
  } catch (err) {
    return err as Error
  }
  throw new Error(`expected ${op.op} to be rejected, but it succeeded`)
}

/** Fresh (post-write) meta read, row-major. */
async function metaRows(tableId: string): Promise<Array<Record<string, unknown>>> {
  const [, , rowIds, columns] = await doc.fetchTable(tableId)
  return rowIds.map((id, i) => {
    const row: Record<string, unknown> = { id }
    for (const [colId, values] of Object.entries(columns)) row[colId] = values[i]
    return row
  })
}

const pageRow = async (viewRef: number) =>
  (await metaRows('_grist_Views')).find((v) => v.id === viewRef)

const sectionsOf = async (viewRef: number) =>
  (await metaRows('_grist_Views_section')).filter((s) => s.parentId === viewRef)

const tableIds = async () => (await metaRows('_grist_Tables')).map((t) => String(t.tableId)).sort()

const layoutOf = async (viewRef: number) =>
  JSON.parse(String((await pageRow(viewRef))?.layoutSpec ?? '{}')) as {
    leaf?: number
    children?: Array<{ leaf?: number; children?: Array<{ leaf?: number }> }>
  }

/** create_page, returning the refs the later ops need. */
async function createPage(op: Omit<Extract<PagesOperation, { op: 'create_page' }>, 'op'>) {
  const { result } = await run({ op: 'create_page', ...op })
  return {
    viewRef: result.resolvedViewRef as number,
    refs: result.resolvedSectionRefs as number[]
  }
}

describe('create_page', () => {
  test('mints a page + section on the REAL table, sets name/title, writes a layoutSpec that contains it', async () => {
    const before = await tableIds()

    const { result, applies } = await run({
      op: 'create_page',
      name: 'Team',
      widgets: [{ tableId: 'People', widgetType: 'grid', title: 'Everyone' }]
    })

    const viewRef = result.resolvedViewRef as number
    const refs = result.resolvedSectionRefs as number[]
    expect(viewRef).toBeGreaterThan(0)
    expect(refs).toHaveLength(1)
    // One widget = mint + finalize; nothing bypassed the recorder.
    expect(applies).toHaveLength(2)

    expect((await pageRow(viewRef))?.name).toBe('Team')

    const [section] = await sectionsOf(viewRef)
    const people = (await metaRows('_grist_Tables')).find((t) => t.tableId === 'People')
    expect(section?.id).toBe(refs[0] as number)
    expect(section?.tableRef).toBe(people?.id)
    expect(section?.parentKey).toBe('record')
    expect(section?.title).toBe('Everyone')

    // The section must appear in the box tree, else the widget would not render.
    expect(JSON.stringify(await layoutOf(viewRef))).toContain(`"leaf":${refs[0]}`)

    // No stray table auto-created by a 0/NaN tableRef.
    expect(await tableIds()).toEqual(before)
    expect(before).toContain('People')
  }, 60_000)

  test('multiple widgets with a side-by-side layout produce a nested box (columns horizontal)', async () => {
    const { result, applies } = await run({
      op: 'create_page',
      name: 'Dashboard',
      widgets: [
        { tableId: 'People', widgetType: 'grid' },
        { tableId: 'Deals', widgetType: 'grid' },
        { tableId: 'People', widgetType: 'card_list' }
      ],
      // Row 0: widgets 0 & 1 side-by-side; Row 1: widget 2 full width.
      layout: [{ columns: [0, 1] }, { widget: 2 }]
    })
    const viewRef = result.resolvedViewRef as number
    const refs = result.resolvedSectionRefs as number[]
    expect(refs).toHaveLength(3)
    // mint + remaining widgets in ONE batch + finalize.
    expect(applies).toHaveLength(3)

    const spec = await layoutOf(viewRef)
    expect(spec.children).toHaveLength(2)
    expect(spec.children?.[0]?.children?.map((c) => c.leaf)).toEqual([refs[0], refs[1]])
    expect(spec.children?.[1]?.leaf).toBe(refs[2] as number)

    const onPage = (await sectionsOf(viewRef)).map((s) => s.id as number)
    expect(onPage.sort((a, b) => a - b)).toEqual([...refs].sort((a, b) => a - b))
  }, 60_000)

  test('widgetType maps to the engine parentKey; an omitted title stays the engine default', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Types',
      widgets: [
        { tableId: 'People' }, // default: grid
        { tableId: 'People', widgetType: 'card' },
        { tableId: 'Deals', widgetType: 'card_list' },
        { tableId: 'Deals', widgetType: 'form' }
      ]
    })
    const sections = await sectionsOf(viewRef)
    const byRef = refs.map((ref) => sections.find((s) => s.id === ref))
    expect(byRef.map((s) => s?.parentKey)).toEqual(['record', 'single', 'detail', 'form'])
    // No title given → the engine's hardcoded '' is left alone.
    expect(byRef.map((s) => s?.title)).toEqual(['', '', '', ''])
  }, 60_000)

  test('an empty widgets list is a clear, actionable error (not a crash)', async () => {
    const err = await failure({ op: 'create_page', name: 'Empty', widgets: [] })
    expect(err.message).toMatch(/at least one widget/)
    expect(err.message).not.toMatch(/undefined is not an object|Cannot read propert/)
  }, 30_000)

  test('a missing table is a clear error naming the known tables, and creates nothing', async () => {
    const tablesBefore = await tableIds()
    const pagesBefore = (await metaRows('_grist_Views')).length

    const err = await failure({
      op: 'create_page',
      name: 'Bad',
      widgets: [{ tableId: 'Nonexistent' }]
    })
    expect(err.message).toMatch(/table "Nonexistent" not found/)
    expect(err.message).toMatch(/People/)

    // No stray table, and no half-built page.
    expect(await tableIds()).toEqual(tablesBefore)
    expect(tablesBefore).not.toContain('Nonexistent')
    expect((await metaRows('_grist_Views')).length).toBe(pagesBefore)
  }, 60_000)

  test('a second widget on a missing table fails before ANY write (no half-built page)', async () => {
    const pagesBefore = (await metaRows('_grist_Views')).length
    const err = await failure({
      op: 'create_page',
      name: 'Half',
      widgets: [{ tableId: 'People' }, { tableId: 'Nonexistent' }]
    })
    expect(err.message).toMatch(/not found/)
    expect((await metaRows('_grist_Views')).length).toBe(pagesBefore)
  }, 60_000)

  test('a layout that orphans or out-of-ranges a widget is rejected before writing', async () => {
    const pagesBefore = (await metaRows('_grist_Views')).length

    const orphan = await failure({
      op: 'create_page',
      name: 'BadLayout',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }],
      layout: [{ widget: 0 }] // omits widget 1
    })
    expect(orphan.message).toMatch(/omits widget index/)

    const oob = await failure({
      op: 'create_page',
      name: 'BadLayout2',
      widgets: [{ tableId: 'People' }],
      layout: [{ widget: 5 }]
    })
    expect(oob.message).toMatch(/only 1 widget/)

    expect((await metaRows('_grist_Views')).length).toBe(pagesBefore)
  }, 60_000)
})

describe('set_layout', () => {
  test('round-trips a rearranged box, and refuses to orphan, duplicate or invent a section', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Reorder',
      widgets: [
        { tableId: 'People', widgetType: 'grid' },
        { tableId: 'Deals', widgetType: 'grid' }
      ]
    })

    const { applies } = await run({
      op: 'set_layout',
      viewRef,
      layout: [{ widget: refs[1] as number }, { widget: refs[0] as number }]
    })
    expect(applies).toHaveLength(1)
    expect((await layoutOf(viewRef)).children?.map((c) => c.leaf)).toEqual([refs[1], refs[0]])

    // Omitting a section would orphan its widget.
    const orphan = await failure({
      op: 'set_layout',
      viewRef,
      layout: [{ widget: refs[0] as number }]
    })
    expect(orphan.message).toMatch(/omits sectionRef/)

    // A section that is not on this page.
    const bogus = await failure({
      op: 'set_layout',
      viewRef,
      layout: [{ widget: refs[0] as number }, { widget: 999999 }]
    })
    expect(bogus.message).toMatch(/not on page/)

    // The same section twice.
    const dup = await failure({
      op: 'set_layout',
      viewRef,
      layout: [{ widget: refs[0] as number }, { widget: refs[0] as number }]
    })
    expect(dup.message).toMatch(/more than once/)

    // Rejections wrote nothing: the round-tripped order still stands.
    expect((await layoutOf(viewRef)).children?.map((c) => c.leaf)).toEqual([refs[1], refs[0]])
  }, 60_000)

  test('an unknown viewRef is rejected, naming the pages that do exist', async () => {
    const { viewRef } = await createPage({ name: 'Exists', widgets: [{ tableId: 'People' }] })
    const err = await failure({ op: 'set_layout', viewRef: 999999, layout: [{ widget: 1 }] })
    expect(err.message).toMatch(/page 999999 has no widgets \(or does not exist\)/)
    expect(err.message).toMatch(new RegExp(`${viewRef} \\("Exists"\\)`))
  }, 60_000)
})

describe('rename_page / remove_page', () => {
  test('rename_page changes the page name', async () => {
    const { viewRef } = await createPage({ name: 'OldName', widgets: [{ tableId: 'People' }] })
    const { applies } = await run({ op: 'rename_page', viewRef, name: 'NewName' })
    expect(applies).toHaveLength(1)
    expect((await pageRow(viewRef))?.name).toBe('NewName')
  }, 60_000)

  test('remove_page cascades the whole view but leaves the underlying data table intact', async () => {
    const { viewRef } = await createPage({
      name: 'Disposable',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }]
    })
    const peopleBefore = await records(env, docId, 'People')

    const { applies } = await run({ op: 'remove_page', viewRef })
    expect(applies).toHaveLength(1)

    expect(await pageRow(viewRef)).toBeUndefined()
    expect(await sectionsOf(viewRef)).toHaveLength(0)
    expect(await records(env, docId, 'People')).toEqual(peopleBefore)
    expect(await tableIds()).toContain('People')
  }, 60_000)
})

describe('undo integrity', () => {
  test('the multi-apply create_page reverts as one token — every write went through the recorder', async () => {
    await doc.startBundle()
    let created: { result: PagesOpResult; applies: ApplyResult[] }
    try {
      created = await run({
        op: 'create_page',
        name: 'UndoMe',
        widgets: [{ tableId: 'People' }, { tableId: 'Deals' }]
      })
    } finally {
      await doc.stopBundle()
    }
    const viewRef = created.result.resolvedViewRef as number
    expect(created.applies.length).toBeGreaterThanOrEqual(2)
    expect(await pageRow(viewRef)).toBeDefined()

    const undone = await doc.applyUserActionsById(
      created.applies.map((a) => a.actionNum),
      created.applies.map((a) => a.actionHash as string),
      true
    )
    expect(undone.isModification).toBe(true)
    expect(await pageRow(viewRef)).toBeUndefined()
    expect(await sectionsOf(viewRef)).toHaveLength(0)
  }, 60_000)
})
