/**
 * Unit tests for discovery.ts tools - schemas and exports
 */

import { describe, expect, it } from 'vitest'
import { DISCOVERY_TOOLS, GetWorkspacesSchema } from '../../../src/tools/discovery.js'

describe('GetWorkspacesSchema', () => {
  it('allows empty params', () => {
    const result = GetWorkspacesSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('accepts detail_level summary', () => {
    const result = GetWorkspacesSchema.safeParse({ detail_level: 'summary' })
    expect(result.success).toBe(true)
  })

  it('accepts detail_level detailed', () => {
    const result = GetWorkspacesSchema.safeParse({ detail_level: 'detailed' })
    expect(result.success).toBe(true)
  })

  it('rejects invalid detail_level', () => {
    const result = GetWorkspacesSchema.safeParse({ detail_level: 'invalid' })
    expect(result.success).toBe(false)
  })

  it('accepts pagination params', () => {
    const result = GetWorkspacesSchema.safeParse({
      limit: 10,
      offset: 5
    })
    expect(result.success).toBe(true)
  })

  it('accepts response_format', () => {
    const result = GetWorkspacesSchema.safeParse({
      response_format: 'json'
    })
    expect(result.success).toBe(true)
  })
})

describe('DISCOVERY_TOOLS', () => {
  it('exports tool definitions', () => {
    expect(DISCOVERY_TOOLS.length).toBeGreaterThan(0)
  })

  it('includes grist_get_workspaces tool', () => {
    const tool = DISCOVERY_TOOLS.find((t) => t.name === 'grist_get_workspaces')
    expect(tool).toBeDefined()
    expect(tool?.category).toBe('discovery')
  })

  it('all tools have documentation', () => {
    for (const tool of DISCOVERY_TOOLS) {
      expect(tool.docs.overview).toBeDefined()
      expect(tool.docs.errors.length).toBeGreaterThanOrEqual(0)
    }
  })

  it('all tools have handler functions', () => {
    for (const tool of DISCOVERY_TOOLS) {
      expect(typeof tool.handler).toBe('function')
    }
  })

  it('all tools have inputSchema', () => {
    for (const tool of DISCOVERY_TOOLS) {
      expect(tool.inputSchema).toBeDefined()
    }
  })
})
