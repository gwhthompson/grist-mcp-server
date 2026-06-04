/**
 * Environment variable access.
 *
 * A thin accessor over `process.env` so config reads go through one seam.
 * (This previously also abstracted Cloudflare Workers, which had no `process.env`;
 * that target was dropped, so it is now just `process.env`.)
 */

/**
 * Get an environment variable from `process.env` (undefined if unset).
 */
export function getEnv(key: string): string | undefined {
  return process.env[key]
}
