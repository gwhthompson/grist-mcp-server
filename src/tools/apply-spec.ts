/**
 * grist_apply_spec — declarative, validated, reversible document mutation.
 *
 * One tool, three modes:
 *  - apply (default): run an ordered list of operations against the doc. Mutation
 *    goes over the hardened REST POST /apply path (rate-limit, retry, size guard,
 *    encoding-error detection + the encodeChecked type-validate + pre-encode). Each
 *    op is its own atomic /apply; the engine does NOT make multiple applies
 *    transactional, so on a mid-spec failure we best-effort COMPENSATING-UNDO the
 *    applies that already committed and report partial:true. The success result
 *    carries an undoToken (ordered actionNum+hash list) for later reversal.
 *  - validate: run the SAME operations on a throwaway fork (REST /copy → apply →
 *    typed breadth-scan + WS getFormulaError depth → DELETE fork in finally) and
 *    return a classified report. Nothing touches the real doc.
 *  - undo: best-effort inverse replay of a prior apply via its undoToken. This is
 *    NOT a transaction — it reverts rows/cols it created (losing any intervening
 *    edits) and skips already-deleted ones. WS applyUserActionsById, oldest-first.
 *
 * WS (grist-ws.ts withDoc) is a narrow specialist used only for getFormulaError
 * (validate depth) and applyUserActionsById (undo) — the two RPCs REST can't do.
 *
 * Every wire behaviour here is proven live against Grist v1.7.13
 * (.claude/research/wire-validation-results.md).
 */

import { z } from 'zod'
import { buildColumnTypeMap } from '../domain/operations/base.js'
import type { ToolContext, ToolDefinition } from '../registry/types.js'
import { ApplyResponseSchema, CellValueInputSchema } from '../schemas/api-responses.js'
import {
  encodeChecked,
  encodeForApi,
  resolveColumnType,
  validateForColumn
} from '../schemas/cell-codecs.js'
import { ColIdSchema, DocIdSchema, ResponseFormatSchema, TableIdSchema } from '../schemas/common.js'
import {
  buildAddColumnAction,
  buildAddTableAction,
  buildBulkAddOrUpdateRecordAction,
  buildBulkAddRecordAction,
  buildBulkRemoveRecordAction,
  buildCreateViewSectionAction,
  buildModifyColumnAction,
  buildRemoveColumnAction,
  buildRemoveTableAction,
  buildRenameColumnAction,
  buildRenameTableAction,
  buildSetDisplayFormulaAction,
  buildUpdateColumnMetadataAction,
  buildUpdateMetadataAction
} from '../services/action-builder.js'
import { serializeUserActions } from '../services/action-serializer.js'
import { withDoc } from '../services/grist-ws.js'
import { groupUpdateRecords, groupUpsertRecords, homogeneous } from '../services/record-grouping.js'
import { toColId, toDocId, toRowId, toTableId } from '../types/advanced.js'
import type {
  ApplyResponse,
  BulkColValues,
  CellValue,
  HomogeneousCols,
  UpsertOptions,
  UserActionObject
} from '../types.js'
import { assertRetValueEnvelope } from '../validators/apply-response.js'
import { defineStandardTool } from './factory/index.js'

const REF_TYPE_RE = /^(?:Ref|RefList):(.+)$/

/** `Ref:People` / `RefList:People` → `People`; otherwise null. */
function referencedTableId(type: string): string | null {
  return REF_TYPE_RE.exec(type)?.[1] ?? null
}

// ─────────────────────────────────────────────────────────────────────────────
// Input schema — flat ordered `operations` z.union + top-level `mode`.
// Strict-mode rules (scripts/lint-strict-mode-schemas.ts): z.union ONLY (no
// discriminatedUnion → oneOf); NO .min/.max/.regex (constraints live in
// .describe()); .int() is safe; NO root .refine (cross-field checks in execute()).
// ─────────────────────────────────────────────────────────────────────────────

const Cell = CellValueInputSchema
const RecordFields = z
  .record(z.string(), Cell)
  .describe(
    'Column-named natural values, e.g. {"Name":"Alice","Due":"2026-01-31","Tags":["a","b"]}'
  )

/** One column shape, shared by add_table / add_column; modify_column uses .partial(). */
const ColumnDef = z.strictObject({
  colId: ColIdSchema,
  type: z
    .string()
    .describe(
      'Grist type: Text, Numeric, Int, Bool, Date, DateTime, Choice, ChoiceList, ' +
        'Ref:TableId, RefList:TableId, Attachments. Omit → Text (or Any for a formula). ' +
        'Required when you also set visibleCol or choices.'
    )
    .optional(),
  label: z.string().optional(),
  formula: z
    .string()
    .describe('Python formula. Its presence implies a formula column unless isFormula:false.')
    .optional(),
  isFormula: z.boolean().optional(),
  choices: z
    .array(z.string())
    .describe('Choice/ChoiceList only: allowed values in natural form like ["Open","Closed"].')
    .optional(),
  visibleCol: ColIdSchema.describe(
    'Ref/RefList ONLY: the colId IN THE REFERENCED TABLE to display (e.g. "Name"). ' +
      'Pass the readable column name, never a number. The tool wires gristHelper_Display ' +
      'via SetDisplayFormula. Do NOT nest this inside widgetOptions.'
  ).optional(),
  widgetOptions: z
    .record(z.string(), z.unknown())
    .describe('Raw widgetOptions object. Must NOT contain visibleCol (use the top-level field).')
    .optional()
})

const WhereFilter = z
  .record(z.string(), z.union([Cell, z.array(Cell)]))
  .describe('Equality / IN filter: column → value, or column → [acceptable values].')

// Bounded (2-level) page layout. Grist arranges widgets in a box tree whose orientation ALTERNATES
// with depth (the outer stack is vertical; one level in flips to horizontal), so we expose exactly the
// common case: a vertical stack of rows, where any row may hold several widgets side-by-side. Deeper
// nesting / size weighting is intentionally out of scope (kept non-recursive → strict-mode-clean: a
// recursive z.lazy schema emits a $ref the strict-mode grammar rejects).
const LayoutRow = z.union([
  z.strictObject({
    widget: z
      .number()
      .int()
      .describe(
        'A single widget filling this row. In create_page: the 0-based index into this op’s ' +
          '`widgets`. In set_layout: an existing sectionRef on the page.'
      )
  }),
  z.strictObject({
    columns: z
      .array(z.number().int())
      .describe(
        'Two or more widgets placed side-by-side, left→right (same ids as `widget`). A row of one ' +
          'is fine but prefer `widget` for that.'
      )
  })
])

