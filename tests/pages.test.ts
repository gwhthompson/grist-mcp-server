/**
 * Live pages-lane tests — src/tools/pages.ts against Docker Grist 1.7.14.
 * executePagesOp is driven with a real DocHandle and a recording applier,
 * exactly as the apply-spec orchestrator drives it.
 *
 * The recorder is the point: every write MUST arrive through it, which the undo
 * test proves — replaying the recorded {actionNum, actionHash} pairs backwards
 * has to erase the whole page, so a write that bypassed `apply` would survive.
 *
 * Three wire facts are regression-locked here, because the engine will not do
 * any of them for us (.claude/research/pages-phase-a-probes.md):
 *   - P-P2: removing a section leaves layoutSpec STALE. A set_page removal that
 *     forgot to rewrite it would leave a leaf pointing at a dead section.
 *   - P-P1: parentKey is mutable, so a widget type change is an in-place update
 *     and the sectionRef survives it.
 *   - Section-removal link cascade (probed 2026-08-06): the engine DOES reset a
 *     dangling linkSrcSectionRef to 0, which is why set_page does not clear it.
 *
 * tests/pages-diff.test.ts owns the pure matching rules; this file owns the wire.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { runApplySpec } from '../src/tools/apply-spec.js'
import { getSchema } from '../src/tools/get-schema.js'
import {
  type DeclaredWidget,
  executePagesOp,
  type LayoutRow,
  type PagesOperation,
  type PagesOpResult,
  type WidgetFilter
} from '../src/tools/pages.js'
import {
  type ApplyResult,
  DocHandle,
  metaRows as rowsOf,
  type TableDataAction,
  WsConnection,
  withDoc
} from '../src/ws.js'
import {
  addRecords,
  asEditor,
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

const refCol = (id: string, target: string) => ({
  id,
  fields: { type: `Ref:${target}`, label: id }
})

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsPages')
  docId = await createTestDoc(env, wsId)

  await createTable(env, docId, 'People', textColumns('Name', 'Email'))
  // Deals.Owner is the ONE Ref:People column — the unambiguous linkTo case.
  await createTable(env, docId, 'Deals', [
    ...textColumns('Title', 'Stage'),
    refCol('Owner', 'People')
  ])
  // Tasks has TWO, so linking Tasks → People must demand linkVia.
  await createTable(env, docId, 'Tasks', [
    ...textColumns('Label'),
    refCol('Owner', 'People'),
    refCol('Reviewer', 'People')
  ])
  // Notes has none, so linking Notes → anything must say so.
  await createTable(env, docId, 'Notes', textColumns('Body'))
  // Closes a People ⇄ Deals reference loop, which is what makes a link CYCLE expressible.
  await rest(env, 'POST', `/docs/${docId}/tables/People/columns`, {
    columns: [refCol('TopDeal', 'Deals')]
  })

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

/** What `act` returns, and how many writes and undos it sent. */
async function countingWrites<T>(act: () => Promise<T>): Promise<{ result: T; writes: number }> {
  const spies = [
    spyOn(DocHandle.prototype, 'applyUserActions'),
    spyOn(DocHandle.prototype, 'applyUserActionsById')
  ]
  try {
    const result = await act()
    return { result, writes: spies.reduce((sent, { mock }) => sent + mock.calls.length, 0) }
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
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

interface Box {
  leaf?: number
  size?: number
  children?: Box[]
  collapsed?: Box[]
}

const pageRow = async (viewRef: number) =>
  (await metaRows('_grist_Views')).find((v) => v.id === viewRef)

const sectionsOf = async (viewRef: number) =>
  (await metaRows('_grist_Views_section')).filter((s) => s.parentId === viewRef)

/** The page's live sectionRefs, ascending — the order-free "which widgets are on it" check. */
const sectionIdsOf = async (viewRef: number) =>
  (await sectionsOf(viewRef)).map((s) => s.id as number).sort((a, b) => a - b)

const ascending = (refs: readonly number[]) => [...refs].sort((a, b) => a - b)

const sectionRow = async (sectionRef: number) =>
  (await metaRows('_grist_Views_section')).find((s) => s.id === sectionRef)

const tableIds = async () => (await metaRows('_grist_Tables')).map((t) => String(t.tableId)).sort()

const layoutOf = async (viewRef: number) =>
  JSON.parse(String((await pageRow(viewRef))?.layoutSpec ?? '{}')) as Box

/** Every leaf in a box tree, depth-first — what actually renders on the page. */
function leaves(box: Box): number[] {
  if (box.leaf !== undefined) return [box.leaf]
  return (box.children ?? []).flatMap(leaves)
}

async function colRefOf(tableId: string, colId: string): Promise<number> {
  const tableRef = (await metaRows('_grist_Tables')).find((t) => t.tableId === tableId)?.id
  const column = (await metaRows('_grist_Tables_column')).find(
    (c) => c.parentId === tableRef && c.colId === colId
  )
  return column?.id as number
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
    expect(leaves(await layoutOf(viewRef))).toEqual(refs)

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

  test('size weights ride into the box tree, on rows and on columns alike', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Weighted',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }, { tableId: 'Notes' }],
      layout: [
        { columns: [0, 1], sizes: [2, 1] },
        { widget: 2, size: 3 }
      ]
    })
    const spec = await layoutOf(viewRef)
    expect(spec.children?.[0]?.children).toEqual([
      { leaf: refs[0] as number, size: 200 },
      { leaf: refs[1] as number, size: 100 }
    ])
    expect(spec.children?.[1]).toEqual({ leaf: refs[2] as number, size: 300 })
  }, 60_000)

  test('a row of size 2 is stored as twice the 100 Grist gives an unsized row, and set_page keeps it', async () => {
    const widgets = [{ tableId: 'People' }, { tableId: 'Deals' }]
    const { viewRef, refs } = await createPage({
      name: 'Half weighted',
      widgets,
      layout: [{ widget: 0, size: 2 }, { widget: 1 }]
    })
    const rows = [{ leaf: refs[0] as number, size: 200 }, { leaf: refs[1] as number }]
    expect((await layoutOf(viewRef)).children).toEqual(rows)

    const { result } = await run({
      op: 'set_page',
      viewRef,
      widgets: [...widgets, { tableId: 'Notes' }]
    })
    const added = result.resolvedSectionRefs?.[2] as number
    expect((await layoutOf(viewRef)).children).toEqual([...rows, { leaf: added }])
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

  test('a layout that orphans, duplicates, out-of-ranges or mis-sizes a widget is rejected before writing', async () => {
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

    const dup = await failure({
      op: 'create_page',
      name: 'BadLayout3',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }],
      layout: [{ columns: [0, 1] }, { widget: 1 }]
    })
    expect(dup.message).toMatch(/more than once/)

    const sizes = await failure({
      op: 'create_page',
      name: 'BadLayout4',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }],
      layout: [{ columns: [0, 1], sizes: [1] }]
    })
    expect(sizes.message).toMatch(/2 column\(s\) but 1 size\(s\)/)

    const unusable: Array<[number, LayoutRow[]]> = [
      [0, [{ widget: 0, size: 0 }, { widget: 1 }]],
      [-1, [{ widget: 0 }, { widget: 1, size: -1 }]],
      [0, [{ columns: [0, 1], sizes: [1, 0] }]]
    ]
    for (const [size, layout] of unusable) {
      const refused = await failure({
        op: 'create_page',
        name: 'BadLayout5',
        widgets: [{ tableId: 'People' }, { tableId: 'Deals' }],
        layout
      })
      expect(refused.message).toContain(`has a size of ${size}, but`)
    }

    expect((await metaRows('_grist_Views')).length).toBe(pagesBefore)
  }, 60_000)
})

