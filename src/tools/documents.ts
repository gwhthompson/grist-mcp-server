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
import { END_PUNCTUATION, RestError, rest } from '../rest.js'

// ─────────────────────────────────────────────────────────────────────────────
// Core — MCP-free; the surface the tests drive
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateDocumentParams {
  name: string
  workspaceId: number
  forkFromDocId?: string
}

/** The report shape — declared as the tool's outputSchema, so it is also the type the core returns. */
export const CreateDocumentOutputSchema = z.object({
  success: z.boolean(),
  docId: z.string().describe('The new document id — what every doc-scoped tool takes.'),
  documentName: z.string(),
  workspaceId: z.number(),
  url: z.string().describe('Where a person can open the document.'),
  forkedFrom: z.string().nullable().describe('The source docId when copied; null for a blank doc.'),
  message: z.string(),
  nextSteps: z.array(z.string())
})

export type CreateDocumentOutput = z.infer<typeof CreateDocumentOutputSchema>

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
    // A status over 500 can be a proxy's, which may have passed the request on; a cause means no usable answer.
    const { message, cause } = error as Error
    if (error instanceof RestError ? error.status > 500 : cause) {
      throw new Error(
        `${message.replace(END_PUNCTUATION, '')}. The document may still have been created: look ` +
          `for "${name}" with grist_get_workspaces before you retry.`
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
// MCP surface — the input schema src/index.ts registers, plus the metadata it
// advertises. The describe() text and validation messages are the audited
// product surface and are preserved verbatim.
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
    .describe('copy from existing doc')
})

export const CREATE_DOCUMENT_TOOL = {
  name: 'grist_create_document',
  title: 'Create Document',
  description:
    'Create a new, empty Grist document in a workspace, or copy an existing one (forkFromDocId) ' +
    'into a workspace — schema, data and pages included. Needs a workspaceId from grist_get_workspaces; ' +
    'returns the new docId and its URL. A blank document is on UTC, so set its time zone in Grist’s Document ' +
    'Settings if its formulas use TODAY() or NOW(). It starts with Grist’s stock empty Table1, which the ' +
    'first grist_apply_spec with an add_table removes, unless somebody has put it to use, or that spec ' +
    'names Table1 or has a set_page or remove_page. Writes a new document and never modifies an existing one.',
  purpose: 'Create a blank document, or copy an existing one',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true
  }
}
