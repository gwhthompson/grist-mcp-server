import { describe, expect, it, vi } from 'vitest'
import { validateToolNames } from '../../../src/registry/tool-registry.js'
import {
  READ_ONLY_ANNOTATIONS,
  type ToolAnnotations,
  type ToolCategory,
  type ToolDefinition
} from '../../../src/registry/types.js'

const mockTool = (
  name: string,
  category: ToolCategory = 'reading',
  annotations: ToolAnnotations = READ_ONLY_ANNOTATIONS
): ToolDefinition =>
  ({
    name,
    title: `Mock ${name}`,
    description: `Description for ${name}`,
    purpose: `Purpose for ${name}`,
    category,
    inputSchema: {},
    annotations,
    handler: vi.fn(),
    docs: { overview: '', examples: [], errors: [] }
  }) as unknown as ToolDefinition

describe('validateToolNames', () => {
  it('returns empty array for unique names', () => {
    expect(validateToolNames([mockTool('a'), mockTool('b'), mockTool('c')])).toEqual([])
  })

  it('returns duplicates', () => {
    expect(
      validateToolNames([mockTool('a'), mockTool('b'), mockTool('a'), mockTool('c'), mockTool('b')])
    ).toEqual(['a', 'b'])
  })

  it('handles empty arrays', () => {
    expect(validateToolNames([])).toEqual([])
  })

  it('handles single tool', () => {
    expect(validateToolNames([mockTool('only')])).toEqual([])
  })
})
