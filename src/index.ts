#!/usr/bin/env node

/**
 * MCP stdio entrypoint — the v6 bootstrap: five tools served straight from
 * their MCP-free cores. No registry, no factory, no client object; each handler
 * re-parses with the tool's own strict schema (defaults applied) and calls the
 * core with the env. Every response is the core's JSON report — there is no
 * formatter and no `response_format`.
 *
 * Tool metadata (name/title/description/annotations) and the input schema both
 * come from the tool file itself, so the five files below are the whole server.
 */

import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import type { z } from 'zod'
import packageJson from '../package.json' with { type: 'json' }
import { getEnv } from './env.js'
import { APPLY_SPEC_TOOL, ApplySpecSchema, runApplySpec } from './tools/apply-spec.js'
import { GET_WORKSPACES_TOOL, GetWorkspacesSchema, getWorkspaces } from './tools/discovery.js'
import { CREATE_DOCUMENT_TOOL, CreateDocumentSchema, createDocument } from './tools/documents.js'
import { GET_SCHEMA_TOOL, GetSchemaSchema, getSchema } from './tools/get-schema.js'
import { QUERY_TOOL, QuerySchema, runQuery } from './tools/query.js'

interface ToolMeta {
  name: string
  title?: string
  description: string
  annotations?: ToolAnnotations
}

export function createServer(): McpServer {
  const server = new McpServer({ name: 'grist-mcp-server', version: packageJson.version })

  const register = (
    meta: ToolMeta,
    schema: z.ZodObject<z.ZodRawShape>,
    run: (raw: unknown) => Promise<unknown>
  ): void => {
    server.registerTool(
      meta.name,
      {
        ...(meta.title ? { title: meta.title } : {}),
        description: meta.description,
        ...(meta.annotations ? { annotations: meta.annotations } : {}),
        inputSchema: schema.shape
      },
      async (raw: unknown) => {
        try {
          const report = await run(raw)
          // Per the SDK docs' pattern for JSON-returning tools: the report as
          // structuredContent for typed clients, with the same JSON as text for
          // backwards compatibility. (outputSchema is deliberately not declared —
          // the SDK would then re-validate every response against a schema the
          // test suites already pin.)
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(report, null, 2) }],
            structuredContent: report as Record<string, unknown>
          }
        } catch (err) {
          return {
            content: [
              { type: 'text' as const, text: `${meta.name} failed: ${(err as Error).message}` }
            ],
            isError: true
          }
        }
      }
    )
  }

  register(GET_WORKSPACES_TOOL, GetWorkspacesSchema, (raw) =>
    getWorkspaces(getEnv(), GetWorkspacesSchema.parse(raw))
  )
  register(CREATE_DOCUMENT_TOOL, CreateDocumentSchema, (raw) =>
    createDocument(getEnv(), CreateDocumentSchema.parse(raw))
  )
  register(GET_SCHEMA_TOOL, GetSchemaSchema, (raw) =>
    getSchema(getEnv(), GetSchemaSchema.parse(raw))
  )
  register(QUERY_TOOL, QuerySchema, (raw) => runQuery(getEnv(), QuerySchema.parse(raw)))
  register(APPLY_SPEC_TOOL, ApplySpecSchema, (raw) =>
    runApplySpec(getEnv(), ApplySpecSchema.parse(raw))
  )

  return server
}

async function main(): Promise<void> {
  // Env compatibility: GRIST_URL is canonical; v5's GRIST_BASE_URL still works,
  // and with neither set the server talks to hosted Grist, as v5 did.
  process.env.GRIST_URL ??= process.env.GRIST_BASE_URL ?? 'https://docs.getgrist.com'
  getEnv() // fail fast (missing GRIST_API_KEY) before the transport opens
  await createServer().connect(new StdioServerTransport())
  console.error(`grist-mcp-server ${packageJson.version} on stdio (${process.env.GRIST_URL})`)
}

// The test suite imports createServer; only a direct launch starts the transport.
// argv[1] must go through pathToFileURL (percent-encoding, e.g. spaces) and
// realpath (npm .bin symlinks — Node realpaths the ESM main module, so a naive
// string compare never matches and the published bin silently exits 0).
function isDirectLaunch(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  if (import.meta.url === pathToFileURL(entry).href) return true
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch {
    return false
  }
}

if (isDirectLaunch()) {
  main().catch((err: Error) => {
    console.error(`grist-mcp-server failed to start: ${err.message}`)
    process.exit(1)
  })
}
