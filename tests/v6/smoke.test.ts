/**
 * Harness smoke test: Docker Grist comes up lazily, the API answers, and
 * create→delete round-trips cleanly (exercises the leak detector's happy path).
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { createTestDoc, createTestWorkspace, deleteWorkspace, rest } from './helpers.js'
import { ensureGrist, type GristEnv } from './preload.js'

let env: GristEnv

beforeAll(async () => {
  env = await ensureGrist()
}, 120_000)

describe('v6 harness', () => {
  test('GET /orgs answers with the example org', async () => {
    const orgs = await rest<Array<{ id: number; domain: string }>>(env, 'GET', '/orgs')
    expect(orgs.length).toBeGreaterThan(0)
    expect(orgs.some((o) => o.domain === 'example')).toBe(true)
  })

  test('workspace + doc create/delete round-trip', async () => {
    const wsId = await createTestWorkspace(env)
    try {
      const docId = await createTestDoc(env, wsId)
      expect(docId).toMatch(/^[1-9A-HJ-NP-Za-km-z]{22}$/)
    } finally {
      await deleteWorkspace(env, wsId)
    }
  })
})
