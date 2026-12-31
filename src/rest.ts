/**
 * REST lane — exactly the residue the Comm WebSocket cannot carry (v1.7.14,
 * .claude/research/v6-probe-results.md): the home API (orgs/workspaces/doc
 * creation, and which worker opens a document), /sql, typed record reads, and DELETE /docs/:id
 * (fork cleanup — there is no WS delete).
 *
 * One generic verb; single-caller conveniences live inline at their call sites.
 */

import { type GristEnv, isCancelled, requestSignal } from './env.js'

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

const REST_TIMEOUT_MS = 30_000

const QUERY_OR_FRAGMENT = /[?#]/

/** What a runtime can end its reason with; a message drops it before it goes on with a full stop. */
export const END_PUNCTUATION = /[\s.,:;!?]+$/

function redirected(request: string, path: string, status: number, target: string): Error {
  const api = `/api${path}`
  const gristUrl =
    target.endsWith(api) && !QUERY_OR_FRAGMENT.test(target)
      ? target.slice(0, -api.length)
      : 'an address where the Grist API answers without a redirect'
  return new Error(
    `${request} is redirected (${status}) to ${target}. A redirect is not followed, because it can lose ` +
      `the API key or the request body. Set GRIST_URL to ${gristUrl}.`
  )
}

/** Node says only "fetch failed": the reason is in the innermost cause, whose own message can be empty. */
function unreachable(request: string, err: unknown): Error {
  let reason = err as NodeJS.ErrnoException
  while (reason.cause) reason = reason.cause as NodeJS.ErrnoException
  const text = `${reason.message || reason.code || err}`.replace(END_PUNCTUATION, '')
  return new Error(
    `${request} failed: ${text}. Check that GRIST_URL is the address of your Grist and that this ` +
      'computer can reach it.',
    { cause: err }
  )
}

export async function rest<T>(
  env: GristEnv,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown
): Promise<T> {
  const url = `${env.baseUrl}/api${path}`
  let res: Response
  let text: string
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${env.apiKey}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: requestSignal(env, REST_TIMEOUT_MS)
    })
    text = await res.text()
  } catch (err) {
    // A client cancel rejects with the signal's reason (not necessarily an Error), so
    // ask the signal rather than the exception which of the two aborts fired.
    if (isCancelled(env)) throw new Error(`${method} ${path} was cancelled by the client`)
    if ((err as Error).name === 'TimeoutError') {
      throw new Error(
        `${method} ${path} timed out after ${REST_TIMEOUT_MS / 1000}s — the Grist instance is unresponsive`,
        { cause: err }
      )
    }
    throw unreachable(`${method} ${url}`, err)
  }
  const location = res.headers.get('location')
  if (res.status >= 300 && res.status < 400 && location) {
    throw redirected(
      `${method} ${url}`,
      path,
      res.status,
      URL.parse(location, url)?.href ?? location
    )
  }
  if (res.status === 413) {
    throw new Error(
      `${method} ${path} → 413: the list of values in the filter or statement is too large for one ` +
        'request (Grist takes 1 MB, a proxy in front of it may take less). Split the list over several ' +
        'calls, or select the rows with grist_query sql instead of listing them.'
    )
  }
  if (!res.ok) throw new RestError(res.status, text, method, path)
  if (!text) return undefined as T
  try {
    return JSON.parse(text) as T
  } catch (err) {
    throw new Error(
      `${method} ${url} answered ${res.status} ` +
        `(${res.headers.get('content-type') ?? 'no content type'}) with a body that is not JSON: ` +
        `${JSON.stringify(text.slice(0, 80))}. Something other than the Grist API answered, such ` +
        'as a sign-in page or a proxy in front of Grist: check that GRIST_URL is the Grist server ' +
        'and that requests reach it directly.',
      { cause: err }
    )
  }
}
