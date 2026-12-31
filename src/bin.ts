#!/usr/bin/env node

/**
 * The process shell: what happens between launch and the first protocol byte.
 * Everything about the server itself lives in index.ts and is exercised
 * in-process by the test suite; this file is only ever an entry point, so it is
 * covered by spawning it (tests/stdio-boot.test.ts) and excluded from the
 * in-process coverage figure.
 */

import { readFileSync, statSync } from 'node:fs'
import util from 'node:util'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import packageJson from '../package.json' with { type: 'json' }
import { getEnv } from './env.js'
import { createServer } from './index.js'

if (!('WebSocket' in globalThis)) {
  console.error(
    `${packageJson.name} needs Node.js 22.12 or newer, and this is ${process.version}. Install a newer ` +
      `one (https://nodejs.org), start this server with \`bunx --bun ${packageJson.name}\` if you have Bun, or use ` +
      'the .mcpb bundle or a release binary, which need no runtime.'
  )
  process.exit(1)
}

/** Bun loads these from the launch folder into process.env before any code here runs. */
const DOTENV_FILES = ['', '.development', '.production', '.test'].flatMap((mode) => [
  `.env${mode}`,
  `.env${mode}.local`
])
const CONNECTION_VARIABLE =
  /^(?:GRIST_(?:(?:BASE_)?URL|API_KEY)|NODE_TLS_REJECT_UNAUTHORIZED|BUN_CONFIG_VERBOSE_FETCH)$/i
const HTTP_PROXY = /^(?:HTTP|ALL)_PROXY$/i
const HTTPS_PROXY = /^(?:HTTPS|ALL)_PROXY$/i
/** With the checks off, a proxy can read what an https:// server is sent. Bun 1.3 takes "false" too. */
const CERTIFICATE_CHECKS_OFF = /^(?:0|false)$/

/**
 * Refuses an API key that may go where the client did not send it. The client's own values win over a
 * .env file's, but nothing in process.env marks which of the two a value came from.
 */
function refuseMixedSources(baseUrl: string) {
  if (!('Bun' in globalThis)) return // Node reads no .env unless told to
  if ('isStandaloneExecutable' in Bun && Bun.isStandaloneExecutable) return // compiled to read no .env
  if (process.execArgv.some((flag) => flag.startsWith('--env-file'))) return

  const files = DOTENV_FILES.map((file): NodeJS.Dict<string> => {
    try {
      return statSync(file).isFile() ? util.parseEnv(readFileSync(file, 'utf8')) : {}
    } catch {
      return {} // missing, or as unreadable to Bun as it is here
    }
  })
  const scheme = URL.parse(`${baseUrl}/api`)?.protocol
  const proxy = scheme === 'http:' ? HTTP_PROXY : HTTPS_PROXY
  const proxyCanReadKey =
    scheme !== 'https:' ||
    CERTIFICATE_CHECKS_OFF.test(process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? '')
  const inUse = Object.entries(process.env).filter(
    ([name, value]) =>
      value &&
      (CONNECTION_VARIABLE.test(name) || (proxyCanReadKey && proxy.test(name))) &&
      !(name === 'GRIST_BASE_URL' && process.env.GRIST_URL)
  )
  const sources = inUse.map(([name, value]) => {
    const texts = files.flatMap((file) => file[name] ?? [])
    // Bun fills in "$NAME" and parseEnv does not, so such a value cannot be told from the client's.
    if (texts.some((text) => text.includes('$'))) return 'unknown'
    return texts.some((text) => text === value) ? 'file' : 'client'
  })
  if (new Set(sources).size === 1 && sources[0] !== 'unknown') return
  const inFile = inUse.filter((_, i) => sources[i] !== 'client')
  throw new Error(
    `a .env file in ${process.cwd()} sets ${inFile.map(([name]) => name).join(' and ')}, and this ` +
      'connection may mix its settings with those of your MCP client, so the API key could be sent or ' +
      "shown where it should not be. Set BUN_OPTIONS=--env-file=/dev/null in this server's environment in " +
      'your MCP client to leave the file unread, and set GRIST_API_KEY, GRIST_URL and any proxy you need there too.'
  )
}

// A client that dies takes stderr with it, and an unhandled error there would end a rollback part-way.
process.stderr.on('error', () => undefined)

let env: ReturnType<typeof getEnv>
try {
  env = getEnv() // fail fast (missing GRIST_API_KEY) before the transport opens
  refuseMixedSources(env.baseUrl)
} catch (err) {
  console.error(
    `${packageJson.name} failed to start: ${err instanceof Error ? err.message : String(err)}`
  )
  process.exit(1)
}

const handle = serveStdio(createServer, {
  onerror: (err) => console.error(`${packageJson.name}: ${err.message}`)
})

// No process.exit: the transport closes itself at the end of stdin and a signal
// closes it here; either aborts the calls in flight, and the process exits by
// itself once an apply has rolled back.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void handle.close())
}

// stderr only — stdout is the protocol channel.
console.error(`${packageJson.name} ${packageJson.version} on stdio (${env.baseUrl})`)
