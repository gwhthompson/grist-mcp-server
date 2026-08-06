/**
 * grist_create_document — the other half of the REST residue.
 *
 * Doc creation is a home-API operation, so like grist_get_workspaces it has no
 * WebSocket lane. One POST either way (both probed on 1.7.14, both answering
 * with a bare JSON string docId):
 *
 *   POST /workspaces/:id/docs   {name}                                → new empty doc
 *   POST /docs/:id/copy         {workspaceId, documentName, ...}      → full copy
 *
 * The copy lane is deliberately NOT the WebSocket `fork()` that validate.ts
 * uses: a fork belongs to no workspace (HomeDBManager.ts:2762-2775) and is GC'd
 * after 30 days, which is right for a throwaway validation target and wrong for
 * a document the user asked to keep.
 */

import { z } from 'zod'
import type { GristEnv } from '../env.js'
import { type ToolDefinition, WRITE_SAFE_ANNOTATIONS } from '../registry/types.js'
import { RestError, rest } from '../rest.js'
import { defineStandardTool } from './factory/index.js'

// ─────────────────────────────────────────────────────────────────────────────
// Core — MCP-free; the surface the tests drive
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateDocumentParams {
  name: string
  workspaceId: number
  forkFromDocId?: string
}

export interface CreateDocumentOutput {
  success: boolean
  docId: string
  documentName: string
  workspaceId: number
  url: string
  forkedFrom: string | null
  message: string
  nextSteps: string[]
}

export async function createDocument(
  env: GristEnv,
  params: CreateDocumentParams
): Promise<CreateDocumentOutput> {
  const { name, workspaceId, forkFromDocId } = params

  let docId: string
  try {
    docId = forkFromDocId
      ? await rest<string>(env, 'POST', `/docs/${forkFromDocId}/copy`, {
          workspaceId,
          documentName: name,
          asTemplate: false
        })
      : await rest<string>(env, 'POST', `/workspaces/${workspaceId}/docs`, { name })
  } catch (error) {
    // Both lanes answer 404 for a bad id; only the body says which id was bad.
    if (error instanceof RestError && error.status === 404) {
      throw new Error(
        error.body.includes('document not found')
          ? `Source document "${forkFromDocId}" not found. Call grist_get_workspaces — it lists every workspace's docs — to find a valid forkFromDocId.`
          : `Workspace ${workspaceId} not found. Call grist_get_workspaces to list the workspaces you can create documents in.`
      )
    }
    throw error
  }

  const url = `${env.baseUrl}/doc/${docId}`

  return {
    success: true,
    docId,
    documentName: name,
    workspaceId,
    url,
    forkedFrom: forkFromDocId ?? null,
    message: forkFromDocId
      ? `Successfully forked document "${name}" from ${forkFromDocId}`
      : `Successfully created new document "${name}"`,
    nextSteps: [
      `Use grist_get_schema with docId="${docId}" to inspect its structure`,
      `Access document at: ${url}`
    ]
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool definition — a thin adapter over createDocument. Schemas live here so
// the tool carries no dependency on the v5 schema layer (deleted at step 8);
// the describe() text and validation messages are the audited product surface
// and are preserved verbatim.
// ─────────────────────────────────────────────────────────────────────────────

const DOC_ID_RE = /^[1-9A-HJ-NP-Za-km-z]{22}$/

export const CreateDocumentSchema = z.strictObject({
  name: z
    .string()
    .describe('Document name (1-200 characters)')
    .refine((v) => v.length > 0 && v.length <= 200, {
      error: 'Document name must be 1-200 characters'
    }),
  workspaceId: z.coerce
    .number()
    .int()
    .describe('Positive workspace ID')
    .refine((n) => n > 0, { error: 'workspaceId must be positive' }),
  forkFromDocId: z
    .string()
    .describe('Grist document ID: 22-char Base58 (excludes 0/O/I/l)')
    .refine((v) => DOC_ID_RE.test(v), {
      error: 'Document ID must be 22 Base58 characters (excludes 0OIl)'
    })
    .optional()
    .describe('copy from existing doc'),
  response_format: z
    .enum(['json', 'markdown', 'concise'])
    .default('json')
    .describe('json: programmatic. markdown: display. concise: IDs only')
})

const CreateDocumentOutputSchema = z.object({
  success: z.literal(true),
  docId: z.string(),
  documentName: z.string(),
  workspaceId: z.number(),
  url: z.string(),
  forkedFrom: z.string().nullable().describe('source doc if copied'),
  message: z.string(),
  nextSteps: z.array(z.string()).describe('suggested next actions')
})

export const CREATE_DOCUMENT_TOOL = defineStandardTool<
  typeof CreateDocumentSchema,
  CreateDocumentOutput
>({
  name: 'grist_create_document',
  title: 'Create Document',
  description: 'Create a new Grist document or fork (copy) an existing one',
  purpose: 'Create new Grist documents or copy existing ones',
  category: 'documents',
  inputSchema: CreateDocumentSchema,
  outputSchema: CreateDocumentOutputSchema,
  annotations: WRITE_SAFE_ANNOTATIONS,

  execute(ctx, params): Promise<CreateDocumentOutput> {
    return createDocument(
      { baseUrl: ctx.client.getBaseUrl(), apiKey: ctx.client.getApiKey() },
      params
    )
  },

  docs: {
    overview:
      'Creates a new Grist document in a workspace. Optionally fork an existing document ' +
      'to copy its structure and data. Returns the new document ID and URL.',
    examples: [
      {
        desc: 'Create empty document',
        input: { name: 'Customer CRM', workspaceId: 123 }
      },
      {
        desc: 'Fork existing document',
        input: { name: 'Copy of CRM', workspaceId: 123, forkFromDocId: 'qBbArddFDSrKd2jpv3uZTj' }
      }
    ],
    errors: [
      { error: 'Workspace not found', solution: 'Use grist_get_workspaces to find valid IDs' },
      { error: 'Permission denied', solution: 'Verify write access to the workspace' },
      { error: 'Document not found (fork)', solution: 'Verify forkFromDocId exists' }
    ]
  }
})

export const DOCUMENT_TOOLS: ReadonlyArray<ToolDefinition> = [CREATE_DOCUMENT_TOOL] as const
