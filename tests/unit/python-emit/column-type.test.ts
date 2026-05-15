import { describe, expect, it } from 'vitest'
import {
  literalForChoices,
  pythonTypeForColumn
} from '../../../src/services/python-emit/column-type.js'

/**
 * Golden test cases ported from
 * ~/grist-research/grist-core/sandbox/grist/test_formula_prompt.py:116-128
 *
 * The bar is byte-identical output to grist-core's own AI-assistant schema view.
 */

describe('pythonTypeForColumn — golden cases from test_formula_prompt.py', () => {
  it('Text → str', () => {
    expect(pythonTypeForColumn({ type: 'Text' })).toBe('str')
  })

  it('Numeric → float', () => {
    expect(pythonTypeForColumn({ type: 'Numeric' })).toBe('float')
  })

  it('Int → int', () => {
    expect(pythonTypeForColumn({ type: 'Int' })).toBe('int')
  })

  it('Bool → bool', () => {
    expect(pythonTypeForColumn({ type: 'Bool' })).toBe('bool')
  })

  it('Date → datetime.date', () => {
    expect(pythonTypeForColumn({ type: 'Date' })).toBe('datetime.date')
  })

  it('DateTime → datetime.datetime', () => {
    expect(pythonTypeForColumn({ type: 'DateTime' })).toBe('datetime.datetime')
  })

  it('Attachments → Any', () => {
    expect(pythonTypeForColumn({ type: 'Attachments' })).toBe('Any')
  })

  it('Ref:Table2 → Table2', () => {
    expect(pythonTypeForColumn({ type: 'Ref:Table2' })).toBe('Table2')
  })

  it('RefList:Table2 → list[Table2]', () => {
    expect(pythonTypeForColumn({ type: 'RefList:Table2' })).toBe('list[Table2]')
  })

  it("Choice {choices: ['a', 'b', 'c']} → Literal['a', 'b', 'c']", () => {
    expect(
      pythonTypeForColumn({ type: 'Choice', widgetOptions: '{"choices": ["a", "b", "c"]}' })
    ).toBe("Literal['a', 'b', 'c']")
  })

  it("ChoiceList {choices: ['x', 'y', 'z']} → tuple[Literal['x', 'y', 'z'], ...]", () => {
    expect(
      pythonTypeForColumn({ type: 'ChoiceList', widgetOptions: '{"choices": ["x", "y", "z"]}' })
    ).toBe("tuple[Literal['x', 'y', 'z'], ...]")
  })

  it('Any → Any (without inferred-types sampling)', () => {
    expect(pythonTypeForColumn({ type: 'Any' })).toBe('Any')
  })
})

describe('pythonTypeForColumn — edge cases', () => {
  it('Choice without widgetOptions falls back to str', () => {
    expect(pythonTypeForColumn({ type: 'Choice' })).toBe('str')
  })

  it('Choice with malformed widgetOptions falls back to str', () => {
    expect(pythonTypeForColumn({ type: 'Choice', widgetOptions: 'not json' })).toBe('str')
  })

  it('Choice with empty choices array emits empty Literal', () => {
    expect(pythonTypeForColumn({ type: 'Choice', widgetOptions: '{"choices": []}' })).toBe(
      'Literal[]'
    )
  })

  it('Choice with no choices key falls back to str', () => {
    expect(pythonTypeForColumn({ type: 'Choice', widgetOptions: '{"alignment": "left"}' })).toBe(
      'str'
    )
  })

  it('Ref with colon in target — Ref:Sub:Table → Sub:Table', () => {
    // Grist tableIds are uppercase Python identifiers, so colons in target are theoretical,
    // but the algorithm preserves everything after the first colon.
    expect(pythonTypeForColumn({ type: 'Ref:Sub:Table' })).toBe('Sub:Table')
  })

  it('Unknown type falls back to Any', () => {
    expect(pythonTypeForColumn({ type: 'NotARealType' })).toBe('Any')
  })
})

describe('literalForChoices', () => {
  it("Escapes single quotes — choices: [\"a'b\"] → Literal['a\\'b']", () => {
    expect(literalForChoices('{"choices": ["a\'b"]}')).toBe("Literal['a\\'b']")
  })

  it('Escapes backslashes', () => {
    expect(literalForChoices('{"choices": ["a\\\\b"]}')).toBe("Literal['a\\\\b']")
  })

  it('Handles non-string choices (numbers) — matches Python repr', () => {
    expect(literalForChoices('{"choices": [1, 2, 3]}')).toBe('Literal[1, 2, 3]')
  })
})