describe('widget links', () => {
  test('linkTo wires the child to the source section through its one Ref column (P-L1)', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Linked',
      widgets: [
        { tableId: 'People', title: 'Who' },
        { tableId: 'Deals', linkTo: 0 }
      ]
    })
    const child = (await sectionsOf(viewRef)).find((s) => s.id === refs[1])
    expect(child?.linkSrcSectionRef).toBe(refs[0] as number)
    expect(child?.linkSrcColRef).toBe(0)
    expect(child?.linkTargetColRef).toBe(await colRefOf('Deals', 'Owner'))

    // The source itself is left unlinked — linking is one-directional.
    const source = (await sectionsOf(viewRef)).find((s) => s.id === refs[0])
    expect(source?.linkSrcSectionRef).toBe(0)
  }, 60_000)

  test('a forward reference resolves — widget 0 may link to a widget minted after it', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Forward',
      widgets: [{ tableId: 'Deals', linkTo: 1 }, { tableId: 'People' }]
    })
    const child = (await sectionsOf(viewRef)).find((s) => s.id === refs[0])
    expect(child?.linkSrcSectionRef).toBe(refs[1] as number)
  }, 60_000)

  test('linkVia picks between several qualifying Ref columns, and its absence is an error listing them', async () => {
    const ambiguous = await failure({
      op: 'create_page',
      name: 'Ambiguous',
      widgets: [{ tableId: 'People' }, { tableId: 'Tasks', linkTo: 0 }]
    })
    expect(ambiguous.message).toMatch(/through 2 different columns \(Owner, Reviewer\)/)
    expect(ambiguous.message).toMatch(/Set linkVia/)

    const { viewRef, refs } = await createPage({
      name: 'Via',
      widgets: [{ tableId: 'People' }, { tableId: 'Tasks', linkTo: 0, linkVia: 'Reviewer' }]
    })
    const child = (await sectionsOf(viewRef)).find((s) => s.id === refs[1])
    expect(child?.linkTargetColRef).toBe(await colRefOf('Tasks', 'Reviewer'))
  }, 60_000)

  test('a table with no Ref column to the source says so, and says how to fix it', async () => {
    const err = await failure({
      op: 'create_page',
      name: 'NoRef',
      widgets: [{ tableId: 'People' }, { tableId: 'Notes', linkTo: 0 }]
    })
    expect(err.message).toMatch(/Notes has no Ref:People column to filter by/)
    expect(err.message).toMatch(/add_column/)
  }, 60_000)

  test('a linkVia naming a column that is not a Ref to the source is rejected', async () => {
    const err = await failure({
      op: 'create_page',
      name: 'BadVia',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals', linkTo: 0, linkVia: 'Stage' }]
    })
    expect(err.message).toMatch(/Deals\.Stage is not a Ref:People column/)
    expect(err.message).toMatch(/Owner/)
  }, 60_000)

  test('self-links, cycles, out-of-range indexes and a lone linkVia are all refused before writing', async () => {
    const pagesBefore = (await metaRows('_grist_Views')).length

    const self = await failure({
      op: 'create_page',
      name: 'Self',
      widgets: [{ tableId: 'Deals', linkTo: 0 }]
    })
    expect(self.message).toMatch(/links to itself/)

    // People.TopDeal ↔ Deals.Owner close the reference loop, so both halves resolve and only
    // the cycle check can catch this.
    const cycle = await failure({
      op: 'create_page',
      name: 'Cycle',
      widgets: [
        { tableId: 'People', linkTo: 1 },
        { tableId: 'Deals', linkTo: 0 }
      ]
    })
    expect(cycle.message).toMatch(/is circular/)

    const oob = await failure({
      op: 'create_page',
      name: 'OobLink',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals', linkTo: 7 }]
    })
    expect(oob.message).toMatch(/only 2 widget\(s\)/)

    const lonely = await failure({
      op: 'create_page',
      name: 'LoneVia',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals', linkVia: 'Owner' }]
    })
    expect(lonely.message).toMatch(/linkVia "Owner" without linkTo/)

    expect((await metaRows('_grist_Views')).length).toBe(pagesBefore)
  }, 60_000)
})

describe('set_page — rename', () => {
  test('{viewRef, name} is a pure rename: one apply, widgets and layout untouched', async () => {
    const { viewRef, refs } = await createPage({
      name: 'OldName',
      widgets: [{ tableId: 'People', title: 'Keep me' }, { tableId: 'Deals' }],
      layout: [{ columns: [0, 1] }]
    })
    const layoutBefore = await layoutOf(viewRef)

    const { result, applies } = await run({ op: 'set_page', viewRef, name: 'NewName' })
    expect(applies).toHaveLength(1)
    expect((await pageRow(viewRef))?.name).toBe('NewName')
    expect(result.resolvedSectionRefs).toEqual(ascending(refs))

    expect((await sectionsOf(viewRef)).map((s) => s.id)).toHaveLength(2)
    expect((await sectionRow(refs[0] as number))?.title).toBe('Keep me')
    expect(await layoutOf(viewRef)).toEqual(layoutBefore)
  }, 60_000)

  test('renaming to the name it already has writes nothing', async () => {
    const { viewRef } = await createPage({ name: 'Same', widgets: [{ tableId: 'People' }] })
    const { applies } = await run({ op: 'set_page', viewRef, name: 'Same' })
    expect(applies).toHaveLength(0)
  }, 60_000)

  test('an unknown viewRef is rejected, naming the pages that do exist', async () => {
    const { viewRef } = await createPage({ name: 'Exists', widgets: [{ tableId: 'People' }] })
    const err = await failure({ op: 'set_page', viewRef: 999999, name: 'Nope' })
    expect(err.message).toMatch(/page 999999 does not exist/)
    expect(err.message).toMatch(new RegExp(`${viewRef} \\("Exists"\\)`))
  }, 60_000)

  test('an op that changes nothing at all is refused rather than silently doing nothing', async () => {
    const { viewRef } = await createPage({ name: 'Idle', widgets: [{ tableId: 'People' }] })
    const err = await failure({ op: 'set_page', viewRef })
    expect(err.message).toMatch(/nothing to change on page/)
  }, 60_000)
})

