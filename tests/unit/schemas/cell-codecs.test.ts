import { describe, expect, it } from 'vitest'
import {
  decodeFromApi,
  decodeRecordFromApi,
  encodeChecked,
  encodeForApi,
  resolveColumnType,
  validateForColumn
} from '../../../src/schemas/cell-codecs.js'

describe('decodeFromApi — structural-only (no columnType)', () => {
  it('returns primitives unchanged', () => {
    expect(decodeFromApi('hello')).toBe('hello')
    expect(decodeFromApi(42)).toBe(42)
    expect(decodeFromApi(true)).toBe(true)
    expect(decodeFromApi(null)).toBeNull()
    expect(decodeFromApi(undefined)).toBeUndefined()
  })

  it('strips L marker from string lists', () => {
    expect(decodeFromApi(['L', 'a', 'b', 'c'])).toEqual(['a', 'b', 'c'])
    expect(decodeFromApi(['L'])).toEqual([])
  })

  it('strips L marker from number lists', () => {
    expect(decodeFromApi(['L', 1, 2, 3])).toEqual([1, 2, 3])
  })

  it('handles legacy lowercase l (lookup) format', () => {
    expect(decodeFromApi(['l', [1, 2, 3]])).toEqual([1, 2, 3])
    expect(decodeFromApi(['l', 5])).toEqual([5])
  })

  it('handles r (legacy reference list) format', () => {
    expect(decodeFromApi(['r', 'Table1', [1, 2, 3]])).toEqual([1, 2, 3])
  })

  it('handles R (single reference) format', () => {
    expect(decodeFromApi(['R', 'Table1', 5])).toBe(5)
  })

  it('handles O (dict) format', () => {
    const obj = { key: 'value', nested: { foo: 1 } }
    expect(decodeFromApi(['O', obj])).toEqual(obj)
  })

  it('passes through arrays without recognized markers', () => {
    expect(decodeFromApi([1, 2, 3])).toEqual([1, 2, 3])
    expect(decodeFromApi(['a', 'b'])).toEqual(['a', 'b'])
  })

  it('handles empty arrays', () => {
    expect(decodeFromApi([])).toEqual([])
  })

  it('passes through error/pending/versioned tagged values', () => {
    // Error tuples preserve their tagged form so callers can detect them
    expect(decodeFromApi(['E', 'ValueError', 'msg'])).toEqual(['E', 'ValueError', 'msg'])
    expect(decodeFromApi(['P'])).toEqual(['P'])
    expect(decodeFromApi(['V', { latest: 'foo' }])).toEqual(['V', { latest: 'foo' }])
    expect(decodeFromApi(['S'])).toEqual(['S'])
    expect(decodeFromApi(['C'])).toEqual(['C'])
  })

  it('passes through Date/DateTime tagged values when no columnType (structural-only)', () => {
    expect(decodeFromApi(['D', 1704945919, 'UTC'])).toEqual(['D', 1704945919, 'UTC'])
    expect(decodeFromApi(['d', 1704844800])).toEqual(['d', 1704844800])
  })
})

describe('decodeFromApi — column-type-aware', () => {
  it('converts bare numeric timestamps to ISO date for Date columns', () => {
    expect(decodeFromApi(1704844800, 'Date')).toBe('2024-01-10')
  })

  it('converts bare numeric timestamps to ISO datetime for DateTime columns', () => {
    expect(decodeFromApi(1704945919, 'DateTime:UTC')).toBe('2024-01-11T04:05:19.000Z')
  })

  it('does not touch timestamps for non-date columns', () => {
    expect(decodeFromApi(1704844800, 'Numeric')).toBe(1704844800)
    expect(decodeFromApi(1704844800, 'Int')).toBe(1704844800)
  })

  it('still strips L marker for list columns when columnType given', () => {
    expect(decodeFromApi(['L', 1, 2, 3], 'RefList:Users')).toEqual([1, 2, 3])
    expect(decodeFromApi(['L', 'a', 'b'], 'ChoiceList')).toEqual(['a', 'b'])
  })

  it('still handles R marker for ref columns when columnType given', () => {
    expect(decodeFromApi(['R', 'Contacts', 42], 'Ref:Contacts')).toBe(42)
  })

  it('handles null/undefined with columnType', () => {
    expect(decodeFromApi(null, 'Date')).toBeNull()
    expect(decodeFromApi(undefined, 'DateTime:UTC')).toBeUndefined()
  })
})

