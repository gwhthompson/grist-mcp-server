/**
 * Tool definitions aggregator (v4.0).
 *
 * v4.0 ships 4 MCP tools (down from 13 in v3.x). The other 9 tools' composition
 * logic moves into `grist-mcp-client` (npm) which agents use directly.
 *
 * Surviving tools:
 * - `grist_get_workspaces`   pre-doc discovery (absorbs former get_documents nesting)
 * - `grist_create_document`  bootstrap
 * - `grist_get_schema`       THE emit primitive (returns .d.ts + usercodePy + userActionReference)
 * - `grist_bulk_update_where` server-side composition (SELECT → BulkUpdateRecord)
 *
 * Plan: /Users/george/.claude/plans/continue-project-v3-plan-md-jaunty-scott.md
 */

import type { z } from 'zod'
import { BULK_UPDATE_WHERE_TOOL } from '../tools/bulk-update-where.js'
import { DISCOVERY_TOOLS } from '../tools/discovery.js'
import { DOCUMENT_TOOLS } from '../tools/documents.js'
import { GET_SCHEMA_TOOL } from '../tools/get-schema.js'
import type {
  ToolAnnotations,
  ToolCategory,
  ToolContext,
  ToolDefinition,
  ToolHandler
} from './types.js'

// Re-export types for consumers
export type { ToolAnnotations, ToolCategory, ToolContext, ToolDefinition, ToolHandler }
export {
  DESTRUCTIVE_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
  WRITE_IDEMPOTENT_ANNOTATIONS,
  WRITE_SAFE_ANNOTATIONS
} from './types.js'

/**
 * All MCP tools (v4.0: 4 tools).
 *
 * Single source of truth for tool registration.
 */
export const ALL_TOOLS: ReadonlyArray<ToolDefinition> = [
  ...DISCOVERY_TOOLS,
  GET_SCHEMA_TOOL,
  BULK_UPDATE_WHERE_TOOL,
  ...DOCUMENT_TOOLS
] as const

/**
 * Core tools for progressive disclosure. In v4.0 every tool is "core" — the
 * surface is already minimal, no granular fallback layer.
 */
export const CORE_TOOLS: ReadonlyArray<ToolDefinition> = ALL_TOOLS

/**
 * Tools organized by category for structured access.
 */
export const TOOLS_BY_CATEGORY: Readonly<
  Partial<Record<ToolCategory, ReadonlyArray<ToolDefinition>>>
> = {
  discovery: DISCOVERY_TOOLS,
  documents: DOCUMENT_TOOLS
} as const

/**
 * Tools indexed by name for fast lookup.
 */
export const TOOLS_BY_NAME: Readonly<Record<string, ToolDefinition>> = ALL_TOOLS.reduce(
  (acc, tool) => {
    acc[tool.name] = tool
    return acc
  },
  {} as Record<string, ToolDefinition>
)

/**
 * All tool names as a union type.
 */
export type ToolName = (typeof ALL_TOOLS)[number]['name']

/**
 * Extract input type for a specific tool.
 */
export type ToolInputType<T extends ToolName> =
  Extract<(typeof ALL_TOOLS)[number], { name: T }> extends {
    inputSchema: infer S extends z.ZodTypeAny
  }
    ? z.infer<S>
    : never

/**
 * Extract handler type for a specific tool.
 */
export type ToolHandlerType<T extends ToolName> = Extract<
  (typeof ALL_TOOLS)[number],
  { name: T }
>['handler']

// Note: TOOL_NAMES for schema validation is auto-generated at build time
// in src/schemas/tool-names.generated.ts.
