/**
 * Vitest Global Setup
 *
 * Runs ONCE before all tests start (across all workers).
 * - Starts Docker container with ephemeral port
 * - Bootstraps API key via boot key
 * - Provides values to test workers via Vitest's provide/inject
 * - Tracks workspace identities for leak detection
 */

import type { GlobalSetupContext } from 'vitest/node'
import { testContainer } from '../scripts/grist-docker.js'

// Track the workspace identities present before tests run, for leak detection.
// (A set of ids — not a count — so teardown can name the exact survivor.)
let initialWorkspaceIds = new Set<number>()
// Per-run id: stamped into every test-created resource name (via uniqueResourceName)
// so teardown can attribute a surviving workspace to THIS run vs a concurrent run
// sharing an external Grist instance.
let testRunId = ''
let gristUrl: string | undefined
let gristApiKey: string | undefined

/**
 * Global setup - runs once before all tests
 */
export async function setup({ provide }: GlobalSetupContext): Promise<void> {
  console.log('[globalSetup] Initializing test environment...')

  // Establish + publish the per-run id before any resources can be created.
  testRunId = `run${Date.now().toString(36)}`
  provide('GRIST_TEST_RUN_ID', testRunId)

  // Register cleanup handlers for unexpected termination
  testContainer.registerCleanupHandlers()

  // Check if external Grist is configured and accessible
  if (process.env.GRIST_URL && process.env.GRIST_API_KEY) {
    try {
      const response = await fetch(`${process.env.GRIST_URL}/api/orgs`, {
        headers: { Authorization: `Bearer ${process.env.GRIST_API_KEY}` }
      })

      if (response.ok) {
        console.log('[globalSetup] Using externally configured Grist instance')
        gristUrl = process.env.GRIST_URL
        gristApiKey = process.env.GRIST_API_KEY
        provide('GRIST_API_KEY', gristApiKey)
        provide('GRIST_BASE_URL', gristUrl)

        // Record initial workspaces for leak detection
        await recordInitialWorkspaces()
        return
      }
    } catch {
      // External instance not accessible, fall through to Docker
    }
  }

  // Start container (handles Docker availability check internally)
  const { url, apiKey } = await testContainer.start()
  console.log(`[globalSetup] Got API key (length: ${apiKey.length})`)

  // Store for teardown leak detection
  gristUrl = url
  gristApiKey = apiKey

  // Provide values to test workers via Vitest's provide/inject
  provide('GRIST_API_KEY', apiKey)
  provide('GRIST_BASE_URL', url)

  // Record initial workspaces for leak detection
  await recordInitialWorkspaces()

  console.log('[globalSetup] Test environment ready!')
}

/**
 * Record the workspace identities present before tests run, for leak detection.
 * Called after container is ready but before tests run.
 */
async function recordInitialWorkspaces(): Promise<void> {
  if (!gristUrl || !gristApiKey) return

  try {
    // Get workspaces in the example org (id=3 in Docker setup)
    const response = await fetch(`${gristUrl}/api/orgs/3/workspaces`, {
      headers: { Authorization: `Bearer ${gristApiKey}` }
    })

    if (response.ok) {
      const workspaces = (await response.json()) as Array<{ id: number }>
      initialWorkspaceIds = new Set(workspaces.map((ws) => ws.id))
      console.log(`[globalSetup] Initial workspaces: ${initialWorkspaceIds.size}`)
    }
  } catch {
    // Non-fatal: leak detection is best-effort
    console.log('[globalSetup] Could not record initial workspaces')
  }
}

/**
 * Check for leaked workspaces (resources not cleaned up by tests).
 * Called during teardown to detect cleanup failures.
 *
 * Uses a true id set-difference (present now, absent at start) so the survivor
 * is named exactly — not guessed positionally. The failure signal is scoped to
 * workspaces tagged with THIS run's id, so a concurrent run sharing an external
 * Grist instance can't trigger a false positive; untagged newcomers are reported
 * for information only. (If the run id is somehow unset, every survivor is flagged.)
 */
async function checkForLeakedWorkspaces(): Promise<void> {
  if (!gristUrl || !gristApiKey) return

  try {
    const response = await fetch(`${gristUrl}/api/orgs/3/workspaces`, {
      headers: { Authorization: `Bearer ${gristApiKey}` }
    })
    if (!response.ok) return

    const workspaces = (await response.json()) as Array<{
      id: number
      name: string
      docs?: unknown[]
    }>

    // Workspaces present now that were not present at startup.
    const survivors = workspaces.filter((ws) => !initialWorkspaceIds.has(ws.id))
    // Of those, the ones THIS run created (name carries the run id).
    const ourLeaks = testRunId ? survivors.filter((ws) => ws.name.includes(testRunId)) : survivors
    const foreign = survivors.filter((ws) => !ourLeaks.includes(ws))

    if (ourLeaks.length > 0) {
      console.warn(
        `\n⚠️  Resource leak detected: ${ourLeaks.length} orphaned workspace(s) from this run`
      )
      for (const ws of ourLeaks) {
        console.warn(`   - ${ws.name} (id: ${ws.id}, docs: ${ws.docs?.length ?? 0})`)
      }
      console.warn('')
    } else {
      console.log(`[globalTeardown] No resource leaks detected (${workspaces.length} workspaces)`)
    }

    if (foreign.length > 0) {
      console.log(
        `[globalTeardown] ${foreign.length} untagged workspace(s) appeared during the run ` +
          '(concurrent run or external actor) — not counted as a leak.'
      )
    }
  } catch {
    // Non-fatal: leak detection is best-effort
  }
}

/**
 * Global teardown - runs once after all tests
 */
export async function teardown(): Promise<void> {
  // Check for leaked resources before stopping container
  await checkForLeakedWorkspaces()

  // Don't stop the container if SKIP_CLEANUP is set (for debugging)
  if (process.env.SKIP_CLEANUP === 'true') {
    console.log('[globalTeardown] SKIP_CLEANUP=true, leaving container running')
    return
  }

  console.log('[globalTeardown] Stopping Grist container...')
  await testContainer.stop()
}

// Type declarations for Vitest provide/inject
declare module 'vitest' {
  export interface ProvidedContext {
    GRIST_API_KEY: string
    GRIST_BASE_URL: string
    GRIST_TEST_RUN_ID: string
  }
}