const operation = z.union([
  // ── TABLE ──
  z.strictObject({
    op: z.literal('add_table'),
    tableId: TableIdSchema,
    columns: z
      .array(ColumnDef)
      .describe('At least one column. Do NOT include manualSort — Grist adds it.')
  }),
  z.strictObject({
    op: z.literal('rename_table'),
    tableId: TableIdSchema,
    newTableId: TableIdSchema
  }),
  z
    .strictObject({ op: z.literal('remove_table'), tableId: TableIdSchema })
    .describe(
      'HARD delete: schema + all rows + dependent Refs nulled. Reversible only via the undo token.'
    ),
  // ── COLUMN ──
  z.strictObject({ op: z.literal('add_column'), tableId: TableIdSchema, column: ColumnDef }),
  z.strictObject({
    op: z.literal('modify_column'),
    tableId: TableIdSchema,
    colId: ColIdSchema,
    changes: ColumnDef.partial().describe(
      'Fields to change. Include type if changing widgetOptions/visibleCol/choices.'
    )
  }),
  z.strictObject({
    op: z.literal('rename_column'),
    tableId: TableIdSchema,
    colId: ColIdSchema,
    newColId: ColIdSchema
  }),
  z.strictObject({ op: z.literal('remove_column'), tableId: TableIdSchema, colId: ColIdSchema }),
  // ── RECORDS ──
  z.strictObject({
    op: z.literal('add_records'),
    tableId: TableIdSchema,
    records: z.array(RecordFields).describe('At least one record; column-named natural values.')
  }),
  z.strictObject({
    op: z.literal('update_records'),
    tableId: TableIdSchema,
    updates: z
      .array(
        z.strictObject({
          id: z.number().int().describe('existing positive rowId'),
          fields: RecordFields
        })
      )
      .describe('At least one update.')
  }),
  z.strictObject({
    op: z.literal('remove_records'),
    tableId: TableIdSchema,
    rowIds: z
      .array(z.number().int())
      .describe('Positive rowIds to delete. Keep batches reasonable (≤500 recommended).')
  }),
  // ── KEYED UPSERT (its own apply — cannot share with schema changes) ──
  z.strictObject({
    op: z.literal('upsert_records'),
    tableId: TableIdSchema,
    records: z
      .array(
        z.strictObject({
          require: RecordFields.describe(
            'Key columns used to find the existing row. Must be non-empty.'
          ),
          fields: RecordFields.describe('Columns written on insert or update.')
        })
      )
      .describe(
        'Each row: {require, fields}. Compiles to BulkAddOrUpdateRecord (its own atomic apply).'
      ),
    onMissing: z
      .enum(['add', 'skip'])
      .describe('add (default): insert when no match. skip: update-only.')
      .optional(),
    onMatch: z
      .enum(['update', 'skip'])
      .describe('update (default): overwrite the match. skip: insert-only.')
      .optional(),
    onMany: z
      .enum(['none', 'first', 'all'])
      .describe('When a key matches >1 row: none (default, no-op) | first | all.')
      .optional()
  }),
  // ── CONDITIONAL (server-side filter → mutate) ──
  z.strictObject({
    op: z.literal('update_where'),
    tableId: TableIdSchema,
    where: WhereFilter,
    set: RecordFields,
    maxRows: z.number().int().describe('Safety cap on rows touched. Default 1000.').optional(),
    dryRun: z
      .boolean()
      .describe(
        'Preview: count the rows `where` matches and write NOTHING. Cheap (one filter read, no fork — ' +
          'unlike mode:"validate"). The step reports `matched`.'
      )
      .optional()
  }),
  z.strictObject({
    op: z.literal('delete_where'),
    tableId: TableIdSchema,
    where: WhereFilter,
    maxRows: z.number().int().describe('Safety cap. Default 1000.').optional(),
    dryRun: z
      .boolean()
      .describe(
        'Preview: count the rows `where` matches and delete NOTHING. Cheap (one filter read, no fork). ' +
          'The step reports `matched`.'
      )
      .optional()
  }),
  // ── PAGES (views / widgets) ── each is its own atomic /apply, grouped into one undo token.
  z.strictObject({
    op: z.literal('rename_page'),
    viewRef: z
      .number()
      .int()
      .describe(
        'The page id (a _grist_Views rowId): resolvedViewRef from a prior create_page, or from ' +
          'grist_get_schema with includePages.'
      ),
    name: z.string().describe('New page title shown in the document nav tree.')
  }),
  z
    .strictObject({
      op: z.literal('remove_page'),
      viewRef: z.number().int().describe('The page id to delete (a _grist_Views rowId).')
    })
    .describe(
      'HARD delete of a page and ALL its widgets (the underlying DATA tables are untouched — only the ' +
        'view/layout). Reversible only via the undo token.'
    ),
  z
    .strictObject({
      op: z.literal('create_page'),
      name: z.string().describe('Page title shown in the document nav tree.'),
      widgets: z
        .array(
          z.strictObject({
            tableId: TableIdSchema.describe('The existing data table this widget shows.'),
            widgetType: z
              .enum(['grid', 'card', 'card_list', 'form'])
              .describe(
                'grid (table, default) | card (single record) | card_list (cards) | form. ' +
                  'Charts are not yet supported here.'
              )
              .optional(),
            title: z
              .string()
              .describe('Widget header. Omit → Grist shows the table name.')
              .optional()
          })
        )
        .describe(
          'At least one widget, created in order. Each shows an EXISTING table — create tables first ' +
            'with add_table (same spec, earlier op).'
        ),
      layout: z
        .array(LayoutRow)
        .describe(
          'Optional arrangement; leaves are 0-based indexes into `widgets`. Every widget must appear ' +
            'exactly once. Omit → a vertical stack in widget order.'
        )
        .optional()
    })
    .describe(
      'Create a new page (view) and its widgets in one reversible operation. Resolves each table, mints ' +
        'the page + sections, then sets the name, titles and layout. Returns resolvedViewRef + ' +
        'resolvedSectionRefs (use them with set_layout / rename_page / remove_page).'
    ),
  z
    .strictObject({
      op: z.literal('set_layout'),
      viewRef: z
        .number()
        .int()
        .describe('The page id whose widgets to rearrange (a _grist_Views rowId).'),
      layout: z
        .array(LayoutRow)
        .describe(
          'New arrangement; leaves are existing sectionRefs on this page (from grist_get_schema ' +
            'includePages, or a create_page result). Must list every section on the page exactly once.'
        )
    })
    .describe('Rearrange the widgets already on a page. Does not add or remove widgets.')
])

export const ApplySpecSchema = z.strictObject({
  docId: DocIdSchema,
  mode: z
    .enum(['apply', 'validate', 'undo'])
    .describe(
      'apply (default): mutate the doc. validate: dry-run the SAME operations on a throwaway fork and ' +
        'return a classified report — nothing touches the real doc. undo: best-effort revert a prior apply.'
    )
    .optional(),
  operations: z
    .array(operation)
    .describe(
      'Ordered, heterogeneous operations, executed top-to-bottom. Each is its own atomic /apply; the spec ' +
        'is NOT transactional across operations, but a mid-spec failure triggers best-effort compensating-undo. ' +
        'Required for mode apply/validate; ignored for mode undo.'
    )
    .optional(),
  undoToken: z
    .strictObject({
      actionNums: z
        .array(z.number().int())
        .describe('From a prior apply, OLDEST-FIRST. The engine reverses internally.'),
      actionHashes: z.array(z.string()).describe('Parallel to actionNums, same order.')
    })
    .describe(
      'Returned by a prior apply. Required when mode is undo. Best-effort inverse replay, not a DB rollback.'
    )
    .optional(),
  response_format: ResponseFormatSchema
})

export type ApplySpecInput = z.infer<typeof ApplySpecSchema>
type Operation = z.infer<typeof operation>
type ColumnDefInput = z.infer<typeof ColumnDef>

// ─────────────────────────────────────────────────────────────────────────────
// Output schema
// ─────────────────────────────────────────────────────────────────────────────

const AppliedStepSchema = z.object({
  opIndex: z.number(),
  op: z.string(),
  actionNum: z.number(),
  actionHash: z.string().nullable(),
  summary: z.string(),
  // `isModification` from the /apply envelope: false ⇒ the engine stored nothing
  // (e.g. an update whose submitted values already matched). Reliable for updates;
  // NOT trustworthy for removes (true even when ids were already absent), so it is
  // only emitted for ops where it is meaningful.
  modified: z.boolean().optional(),
  // Upsert only: input records the engine resolved to NO write (recordIds[i] === []),
  // i.e. multi-match under onMany:none, or onMissing/onMatch:skip. Derived from the
  // retValue, not a guess — 0 is omitted.
  skipped: z.number().optional(),
  // Conditional ops (update_where/delete_where) only: how many rows the filter matched.
  // Always present for those ops (incl. dryRun previews and 0-match); the defining metric.
  matched: z.number().optional(),
  // True on a dryRun preview step (nothing was written). Set explicitly so the top-level
  // accounting never confuses a 0-match preview with a genuine 0-match no-op.
  dryRun: z.boolean().optional(),
  // FM7: the id Grist actually assigned, read off the retValue. Differs from the requested id when
  // the engine collision-suffixes (AddTable "People" → "People2", AddColumn "Foo" → "Foo2"). Present
  // on add_table / add_column / rename_* so a report never claims an id the engine silently changed.
  resolvedTableId: z.string().optional(),
  resolvedColId: z.string().optional(),
  // Pages: the engine-minted page id (create_page) and widget/section ids (create_page/add_widgets),
  // read off CreateViewSection retValues — the pages analogue of resolvedTableId/resolvedColId.
  resolvedViewRef: z.number().optional(),
  resolvedSectionRefs: z.array(z.number()).optional()
})

const FormulaErrorSchema = z.object({
  tableId: z.string(),
  colId: z.string(),
  rowId: z.number(),
  name: z.string(),
  message: z.string(),
  traceback: z.string()
})

export const ApplySpecOutputSchema = z.object({
  success: z.boolean(),
  mode: z.enum(['apply', 'validate', 'undo']),
  docId: z.string(),
  applied: z.array(AppliedStepSchema).optional(),
  undoToken: z
    .object({ actionNums: z.array(z.number()), actionHashes: z.array(z.string()) })
    .optional(),
  partial: z.boolean().optional(),
  failedOpIndex: z.number().optional(),
  reverted: z
    .object({ attempted: z.boolean(), reverted: z.boolean(), note: z.string() })
    .optional(),
  validation: z
    .object({
      ok: z.boolean(),
      structuralError: z.string().nullable(),
      formulaErrors: z.array(FormulaErrorSchema),
      scannedTables: z.array(z.string())
    })
    .optional(),
  undoResult: z
    .object({ reverted: z.boolean(), undoSemantics: z.string(), warning: z.string() })
    .optional(),
  atomicityNote: z.string().optional(),
  message: z.string()
})

