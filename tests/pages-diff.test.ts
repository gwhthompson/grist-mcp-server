/**
 * Pure tests for set_page's reconcile core — no Docker, no wire.
 *
 * `diffWidgets` is where set_page decides what a declared widget set MEANS against a live
 * page: which declarations are the same widget as before, which are new, and which live
 * widgets nobody claimed (and are therefore about to be deleted). Getting that wrong
 * silently destroys a user's page, so the matching rules are pinned here exhaustively
 * rather than sampled through the engine.
 *
 * `sectionChanges` is the other half of the promise the DSL makes: omitted widget fields
 * are left alone, and a faithful re-declaration writes nothing at all.
 */

import { describe, expect, test } from 'bun:test'
import {
  type DeclaredWidget,
  diffWidgets,
  type ExistingSection,
  sectionChanges
} from '../src/tools/pages.js'

const VIEW = 7

/** A live section, with the link fields zeroed unless a test cares about them. */
function live(
  sectionRef: number,
  tableId: string,
  extra: Partial<ExistingSection> = {}
): ExistingSection {
  return {
    sectionRef,
    tableId,
    parentKey: 'record',
    title: '',
    linkSrcSectionRef: 0,
    linkSrcColRef: 0,
    linkTargetColRef: 0,
    ...extra
  }
}

/** The Error a diff rejects with — fails loudly if it unexpectedly succeeds. */
function failure(declared: DeclaredWidget[], existing: ExistingSection[]): Error {
  try {
    diffWidgets(VIEW, declared, existing)
  } catch (err) {
    return err as Error
  }
  throw new Error('expected diffWidgets to be rejected, but it succeeded')
}

describe('diffWidgets — matching', () => {
  test('an explicit sectionRef binds that exact widget, whatever the declaration order', () => {
    const existing = [live(10, 'People'), live(11, 'Deals'), live(12, 'People')]
    const diff = diffWidgets(
      VIEW,
      [
        { sectionRef: 12, tableId: 'People' },
        { sectionRef: 10, tableId: 'People' },
        { sectionRef: 11, tableId: 'Deals' }
      ],
      existing
    )

    expect(diff.create).toEqual([])
    expect(diff.remove).toEqual([])
    // Declaration order is preserved through `index`, which is how the caller maps refs back.
    expect(diff.update.map((u) => [u.index, u.sectionRef])).toEqual([
      [0, 12],
      [1, 10],
      [2, 11]
    ])
  })

  test('a ref-less widget takes the first unclaimed live widget on its table', () => {
    const diff = diffWidgets(
      VIEW,
      [{ tableId: 'Deals' }, { tableId: 'People' }],
      [live(10, 'People'), live(11, 'Deals')]
    )
    expect(diff.update.map((u) => [u.index, u.sectionRef])).toEqual([
      [0, 11],
      [1, 10]
    ])
    expect(diff.create).toEqual([])
    expect(diff.remove).toEqual([])
  })

  test('explicit refs are claimed BEFORE the by-table pass, so they cannot be stolen', () => {
    // Without the two-pass order the ref-less People widget would grab section 10 and the
    // explicit {sectionRef:10} declaration would have nothing left to bind.
    const diff = diffWidgets(
      VIEW,
      [{ tableId: 'People' }, { sectionRef: 10, tableId: 'People' }],
      [live(10, 'People'), live(11, 'People')]
    )
    expect(diff.update.map((u) => [u.index, u.sectionRef])).toEqual([
      [0, 11],
      [1, 10]
    ])
  })

  test('a summary is matched by its source table and group columns in any order, never by a name', () => {
    const existing = [
      live(10, 'O_summary_Kind'),
      live(11, 'O', { groupBy: ['A_B', 'C'] }),
      live(12, 'O', { groupBy: ['B_C', 'A'] }),
      live(13, 'O')
    ]
    const diff = diffWidgets(
      VIEW,
      [
        { tableId: 'O', groupBy: ['Kind'] },
        { tableId: 'O', groupBy: ['A', 'B_C'] },
        { sectionRef: 11, tableId: 'O', groupBy: ['C', 'A_B'] }
      ],
      existing
    )
    expect(diff.create.map((c) => c.index)).toEqual([0])
    expect(diff.update.map((u) => [u.index, u.sectionRef])).toEqual([
      [1, 12],
      [2, 11]
    ])
    expect(diff.remove).toEqual([10, 13])
    expect(
      failure([{ sectionRef: 11, tableId: 'O', groupBy: ['A', 'B_C'] }], existing).message
    ).toContain('shows O grouped by [A_B, C], not O grouped by [A, B_C]')
  })

  test('a widget with no live counterpart is created, keeping its declaration index', () => {
    const diff = diffWidgets(
      VIEW,
      [{ tableId: 'People' }, { tableId: 'Deals', widgetType: 'card' }],
      [live(10, 'People')]
    )
    expect(diff.update.map((u) => [u.index, u.sectionRef])).toEqual([[0, 10]])
    expect(diff.create.map((c) => [c.index, c.widget.tableId])).toEqual([[1, 'Deals']])
    expect(diff.remove).toEqual([])
  })

  test('every live widget the declaration omits is removed', () => {
    const diff = diffWidgets(VIEW, [{ tableId: 'People' }], [live(10, 'People'), live(11, 'Deals')])
    expect(diff.remove).toEqual([11])
    expect(diff.create).toEqual([])
  })

  test('a full reconcile in one pass: keep one, add one, drop one', () => {
    const diff = diffWidgets(
      VIEW,
      [{ sectionRef: 10, tableId: 'People', title: 'Everyone' }, { tableId: 'Notes' }],
      [live(10, 'People'), live(11, 'Deals')]
    )
    expect(diff.update.map((u) => u.sectionRef)).toEqual([10])
    expect(diff.create.map((c) => c.widget.tableId)).toEqual(['Notes'])
    expect(diff.remove).toEqual([11])
  })
})

