/**
 * Unit Tests for CellValue Codec Transformations
 *
 * Grist v1.7.13+ accepts ISO date/datetime strings natively, so encodeForApi
 * only needs to handle list-typed columns. decodeFromApi still converts
 * timestamps back to ISO strings for consumer convenience.
 */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { CellValueInputSchema, CellValueSchema } from '../../../src/schemas/api-responses.js'
import {
  decodeFromApi,
  encodeForApi,
  NumberListCodec,
  StringListCodec
} from '../../../src/schemas/cell-codecs.js'

describe('CellValue Schema Validation', () => {
  describe('Validates structure only (no transformation)', () => {
    it('should accept null', () => {
      expect(CellValueSchema.parse(null)).toBeNull()
    })

    it('should accept strings', () => {
      expect(CellValueSchema.parse('Hello World')).toBe('Hello World')
    })

    it('should accept numbers', () => {
      expect(CellValueSchema.parse(42)).toBe(42)
    })

    it('should accept booleans', () => {
      expect(CellValueSchema.parse(true)).toBe(true)
      expect(CellValueSchema.parse(false)).toBe(false)
    })

    it('should accept string arrays (for ChoiceList)', () => {
      expect(CellValueSchema.parse(['Python', 'SQL'])).toEqual(['Python', 'SQL'])
    })

    it('should accept number arrays (for RefList)', () => {
      expect(CellValueSchema.parse([10, 20, 30])).toEqual([10, 20, 30])
    })

    it('should accept ISO date strings without transformation', () => {
      expect(CellValueSchema.parse('2024-01-15')).toBe('2024-01-15')
    })

    it('should accept ISO datetime strings without transformation', () => {
      expect(CellValueSchema.parse('2024-01-15T10:30:00Z')).toBe('2024-01-15T10:30:00Z')
    })
  })
})

describe('List codecs', () => {
  describe('StringListCodec', () => {
    it('encodes plain array to ["L", ...]', () => {
      expect(StringListCodec.parse(['Python', 'SQL'])).toEqual(['L', 'Python', 'SQL'])
    })

    it('decodes ["L", ...] to plain array', () => {
      expect(z.encode(StringListCodec, ['L', 'Python', 'SQL'])).toEqual(['Python', 'SQL'])
    })

    it('handles empty array', () => {
      expect(StringListCodec.parse([])).toEqual(['L'])
      expect(z.encode(StringListCodec, ['L'])).toEqual([])
    })

    it('handles single item', () => {
      expect(StringListCodec.parse(['Solo'])).toEqual(['L', 'Solo'])
    })
  })

  describe('NumberListCodec', () => {
    it('encodes plain array to ["L", ...]', () => {
      expect(NumberListCodec.parse([1, 2, 3])).toEqual(['L', 1, 2, 3])
    })

    it('decodes ["L", ...] to plain array', () => {
      expect(z.encode(NumberListCodec, ['L', 1, 2, 3])).toEqual([1, 2, 3])
    })

    it('handles zero and negative numbers', () => {
      expect(NumberListCodec.parse([0, -1, 100])).toEqual(['L', 0, -1, 100])
    })
  })
})

describe('encodeForApi (User → API)', () => {
  describe('Date / DateTime columns (Grist v1.7.13+ parses ISO strings server-side)', () => {
    it('passes through ISO date strings unchanged', () => {
      expect(encodeForApi('2024-01-15', 'Date')).toBe('2024-01-15')
    })

    it('passes through ISO datetime strings unchanged', () => {
      expect(encodeForApi('2024-01-15T10:30:00Z', 'DateTime:UTC')).toBe('2024-01-15T10:30:00Z')
    })

    it('passes through numeric timestamps unchanged', () => {
      expect(encodeForApi(1705276800, 'Date')).toBe(1705276800)
    })

    it('passes through null', () => {
      expect(encodeForApi(null, 'Date')).toBeNull()
    })
  })

  describe('ChoiceList columns', () => {
    it('converts string array to L-format', () => {
      expect(encodeForApi(['A', 'B', 'C'], 'ChoiceList')).toEqual(['L', 'A', 'B', 'C'])
    })
  })

  describe('RefList columns', () => {
    it('converts number array to L-format', () => {
      expect(encodeForApi([1, 2, 3], 'RefList:Customers')).toEqual(['L', 1, 2, 3])
    })
  })

  describe('Attachments columns', () => {
    it('converts number array to L-format', () => {
      expect(encodeForApi([10, 20], 'Attachments')).toEqual(['L', 10, 20])
    })
  })

  describe('Passthrough columns', () => {
    it.each([
      ['Text', 'Hello World'],
      ['Numeric', 123.45],
      ['Bool', true],
      ['Bool', false],
      ['Ref:Customers', 42],
      ['Choice', 'Option A']
    ] as const)('passes through %s values', (type, value) => {
      expect(encodeForApi(value, type)).toBe(value)
    })
  })
})