interface AppliedStep {
  opIndex: number
  op: string
  actionNum: number
  actionHash: string | null
  summary: string
  modified?: boolean
  skipped?: number
  matched?: number
  dryRun?: boolean
  resolvedTableId?: string
  resolvedColId?: string
  resolvedViewRef?: number
  resolvedSectionRefs?: number[]
}

interface ApplySpecOutput {
  success: boolean
  mode: 'apply' | 'validate' | 'undo'
  docId: string
  applied?: AppliedStep[]
  undoToken?: { actionNums: number[]; actionHashes: string[] }
  partial?: boolean
  failedOpIndex?: number
  reverted?: { attempted: boolean; reverted: boolean; note: string }
  validation?: {
    ok: boolean
    structuralError: string | null
    formulaErrors: Array<{
      tableId: string
      colId: string
      rowId: number
      name: string
      message: string
      traceback: string
    }>
    scannedTables: string[]
  }
  undoResult?: { reverted: boolean; undoSemantics: string; warning: string }
  atomicityNote?: string
  message: string
}

const DEFAULT_MAX_ROWS = 1000
const GRIST_OBJ_CODE = /^[ELRrOPUVSCDd]$/ // GristObjCode markers — reject error/censored sentinels on input

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Reject Grist error/censored sentinel tuples copied from a read straight into a write. */
function assertNoSentinels(fields: Record<string, unknown>, where: string): void {
  for (const [colId, value] of Object.entries(fields)) {
    if (Array.isArray(value) && typeof value[0] === 'string' && GRIST_OBJ_CODE.test(value[0])) {
      const marker = value[0]
      // Natural list/ref values are NOT marked on input (the user passes ["a","b"], not ["L","a","b"]).
      throw new Error(
        `Column "${colId}" in ${where} looks like a Grist wire sentinel ${JSON.stringify(value)} ` +
          `(marker "${marker}"). That is a value read back FROM Grist (e.g. ["E",…] error or ["C"] censored), ` +
          `not an input. Provide a real value — e.g. a plain array ["a","b"] for a list column.`
      )
    }
  }
}

/** Fold a ColumnDef into the action-builder's ColumnInfo (choices → widgetOptions; visibleCol handled separately). */
function colDefToColumnInfo(def: Partial<ColumnDefInput>): Record<string, unknown> {
  const widgetOptions: Record<string, unknown> = { ...(def.widgetOptions ?? {}) }
  if (def.choices) widgetOptions.choices = def.choices
  const info: Record<string, unknown> = {}
  if (def.type !== undefined) info.type = def.type
  if (def.label !== undefined) info.label = def.label
  if (def.formula !== undefined) info.formula = def.formula
  if (def.isFormula !== undefined) info.isFormula = def.isFormula
  if (Object.keys(widgetOptions).length > 0) info.widgetOptions = widgetOptions
  return info
}

/**
 * Build a Grist filter ({col:[encoded vals]}) from a where clause, validating each value against its
 * column type (FM6). The records filter compares against the STORED value, so a bare display string
 * against a Ref column — or a digitless string against Numeric, an unrecognized string against Bool —
 * can never match: a SILENT 0-match that reads like "no such rows". We reuse the same `validateForColumn`
 * the write path uses (its "won't compute, sort, or filter" message applies here verbatim) to turn that
 * into an actionable throw, and reject an unknown filter column outright (a typo also 0-matches silently).
 */
function buildFilter(
  where: Record<string, CellValue | CellValue[]>,
  types: Map<string, string>,
  tableId: string
): Record<string, unknown[]> {
  const filter: Record<string, unknown[]> = {}
  for (const [col, val] of Object.entries(where)) {
    const type = resolveColumnType(col, types, tableId)
    const vals = Array.isArray(val) ? val : [val]
    filter[col] = vals.map((v) => {
      validateForColumn(col, v, type, 'filter')
      return encodeForApi(v, type)
    })
  }
  return filter
}

async function columnTypesFor(
  ctx: ToolContext,
  docId: string,
  tableId: string
): Promise<Map<string, string>> {
  const columns = await ctx.schemaCache.getFreshColumns(toDocId(docId), toTableId(tableId))
  return buildColumnTypeMap(columns)
}

/** Resolve the numeric colRef of a column by id (REST columns endpoint exposes fields.colRef). */
async function colRefOf(
  ctx: ToolContext,
  docId: string,
  tableId: string,
  colId: string
): Promise<number | undefined> {
  const resp = await ctx.client.get<{ columns: Array<{ id: string; fields: { colRef: number } }> }>(
    `/docs/${docId}/tables/${tableId}/columns`
  )
  return resp.columns.find((c) => c.id === colId)?.fields.colRef
}

/**
 * After a Ref/RefList column with `visibleCol` is created, wire its readable
 * display: SetDisplayFormula(table, null, colRef, "$Col.Visible") + set visibleCol
 * metadata. Mirrors the Grist client (ColumnRec.ts:143-148) exactly. Returns the
 * actions to apply (a follow-up /apply, since it needs the new column's colRef).
 */
async function buildDisplayActions(
  ctx: ToolContext,
  docId: string,
  tableId: string,
  colId: string,
  colType: string,
  visibleColId: string,
  knownColRef: number | undefined
): Promise<UserActionObject[]> {
  const refTableId = referencedTableId(colType)
  if (!refTableId) {
    throw new Error(
      `Column "${colId}" has visibleCol "${visibleColId}" but type "${colType}" is not a Ref/RefList type.`
    )
  }
  const colRef = knownColRef ?? (await colRefOf(ctx, docId, tableId, colId))
  if (colRef === undefined)
    throw new Error(`Could not resolve colRef for "${tableId}.${colId}" to wire its display.`)
  const visibleColRef = await colRefOf(ctx, docId, refTableId, visibleColId)
  if (visibleColRef === undefined) {
    throw new Error(
      `visibleCol "${visibleColId}" not found in referenced table "${refTableId}" for "${tableId}.${colId}". ` +
        `Use a real colId from "${refTableId}".`
    )
  }
  return [
    buildSetDisplayFormulaAction(toTableId(tableId), null, colRef, `$${colId}.${visibleColId}`),
    buildUpdateColumnMetadataAction(colRef, { visibleCol: visibleColRef })
  ]
}

