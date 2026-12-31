/**
 * Test helpers for the v6 suite, built on the v6 transport (src/rest.ts).
 * Deliberately free of v5 src imports — the doomed client must stay deletable.
 */

import { spyOn } from 'bun:test'
import { resolve } from 'node:path'
import type { GristEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { WsConnection } from '../src/ws.js'

/** `bun run test:node` sets it, to start the built server under Node in place of the source under Bun. */
export const ON_NODE = process.env.SERVER_RUNTIME === 'node'

export const SERVER: [command: string, entry: string] = ON_NODE
  ? ['node', resolve('dist/bin.js')]
  : ['bun', resolve('src/bin.ts')]

let counter = 0

export function uniqueName(prefix: string): string {
  const runId = process.env.GRIST_TEST_RUN_ID ?? 'norun'
  return `grist-mcp-scratch-${prefix}_${runId}_${Date.now()}_${++counter}`
}

export async function createTestWorkspace(env: GristEnv, prefix = 'WsV6'): Promise<number> {
  return rest<number>(env, 'POST', '/orgs/current/workspaces', { name: uniqueName(prefix) })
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
  const { docs } = await rest<{ docs: Array<{ id: string }> }>(
    env,
    'GET',
    `/workspaces/${workspaceId}`
  )
  // Grist deletes one document at a time, so requests sent together would wait inside each other's time limit.
  for (const { id } of docs) await rest(env, 'DELETE', `/docs/${id}`)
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

export interface TestRecord {
  id: number
  fields: Record<string, unknown>
}

/**
 * Plain record read. Unlike `typedRecords` a Ref cell comes back as its bare row id, which is what
 * assertions about what was WRITTEN want to compare against.
 */
export async function records(
  env: GristEnv,
  docId: string,
  tableId: string
): Promise<TestRecord[]> {
  const res = await rest<{ records: TestRecord[] }>(
    env,
    'GET',
    `/docs/${docId}/tables/${tableId}/records`
  )
  return res.records ?? []
}

/** Fixture table over the REST tables endpoint — never through the code under test. */
export async function createTable(
  env: GristEnv,
  docId: string,
  tableId: string,
  columns: Array<{ id: string; fields: Record<string, unknown> }>
): Promise<void> {
  await rest(env, 'POST', `/docs/${docId}/tables`, { tables: [{ id: tableId, columns }] })
}

/** Text columns by name, the common fixture shape. */
export function textColumns(...colIds: string[]) {
  return colIds.map((id) => ({ id, fields: { type: 'Text', label: id } }))
}

export function intColumns(...colIds: string[]) {
  return colIds.map((id) => ({ id, fields: { type: 'Int', label: id } }))
}

/** Fixture rows over the REST records endpoint. Returns the new row ids, in order. */
export async function addRecords(
  env: GristEnv,
  docId: string,
  tableId: string,
  rows: Array<Record<string, unknown>>
): Promise<number[]> {
  const res = await rest<{ records: Array<{ id: number }> }>(
    env,
    'POST',
    `/docs/${docId}/tables/${tableId}/records`,
    { records: rows.map((fields) => ({ fields })) }
  )
  return (res.records ?? []).map((r) => r.id)
}

/** Grist's own "View As", with the example editor it offers on every document, on both lanes. */
export async function asEditor<T>(run: () => Promise<T>): Promise<T> {
  const { fetch } = globalThis
  const { call } = WsConnection.prototype
  const overRest = spyOn(globalThis, 'fetch').mockImplementation(((url: string, init) =>
    fetch(
      `${url}${url.includes('?') ? '&' : '?'}aclAsUser_=editor1%40example.com`,
      init
    )) as typeof fetch)
  const overWs = spyOn(WsConnection.prototype, 'call').mockImplementation(function (
    this: WsConnection,
    method,
    ...args
  ) {
    if (method === 'openDoc') args.push({ linkParameters: { aclAsUser: 'editor1@example.com' } })
    return call.call(this, method, ...args)
  })
  return run().finally(() => {
    overRest.mockRestore()
    overWs.mockRestore()
  })
}
