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

import { APPLY_SPEC_TOOL } from '../tools/apply-spec.js'
import { DISCOVERY_TOOLS } from '../tools/discovery.js'
import { DOCUMENT_TOOLS } from '../tools/documents.js'
import { GET_SCHEMA_TOOL } from '../tools/get-schema.js'
import { QUERY_TOOL } from '../tools/query.js'
import type { ToolDefinition } from './types.js'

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
