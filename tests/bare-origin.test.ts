/** A self-hosted Grist that serves several orgs, reached by a GRIST_URL that names none of them. */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GristContainer } from '../scripts/grist-docker.js'
import type { GristEnv } from '../src/env.js'
import { runApplySpec } from '../src/tools/apply-spec.js'
import { getWorkspaces } from '../src/tools/discovery.js'
import { getSchema } from '../src/tools/get-schema.js'
import { createTestDoc } from './helpers.js'
import { presetUrl } from './preload.js'

describe.skipIf(Boolean(presetUrl))('a bare origin on a server without GRIST_SINGLE_ORG', () => {
  const container = new GristContainer({ name: 'grist-mcp-test-multi-org', singleOrg: false })
  let env: GristEnv

  beforeAll(async () => {
    container.registerCleanupHandlers()
    const { url, apiKey } = await container.start()
    env = { baseUrl: url, apiKey }
  }, 120_000)

  afterAll(() => (env ? container.stop() : container.cleanupSync()))

  test('a document get_workspaces lists opens for get_schema and takes an apply', async () => {
    const [home] = (await getWorkspaces(env)).items
    await createTestDoc(env, home?.id as number)
    const docId = (await getWorkspaces(env)).items[0]?.docs[0]?.docId as string

    const applied = await runApplySpec(env, {
      docId,
      operations: [
        { op: 'add_table', tableId: 'Listed', columns: [{ colId: 'Name', type: 'Text' }] }
      ]
    })
    expect(applied.success).toBe(true)
    expect((await getSchema(env, { docId, tables: ['Listed'] })).tableCount).toBe(1)
  }, 60_000)
})
