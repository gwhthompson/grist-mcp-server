import { z } from 'zod'
import { READ_ONLY_ANNOTATIONS, type ToolContext, type ToolDefinition } from '../registry/types.js'
import {
  DetailLevelWorkspaceSchema,
  PaginationSchema,
  ResponseFormatSchema
} from '../schemas/common.js'
import { GetWorkspacesOutputSchema } from '../schemas/output-schemas.js'
import type { WorkspaceInfo } from '../types.js'
import { log } from '../utils/logger.js'
import { definePaginatedTool } from './factory/index.js'
import { nextSteps } from './utils/next-steps.js'

// =============================================================================
// Get Workspaces Tool
//
// The sole discovery tool: returns the workspace hierarchy with each workspace's
// documents (id + name) inlined, so the model can obtain a docId in one call and
// proceed directly to grist_get_schema. (Absorbs the former separate document-listing step.)
// =============================================================================

export const GetWorkspacesSchema = z.strictObject({
  name_contains: z
    .string()
    .optional()
    .describe('Substring match (1-100 chars)')
    .refine((v) => v === undefined || (v.length > 0 && v.length <= 100), {
      error: 'name_contains must be 1-100 characters'
    }),
  detail_level: DetailLevelWorkspaceSchema,
  response_format: ResponseFormatSchema,
  ...PaginationSchema.shape
})

export type GetWorkspacesInput = z.infer<typeof GetWorkspacesSchema>

interface WorkspaceDoc {
  docId: string
  name: string
}

interface FormattedWorkspace {
  id: string | number
  name: string
  org: string | number | undefined
  orgDomain?: string
  docCount: number
  docs: WorkspaceDoc[]
  access: string
  createdAt?: string
  updatedAt?: string
}

function formatWorkspace(ws: WorkspaceInfo, detailLevel: string): FormattedWorkspace {
  const docs: WorkspaceDoc[] = (ws.docs ?? []).map((doc) => ({ docId: doc.id, name: doc.name }))

  const base = {
    id: ws.id,
    name: ws.name,
    org: ws.orgName || ws.org,
    docCount: docs.length,
    docs,
    access: ws.access
  }

  if (detailLevel === 'detailed') {
    return {
      ...base,
      orgDomain: ws.orgDomain,
      createdAt: ws.createdAt,
      updatedAt: ws.updatedAt
    }
  }

  return base
}

export const GET_WORKSPACES_TOOL = definePaginatedTool<
  typeof GetWorkspacesSchema,
  FormattedWorkspace
>({
  name: 'grist_get_workspaces',
  title: 'Get Workspaces',
  description: 'List and search Grist workspaces and their documents to find a docId',
  purpose: 'List workspaces with their documents',
  category: 'discovery',
  inputSchema: GetWorkspacesSchema,
  outputSchema: GetWorkspacesOutputSchema,
  annotations: READ_ONLY_ANNOTATIONS,
  core: true,

  async fetchItems(ctx, params) {
    const maxWorkspaces = 1000

    const orgs = await ctx.client.get<Array<{ id: number; name: string; domain: string }>>('/orgs')

    const allWorkspaces: WorkspaceInfo[] = []
    for (const org of orgs) {
      if (allWorkspaces.length >= maxWorkspaces) {
        log.warn('GetWorkspaces reached max workspaces during fetch', {
          fetched: allWorkspaces.length,
          max: maxWorkspaces
        })
        break
      }

      const workspacesResponse = await ctx.client.get<WorkspaceInfo[]>(`/orgs/${org.id}/workspaces`)

      const wsToAdd = workspacesResponse.slice(0, maxWorkspaces - allWorkspaces.length)
      allWorkspaces.push(...wsToAdd)
    }

    return allWorkspaces.map((ws) => formatWorkspace(ws, params.detail_level))
  },

  filterItems(items, params) {
    if (!params.name_contains) {
      return items
    }

    const searchTerm = params.name_contains.toLowerCase()
    return items.filter((ws) => ws.name.toLowerCase().includes(searchTerm))
  },

  // biome-ignore lint/suspicious/useAwait: Factory type requires async return
  async afterExecute(result, _params, _ctx) {
    const firstDoc = result.items.flatMap((ws) => ws.docs)[0]

    return {
      ...result,
      nextSteps: nextSteps()
        .addIf(
          !!firstDoc,
          `Use grist_get_schema with docId="${firstDoc?.docId}" to inspect "${firstDoc?.name}"`
        )
        .addIf(
          result.items.length > 0 && !firstDoc,
          'No documents yet — use grist_create_document to create one'
        )
        .addPaginationHint(result, 'workspaces')
        .build()
    }
  },

  docs: {
    overview:
      'List workspaces with their documents (docId + name) so you can pick a docId in one call. Use browse mode ({limit: 20}) to see all, or search mode ({name_contains: "Sales"}) to filter. Detail levels: summary (~50 tokens/ws) or detailed (+ timestamps).',
    examples: [
      { desc: 'List all workspaces + docs', input: { limit: 20, detail_level: 'summary' } },
      { desc: 'Search by name', input: { name_contains: 'Sales', limit: 5 } }
    ],
    errors: [
      {
        error: 'No workspaces found matching "X"',
        solution: 'Remove name_contains to see all accessible workspaces'
      }
    ]
  }
})

export function getWorkspaces(context: ToolContext, params: GetWorkspacesInput) {
  return GET_WORKSPACES_TOOL.handler(context, params)
}

// =============================================================================
// Tool Definitions Export
// =============================================================================

export const DISCOVERY_TOOLS: ReadonlyArray<ToolDefinition> = [GET_WORKSPACES_TOOL] as const