describe('decodeRecordFromApi', () => {
  it('decodes each field with its column type', () => {
    const columnTypes = new Map([
      ['Name', 'Text'],
      ['Created', 'Date'],
      ['Tags', 'ChoiceList'],
      ['Owner', 'Ref:Users']
    ])
    const decoded = decodeRecordFromApi(
      {
        Name: 'Project X',
        Created: 1704844800,
        Tags: ['L', 'urgent', 'in-progress'],
        Owner: ['R', 'Users', 7]
      },
      columnTypes
    )
    expect(decoded).toEqual({
      Name: 'Project X',
      Created: '2024-01-10',
      Tags: ['urgent', 'in-progress'],
      Owner: 7
    })
  })

  it('defaults unknown columns to Text (structural-only)', () => {
    const decoded = decodeRecordFromApi(
      { UnknownCol: ['L', 'a', 'b'], OtherCol: 1704844800 },
      new Map()
    )
    expect(decoded.UnknownCol).toEqual(['a', 'b']) // L marker still stripped
    expect(decoded.OtherCol).toBe(1704844800) // not coerced — no Date type info
  })
})

describe('encodeForApi', () => {
  it('passes primitives through unchanged', () => {
    expect(encodeForApi('hello', 'Text')).toBe('hello')
    expect(encodeForApi(42, 'Numeric')).toBe(42)
    expect(encodeForApi(true, 'Bool')).toBe(true)
  })

  it('returns null for null/undefined', () => {
    expect(encodeForApi(null, 'Text')).toBeNull()
    expect(encodeForApi(undefined, 'Numeric')).toBeNull()
  })

  it('wraps string lists in [L, ...] for ChoiceList', () => {
    expect(encodeForApi(['a', 'b', 'c'], 'ChoiceList')).toEqual(['L', 'a', 'b', 'c'])
  })

  it('wraps number lists in [L, ...] for RefList', () => {
    expect(encodeForApi([1, 2, 3], 'RefList:Users')).toEqual(['L', 1, 2, 3])
  })

  it('wraps number lists in [L, ...] for Attachments', () => {
    expect(encodeForApi([10, 20], 'Attachments')).toEqual(['L', 10, 20])
  })

  it('passes ISO date strings through (server parses them)', () => {
    expect(encodeForApi('2024-01-10', 'Date')).toBe('2024-01-10')
    expect(encodeForApi('2024-01-11T03:25:19Z', 'DateTime')).toBe('2024-01-11T03:25:19Z')
  })
})

describe('encodeChecked — validate + encode + brand (FM4)', () => {
  const types = new Map([
    ['Name', 'Text'],
    ['Tags', 'ChoiceList'],
    ['Owner', 'Ref:Users'],
    ['Age', 'Numeric']
  ])

  it('encodes each field with its column type (list marker, ref number)', () => {
    expect(encodeChecked({ Name: 'Acme', Tags: ['urgent', 'new'], Owner: 5 }, types, 'T')).toEqual({
      Name: 'Acme',
      Tags: ['L', 'urgent', 'new'],
      Owner: 5
    })
  })

  it('THROWS on an unknown column (typo) instead of silently defaulting to Text', () => {
    expect(() => encodeChecked({ Naem: 'Acme' }, types, 'Contacts')).toThrow(
      /does not exist in table "Contacts"/
    )
  })

  it('lets the live-confirmed coerced values through (engine parser is permissive)', () => {
    // Live probe: "$5","1,234","0x1F" all coerce on write — must NOT reject.
    expect(() => encodeChecked({ Age: '1,234' }, types, 'T')).not.toThrow()
    expect(() => encodeChecked({ Age: '$5' }, types, 'T')).not.toThrow()
    expect(() => encodeChecked({ Age: '' }, types, 'T')).not.toThrow()
  })

  it('rejects a digitless string into Numeric (the silent-AltText bug)', () => {
    expect(() => encodeChecked({ Age: 'banana' }, types, 'T')).toThrow(
      /no digits and is not a number/
    )
  })
})

