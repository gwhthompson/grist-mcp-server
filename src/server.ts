/**
 * Server factory for creating Grist MCP server instances.
 *
 * Provides explicit dependency injection and declarative cleanup,
 * eliminating hidden global state.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { ToolContext } from './registry/types.js'
import { GristClient } from './services/grist-client.js'
import { SchemaCache } from './services/schema-cache.js'

/**
 * Server instructions for LLMs using this MCP server.
 * Provides workflow guidance, tool relationships, and constraints.
 *
 * Reference: https://blog.modelcontextprotocol.io/2025-11-03-using-server-instructions
 */
const SERVER_INSTRUCTIONS = `## Grist MCP Server

Grist is an open-source relational spreadsheet platform. Use these tools when the user wants to work with Grist documents, spreadsheets, tables, records, or data.

### Tools
- grist_get_workspaces — discovery: lists workspaces with their documents (docId + name).
- grist_create_document — create a new document; returns its docId.
- grist_get_schema — typed schema view of a document (engine Python + .pyi stubs). Read this before writing formulas or schema changes.
- grist_query — typed read: filter/select/sort/paginate records.
- grist_apply_spec — declarative write: ordered ops (tables, columns, records, keyed upsert, conditional update_where/delete_where). mode:"validate" dry-runs formulas on a throwaway fork; mode:"undo" reverts a prior apply.

### Workflow
1. grist_get_workspaces to find a docId (or grist_create_document to make one).
2. grist_get_schema(docId) before authoring formulas, SQL, or schema changes.
3. grist_query to read; grist_apply_spec to write (use op:"update_where"/"delete_where" with dryRun:true to preview conditional edits).

### Constraints
- docId: 22-char Base58 identifier (excludes 0OIl)
- response_format: json | markdown | concise`

/**
 * Configuration for creating a Grist MCP server.
 */
export interface ServerConfig {
  /** Server name for MCP protocol */
  readonly name: string
  /** Server version */
  readonly version: string
  /** Grist instance base URL */
  readonly gristBaseUrl: string
  /** Grist API key */
  readonly gristApiKey: string
}

/**
 * Optional dependencies that can be injected for testing.
 */
export interface ServerDependencies {
  /** Pre-configured Grist client */
  client?: GristClient
  /** Pre-configured schema cache */
  schemaCache?: SchemaCache
}

/**
 * Result of creating a Grist MCP server.
 */
export interface ServerInstance {
  /** The MCP server instance */
  readonly server: McpServer
  /** The Grist client for API calls */
  readonly client: GristClient
  /** The schema cache for column metadata */
  readonly schemaCache: SchemaCache
  /** The tool context for dependency injection */
  readonly context: ToolContext
  /** Cleanup function to call on shutdown */
  readonly cleanup: () => Promise<void>
}

/**
 * Creates a Grist MCP server with all dependencies.
 *
 * This factory function provides:
 * - Explicit dependency creation (no hidden globals)
 * - Optional dependency injection for testing
 * - Declarative cleanup via returned function
 *
 * @example
 * ```typescript
 * const { server, client, cleanup } = await createGristMcpServer({
 *   name: 'grist-mcp-server',
 *   version: '1.0.0',
 *   gristBaseUrl: 'https://docs.getgrist.com',
 *   gristApiKey: 'your-api-key'
 * })
 *
 * // ... use server ...
 *
 * // On shutdown:
 * await cleanup()
 * ```
 */
export function createGristMcpServer(
  config: ServerConfig,
  deps?: ServerDependencies
): ServerInstance {
  // Create or use injected client
  const client = deps?.client ?? new GristClient(config.gristBaseUrl, config.gristApiKey)

  // Create or use injected schema cache
  const schemaCache = deps?.schemaCache ?? new SchemaCache(client)

  // Create MCP server with instructions for LLMs
  const server = new McpServer(
    {
      name: config.name,
      version: config.version
    },
    {
      instructions: SERVER_INSTRUCTIONS
    }
  )

  // Create tool context for dependency injection
  const context: ToolContext = { client, schemaCache }

  // Return server instance with cleanup function
  return {
    server,
    client,
    schemaCache,
    context,
    // biome-ignore lint/suspicious/useAwait: async for a uniform Promise-returning cleanup contract (callers await it on shutdown)
    cleanup: async () => {
      // Stop and clear schema cache
      schemaCache.stopCleanup()
      schemaCache.clearAll()

      // Stop response cache cleanup
      const responseCache = client.getResponseCache()
      responseCache.stopCleanup()
    }
  }
}
