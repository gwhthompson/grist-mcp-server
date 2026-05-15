import { describe, expect, it } from 'vitest'
import {
  decodeFromApi,
  decodeRecordFromApi,
  encodeForApi,
  encodeRecordForApi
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

describe('encodeRecordForApi', () => {
  it('encodes each field with its column type', () => {
    const columnTypes = new Map([
      ['Name', 'Text'],
      ['Tags', 'ChoiceList'],
      ['Owner', 'Ref:Users']
    ])
    expect(
      encodeRecordForApi({ Name: 'Acme', Tags: ['urgent', 'new'], Owner: 5 }, columnTypes)
    ).toEqual({
      Name: 'Acme',
      Tags: ['L', 'urgent', 'new'],
      Owner: 5
    })
  })
})