function upsertOptions(op: Extract<Operation, { op: 'upsert_records' }>): UpsertOptions {
  return {
    add: (op.onMissing ?? 'add') === 'add',
    update: (op.onMatch ?? 'update') === 'update',
    on_many: op.onMany ?? 'none'
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pages (views / widgets) helpers
// ─────────────────────────────────────────────────────────────────────────────

type UserWidgetType = 'grid' | 'card' | 'card_list' | 'form'
type LayoutRowInput = z.infer<typeof LayoutRow>

/** User-facing widget type → engine `parentKey` (the _grist_Views_section.parentKey discriminator). */
const WIDGET_PARENT_KEY: Record<UserWidgetType, string> = {
  grid: 'record',
  card: 'single',
  card_list: 'detail',
  form: 'form'
}

/** Grist's box-tree wire spec (`_grist_Views.layoutSpec`): a leaf is one section; a container holds
 *  child boxes; orientation alternates with depth (root vertical). `size` weighting is unused here. */
interface BoxSpec {
  leaf?: number
  children?: BoxSpec[]
}

/** Every widget id referenced by a layout, in order (a row contributes its widget, or all its columns). */
function layoutItems(rows: LayoutRowInput[]): number[] {
  return rows.flatMap((r) => ('widget' in r ? [r.widget] : r.columns))
}

/**
 * Compile the bounded row/columns layout to a Grist BoxSpec. The root is always a vertical container
 * (Grist's depth-0 box); each row becomes a depth-1 box that is therefore HORIZONTAL, so a multi-column
 * row lays its widgets out side-by-side exactly as intended. `resolve` maps a layout id to a real
 * sectionRef (identity for set_layout; slot→sectionRef for create_page).
 */
function buildLayoutSpec(rows: LayoutRowInput[], resolve: (id: number) => number): BoxSpec {
  const rowToBox = (r: LayoutRowInput): BoxSpec =>
    'widget' in r
      ? { leaf: resolve(r.widget) }
      : { children: r.columns.map((w) => ({ leaf: resolve(w) })) }
  return { children: rows.map(rowToBox) }
}

/** Resolve a tableId to its real _grist_Tables rowId (tableRef). Throws (never returns 0) so a missing
 *  table can't silently become an engine-auto-created stray table via CreateViewSection. */
async function resolveTableRef(ctx: ToolContext, docId: string, tableId: string): Promise<number> {
  const ref = await ctx.schemaCache.getTableRef(toDocId(docId), tableId)
  if (ref === null || ref === 0)
    throw new Error(
      `create_page: table "${tableId}" not found in ${docId}. Create it first (op:"add_table" earlier in ` +
        `the spec) or fix the id — check it with grist_get_schema.`
    )
  return ref
}

/** Validate a create_page layout: every index in range and every widget placed exactly once. */
function assertCreatePageLayout(rows: LayoutRowInput[], widgetCount: number): void {
  const items = layoutItems(rows)
  const bad = items.filter((i) => i < 0 || i >= widgetCount)
  if (bad.length > 0)
    throw new Error(
      `create_page layout references widget index ${[...new Set(bad)].join(', ')} but there are only ` +
        `${widgetCount} widget(s) (valid indexes 0–${widgetCount - 1}).`
    )
  if (new Set(items).size !== items.length)
    throw new Error(
      'create_page layout lists a widget more than once; place each widget exactly once.'
    )
  const missing = Array.from({ length: widgetCount }, (_, i) => i).filter((i) => !items.includes(i))
  if (missing.length > 0)
    throw new Error(
      `create_page layout omits widget index ${missing.join(', ')}; place every widget, or omit ` +
        `"layout" for a default vertical stack.`
    )
}

/**
 * The single /apply chokepoint. Every op funnels through here, so the structural
 * envelope gate lives here — one validator covering all 13 ops (and every future
 * one) instead of a per-op sprinkle. Asserts arity + no embedded {error} + retValue
 * shape; returns the raw ApplyResponse (callers read resp.retValues / .isModification).
 */
async function applyTuples(
  ctx: ToolContext,
  docId: string,
  actions: UserActionObject[],
  context: string
): Promise<ApplyResponse> {
  // Key the envelope gate on the WIRE action name — the serialized tuple head — not the object's
  // `.action`. They differ for UpdateMetadata (object 'UpdateMetadata' → tuple head 'UpdateRecord'),
  // and the gate's contract (apply-response.ts) is explicitly "keyed on the tuple head emitted by
  // serializeUserAction". Using `.action` would mis-key that one case (harmless today since both map
  // to 'any', but a latent false-negative the moment a RET_SHAPE entry is added for UpdateRecord).
  const tuples = serializeUserActions(actions)
  const resp = await ctx.client.post<ApplyResponse>(`/docs/${docId}/apply`, tuples, {
    schema: ApplyResponseSchema,
    context
  })
  assertRetValueEnvelope(
    resp,
    tuples.map((t) => t[0]),
    context
  )
  return resp
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-operation execution. Each op is applied as its own /apply against
// `targetDocId`. Returns the AppliedStep(s) it produced (incl. any display
// follow-up). Throws on failure — the caller catches for partial-failure handling.
// ─────────────────────────────────────────────────────────────────────────────

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: flat exhaustive switch over the op union is the intended dispatch (mirrors manage-records.ts); splitting into per-op handlers would fragment one readable flow.
async function runOperation(
  ctx: ToolContext,
  targetDocId: string,
  op: Operation,
  opIndex: number
): Promise<AppliedStep[]> {
  const steps: AppliedStep[] = []
  const record = (resp: ApplyResponse, summary: string, extra?: Partial<AppliedStep>) =>
    steps.push({
      opIndex,
      op: op.op,
      actionNum: resp.actionNum,
      actionHash: resp.actionHash,
      summary,
      ...extra
    })

  switch (op.op) {
    case 'add_table': {
      const columns = op.columns.map((c) => ({ colId: c.colId, ...colDefToColumnInfo(c) }))
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildAddTableAction(toTableId(op.tableId), columns as never)],
        `add_table ${op.tableId}`
      )
      // FM7: the engine collision-suffixes a duplicate table name (People → People2) and reports the
      // resolved id + resolved colIds in the retValue. Report the resolved id, and target the follow-up
      // visibleCol wiring at it — the requested name no longer exists, so a stale target mis-fires/500s.
      const rv = resp.retValues[0] as { table_id?: string; columns?: string[] } | undefined
      const realTableId = rv?.table_id ?? op.tableId
      const renamed = realTableId !== op.tableId
      record(
        resp,
        renamed
          ? `Created table ${op.tableId} as "${realTableId}" (auto-renamed to avoid a name collision; ${op.columns.length} columns)`
          : `Created table ${op.tableId} (${op.columns.length} columns)`,
        renamed ? { resolvedTableId: realTableId } : undefined
      )
      // Wire any Ref columns that requested a visibleCol (needs colRefs → follow-up apply). Use the
      // engine-resolved colId (positional in rv.columns) in case a colId was suffixed too.
      for (const [i, c] of op.columns.entries()) {
        if (c.visibleCol && c.type) {
          const realColId = rv?.columns?.[i] ?? c.colId
          const actions = await buildDisplayActions(
            ctx,
            targetDocId,
            realTableId,
            realColId,
            c.type,
            c.visibleCol,
            undefined
          )
          const dResp = await applyTuples(
            ctx,
            targetDocId,
            actions,
            `wire display ${realTableId}.${realColId}`
          )
          record(dResp, `Wired readable display ${realTableId}.${realColId} → ${c.visibleCol}`)
        }
      }
      return steps
    }

    case 'rename_table': {
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildRenameTableAction(toTableId(op.tableId), toTableId(op.newTableId))],
        `rename_table ${op.tableId}`
      )
      // RenameTable returns the resolved name (a bare string); it may differ from the request on collision.
      const resolved =
        typeof resp.retValues[0] === 'string' ? (resp.retValues[0] as string) : op.newTableId
      record(
        resp,
        resolved !== op.newTableId
          ? `Renamed table ${op.tableId} → ${op.newTableId}, stored as "${resolved}" (auto-renamed to avoid a collision)`
          : `Renamed table ${op.tableId} → ${op.newTableId}`,
        resolved !== op.newTableId ? { resolvedTableId: resolved } : undefined
      )
      return steps
    }

    case 'remove_table': {
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildRemoveTableAction(toTableId(op.tableId))],
        `remove_table ${op.tableId}`
      )
      record(resp, `Removed table ${op.tableId}`)
      return steps
    }

    case 'add_column': {
      const c = op.column
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [
          buildAddColumnAction(
            toTableId(op.tableId),
            toColId(c.colId),
            colDefToColumnInfo(c) as never
          )
        ],
        `add_column ${op.tableId}.${c.colId}`
      )
      // FM7: a duplicate colId is collision-suffixed (Foo → Foo2); the retValue carries {colRef, colId}.
      const rvc = resp.retValues[0] as { colRef?: number; colId?: string } | undefined
      const realColId = rvc?.colId ?? c.colId
      const renamedCol = realColId !== c.colId
      record(
        resp,
        renamedCol
          ? `Added column ${op.tableId}.${c.colId} as "${realColId}" (auto-renamed to avoid a name collision)`
          : `Added column ${op.tableId}.${c.colId}`,
        renamedCol ? { resolvedColId: realColId } : undefined
      )
      if (c.visibleCol && c.type) {
        const actions = await buildDisplayActions(
          ctx,
          targetDocId,
          op.tableId,
          realColId,
          c.type,
          c.visibleCol,
          rvc?.colRef
        )
        const dResp = await applyTuples(
          ctx,
          targetDocId,
          actions,
          `wire display ${op.tableId}.${realColId}`
        )
        record(dResp, `Wired readable display ${op.tableId}.${realColId} → ${c.visibleCol}`)
      }
      return steps
    }

    case 'modify_column': {
      if (op.changes.colId !== undefined && op.changes.colId !== op.colId) {
        throw new Error(
          `Use rename_column to change a colId; modify_column.changes must not set a different colId.`
        )
      }
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [
          buildModifyColumnAction(
            toTableId(op.tableId),
            toColId(op.colId),
            colDefToColumnInfo(op.changes) as never
          )
        ],
        `modify_column ${op.tableId}.${op.colId}`
      )
      record(resp, `Modified column ${op.tableId}.${op.colId}`)
      if (op.changes.visibleCol && op.changes.type) {
        const actions = await buildDisplayActions(
          ctx,
          targetDocId,
          op.tableId,
          op.colId,
          op.changes.type,
          op.changes.visibleCol,
          undefined
        )
        const dResp = await applyTuples(
          ctx,
          targetDocId,
          actions,
          `wire display ${op.tableId}.${op.colId}`
        )
        record(dResp, `Wired readable display ${op.tableId}.${op.colId} → ${op.changes.visibleCol}`)
      }
      return steps
    }

    case 'rename_column': {
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildRenameColumnAction(toTableId(op.tableId), toColId(op.colId), toColId(op.newColId))],
        `rename_column ${op.tableId}.${op.colId}`
      )
      // RenameColumn returns the resolved colId (a bare string); may differ from the request on collision.
      const resolvedCol =
        typeof resp.retValues[0] === 'string' ? (resp.retValues[0] as string) : op.newColId
      record(
        resp,
        resolvedCol !== op.newColId
          ? `Renamed column ${op.tableId}.${op.colId} → ${op.newColId}, stored as "${resolvedCol}" (auto-renamed to avoid a collision)`
          : `Renamed column ${op.tableId}.${op.colId} → ${op.newColId}`,
        resolvedCol !== op.newColId ? { resolvedColId: resolvedCol } : undefined
      )
      return steps
    }

    case 'remove_column': {
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildRemoveColumnAction(toTableId(op.tableId), toColId(op.colId))],
        `remove_column ${op.tableId}.${op.colId}`
      )
      record(resp, `Removed column ${op.tableId}.${op.colId}`)
      return steps
    }

    case 'add_records': {
      for (const r of op.records) assertNoSentinels(r, `add_records ${op.tableId}`)
      const types = await columnTypesFor(ctx, targetDocId, op.tableId)
      const encoded = op.records.map((r) => encodeChecked(r, types, op.tableId))
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildBulkAddRecordAction(toTableId(op.tableId), encoded)],
        `add_records ${op.tableId}`
      )
      record(resp, `Added ${op.records.length} record(s) to ${op.tableId}`)
      return steps
    }

    case 'update_records': {
      for (const u of op.updates) assertNoSentinels(u.fields, `update_records ${op.tableId}`)
      const types = await columnTypesFor(ctx, targetDocId, op.tableId)
      // Group by fields-key signature so each BulkUpdateRecord is homogeneous; a unioned action
      // injects null into columns a row never named and blanks real data (verified live 2026-06-02).
      const groups = groupUpdateRecords(
        op.updates.map((u) => ({
          rowId: toRowId(u.id),
          fields: encodeChecked(u.fields, types, op.tableId)
        }))
      )
      const resp = await applyTuples(
        ctx,
        targetDocId,
        groups.map((g) =>
          buildBulkUpdateRecordActionRaw(toTableId(op.tableId), g.rowIds, g.fields)
        ),
        `update_records ${op.tableId}`
      )
      // BulkUpdateRecord returns null per action — the engine reports no count. The ONLY
      // wire signal is isModification: false ⇒ every submitted value already matched (the
      // engine trimmed the no-op). A missing rowId would have hard-errored (HTTP 500), so a
      // 200 here means real rows; honest summary distinguishes "changed" from "already current".
      record(
        resp,
        resp.isModification
          ? `Updated ${op.updates.length} record(s) in ${op.tableId}`
          : `update_records ${op.tableId}: 0 cells changed — submitted values already current for all ${op.updates.length} row(s)`,
        { modified: resp.isModification }
      )
      return steps
    }

    case 'remove_records': {
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildBulkRemoveRecordAction(toTableId(op.tableId), op.rowIds.map(toRowId))],
        `remove_records ${op.tableId}`
      )
      // BulkRemoveRecord returns null AND silently tolerates already-absent ids (no error,
      // isModification:true regardless) — so the engine does NOT report how many rows actually
      // existed. Report the REQUESTED count honestly rather than implying a verified effect.
      record(
        resp,
        `Removed up to ${op.rowIds.length} requested record(s) from ${op.tableId} ` +
          `(already-absent ids are skipped silently; Grist reports no effect count)`
      )
      return steps
    }

    case 'upsert_records': {
      if (op.records.some((r) => Object.keys(r.require).length === 0)) {
        throw new Error(
          `upsert_records on ${op.tableId}: every record's "require" must be non-empty (the key columns to match on).`
        )
      }
      for (const r of op.records) {
        assertNoSentinels(r.require, `upsert require ${op.tableId}`)
        assertNoSentinels(r.fields, `upsert fields ${op.tableId}`)
      }
      const types = await columnTypesFor(ctx, targetDocId, op.tableId)
      // Group by (require-keys : fields-keys) signature so each BulkAddOrUpdateRecord is homogeneous.
      // A single unioned action injects null into columns a row never named and silently blanks real
      // data (grist-core TableOperationsImpl.upsert:66-103; verified live 2026-06-02). All groups ride
      // one /apply → one actionNum/hash → one undo-token step.
      const groups = groupUpsertRecords(
        op.records.map((r) => ({
          require: encodeChecked(r.require, types, op.tableId),
          fields: encodeChecked(r.fields, types, op.tableId)
        }))
      )
      const resp = await applyTuples(
        ctx,
        targetDocId,
        groups.map((g) =>
          buildBulkAddOrUpdateRecordAction(
            toTableId(op.tableId),
            g.require,
            g.fields,
            upsertOptions(op)
          )
        ),
        `upsert_records ${op.tableId}`
      )
      // recordIds[i] (parallel to each group's input order) is [] for any record the engine
      // resolved to NO write — multi-match under onMany:none, or onMissing/onMatch:skip. That
      // is the silent no-op; surface it as a count rather than letting "0 added, 0 updated" read
      // as success. The data is already on the wire (verified live 2026-06-02).
      const { summary, skipped } = summarizeUpsert(resp.retValues, op.records.length)
      record(
        resp,
        `Upserted into ${op.tableId} (${summary})`,
        skipped > 0 ? { skipped } : undefined
      )
      return steps
    }

    case 'update_where': {
      assertNoSentinels(op.set, `update_where ${op.tableId}`)
      // Fetch column types ONCE; the same map serves both the filter (below) and the encode of `set`
      // on the write path, so threading it avoids a redundant getFreshColumns round-trip.
      const types = await columnTypesFor(ctx, targetDocId, op.tableId)
      const matchedIds = await filterRowIds(
        ctx,
        targetDocId,
        op.tableId,
        op.where,
        op.maxRows ?? DEFAULT_MAX_ROWS,
        types
      )
      if (op.dryRun) {
        // Cheap preview: filter ran, nothing written. `dryRun:true` tags it so the top-level
        // accounting counts it as previewed, never as a 0-match no-op (even when it matched 0).
        steps.push({
          opIndex,
          op: op.op,
          actionNum: -1,
          actionHash: null,
          summary: `update_where ${op.tableId}: dry run — ${matchedIds.length} row(s) match, nothing written`,
          matched: matchedIds.length,
          dryRun: true
        })
        return steps
      }
      if (matchedIds.length === 0) {
        // Nothing to do — no action recorded. Surface via a synthetic no-op step.
        steps.push({
          opIndex,
          op: op.op,
          actionNum: -1,
          actionHash: null,
          summary: `update_where ${op.tableId}: 0 rows matched (filter values are well-typed, so no row currently holds them — not a type mismatch)`,
          matched: 0
        })
        return steps
      }
      const encoded = encodeChecked(op.set, types, op.tableId)
      // Broadcast one value per matched row → rectangular by construction; brand it so the same
      // homogeneity gate guards this path as guards the grouped update/upsert paths.
      const columns: BulkColValues = {}
      for (const [c, v] of Object.entries(encoded)) columns[c] = matchedIds.map(() => v)
      const cols = homogeneous(columns, matchedIds.length, `update_where ${op.tableId}`)
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildBulkUpdateRecordActionRaw(toTableId(op.tableId), matchedIds.map(toRowId), cols)],
        `update_where ${op.tableId}`
      )
      record(
        resp,
        resp.isModification
          ? `update_where ${op.tableId}: updated ${matchedIds.length} row(s)`
          : `update_where ${op.tableId}: matched ${matchedIds.length} row(s) but 0 cells changed — values already current`,
        { modified: resp.isModification, matched: matchedIds.length }
      )
      return steps
    }

    case 'delete_where': {
      const matchedIds = await filterRowIds(
        ctx,
        targetDocId,
        op.tableId,
        op.where,
        op.maxRows ?? DEFAULT_MAX_ROWS
      )
      if (op.dryRun) {
        steps.push({
          opIndex,
          op: op.op,
          actionNum: -1,
          actionHash: null,
          summary: `delete_where ${op.tableId}: dry run — ${matchedIds.length} row(s) match, nothing deleted`,
          matched: matchedIds.length,
          dryRun: true
        })
        return steps
      }
      if (matchedIds.length === 0) {
        steps.push({
          opIndex,
          op: op.op,
          actionNum: -1,
          actionHash: null,
          summary: `delete_where ${op.tableId}: 0 rows matched (filter values are well-typed, so no row currently holds them — not a type mismatch)`,
          matched: 0
        })
        return steps
      }
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildBulkRemoveRecordAction(toTableId(op.tableId), matchedIds.map(toRowId))],
        `delete_where ${op.tableId}`
      )
      record(resp, `delete_where ${op.tableId}: deleted ${matchedIds.length} row(s)`, {
        matched: matchedIds.length
      })
      return steps
    }

    case 'rename_page': {
      // Page name lives on _grist_Views.name → a plain UpdateRecord. The engine does NOT collision-suffix
      // view names, so there is no resolved-id to read back (unlike rename_table).
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [buildUpdateMetadataAction('_grist_Views', op.viewRef, { name: op.name })],
        `rename_page ${op.viewRef}`
      )
      record(resp, `Renamed page ${op.viewRef} → "${op.name}"`)
      return steps
    }

    case 'remove_page': {
      // BulkRemoveRecord on _grist_Views; the engine @override_action cascades the tabBar item, every view
      // section + its fields, and the _grist_Pages entry — ONE action, ONE undo entry (live-verified). The
      // underlying DATA tables are untouched. _grist_Views is a metadata table, so this is a raw
      // BulkRemoveRecordAction (the TableId-branded builder rejects the leading underscore).
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [{ action: 'BulkRemoveRecord', tableId: '_grist_Views', rowIds: [op.viewRef] }],
        `remove_page ${op.viewRef}`
      )
      record(
        resp,
        `Removed page ${op.viewRef} and its widgets (engine cascade; underlying data tables untouched). ` +
          `Reversible only via the undo token.`
      )
      return steps
    }

    case 'create_page': {
      // strict-mode forbids a schema-level minItems, so the "≥1 widget" rule is enforced here (the
      // code below dereferences widgets[0]) — a clear error beats a bare "undefined is not an object".
      if (op.widgets.length === 0)
        throw new Error(
          'create_page needs at least one widget. Add one: {tableId:"YourTable", widgetType?:"grid", title?}.'
        )
      if (op.layout) assertCreatePageLayout(op.layout, op.widgets.length)
      // A table created by an earlier op in THIS spec won't be in the tableRef cache yet.
      ctx.schemaCache.invalidateDocument(toDocId(targetDocId))

      // Apply #1: the first widget with view_ref=0 mints the page (doAddView → _grist_Views + _grist_Pages
      // + tabBar) AND the first section. Its retValue carries the new viewRef we thread into the rest.
      const widgets = op.widgets
      const first = widgets[0] as (typeof widgets)[number]
      const firstRef = await resolveTableRef(ctx, targetDocId, first.tableId)
      const r1 = await applyTuples(
        ctx,
        targetDocId,
        [
          buildCreateViewSectionAction(
            firstRef,
            0,
            WIDGET_PARENT_KEY[first.widgetType ?? 'grid'],
            null,
            first.tableId
          )
        ],
        `create_page ${op.name} (widget 1/${widgets.length})`
      )
      const rv1 = r1.retValues[0] as { viewRef: number; sectionRef: number }
      const viewRef = rv1.viewRef
      const sectionRefs: number[] = [rv1.sectionRef]
      record(r1, `Created page "${op.name}" (page id ${viewRef}) with its first widget`, {
        resolvedViewRef: viewRef
      })

      // Apply #2: the remaining widgets, all referencing the now-known viewRef, in ONE atomic batch.
      if (widgets.length > 1) {
        const rest = widgets.slice(1)
        const restActions = await Promise.all(
          rest.map(async (w) =>
            buildCreateViewSectionAction(
              await resolveTableRef(ctx, targetDocId, w.tableId),
              viewRef,
              WIDGET_PARENT_KEY[w.widgetType ?? 'grid'],
              null,
              w.tableId
            )
          )
        )
        const r2 = await applyTuples(
          ctx,
          targetDocId,
          restActions,
          `create_page ${op.name} (${rest.length} more widget(s))`
        )
        for (const rv of r2.retValues) sectionRefs.push((rv as { sectionRef: number }).sectionRef)
        record(r2, `Added ${rest.length} more widget(s) to page ${viewRef}`)
      }

      // Apply #3: finalize in one atomic batch — page name, any widget titles, and the layout. A fresh
      // section is NOT auto-added to the view layout (doAddView seeds none), so writing layoutSpec is
      // what makes every widget actually render.
      const finalize: UserActionObject[] = [
        buildUpdateMetadataAction('_grist_Views', viewRef, { name: op.name })
      ]
      widgets.forEach((w, i) => {
        if (w.title)
          finalize.push(
            buildUpdateMetadataAction('_grist_Views_section', sectionRefs[i] as number, {
              title: w.title
            })
          )
      })
      const spec = op.layout
        ? buildLayoutSpec(op.layout, (slot) => sectionRefs[slot] as number)
        : { children: sectionRefs.map((r) => ({ leaf: r })) }
      finalize.push(
        buildUpdateMetadataAction('_grist_Views', viewRef, { layoutSpec: JSON.stringify(spec) })
      )
      const titled = widgets.filter((w) => w.title).length
      const r3 = await applyTuples(ctx, targetDocId, finalize, `create_page ${op.name} finalize`)
      record(
        r3,
        `Finalized page "${op.name}": name, ${titled} title(s), layout (${sectionRefs.length} widgets)`,
        {
          resolvedSectionRefs: sectionRefs
        }
      )
      return steps
    }

    case 'set_layout': {
      // Validate against live page state: every referenced ref must be a section on THIS page, and the
      // layout must cover every section (omitting one would orphan a widget — not silently allowed here).
      const sections = await ctx.schemaCache.getPageSections(toDocId(targetDocId), op.viewRef)
      if (sections.length === 0)
        throw new Error(
          `set_layout: page ${op.viewRef} has no widgets (or does not exist). Check the viewRef via ` +
            `grist_get_schema with includePages.`
        )
      const existing = new Set(sections.map((s) => s.sectionId))
      const items = layoutItems(op.layout)
      const unknown = items.filter((i) => !existing.has(i))
      if (unknown.length > 0)
        throw new Error(
          `set_layout references sectionRef ${[...new Set(unknown)].join(', ')} not on page ${op.viewRef}. ` +
            `Sections on this page: ${[...existing].join(', ')}.`
        )
      if (new Set(items).size !== items.length)
        throw new Error(
          'set_layout lists a section more than once; reference each section exactly once.'
        )
      const missing = [...existing].filter((r) => !items.includes(r))
      if (missing.length > 0)
        throw new Error(
          `set_layout omits sectionRef ${missing.join(', ')} currently on page ${op.viewRef}; include every ` +
            `section (orphaning a widget is not supported here — use remove_page to drop the whole page).`
        )
      const spec = buildLayoutSpec(op.layout, (ref) => ref)
      const resp = await applyTuples(
        ctx,
        targetDocId,
        [
          buildUpdateMetadataAction('_grist_Views', op.viewRef, {
            layoutSpec: JSON.stringify(spec)
          })
        ],
        `set_layout ${op.viewRef}`
      )
      record(resp, `Rearranged page ${op.viewRef} (${sections.length} widget(s))`)
      return steps
    }
  }
}

