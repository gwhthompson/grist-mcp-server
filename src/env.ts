/**
 * Runtime environment for the Grist connection. process.env is identical under
 * Bun (Bun.env is an alias) and keeps the module runtime-neutral.
 */

export interface GristEnv {
  baseUrl: string
  apiKey: string
  /**
   * Cancellation, for READ-ONLY tools only: it drops the socket (ws.ts) and the
   * fetch (rest.ts). An apply needs its socket to roll back on, so runApplySpec
   * takes the signal as its own parameter.
   */
  signal?: AbortSignal
}

export const HOSTED_GRIST_URL = 'https://docs.getgrist.com'

const TRAILING_SLASHES = /\/+$/
/** Never sent, because the key takes the Authorization header. Dropped so that no message shows it. */
const USER_AND_PASSWORD = /^\s*([a-z]+:[/\\]+)?[^/\\?#]*@/i

/**
 * GRIST_URL is canonical; 2.x's GRIST_BASE_URL still works; with neither set
 * the server talks to hosted Grist, as 2.x did. Only the API key has no default.
 */
export function getEnv(): GristEnv {
  const baseUrl = (process.env.GRIST_URL || process.env.GRIST_BASE_URL || HOSTED_GRIST_URL)
    .replace(USER_AND_PASSWORD, '$1')
    .replace(TRAILING_SLASHES, '')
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
