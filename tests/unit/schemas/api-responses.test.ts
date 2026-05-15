import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  CellValueSchema,
  createPaginatedSchema,
  DocumentInfoSchema,
  isValidApiResponse,
  RecordSchema,
  safeValidate,
  validateApiResponse,
  WorkspaceInfoSchema
} from '../../../src/schemas/api-responses.js'

// NOTE: decodeCellValue / decodeRecord / decodeRecords were merged into
// `decodeFromApi` / `decodeRecordFromApi` in `cell-codecs.ts`. Their behavioural
// tests now live in `tests/unit/schemas/cell-codecs.test.ts`.

describe('createPaginatedSchema', () => {
  it('creates schema with items and pagination', () => {
    const ItemSchema = z.object({ id: z.number() })
    const PaginatedSchema = createPaginatedSchema(z.array(ItemSchema))

    const data = {
      items: [{ id: 1 }, { id: 2 }],
      pagination: {
        total: 10,
        offset: 0,
        limit: 2,
        has_more: true,
        next_offset: 2
      }
    }

    expect(PaginatedSchema.parse(data)).toEqual(data)
  })

  it('rejects invalid pagination', () => {
    const ItemSchema = z.object({ id: z.number() })
    const PaginatedSchema = createPaginatedSchema(z.array(ItemSchema))

    const data = {
      items: [],
      pagination: {
        total: 'invalid'
      }
    }

    expect(PaginatedSchema.safeParse(data).success).toBe(false)
  })
})

describe('validateApiResponse', () => {
  it('returns valid data unchanged', () => {
    const schema = z.object({ id: z.number() })
    const data = { id: 42 }

    const result = validateApiResponse(schema, data)

    expect(result).toEqual(data)
  })

  it('throws descriptive error for invalid data', () => {
    const schema = z.object({ id: z.number() })
    const data = { id: 'not a number' }

    expect(() => validateApiResponse(schema, data)).toThrow('API Response Validation Failed')
  })

  it('includes context in error message', () => {
    const schema = z.object({ id: z.number() })
    const data = { id: 'invalid' }

    expect(() => validateApiResponse(schema, data, 'Testing context')).toThrow(
      'Context: Testing context'
    )
  })

  it('rethrows non-Zod errors', () => {
    const schema = z.object({ id: z.number() }).transform(() => {
      throw new Error('Custom error')
    })

    expect(() => validateApiResponse(schema, { id: 1 })).toThrow('Custom error')
  })
})

describe('safeValidate', () => {
  it('returns success with data for valid input', () => {
    const schema = z.object({ name: z.string() })
    const data = { name: 'test' }

    const result = safeValidate(schema, data)

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).toEqual(data)
    }
  })

  it('returns failure with error for invalid input', () => {
    const schema = z.object({ name: z.string() })
    const data = { name: 123 }

    const result = safeValidate(schema, data)

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBeInstanceOf(z.ZodError)
    }
  })
})

describe('isValidApiResponse', () => {
  it('returns true for valid data', () => {
    const schema = z.object({ id: z.number() })
    const data = { id: 1 }

    expect(isValidApiResponse(schema, data)).toBe(true)
  })

  it('returns false for invalid data', () => {
    const schema = z.object({ id: z.number() })
    const data = { id: 'invalid' }

    expect(isValidApiResponse(schema, data)).toBe(false)
  })
})

describe('Schema validations', () => {
  describe('WorkspaceInfoSchema', () => {
    it('validates complete workspace info', () => {
      const data = {
        id: 1,
        name: 'Test Workspace',
        org: 'test-org',
        access: 'owner'
      }

      expect(WorkspaceInfoSchema.parse(data)).toEqual(data)
    })

    it('validates workspace with optional fields', () => {
      const data = {
        id: 1,
        name: 'Test',
        org: 'test',
        access: 'viewer',
        orgDomain: 'test.getgrist.com',
        createdAt: '2023-01-01T00:00:00Z'
      }

      const result = WorkspaceInfoSchema.parse(data)
      expect(result.orgDomain).toBe('test.getgrist.com')
    })
  })

  describe('DocumentInfoSchema', () => {
    it('validates document info', () => {
      const data = {
        id: 'abc123',
        name: 'Test Doc',
        access: 'editor'
      }

      expect(DocumentInfoSchema.parse(data)).toEqual(data)
    })

    it('validates document with workspace', () => {
      const data = {
        id: 'abc123',
        name: 'Test Doc',
        access: 'owner',
        workspace: { id: 1, name: 'Workspace' }
      }

      const result = DocumentInfoSchema.parse(data)
      expect(result.workspace).toEqual({ id: 1, name: 'Workspace' })
    })
  })

  describe('RecordSchema', () => {
    it('validates record with fields', () => {
      const data = {
        id: 1,
        fields: {
          name: 'test',
          count: 42
        }
      }

      expect(RecordSchema.parse(data)).toEqual(data)
    })

    it('validates record with errors', () => {
      const data = {
        id: 1,
        fields: { value: 10 },
        errors: { formula: 'ZeroDivisionError' }
      }

      const result = RecordSchema.parse(data)
      expect(result.errors).toEqual({ formula: 'ZeroDivisionError' })
    })
  })

  describe('CellValueSchema', () => {
    it('validates null', () => {
      expect(CellValueSchema.parse(null)).toBeNull()
    })

    it('validates string', () => {
      expect(CellValueSchema.parse('hello')).toBe('hello')
    })

    it('validates number', () => {
      expect(CellValueSchema.parse(42)).toBe(42)
    })

    it('validates boolean', () => {
      expect(CellValueSchema.parse(true)).toBe(true)
    })

    it('validates array of strings', () => {
      expect(CellValueSchema.parse(['a', 'b'])).toEqual(['a', 'b'])
    })

    it('validates array of numbers', () => {
      expect(CellValueSchema.parse([1, 2, 3])).toEqual([1, 2, 3])
    })
  })
})
