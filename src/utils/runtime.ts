/**
 * Runtime environment detection and environment variable access.
 * Provides a unified interface for both Node.js and Cloudflare Workers.
 */

/**
 * Detect if running in Cloudflare Workers environment.
 * Workers don't have process.versions, so we check for that.
 * Workers create fresh instances per request, so cleanup timers are wasteful.
 */
export function isWorkersRuntime(): boolean {
  return typeof process === 'undefined' || !('versions' in process)
}

// Env store for Workers where process.env is unavailable.
// In Workers, call initEnv() with the env bindings at the start of each request.
let envStore: Record<string, string | undefined> | undefined

/**
 * Initialize environment variables from Workers env bindings.
 * Call at the start of each request in your Workers fetch handler:
 *
 *   export default {
 *     async fetch(request: Request, env: Env) {
 *       initEnv(env as Record<string, string | undefined>)
 *       // ... handle request
 *     }
 *   }
 *
 * No-op if called in Node.js (process.env is already available).
 */
export function initEnv(env: Record<string, string | undefined>): void {
  envStore = env
}

/**
 * Get an environment variable. Works on both Node.js and Workers.
 * - Node.js: reads from process.env
 * - Workers: reads from env bindings set via initEnv()
 */
export function getEnv(key: string): string | undefined {
  if (envStore) {
    return envStore[key]
  }
  if (typeof process !== 'undefined' && process.env) {
    return process.env[key]
  }
  return undefined
}

/**
 * Reset the env store. Useful for testing.
 */
export function resetEnv(): void {
  envStore = undefined
}