describe('decodeFromApi (API → User)', () => {
  describe('Date columns', () => {
    it('converts timestamp to ISO date', () => {
      expect(decodeFromApi(1705276800, 'Date')).toBe('2024-01-15')
    })

    it('handles epoch timestamp', () => {
      expect(decodeFromApi(0, 'Date')).toBe('1970-01-01')
    })

    it('passes through null', () => {
      expect(decodeFromApi(null, 'Date')).toBeNull()
    })
  })

  describe('DateTime columns', () => {
    it('converts timestamp to ISO datetime', () => {
      expect(decodeFromApi(1705314600, 'DateTime:UTC')).toBe('2024-01-15T10:30:00.000Z')
    })

    it('output is always ISO UTC regardless of column timezone', () => {
      expect(decodeFromApi(1705314600, 'DateTime:America/New_York')).toBe(
        '2024-01-15T10:30:00.000Z'
      )
    })
  })

  describe('ChoiceList columns', () => {
    it('strips L-marker', () => {
      expect(decodeFromApi(['L', 'A', 'B', 'C'], 'ChoiceList')).toEqual(['A', 'B', 'C'])
    })

    it('handles empty list', () => {
      expect(decodeFromApi(['L'], 'ChoiceList')).toEqual([])
    })
  })

  describe('RefList columns', () => {
    it('strips L-marker from number arrays', () => {
      expect(decodeFromApi(['L', 1, 2, 3], 'RefList:Customers')).toEqual([1, 2, 3])
    })
  })

  describe('Attachments columns', () => {
    it('strips L-marker from attachment IDs', () => {
      expect(decodeFromApi(['L', 10, 20], 'Attachments')).toEqual([10, 20])
    })
  })

  describe('Passthrough values', () => {
    it.each([
      ['Text', 'Hello World'],
      ['Numeric', 1705276800], // timestamp in numeric column should NOT be converted
      ['Bool', true],
      ['Ref:Customers', 42]
    ] as const)('passes through %s values', (type, value) => {
      expect(decodeFromApi(value, type)).toBe(value)
    })
  })

  describe('Generic list handling', () => {
    it('strips L-marker for unknown list types', () => {
      expect(decodeFromApi(['L', 'x', 'y'], 'UnknownType')).toEqual(['x', 'y'])
    })
  })
})

describe('JSON Schema visibility', () => {
  it('does NOT expose Grist encoding patterns in JSON Schema', () => {
    const schema = JSON.stringify(z.toJSONSchema(CellValueInputSchema))
    expect(schema).not.toContain('"const":"L"')
    expect(schema).not.toContain('"const":"d"')
    expect(schema).not.toContain('"const":"D"')
  })

  it('shows natural types in JSON Schema', () => {
    const schema = JSON.stringify(z.toJSONSchema(CellValueInputSchema))
    expect(schema).toContain('"type":"string"')
    expect(schema).toContain('"type":"number"')
    expect(schema).toContain('"type":"boolean"')
    expect(schema).toContain('"type":"array"')
    expect(schema).toContain('null')
  })
})

describe('Round-trip correctness', () => {
  it('Date: ISO → wire (passes through) → ISO via decode', () => {
    // Encode passes ISO through; Grist server stores as timestamp; decode converts back.
    const original = '2024-06-15'
    // Simulate Grist server parsing the ISO to a timestamp:
    const grist = encodeForApi(original, 'Date')
    expect(grist).toBe(original) // wire is now ISO string, server-side parsers handle it
    expect(decodeFromApi(1718409600, 'Date')).toBe(original)
  })

  it('ChoiceList round-trips through L-encoding', () => {
    const original = ['Red', 'Green', 'Blue']
    expect(decodeFromApi(encodeForApi(original, 'ChoiceList'), 'ChoiceList')).toEqual(original)
  })

  it('RefList round-trips through L-encoding', () => {
    const original = [1, 2, 3]
    expect(decodeFromApi(encodeForApi(original, 'RefList:Items'), 'RefList:Items')).toEqual(
      original
    )
  })
})
