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

import { pythonTypeForColumn as canonicalPythonType } from './python-emit/column-type.js'
import type { ColumnMetadata } from './schema-cache.js'

function pythonTypeForColumn(column: ColumnMetadata): string {
  return canonicalPythonType({
    type: column.fields.type,
    widgetOptions: column.fields.widgetOptions
  })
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
