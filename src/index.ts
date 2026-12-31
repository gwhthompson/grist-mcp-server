/**
 * MCP stdio entrypoint — five tools served straight from their MCP-free cores.
 *
 * Each tool file owns its whole product surface: the strict input schema, the
 * output schema the report is typed by, the core, and the name/title/description/
 * annotations. This file only wires them to the protocol:
 *
 * - The SDK validates arguments against the input schema (defaults applied,
 *   unknown keys rejected) and hands the core typed params; a rejection comes
 *   back to the model as an `isError` result naming the field and the fix.
 * - The output schema is declared, so every report is published as
 *   `structuredContent` for typed clients AND as the same JSON in `content` for
 *   clients that only read text. The SDK checks the report against the schema
 *   before it leaves — the schema and the report type are the same Zod object,
 *   so a mismatch is a compile error long before it is a runtime one.
 * - Cancellation reaches read-only tools as `env.signal` and grist_apply_spec as
 *   a parameter (env.ts says why).
 * - `instructions` tells the model how the five tools compose; it is sent once,
 *   at initialize (2025-era clients) or server/discover (2026-07-28), and is
 *   the only server-level prose the model sees.
 * - The process shell (stdio transport, protocol era, shutdown) is bin.ts;
 *   `createServer` is the factory it serves, and the one the tests drive
 *   in-process.
 */

import {
  type CallToolResult,
  McpServer,
  type ServerContext,
  type StandardSchemaWithJSON,
  type ToolAnnotations
} from '@modelcontextprotocol/server'
import type { z } from 'zod'
import packageJson from '../package.json' with { type: 'json' }
import { type GristEnv, getEnv } from './env.js'
import { RestError } from './rest.js'
import {
  APPLY_SPEC_TOOL,
  ApplySpecOutputSchema,
  ApplySpecSchema,
  ApplySpecValidator,
  runApplySpec
} from './tools/apply-spec.js'
import {
  GET_WORKSPACES_TOOL,
  GetWorkspacesOutputSchema,
  GetWorkspacesSchema,
  getWorkspaces
} from './tools/discovery.js'
import {
  CREATE_DOCUMENT_TOOL,
  CreateDocumentOutputSchema,
  CreateDocumentSchema,
  createDocument
} from './tools/documents.js'
import {
  GET_SCHEMA_TOOL,
  GetSchemaOutputSchema,
  GetSchemaSchema,
  getSchema
} from './tools/get-schema.js'
import { QUERY_TOOL, QueryOutputSchema, QuerySchema, runQuery } from './tools/query.js'

export const SERVER_NAME = 'grist-mcp-server'

/** Sent to the client at initialize. How the five tools compose, and the traps worth one line each. */
export const SERVER_INSTRUCTIONS = `Grist is a relational spreadsheet: documents hold tables, tables hold typed columns (Text, Numeric, Int, Bool, Date, DateTime, Choice, ChoiceList, Ref:Table, RefList:Table, Attachments) and Python formulas.

Typical flow:
1. grist_get_workspaces — find the docId, or the workspaceId for grist_create_document (a blank document, or a copy of an existing one).
2. grist_get_schema — read table/column ids and types before writing formulas, SQL or operations; add includePages for page/widget ids.
3. grist_query — read data: tableId for a typed, filtered read of one table; sql for one read-only SELECT across the document (joins, aggregates), which Grist runs within its SQL time limit.
4. grist_apply_spec — every change to a document: schema, records and pages in one ordered spec, applied as one undo bundle.

Rules that save a round-trip:
- Ids are case-sensitive Grist ids, not labels. A Ref column stores the target's numeric row id; write and filter by that id, never by displayed text.
- For a risky or large spec, run grist_apply_spec with mode:"validate" first: it runs the same operations on a throwaway fork and returns the operation apply would refuse and the formula cells the spec would put in error, with tracebacks, without touching the document. With operations:[] it lists the formula errors the document holds now. Apply reports the formula cells it put in error too.
- No tool deletes a document (that is done in the Grist UI or via the REST API), so do not create scratch documents to experiment in; mode:"validate" is the throwaway lane.
- Every apply that commits returns an undoToken; pass it back with mode:"undo" to revert the whole spec in one call. A token is single-use, and only works while its last action is among the document's last 100 and access rules leave the history readable. A mid-spec failure is rolled back automatically and reported.
- update_where / delete_where accept dryRun:true to count matches before writing; they refuse to touch more rows than maxRows.
- Formatting lives in a column's widgetOptions (currency, dates, choice colours, widgets); modify_column MERGES over what is stored (null deletes a key). Conditional formatting is a column's "rules" (cell styles) or set_row_rules (whole rows). grist_get_schema with includeColumns shows what is stored before you change it.
- Pages: widgets link by index (linkTo) and the link shape is inferred from the two tables (same table → detail card; a Ref either way; a groupBy widget selects its group). groupBy makes a summary widget; columns/sort/filters/chart configure a widget; set_page declares a page's complete widget set.
- An apply the client cancels or disconnects from is rolled back; a client that only stops waiting leaves it running, so after a timeout read the document before sending the spec again. An undo and grist_create_document run to completion.`