describe('set_page — widget reconcile', () => {
  test('retitles a widget by sectionRef, and a faithful re-declaration writes nothing', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Retitle',
      widgets: [{ tableId: 'People', title: 'Before' }, { tableId: 'Deals' }]
    })

    const { result, applies } = await run({
      op: 'set_page',
      viewRef,
      widgets: [
        { sectionRef: refs[0] as number, tableId: 'People', title: 'After' },
        { sectionRef: refs[1] as number, tableId: 'Deals' }
      ]
    })
    expect(applies).toHaveLength(1)
    expect(result.changed).toEqual({ created: 0, updated: 1, removed: 0 })
    expect(result.resolvedSectionRefs).toEqual(refs)
    expect((await sectionRow(refs[0] as number))?.title).toBe('After')
    // The untouched widget keeps the engine default, not a blanked-out value.
    expect((await sectionRow(refs[1] as number))?.title).toBe('')

    const again = await run({
      op: 'set_page',
      viewRef,
      widgets: [
        { sectionRef: refs[0] as number, tableId: 'People', title: 'After' },
        { sectionRef: refs[1] as number, tableId: 'Deals' }
      ]
    })
    expect(again.applies).toHaveLength(0)
    expect(again.result.changed).toEqual({ created: 0, updated: 0, removed: 0 })
  }, 60_000)

  test('adds a widget: the existing arrangement survives and the new one is appended', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Grow',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }],
      layout: [{ columns: [0, 1] }]
    })

    const { result } = await run({
      op: 'set_page',
      viewRef,
      widgets: [
        { sectionRef: refs[0] as number, tableId: 'People' },
        { sectionRef: refs[1] as number, tableId: 'Deals' },
        { tableId: 'Notes', title: 'Scratch' }
      ]
    })
    const added = (result.resolvedSectionRefs as number[])[2] as number
    expect(result.changed).toEqual({ created: 1, updated: 0, removed: 0 })
    expect(added).toBeGreaterThan(0)

    const spec = await layoutOf(viewRef)
    // The side-by-side row is preserved verbatim; the newcomer becomes a full-width row.
    expect(spec.children?.[0]?.children?.map((c) => c.leaf)).toEqual([refs[0], refs[1]])
    expect(spec.children?.[1]).toEqual({ leaf: added })
    expect((await sectionRow(added))?.title).toBe('Scratch')
    expect(await sectionIdsOf(viewRef)).toEqual(ascending([...refs, added]))
  }, 60_000)

  test('removes an undeclared widget: fields cascade AND the stale layout leaf is rewritten (P-P2)', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Shrink',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }, { tableId: 'Notes' }]
    })
    const doomed = refs[1] as number
    expect(
      (await metaRows('_grist_Views_section_field')).filter((f) => f.parentId === doomed).length
    ).toBeGreaterThan(0)

    const { result } = await run({
      op: 'set_page',
      viewRef,
      widgets: [
        { sectionRef: refs[0] as number, tableId: 'People' },
        { sectionRef: refs[2] as number, tableId: 'Notes' }
      ]
    })
    expect(result.changed).toEqual({ created: 0, updated: 0, removed: 1 })

    expect((await sectionsOf(viewRef)).map((s) => s.id)).toEqual([refs[0], refs[2]])
    // The engine cascades the section's fields…
    expect(
      (await metaRows('_grist_Views_section_field')).filter((f) => f.parentId === doomed)
    ).toHaveLength(0)
    // …but NOT its layout leaf, which is the whole reason set_page rewrites layoutSpec.
    expect(leaves(await layoutOf(viewRef))).toEqual([refs[0] as number, refs[2] as number])
  }, 60_000)

  test('a collapsed widget stays collapsed when widgets are added and removed around it', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Tray',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }, { tableId: 'Tasks' }]
    })
    const [shown, tray, alsoTray] = refs as [number, number, number]
    // As Grist stores it for one shown widget: a bare leaf at the root.
    const stored = { leaf: shown, collapsed: [{ leaf: tray }, { leaf: alsoTray }] }
    await doc.applyUserActions([
      ['UpdateRecord', '_grist_Views', viewRef, { layoutSpec: JSON.stringify(stored) }]
    ])
    const people = { sectionRef: shown, tableId: 'People' }
    const deals = { sectionRef: tray, tableId: 'Deals' }
    const tasks = { sectionRef: alsoTray, tableId: 'Tasks' }
    const declare = async (widgets: DeclaredWidget[]) =>
      (await run({ op: 'set_page', viewRef, widgets })).result.resolvedSectionRefs as number[]

    const added = (await declare([people, deals, tasks, { tableId: 'Notes' }]))[3] as number
    expect(await layoutOf(viewRef)).toEqual({
      children: [{ leaf: shown }, { leaf: added }],
      collapsed: [{ leaf: tray }, { leaf: alsoTray }]
    })

    const notes = { sectionRef: added, tableId: 'Notes' }
    await declare([deals, tasks, notes])
    expect(await layoutOf(viewRef)).toEqual({
      children: [{ leaf: added }],
      collapsed: [{ leaf: tray }, { leaf: alsoTray }]
    })

    const swapped = (await declare([deals, { tableId: 'People' }]))[1] as number
    expect(await layoutOf(viewRef)).toEqual({
      children: [{ leaf: swapped }],
      collapsed: [{ leaf: tray }]
    })

    // Grist never leaves a page with nothing shown, so the last widget comes out of the tray.
    await declare([deals])
    expect(leaves(await layoutOf(viewRef))).toEqual([tray])
  }, 60_000)

  test('changes a widget type in place — same sectionRef, new parentKey (P-P1)', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Retype',
      widgets: [{ tableId: 'People', widgetType: 'grid' }]
    })
    const { result } = await run({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[0] as number, tableId: 'People', widgetType: 'card' }]
    })
    expect(result.changed).toEqual({ created: 0, updated: 1, removed: 0 })
    expect(result.resolvedSectionRefs).toEqual(refs)
    expect((await sectionRow(refs[0] as number))?.parentKey).toBe('single')
    // No remove/re-add: the widget kept its identity, so the layout never had to move.
    expect(leaves(await layoutOf(viewRef))).toEqual(refs)
  }, 60_000)

  test('add, remove and retitle land together in one reconcile', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Reconcile',
      widgets: [{ tableId: 'People', title: 'Old' }, { tableId: 'Deals' }]
    })

    const { result, applies } = await run({
      op: 'set_page',
      viewRef,
      name: 'Reconciled',
      widgets: [
        { sectionRef: refs[0] as number, tableId: 'People', title: 'New' },
        { tableId: 'Tasks', widgetType: 'card_list' }
      ]
    })
    // One apply to mint the newcomer, one for everything else.
    expect(applies).toHaveLength(2)
    expect(result.changed).toEqual({ created: 1, updated: 1, removed: 1 })

    const final = result.resolvedSectionRefs as number[]
    expect((await pageRow(viewRef))?.name).toBe('Reconciled')
    expect((await sectionRow(refs[0] as number))?.title).toBe('New')
    expect((await sectionRow(final[1] as number))?.parentKey).toBe('detail')
    expect(await sectionIdsOf(viewRef)).toEqual(ascending(final))
    expect(leaves(await layoutOf(viewRef))).toEqual(final)
  }, 60_000)

  test('matches by tableId when no sectionRef is given, and rejects the ambiguous case', async () => {
    const { viewRef, refs } = await createPage({
      name: 'ByTable',
      widgets: [{ tableId: 'People', title: 'P' }, { tableId: 'Deals' }]
    })

    // Declaration order against the live sections: Deals first, People second.
    const { result } = await run({
      op: 'set_page',
      viewRef,
      widgets: [
        { tableId: 'Deals', title: 'D2' },
        { tableId: 'People', title: 'P2' }
      ]
    })
    expect(result.changed).toEqual({ created: 0, updated: 2, removed: 0 })
    expect(result.resolvedSectionRefs).toEqual([refs[1] as number, refs[0] as number])
    expect((await sectionRow(refs[1] as number))?.title).toBe('D2')

    const err = await failure({
      op: 'set_page',
      viewRef,
      widgets: [{ tableId: 'People' }, { tableId: 'People' }, { tableId: 'Deals' }]
    })
    expect(err.message).toMatch(/ambiguous/)
  }, 60_000)

  test('an empty widget set is refused and points at remove_page, layout or not', async () => {
    const { viewRef, refs } = await createPage({ name: 'Keepme', widgets: [{ tableId: 'People' }] })
    const err = await failure({ op: 'set_page', viewRef, widgets: [] })
    expect(err.message).toMatch(new RegExp(`op:"remove_page", viewRef:${viewRef}`))

    // A layout alongside it must not shadow the useful error with an index complaint.
    const withLayout = await failure({
      op: 'set_page',
      viewRef,
      widgets: [],
      layout: [{ widget: 0 }]
    })
    expect(withLayout.message).toMatch(/remove_page/)

    // Refusing wrote nothing: the page still has its widget.
    expect((await sectionsOf(viewRef)).map((s) => s.id)).toEqual(refs)
  }, 60_000)

  test('a sectionRef from another page is refused, naming this page’s widgets', async () => {
    const other = await createPage({ name: 'Other', widgets: [{ tableId: 'Deals' }] })
    const { viewRef } = await createPage({ name: 'Mine', widgets: [{ tableId: 'People' }] })
    const err = await failure({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: other.refs[0] as number, tableId: 'Deals' }]
    })
    expect(err.message).toMatch(new RegExp(`sectionRef ${other.refs[0]}, which is not a widget`))
    expect(err.message).toMatch(/People/)
  }, 60_000)
})

describe('set_page — layout and links', () => {
  test('layout leaves are widget INDEXES, and the bad shapes are refused before writing', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Rearrange',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }]
    })
    const declared = [
      { sectionRef: refs[1] as number, tableId: 'Deals' },
      { sectionRef: refs[0] as number, tableId: 'People' }
    ]

    const { applies } = await run({
      op: 'set_page',
      viewRef,
      widgets: declared,
      layout: [{ widget: 0 }, { widget: 1 }]
    })
    expect(applies).toHaveLength(1)
    expect(leaves(await layoutOf(viewRef))).toEqual([refs[1] as number, refs[0] as number])

    const orphan = await failure({
      op: 'set_page',
      viewRef,
      widgets: declared,
      layout: [{ widget: 0 }]
    })
    expect(orphan.message).toMatch(/set_page layout omits widget index 1/)

    const dup = await failure({
      op: 'set_page',
      viewRef,
      widgets: declared,
      layout: [{ widget: 0 }, { widget: 0 }]
    })
    expect(dup.message).toMatch(/more than once/)

    const oob = await failure({
      op: 'set_page',
      viewRef,
      widgets: declared,
      layout: [{ columns: [0, 9] }]
    })
    expect(oob.message).toMatch(/only 2 widget\(s\)/)

    const bare = await failure({ op: 'set_page', viewRef, layout: [{ widget: 0 }] })
    expect(bare.message).toMatch(/needs "widgets" beside it/)

    const unusable: Array<[LayoutRow[], RegExp]> = [
      [[{ columns: [0, 1, 2], sizes: [1, 1, 0] }], /set_page layout row 0 has a size of 0, but/],
      [[{ columns: [0, 1] }], /omits widget index 2/]
    ]
    for (const [layout, message] of unusable) {
      const { result, writes } = await countingWrites(() =>
        failure({ op: 'set_page', viewRef, widgets: [...declared, { tableId: 'Notes' }], layout })
      )
      expect(result.message).toMatch(message)
      expect(writes).toBe(0)
    }

    // Every rejection wrote nothing: the round-tripped order still stands.
    expect(leaves(await layoutOf(viewRef))).toEqual([refs[1] as number, refs[0] as number])
  }, 60_000)

  test('links can be added to, and cleared from, live widgets', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Relink',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals' }]
    })
    const source = { sectionRef: refs[0] as number, tableId: 'People' }
    const child = { sectionRef: refs[1] as number, tableId: 'Deals' }

    await run({ op: 'set_page', viewRef, widgets: [source, { ...child, linkTo: 0 }] })
    expect((await sectionRow(refs[1] as number))?.linkSrcSectionRef).toBe(refs[0] as number)

    // Re-declaring the same link is a no-op; only linkTo:null takes it off.
    const noop = await run({ op: 'set_page', viewRef, widgets: [source, { ...child, linkTo: 0 }] })
    expect(noop.applies).toHaveLength(0)

    await run({ op: 'set_page', viewRef, widgets: [source, { ...child, linkTo: null }] })
    expect((await sectionRow(refs[1] as number))?.linkSrcSectionRef).toBe(0)
  }, 60_000)

  test('a circle that a declared link closes with a stored one is refused; a stored circle elsewhere stays', async () => {
    const { viewRef, refs } = await createPage({
      name: 'StoredLink',
      widgets: [{ tableId: 'People' }, { tableId: 'People', linkTo: 0 }, { tableId: 'People' }]
    })
    const widgets = refs.map((sectionRef) => ({ sectionRef, tableId: 'People' }))
    const [first, second, third] = widgets
    const before = await sectionsOf(viewRef)
    const err = await failure({
      op: 'set_page',
      viewRef,
      widgets: [{ ...first, linkTo: 1 }, second, third] as DeclaredWidget[]
    })
    expect(err.message).toMatch(/is circular/)
    expect(await sectionsOf(viewRef)).toEqual(before)

    await doc.applyUserActions([
      ['UpdateRecord', '_grist_Views_section', refs[0] as number, { linkSrcSectionRef: refs[1] }]
    ])
    await run({
      op: 'set_page',
      viewRef,
      widgets: [first, second, { ...third, linkTo: 0 }] as DeclaredWidget[]
    })
    expect((await sectionsOf(viewRef)).map((s) => s.linkSrcSectionRef)).toEqual([
      refs[1] as number,
      refs[0] as number,
      refs[0] as number
    ])
  }, 60_000)

  test('a chart, or a reference column of a custom widget, is no link source, but a stored link to one stays', async () => {
    const chart = { tableId: 'People', chart: { type: 'bar' as const } }
    const custom = { tableId: 'Notes', custom: { url: 'https://example.com/w' } }
    const { viewRef, refs } = await createPage({
      name: 'FromChart',
      widgets: [chart, { tableId: 'People' }]
    })
    const stored = (linkTo?: number) =>
      refs.map((sectionRef, i) => ({
        sectionRef,
        tableId: 'People',
        ...(i === 1 && linkTo !== undefined ? { linkTo } : {})
      }))
    const inOneCall = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [chart, { tableId: 'People', linkTo: 0 }]
    })
    const toStored = await failure({ op: 'set_page', viewRef, widgets: stored(0) })
    for (const err of [inOneCall, toStored])
      expect(err.message).toMatch(/widget 1 links to widget 0, a chart\. No row can be selected/)
    const throughColumn = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [
        { tableId: 'Tasks', custom: custom.custom },
        { tableId: 'People', linkTo: 0, linkVia: 'Owner' }
      ]
    })
    expect(throughColumn.message).toMatch(
      /a custom widget, through a reference column of its table/
    )

    await doc.applyUserActions([
      ['UpdateRecord', '_grist_Views_section', refs[1] as number, { linkSrcSectionRef: refs[0] }]
    ])
    expect((await run({ op: 'set_page', viewRef, widgets: stored(0) })).applies).toHaveLength(0)

    const grids = await createPage({
      name: 'GridSource',
      widgets: [custom, { tableId: 'Notes' }, { tableId: 'Notes', linkTo: 1 }]
    })
    const [, source, linked] = grids.refs
    const turned = (link: Partial<DeclaredWidget>): PagesOperation => ({
      op: 'set_page',
      viewRef: grids.viewRef,
      widgets: [
        { sectionRef: source, tableId: 'Notes', chart: chart.chart },
        { sectionRef: linked, tableId: 'Notes', ...link }
      ]
    })
    for (const link of [{ linkTo: 0 }, {}])
      expect((await failure(turned(link))).message).toMatch(/a chart\. No row can be selected/)
    await run(turned({ linkTo: null }))

    const owners = await createPage({
      name: 'ColumnSource',
      widgets: [{ tableId: 'Tasks' }, { tableId: 'People', linkTo: 0, linkVia: 'Owner' }]
    })
    const intoCustom = await failure({
      op: 'set_page',
      viewRef: owners.viewRef,
      widgets: [{ tableId: 'Tasks', custom: custom.custom }, { tableId: 'People' }]
    })
    expect(intoCustom.message).toMatch(/a custom widget, through a reference column of its table/)
  }, 60_000)

  test('removing a link SOURCE leaves no dangling link — the engine cascade does it for us', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Dangle',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals', linkTo: 0 }]
    })
    expect((await sectionRow(refs[1] as number))?.linkSrcSectionRef).toBe(refs[0] as number)

    // Drop the People widget the Deals widget was filtering by.
    await run({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[1] as number, tableId: 'Deals' }]
    })

    const survivor = await sectionRow(refs[1] as number)
    expect(survivor).toBeDefined()
    // Probed on 1.7.14: the engine resets the dangling source ref itself, so set_page does not.
    expect(survivor?.linkSrcSectionRef).toBe(0)
    expect(leaves(await layoutOf(viewRef))).toEqual([refs[1] as number])
  }, 60_000)
})

