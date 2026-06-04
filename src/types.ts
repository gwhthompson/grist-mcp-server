export type ResponseFormat = 'json' | 'markdown' | 'concise'

export type DetailLevelWorkspace = 'summary' | 'detailed'
export type DetailLevelTable = 'names' | 'columns' | 'full_schema'

export interface PaginationParams {
  offset?: number
  limit?: number
}

export interface PaginationMetadata {
  total: number
  offset: number
  limit: number
  hasMore: boolean
  nextOffset: number | null
  pageNumber: number
  totalPages: number
  itemsInPage: number
}

export interface MCPToolResponse {
  content: Array<{
    type: 'text'
    text: string
  }>
  structuredContent?: { [x: string]: unknown }
  isError?: boolean
  [key: string]: unknown
}

export interface TruncationInfo {
  truncated: boolean
  itemsReturned: number
  itemsRequested: number
  truncationReason: string
  suggestions: string[]
}

export interface StandardErrorResponse {
  success: false
  error: string
  errorCode?: string
  context?: Record<string, unknown>
  retryable?: boolean
  suggestions?: string[]
  [key: string]: unknown
}

/**
 * User-facing cell value type. Plain arrays are used (not internal Grist markers).
 * Codecs in cell-codecs.ts handle transformation to/from API format.
 */
export type CellValue = null | string | number | boolean | (string | number)[]

export type ColValues = { [colId: string]: CellValue[] }

export type BulkColValues = { [colId: string]: CellValue[] }

declare const HOMOGENEOUS_BRAND: unique symbol
/**
 * A `BulkColValues` proven RECTANGULAR: every column array has the same length (= the row count).
 * The brand sits on the WIRE action types themselves — `BulkUpdateRecordAction.columns` and
 * `BulkAddOrUpdateRecordAction.require`/`.fields`, plus the matching `UserActionTuple` slots — not
 * merely on the builder parameters. So a ragged/unioned column map (the exact mechanism that injects
 * a fabricated `null` into an unnamed column and silently blanks real data) cannot reach the
 * serializer by ANY route: builder call, literal object, or raw tuple. The blanking bug is a COMPILE
 * error. The sole minter is the `homogeneous()` constructor in `services/record-grouping.ts` — the
 * one place the brand may be applied, CI-enforced by `scripts/check-brand-casts.sh`. `BulkAddRecord`
 * is intentionally exempt: for brand-new rows an absent value SHOULD be empty.
 */
export type HomogeneousCols = BulkColValues & { readonly [HOMOGENEOUS_BRAND]: true }

declare const ENCODED_FIELDS_BRAND: unique symbol
/**
 * A per-record `{colId: value}` map that has passed `encodeChecked` — every value was type-validated
 * against its column (rejecting the statically-decidable silent-AltText cases: a digitless string into
 * Numeric/Int, a 32-bit-overflowing Int, an unrecognized string into Bool, a string/non-integer into
 * Ref, a string into RefList) AND list-encoded to the `["L", …]` wire form. The brand sits on the DATA
 * type every record builder consumes — `GristRecordData` (BulkAddRecord), `EncodedUpsertRecord.require`
 * /`.fields`, `EncodedUpdate.fields` — not merely on a function parameter. So an unvalidated literal map
 * cannot reach a builder by ANY route (the #26 lesson applied to FM4): the type-blind silent-AltText is
 * a COMPILE error. The sole minter is `encodeChecked()` in `schemas/cell-codecs.ts`, CI-enforced by
 * `scripts/check-brand-casts.sh`. Orthogonal to `HomogeneousCols`: encode runs per-record BEFORE the
 * rectangular transpose, so a batch is `EncodedFields` first, then `HomogeneousCols`.
 */
export type EncodedFields = { [colId: string]: CellValue } & {
  readonly [ENCODED_FIELDS_BRAND]: true
}

export type SingleColValues = { [colId: string]: CellValue }

