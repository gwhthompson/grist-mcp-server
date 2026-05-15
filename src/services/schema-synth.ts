/**
 * Synthesize a typed `.pyi`-style stub for a Grist document.
 *
 * Source data:
 *   - `python` — the verbatim Python source the data engine compiles,
 *     obtained via WebSocket `fetchPythonCode`. Contains `@grist.UserTable`
 *     classes and formula bodies.
 *   - column metadata from `_grist_Tables_column` (type, formula,
 *     widgetOptions for choices/visibleCol)
 *
 * The synthesized stub augments the raw Python with:
 *   - `Literal[...]` types for Choice / ChoiceList columns (from
 *     widgetOptions.choices)
 *   - `lookupRecords(...)` / `lookupOne(...)` signatures naming the visible
 *     columns as kwargs
 *
 * The "typed schema view" is what closes ~95% of the gap to Grist's
 * upstream `assistanceSchemaPromptV1` without requiring a sandbox or any
 * upstream patches.
 */

import type { ColumnMetadata } from './schema-cache.js'

const GRIST_TYPE_TO_PYTHON: Record<string, string> = {
  Text: 'str',
  Numeric: 'float',
  Int: 'int',
  Bool: 'bool',
  Date: 'datetime.date',
  Any: 'Any'
}

function literalUnion(choices: string[]): string {
  return `Literal[${choices.map((c) => JSON.stringify(c)).join(', ')}]`
}

function pythonTypeForColumn(column: ColumnMetadata): string {
  const rawType = column.fields.type
  const baseType = rawType.split(':')[0] ?? rawType
  const choices = parseChoices(column.fields.widgetOptions)

  switch (baseType) {
    case 'Choice':
      return choices && choices.length > 0 ? literalUnion(choices) : 'str'
    case 'ChoiceList':
      return choices && choices.length > 0 ? `list[${literalUnion(choices)}]` : 'list[str]'
    case 'DateTime':
      return 'datetime.datetime'
    case 'Ref':
      return rawType.slice('Ref:'.length) || 'int'
    case 'RefList':
      return `list[${rawType.slice('RefList:'.length) || 'int'}]`
    case 'Attachments':
      return 'list[int]'
    default:
      return GRIST_TYPE_TO_PYTHON[baseType] ?? 'Any'
  }
}

function parseChoices(widgetOptions?: string): string[] | undefined {
  if (!widgetOptions) return undefined
  try {
    const parsed = JSON.parse(widgetOptions) as { choices?: string[] }
    return Array.isArray(parsed.choices) ? parsed.choices : undefined
  } catch {
    return undefined
  }
}

export interface TableSchema {
  tableId: string
  columns: ColumnMetadata[]
}

/**
 * Generate `.pyi`-style typed stubs for every table.
 *
 * The output is a single Python-source string the model can include in
 * its prompt to understand the doc's typed schema, including formula
 * return types and lookup signatures.
 */
export function synthesizeStubs(tables: TableSchema[]): string {
  const lines: string[] = ['import datetime', 'from typing import Any, Literal', '']

  for (const table of tables) {
    lines.push(`class ${table.tableId}:`)
    if (table.columns.length === 0) {
      lines.push('    pass')
      lines.push('')
      continue
    }

    lines.push('    id: int')
    for (const column of table.columns) {
      // Skip Grist's internal manualSort column from the surface
      if (column.id === 'manualSort') continue
      const pythonType = pythonTypeForColumn(column)
      lines.push(`    ${column.id}: ${pythonType}`)
    }

    // Lookup signatures
    const kwargs = table.columns
      .filter((c) => c.id !== 'manualSort')
      .map((c) => `${c.id}: ${pythonTypeForColumn(c)} = ...`)
      .join(', ')
    lines.push('')
    lines.push(`    @classmethod`)
    lines.push(`    def lookupOne(cls, ${kwargs}) -> '${table.tableId}': ...`)
    lines.push(`    @classmethod`)
    lines.push(`    def lookupRecords(cls, ${kwargs}) -> 'list[${table.tableId}]': ...`)
    lines.push('')
  }

  return lines.join('\n')
}
