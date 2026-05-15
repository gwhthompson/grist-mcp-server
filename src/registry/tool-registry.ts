import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { z } from 'zod'
import { log } from '../utils/logger.js'
import { getEnv } from '../utils/runtime.js'
import type { ToolContext, ToolDefinition } from './tool-definitions.js'

interface McpToolOptions {
  readonly title: string
  readonly description: string
  readonly inputSchema: z.ZodRawShape
  readonly outputSchema?: z.ZodTypeAny
  readonly annotations?: {
    readonly readOnlyHint?: boolean
    readonly destructiveHint?: boolean
    readonly idempotentHint?: boolean
    readonly openWorldHint?: boolean
  }
}

export interface ToolRegistrationResult {
  readonly toolName: string
  readonly success: boolean
  readonly error?: Error
}

export interface BatchRegistrationSummary {
  readonly total: number
  readonly successful: number
  readonly failed: number
  readonly results: ReadonlyArray<ToolRegistrationResult>
}

function shouldLogCalls(): boolean {
  return getEnv('GRIST_MCP_DEBUG_MODE') === 'true' || getEnv('GRIST_MCP_LOG_TOOL_CALLS') === 'true'
}

function shouldLogParams(): boolean {
  return (
    getEnv('GRIST_MCP_DEBUG_MODE') === 'true' ||
    getEnv('GRIST_MCP_LOG_TOOL_PARAMS') === 'true' ||
    getEnv('DEBUG_MCP_PARAMS') === 'true'
  )
}

function validateOutputSchema(
  toolName: string,
  result: { structuredContent?: unknown },
  outputSchema?: z.ZodTypeAny
): void {
  if (getEnv('NODE_ENV') !== 'development') return
  if (!outputSchema || !result.structuredContent) return

  const validation = outputSchema.safeParse(result.structuredContent)
  if (!validation.success) {
    log.warn('Output schema validation failed', {
      tool: toolName,
      issues: validation.error.issues.slice(0, 3),
      hint: 'Output does not match outputSchema — update schema or handler'
    })
  }
}

export function registerTool<TSchema extends z.ZodTypeAny>(
  server: McpServer,
  context: ToolContext,
  definition: ToolDefinition<TSchema>
): ToolRegistrationResult {
  try {
    const mcpOptions: McpToolOptions = {
      title: definition.title,
      description: definition.description,
      inputSchema: definition.inputSchema as unknown as z.ZodRawShape,
      ...(definition.outputSchema && { outputSchema: definition.outputSchema }),
      annotations: definition.annotations
    }

    const wrappedHandler = async (params: unknown) => {
      const startTime = Date.now()
      if (shouldLogCalls()) {
        log.info('Tool invoked', {
          tool: definition.name,
          params: shouldLogParams() ? params : undefined
        })
      }
      log.debug(`Tool called: ${definition.name}`, { params })

      try {
        const result = await definition.handler(context, params as z.infer<TSchema>)
        validateOutputSchema(definition.name, result, definition.outputSchema)
        if (shouldLogCalls()) {
          log.info('Tool completed', {
            tool: definition.name,
            duration: Date.now() - startTime,
            success: true
          })
        }
        return result
      } catch (error) {
        log.error(
          'Tool failed',
          {
            tool: definition.name,
            duration: Date.now() - startTime,
            error: error instanceof Error ? error.message : String(error)
          },
          error instanceof Error ? error : undefined
        )
        throw error
      }
    }

    server.registerTool(definition.name, mcpOptions, wrappedHandler)
    return { toolName: definition.name, success: true }
  } catch (error) {
    return {
      toolName: definition.name,
      success: false,
      error: error instanceof Error ? error : new Error(String(error))
    }
  }
}

/**
 * Register every tool in `tools`, continuing past individual failures.
 * Callers handle reporting; this returns a structured summary.
 */
export function registerToolsBatch(
  server: McpServer,
  context: ToolContext,
  tools: ReadonlyArray<ToolDefinition>
): BatchRegistrationSummary {
  const results: ToolRegistrationResult[] = tools.map((tool) => registerTool(server, context, tool))
  const successful = results.filter((r) => r.success).length
  return {
    total: tools.length,
    successful,
    failed: results.length - successful,
    results
  }
}

/** Returns a list of duplicate tool names (empty when all names are unique). */
export function validateToolNames(tools: ReadonlyArray<ToolDefinition>): string[] {
  const seen = new Set<string>()
  const duplicates: string[] = []
  for (const tool of tools) {
    if (seen.has(tool.name)) duplicates.push(tool.name)
    else seen.add(tool.name)
  }
  return duplicates
}