/**
 * A Grist-green "G" as an inline SVG — the only icon a stdio server can carry
 * without a host to serve files. Kept small: a 2026-07-28 client receives the
 * server identity in every result's _meta.
 */
const SERVER_ICON = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#16b378"/>' +
    '<text x="32" y="45" font-size="38" font-weight="700" font-family="sans-serif" fill="#fff" text-anchor="middle">G</text></svg>'
)}`

interface ToolMeta {
  name: string
  title: string
  description: string
  annotations: ToolAnnotations
}

/**
 * One Standard Schema (what SDK v2 registers) whose ADVERTISED JSON Schema comes
 * from `wire` and whose validation runs `validator` — for the one tool where the
 * two must differ (see ApplySpecValidator). Both are Zod objects with the same
 * output type; only `~standard.validate` is swapped.
 */
function validatedBy<T extends z.ZodObject>(
  wire: T,
  validator: z.ZodType<z.output<T>>
): StandardSchemaWithJSON<z.input<T>, z.output<T>> {
  return { '~standard': { ...wire['~standard'], validate: validator['~standard'].validate } }
}

/** The registerTool config: the tool file's metadata plus its two schemas, nothing invented here. */
function toolConfig<I extends StandardSchemaWithJSON, O extends z.ZodObject>(
  meta: ToolMeta,
  inputSchema: I,
  outputSchema: O
) {
  return {
    title: meta.title,
    description: meta.description,
    annotations: meta.annotations,
    inputSchema,
    outputSchema
  }
}

/**
 * What the model can do about a raw Grist HTTP status. The cores already
 * translate the statuses that have a tool-specific meaning (a 404 on the copy
 * lane, a 400 from /sql); this covers the rest, where the fix is the same
 * whichever tool hit it.
 */
function describeError(err: unknown): string {
  if (!(err instanceof RestError)) return err instanceof Error ? err.message : String(err)
  switch (err.status) {
    case 401:
    case 403:
      return `${err.message}. Grist refused the API key for this request — check GRIST_API_KEY, that GRIST_URL is the instance that issued it, and that the key's user has access to this resource.`
    case 404:
      return `${err.message}. Nothing at that id — find docIds with grist_get_workspaces and table/column ids with grist_get_schema (ids are case-sensitive).`
    case 429:
      return err.body.includes('Exceeded monthly API limit for this site')
        ? `${err.message}. The site has used its API calls for this calendar month (UTC), so do not retry until the limit lifts.`
        : `${err.message}. Grist is rate-limiting this API key; wait a moment and retry.`
    default:
      return err.status >= 500
        ? `${err.message}. The Grist server failed; retry, and if it persists check the instance.`
        : err.message
  }
}

