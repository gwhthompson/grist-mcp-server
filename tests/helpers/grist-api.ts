/**
 * Grist API Test Helpers
 *
 * Higher-level helpers for common Grist API operations in tests
 */

import { threadId } from 'node:worker_threads'
import type { ToolContext } from '../../src/registry/types.js'
import type { CellValue } from '../../src/schemas/api-responses.js'
import type { GristClient } from '../../src/services/grist-client.js'
import type { DocId, TableId, WorkspaceId } from '../../src/types/advanced.js'

// =============================================================================
// Unique Resource Naming
// =============================================================================

/**
 * Counter for generating unique resource names within a worker thread.
 * Combined with threadId and timestamp, ensures uniqueness even under parallel execution.
 */
let resourceCounter = 0

/**
 * Generate a unique resource name for test isolation.
 *
 * Combines:
 * - Per-run id (GRIST_TEST_RUN_ID, set from globalSetup) — lets the teardown
 *   leak detector attribute a surviving resource to this run; absent for unit tests
 * - Worker thread ID (isolation across parallel workers)
 * - Timestamp (isolation across time)
 * - Counter (isolation within same millisecond)
 *
 * @example
 * uniqueResourceName('Workspace') // => "Workspace_run1a2b_w3_1702745123456_1"
 */
function uniqueResourceName(prefix: string): string {
  const workerId = threadId ?? 0
  const runId = process.env.GRIST_TEST_RUN_ID
  const runTag = runId ? `${runId}_` : ''
  return `${prefix}_${runTag}w${workerId}_${Date.now()}_${++resourceCounter}`
}

// =============================================================================
// Test Context Types
// =============================================================================

export interface TestContext {
  client: GristClient
  toolContext: ToolContext
  orgId?: number
  workspaceId?: WorkspaceId
  docId?: DocId
  tableId?: TableId
}

/**
 * Get the first available organization
 * In Docker with GRIST_SINGLE_ORG=example, we must use the "example" org (id=3)
 */
export async function getFirstOrg(client: GristClient): Promise<number> {
  const orgs = await client.get<Array<{ id: number; domain: string }>>('/orgs')
  if (!orgs || orgs.length === 0) {
    throw new Error('No organizations found')
  }

  // In Docker setup with GRIST_SINGLE_ORG=example, documents must be created in the "example" org
  const exampleOrg = orgs.find((org) => org.domain === 'example')
  if (exampleOrg) {
    return exampleOrg.id
  }

  // Fallback to first org if "example" not found
  return orgs[0].id
}

/**
 * Create a test workspace with a unique name for isolation.
 */
export async function createTestWorkspace(
  client: GristClient,
  orgId: number,
  name?: string
): Promise<WorkspaceId> {
  const workspaceName = name ?? uniqueResourceName('TestWorkspace')
  const workspaceId = await client.post<number>(`/orgs/${orgId}/workspaces`, {
    name: workspaceName
  })
  return workspaceId as WorkspaceId
}

/**
 * Create a test document with a unique name for isolation.
 */
export async function createTestDocument(
  client: GristClient,
  workspaceId: WorkspaceId,
  name?: string
): Promise<DocId> {
  const docName = name ?? uniqueResourceName('TestDoc')
  const docId = await client.post<string>(`/workspaces/${workspaceId}/docs`, {
    name: docName
  })
  return docId as DocId
}

/**
 * Create a test table with a unique name for isolation.
 */
export async function createTestTable(
  client: GristClient,
  docId: DocId,
  tableId?: string,
  columns: Array<{ id: string; fields?: Record<string, unknown> }> = [
    { id: 'name', fields: { type: 'Text', label: 'Name' } },
    { id: 'value', fields: { type: 'Numeric', label: 'Value' } }
  ]
): Promise<TableId> {
  const tableName = tableId ?? uniqueResourceName('TestTable')
  await client.post(`/docs/${docId}/tables`, {
    tables: [{ id: tableName, columns }]
  })
  return tableName as TableId
}

/**
 * Add test records to a table via the REST records endpoint.
 * Returns the created record IDs.
 */
export async function addTestRecords(
  client: GristClient,
  docId: DocId,
  tableId: TableId,
  records: Array<{ fields: Record<string, CellValue> }>
): Promise<number[]> {
  const response = await client.post<{ records: Array<{ id: number }> }>(
    `/docs/${docId}/tables/${tableId}/records`,
    { records }
  )
  return (response.records ?? []).map((r) => r.id)
}

/**
 * Delete a document (cleanup)
 */
export async function deleteDocument(client: GristClient, docId: DocId): Promise<void> {
  try {
    await client.delete(`/docs/${docId}`)
  } catch (error: unknown) {
    // Ignore 404 errors (already deleted)
    const err = error as { message?: string }
    if (!err.message?.includes('404')) {
      throw error
    }
  }
}

/**
 * Delete a workspace (cleanup)
 */
export async function deleteWorkspace(
  client: GristClient,
  workspaceId: WorkspaceId
): Promise<void> {
  try {
    await client.delete(`/workspaces/${workspaceId}`)
  } catch (error: unknown) {
    // Ignore 404 errors (already deleted)
    const err = error as { message?: string }
    if (!err.message?.includes('404')) {
      throw error
    }
  }
}

/**
 * Cleanup test context (delete all created resources).
 * Verifies deletion to catch silent cleanup failures.
 */
export async function cleanupTestContext(context: Partial<TestContext>): Promise<void> {
  // Check for SKIP_CLEANUP environment variable
  if (process.env.SKIP_CLEANUP === 'true' || process.env.NO_CLEANUP === 'true') {
    console.log('⚠️  Cleanup skipped (SKIP_CLEANUP=true)')
    console.log(`   Workspace ID: ${context.workspaceId}`)
    console.log(`   Document ID: ${context.docId}`)
    console.log(`   Inspect at: http://localhost:8989`)
    return
  }

  // Delete document first
  if (context.docId && context.client) {
    await deleteDocument(context.client, context.docId)

    // Verify document was actually deleted
    try {
      await context.client.get(`/docs/${context.docId}`)
      // If we get here, the document still exists
      console.warn(`⚠️ Cleanup verification failed: Document ${context.docId} still exists`)
    } catch {
      // Expected: 404 means document was deleted successfully
    }
  }

  // Delete workspace
  if (context.workspaceId && context.client) {
    await deleteWorkspace(context.client, context.workspaceId)

    // Verify workspace was actually deleted
    try {
      await context.client.get(`/workspaces/${context.workspaceId}`)
      // If we get here, the workspace still exists
      console.warn(`⚠️ Cleanup verification failed: Workspace ${context.workspaceId} still exists`)
    } catch {
      // Expected: 404 means workspace was deleted successfully
    }
  }
}

/**
 * Get all records from a table
 *
 * Convenience wrapper for direct API access in tests.
 *
 * @example
 * ```typescript
 * const records = await getTableRecords(client, docId, 'Users')
 * expect(records).toHaveLength(3)
 * ```
 */
export async function getTableRecords(
  client: GristClient,
  docId: DocId,
  tableId: TableId
): Promise<Array<{ id: number; fields: Record<string, unknown> }>> {
  const response = await client.get<{
    records: Array<{ id: number; fields: Record<string, unknown> }>
  }>(`/docs/${docId}/tables/${tableId}/records`)
  return response.records || []
}
