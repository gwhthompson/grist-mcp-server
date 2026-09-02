#!/usr/bin/env bun

/**
 * The process shell: what happens between launch and the first protocol byte.
 * Everything about the server itself lives in index.ts and is exercised
 * in-process by the test suite; this file is only ever an entry point, so it is
 * covered by spawning it (tests/stdio-boot.test.ts) and excluded from the
 * in-process coverage figure.
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio'
import packageJson from '../package.json' with { type: 'json' }
import { getEnv } from './env.js'
import { createServer, SERVER_NAME } from './index.js'

if (!('Bun' in globalThis)) {
  // The runtime story is Bun (native WebSocket headers, bun:sqlite, the compiled
  // binary). Refuse at the door with the fix rather than fail later in a tool call.
  console.error(
    `${SERVER_NAME} runs on Bun ≥1.3, not Node. Install it (https://bun.sh) and launch with ` +
      '`bunx grist-mcp-server`, or use the .mcpb bundle, which needs no runtime at all.'
  )
  process.exit(1)
}

let env: ReturnType<typeof getEnv>
try {
  env = getEnv() // fail fast (missing GRIST_API_KEY) before the transport opens
} catch (err) {
  console.error(`${SERVER_NAME} failed to start: ${(err as Error).message}`)
  process.exit(1)
}

const handle = serveStdio(createServer, {
  onerror: (err) => console.error(`${SERVER_NAME}: ${err.message}`)
})

// stdio lifecycle (spec): the client closes our stdin to shut us down, then
// SIGTERM if we linger. Tear down on either and exit explicitly, so a stray
// handle can never leave a zombie behind.
const shutdown = () => {
  handle.close().finally(() => process.exit(0))
}
process.stdin.once('end', shutdown)
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, shutdown)

// stderr only — stdout is the protocol channel.
console.error(`${SERVER_NAME} ${packageJson.version} on stdio (${env.baseUrl})`)
