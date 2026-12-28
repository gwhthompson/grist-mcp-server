/**
 * Live get-workspaces tests (step 7a) — src/tools/discovery.ts against Docker
 * Grist 1.7.14. Ports the v5 integration anchor onto the direct lane, driving
 * `getWorkspaces(env, params)` instead of the dead MCP harness.
 *
 * The v5 anchor ran against whatever the home happened to contain, so it could
 * only assert shapes ("items is an array", "total >= 0"). Here the suite plants
 * its own run-scoped workspaces first, which lets those same assertions be made
 * against known content: the docs inlined per workspace, the org name threaded
 * down from /orgs, and which next-step hint fires.
 *
 * Anything asserting over the whole home is scoped with `nameContains` — the
 * container is shared, so global ordering and counts are not stable.
 *
 * Response-format assertions are deliberately not ported: they tested the v5
 * formatter layer, which the core does not go through and which dies at step 8.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import {
  GET_WORKSPACES_TOOL,
  GetWorkspacesSchema,
  getWorkspaces,
  type WorkspaceSummary
} from '../src/tools/discovery.js'
import { createTestDoc, createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

/** Shared by both planted workspaces; no sibling agent's fixtures start with it. */
const PREFIX = 'WsDisc'

let env: GristEnv
let stockedWsId: number
let stockedWsName: string
let emptyWsId: number
let emptyWsName: string
let docIds: string[]

function find(items: WorkspaceSummary[], id: number): WorkspaceSummary | undefined {
  return items.find((ws) => ws.id === id)
}

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()

  stockedWsId = await createTestWorkspace(env, PREFIX)
  emptyWsId = await createTestWorkspace(env, `${PREFIX}Empty`)
  docIds = [
    await createTestDoc(env, stockedWsId, 'DocDiscA'),
    await createTestDoc(env, stockedWsId, 'DocDiscB')
  ]

  // createTestWorkspace mints the run-scoped name itself; read both back once.
  const planted = await getWorkspaces(env, { nameContains: PREFIX })
  stockedWsName = find(planted.items, stockedWsId)?.name ?? ''
  emptyWsName = find(planted.items, emptyWsId)?.name ?? ''
}, 120_000)

afterAll(async () => {
  await Promise.all([deleteWorkspace(env, stockedWsId), deleteWorkspace(env, emptyWsId)])
}, 60_000)

describe('success cases', () => {
  test('returns workspaces with default parameters', async () => {
    const result = await getWorkspaces(env)

    expect(Array.isArray(result.items)).toBe(true)
    expect(result.total).toBeGreaterThanOrEqual(0)
    expect(typeof result.offset).toBe('number')
    expect(typeof result.limit).toBe('number')
    expect(typeof result.hasMore).toBe('boolean')
  }, 30_000)

  test('under GRIST_SINGLE_ORG only that org is listed, not the Personal org it cannot open', async () => {
    const orgs = await rest<Array<{ name: string }>>(env, 'GET', '/orgs')
    expect(orgs.map((o) => o.name)).toContain('Personal')
    const result = await getWorkspaces(env, { limit: 1000 })
    expect(new Set(result.items.map((ws) => ws.org))).toEqual(new Set(['example']))
  }, 30_000)

  test('returns workspace items with expected structure', async () => {
    const result = await getWorkspaces(env, { nameContains: PREFIX })
    const ws = find(result.items, stockedWsId)

    expect(ws).toBeDefined()
    expect(ws?.id).toBe(stockedWsId)
    expect(ws?.name).toBe(stockedWsName)
    expect(ws?.access).toBe('owners')
    // The org name is threaded down from /orgs — the workspace payload has none.
    expect(ws?.org).toBe('example')
  }, 30_000)

  test('inlines each workspace document, so a docId is one call away', async () => {
    const result = await getWorkspaces(env, { nameContains: PREFIX })
    const ws = find(result.items, stockedWsId)

    expect(ws?.docCount).toBe(2)
    expect(ws?.docs.map((d) => d.docId).sort()).toEqual([...docIds].sort())
    for (const doc of ws?.docs ?? []) expect(doc.name).toMatch(/^grist-mcp-scratch-DocDisc[AB]_/)

    expect(find(result.items, emptyWsId)?.docs).toEqual([])
    expect(find(result.items, emptyWsId)?.docCount).toBe(0)
  }, 30_000)

  test('supports summary detail level', async () => {
    const result = await getWorkspaces(env, { detailLevel: 'summary', nameContains: PREFIX })
    const ws = find(result.items, stockedWsId)

    expect(ws).toHaveProperty('id')
    expect(ws).toHaveProperty('name')
    expect(ws).not.toHaveProperty('createdAt')
    expect(ws).not.toHaveProperty('updatedAt')
    expect(ws).not.toHaveProperty('orgDomain')
  }, 30_000)

  test('supports detailed level', async () => {
    const result = await getWorkspaces(env, { detailLevel: 'detailed', nameContains: PREFIX })
    const ws = find(result.items, stockedWsId)

    expect(Array.isArray(result.items)).toBe(true)
    expect(ws?.orgDomain).toBe('example')
    expect(typeof ws?.createdAt).toBe('string')
    expect(typeof ws?.updatedAt).toBe('string')
  }, 30_000)
})

