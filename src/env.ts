/**
 * Runtime environment for the Grist connection. process.env is identical under
 * Bun (Bun.env is an alias) and keeps the module runtime-neutral.
 */

export interface GristEnv {
  baseUrl: string
  apiKey: string
}

const TRAILING_SLASHES = /\/+$/

export function getEnv(): GristEnv {
  const baseUrl = process.env.GRIST_URL?.replace(TRAILING_SLASHES, '')
  const apiKey = process.env.GRIST_API_KEY
  if (!baseUrl || !apiKey) {
    throw new Error(
      'GRIST_URL and GRIST_API_KEY must be set. ' +
        'GRIST_URL is the server origin (e.g. https://docs.getgrist.com or a self-hosted URL — ' +
        'for multi-org hosts include the org subdomain); GRIST_API_KEY comes from Profile Settings → API.'
    )
  }
  return { baseUrl, apiKey }
}