// ============================================================================
// UserAction Interfaces (Type-Safe)
// ============================================================================
// These interfaces provide compile-time safety for building user actions.
// They are converted to tuple format by serializeUserAction() before API calls.

/** Base interface for all user actions with discriminant */
interface UserActionBase {
  readonly action: string
}

// --- Record Operations ---

export interface BulkAddRecordAction extends UserActionBase {
  readonly action: 'BulkAddRecord'
  readonly tableId: string
  readonly rowIds: (number | null)[]
  readonly columns: BulkColValues
}

export interface BulkUpdateRecordAction extends UserActionBase {
  readonly action: 'BulkUpdateRecord'
  readonly tableId: string
  readonly rowIds: number[]
  // Branded: an overwrite of existing rows must be rectangular, or it blanks unnamed columns.
  // The brand sits on the WIRE type (not just builder params) so a ragged map cannot reach the
  // serializer by literal object/tuple construction — the only minter is `homogeneous()`.
  readonly columns: HomogeneousCols
}

export interface BulkRemoveRecordAction extends UserActionBase {
  readonly action: 'BulkRemoveRecord'
  readonly tableId: string
  readonly rowIds: number[]
}

/** Options for a keyed upsert (BulkAddOrUpdateRecord). */
export interface UpsertOptions {
  /** Insert a new row when `require` matches nothing (default true). */
  readonly add?: boolean
  /** Overwrite the matched row(s) (default true). */
  readonly update?: boolean
  /**
   * What to do when `require` matches MORE THAN ONE row:
   * - `none` (default): no-op — update nothing, add nothing (safe; surfaces as 0 updated).
   * - `first`: update only the first matched row.
   * - `all`: update every matched row.
   * Verified live (Grist v1.7.13): `none` does not error, it silently skips.
   */
  readonly on_many?: 'first' | 'all' | 'none'
}

export interface BulkAddOrUpdateRecordAction extends UserActionBase {
  readonly action: 'BulkAddOrUpdateRecord'
  readonly tableId: string
  /** Key columns (parallel-array form) used to find existing rows. Non-empty. Branded rectangular. */
  readonly require: HomogeneousCols
  /** Columns written on insert or update (parallel-array form). Branded rectangular. */
  readonly fields: HomogeneousCols
  readonly options: UpsertOptions
}

export interface UpdateRecordAction extends UserActionBase {
  readonly action: 'UpdateRecord'
  readonly tableId: string
  readonly rowId: number
  readonly fields: SingleColValues
}

export interface AddRecordAction extends UserActionBase {
  readonly action: 'AddRecord'
  readonly tableId: string
  readonly rowId: number | null
  readonly fields: SingleColValues
}

// --- Table Operations ---

export interface AddTableAction extends UserActionBase {
  readonly action: 'AddTable'
  readonly tableName: string
  readonly columns: ColumnDefinition[]
}

export interface RenameTableAction extends UserActionBase {
  readonly action: 'RenameTable'
  readonly tableId: string
  readonly newTableId: string
}

export interface RemoveTableAction extends UserActionBase {
  readonly action: 'RemoveTable'
  readonly tableId: string
}

// --- Column Operations ---

export interface AddColumnAction extends UserActionBase {
  readonly action: 'AddColumn'
  readonly tableId: string
  readonly colId: string
  readonly colInfo: ColumnInfo
}

export interface AddHiddenColumnAction extends UserActionBase {
  readonly action: 'AddHiddenColumn'
  readonly tableId: string
  readonly colId: string
  readonly colInfo: ColumnInfo
}

export interface ModifyColumnAction extends UserActionBase {
  readonly action: 'ModifyColumn'
  readonly tableId: string
  readonly colId: string
  readonly updates: Partial<ColumnInfo>
}

export interface RemoveColumnAction extends UserActionBase {
  readonly action: 'RemoveColumn'
  readonly tableId: string
  readonly colId: string
}