describe('remove_page', () => {
  test('cascades the whole view but leaves the underlying data table intact', async () => {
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

  test('takes a summary table no other widget shows, added columns too; undo restores it', async () => {
    const { viewRef } = await createPage({
      name: 'Summary only here',
      widgets: [{ tableId: 'Deals', groupBy: ['Title'] }]
    })
    await doc.applyUserActions([
      ['AddColumn', 'Deals_summary_Title', 'Titles', { formula: 'len($group)', isFormula: true }]
    ])
    const columnsOf = async (tableId: string) => {
      const tableRef = (await metaRows('_grist_Tables')).find((t) => t.tableId === tableId)?.id
      return (await metaRows('_grist_Tables_column'))
        .filter((c) => c.parentId === tableRef)
        .map((c) => c.colId)
    }
    expect(await columnsOf('Deals_summary_Title')).toContain('Titles')

    await doc.startBundle()
    let removed: { applies: ApplyResult[] }
    try {
      removed = await run({ op: 'remove_page', viewRef })
    } finally {
      await doc.stopBundle()
    }
    expect(await tableIds()).not.toContain('Deals_summary_Title')

    await doc.applyUserActionsById(
      removed.applies.map((a) => a.actionNum),
      removed.applies.map((a) => a.actionHash as string),
      true
    )
    expect(await columnsOf('Deals_summary_Title')).toContain('Titles')
    expect(await pageRow(viewRef)).toBeDefined()
  }, 60_000)
})

describe('a widget whose table access rules hide from the caller', () => {
  const REFUSED = /holds a widget whose table access rules hide from this API key's user/
  const NOT_OWNER = 'user.Access != OWNER'
  const META = [
    '_grist_Views',
    '_grist_Pages',
    '_grist_Views_section',
    '_grist_Views_section_field',
    '_grist_Filters'
  ]

  const addRule = (own: string, tableId: string, aclFormula: string, text: string, colIds = '*') =>
    rest(env, 'POST', `/docs/${own}/apply`, [
      ['AddRecord', '_grist_ACLResources', -1, { tableId, colIds }],
      ['AddRecord', '_grist_ACLRules', null, { resource: -1, aclFormula, permissionsText: text }]
    ])

  /** A document with the page "Mixed", which shows Open and Secret, and the page "Clear", which shows Open. */
  async function twoPages() {
    const own = await createTestDoc(env, wsId, 'DocHiddenWidget')
    await createTable(env, own, 'Open', textColumns('A'))
    await createTable(env, own, 'Secret', textColumns('S', 'Dept'))
    const { applied } = await runApplySpec(env, {
      docId: own,
      operations: [
        {
          op: 'create_page',
          name: 'Mixed',
          widgets: [
            { tableId: 'Open' },
            { tableId: 'Secret', title: 'Payroll', filters: [{ colId: 'S', included: ['s'] }] }
          ],
          layout: [{ columns: [0, 1], sizes: [2, 1] }]
        },
        { op: 'create_page', name: 'Clear', widgets: [{ tableId: 'Open' }] }
      ]
    })
    const [mixed, clear] = (applied ?? []).map((step) => step.resolvedViewRef as number)
    return {
      own,
      mixed: mixed as number,
      clear: clear as number,
      secretSection: applied?.[0]?.resolvedSectionRefs?.[1] as number
    }
  }

  const onlyOpen = (viewRef: number) => ({
    op: 'set_page' as const,
    viewRef,
    widgets: [{ tableId: 'Open', title: 'Kept' }]
  })
  const removal = (viewRef: number) => ({ op: 'remove_page' as const, viewRef })
  const stored = (own: string) => Promise.all(META.map((tableId) => records(env, own, tableId)))
  const sectionsStored = async (own: string, viewRef: number) =>
    (await records(env, own, '_grist_Views_section')).filter((s) => s.fields.parentId === viewRef)

  test('set_page with widgets and remove_page are refused, and the page stays as the owner left it', async () => {
    const { own, mixed, secretSection } = await twoPages()
    await addRule(own, 'Secret', NOT_OWNER, '-R')

    const sent = await asEditor(() =>
      withDoc(env, own, async (opened) => [
        opened.meta._grist_Views_section as TableDataAction,
        await opened.fetchTable('_grist_Views_section')
      ])
    )
    for (const sections of sent)
      expect(rowsOf(sections).find((s) => s.id === secretSection)).toMatchObject({
        parentId: mixed,
        tableRef: 0,
        title: ''
      })

    const before = await stored(own)
    for (const operation of [
      onlyOpen(mixed),
      { ...onlyOpen(mixed), name: 'Renamed' },
      { ...onlyOpen(mixed), layout: [{ widget: 0 }] },
      removal(mixed)
    ]) {
      const { result: report, writes } = await countingWrites(() =>
        asEditor(() => runApplySpec(env, { docId: own, operations: [operation] }))
      )
      expect(writes).toBe(0)
      expect(report.success).toBe(false)
      expect(report.message).toMatch(REFUSED)
      expect(report.message).toContain(`${operation.op}: page ${mixed}`)
      expect(report.undoToken).toBeUndefined()
      expect(await stored(own)).toEqual(before)
    }
  }, 60_000)

  test('the page can still be renamed and moved, and a page the caller sees in full reconciled and removed', async () => {
    const { own, mixed, clear } = await twoPages()
    await addRule(own, 'Secret', NOT_OWNER, '-R')
    const before = await sectionsStored(own, mixed)
    for (const operation of [
      { op: 'set_page' as const, viewRef: mixed, name: 'Renamed' },
      { op: 'set_page' as const, viewRef: mixed, position: 0 },
      onlyOpen(clear),
      removal(clear)
    ]) {
      const report = await asEditor(() =>
        runApplySpec(env, { docId: own, operations: [operation] })
      )
      expect(report.message).toStartWith('Committed 1 operation')
    }
    expect(before).toHaveLength(2)
    expect(await sectionsStored(own, mixed)).toEqual(before)
    const views = await records(env, own, '_grist_Views')
    expect(views.find((v) => v.id === mixed)?.fields.name).toBe('Renamed')
    expect(views.some((v) => v.id === clear)).toBe(false)
    const pages = await records(env, own, '_grist_Pages')
    pages.sort((a, b) => Number(a.fields.pagePos) - Number(b.fields.pagePos))
    expect(pages[0]?.fields.viewRef).toBe(mixed)
  }, 60_000)

  test('an owner who sees every table removes the widget, takes it back, and removes the page', async () => {
    const { own, mixed } = await twoPages()
    await addRule(own, 'Secret', NOT_OWNER, '-R')
    const before = await stored(own)

    const reconciled = await runApplySpec(env, { docId: own, operations: [onlyOpen(mixed)] })
    expect(reconciled.applied?.[0]?.summary).toContain('1 removed')
    const undone = await runApplySpec(env, {
      docId: own,
      mode: 'undo',
      undoToken: reconciled.undoToken
    })
    expect(undone.success).toBe(true)
    expect(await stored(own)).toEqual(before)

    const removed = await runApplySpec(env, { docId: own, operations: [removal(mixed)] })
    expect(removed.success).toBe(true)
    expect(await sectionsStored(own, mixed)).toEqual([])
  }, 60_000)

  test('an owner under a rule for everyone is refused, by apply and by validate', async () => {
    const { own, mixed } = await twoPages()
    await addRule(own, 'Secret', 'True', '-R')
    for (const operation of [onlyOpen(mixed), removal(mixed)]) {
      const applied = await runApplySpec(env, { docId: own, operations: [operation] })
      expect(applied.success).toBe(false)
      expect(applied.message).toMatch(REFUSED)

      const validated = await runApplySpec(env, {
        docId: own,
        mode: 'validate',
        operations: [operation]
      })
      expect(validated.success).toBe(true)
      expect(validated.validation?.ok).toBe(false)
      expect(validated.validation?.structuralError).toMatch(REFUSED)
    }
  }, 60_000)

  test('a widget with one hidden column is still the caller’s to remove', async () => {
    const { own, mixed } = await twoPages()
    await addRule(own, 'Secret', NOT_OWNER, '-R', 'S')
    const report = await asEditor(() =>
      runApplySpec(env, { docId: own, operations: [onlyOpen(mixed)] })
    )
    expect(report.applied?.[0]?.summary).toContain('1 removed')
  }, 60_000)

  test('where a default rule hides the metadata, remove_page fails with Grist’s own refusal before any write', async () => {
    const { own, clear } = await twoPages()
    await addRule(own, '*', NOT_OWNER, '-R')
    await addRule(own, 'Open', NOT_OWNER, '+R')
    const before = await stored(own)
    const { result: report, writes } = await countingWrites(() =>
      asEditor(() => runApplySpec(env, { docId: own, operations: [removal(clear)] }))
    )

    expect(writes).toBe(0)
    expect(report.message).toContain('Blocked by table read access rules')
    expect(report.message).not.toMatch(REFUSED)
    expect(report).toMatchObject({
      success: false,
      partial: false,
      failedOpIndex: 0,
      applied: [],
      reverted: { attempted: false, reverted: false, note: 'nothing to undo' }
    })
    expect(report.undoToken).toBeUndefined()
    expect(await stored(own)).toEqual(before)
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

  test('a set_page reconcile reverts as one token, restoring the widget it removed', async () => {
    const { viewRef, refs } = await createPage({
      name: 'UndoSet',
      widgets: [{ tableId: 'People', title: 'Original' }, { tableId: 'Deals' }]
    })

    await doc.startBundle()
    let reconciled: { result: PagesOpResult; applies: ApplyResult[] }
    try {
      reconciled = await run({
        op: 'set_page',
        viewRef,
        name: 'UndoSetChanged',
        widgets: [
          { sectionRef: refs[0] as number, tableId: 'People', title: 'Changed' },
          { tableId: 'Notes' }
        ]
      })
    } finally {
      await doc.stopBundle()
    }
    expect(reconciled.result.changed).toEqual({ created: 1, updated: 1, removed: 1 })
    expect((await sectionsOf(viewRef)).map((s) => s.id)).not.toContain(refs[1] as number)

    await doc.applyUserActionsById(
      reconciled.applies.map((a) => a.actionNum),
      reconciled.applies.map((a) => a.actionHash as string),
      true
    )

    expect((await pageRow(viewRef))?.name).toBe('UndoSet')
    expect((await sectionRow(refs[0] as number))?.title).toBe('Original')
    // The removed widget is back, and the minted one is gone.
    expect(await sectionIdsOf(viewRef)).toEqual(ascending(refs))
    expect(leaves(await layoutOf(viewRef)).sort((a, b) => a - b)).toEqual(ascending(refs))
  }, 60_000)
})

describe('link shapes beyond a Ref in the child (client-verified 2026-09-02)', () => {
  test('same table: the card follows the selected record — both column refs 0', async () => {
    const { refs } = await createPage({
      name: 'Detail',
      widgets: [{ tableId: 'People' }, { tableId: 'People', widgetType: 'card', linkTo: 0 }]
    })
    expect(await sectionRow(refs[1] as number)).toMatchObject({
      linkSrcSectionRef: refs[0],
      linkSrcColRef: 0,
      linkTargetColRef: 0
    })
  })

  test('a Ref in the SOURCE table shows the referenced record: linkSrcColRef set, target 0', async () => {
    // People has no Ref:Tasks; Tasks has Owner AND Reviewer → linkVia picks the source-side column.
    const { refs } = await createPage({
      name: 'Owner card',
      widgets: [
        { tableId: 'Tasks' },
        { tableId: 'People', widgetType: 'card', linkTo: 0, linkVia: 'Owner' }
      ]
    })
    expect(await sectionRow(refs[1] as number)).toMatchObject({
      linkSrcSectionRef: refs[0],
      linkSrcColRef: await colRefOf('Tasks', 'Owner'),
      linkTargetColRef: 0
    })
    const err = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId: 'Tasks' }, { tableId: 'People', widgetType: 'card', linkTo: 0 }]
    })
    expect(err.message).toMatch(/2 different columns \(Owner, Reviewer\) of Tasks/)
  })

  test('a Ref in the CHILD wins over one in the source when both exist (the usual filter)', async () => {
    // Deals.Owner → People AND People.TopDeal → Deals: a Deals grid under People filters by Owner.
    const { refs } = await createPage({
      name: 'Both ways',
      widgets: [{ tableId: 'People' }, { tableId: 'Deals', linkTo: 0 }]
    })
    expect(await sectionRow(refs[1] as number)).toMatchObject({
      linkSrcColRef: 0,
      linkTargetColRef: await colRefOf('Deals', 'Owner')
    })
  })

  test('a groupBy widget selects its group (0,0) and cannot itself be a link target', async () => {
    const { refs, result } = await (async () => {
      const r = await run({
        op: 'create_page',
        name: 'Grouped',
        widgets: [
          { tableId: 'Deals', groupBy: ['Stage'], title: 'By stage' },
          { tableId: 'Deals', linkTo: 0, title: 'In group' }
        ]
      })
      return { refs: r.result.resolvedSectionRefs as number[], result: r.result }
    })()
    expect(result.resolvedWidgetTables).toEqual(['Deals_summary_Stage', 'Deals'])
    expect(await sectionRow(refs[1] as number)).toMatchObject({
      linkSrcSectionRef: refs[0],
      linkSrcColRef: 0,
      linkTargetColRef: 0
    })
    const asTarget = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId: 'Deals' }, { tableId: 'Deals', groupBy: ['Stage'], linkTo: 0 }]
    })
    expect(asTarget.message).toMatch(/can be linked FROM/)
    const otherTable = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [
        { tableId: 'Deals', groupBy: ['Stage'] },
        { tableId: 'People', linkTo: 0 }
      ]
    })
    expect(otherTable.message).toMatch(/OWN source table/)
  })
})

