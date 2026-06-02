/**
 * Output schemas for MCP tools.
 *
 * Per MCP spec 2025-11-25, outputSchema defines the structure of structuredContent
 * returned by a tool. These schemas enable client-side validation and must exactly
 * match each tool's return value.
 *
 * Only tools whose output benefits from a shared, reused schema live here
 * (grist_get_schema and grist_bulk_update_where define their output schemas inline).
 */

import { z } from 'zod'

/** grist_get_workspaces output */
export const GetWorkspacesOutputSchema = z.object({
  items: z.array(
    z.object({
      id: z.union([z.string(), z.number()]),
      name: z.string(),
      org: z.union([z.string(), z.number()]).optional(),
      orgDomain: z.string().optional(),
      docCount: z.number(),
      docs: z
        .array(z.object({ docId: z.string(), name: z.string() }))
        .optional()
        .describe('documents in this workspace (docId + name)'),
      access: z.string(),
      createdAt: z.iso.datetime().optional(),
      updatedAt: z.iso.datetime().optional()
    })
  ),
  total: z.number(),
  offset: z.number(),
  limit: z.number(),
  hasMore: z.boolean(),
  nextOffset: z.number().nullable(),
  nextSteps: z.array(z.string()).optional().describe('suggested next actions')
})

/** grist_create_document output */
export const CreateDocumentOutputSchema = z.object({
  success: z.literal(true),
  docId: z.string(),
  documentName: z.string(),
  workspaceId: z.number(),
  url: z.string(),
  forkedFrom: z.string().nullable().optional().describe('source doc if copied'),
  message: z.string().optional(),
  nextSteps: z.array(z.string()).optional().describe('suggested next actions')
})