/** What an undelivered report is still needed for: whether the document changed, and the way back. */
const RECOVERY_KEYS = [
  'docId',
  'success',
  'partial',
  'unconfirmedWrite',
  'applied',
  'opIndex',
  'op',
  'attempted',
  'reverted',
  'actionNum',
  'undoToken',
  'actionNums',
  'actionHashes'
]

/**
 * Run one core and shape its answer: the report on both channels, or an
 * `isError` text naming the tool and the failure. A report that says
 * `success: false` (an apply that failed and was rolled back) is also flagged
 * `isError` so the model treats it as one, with the full report still attached.
 */
async function call(
  meta: ToolMeta,
  ctx: ServerContext,
  run: (env: GristEnv) => Promise<Record<string, unknown>>
): Promise<CallToolResult> {
  const { signal } = ctx.mcpReq
  const { readOnlyHint } = meta.annotations
  const logUndelivered = (outcome: string) => {
    if (!signal.aborted || readOnlyHint) return
    process.stderr.write(
      `${meta.name}: the client stopped waiting before this report was delivered: ${outcome}\n`
    )
  }
  try {
    const report = await run(readOnlyHint ? { ...getEnv(), signal } : getEnv())
    if (report.mode !== 'validate') logUndelivered(JSON.stringify(report, RECOVERY_KEYS))
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
      structuredContent: report,
      ...(report.success === false ? { isError: true } : {})
    }
  } catch (err) {
    const text = `${meta.name} failed: ${describeError(err)}`
    logUndelivered(text)
    return { content: [{ type: 'text', text }], isError: true }
  }
}

export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: packageJson.version,
      title: 'Grist',
      websiteUrl: packageJson.homepage,
      icons: [{ src: SERVER_ICON, mimeType: 'image/svg+xml', sizes: ['any'] }]
    },
    {
      instructions: SERVER_INSTRUCTIONS,
      // The tool list never changes for the life of the process, so a 2026-07-28
      // client may cache it (and its prompt-cache prefix) for the session.
      cacheHints: { 'tools/list': { ttlMs: 3_600_000, cacheScope: 'private' } }
    }
  )

  // Each registration is concrete so the SDK types `params` from that tool's own
  // schema and the core call below is checked against the core's signature.
  server.registerTool(
    GET_WORKSPACES_TOOL.name,
    toolConfig(GET_WORKSPACES_TOOL, GetWorkspacesSchema, GetWorkspacesOutputSchema),
    (params, ctx) => call(GET_WORKSPACES_TOOL, ctx, (env) => getWorkspaces(env, params))
  )
  server.registerTool(
    CREATE_DOCUMENT_TOOL.name,
    toolConfig(CREATE_DOCUMENT_TOOL, CreateDocumentSchema, CreateDocumentOutputSchema),
    (params, ctx) => call(CREATE_DOCUMENT_TOOL, ctx, (env) => createDocument(env, params))
  )
  server.registerTool(
    GET_SCHEMA_TOOL.name,
    toolConfig(GET_SCHEMA_TOOL, GetSchemaSchema, GetSchemaOutputSchema),
    (params, ctx) => call(GET_SCHEMA_TOOL, ctx, (env) => getSchema(env, params))
  )
  server.registerTool(
    QUERY_TOOL.name,
    toolConfig(QUERY_TOOL, QuerySchema, QueryOutputSchema),
    (params, ctx) => call(QUERY_TOOL, ctx, (env) => runQuery(env, params))
  )
  server.registerTool(
    APPLY_SPEC_TOOL.name,
    toolConfig(
      APPLY_SPEC_TOOL,
      validatedBy(ApplySpecSchema, ApplySpecValidator),
      ApplySpecOutputSchema
    ),
    (params, ctx) =>
      call(APPLY_SPEC_TOOL, ctx, (env) => runApplySpec(env, params, ctx.mcpReq.signal))
  )

  return server
}
