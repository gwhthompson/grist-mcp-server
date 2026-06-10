/**
 * Minimal fetch-based Grist helpers for the v6 suite. Deliberately free of any
 * src/ imports — the doomed v5 client must stay deletable. These grow into the
 * shapes src/rest.ts adopts in step 1.
 */

import type { GristEnv } from './preload.js'

let counter = 0

export function uniqueName(prefix: string): string {
  const runId = process.env.GRIST_TEST_RUN_ID ?? 'norun'
  return `${prefix}_${runId}_${Date.now()}_${++counter}`
}

export async function rest<T>(
  env: GristEnv,
  method: string,
  path: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(`${env.url}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text}`)
  return text ? (JSON.parse(text) as T) : (undefined as T)
}

export async function createTestWorkspace(env: GristEnv, prefix = 'WsV6'): Promise<number> {
  return rest<number>(env, 'POST', '/orgs/3/workspaces', { name: uniqueName(prefix) })
}

export async function createTestDoc(env: GristEnv, workspaceId: number, prefix = 'DocV6') {
  return rest<string>(env, 'POST', `/workspaces/${workspaceId}/docs`, {
    name: uniqueName(prefix)
  })
}

export async function deleteWorkspace(env: GristEnv, workspaceId: number): Promise<void> {
  await rest(env, 'DELETE', `/workspaces/${workspaceId}`)
}

export async function applyRest(env: GristEnv, docId: string, actions: unknown[]) {
  return rest<{ actionNum: number; retValues: unknown[]; isModification: boolean }>(
    env,
    'POST',
    `/docs/${docId}/apply`,
    actions
  )
}

/** Typed (self-describing) record read — the read lane query.ts will use. */
export async function typedRecords(env: GristEnv, docId: string, tableId: string) {
  return rest<{ records: Array<{ id: number; fields: Record<string, unknown> }> }>(
    env,
    'GET',
    `/docs/${docId}/tables/${tableId}/records?cellFormat=typed`
  )
}