// BulkUpdateRecord with explicit parallel-array columns (the per-row builder in
// action-builder.ts broadcasts one value to all rows, which we don't want here).
// `columns` is branded HomogeneousCols — only record-grouping's `homogeneous()` mints it,
// so a ragged map can't reach this overwrite builder (the blanking bug is a compile error).
function buildBulkUpdateRecordActionRaw(
  tableId: ReturnType<typeof toTableId>,
  rowIds: ReturnType<typeof toRowId>[],
  columns: HomogeneousCols
): UserActionObject {
  return { action: 'BulkUpdateRecord', tableId, rowIds, columns }
}

interface UpsertRetVal {
  addRecordIds?: unknown[]
  updateRecordIds?: unknown[]
  recordIds?: unknown[]
}

const isUpsertRetVal = (v: unknown): v is UpsertRetVal =>
  typeof v === 'object' && v !== null && 'addRecordIds' in v

/** Count input records the engine actually wrote: recordIds[i] non-empty (=== [] is a skip). */
const writtenCount = (recordIds: unknown): number =>
  Array.isArray(recordIds)
    ? recordIds.filter((ids) => Array.isArray(ids) && ids.length > 0).length
    : 0

/**
 * Assemble the success result for a completed apply. Separates committed changes, dryRun previews
 * (explicitly tagged), genuine 0-match no-ops, and skipped upsert records into an honest message,
 * and only advertises the undo path when something actually committed.
 */