describe('summary, chart and custom widgets', () => {
  beforeAll(async () => {
    await rest(env, 'POST', `/docs/${docId}/tables/Deals/columns`, {
      columns: [
        { id: 'Amount', fields: { type: 'Numeric', label: 'Amount' } },
        { id: 'Due', fields: { type: 'Date', label: 'Due' } }
      ]
    })
    await addRecords(env, docId, 'Deals', [
      { Title: 'A', Stage: 'Won', Amount: 10 },
      { Title: 'B', Stage: 'Won', Amount: 20 },
      { Title: 'C', Stage: 'Lost', Amount: 5 }
    ])
  })

  test('groupBy mints the summary table (group, count, a SUM per numeric column) and reports its id', async () => {
    const { result } = await run({
      op: 'create_page',
      name: 'Summary',
      widgets: [{ tableId: 'Deals', groupBy: ['Owner', 'Stage'], title: 'By owner and stage' }]
    })
    expect(result.resolvedWidgetTables).toEqual(['Deals_summary_Owner_Stage'])
    expect(await tableIds()).toContain('Deals_summary_Owner_Stage')
    const summaryRef = (await metaRows('_grist_Tables')).find(
      (t) => t.tableId === 'Deals_summary_Owner_Stage'
    )?.id
    const cols = (await metaRows('_grist_Tables_column'))
      .filter((c) => c.parentId === summaryRef)
      .map((c) => String(c.colId))
    expect(cols).toEqual(expect.arrayContaining(['Owner', 'Stage', 'group', 'count', 'Amount']))
    const section = await sectionRow(result.resolvedSectionRefs?.[0] as number)
    expect(section?.tableRef).toBe(summaryRef)
    expect(section?.title).toBe('By owner and stage')
  })

  test('a summary named by its own table id is the widget its source and groupBy name', async () => {
    const own = 'Deals_summary_Owner'
    const { viewRef, refs } = await createPage({
      name: 'OwnId',
      widgets: [
        { tableId: 'Deals', groupBy: ['Owner'], sort: ['-count'] },
        { tableId: 'Deals', linkTo: 0 },
        { tableId: 'People' }
      ]
    })
    const declare = (summary: DeclaredWidget) =>
      run({
        op: 'set_page',
        viewRef,
        widgets: [summary, { tableId: 'Deals', linkTo: 0 }, { tableId: 'People' }]
      })
    const before = await sectionsOf(viewRef)
    for (const summary of [
      { tableId: 'Deals', groupBy: ['Owner'] },
      { tableId: own },
      { tableId: own, sectionRef: refs[0] as number }
    ])
      expect((await declare(summary)).applies).toHaveLength(0)
    expect(await sectionsOf(viewRef)).toEqual(before)

    await declare({ tableId: own, linkTo: 2 })
    expect(await sectionRow(refs[0] as number)).toMatchObject({
      linkSrcSectionRef: refs[2],
      linkTargetColRef: await colRefOf(own, 'Owner')
    })
  }, 60_000)

  test('a summary of a summary is refused before any write, naming the source table', async () => {
    const { viewRef } = await createPage({
      name: 'ByStage',
      widgets: [{ tableId: 'Deals' }, { tableId: 'Deals', groupBy: ['Stage'] }]
    })
    const before = [await tableIds(), await metaRows('_grist_Views_section')]
    const widgets = [{ tableId: 'Deals_summary_Stage', groupBy: ['Stage'] }]
    for (const op of [
      { op: 'set_page', viewRef, widgets },
      { op: 'create_page', name: 'x', widgets }
    ] satisfies PagesOperation[]) {
      const refusal =
        /groups Deals_summary_Stage, which is itself a summary table.*tableId:"Deals", and group by that table's own columns/
      expect((await failure(op)).message).toMatch(refusal)
      const validated = await runApplySpec(env, { docId, mode: 'validate', operations: [op] })
      expect(validated.validation?.structuralError).toMatch(refusal)
    }
    expect([await tableIds(), await metaRows('_grist_Views_section')]).toEqual(before)
  }, 60_000)

  test('an unknown groupBy column is refused before any write, naming the real columns', async () => {
    const before = await tableIds()
    const err = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId: 'Deals', groupBy: ['Nope'] }]
    })
    expect(err.message).toMatch(/groups Deals by "Nope"/)
    expect(err.message).toMatch(/Title, Stage, Owner/)
    expect(await tableIds()).toEqual(before)
  })

  test('groupBy on a column called group, or on Attachments, is refused and the document still takes writes', async () => {
    await rest(env, 'POST', `/docs/${docId}/tables`, {
      tables: [
        {
          id: 'Files',
          columns: [
            { id: 'Group', fields: { type: 'Text' } },
            { id: 'Scans', fields: { type: 'Attachments' } }
          ]
        }
      ]
    })
    await addRecords(env, docId, 'Files', [{ Group: 'a' }])
    const { viewRef, refs } = await createPage({ name: 'Files', widgets: [{ tableId: 'Files' }] })
    const before = await tableIds()
    for (const [colId, why] of [
      ['Group', /every summary table has a column "group" of its own/],
      ['Scans', /an Attachments column\. Grist cannot group by one/]
    ] as const) {
      const summary = { tableId: 'Files', groupBy: [colId] }
      const created = await failure({ op: 'create_page', name: 'x', widgets: [summary] })
      expect(created.message).toMatch(why)
      const added = await failure({
        op: 'set_page',
        viewRef,
        widgets: [{ sectionRef: refs[0], tableId: 'Files' }, summary]
      })
      expect(added.message).toMatch(why)
    }
    expect(await tableIds()).toEqual(before)
    expect(await addRecords(env, docId, 'Files', [{ Group: 'b' }])).toEqual([2])
  })

  test('a summary stored with group as its column, which Grist lets a user make, is not refused', async () => {
    const files = (await metaRows('_grist_Tables')).find((t) => t.tableId === 'Files')?.id as number
    const made = await doc.applyUserActions([
      ['CreateViewSection', files, 0, 'record', [await colRefOf('Files', 'Group')], null]
    ])
    const { viewRef } = made.retValues[0] as { viewRef: number }
    const page = (await getSchema(env, { docId, includePages: true })).pages?.find(
      (p) => p.viewRef === viewRef
    )
    const widgets = page?.widgets as unknown as DeclaredWidget[]
    expect((await run({ op: 'set_page', viewRef, widgets })).applies).toHaveLength(0)
  })

  test('a chart widget: parentKey chart, chartType + options, axes from columns', async () => {
    const { refs } = await createPage({
      name: 'Chart',
      widgets: [
        {
          tableId: 'Deals',
          widgetType: 'chart',
          chart: { type: 'bar', options: { stacked: true, orientation: 'h' } },
          columns: ['Stage', 'Amount']
        }
      ]
    })
    const section = await sectionRow(refs[0] as number)
    // An empty chartType is a bar chart (ViewSectionRec chartTypeDef), so bar writes nothing.
    expect(section).toMatchObject({ parentKey: 'chart', chartType: '' })
    expect(JSON.parse(String(section?.options))).toEqual({ stacked: true, orientation: 'h' })
    const fields = (await metaRows('_grist_Views_section_field'))
      .filter((f) => f.parentId === refs[0])
      .sort((a, b) => Number(a.parentPos) - Number(b.parentPos))
      .map((f) => f.colRef)
    expect(fields).toEqual([await colRefOf('Deals', 'Stage'), await colRefOf('Deals', 'Amount')])
    const err = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId: 'Deals', widgetType: 'grid', chart: { type: 'pie' } }]
    })
    expect(err.message).toMatch(/Set widgetType:"chart"/)
  })

  test('a custom widget stores its URL and access in options.customView', async () => {
    const { refs } = await createPage({
      name: 'Custom',
      widgets: [
        {
          tableId: 'Deals',
          widgetType: 'custom',
          custom: { url: 'https://example.com/widget', access: 'full' }
        }
      ]
    })
    const section = await sectionRow(refs[0] as number)
    expect(section?.parentKey).toBe('custom')
    const options = JSON.parse(String(section?.options)) as { customView: string }
    expect(JSON.parse(options.customView)).toMatchObject({
      mode: 'url',
      url: 'https://example.com/widget',
      access: 'full'
    })
    const err = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId: 'Deals', widgetType: 'custom' }]
    })
    expect(err.message).toMatch(/no "custom" block/)
  })

  test('a chart or custom block with no widgetType makes that kind of widget', async () => {
    const { refs } = await createPage({
      name: 'Implied',
      widgets: [
        { tableId: 'Deals', chart: { type: 'pie' }, columns: ['Stage', 'Amount'] },
        { tableId: 'Deals', custom: { url: 'https://example.com/implied' } }
      ]
    })
    expect((await sectionRow(refs[0] as number))?.parentKey).toBe('chart')
    const custom = await sectionRow(refs[1] as number)
    expect(custom?.parentKey).toBe('custom')
    expect(JSON.parse(JSON.parse(String(custom?.options)).customView).access).toBe('none')
  })

  test('a custom widget keeps its stored settings on the same URL and starts afresh on a new one', async () => {
    const url = 'https://example.com/mapped'
    const { viewRef, refs } = await createPage({
      name: 'Mapped',
      widgets: [{ tableId: 'Deals', custom: { url, access: 'full' } }]
    })
    const sectionRef = refs[0] as number
    const customView = async () =>
      JSON.parse(
        String(
          (JSON.parse(String((await sectionRow(sectionRef))?.options)) as { customView: string })
            .customView
        )
      ) as Record<string, unknown>
    const mapped = {
      ...(await customView()),
      columnsMapping: { Label: await colRefOf('Deals', 'Title') },
      widgetOptions: { colour: 'red' },
      renderAfterReady: true
    }
    await doc.applyUserActions([
      [
        'UpdateRecord',
        '_grist_Views_section',
        sectionRef,
        { options: JSON.stringify({ customView: JSON.stringify(mapped) }) }
      ]
    ])
    const setCustom = (custom: { url: string; access?: 'none' | 'read table' | 'full' }) =>
      run({ op: 'set_page', viewRef, widgets: [{ sectionRef, tableId: 'Deals', custom }] })

    expect((await setCustom({ url })).applies).toHaveLength(0)
    await setCustom({ url, access: 'read table' })
    expect(await customView()).toEqual({ ...mapped, access: 'read table' })

    await setCustom({ url: 'https://example.com/named', access: 'full' })
    expect(await customView()).toMatchObject({ access: 'full' })
    await setCustom({ url: 'https://example.com/other' })
    expect(await customView()).toMatchObject({
      mode: 'url',
      url: 'https://example.com/other',
      access: 'none',
      widgetId: null,
      widgetDef: null,
      pluginId: '',
      widgetOptions: null,
      columnsMapping: null,
      renderAfterReady: false
    })
  })
})

