/**
 * Live create-document tests (step 7a) — src/tools/documents.ts against Docker
 * Grist 1.7.14. Ports the v5 integration anchor onto the direct lane, driving
 * `createDocument(env, params)` instead of the dead MCP harness.
 *
 * Two additions the anchor could not make through `callTool`: the copy lane is
 * checked to have actually carried the source data across (the anchor only
 * compared docIds), and the two 404s now assert their message text, because the
 * whole point of catching them is that the model is told which id was bad and
 * which tool finds a good one.
 *
 * Response-format assertions are deliberately not ported: they tested the v5
 * formatter layer, which the core does not go through and which dies at step 8.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { CreateDocumentSchema, createDocument } from '../src/tools/documents.js'
import {
  addRecords,
  createTable,
  createTestWorkspace,
  deleteWorkspace,
  records,
  textColumns,
  uniqueName
} from './helpers.js'
import { ensureGrist } from './preload.js'

/** Valid Base58 shape, no such document. */
const ABSENT_DOC_ID = 'abcdefghij1234567890ab'
const ABSENT_WORKSPACE_ID = 999999

let env: GristEnv
let workspaceId: number
let sourceDocId: string

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  workspaceId = await createTestWorkspace(env, 'WsDocs')

  // A source document with content, so the copy lane has something to prove.
  const source = await createDocument(env, { name: uniqueName('SrcDoc'), workspaceId })
  sourceDocId = source.docId
  await createTable(env, sourceDocId, 'Widgets', textColumns('Name', 'Colour'))
  await addRecords(env, sourceDocId, 'Widgets', [
    { Name: 'Sprocket', Colour: 'red' },
    { Name: 'Flange', Colour: 'blue' }
  ])
}, 120_000)

afterAll(async () => {
  // Cascade delete: a non-empty workspace delete removes its docs (probed on
  // 1.7.14), so every doc these tests create goes with it. One round trip, but
  // it removes ~10 documents, which outruns the 5s default hook timeout on a
  // loaded CI runner.
  await deleteWorkspace(env, workspaceId)
}, 60_000)

describe('success cases', () => {
  test('creates blank document with name and workspace', async () => {
    const name = uniqueName('TestDoc')
    const result = await createDocument(env, { name, workspaceId })

    expect(result.success).toBe(true)
    expect(result.docId).toBeDefined()
    expect(result.docId).toMatch(/^[1-9A-HJ-NP-Za-km-z]{22}$/)
    expect(result.documentName).toBe(name)
    expect(result.workspaceId).toBe(workspaceId)
    expect(result.forkedFrom).toBeNull()
    expect(result.message).toBe(`Successfully created new document "${name}"`)
  }, 30_000)

  test('returns document URL in response', async () => {
    const result = await createDocument(env, { name: uniqueName('UrlDoc'), workspaceId })

    expect(result.url).toBeDefined()
    expect(result.url).toContain(result.docId)
    expect(result.url).toBe(`${env.baseUrl}/doc/${result.docId}`)
  }, 30_000)

  test('the new document is real and empty', async () => {
    const result = await createDocument(env, { name: uniqueName('EmptyDoc'), workspaceId })

    // Grist seeds every new doc with Table1; it has no rows.
    expect(await records(env, result.docId, 'Table1')).toEqual([])
  }, 30_000)

  test('suggests inspecting the new document next', async () => {
    const result = await createDocument(env, { name: uniqueName('HintDoc'), workspaceId })

    expect(result.nextSteps).toEqual([
      `Use grist_get_schema with docId="${result.docId}" to inspect its structure`,
      `Access document at: ${result.url}`
    ])
  }, 30_000)
})