function applySuccess(docId: string, applied: AppliedStep[]): ApplySpecOutput {
  const committed = applied.filter((s) => s.actionNum >= 0 && s.actionHash !== null)
  // dryRun previews are tagged explicitly, so a 0-match preview is never miscounted as a no-op.
  const previewed = applied.filter((s) => s.dryRun === true)
  const noOps = applied.length - committed.length - previewed.length
  const skipped = applied.reduce((n, s) => n + (s.skipped ?? 0), 0)
  const caveats =
    (previewed.length > 0
      ? `; ${previewed.length} op(s) previewed (dry run, nothing written)`
      : '') +
    (noOps > 0 ? `; ${noOps} op(s) matched 0 rows (no change)` : '') +
    (skipped > 0 ? `; ${skipped} upsert record(s) skipped (no write)` : '')
  // Only advertise the undo path when there is actually something to revert.
  const undoHint =
    committed.length > 0 ? ' Pass the undoToken back with mode:"undo" to best-effort revert.' : ''
  return {
    success: true,
    mode: 'apply',
    docId,
    applied,
    undoToken: {
      actionNums: committed.map((s) => s.actionNum),
      actionHashes: committed.map((s) => s.actionHash as string)
    },
    atomicityNote: CROSS_APPLY_NOTE,
    message: `Applied ${committed.length} committed change(s) to ${docId}${caveats}.${undoHint}`
  }
}

