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
const NOT_PRINTABLE_ASCII = /[^ -~]/
/** Never sent, because the key takes the Authorization header. Dropped so that no message shows it. */
const USER_AND_PASSWORD = /^([a-z]+:\/\/)[^\s/\\?#]*@/i
/** Leaves a URL parser no host to read but the text between "://" and the next slash. */
const USABLE_ADDRESS =
  /^https?:\/\/(?:\[[\da-f:.]+\]|[^\s\p{Cc}/\\@?#:%]+)(?::\d+)?(?:\/[^\s\p{Cc}/\\@?#]+)*$/iu

/**
 * GRIST_URL is canonical; 2.x's GRIST_BASE_URL still works; with neither set
 * the server talks to hosted Grist, as 2.x did. Only the API key has no default.
 */
export function getEnv(): GristEnv {
  const setting = process.env.GRIST_URL === undefined ? 'GRIST_BASE_URL' : 'GRIST_URL'
  const baseUrl = (process.env[setting] ?? HOSTED_GRIST_URL)
    .trim()
    .replace(USER_AND_PASSWORD, '$1')
    .replace(TRAILING_SLASHES, '')
  if (!USABLE_ADDRESS.test(baseUrl) || !URL.canParse(baseUrl)) {
    throw new Error(
      `${setting} is blank or is not a valid address. It must be the address of your Grist, with one ` +
        'https:// or http:// at the start and no other //. Leave out any user name, password or @, and ' +
        `anything from a ? or # on. Enter ${HOSTED_GRIST_URL} for Grist Cloud, or your own server's ` +
        'address, such as https://grist.example.com. In Claude Desktop this is the Grist URL setting.'
    )
  }
  const apiKey = process.env.GRIST_API_KEY?.trim()
  if (!apiKey) {
    throw new Error(
      'GRIST_API_KEY must be set. Get the key in Grist: open Profile Settings, then API. ' +
        `GRIST_URL is the server origin (default ${HOSTED_GRIST_URL}; self-hosted: your URL, ` +
        'including the org subdomain on multi-org hosts).'
    )
  }
  // Node's fetch quotes a header that it cannot send, key and all, in its error.
  if (NOT_PRINTABLE_ASCII.test(apiKey)) {
    throw new Error(
      'GRIST_API_KEY holds a line break or another character that no Grist API key has. Copy the key ' +
        'again: in Grist, open Profile Settings, then API.'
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
