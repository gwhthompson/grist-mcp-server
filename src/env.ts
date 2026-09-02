/**
 * Runtime environment for the Grist connection. process.env is identical under
 * Bun (Bun.env is an alias) and keeps the module runtime-neutral.
 */

export interface GristEnv {
  baseUrl: string
  apiKey: string
  /**
   * Cancellation, where honouring it is safe. The MCP layer attaches the
   * request's AbortSignal for READ-ONLY tools only: a read abandoned mid-flight
   * costs nothing, but a write abandoned mid-bundle would strand committed
   * applies with no socket left to roll them back on — so writes always run to
   * completion and report. Both lanes (rest.ts fetch, ws.ts socket) honour it.
   */
  signal?: AbortSignal
}

export const HOSTED_GRIST_URL = 'https://docs.getgrist.com'

const TRAILING_SLASHES = /\/+$/

/**
 * GRIST_URL is canonical; 2.x's GRIST_BASE_URL still works; with neither set
 * the server talks to hosted Grist, as 2.x did. Only the API key has no default.
 */
export function getEnv(): GristEnv {
  const baseUrl = (process.env.GRIST_URL || process.env.GRIST_BASE_URL || HOSTED_GRIST_URL).replace(
    TRAILING_SLASHES,
    ''
  )
  const apiKey = process.env.GRIST_API_KEY
  if (!apiKey) {
    throw new Error(
      'GRIST_API_KEY must be set — it comes from Profile Settings → API in Grist. ' +
        `GRIST_URL is the server origin (default ${HOSTED_GRIST_URL}; self-hosted: your URL, ` +
        'including the org subdomain on multi-org hosts).'
    )
  }
  return { baseUrl, apiKey }
}

/** The request's own signal, if any, raced against a timeout — the shape every fetch in this server takes. */
export function requestSignal(env: GristEnv, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return env.signal ? AbortSignal.any([env.signal, timeout]) : timeout
}

/** True once the client has cancelled the request this env belongs to. */
export function isCancelled(env: GristEnv): boolean {
  return env.signal?.aborted === true
}