describe('diffWidgets — rejections', () => {
  test('two ref-less widgets on a table the page already shows is ambiguous, not a guess', () => {
    const err = failure(
      [{ tableId: 'People' }, { tableId: 'People', widgetType: 'card' }],
      [live(10, 'People')]
    )
    expect(err.message).toMatch(/widgets 0 and 1 all show People with no sectionRef/)
    expect(err.message).toMatch(/ambiguous/)
    expect(err.message).toMatch(/includePages/)
  })

  test('but two ref-less widgets on a table the page does NOT show are plainly both new', () => {
    const diff = diffWidgets(
      VIEW,
      [{ tableId: 'People' }, { tableId: 'People', widgetType: 'card' }],
      [live(11, 'Deals')]
    )
    expect(diff.create.map((c) => c.index)).toEqual([0, 1])
    expect(diff.remove).toEqual([11])
  })

  test('a sectionRef from another page is rejected, naming what IS on this one', () => {
    const err = failure([{ sectionRef: 99, tableId: 'People' }], [live(10, 'People')])
    expect(err.message).toMatch(/sectionRef 99, which is not a widget on page 7/)
    expect(err.message).toMatch(/10 \(People\)/)
  })

  test('two declarations cannot claim the same live widget', () => {
    const err = failure(
      [
        { sectionRef: 10, tableId: 'People' },
        { sectionRef: 10, tableId: 'People' }
      ],
      [live(10, 'People')]
    )
    expect(err.message).toMatch(/widgets 0 and 1 both name sectionRef 10/)
  })

  test('a sectionRef whose table disagrees with the declaration is a mistake, not a retable', () => {
    const err = failure([{ sectionRef: 10, tableId: 'Deals' }], [live(10, 'People')])
    expect(err.message).toMatch(/shows People, not Deals/)
    expect(err.message).toMatch(/cannot be changed in place/)
  })

  test('an empty widget set points at remove_page instead of orphaning the page', () => {
    const err = failure([], [live(10, 'People')])
    expect(err.message).toMatch(/COMPLETE widget set/)
    expect(err.message).toMatch(/op:"remove_page", viewRef:7/)
    expect(err.message).not.toMatch(/undefined is not an object|Cannot read propert/)
  })
})

describe('sectionChanges — omitted fields stay untouched', () => {
  const existing = live(10, 'People', {
    parentKey: 'single',
    title: 'Everyone',
    linkSrcSectionRef: 11,
    linkTargetColRef: 42
  })

  test('a bare re-declaration writes nothing at all', () => {
    expect(sectionChanges({ sectionRef: 10, tableId: 'People' }, existing, null)).toEqual({})
  })

  test('a faithful re-declaration of the current state writes nothing either', () => {
    const changes = sectionChanges(
      { sectionRef: 10, tableId: 'People', widgetType: 'card', title: 'Everyone', linkTo: 0 },
      existing,
      { linkSrcSectionRef: 11, linkSrcColRef: 0, linkTargetColRef: 42 }
    )
    expect(changes).toEqual({})
  })

  test('only the fields that actually differ are written', () => {
    expect(sectionChanges({ tableId: 'People', title: 'The Team' }, existing, null)).toEqual({
      title: 'The Team'
    })
    // grid → 'record'; the section is currently 'single', so the type changes in place (P-P1).
    expect(sectionChanges({ tableId: 'People', widgetType: 'grid' }, existing, null)).toEqual({
      parentKey: 'record'
    })
  })

  test('an empty title is a real value — it clears the header rather than being ignored', () => {
    expect(sectionChanges({ tableId: 'People', title: '' }, existing, null)).toEqual({ title: '' })
  })

  test('a cleared link zeroes exactly the fields that were set', () => {
    expect(
      sectionChanges({ tableId: 'People', linkTo: null }, existing, {
        linkSrcSectionRef: 0,
        linkSrcColRef: 0,
        linkTargetColRef: 0
      })
    ).toEqual({ linkSrcSectionRef: 0, linkTargetColRef: 0 })
  })

  test('a link retargeted at another widget writes the new source', () => {
    expect(
      sectionChanges({ tableId: 'People', linkTo: 1 }, existing, {
        linkSrcSectionRef: 12,
        linkSrcColRef: 0,
        linkTargetColRef: 42
      })
    ).toEqual({ linkSrcSectionRef: 12 })
  })
})