/**
 * Fold added/updated counts across all grouped BulkAddOrUpdateRecord retValues, and
 * reconcile each group's per-input-record `recordIds` against the submitted count to
 * recover the SILENTLY SKIPPED records (recordIds[i] === []). `requested` is the total
 * input records across all groups; written = records with a non-empty recordIds entry;
 * skipped = requested − written. Counts are arithmetic from wire data, so the summary
 * can never read "0 added, 0 updated" while quietly dropping records.
 */
function summarizeUpsert(
  retValues: unknown[],
  requested: number
): { summary: string; skipped: number } {
  const rets = retValues.filter(isUpsertRetVal)
  if (rets.length === 0) return { summary: 'applied', skipped: 0 }
  const added = rets.reduce((n, r) => n + (r.addRecordIds?.length ?? 0), 0)
  const updated = rets.reduce((n, r) => n + (r.updateRecordIds?.length ?? 0), 0)
  const written = rets.reduce((n, r) => n + writtenCount(r.recordIds), 0)
  const skipped = Math.max(0, requested - written)
  const base = `${added} added, ${updated} updated`
  return {
    summary:
      skipped > 0
        ? `${base}, ${skipped} of ${requested} skipped — no write (multi-match under onMany:none, or onMissing/onMatch:skip)`
        : base,
    skipped
  }
}

async function filterRowIds(
  ctx: ToolContext,
  docId: string,
  tableId: string,
  where: Record<string, CellValue | CellValue[]>,
  maxRows: number,
  types?: Map<string, string>
): Promise<number[]> {
  const resolvedTypes = types ?? (await columnTypesFor(ctx, docId, tableId))
  const resp = await ctx.client.get<{ records: Array<{ id: number }> }>(
    `/docs/${docId}/tables/${tableId}/records`,
    {
      filter: JSON.stringify(buildFilter(where, resolvedTypes, tableId)),
      limit: maxRows
    }
  )
  return resp.records.map((r) => r.id)
}

/** Best-effort compensating undo of already-committed applies (oldest-first). */
async function compensatingUndo(
  ctx: ToolContext,
  docId: string,
  applied: AppliedStep[]
): Promise<{ attempted: boolean; reverted: boolean; note: string }> {
  const real = applied.filter((s) => s.actionNum >= 0 && s.actionHash !== null)
  if (real.length === 0) return { attempted: false, reverted: false, note: 'nothing to undo' }
  const actionNums = real.map((s) => s.actionNum)
  const actionHashes = real.map((s) => s.actionHash as string)
  try {
    await withDoc(ctx.client.getBaseUrl(), ctx.client.getApiKey(), docId, (docFD, call) =>
      call('applyUserActionsById', docFD, actionNums, actionHashes, true)
    )
    return {
      attempted: true,
      reverted: true,
      note: `best-effort reverted ${real.length} committed apply(ies)`
    }
  } catch (err) {
    return {
      attempted: true,
      reverted: false,
      note: `compensating undo failed: ${(err as Error).message}`
    }
  }
}

const CROSS_APPLY_NOTE =
  'Each operation is its own atomic /apply; the spec is not transactional across operations. ' +
  'On failure, committed operations were best-effort reverted (see `reverted`).'

// ─────────────────────────────────────────────────────────────────────────────
// Validate mode — fork, run the same ops, scan for formula errors, discard.
// ─────────────────────────────────────────────────────────────────────────────

/** The data table an op touches for the formula-error scan, or null for metadata-only (pages) ops. */
function touchedDataTable(op: Operation): string | null {
  if (!('tableId' in op) || typeof op.tableId !== 'string') return null
  return op.op === 'rename_table' ? op.newTableId : op.tableId
}

async function runValidate(
  ctx: ToolContext,
  docId: string,
  operations: Operation[]
): Promise<ApplySpecOutput> {
  const doc = await ctx.client.get<{ workspace?: { id?: number } }>(`/docs/${docId}`)
  const workspaceId = doc.workspace?.id
  if (typeof workspaceId !== 'number') {
    throw new Error(
      `Could not resolve the document's workspace to create a validation fork (GET /docs/${docId} had no workspace.id).`
    )
  }
  const forkId = await ctx.client.post<string>(`/docs/${docId}/copy`, {
    documentName: 'grist_apply_spec validation (temporary)',
    workspaceId,
    asTemplate: false
  })

  try {
    let structuralError: string | null = null
    const touchedTables = new Set<string>()
    for (const [i, op] of operations.entries()) {
      // Pages ops touch only metadata tables → no data table to scan (touchedDataTable returns null).
      const touched = touchedDataTable(op)
      if (touched !== null) touchedTables.add(touched)
      try {
        await runOperation(ctx, forkId, op, i)
      } catch (err) {
        structuralError = `operation ${i} (${op.op}): ${(err as Error).message}`
        break
      }
    }

    const formulaErrors = await scanFormulaErrors(ctx, forkId, [...touchedTables])
    const ok = structuralError === null && formulaErrors.length === 0
    return {
      success: true,
      mode: 'validate',
      docId,
      validation: { ok, structuralError, formulaErrors, scannedTables: [...touchedTables] },
      message: ok
        ? `Validation passed: ${operations.length} operation(s) applied cleanly on a fork; no structural or formula errors.`
        : `Validation found issues: ${structuralError ? '1 structural error; ' : ''}${formulaErrors.length} formula error(s). Nothing was written to the real doc.`
    }
  } finally {
    try {
      await ctx.client.delete(`/docs/${forkId}`)
    } catch {
      // Fork teardown is best-effort; a leaked fork is noisy but harmless and self-owned.
    }
  }
}

interface ErroredCell {
  tableId: string
  colId: string
  rowId: number
  name: string
}
type FormulaError = ErroredCell & { message: string; traceback: string }

/** Collect the ['E', name] cells in one table's typed read (empty on a missing table). */
async function erroredCellsInTable(
  ctx: ToolContext,
  forkId: string,
  tableId: string
): Promise<ErroredCell[]> {
  let records: Array<{ id: number; fields: Record<string, unknown> }>
  try {
    const resp = await ctx.client.get<{
      records: Array<{ id: number; fields: Record<string, unknown> }>
    }>(`/docs/${forkId}/tables/${tableId}/records`, { cellFormat: 'typed' })
    records = resp.records
  } catch {
    return [] // table may not exist on the fork (e.g. it was removed by the spec)
  }
  const out: ErroredCell[] = []
  for (const rec of records) {
    for (const [colId, value] of Object.entries(rec.fields)) {
      if (Array.isArray(value) && value[0] === 'E') {
        out.push({
          tableId,
          colId,
          rowId: rec.id,
          name: typeof value[1] === 'string' ? value[1] : 'Error'
        })
      }
    }
  }
  return out
}

/** getFormulaError returns ["E", name, friendlyMessage, traceback]; pull the last two. */
function parseFormulaErrorTuple(fe: unknown): { message: string; traceback: string } {
  if (!Array.isArray(fe)) return { message: '', traceback: '' }
  return {
    message: typeof fe[2] === 'string' ? fe[2] : '',
    traceback: typeof fe[3] === 'string' ? fe[3] : ''
  }
}