describe('per-widget columns, sort and filters', () => {
  test('columns hides, orders and re-adds fields; a faithful re-declaration writes nothing', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Cols',
      widgets: [{ tableId: 'Deals', columns: ['Title', 'Owner'] }]
    })
    const fieldsOf = async () =>
      (await metaRows('_grist_Views_section_field'))
        .filter((f) => f.parentId === refs[0])
        .sort((a, b) => Number(a.parentPos) - Number(b.parentPos))
        .map((f) => f.colRef)
    const [title, owner, stage] = await Promise.all([
      colRefOf('Deals', 'Title'),
      colRefOf('Deals', 'Owner'),
      colRefOf('Deals', 'Stage')
    ])
    expect(await fieldsOf()).toEqual([title, owner])

    const same = await run({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[0], tableId: 'Deals', columns: ['Title', 'Owner'] }]
    })
    expect(same.applies).toHaveLength(0)

    await run({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[0], tableId: 'Deals', columns: ['Stage', 'Owner', 'Title'] }]
    })
    expect(await fieldsOf()).toEqual([stage, owner, title])

    const err = await failure({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[0], tableId: 'Deals', columns: ['Nope'] }]
    })
    expect(err.message).toMatch(/"columns" names "Nope"/)
  })

  test('sort writes signed colRefs with flags; filters are _grist_Filters rows replaced as a set', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Sorted',
      widgets: [
        {
          tableId: 'Deals',
          sort: ['-Amount', 'Title:naturalSort'],
          filters: [
            { colId: 'Stage', included: ['Won'] },
            { colId: 'Amount', min: 10, max: 100, pinned: false },
            { colId: 'Due', included: ['2026-01-01'] }
          ]
        }
      ]
    })
    const amount = await colRefOf('Deals', 'Amount')
    const section = await sectionRow(refs[0] as number)
    expect(section?.sortColRefs).toBe(
      JSON.stringify([-amount, `${await colRefOf('Deals', 'Title')}:naturalSort`])
    )
    const filtersOf = async () =>
      (await metaRows('_grist_Filters'))
        .filter((f) => f.viewSectionRef === refs[0])
        .map((f) => ({ colRef: f.colRef, filter: f.filter, pinned: f.pinned }))
    expect(await filtersOf()).toEqual(
      expect.arrayContaining([
        { colRef: await colRefOf('Deals', 'Stage'), filter: '{"included":["Won"]}', pinned: true },
        { colRef: amount, filter: '{"min":10,"max":100}', pinned: false },
        // ISO in, epoch seconds on the wire — that is what a Date cell holds.
        {
          colRef: await colRefOf('Deals', 'Due'),
          filter: `{"included":[${Date.UTC(2026, 0, 1) / 1000}]}`,
          pinned: true
        }
      ])
    )
    expect(await filtersOf()).toHaveLength(3)

    const same = await run({
      op: 'set_page',
      viewRef,
      widgets: [
        {
          sectionRef: refs[0],
          tableId: 'Deals',
          sort: ['-Amount', 'Title:naturalSort'],
          filters: [
            { colId: 'Stage', included: ['Won'] },
            { colId: 'Amount', min: 10, max: 100, pinned: false },
            { colId: 'Due', included: ['2026-01-01'] }
          ]
        }
      ]
    })
    expect(same.applies).toHaveLength(0)

    await run({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[0], tableId: 'Deals', sort: [], filters: [] }]
    })
    expect((await sectionRow(refs[0] as number))?.sortColRefs).toBe('[]')
    expect(await filtersOf()).toHaveLength(0)

    const badFlag = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId: 'Deals', sort: ['Amount:backwards'] }]
    })
    expect(badFlag.message).toMatch(/unknown flag "backwards"/)
    const both = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [
        { tableId: 'Deals', filters: [{ colId: 'Stage', included: ['a'], excluded: ['b'] }] }
      ]
    })
    expect(both.message).toMatch(/both included and excluded/)
    const notIso = await failure({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId: 'Deals', filters: [{ colId: 'Due', included: ['31/01/2026'] }] }]
    })
    expect(notIso.message).toMatch(
      /widget 0 filter on "Due" \(Date\) received "31\/01\/2026", but the column stores a date, .* Filter it by an ISO date that exists/
    )
  })

  test('a form takes columns until its layout is saved in Grist, which then decides its questions', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Form',
      widgets: [{ tableId: 'Deals', widgetType: 'form', columns: ['Title', 'Stage'] }]
    })
    const setColumns = (columns: string[], widgetType?: 'form' | 'grid'): PagesOperation => ({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[0], tableId: 'Deals', columns, widgetType }]
    })
    await run(setColumns(['Stage', 'Title']))
    await doc.applyUserActions([
      [
        'UpdateRecord',
        '_grist_Views_section',
        refs[0] as number,
        { layoutSpec: JSON.stringify({ type: 'Layout', children: [] }) }
      ]
    ])
    expect((await run(setColumns(['Stage', 'Title']))).applies).toHaveLength(0)
    const err = await failure(setColumns(['Title']))
    expect(err.message).toMatch(/widget 0 is a form whose layout is saved in Grist/)
    await run(setColumns(['Title'], 'grid'))
    expect((await failure(setColumns(['Stage'], 'form'))).message).toMatch(/is a form whose layout/)
  })

  describe('a new filter Grist would ignore or match nothing by is refused', () => {
    const filtered = (tableId: string, ...filters: WidgetFilter[]): PagesOperation => ({
      op: 'create_page',
      name: 'x',
      widgets: [{ tableId, filters }]
    })

    beforeAll(async () => {
      await createTable(
        env,
        docId,
        'Kinds',
        ['Numeric', 'Int', 'Bool', 'DateTime:Europe/London', 'Choice', 'ChoiceList', 'Any']
          .map((type) => ({ id: type.split(':')[0] as string, fields: { type } }))
          .concat([
            { id: 'Row', fields: { type: 'Text' } },
            { id: 'Ref', fields: { type: 'Ref:People' } },
            { id: 'RefList', fields: { type: 'RefList:People' } }
          ])
      )
    })

    test.each<[string, WidgetFilter['included'], RegExp]>([
      [
        'Numeric',
        ['100'],
        /received "100", but the column stores a number, .* Filter it by a number/
      ],
      ['Int', [1, '2'], /received "2", but the column stores a 32-bit whole number/],
      ['Bool', ['true'], /received "true", but the column stores true or false/],
      ['Choice', [1], /received 1, but the column stores text/],
      ['Choice', [null], /lists null without ""/],
      ['ChoiceList', [['x', 'y']], /received the list \["x","y"\] as one value/],
      ['ChoiceList', [1], /received 1, but the column stores text/],
      ['ChoiceList', ['x', ''], /lists "" without null/],
      ['DateTime', ['2026-01-31'], /received "2026-01-31", but the column stores a point in time/],
      ['Ref', ['Ann'], /received "Ann", .* never the text it shows, or by 0/],
      ['Ref', [null], /received null, .* or by 0, the default of an empty cell/],
      ['RefList', ['Bob'], /received "Bob", .* never the text it shows, or by null/],
      ['Any', [[1, 2]], /received the list \[1,2\] as one value/]
    ])('%s %j', async (colId, values, message) => {
      const included = await failure(filtered('Kinds', { colId, included: values }))
      expect(included.message).toMatch(message)
      const excluded = await failure(filtered('Kinds', { colId, excluded: values }))
      expect(excluded.message).toMatch(message)
    })

    test('a time in a Date, a bound of the wrong kind, values beside a range, two filters on one column', async () => {
      const refused: Array<[RegExp, ...WidgetFilter[]]> = [
        [
          /received "2026-01-31T10:00Z", but .* with no time/,
          { colId: 'Due', included: ['2026-01-31T10:00Z'] }
        ],
        [/received "150" as min or max\. Give a number/, { colId: 'Amount', min: '150' }],
        [
          /as min or max\. Give a number/,
          { colId: 'Amount', max: [{ quantity: -7, unit: 'day' }] }
        ],
        [/received the string "soon", which is not an ISO date/, { colId: 'Due', max: 'soon' }],
        [/sets min or max, which Grist ignores/, { colId: 'Title', min: 1 }],
        [/Grist would use only the range/, { colId: 'Amount', included: [5], min: 1 }],
        [
          /one of several on that column, and Grist would use only the last/,
          { colId: 'Amount', min: 1 },
          { colId: 'Amount', max: 9 }
        ]
      ]
      for (const [message, ...filters] of refused)
        expect((await failure(filtered('Deals', ...filters))).message).toMatch(message)
    })

    test('every kind of value a cell can hold is taken, and Grist shows the rows it names', async () => {
      await addRecords(env, docId, 'Kinds', [
        {
          Row: 'full',
          Numeric: 1.5,
          Int: 1,
          Bool: true,
          DateTime: 1769850000,
          Choice: 'x',
          ChoiceList: ['L', 'x', 'y'],
          Any: 7,
          Ref: 1,
          RefList: ['L', 1, 2]
        },
        { Row: 'empty' }
      ])
      const values: Record<string, [full: unknown, ...empty: unknown[]]> = {
        Numeric: [1.5, 0, null],
        Int: [1, 0, null],
        Bool: [true, false],
        DateTime: ['2026-01-31T09:00:00Z', null],
        Choice: ['x', '', null],
        ChoiceList: ['y', '', null],
        Any: [7, null],
        Ref: [1, 0],
        RefList: [2, null]
      }
      const wanted = Object.entries(values).flatMap(([colId, [full, ...empty]]) => [
        { filter: { colId, included: [full] }, rows: ['full'] },
        { filter: { colId, included: empty }, rows: ['empty'] },
        { filter: { colId, excluded: empty }, rows: ['full'] }
      ])
      const { refs } = await createPage({
        name: 'Kinds',
        widgets: wanted.map(({ filter }) => ({
          tableId: 'Kinds',
          columns: ['Row'],
          filters: [filter]
        }))
      })
      // Grist's own export of a widget, which applies its filters with Grist's code.
      const exported = async (sectionRef: number) => {
        const url = `${env.baseUrl}/api/docs/${docId}/download/csv?tableId=Kinds&viewSection=${sectionRef}`
        const headers = { Authorization: `Bearer ${env.apiKey}` }
        return (await (await fetch(url, { headers })).text()).trim().split(/\s+/).slice(1)
      }
      for (const [i, { filter, rows }] of wanted.entries())
        expect({ filter, rows: await exported(refs[i] as number) }).toEqual({ filter, rows })
    }, 60_000)
  })

  test('two sort flags are stored joined by ";" as Grist writes them; a relative date bound is stored as given', async () => {
    const relative = [{ quantity: -7, unit: 'day' as const }]
    const { refs } = await createPage({
      name: 'Flags',
      widgets: [
        {
          tableId: 'Deals',
          sort: ['Title:emptyLast;naturalSort', '-Stage:emptyLast:orderByChoice'],
          filters: [{ colId: 'Due', min: relative }]
        }
      ]
    })
    const [title, stage] = await Promise.all([
      colRefOf('Deals', 'Title'),
      colRefOf('Deals', 'Stage')
    ])
    expect((await sectionRow(refs[0] as number))?.sortColRefs).toBe(
      JSON.stringify([`${title}:emptyLast;naturalSort`, `${-stage}:emptyLast;orderByChoice`])
    )
    const [filter] = (await metaRows('_grist_Filters')).filter((f) => f.viewSectionRef === refs[0])
    expect(filter?.filter).toBe(JSON.stringify({ min: relative }))
  })
})

