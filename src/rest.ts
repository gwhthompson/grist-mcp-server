/**
 * REST lane — exactly the residue the Comm WebSocket cannot carry (v1.7.14,
 * .claude/research/v6-probe-results.md): the home API (orgs/workspaces/doc
 * creation), /sql, typed record reads, .grist download, and DELETE /docs/:id
 * (fork cleanup — there is no WS delete).
 *
 * One generic verb; single-caller conveniences live inline at their call sites.
 */

import type { GristEnv } from './env.js'

export class RestError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    method: string,
    path: string
  ) {
    super(`${method} ${path} → ${status}: ${body}`)
    this.name = 'RestError'
  }
}

export async function rest<T>(
  env: GristEnv,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<T> {
  const res = await fetch(`${env.baseUrl}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  })
  const text = await res.text()
  if (!res.ok) throw new RestError(res.status, text, method, path)
  return text ? (JSON.parse(text) as T) : (undefined as T)
}