export interface RenameColumnAction extends UserActionBase {
  readonly action: 'RenameColumn'
  readonly tableId: string
  readonly oldColId: string
  readonly newColId: string
}

// --- Display Formula Operations ---

export interface SetDisplayFormulaAction extends UserActionBase {
  readonly action: 'SetDisplayFormula'
  readonly tableId: string
  readonly colId: string | null
  readonly fieldRef: number | null
  readonly formula: string
}

// --- Conditional Formatting Operations ---

export interface AddEmptyRuleAction extends UserActionBase {
  readonly action: 'AddEmptyRule'
  readonly tableId: string
  readonly fieldRef: number | null
  readonly colRef: number | null
}

// --- Page/Widget Operations ---

export interface CreateViewSectionAction extends UserActionBase {
  readonly action: 'CreateViewSection'
  readonly tableRef: number
  readonly viewRef: number
  readonly widgetType: string
  // 4th wire slot of CreateViewSection(table_ref, view_ref, section_type, groupby_colrefs, table_id):
  // the engine's groupby column refs (summary/grouping), NOT visibleCols. Plain sections pass null.
  readonly groupbyColRefs: number[] | null
  // 5th slot `table_id`: a FALLBACK table NAME the engine uses ONLY when tableRef is 0/falsy
  // (`if not table_ref: table_ref = AddRawTable(table_id)`). When tableRef is real it is ignored —
  // and the section title is hardcoded '' by the engine, so titles need a follow-up UpdateRecord on
  // _grist_Views_section (live-verified v1.7.13, useractions.py CreateViewSection). NOT a title.
  readonly tableId: string | null
}

// --- Metadata Table Updates ---

export interface UpdateMetadataAction extends UserActionBase {
  readonly action: 'UpdateMetadata'
  readonly metaTableId: string
  readonly rowId: number
  readonly updates: Record<string, unknown>
}

/**
 * Union of all typed user action interfaces.
 * Use this type for building actions in a type-safe way.
 */
export type UserActionObject =
  | BulkAddRecordAction
  | BulkUpdateRecordAction
  | BulkRemoveRecordAction
  | BulkAddOrUpdateRecordAction
  | UpdateRecordAction
  | AddRecordAction
  | AddTableAction
  | RenameTableAction
  | RemoveTableAction
  | AddColumnAction
  | AddHiddenColumnAction
  | ModifyColumnAction
  | RemoveColumnAction
  | RenameColumnAction
  | SetDisplayFormulaAction
  | AddEmptyRuleAction
  | CreateViewSectionAction
  | UpdateMetadataAction

// ============================================================================
// UserAction Tuple Format (Wire Format for Grist API)
// ============================================================================
// This is the tuple format expected by the Grist API.
// Use serializeUserAction() to convert UserActionObject → UserActionTuple.

export type UserActionTuple =
  // Record operations
  | ['BulkAddRecord', string, (number | null)[], BulkColValues]
  | ['BulkUpdateRecord', string, number[], HomogeneousCols]
  | ['BulkRemoveRecord', string, number[]]
  | ['BulkAddOrUpdateRecord', string, HomogeneousCols, HomogeneousCols, UpsertOptions]
  | ['UpdateRecord', string, number, SingleColValues]
  | ['AddRecord', string, number | null, SingleColValues]
  // Table operations
  | ['AddTable', string, ColumnDefinition[]]
  | ['RenameTable', string, string]
  | ['RemoveTable', string]
  // Column operations
  | ['AddColumn', string, string, ColumnInfo]
  | ['AddHiddenColumn', string, string, ColumnInfo]
  | ['ModifyColumn', string, string, Partial<ColumnInfo>]
  | ['RemoveColumn', string, string]
  | ['RenameColumn', string, string, string]
  // Display formula operations
  | ['SetDisplayFormula', string, string | null, number | null, string]
  // Conditional formatting operations
  | ['AddEmptyRule', string, number | null, number | null]
  // Page/Widget operations
  | [
      'CreateViewSection',
      number,
      number,
      string,
      number[] | null /* groupbyColRefs */,
      string | null /* table_id (auto-create fallback name; ignored when tableRef is real) */
    ]
  // Metadata table updates
  | ['UpdateRecord', string, number, Record<string, unknown>]

