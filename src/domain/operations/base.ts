/**
 * Shared utilities for domain operations.
 */

import type { ColumnMetadata } from '../../services/schema-cache.js'

/** Map of column ID to column type string (e.g., 'Text', 'Date', 'Ref:Contacts') */
export type ColumnTypeMap = Map<string, string>

/** Build a column type map from column metadata. */
export function buildColumnTypeMap(columns: ColumnMetadata[]): ColumnTypeMap {
  return new Map(columns.map((c) => [c.id, c.fields.type]))
}
