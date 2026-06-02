import type { z } from 'zod'
import { GristError } from './GristError.js'

/**
 * Suggestion rule: pattern matcher + suggestions to add.
 */
interface SuggestionRule {
  match: (field: string, constraint: string) => boolean
  suggestions: string[]
}

/**
 * Table-driven suggestion rules for validation errors.
 * Each rule has a match function and associated suggestions.
 */
const SUGGESTION_RULES: SuggestionRule[] = [
  {
    match: (f) => f === 'docid' || f.includes('documentid'),
    suggestions: [
      'Use grist_get_workspaces to find valid document IDs (it surfaces docs[] per workspace)',
      'Document IDs are 22-character Base58 strings (e.g., "aKt7TZe8YGLp3ak8bDL8TZ")'
    ]
  },
  {
    match: (f) => f === 'tableid' || f.includes('tablename'),
    suggestions: [
      'Use grist_get_schema with the docId to list available tables',
      'Table names must start with uppercase and use Python identifier rules'
    ]
  },
  {
    match: (f, c) => f === 'name' && c.includes('required'),
    suggestions: [
      'Table name is required: {"name": "Tasks", "columns": [...]}',
      'Alias: {"tableId": "Tasks", ...} also accepted'
    ]
  },
  {
    match: (f) => f === 'colid' || f.includes('columnid') || f.includes('column'),
    suggestions: [
      'Use grist_get_schema with the docId to see column names',
      'Column names follow Python identifier rules (letters, numbers, underscores)',
      'Column format: {"colId": "Name", "type": "Text"}'
    ]
  },
  {
    match: (f) => f === 'rowid' || f.includes('rowids'),
    suggestions: ['Row IDs are positive integers assigned by Grist']
  },
  {
    match: (f) => f === 'workspaceid',
    suggestions: [
      'Use grist_get_workspaces to find valid workspace IDs',
      'Workspace IDs are positive integers'
    ]
  },
  {
    match: (f) => f.includes('widgetoptions'),
    suggestions: [
      'Use grist_get_schema with the docId to see existing column definitions and widget options'
    ]
  },
  {
    match: (f) => f === 'type' || f.includes('columntype'),
    suggestions: [
      'Valid column types: Text, Numeric, Int, Bool, Date, DateTime, Choice, ChoiceList, Ref:TableName, RefList:TableName'
    ]
  },
  {
    match: (f, c) => f === 'records' && c.includes('array'),
    suggestions: ['Records must be an array: [{"Name": "Alice"}, {"Name": "Bob"}]']
  }
]

export class ValidationError extends GristError {
  constructor(
    public readonly field: string,
    public readonly value: unknown,
    public readonly constraint: string,
    context?: Record<string, unknown>,
    public readonly schemaHint?: string
  ) {
    super(`Validation failed for ${field}: ${constraint}`, 'VALIDATION_ERROR', {
      ...context,
      field,
      value,
      constraint
    })
  }

  toUserMessage(): string {
    const valueStr = typeof this.value === 'string' ? `"${this.value}"` : JSON.stringify(this.value)

    const hint = this.schemaHint ? `\n\n${this.schemaHint}` : ''

    return (
      `Invalid value for parameter '${this.field}'\n\n` +
      `Constraint: ${this.constraint}\n` +
      `Received: ${valueStr}\n\n` +
      `Please check the parameter documentation and provide a valid value.${hint}`
    )
  }

  isRetryable(): boolean {
    return false
  }

  getSuggestions(): string[] {
    const suggestions: string[] = []
    const fieldLower = this.field.toLowerCase()
    const constraintLower = this.constraint.toLowerCase()

    // Apply matching rules
    for (const rule of SUGGESTION_RULES) {
      if (rule.match(fieldLower, constraintLower)) {
        suggestions.push(...rule.suggestions)
      }
    }

    // Generic fallback
    if (suggestions.length === 0) {
      suggestions.push(
        `Check the tool's parameter documentation for "${this.field}" and provide a valid value`
      )
    }

    return suggestions
  }

  static fromZodError(
    error: z.ZodError,
    field: string = 'unknown',
    toolName?: string
  ): ValidationError {
    const issues = error.issues || []
    const firstIssue = issues[0]
    const schemaHint = toolName
      ? `See the documentation for ${toolName} for full parameter details.`
      : undefined

    if (firstIssue) {
      const path = firstIssue.path.join('.')
      const received = 'received' in firstIssue ? firstIssue.received : undefined
      return new ValidationError(
        path || field,
        received,
        firstIssue.message,
        { zodIssues: issues },
        schemaHint
      )
    }

    return new ValidationError(
      field,
      undefined,
      error.message || 'Validation failed',
      undefined,
      schemaHint
    )
  }
}