describe('field order — parentPos is an engine-relabeled PositionNumber, not an index', () => {
  // The engine resolves a requested parentPos by bisecting it into the DOC-WIDE sorted positions
  // of every field, then stores a value between the neighbours it found. So 0..n-1 hints only
  // order correctly while stored positions are dense down there; once Table1's stock fields are
  // gone (apply-spec drops a pristine Table1, so every document it builds from scratch) the hints
  // straddle nothing and land in scattered midpoints — live: Region,Q1,Q3,Q2 and D,B,A,C. The
  // block therefore runs in its own Table1-less document, and every test's page is removed
  // afterwards so the next one starts from the same gap.
  let mainDoc: DocHandle
  let fixtureViews: Set<unknown>

  beforeAll(async () => {
    const sparseId = await createTestDoc(env, wsId, 'DocSparse')
    await createTable(env, sparseId, 'Sales', [
      ...textColumns('Region'),
      ...['Q1', 'Q2', 'Q3', 'Q4'].map((id) => ({ id, fields: { type: 'Numeric', label: id } })),
      ...textColumns('Notes')
    ])
    await createTable(env, sparseId, 'Letters', textColumns('A', 'B', 'C', 'D'))
    mainDoc = doc
    doc = await conn.openDoc(sparseId)
    // Fixture write, not the code under test: Table1 held the only low positions.
    await doc.applyUserActions([['RemoveTable', 'Table1']])
    fixtureViews = new Set((await metaRows('_grist_Views')).map((v) => v.id))
  })

  afterEach(async () => {
    for (const v of await metaRows('_grist_Views'))
      if (!fixtureViews.has(v.id)) await run({ op: 'remove_page', viewRef: v.id as number })
  })

  afterAll(async () => {
    await doc.closeDoc()
    doc = mainDoc
  })

  const fieldOrder = async (sectionRef: number) =>
    (await metaRows('_grist_Views_section_field'))
      .filter((f) => f.parentId === sectionRef)
      .sort((a, b) => Number(a.parentPos) - Number(b.parentPos))
      .map((f) => f.colRef)

  const colRefs = (tableId: string, ...colIds: string[]) =>
    Promise.all(colIds.map((c) => colRefOf(tableId, c)))

  test('a chart with 3+ axes stores its columns in declared order (CreateViewSection seeds only two)', async () => {
    const widget = {
      tableId: 'Sales',
      widgetType: 'chart' as const,
      chart: { type: 'bar' as const },
      columns: ['Region', 'Q1', 'Q2', 'Q3']
    }
    const { viewRef, refs } = await createPage({ name: 'Quarterly', widgets: [widget] })
    expect(await fieldOrder(refs[0] as number)).toEqual(
      await colRefs('Sales', 'Region', 'Q1', 'Q2', 'Q3')
    )
    // Converged on the FIRST call: the same declaration has nothing left to write.
    const same = await run({
      op: 'set_page',
      viewRef,
      widgets: [{ sectionRef: refs[0], ...widget }]
    })
    expect(same.applies).toHaveLength(0)
  })

  test('set_page re-adding a hidden column ahead of reordered ones lands it first, first time', async () => {
    const { viewRef, refs } = await createPage({
      name: 'Letters',
      widgets: [{ tableId: 'Letters', columns: ['D', 'B', 'A'] }]
    })
    expect(await fieldOrder(refs[0] as number)).toEqual(await colRefs('Letters', 'D', 'B', 'A'))

    const widgets = [{ sectionRef: refs[0], tableId: 'Letters', columns: ['C', 'D', 'B', 'A'] }]
    await run({ op: 'set_page', viewRef, widgets })
    expect(await fieldOrder(refs[0] as number)).toEqual(
      await colRefs('Letters', 'C', 'D', 'B', 'A')
    )

    const again = await run({ op: 'set_page', viewRef, widgets })
    expect(again.applies).toHaveLength(0)
    expect(again.result.changed).toEqual({ created: 0, updated: 0, removed: 0 })
  })
})

