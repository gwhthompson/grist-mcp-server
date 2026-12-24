/**
 * The advertised MCP surface, pinned over the SDK's in-memory transport — a real
 * initialize / tools/list / tools/call round-trip with no process and no Docker:
 * server metadata and instructions, every tool's title/description/annotations/
 * strict input schema/output schema, and the shape of a rejected call.
 *
 * The stdio suite proves the same server over a real pipe; this one runs in
 * milliseconds and fails at the file that broke the contract.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Client, InMemoryTransport, type Tool } from '@modelcontextprotocol/client'
import { z } from 'zod'
import { listMemberSql, wholeListSql } from '../src/compile.js'
import { createServer, SERVER_INSTRUCTIONS, SERVER_NAME } from '../src/index.js'
import { APPLY_SPEC_TOOL, ApplySpecOutputSchema } from '../src/tools/apply-spec.js'
import { GET_WORKSPACES_TOOL, GetWorkspacesOutputSchema } from '../src/tools/discovery.js'
import { CREATE_DOCUMENT_TOOL, CreateDocumentOutputSchema } from '../src/tools/documents.js'
import { GET_SCHEMA_TOOL, GetSchemaOutputSchema } from '../src/tools/get-schema.js'
import { QUERY_TOOL, QueryOutputSchema, WhereFilter } from '../src/tools/query.js'

const META = [
  GET_WORKSPACES_TOOL,
  CREATE_DOCUMENT_TOOL,
  GET_SCHEMA_TOOL,
  QUERY_TOOL,
  APPLY_SPEC_TOOL
]
const OUTPUT = [
  GetWorkspacesOutputSchema,
  CreateDocumentOutputSchema,
  GetSchemaOutputSchema,
  QueryOutputSchema,
  ApplySpecOutputSchema
]
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const

let client: Client
let tools: Tool[]
/** True when this file planted the API key (unset on entry), so afterAll removes it again. */
let plantedKey = false

beforeAll(async () => {
  // The handler reads the env before calling a core. Nothing below reaches the
  // network, so any key will do — but only plant one if the live preload has not
  // already set it, and remove it afterwards.
  if (process.env.GRIST_API_KEY === undefined) {
    process.env.GRIST_API_KEY = 'surface-test'
    plantedKey = true
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await createServer().connect(serverSide)
  client = new Client({ name: 'surface-test', version: '0.0.0' })
  await client.connect(clientSide)
  tools = (await client.listTools()).tools
})

afterAll(async () => {
  await client?.close()
  if (plantedKey) delete process.env.GRIST_API_KEY
})

/** The text of a failed call; throws (not asserts — Biome) if the call did not fail. */
function errorText(result: Awaited<ReturnType<Client['callTool']>>): string {
  if (!result.isError) throw new Error(`expected an isError result, got ${JSON.stringify(result)}`)
  return (result.content as Array<{ text: string }>).map((c) => c.text).join('\n')
}

describe('initialize', () => {
  test('server identifies itself with name, version, title and website', () => {
    const info = client.getServerVersion()
    expect(info?.name).toBe(SERVER_NAME)
    expect(info?.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(info?.title).toBe('Grist')
    expect(info?.websiteUrl).toContain('github.com/gwhthompson/grist-mcp-server')
  })

  test('instructions name every tool and both safety valves', () => {
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS)
    for (const meta of META) expect(SERVER_INSTRUCTIONS).toContain(meta.name)
    expect(SERVER_INSTRUCTIONS).toContain('mode:"validate"')
    expect(SERVER_INSTRUCTIONS).toContain('mode:"undo"')
  })

  test('advertises the tools capability and nothing it does not implement', () => {
    const caps = client.getServerCapabilities()
    expect(caps?.tools).toBeDefined()
    expect(caps?.resources).toBeUndefined()
    expect(caps?.prompts).toBeUndefined()
  })
})

describe('tools/list', () => {
  test('exactly the five tools, in registration order', () => {
    expect(tools.map((t) => t.name)).toEqual(META.map((m) => m.name))
  })

  test.each(META)('$name carries title, description, the four hints', (meta) => {
    const tool = tools.find((t) => t.name === meta.name)
    expect(tool?.title).toBe(meta.title)
    expect(tool?.description).toBe(meta.description)
    for (const hint of HINTS) expect(tool?.annotations?.[hint]).toBe(meta.annotations[hint])
  })

  test.each(META)('$name input schema is a strict object', (meta) => {
    const schema = tools.find((t) => t.name === meta.name)?.inputSchema
    expect(schema?.type).toBe('object')
    expect(schema?.additionalProperties).toBe(false)
    expect(Object.keys(schema?.properties ?? {}).length).toBeGreaterThan(0)
  })

  test.each(META)('$name declares an object output schema with described fields', (meta) => {
    const schema = tools.find((t) => t.name === meta.name)?.outputSchema as
      | { type?: string; properties?: Record<string, { description?: string }> }
      | undefined
    expect(schema?.type).toBe('object')
    const props = schema?.properties ?? {}
    expect(Object.keys(props).length).toBeGreaterThan(0)
    expect(Object.values(props).some((p) => typeof p.description === 'string')).toBe(true)
  })

  test('the wire output schema is the tool file’s own Zod schema', () => {
    for (const [i, meta] of META.entries()) {
      const wire = tools.find((t) => t.name === meta.name)?.outputSchema
      const local = z.toJSONSchema(OUTPUT[i] as z.ZodObject, { io: 'output', target: 'draft-7' })
      expect(Object.keys(wire?.properties ?? {}).sort()).toEqual(
        Object.keys(local.properties ?? {}).sort()
      )
    }
  })

  test('grist_apply_spec advertises formula errors grouped per column: a count and a row sample', () => {
    const wire = JSON.stringify(tools.find((t) => t.name === 'grist_apply_spec')?.outputSchema)
    expect(wire).toContain('"count"')
    expect(wire).toContain('"rowIds"')
    expect(wire).not.toContain('"rowId"') // the per-cell shape is gone
  })

  test('grist_apply_spec advertises the row ids an add_records step returns', () => {
    const schema = tools.find((t) => t.name === 'grist_apply_spec')?.outputSchema as
      | {
          properties?: {
            applied?: { items?: { properties?: Record<string, Record<string, unknown>> } }
          }
        }
      | undefined
    const step = schema?.properties?.applied?.items?.properties
    expect(step?.rowIds).toMatchObject({
      type: 'array',
      items: { type: 'number' },
      description: expect.stringContaining('add_records only')
    })
    expect(step?.rowIdRanges).toMatchObject({
      type: 'array',
      items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
      description: expect.stringContaining('[first, last]')
    })
  })

  test('columns gives the axes of a multiseries chart as Grist draws them (ChartView.ts groupSeries)', () => {
    const wire = JSON.stringify(tools.find((t) => t.name === 'grist_apply_spec')?.inputSchema)
    expect(wire).toContain('the first column splits the series and the second is the X axis')
  })

  test('grist_query advertises exactly its two lanes in `via`', () => {
    const schema = tools.find((t) => t.name === 'grist_query')?.outputSchema as
      | { properties?: { via?: { enum?: string[] } } }
      | undefined
    expect(schema?.properties?.via?.enum).toEqual(['records', 'sql'])
  })

  test('read-only tools are exactly the ones that cannot write', () => {
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name)
    expect(readOnly.sort()).toEqual(['grist_get_schema', 'grist_get_workspaces', 'grist_query'])
    for (const t of tools) {
      if (t.annotations?.readOnlyHint) expect(t.annotations.destructiveHint).toBe(false)
    }
    expect(tools.find((t) => t.name === 'grist_apply_spec')?.annotations?.destructiveHint).toBe(
      true
    )
  })
})

