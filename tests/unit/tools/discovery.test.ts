/**
 * The legacy vitest harness's last inhabitant.
 *
 * Every other unit file's subject was deleted with the v5 machinery; this one
 * survives because GetWorkspacesSchema does. It keeps `vitest run` collecting
 * something (vitest exits 1 on an empty run) until tests/v6 becomes tests/ and
 * the vitest config goes with it. The same assertions, plus the live-Grist
 * ones, already run under bun in tests/v6/get-workspaces.test.ts.
 */

import { describe, expect, it } from 'vitest'
import { GET_WORKSPACES_TOOL, GetWorkspacesSchema } from '../../../src/tools/discovery.js'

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

  it('rejects the retired response_format field', () => {
    const result = GetWorkspacesSchema.safeParse({ response_format: 'json' })
    expect(result.success).toBe(false)
  })
})

describe('GET_WORKSPACES_TOOL', () => {
  it('carries the metadata src/index.ts registers', () => {
    expect(GET_WORKSPACES_TOOL.name).toBe('grist_get_workspaces')
    expect(GET_WORKSPACES_TOOL.description).not.toBe('')
    expect(GET_WORKSPACES_TOOL.annotations.readOnlyHint).toBe(true)
  })
})