describe('page position', () => {
  const order = async () =>
    (await metaRows('_grist_Pages'))
      .sort((a, b) => Number(a.pagePos) - Number(b.pagePos))
      .map((p) => p.viewRef)

  test('create_page position:0 puts the page first; set_page moves it; out of range is refused', async () => {
    const { viewRef } = await createPage({
      name: 'First',
      widgets: [{ tableId: 'Notes' }],
      position: 0
    })
    expect((await order())[0]).toBe(viewRef)

    await run({ op: 'set_page', viewRef, position: 2 })
    expect((await order())[2]).toBe(viewRef)

    const same = await run({ op: 'set_page', viewRef, position: 2 })
    expect(same.applies).toHaveLength(0)

    const err = await failure({ op: 'set_page', viewRef, position: 99 })
    expect(err.message).toMatch(/out of range/)
  })

  test('a move that would nest a page elsewhere, or un-nest one, is refused; any other is made', async () => {
    const pages: number[] = []
    for (const name of ['Parent', 'Child 1', 'Child 2', 'Other'])
      pages.push((await createPage({ name, widgets: [{ tableId: 'Notes' }] })).viewRef)
    const [parent, child1, child2, other] = pages as [number, number, number, number]
    const rows = await metaRows('_grist_Pages')
    const pageId = (viewRef: number) => rows.find((p) => p.viewRef === viewRef)?.id as number
    await doc.applyUserActions([
      [
        'BulkUpdateRecord',
        '_grist_Pages',
        [pageId(child1), pageId(child2)],
        { indentation: [1, 1] }
      ]
    ])
    const start = await order()
    const at = (viewRef: number) => start.indexOf(viewRef)
    const refused: Array<[number, number]> = [
      [other, at(child1)],
      [other, at(child2)],
      [parent, at(other)],
      [child1, at(parent)],
      [child2, at(other)]
    ]
    for (const [viewRef, position] of refused) {
      const err = await failure({ op: 'set_page', viewRef, position })
      expect(err.message).toMatch(/because pages are nested there\. Arrange nested pages in Grist/)
    }
    expect(await order()).toEqual(start)

    await run({ op: 'set_page', viewRef: child1, position: at(child2) })
    await run({ op: 'set_page', viewRef: other, position: at(parent) })
    expect((await order()).slice(at(parent))).toEqual([other, parent, child2, child1])
  })
})
