/**
 * Vitest Setup File
 *
 * Runs before each test file to configure the test environment: injects the API
 * key and base URL published by globalSetup via Vitest's provide/inject.
 *
 * The v6 suite lives in tests/v6 and runs under bun (see bunfig.toml preload),
 * so this file — and the vitest config that references it — is the residue of
 * the legacy harness.
 */

import { inject } from 'vitest'

// Inject values provided by globalSetup
const apiKey = inject('GRIST_API_KEY')
const baseUrl = inject('GRIST_BASE_URL')
const runId = inject('GRIST_TEST_RUN_ID')

// Set environment variables for tests
if (apiKey) {
  process.env.GRIST_API_KEY = apiKey
}
if (baseUrl) {
  process.env.GRIST_URL = baseUrl
}
// Per-run id used by uniqueResourceName to tag test-created resources, so the
// teardown leak detector can attribute a surviving workspace to this run.
if (runId) {
  process.env.GRIST_TEST_RUN_ID = runId
}

// Global error handler for unhandled promises
// Suppressed during tests - Vitest handles promise rejections
process.on('unhandledRejection', () => {
  // Vitest will report unhandled rejections as test failures
})
