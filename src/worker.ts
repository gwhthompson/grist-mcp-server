/**
 * Cloudflare Workers entry point for grist-mcp-server.
 *
 * Provides a remote MCP server using streamable-http transport at /mcp endpoint.
 * Uses header-based authentication (X-Grist-API-Key).
 *
 * Architecture notes:
 * - Stateless design: Each request creates a fresh server instance with the user's
 *   credentials. This is intentional - Workers are stateless by default and caching
 *   servers would require Durable Objects, adding complexity. Per-request instantiation
 *   ensures credentials are never shared between requests.
 *
 * - CORS: Configurable via ALLOWED_ORIGINS environment variable. Defaults to '*'
 *   (safe for API-key auth since there's no CSRF risk with header-based auth).
 *   Set to specific origins (comma-separated) or 'none' to restrict.
 *
 * - SSRF prevention: The X-Grist-Base-URL header is validated to reject private/internal
 *   network addresses and non-HTTP(S) schemes. Optionally restrict to specific hosts
 *   via ALLOWED_GRIST_HOSTS environment variable.
 *
 * @see https://developers.cloudflare.com/agents/model-context-protocol/transport/
 */

/// <reference types="@cloudflare/workers-types" />

import { createMcpHandler } from 'agents/mcp'
import { ALL_TOOLS } from './registry/tool-definitions.js'
import { registerToolsBatch } from './registry/tool-registry.js'
import { createGristMcpServer } from './server.js'

/**
 * Cloudflare Workers environment bindings.
 */
interface Env {
  /** Optional default Grist API key from environment */
  GRIST_API_KEY?: string
  /** Optional default Grist base URL from environment */
  GRIST_BASE_URL?: string
  /** Comma-separated allowed CORS origins. Defaults to '*'. Use 'none' to block cross-origin. */
  ALLOWED_ORIGINS?: string
  /** Comma-separated list of allowed Grist hostnames for X-Grist-Base-URL override */
  ALLOWED_GRIST_HOSTS?: string
}

const IPV6_UNIQUE_LOCAL_REGEX = /^f[cd]/i
const IPV6_LINK_LOCAL_REGEX = /^fe80/i

const PRIVATE_IP_PATTERNS = [
  /^127\./, // Loopback
  /^10\./, // Class A private
  /^172\.(1[6-9]|2\d|3[01])\./, // Class B private
  /^192\.168\./, // Class C private
  /^169\.254\./, // Link-local
  /^0\./ // Current network
]

function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '')
  for (const pattern of PRIVATE_IP_PATTERNS) {
    if (pattern.test(host)) return true
  }
  if (host === '::1') return true
  if (IPV6_UNIQUE_LOCAL_REGEX.test(host)) return true
  if (IPV6_LINK_LOCAL_REGEX.test(host)) return true
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true
  return false
}

function validateBaseUrl(url: string, allowedHosts?: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Invalid X-Grist-Base-URL: malformed URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid X-Grist-Base-URL: only http and https schemes are allowed')
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('Invalid X-Grist-Base-URL: private/internal network addresses are not allowed')
  }
  if (allowedHosts) {
    const allowed = allowedHosts.split(',').map((h) => h.trim().toLowerCase())
    if (!allowed.includes(parsed.hostname.toLowerCase())) {
      throw new Error(
        `Invalid X-Grist-Base-URL: host '${parsed.hostname}' is not in the allowed hosts list`
      )
    }
  }
  return url
}

function getCorsOrigin(request: Request, allowedOrigins?: string): string {
  // Default: allow all origins (safe for API-key auth without cookies — no CSRF risk)
  if (!allowedOrigins || allowedOrigins === '*') return '*'
  // Explicit opt-out of cross-origin access
  if (allowedOrigins === 'none') return ''
  // Check against allowlist
  const origin = request.headers.get('Origin')
  if (!origin) return ''
  const allowed = allowedOrigins.split(',').map((o) => o.trim())
  return allowed.includes(origin) ? origin : ''
}

function makeCorsHeaders(origin: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Accept, X-Grist-API-Key, X-Grist-Base-URL, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    'Access-Control-Max-Age': '86400'
  }
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin
    headers.Vary = 'Origin'
  }
  return headers
}

// biome-ignore lint/style/noDefaultExport: Cloudflare Workers requires default export with fetch handler
export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const corsOrigin = getCorsOrigin(request, env.ALLOWED_ORIGINS)

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: makeCorsHeaders(corsOrigin) })
    }

    // Route check - return 404 for non-MCP paths before auth
    if (!url.pathname.startsWith('/mcp')) {
      return new Response('Not Found', { status: 404 })
    }

    // Validate and resolve base URL (SSRF prevention)
    const headerBaseUrl = request.headers.get('X-Grist-Base-URL')
    let baseUrl = env.GRIST_BASE_URL || 'https://docs.getgrist.com'
    if (headerBaseUrl) {
      try {
        baseUrl = validateBaseUrl(headerBaseUrl, env.ALLOWED_GRIST_HOSTS)
      } catch (error) {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32001,
              message: error instanceof Error ? error.message : 'Invalid base URL'
            },
            id: null
          }),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...makeCorsHeaders(corsOrigin) }
          }
        )
      }
    }

    // Extract API key from header or environment
    const apiKey = request.headers.get('X-Grist-API-Key') || env.GRIST_API_KEY

    if (!apiKey) {
      // Return JSON-RPC 2.0 error format (code -32001 is in application-defined range)
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Missing X-Grist-API-Key header' },
          id: null
        }),
        {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...makeCorsHeaders(corsOrigin) }
        }
      )
    }

    // Create server instance with user's credentials (stateless - new per request)
    const instance = await createGristMcpServer({
      name: 'grist-mcp-server',
      version: '2.0.38',
      gristBaseUrl: baseUrl,
      gristApiKey: apiKey
    })

    registerToolsBatch(instance.server, instance.context, ALL_TOOLS)

    // Stateless handler - /mcp endpoint (streamable-http transport, MCP spec 2025-03-26)
    // Type assertion needed due to SDK version mismatch between agents (1.23.0) and our SDK (1.24.3)
    // biome-ignore lint/suspicious/noExplicitAny: SDK version mismatch requires type bypass
    const handler = createMcpHandler(instance.server as any, {
      route: '/mcp',
      corsOptions: {
        origin: corsOrigin,
        methods: 'GET, POST, DELETE, OPTIONS',
        headers:
          'Content-Type, Accept, X-Grist-API-Key, X-Grist-Base-URL, Mcp-Session-Id, MCP-Protocol-Version',
        exposeHeaders: 'Mcp-Session-Id',
        maxAge: 86400
      }
    })

    const response = await handler(request, env, _ctx)

    // Schedule cleanup to run after response is sent (per Cloudflare best practices)
    _ctx.waitUntil(instance.cleanup())

    return response
  }
}
