/**
 * Grist column type → Python type representation.
 *
 * Ported verbatim from `formula_prompt.column_type` + `formula_prompt.choices`
 * (vendored at `src/vendor/grist-core/formula_prompt.py:17-51`). The mapping
 * is what Grist's own AI assistant feeds to the LLM — keep this in sync.
 *
 * Sample-based `Any` inference (`values_type` at formula_prompt.py:54-86)
 * is NOT ported here — it requires runtime cell sampling. Callers wanting
 * inferred-from-values typing should opt in via `includeInferredTypes` on
 * `grist_get_schema` and sample cells separately.
 */

export interface ColumnMeta {
  /** Grist column type string, e.g. "Text", "Ref:Companies", "Choice". */
  type: string
  /** Raw JSON from `_grist_Tables_column.widgetOptions`. */
  widgetOptions?: string
}

const BASIC_TYPE_MAP: Readonly<Record<string, string>> = {
  Text: 'str',
  Numeric: 'float',
  Int: 'int',
  Bool: 'bool',
  Date: 'datetime.date',
  DateTime: 'datetime.datetime',
  Any: 'Any',
  Attachments: 'Any'
}

/**
 * Map a Grist column to its Python type representation.
 *
 * Examples (golden cases from test_formula_prompt.py):
 *   Text → 'str'
 *   Numeric → 'float'
 *   Ref:Table2 → 'Table2'
 *   RefList:Table2 → 'list[Table2]'
 *   Choice {choices: ['a','b','c']} → "Literal['a', 'b', 'c']"
 *   ChoiceList {choices: ['x','y','z']} → "tuple[Literal['x', 'y', 'z'], ...]"
 */
export function pythonTypeForColumn(col: ColumnMeta): string {
  const colonIdx = col.type.indexOf(':')
  const base = colonIdx === -1 ? col.type : col.type.slice(0, colonIdx)
  const arg = colonIdx === -1 ? '' : col.type.slice(colonIdx + 1)

  if (base === 'Ref') return arg
  if (base === 'RefList') return `list[${arg}]`
  if (col.type === 'Choice') return literalForChoices(col.widgetOptions)
  if (col.type === 'ChoiceList') return `tuple[${literalForChoices(col.widgetOptions)}, ...]`

  return BASIC_TYPE_MAP[base] ?? 'Any'
}

/**
 * Parse a column's widgetOptions JSON for its `choices` array and emit the
 * Python `Literal[...]` form. Falls back to `'str'` if widgetOptions is
 * missing, malformed, or has no choices — matches Python str repr (single quotes).
 */
export function literalForChoices(widgetOptions: string | undefined): string {
  if (!widgetOptions) return 'str'
  try {
    const parsed = JSON.parse(widgetOptions) as { choices?: unknown }
    if (Array.isArray(parsed.choices)) {
      const items = parsed.choices.map((c) => pythonRepr(c)).join(', ')
      return `Literal[${items}]`
    }
  } catch {
    // fall through
  }
  return 'str'
}

/**
 * Match Python's default str repr for primitives.
 * Strings use single quotes; backslashes and single quotes are escaped.
 */
function pythonRepr(value: unknown): string {
  if (typeof value === 'string') {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  }
  if (value === null) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}