describe('validateForColumn — reject-rules locked to the live probe', () => {
  it('Numeric/Int: rejects only digitless strings; coerced strings pass', () => {
    expect(() => validateForColumn('n', 'banana', 'Numeric')).toThrow()
    expect(() => validateForColumn('n', 'Infinity', 'Numeric')).toThrow() // digitless → AltText/null
    expect(() => validateForColumn('n', '123', 'Numeric')).not.toThrow()
    expect(() => validateForColumn('n', '$5', 'Numeric')).not.toThrow()
    expect(() => validateForColumn('n', '1,234', 'Int')).not.toThrow()
    expect(() => validateForColumn('n', 42, 'Int')).not.toThrow()
    expect(() => validateForColumn('n', '', 'Numeric')).not.toThrow()
    expect(() => validateForColumn('n', null, 'Numeric')).not.toThrow()
  })

  it('Int: rejects 32-bit overflow numbers (silent AltText), allows floats (truncated)', () => {
    expect(() => validateForColumn('i', 2_147_483_648, 'Int')).toThrow(/32-bit/)
    expect(() => validateForColumn('i', -2_147_483_649, 'Int')).toThrow(/32-bit/)
    expect(() => validateForColumn('i', 2_147_483_647, 'Int')).not.toThrow()
    expect(() => validateForColumn('i', 3.7, 'Int')).not.toThrow() // engine truncates → 3
  })

  it('Bool: rejects unrecognized strings; recognized words + numbers pass', () => {
    expect(() => validateForColumn('b', 'banana', 'Bool')).toThrow()
    expect(() => validateForColumn('b', 'on', 'Bool')).toThrow() // live: "on" → AltText
    expect(() => validateForColumn('b', 'yes', 'Bool')).not.toThrow()
    expect(() => validateForColumn('b', 'TRUE', 'Bool')).not.toThrow()
    expect(() => validateForColumn('b', '', 'Bool')).not.toThrow()
    expect(() => validateForColumn('b', 2, 'Bool')).not.toThrow() // number → true
    expect(() => validateForColumn('b', true, 'Bool')).not.toThrow()
  })

  it('Ref: rejects strings and non-integers (no lookup on write); integers/empty pass', () => {
    expect(() => validateForColumn('r', 'Alice', 'Ref:People')).toThrow(/numeric row id/)
    expect(() => validateForColumn('r', 1.5, 'Ref:People')).toThrow(/numeric row id/)
    expect(() => validateForColumn('r', 1, 'Ref:People')).not.toThrow()
    expect(() => validateForColumn('r', 999, 'Ref:People')).not.toThrow() // dangling ref ok at encode
    expect(() => validateForColumn('r', '', 'Ref:People')).not.toThrow() // empty → 0
  })

  it('RefList: rejects a bare string', () => {
    expect(() => validateForColumn('rl', 'Alice', 'RefList:People')).toThrow(/numeric row ids/)
    expect(() => validateForColumn('rl', [1, 2], 'RefList:People')).not.toThrow()
  })

  it('Date/DateTime/Text/Choice: no static rule (locale-dependent / always coerce)', () => {
    expect(() => validateForColumn('d', 'not-a-date', 'Date')).not.toThrow()
    expect(() => validateForColumn('d', '01/02/2026', 'DateTime')).not.toThrow()
    expect(() => validateForColumn('t', 123, 'Text')).not.toThrow()
    expect(() => validateForColumn('c', 'NotInList', 'Choice')).not.toThrow()
  })

  it("filter context: messages frame the silent 0-match, not the write's hidden AltText", () => {
    // Same rejects fire, but the fix hint points at the filter never matching.
    expect(() => validateForColumn('r', 'Alice', 'Ref:People', 'filter')).toThrow(/never match/)
    expect(() => validateForColumn('n', 'banana', 'Numeric', 'filter')).toThrow(/never match/)
    expect(() => validateForColumn('b', 'banana', 'Bool', 'filter')).toThrow(/never match/)
    expect(() => validateForColumn('rl', 'Alice', 'RefList:People', 'filter')).toThrow(
      /never match/
    )
    // write context (default) keeps the AltText framing + upsert_records hint.
    expect(() => validateForColumn('r', 'Alice', 'Ref:People')).toThrow(/hidden AltText/)
    expect(() => validateForColumn('r', 'Alice', 'Ref:People')).toThrow(/upsert_records/)
  })
})

describe('resolveColumnType', () => {
  const types = new Map([['Age', 'Numeric']])
  it('returns the type for a known column', () => {
    expect(resolveColumnType('Age', types, 'T')).toBe('Numeric')
  })
  it('throws on an unknown column, listing known columns', () => {
    expect(() => resolveColumnType('Aeg', types, 'People')).toThrow(/Known columns: Age/)
  })
})
