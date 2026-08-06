/**
 * Test helpers for the v6 suite, built on the v6 transport (src/rest.ts).
 * Deliberately free of v5 src imports — the doomed client must stay deletable.
 */

import type { GristEnv } from '../../src/env.js'
import { rest } from '../../src/rest.js'

let counter = 0

export function uniqueName(prefix: string): string {
  const runId = process.env.GRIST_TEST_RUN_ID ?? 'norun'
  return `${prefix}_${runId}_${Date.now()}_${++counter}`
}

export async function createTestWorkspace(env: GristEnv, prefix = 'WsV6'): Promise<number> {
  return rest<number>(env, 'POST', '/orgs/3/workspaces', { name: uniqueName(prefix) })
}

export async function createTestDoc(
  env: GristEnv,
  workspaceId: number,
  prefix = 'DocV6'
): Promise<string> {
  return rest<string>(env, 'POST', `/workspaces/${workspaceId}/docs`, {
    name: uniqueName(prefix)
  })
}

export async function deleteWorkspace(env: GristEnv, workspaceId: number): Promise<void> {
  await rest(env, 'DELETE', `/workspaces/${workspaceId}`)
}

/** Typed (self-describing) record read — the read lane query.ts will use. */
export async function typedRecords(env: GristEnv, docId: string, tableId: string) {
  return rest<{ records: Array<{ id: number; fields: Record<string, unknown> }> }>(
    env,
    'GET',
    `/docs/${docId}/tables/${tableId}/records?cellFormat=typed`
  )
}