describe('fork document', () => {
  test('creates copy from existing document', async () => {
    const name = uniqueName('ForkedDoc')
    const result = await createDocument(env, { name, workspaceId, forkFromDocId: sourceDocId })

    expect(result.success).toBe(true)
    expect(result.docId).toBeDefined()
    expect(result.docId).not.toBe(sourceDocId)
    expect(result.forkedFrom).toBe(sourceDocId)
    expect(result.message).toBe(`Successfully forked document "${name}" from ${sourceDocId}`)
  }, 60_000)

  test('the copy carries the source schema and data', async () => {
    const result = await createDocument(env, {
      name: uniqueName('CopyDoc'),
      workspaceId,
      forkFromDocId: sourceDocId
    })

    const copied = await records(env, result.docId, 'Widgets')
    expect(copied.map((r) => r.fields.Name)).toEqual(['Sprocket', 'Flange'])
    expect(copied.map((r) => r.fields.Colour)).toEqual(['red', 'blue'])
  }, 60_000)

  test('the copy is independent of its source', async () => {
    const result = await createDocument(env, {
      name: uniqueName('IndepDoc'),
      workspaceId,
      forkFromDocId: sourceDocId
    })
    await addRecords(env, result.docId, 'Widgets', [{ Name: 'Grommet', Colour: 'green' }])

    expect(await records(env, result.docId, 'Widgets')).toHaveLength(3)
    expect(await records(env, sourceDocId, 'Widgets')).toHaveLength(2)
  }, 60_000)

  test('returns an actionable error for non-existent source document', async () => {
    const attempt = createDocument(env, {
      name: uniqueName('ForkFail'),
      workspaceId,
      forkFromDocId: ABSENT_DOC_ID
    })

    await expect(attempt).rejects.toThrow(
      `Source document "${ABSENT_DOC_ID}" not found. Call grist_get_workspaces — it lists every workspace's docs — to find a valid forkFromDocId.`
    )
  }, 30_000)
})

describe('error cases', () => {
  test('returns an actionable error for non-existent workspace', async () => {
    const attempt = createDocument(env, {
      name: uniqueName('FailDoc'),
      workspaceId: ABSENT_WORKSPACE_ID
    })

    await expect(attempt).rejects.toThrow(
      `Workspace ${ABSENT_WORKSPACE_ID} not found. Call grist_get_workspaces to list the workspaces you can create documents in.`
    )
  }, 30_000)

  test('a bad workspace on the copy lane names the workspace, not the source doc', async () => {
    const attempt = createDocument(env, {
      name: uniqueName('CopyFail'),
      workspaceId: ABSENT_WORKSPACE_ID,
      forkFromDocId: sourceDocId
    })

    await expect(attempt).rejects.toThrow(`Workspace ${ABSENT_WORKSPACE_ID} not found.`)
  }, 30_000)
})

// The MCP harness is gone, so input rejection is asserted on the audited schema
// itself — the same contract the v5 anchor drove through callTool.
describe('schema validation', () => {
  test('rejects missing required name', () => {
    expect(CreateDocumentSchema.safeParse({ workspaceId: 1 }).success).toBe(false)
  })

  test('rejects missing required workspaceId', () => {
    expect(CreateDocumentSchema.safeParse({ name: 'Test Doc' }).success).toBe(false)
  })

  test('rejects empty name', () => {
    expect(CreateDocumentSchema.safeParse({ name: '', workspaceId: 1 }).success).toBe(false)
  })

  test('rejects name exceeding max length', () => {
    expect(CreateDocumentSchema.safeParse({ name: 'x'.repeat(201), workspaceId: 1 }).success).toBe(
      false
    )
  })

  test('rejects a non-positive workspaceId', () => {
    expect(CreateDocumentSchema.safeParse({ name: 'Test Doc', workspaceId: 0 }).success).toBe(false)
  })

  test('rejects the retired response_format field', () => {
    expect(
      CreateDocumentSchema.safeParse({
        name: 'Test Doc',
        workspaceId: 1,
        response_format: 'json'
      }).success
    ).toBe(false)
  })

  test('rejects invalid forkFromDocId format', () => {
    expect(
      CreateDocumentSchema.safeParse({
        name: 'Test Doc',
        workspaceId: 1,
        forkFromDocId: 'invalid!'
      }).success
    ).toBe(false)
  })

  test('rejects forkFromDocId with forbidden characters (0OIl)', () => {
    expect(
      CreateDocumentSchema.safeParse({
        name: 'Test Doc',
        workspaceId: 1,
        forkFromDocId: '0OIl567890123456789012'
      }).success
    ).toBe(false)
  })

  test('rejects forkFromDocId with wrong length', () => {
    expect(
      CreateDocumentSchema.safeParse({ name: 'Test Doc', workspaceId: 1, forkFromDocId: 'short' })
        .success
    ).toBe(false)
  })

  test('coerces a string workspaceId', () => {
    const parsed = CreateDocumentSchema.safeParse({ name: 'Test Doc', workspaceId: '42' })

    expect(parsed.success).toBe(true)
    expect(parsed.data).toEqual({ name: 'Test Doc', workspaceId: 42 })
  })
})
