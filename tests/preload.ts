/**
 * bun:test preload — the v6 equivalent of vitest's globalSetup + setup.
 *
 * bun test runs every file in one process, so there is no provide/inject:
 * integration tests call `await ensureGrist()` in their beforeAll, or as they load, which starts
 * (or reuses) the Docker container exactly once and exports the connection via
 * process.env. Pure tests (compile golden tests) never touch Docker.
 *
 * The run-scoped afterAll here performs the leak check and stops the container
 * unless SKIP_CLEANUP=true or an external instance was used.
 */

import { afterAll } from 'bun:test'
import { testContainer } from '../scripts/grist-docker.js'

export interface GristEnv {
  url: string
  apiKey: string
  runId: string
}

/** Read before any test starts the container and sets the same variable. */
export const presetUrl = process.env.GRIST_URL

let gristPromise: Promise<GristEnv> | null = null
let initialWorkspaceIds = new Set<number>()

const RUN_ID = `run${Date.now().toString(36)}`

async function authed(url: string, apiKey: string, path: string, init?: RequestInit) {
  return fetch(`${url}/api${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${apiKey}`, ...init?.headers }
  })
}

async function recordInitialWorkspaces(url: string, apiKey: string): Promise<void> {
  try {
    const res = await authed(url, apiKey, '/orgs/current/workspaces')
    if (res.ok) {
      const workspaces = (await res.json()) as Array<{ id: number }>
      initialWorkspaceIds = new Set(workspaces.map((ws) => ws.id))
    }
  } catch {
    // leak detection is best-effort
  }
}

async function start(): Promise<GristEnv> {
  testContainer.registerCleanupHandlers()

  // A preset instance is used as given, never silently swapped for the pinned container.
  if (presetUrl) {
    const presetKey = process.env.GRIST_API_KEY
    const fix = 'Unset GRIST_URL to test against the pinned Docker container instead.'
    if (!presetKey)
      throw new Error(`GRIST_URL=${presetUrl} is preset without GRIST_API_KEY. ${fix}`)
    const res = await authed(presetUrl, presetKey, '/orgs').catch((err: unknown) => {
      throw new Error(`GRIST_URL=${presetUrl} is preset but unreachable: ${String(err)}. ${fix}`)
    })
    if (!res.ok) {
      throw new Error(
        `GRIST_URL=${presetUrl} is preset but GET /api/orgs answered ${res.status}; check ` +
          `GRIST_API_KEY. ${fix}`
      )
    }
    await recordInitialWorkspaces(presetUrl, presetKey)
    return { url: presetUrl, apiKey: presetKey, runId: RUN_ID }
  }

  const { url, apiKey } = await testContainer.start()
  const env = { url, apiKey, runId: RUN_ID }
  process.env.GRIST_URL = url
  process.env.GRIST_API_KEY = apiKey
  await recordInitialWorkspaces(url, apiKey)
  return env
}

/** Lazy, memoized Docker Grist. Call from beforeAll, or as the file loads, in any test file that needs the wire. */
export function ensureGrist(): Promise<GristEnv> {
  process.env.GRIST_TEST_RUN_ID = RUN_ID
  if (!gristPromise) gristPromise = start()
  return gristPromise
}

async function checkForLeakedWorkspaces(env: GristEnv): Promise<void> {
  try {
    const res = await authed(env.url, env.apiKey, '/orgs/current/workspaces')
    if (!res.ok) return
    const workspaces = (await res.json()) as Array<{ id: number; name: string; docs?: unknown[] }>
    const survivors = workspaces.filter((ws) => !initialWorkspaceIds.has(ws.id))
    const ourLeaks = survivors.filter((ws) => ws.name.includes(env.runId))
    if (ourLeaks.length > 0) {
      console.warn(`⚠️  Resource leak: ${ourLeaks.length} orphaned workspace(s) from this run`)
      for (const ws of ourLeaks) {
        console.warn(`   - ${ws.name} (id: ${ws.id}, docs: ${ws.docs?.length ?? 0})`)
      }
    }
  } catch {
    // best-effort
  }
}

afterAll(async () => {
  if (!gristPromise) return
  const env = await gristPromise.catch(() => undefined)
  try {
    if (env) await checkForLeakedWorkspaces(env)
  } finally {
    if (process.env.SKIP_CLEANUP === 'true') {
      console.log('[preload] SKIP_CLEANUP=true, leaving container running')
    } else if (!presetUrl) {
      if (env) await testContainer.stop()
      else testContainer.cleanupSync()
    }
  }
})
