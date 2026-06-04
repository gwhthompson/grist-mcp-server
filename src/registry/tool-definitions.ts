/**
 * Tool definitions aggregator.
 *
 * A small, typed MCP surface: discovery + schema + a typed read + a declarative
 * validated write + a composed write + document bootstrap.
 *
 * Tools:
 * - `grist_get_workspaces`    pre-doc discovery (surfaces docs[] per workspace)
 * - `grist_create_document`   bootstrap
 * - `grist_get_schema`        typed Python + .pyi stub view for grounding
 * - `grist_query`             typed filter/select/sort/paginate read
 * - `grist_apply_spec`        declarative apply / fork-validate / undo (incl. conditional update_where/delete_where)
 */

import type { z } from 'zod'
import { APPLY_SPEC_TOOL } from '../tools/apply-spec.js'
import { DISCOVERY_TOOLS } from '../tools/discovery.js'
import { DOCUMENT_TOOLS } from '../tools/documents.js'
import { GET_SCHEMA_TOOL } from '../tools/get-schema.js'
import { QUERY_TOOL } from '../tools/query.js'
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
 * All MCP tools (5 tools).
 *
 * Single source of truth for tool registration.
 */
export const ALL_TOOLS: ReadonlyArray<ToolDefinition> = [
  ...DISCOVERY_TOOLS,
  GET_SCHEMA_TOOL,
  QUERY_TOOL,
  APPLY_SPEC_TOOL,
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
