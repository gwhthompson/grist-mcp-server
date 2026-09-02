#!/usr/bin/env tsx
/**
 * CI lint for Anthropic strict-mode JSON Schema compatibility.
 *
 * When `strict: true` is set on a tool definition, the model is grammar-
 * constrained to emit only valid tool inputs. The grammar uses a subset of
 * JSON Schema; features outside that subset are rejected. This script walks
 * every tool's input schema and flags unsupported keywords so we don't
 * silently break strict-mode clients.
 *
 * Disallowed features (per Anthropic docs, re-verified 2026-09-01 at
 * platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations):
 *   - oneOf / discriminated unions (use anyOf; validate with a discriminated twin
 *     if precise errors matter — see ApplySpecValidator)
 *   - minimum / maximum / exclusiveMinimum / exclusiveMaximum / multipleOf
 *   - minLength / maxLength
 *   - minItems / maxItems
 *   - pattern
 *   - recursive $ref
 *
 * Where Zod produces these for natural reasons (e.g. `z.string().min(1)`),
 * the constraint is restated in `.describe()` instead, and the schema-level
 * constraint dropped.
 */

import { z } from 'zod'
import { APPLY_SPEC_TOOL, ApplySpecSchema } from '../src/tools/apply-spec.js'
import { GET_WORKSPACES_TOOL, GetWorkspacesSchema } from '../src/tools/discovery.js'
import { CREATE_DOCUMENT_TOOL, CreateDocumentSchema } from '../src/tools/documents.js'
import { GET_SCHEMA_TOOL, GetSchemaSchema } from '../src/tools/get-schema.js'
import { QUERY_TOOL, QuerySchema } from '../src/tools/query.js'

// The audited surface: every input schema src/index.ts registers. Listed here
// rather than read off a registry, because there is no registry — index.ts wires
// these same five pairs by hand.
const TOOLS = [
  { name: GET_WORKSPACES_TOOL.name, inputSchema: GetWorkspacesSchema },
  { name: CREATE_DOCUMENT_TOOL.name, inputSchema: CreateDocumentSchema },
  { name: GET_SCHEMA_TOOL.name, inputSchema: GetSchemaSchema },
  { name: QUERY_TOOL.name, inputSchema: QuerySchema },
  { name: APPLY_SPEC_TOOL.name, inputSchema: ApplySpecSchema }
] as const

const DISALLOWED_KEYWORDS = new Set([
  'oneOf',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern'
])

interface Violation {
  tool: string
  path: string
  keyword: string
  hint?: string
}

// JS safe-integer bounds — Zod 4 emits these on every z.number().int() as
// type markers, not real constraints. Treat them as integer-type metadata.
const SAFE_INT_MAX = Number.MAX_SAFE_INTEGER
const SAFE_INT_MIN = Number.MIN_SAFE_INTEGER

function isSafeIntegerMarker(parent: Record<string, unknown>, key: string): boolean {
  const value = parent[key]
  if (typeof value !== 'number') return false
  if (parent.type !== 'integer') return false
  return (
    (key === 'minimum' && value === SAFE_INT_MIN) ||
    (key === 'maximum' && value === SAFE_INT_MAX)
  )
}

function walk(node: unknown, path: string, violations: Violation[], tool: string): void {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((child, i) => walk(child, `${path}[${i}]`, violations, tool))
    return
  }

  const obj = node as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (DISALLOWED_KEYWORDS.has(key) && !isSafeIntegerMarker(obj, key)) {
      violations.push({
        tool,
        path: `${path}.${key}`,
        keyword: key,
        hint:
          key === 'oneOf'
            ? 'Use anyOf + a discriminator literal instead.'
            : 'Restate the constraint in .describe() and drop the schema-level keyword.'
      })
    }
    walk(obj[key], `${path}.${key}`, violations, tool)
  }
}

function main(): number {
  const violations: Violation[] = []

  for (const tool of TOOLS) {
    const jsonSchema = z.toJSONSchema(tool.inputSchema, {
      reused: 'inline',
      io: 'input',
      target: 'draft-7'
    })
    walk(jsonSchema, '', violations, tool.name)
  }

  if (violations.length === 0) {
    console.log(`✓ All ${TOOLS.length} tool input schemas are strict-mode compatible.`)
    return 0
  }

  console.error(`✗ Found ${violations.length} strict-mode violation(s):\n`)
  for (const v of violations) {
    console.error(`  ${v.tool}: ${v.keyword} at ${v.path}`)
    if (v.hint) console.error(`    → ${v.hint}`)
  }
  console.error('')
  console.error(
    'See https://docs.claude.com/en/docs/build-with-claude/tool-use/strict-tool-use for details.'
  )
  return 1
}

process.exit(main())