/** Depth: one WS session, getFormulaError per errored cell → message + traceback (best-effort). */
function enrichWithTracebacks(
  ctx: ToolContext,
  forkId: string,
  errored: ErroredCell[]
): Promise<FormulaError[]> {
  return withDoc(ctx.client.getBaseUrl(), ctx.client.getApiKey(), forkId, async (docFD, call) => {
    const out: FormulaError[] = []
    for (const e of errored) {
      try {
        const fe = await call('getFormulaError', docFD, e.tableId, e.colId, e.rowId)
        out.push({ ...e, ...parseFormulaErrorTuple(fe) })
      } catch (err) {
        out.push({
          ...e,
          message: `(traceback unavailable: ${(err as Error).message})`,
          traceback: ''
        })
      }
    }
    return out
  })
}

/** Breadth scan (REST typed) for ['E',…] cells across touched tables, then WS depth-enrich. */
async function scanFormulaErrors(
  ctx: ToolContext,
  forkId: string,
  tables: string[]
): Promise<FormulaError[]> {
  const errored = (await Promise.all(tables.map((t) => erroredCellsInTable(ctx, forkId, t)))).flat()
  return errored.length === 0 ? [] : enrichWithTracebacks(ctx, forkId, errored)
}

// ─────────────────────────────────────────────────────────────────────────────
// Undo mode
// ─────────────────────────────────────────────────────────────────────────────

async function runUndo(
  ctx: ToolContext,
  docId: string,
  token: { actionNums: number[]; actionHashes: string[] }
): Promise<ApplySpecOutput> {
  if (token.actionNums.length !== token.actionHashes.length) {
    throw new Error(
      `undoToken actionNums (${token.actionNums.length}) and actionHashes (${token.actionHashes.length}) must be the same length and order.`
    )
  }
  if (token.actionNums.length === 0) throw new Error('undoToken is empty — nothing to undo.')
  await withDoc(ctx.client.getBaseUrl(), ctx.client.getApiKey(), docId, (docFD, call) =>
    call('applyUserActionsById', docFD, token.actionNums, token.actionHashes, true)
  )
  return {
    success: true,
    mode: 'undo',
    docId,
    undoResult: {
      reverted: true,
      undoSemantics: 'best-effort-inverse-replay',
      warning:
        'Undo replays inverse actions — it is not a transaction. Rows/columns it recreated lose any edits made ' +
        'after the original apply, and already-deleted rows are skipped. Pass actionNums oldest-first, verbatim.'
    },
    message: `Best-effort undo of ${token.actionNums.length} action(s) applied to ${docId}.`
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool definition
// ─────────────────────────────────────────────────────────────────────────────

export const APPLY_SPEC_TOOL = defineStandardTool<typeof ApplySpecSchema, ApplySpecOutput>({
  name: 'grist_apply_spec',
  title: 'Apply Spec',
  description:
    'Declarative, validated, reversible document mutation. Run an ordered list of operations (create/modify/remove ' +
    'tables & columns, add/update/remove records, keyed upsert, conditional update/delete, and pages: ' +
    'create_page/set_layout/rename_page/remove_page) as one call. ' +
    'mode:"validate" dry-runs on a throwaway fork and returns real formula-error tracebacks without touching the doc. ' +
    'mode:"undo" best-effort reverts a prior apply via its undoToken. Readable Ref displays via visibleCol are wired automatically.',
  purpose:
    'The write/validate primitive: declarative spec → atomic applies, engine-validated, reversible',
  category: 'records',
  inputSchema: ApplySpecSchema,
  outputSchema: ApplySpecOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  },

  async execute(ctx, params): Promise<ApplySpecOutput> {
    const { docId, mode = 'apply', operations, undoToken } = params

    if (mode === 'undo') {
      if (!undoToken)
        throw new Error(
          `mode:"undo" requires undoToken (the {actionNums,actionHashes} returned by a prior apply). Pass it back verbatim.`
        )
      if (operations && operations.length > 0) {
        throw new Error(
          `mode:"undo" ignores "operations"; it reverts a prior apply by token. Remove "operations" or change mode.`
        )
      }
      return runUndo(ctx, docId, undoToken)
    }

    if (!operations || operations.length === 0) {
      throw new Error(
        `grist_apply_spec needs at least one operation for mode "${mode}". Add an op, e.g. {op:"add_records", tableId:"T", records:[{...}]}.`
      )
    }

    if (mode === 'validate') {
      return runValidate(ctx, docId, operations)
    }

    // ── apply ──
    const applied: AppliedStep[] = []
    for (const [i, op] of operations.entries()) {
      try {
        const steps = await runOperation(ctx, docId, op, i)
        applied.push(...steps)
      } catch (err) {
        const reverted = await compensatingUndo(ctx, docId, applied)
        return {
          success: false,
          mode: 'apply',
          docId,
          applied,
          partial: applied.length > 0,
          failedOpIndex: i,
          reverted,
          atomicityNote: CROSS_APPLY_NOTE,
          message: `Operation ${i} (${op.op}) failed: ${(err as Error).message}. ${reverted.note}.`
        }
      }
    }

    return applySuccess(docId, applied)
  },

  docs: {
    overview:
      'A declarative spec compiled to native Grist UserActions over the hardened REST /apply path. Operations run ' +
      'in order, each as its own atomic apply. The spec is not transactional across operations — a mid-spec failure ' +
      'triggers best-effort compensating-undo of what committed. mode:"validate" runs the same operations on a fork ' +
      'and returns classified formula errors (with full Python tracebacks via the WebSocket) without writing. ' +
      'mode:"undo" replays inverse actions (best-effort, not a rollback) from a prior apply\'s undoToken.',
    examples: [
      {
        desc: 'Create a CRM with a readable reference column, atomically reversible',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          operations: [
            {
              op: 'add_table',
              tableId: 'People',
              columns: [
                { colId: 'Name', type: 'Text' },
                { colId: 'Email', type: 'Text' }
              ]
            },
            { op: 'add_table', tableId: 'Deals', columns: [{ colId: 'Title', type: 'Text' }] },
            {
              op: 'add_column',
              tableId: 'Deals',
              column: { colId: 'Owner', type: 'Ref:People', visibleCol: 'Email' }
            }
          ]
        }
      },
      {
        desc: 'Build a page: two grids side-by-side over a full-width card list (reversible)',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          operations: [
            {
              op: 'create_page',
              name: 'Sales',
              widgets: [
                { tableId: 'People', widgetType: 'grid', title: 'Contacts' },
                { tableId: 'Deals', widgetType: 'grid', title: 'Pipeline' },
                { tableId: 'Deals', widgetType: 'card_list' }
              ],
              layout: [{ columns: [0, 1] }, { widget: 2 }]
            }
          ]
        }
      },
      {
        desc: 'Validate a formula before writing it (returns the real traceback if broken)',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          mode: 'validate',
          operations: [
            {
              op: 'add_column',
              tableId: 'Deals',
              column: { colId: 'Margin', type: 'Numeric', formula: '$Revenue / $Cost' }
            }
          ]
        }
      },
      {
        desc: 'Keyed upsert — insert or update by a business key',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          operations: [
            {
              op: 'upsert_records',
              tableId: 'People',
              records: [{ require: { Email: 'a@x.com' }, fields: { Name: 'Alice' } }]
            }
          ]
        }
      },
      {
        desc: 'Conditional bulk edit by filter (no row IDs needed); preview first with dryRun',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          operations: [
            {
              op: 'update_where',
              tableId: 'Invoices',
              where: { Status: 'Overdue' },
              set: { Flag: true },
              dryRun: true
            }
          ]
        }
      },
      {
        desc: 'Undo a prior apply',
        input: {
          docId: 'qBbArddFDSrKd2jpv3uZTj',
          mode: 'undo',
          undoToken: { actionNums: [12, 13], actionHashes: ['ab12…', 'cd34…'] }
        }
      }
    ],
    errors: [
      {
        error: 'Operation N failed … (partial)',
        solution:
          'The committed operations were best-effort reverted. Inspect `reverted` and fix the failing op.'
      },
      {
        error: 'upsert require must be non-empty',
        solution: "Provide the key column(s) in each record's `require` to match existing rows."
      },
      {
        error: 'visibleCol not found in referenced table',
        solution: 'Use a real colId from the referenced table; check it via grist_get_schema.'
      },
      {
        error: 'looks like a Grist wire sentinel',
        solution:
          'You passed a value read back from Grist (e.g. ["E",…]); provide a real input value.'
      }
    ]
  }
})

export const APPLY_SPEC_TOOLS: ReadonlyArray<ToolDefinition> = [APPLY_SPEC_TOOL] as const