/**
 * @deprecated Use UserActionObject for type-safe action building.
 * This alias is kept for backward compatibility with existing code.
 */
export type UserAction = UserActionTuple

export type ColumnType =
  | 'Text'
  | 'Numeric'
  | 'Int'
  | 'Bool'
  | 'Date'
  | 'DateTime'
  | 'Choice'
  | 'ChoiceList'
  | 'Ref'
  | 'RefList'
  | 'Attachments'

export interface ColumnInfo {
  type: string

  label?: string

  isFormula?: boolean

  formula?: string

  // GOTCHA: visibleCol is NOT part of widgetOptions - it's a separate DB column
  // Reference: ./docs/reference/grist-database-schema.md line 130
  widgetOptions?: string | { [key: string]: unknown }

  // Stored separately from widgetOptions - not inside the JSON
  // Reference: ./docs/reference/grist-database-schema.md line 138
  visibleCol?: string | number

  // Reference: ./docs/reference/grist-database-schema.md line 181
  rules?: string
}

export interface ColumnDefinition {
  colId: string
  type: string
  label?: string
  isFormula?: boolean
  formula?: string
  widgetOptions?: string | { [key: string]: unknown }
  visibleCol?: string | number
}

export interface WorkspaceInfo {
  id: number
  name: string
  org: string
  orgDomain?: string
  orgName?: string
  access: string
  docs?: DocumentInfo[]
  createdAt?: string
  updatedAt?: string
}

export interface DocumentInfo {
  id: string
  name: string
  workspace?: {
    id: number
    name: string
  }
  access: string
  isPinned?: boolean
  createdAt?: string
  updatedAt?: string
  urlId?: string
  trunkId?: string
  type?: string
  public?: boolean
}

export interface TableInfo {
  id: string
  fields: {
    id: number
    colId: string
    label: string
    type: string
    isFormula: boolean
    formula?: string
    widgetOptions?: string | Record<string, unknown>
  }[]
}

export interface TablesApiResponse {
  tables: TableInfo[]
}

export interface GristRecord {
  id: number
  fields: { [colId: string]: CellValue }
  errors?: { [colId: string]: string }
}

export interface UpsertRecord {
  require: { [colId: string]: CellValue }
  fields: { [colId: string]: CellValue }
}

export interface ApplyRequest {
  actions: UserAction[]
}

export interface ApplyResponse {
  actionNum: number
  actionHash: string | null
  retValues: unknown[]
  isModification: boolean
}

export interface SQLQueryResponse {
  records: Array<{ [key: string]: CellValue }>
  tableId?: string
}

export interface RecordsResponse {
  records: GristRecord[]
}

/**
 * Response from PUT /docs/{docId}/tables/{tableId}/records (BulkAddOrUpdateRecord).
 *
 * Shape matches `BulkAddOrUpdateRecordResult` in grist-core v1.7.13
 * (`app/plugin/DocApiTypes.ts`). Minimum supported Grist version is 1.7.13.
 *
 * - recordIds[i] is the IDs of records the i-th input row's `require` matched.
 *   Order matches the input record order. Inner array may be empty (no match
 *   and `noadd`), single (most cases), or multiple (`onMany: "all"`).
 * - addRecordIds is the flat list of IDs that were newly created. No ordering
 *   guarantee, no mapping to input rows (each input creates at most one).
 * - updateRecordIds[i] is the IDs of records the i-th input row updated.
 *   No ordering guarantee within each inner array.
 */
export interface UpsertResponse {
  recordIds: number[][]
  addRecordIds: number[]
  updateRecordIds: number[][]
}
