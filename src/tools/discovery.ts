/**
 * grist_get_workspaces — pre-doc discovery, and the first half of the REST
 * residue.
 *
 * There is no WebSocket lane for this: hosted grist-core registers only
 * `openDoc` on the Comm socket (FlexServer.ts:1611-1613), so every home-API
 * question is irreducibly REST. Two hops: GET /orgs, then
 * GET /orgs/:id/workspaces per org. The second response already carries each
 * workspace's `docs[]`, so a docId costs one tool call and the former separate
 * document-listing step is absorbed here.
 *
 * The workspace payload has no `org`/`orgName` of its own (probed on 1.7.14 —
 * it carries only `orgDomain`), so the org name is threaded down from the
 * /orgs row that produced it.
 */

import { z } from 'zod'
import type { GristEnv } from '../env.js'
import { rest } from '../rest.js'

// ─────────────────────────────────────────────────────────────────────────────
// Wire shapes — the fields of the home API this tool reads (v1.7.14)
// ─────────────────────────────────────────────────────────────────────────────

interface OrgRow {
  id: number
  name: string
}

interface WorkspaceRow {
  id: number
  name: string
  access: string
  orgDomain?: string
  docs?: Array<{ id: string; name: string }>
  createdAt?: string
  updatedAt?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// Core — MCP-free; the surface the tests drive
// ─────────────────────────────────────────────────────────────────────────────

export interface WorkspaceDoc {
  docId: string
  name: string
}

export interface WorkspaceSummary {
  id: number
  name: string
  org: string
  docCount: number
  docs: WorkspaceDoc[]
  access: string
  /** detail_level 'detailed' only. */
  orgDomain?: string
  createdAt?: string
  updatedAt?: string
}

export interface GetWorkspacesParams {
  name_contains?: string
  detail_level?: 'summary' | 'detailed'
  offset?: number
  limit?: number
}

export interface GetWorkspacesOutput {
  items: WorkspaceSummary[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
  nextOffset: number | null
  nextSteps?: string[]
}

const DEFAULT_LIMIT = 100

export async function getWorkspaces(
  env: GristEnv,
  params: GetWorkspacesParams = {}
): Promise<GetWorkspacesOutput> {
  const detailed = params.detail_level === 'detailed'
  const orgs = await rest<OrgRow[]>(env, 'GET', '/orgs')

  const perOrg = await Promise.all(
    orgs.map(async (org) => {
      const workspaces = await rest<WorkspaceRow[]>(env, 'GET', `/orgs/${org.id}/workspaces`)
      return workspaces.map((ws): WorkspaceSummary => {
        const docs = (ws.docs ?? []).map((doc) => ({ docId: doc.id, name: doc.name }))
        return {
          id: ws.id,
          name: ws.name,
          org: org.name,
          docCount: docs.length,
          docs,
          access: ws.access,
          ...(detailed
            ? { orgDomain: ws.orgDomain, createdAt: ws.createdAt, updatedAt: ws.updatedAt }
            : {})
        }
      })
    })
  )

  const search = params.name_contains?.toLowerCase()
  const matched = search
    ? perOrg.flat().filter((ws) => ws.name.toLowerCase().includes(search))
    : perOrg.flat()

  const offset = params.offset ?? 0
  const limit = params.limit ?? DEFAULT_LIMIT
  const items = matched.slice(offset, offset + limit)
  const hasMore = offset + limit < matched.length
  const nextOffset = hasMore ? offset + limit : null

  const firstDoc = items.flatMap((ws) => ws.docs)[0]
  const nextSteps: string[] = []
  if (firstDoc) {
    nextSteps.push(
      `Use grist_get_schema with docId="${firstDoc.docId}" to inspect "${firstDoc.name}"`
    )
  } else if (items.length > 0) {
    nextSteps.push('No documents yet — use grist_create_document to create one')
  }
  if (nextOffset !== null) nextSteps.push(`Use offset=${nextOffset} to get more workspaces`)

  return {
    items,
    total: matched.length,
    offset,
    limit,
    hasMore,
    nextOffset,
    ...(nextSteps.length > 0 ? { nextSteps } : {})
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP surface — the input schema src/index.ts registers, plus the metadata it
// advertises. The describe() text and validation messages are the audited
// product surface and are preserved verbatim.
// ─────────────────────────────────────────────────────────────────────────────

export const GetWorkspacesSchema = z.strictObject({
  name_contains: z
    .string()
    .optional()
    .describe('Substring match (1-100 chars)')
    .refine((v) => v === undefined || (v.length > 0 && v.length <= 100), {
      error: 'name_contains must be 1-100 characters'
    }),
  detail_level: z
    .enum(['summary', 'detailed'])
    .default('summary')
    .describe('summary: basic. detailed: +permissions, timestamps'),
  offset: z
    .number()
    .int()
    .default(0)
    .describe('Pagination offset; must be >= 0')
    .refine((n) => n >= 0, { error: 'offset must be >= 0' }),
  limit: z
    .number()
    .int()
    .default(DEFAULT_LIMIT)
    .describe('Page size; must be between 1 and 1000')
    .refine((n) => n >= 1 && n <= 1000, { error: 'limit must be between 1 and 1000' })
})

export const GET_WORKSPACES_TOOL = {
  name: 'grist_get_workspaces',
  title: 'Get Workspaces',
  description: 'List and search Grist workspaces and their documents to find a docId',
  purpose: 'List workspaces with their documents',
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true
  }
}