describe('tools/call rejections (never reach Grist)', () => {
  test('a malformed argument is an isError result naming the field and the rule', async () => {
    const text = errorText(
      await client.callTool({ name: 'grist_get_schema', arguments: { docId: 'nope' } })
    )
    expect(text).toContain('grist_get_schema')
    expect(text).toContain('Document ID must be 22 Base58 characters')
    expect(text).toContain('docId')
  })

  test('an unknown argument is rejected (strict input), naming the key', async () => {
    const text = errorText(
      await client.callTool({
        name: 'grist_query',
        arguments: { docId: 'aaaaaaaaaaaaaaaaaaaaaa', tableId: 'T', limitt: 5 }
      })
    )
    expect(text).toContain('limitt')
  })

  test('a missing required argument is rejected with the field named', async () => {
    const text = errorText(await client.callTool({ name: 'grist_apply_spec', arguments: {} }))
    expect(text).toContain('docId')
  })

  test('an unknown tool is a protocol error (-32602), not a tool result', async () => {
    // Spec: bad arguments are tool errors the model reads; a tool that does not
    // exist is a request the host got wrong, so it is a JSON-RPC error.
    expect(client.callTool({ name: 'grist_nope', arguments: {} })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('grist_nope')
    })
  })

  test('a malformed grist_apply_spec operation names the path and the valid ops', async () => {
    // The advertised schema is a plain union (strict-mode safe: no oneOf); the
    // validator dispatches on `op`, so the rejection is precise, not "Invalid input".
    const docId = 'aaaaaaaaaaaaaaaaaaaaaa'
    const badOp = errorText(
      await client.callTool({
        name: 'grist_apply_spec',
        arguments: { docId, operations: [{ op: 'add_recordz', tableId: 'T' }] }
      })
    )
    expect(badOp).toContain('operations.0.op')
    expect(badOp).toContain("'add_records'")
    expect(badOp).toContain("'set_page'")
    expect(badOp.length).toBeLessThan(600)

    const badField = errorText(
      await client.callTool({
        name: 'grist_apply_spec',
        arguments: { docId, operations: [{ op: 'remove_records', tableId: 'T', rowIds: ['1'] }] }
      })
    )
    expect(badField).toContain('operations.0.rowIds.0')
    expect(badField).toContain('expected number')

    const unknownKey = errorText(
      await client.callTool({
        name: 'grist_apply_spec',
        arguments: { docId, operations: [{ op: 'remove_table', tableId: 'T', cascade: true }] }
      })
    )
    expect(unknownKey).toContain('Unrecognized key: "cascade"')

    const everyRow = errorText(
      await client.callTool({
        name: 'grist_apply_spec',
        arguments: { docId, operations: [{ op: 'delete_where', tableId: 'T', where: {} }] }
      })
    )
    expect(everyRow).toContain('operations.0.where')
    expect(everyRow).toContain('delete_where needs at least one column in "where"')

    const badWidget = async (widget: Record<string, unknown>) =>
      errorText(
        await client.callTool({
          name: 'grist_apply_spec',
          arguments: {
            docId,
            operations: [{ op: 'create_page', name: 'P', widgets: [{ tableId: 'T', ...widget }] }]
          }
        })
      )
    expect(await badWidget({ widgetType: 'calendar' })).toContain(
      'To keep a calendar that grist_get_schema reported, leave widgetType out'
    )
    const day = { quantity: -1, unit: 'day' }
    for (const min of [[], [day, day, day]])
      expect(await badWidget({ filters: [{ colId: 'Due', min }] })).toContain(
        'A relative date takes one or two periods'
      )

    // The stringified form is parsed before validation, so its errors are just as precise.
    const stringified = errorText(
      await client.callTool({
        name: 'grist_apply_spec',
        arguments: { docId, operations: JSON.stringify([{ op: 'nope' }]) }
      })
    )
    expect(stringified).toContain('operations.0.op')
  })

  test('a list inside a filter list, or an object, is refused by every tool, with the SQL', async () => {
    const docId = 'aaaaaaaaaaaaaaaaaaaaaa'
    for (const value of [[['VIP', 'new']], [['VIP'], null], { gt: 5 }]) {
      const where = { Tags: value }
      const operation = (op: string) => ({ op, tableId: 'T', where, set: {} })
      const [read, update, remove] = await Promise.all(
        [
          { name: 'grist_query', arguments: { docId, tableId: 'T', where } },
          {
            name: 'grist_apply_spec',
            arguments: { docId, operations: [operation('update_where')] }
          },
          {
            name: 'grist_apply_spec',
            arguments: { docId, operations: JSON.stringify([operation('delete_where')]) }
          }
        ].map(async (request) => errorText(await client.callTool(request)))
      )
      for (const text of [read, update, remove]) {
        expect(text).toContain(
          '"where" takes one value for each column (null, a text, a number, true or false), or a flat list'
        )
        expect(text).toContain(
          `${wholeListSql('Contacts', 'Tags')} the lists of exactly those values`
        )
        expect(text).toContain(listMemberSql('Contacts', 'Tags'))
        expect(text).toContain('For a range, or to look inside a list cell, use grist_query sql')
      }
      expect(update).toContain('operations.0.where.Tags')
      expect(remove).toContain('operations.0.where.Tags')
    }
  })

  test('both tools advertise one filter: a scalar, or a flat list of scalars', () => {
    const wire = (name: string) =>
      JSON.stringify(tools.find((tool) => tool.name === name)?.inputSchema)
    const scalars = z.toJSONSchema(WhereFilter, { io: 'input', target: 'draft-7' })
      .additionalProperties as { anyOf: Array<{ anyOf?: unknown[]; items?: unknown }> }
    expect(scalars.anyOf[1]?.items).toEqual(scalars.anyOf[0])
    expect(JSON.stringify(scalars.anyOf[0])).not.toContain('"array"')
    expect(wire('grist_query').split(JSON.stringify(scalars))).toHaveLength(2)
    expect(wire('grist_apply_spec').split(JSON.stringify(scalars))).toHaveLength(3)
    const exceptions = 'A value a read shows may still not find its cell'
    expect(wire('grist_query').split(exceptions)).toHaveLength(2)
    expect(wire('grist_apply_spec').split(exceptions)).toHaveLength(2)
  })

  test('the advertised grist_apply_spec schema never uses oneOf (strict-mode safe)', () => {
    const wire = JSON.stringify(tools.find((t) => t.name === 'grist_apply_spec')?.inputSchema)
    expect(wire).not.toContain('"oneOf"')
    expect(wire).toContain('"anyOf"')
  })

  test('arguments that pass validation reach the core, whose own errors are prefixed by the tool', async () => {
    // Both lanes at once passes the schema (they are optional siblings) and is refused by
    // runQuery before any network call — so this is deterministic with or without Grist.
    const text = errorText(
      await client.callTool({
        name: 'grist_query',
        arguments: { docId: 'aaaaaaaaaaaaaaaaaaaaaa', tableId: 'T', sql: 'select 1' }
      })
    )
    expect(text).toStartWith('grist_query failed: ')
    expect(text).toContain('"sql" cannot be combined with tableId')
  })
})