describe('search', () => {
  test('nameContains narrows to the matching workspaces', async () => {
    const result = await getWorkspaces(env, { nameContains: stockedWsName })

    expect(result.items).toHaveLength(1)
    expect(result.items[0]?.id).toBe(stockedWsId)
    expect(result.total).toBe(1)
  }, 30_000)

  test('a name that matches nothing is an empty page, not an error', async () => {
    const result = await getWorkspaces(env, { nameContains: 'no-such-workspace-anywhere' })

    expect(result.items).toEqual([])
    expect(result.total).toBe(0)
    expect(result.hasMore).toBe(false)
    expect(result.nextOffset).toBeNull()
  }, 30_000)
})

describe('pagination', () => {
  test('supports limit parameter', async () => {
    const result = await getWorkspaces(env, { limit: 1 })

    expect(result.limit).toBe(1)
    expect(result.items.length).toBeLessThanOrEqual(1)
  }, 30_000)

  test('supports offset parameter', async () => {
    const result = await getWorkspaces(env, { offset: 0, limit: 10 })

    expect(result.offset).toBe(0)
  }, 30_000)

  test('handles large offset gracefully', async () => {
    const result = await getWorkspaces(env, { offset: 9999 })

    expect(result.items).toEqual([])
    expect(result.offset).toBe(9999)
    expect(result.hasMore).toBe(false)
    expect(result.nextOffset).toBeNull()
  }, 30_000)

  test('walks a filtered set page by page via nextOffset', async () => {
    const whole = await getWorkspaces(env, { nameContains: PREFIX })
    expect(whole.total).toBe(2)
    expect(whole.hasMore).toBe(false)

    const first = await getWorkspaces(env, { nameContains: PREFIX, limit: 1 })
    expect(first.total).toBe(2)
    expect(first.hasMore).toBe(true)
    expect(first.nextOffset).toBe(1)

    const second = await getWorkspaces(env, {
      nameContains: PREFIX,
      limit: 1,
      offset: first.nextOffset ?? 0
    })
    expect(second.hasMore).toBe(false)
    expect(second.nextOffset).toBeNull()

    // The two pages together are the whole filtered set, in the same order.
    expect([first.items[0]?.id, second.items[0]?.id]).toEqual(whole.items.map((ws) => ws.id))
  }, 30_000)
})

describe('nextSteps hints', () => {
  test('names the first document reachable on this page', async () => {
    const result = await getWorkspaces(env, { nameContains: stockedWsName })
    const firstDoc = result.items[0]?.docs[0]

    expect(result.nextSteps).toContain(
      `Use grist_get_schema with docId="${firstDoc?.docId}" to inspect "${firstDoc?.name}"`
    )
  }, 30_000)

  test('points at grist_create_document when no listed workspace holds a doc', async () => {
    const result = await getWorkspaces(env, { nameContains: emptyWsName })

    expect(result.items).toHaveLength(1)
    expect(result.nextSteps).toEqual([
      'No documents in these workspaces yet: use grist_create_document to create one'
    ])
  }, 30_000)

  test('adds the pagination hint only while more remain', async () => {
    const paged = await getWorkspaces(env, { nameContains: PREFIX, limit: 1 })
    expect(paged.nextSteps).toContain('Use offset=1 to get more workspaces')

    const whole = await getWorkspaces(env, { nameContains: PREFIX })
    expect(whole.nextSteps?.some((s) => s.startsWith('Use offset='))).toBe(false)
  }, 30_000)

  test('omits nextSteps entirely when there is nothing to suggest', async () => {
    const result = await getWorkspaces(env, { nameContains: 'no-such-workspace-anywhere' })

    expect(result.nextSteps).toBeUndefined()
  }, 30_000)
})

// The MCP harness is gone, so input rejection is asserted on the audited schema
// itself — the same contract the v5 anchor drove through callTool.
describe('schema validation', () => {
  test('rejects the retired response_format field', () => {
    expect(GetWorkspacesSchema.safeParse({ response_format: 'json' }).success).toBe(false)
  })

  test('rejects invalid detailLevel', () => {
    expect(GetWorkspacesSchema.safeParse({ detailLevel: 'invalid' }).success).toBe(false)
  })

  test('rejects negative limit', () => {
    expect(GetWorkspacesSchema.safeParse({ limit: -1 }).success).toBe(false)
  })

  test('rejects negative offset', () => {
    expect(GetWorkspacesSchema.safeParse({ offset: -1 }).success).toBe(false)
  })

  test('rejects limit exceeding maximum', () => {
    expect(GetWorkspacesSchema.safeParse({ limit: 10000 }).success).toBe(false)
  })

  test('rejects an empty nameContains', () => {
    expect(GetWorkspacesSchema.safeParse({ nameContains: '' }).success).toBe(false)
  })

  test('accepts an empty object and fills the documented defaults', () => {
    const parsed = GetWorkspacesSchema.safeParse({})

    expect(parsed.success).toBe(true)
    expect(parsed.data).toEqual({
      detailLevel: 'summary',
      offset: 0,
      limit: 100
    })
  })

  test('accepts both detail levels', () => {
    expect(GetWorkspacesSchema.safeParse({ detailLevel: 'summary' }).success).toBe(true)
    expect(GetWorkspacesSchema.safeParse({ detailLevel: 'detailed' }).success).toBe(true)
  })

  test('accepts pagination params', () => {
    expect(GetWorkspacesSchema.safeParse({ limit: 10, offset: 5 }).success).toBe(true)
  })
})

describe('GET_WORKSPACES_TOOL', () => {
  test('carries the metadata src/index.ts registers', () => {
    expect(GET_WORKSPACES_TOOL.name).toBe('grist_get_workspaces')
    expect(GET_WORKSPACES_TOOL.description).not.toBe('')
    expect(GET_WORKSPACES_TOOL.annotations.readOnlyHint).toBe(true)
  })
})
