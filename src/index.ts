#!/usr/bin/env node

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import packageJson from '../package.json' with { type: 'json' }
import { DEFAULT_BASE_URL, STRICT_MODE } from './constants.js'
import { ALL_TOOLS } from './registry/tool-definitions.js'
import { registerToolsBatch, validateToolNames } from './registry/tool-registry.js'
import type { ToolContext } from './registry/types.js'
import { createGristMcpServer, type ServerConfig, type ServerInstance } from './server.js'

function validateEnvironment(env: NodeJS.ProcessEnv): ServerConfig {
  const apiKey = env.GRIST_API_KEY

  if (!apiKey || apiKey.trim() === '') {
    throw new Error(
      'GRIST_API_KEY environment variable is required.\n\n' +
        'To get your API key:\n' +
        '  1. Visit: https://docs.getgrist.com/settings/keys\n' +
        '  2. Generate a new API key\n' +
        '  3. Set environment variable: export GRIST_API_KEY="your-key-here"\n\n' +
        'For self-hosted Grist, also set GRIST_BASE_URL:\n' +
        '  export GRIST_BASE_URL="https://your-grist-instance.com"'
    )
  }

  const baseUrl = env.GRIST_BASE_URL || DEFAULT_BASE_URL

  return {
    name: 'grist-mcp-server',
    version: packageJson.version,
    gristBaseUrl: baseUrl,
    gristApiKey: apiKey
  }
}

async function connectServer(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport()
  await server.connect(transport)
}

function registerTools(server: McpServer, context: ToolContext): void {
  const duplicates = validateToolNames(ALL_TOOLS)
  if (duplicates.length > 0) {
    throw new Error(
      `Tool registration failed: duplicate names:\n${duplicates.map((n) => `  - ${n}`).join('\n')}`
    )
  }

  console.error(`Registering ${ALL_TOOLS.length} Grist tools...`)
  const summary = registerToolsBatch(server, context, ALL_TOOLS)

  if (summary.failed > 0) {
    const failed = summary.results
      .filter((r) => !r.success)
      .map((r) => `  - ${r.toolName}: ${r.error?.message}`)
      .join('\n')
    console.error(`\nWARNING: ${summary.failed} tools failed to register:\n${failed}\n`)
  }
  console.error(
    summary.successful === ALL_TOOLS.length
      ? '✓ All tools registered successfully'
      : `⚠ Registered ${summary.successful}/${ALL_TOOLS.length} tools`
  )
}

function logStartupInfo(config: ServerConfig): void {
  console.error('')
  console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.error(`  ${config.name} v${config.version}`)
  console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.error('')
  console.error(`Connected to Grist: ${config.gristBaseUrl}`)
  console.error(`Transport: stdio`)
  console.error(`Environment: ${process.env.NODE_ENV || 'production'}`)
  console.error('')
  console.error('Server is ready to receive requests')
  console.error('')
}

// Server instance for cleanup during shutdown
let serverInstance: ServerInstance | null = null

async function main(): Promise<void> {
  const config = validateEnvironment(process.env)

  if (STRICT_MODE) {
    console.error('⚠ STRICT_MODE enabled: Response size limits reduced for debugging')
  }

  // Create server with all dependencies via factory
  serverInstance = await createGristMcpServer(config)

  registerTools(serverInstance.server, serverInstance.context)

  await connectServer(serverInstance.server)
  logStartupInfo(config)
}

main().catch((error: unknown) => {
  console.error('')
  console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.error('  FATAL ERROR')
  console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.error('')

  if (error instanceof Error) {
    console.error(`Error: ${error.message}`)
    if (error.stack) {
      console.error('')
      console.error('Stack trace:')
      console.error(error.stack)
    }
  } else {
    console.error('Unknown error:', error)
  }

  console.error('')
  process.exit(1)
})

function setupSignalHandlers(): void {
  const shutdown = async (signal: string) => {
    console.error('')
    console.error(`Received ${signal}, shutting down gracefully...`)

    if (serverInstance) {
      await serverInstance.cleanup()
    }

    console.error('')
    process.exit(0)
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

setupSignalHandlers()

// Re-export server factory for programmatic use
export {
  createGristMcpServer,
  type ServerConfig,
  type ServerDependencies,
  type ServerInstance
} from './server.js'
export {
  type ColId,
  type DocId,
  fromBranded,
  type OrgId,
  type RowId,
  safeToDocId,
  safeToTableId,
  type TableId,
  toColId,
  toDocId,
  toOrgId,
  toRowId,
  toTableId,
  toWorkspaceId,
  type WorkspaceId
} from './types/advanced.js'
