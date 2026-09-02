/**
 * The .pyi synthesizer's edge cases, pure: an empty table, a Choice column whose
 * widgetOptions is not JSON, and choice values that are not strings (Grist's
 * own repr rules apply). The live get-schema suite covers the common shapes.
 */

import { describe, expect, test } from 'bun:test'
import { synthesizeStubs } from '../src/tools/get-schema.js'

describe('synthesizeStubs', () => {
  test('a table with no user columns becomes an empty class', () => {
    const out = synthesizeStubs([{ tableId: 'Empty', columns: [] }])
    expect(out).toContain('class Empty:\n    pass')
    expect(out).not.toContain('lookupOne')
  })

  test('malformed widgetOptions on a Choice column falls back to str', () => {
    const out = synthesizeStubs([
      {
        tableId: 'T',
        columns: [
          { colId: 'Bad', type: 'Choice', widgetOptions: '{not json' },
          { colId: 'None', type: 'Choice', widgetOptions: '' },
          { colId: 'NoChoices', type: 'ChoiceList', widgetOptions: '{"alignment":"left"}' }
        ]
      }
    ])
    expect(out).toContain('    Bad: str')
    expect(out).toContain('    None: str')
    expect(out).toContain('    NoChoices: tuple[str, ...]')
  })

  test("choice values use Python's repr: quotes escaped, None/True/False, numbers bare", () => {
    const out = synthesizeStubs([
      {
        tableId: 'T',
        columns: [
          {
            colId: 'C',
            type: 'Choice',
            widgetOptions: JSON.stringify({ choices: ["it's", 'a\\b', null, true, false, 3] })
          }
        ]
      }
    ])
    expect(out).toContain("C: Literal['it\\'s', 'a\\\\b', None, True, False, 3]")
  })

  test('Ref and RefList resolve to the target class; unknown types are Any', () => {
    const out = synthesizeStubs([
      {
        tableId: 'T',
        columns: [
          { colId: 'Owner', type: 'Ref:People', widgetOptions: '' },
          { colId: 'Tags', type: 'RefList:Labels', widgetOptions: '' },
          { colId: 'Weird', type: 'Mystery', widgetOptions: '' }
        ]
      }
    ])
    expect(out).toContain('    Owner: People')
    expect(out).toContain('    Tags: list[Labels]')
    expect(out).toContain('    Weird: Any')
    expect(out).toContain(
      "def lookupRecords(cls, Owner: People = ..., Tags: list[Labels] = ..., Weird: Any = ...) -> 'list[T]': ..."
    )
  })
})
