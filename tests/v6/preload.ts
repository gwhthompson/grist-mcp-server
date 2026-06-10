/**
 * bun:test preload — the v6 equivalent of vitest's globalSetup + setup.
 *
 * bun test runs every file in one process, so there is no provide/inject:
 * integration tests call `await ensureGrist()` in their beforeAll, which starts
 * (or reuses) the Docker container exactly once and exports the connection via
 * process.env. Pure tests (compile golden tests) never touch Docker.
 *
 * The run-scoped afterAll here performs the leak check and stops the container
 * unless SKIP_CLEANUP=true or an external instance was used.
 */

import { afterAll } from 'bun:test'
import { testContainer } from '../../scripts/grist-docker.js'

export interface GristEnv {
  url: string
  apiKey: string
  runId: string
}

let gristPromise: Promise<GristEnv> | null = null
let usedExternal = false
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
    const res = await authed(url, apiKey, '/orgs/3/workspaces')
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

  // External instance fast path (same contract as the vitest globalSetup).
  if (process.env.GRIST_URL && process.env.GRIST_API_KEY) {
    try {
      const res = await authed(process.env.GRIST_URL, process.env.GRIST_API_KEY, '/orgs')
      if (res.ok) {
        usedExternal = true
        const env = {
          url: process.env.GRIST_URL,
          apiKey: process.env.GRIST_API_KEY,
          runId: RUN_ID
        }
        await recordInitialWorkspaces(env.url, env.apiKey)
        return env
      }
    } catch {
      // fall through to Docker
    }
  }

  const { url, apiKey } = await testContainer.start()
  const env = { url, apiKey, runId: RUN_ID }
  process.env.GRIST_URL = url
  process.env.GRIST_API_KEY = apiKey
  await recordInitialWorkspaces(url, apiKey)
  return env
}

/** Lazy, memoized Docker Grist. Call from beforeAll in any test file that needs the wire. */
export function ensureGrist(): Promise<GristEnv> {
  process.env.GRIST_TEST_RUN_ID = RUN_ID
  if (!gristPromise) gristPromise = start()
  return gristPromise
}

async function checkForLeakedWorkspaces(env: GristEnv): Promise<void> {
  try {
    const res = await authed(env.url, env.apiKey, '/orgs/3/workspaces')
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
  const env = await gristPromise
  await checkForLeakedWorkspaces(env)
  if (process.env.SKIP_CLEANUP === 'true') {
    console.log('[preload] SKIP_CLEANUP=true, leaving container running')
    return
  }
  if (!usedExternal) await testContainer.stop()
})
