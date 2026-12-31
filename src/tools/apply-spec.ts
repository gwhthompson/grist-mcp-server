/**
 * grist_apply_spec — declarative, validated, reversible document mutation.
 *
 * One tool, three modes, over WebSocket:
 *
 *  - apply (default): openDoc → startBundle → walk the operations → stopBundle.
 *    Contiguous non-pages ops compile to UserAction batches (compile.ts) and each
 *    batch is ONE applyUserActions; pages ops run their read/apply-interleaved
 *    orchestration (tools/pages.ts) through the same recorder. Because the whole
 *    spec rides one bundle, its applies chain into a single undo unit: the
 *    returned undoToken reverts the lot in one call, and a mid-spec failure is
 *    rolled back the same way — one applyUserActionsById(nums, hashes, true)
 *    (probe A3, .claude/research/v6-probe-results.md). So is a call the client
 *    stops waiting for.
 *  - validate: the same walk on a throwaway fork (validate.ts), so nothing is
 *    written to the real document. With no operations it reads the document as
 *    it stands and lists the formula errors already there.
 *    Both report the formula cells the spec left in error, with Python tracebacks.
 *  - undo: one applyUserActionsById from a prior apply's undoToken, once the
 *    document's recent history shows no undo of that token.
 *
 * Structure worth knowing before editing:
 *
 * - The Zod DSL below is the product surface; its `.describe()` text is what the
 *   model reads. It parses straight into compile.ts's `Operation` and pages.ts's
 *   `PagesOperation` — no parallel type zoo.
 * - The spec is walked in SEGMENTS. A pages op or a where-op ends the pending
 *   segment, because both need the engine state the preceding ops produce: pages
 *   ops read live meta tables, where-ops resolve their row ids through a filtered
 *   read. So does an op with effects compile.ts cannot project (a wired column, a
 *   table or column renamed or removed, a column whose type Grist chose). The next
 *   segment compiles against the schema re-read from the engine.
 * - REST appears here exactly once, for that filtered read — the only piece of
 *   this tool the Comm socket cannot carry.
 * - Every engine write goes through the session recorder, which is what makes
 *   pages writes part of the same undo token as compiled writes.
 */

import { z } from 'zod'
import {
  baseType,
  type ColumnInfo,
  type CompiledBatch,
  CompileError,
  type Operation as CompileOp,
  compileOps,
  convertsDays,
  type DocSchema,
  encodeFilter,
  fillsNewRows,
  givenCells,
  READS_WHOLE_COLUMN,
  recomputesColumns,
  type TableColumns,
  triggersOnNewRows,
  type WorkingSchema
} from '../compile.js'
import type { GristEnv } from '../env.js'
import { rest } from '../rest.js'
import { type RulesSync, syncColumnRules, syncRowRules } from '../rules.js'
import { FormulaCheck, type FormulaReport, onFork, storedCells } from '../validate.js'
import {
  type ApplyResult,
  type CellValue,
  type DocHandle,
  type MetaRow,
  metaRows,
  OVERLAPPED,
  type RecentHistory,
  type TableDataAction,
  UNANSWERED,
  type UserAction,
  withDoc
} from '../ws.js'
import { executePagesOp, type PagesOperation, type PagesOpResult } from './pages.js'
import { WhereFilter } from './query.js'

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/

// ─────────────────────────────────────────────────────────────────────────────
// Input schema — flat ordered `operations` z.union + top-level `mode`.
// Strict-mode rules (scripts/lint-strict-mode-schemas.ts): z.union ONLY (no
// discriminatedUnion → oneOf); NO .min/.max/.regex (constraints live in
// .describe()); .int() is safe; NO root .refine (cross-field checks in execute()).
// The id/cell schemas are defined here rather than imported so the tool keeps no
// dependency on the v5 schema layer.
// ─────────────────────────────────────────────────────────────────────────────

/** Python 3.12 keywords — unusable as table/column ids, since Grist formulas are Python. */
const PYTHON_KEYWORDS = new Set(
  (
    'False None True and not or if elif else for while break continue pass def class lambda ' +
    'return yield try except finally raise import from as global nonlocal with async await ' +
    'assert del in is'
  ).split(' ')
)

/** The column types the Grist UI offers (UserType.ts); the rest of the engine's types are internal. */
const GRIST_TYPES = new Set([
  'Any',
  'Text',
  'Numeric',
  'Int',
  'Bool',
  'Date',
  'DateTime',
  'Choice',
  'ChoiceList',
  'Ref',
  'RefList',
  'Attachments'
])

/** Zones that some versions of Bun know and Grist, whose list is of 2021, does not. */
const UNKNOWN_TO_GRIST = new Set(
  (
    'America/Ciudad_Juarez America/Coyhaique Canada/East-Saskatchewan Factory US/Pacific-New ACT AET AGT ' +
    'ART AST BET BST CAT CNT CST CTT EAT ECT IET IST JST MIT NET NST PLT PNT PRT PST SST VST'
  ).split(' ')
)
/** Offsets such as +05:00, and a family of zones Bun has since dropped. */
const UNKNOWN_TO_GRIST_RE = /^[+-]|^SystemV\//

/** The exact spelling Grist knows a zone by; the runtime reads a name in any letter case. */
function zoneSpelling(zone: string): string | undefined {
  if (zone.toLowerCase() === 'europe/kyiv') return 'Europe/Kiev'
  try {
    const { timeZone } = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions()
    const unknown = UNKNOWN_TO_GRIST.has(timeZone) || UNKNOWN_TO_GRIST_RE.test(timeZone)
    return unknown ? undefined : timeZone
  } catch {
    return undefined
  }
}

/** Why Grist cannot use a column type; undefined when it can. */
function typeRefusal(type: string): string | undefined {
  const base = baseType(type)
  const suffix = type.slice(base.length + 1)
  if (!GRIST_TYPES.has(base)) {
    return (
      'Unknown column type. Use one of Text, Numeric, Int, Bool, Date, DateTime (optionally with ' +
      'a zone, e.g. DateTime:Europe/London), Choice, ChoiceList, Ref:TableId, RefList:TableId, ' +
      'Attachments, Any.'
    )
  }
  if (base === 'Ref' || base === 'RefList' || type === base || type === 'DateTime:')
    return undefined
  if (base !== 'DateTime')
    return `Type "${type}" takes nothing after its name. Fix: write it as "${base}".`
  const known = zoneSpelling(suffix)
  if (known === suffix) return undefined
  return (
    `Type "${type}" names a time zone that Grist, or this server, does not know in that spelling. Fix: ` +
    (known === undefined
      ? 'use an IANA zone name in its exact spelling, such as DateTime:Europe/London or DateTime:UTC.'
      : `write it as "DateTime:${known}".`)
  )
}

const DOC_ID_RE = /^[1-9A-HJ-NP-Za-km-z]{22}$/
const TABLE_ID_RE = /^[A-Z][A-Za-z0-9_]*$/
const COL_ID_RE = /^[A-Za-z][A-Za-z0-9_]*$/

const DocId = z
  .string()
  .describe('Grist document ID: 22-char Base58 (excludes 0/O/I/l)')
  .refine((v) => DOC_ID_RE.test(v), {
    error: 'Document ID must be 22 Base58 characters (excludes 0OIl)'
  })

const TableId = z
  .string()
  .describe(
    'Grist table ID: Python identifier starting with an uppercase letter (1-64 chars). ' +
      'Cannot be a Python keyword.'
  )
  .refine((v) => v.length > 0 && v.length <= 64, { error: 'Table ID must be 1-64 characters' })
  .refine((v) => TABLE_ID_RE.test(v), {
    error: ({ input }) =>
      String(input).startsWith('_grist_')
        ? "Table IDs that start with _grist_ are Grist's own metadata tables, which hold the document's " +
          'structure and access rules, and this server does not write to them by name. Fix: read one with ' +
          'grist_query, e.g. sql:"SELECT * FROM _grist_ACLRules" with an owner\'s API key; change tables, ' +
          "columns and pages with their own operations, and access rules in Grist's interface."
        : 'Table ID must start with an uppercase letter, followed by letters, numbers, or underscores. ' +
          'Grist strips a leading underscore, so later operations would not find the table under the id given.'
  })
  .refine((v) => !PYTHON_KEYWORDS.has(v), {
    error: 'Table ID cannot be a Python keyword (Grist uses Python for formulas)'
  })

const ColId = z
  .string()
  .describe(
    'Grist column ID: Python identifier starting with a letter, 1-64 chars. Cannot be a Python ' +
      'keyword, "id", "manualSort", or start with gristHelper_.'
  )
  .refine((v) => v.length > 0 && v.length <= 64, { error: 'Column ID must be 1-64 characters' })
  .refine((v) => COL_ID_RE.test(v), {
    error:
      'Column ID must start with a letter, followed by letters, numbers, or underscores. Grist ' +
      'strips a leading underscore, so later operations would not find the column under the id given.'
  })
  .refine((v) => !PYTHON_KEYWORDS.has(v), {
    error: 'Column ID cannot be a Python keyword (Grist uses Python for formulas)'
  })
  .refine((v) => !v.startsWith('gristHelper_'), {
    error: 'Column ID cannot start with gristHelper_ (reserved prefix)'
  })
  .refine((v) => v.toLowerCase() !== 'id', {
    error:
      'Column ID cannot be "id" in any letter case: every Grist table already has the row id "id", ' +
      'so Grist would store the column as "id2" and later operations would not find it. Choose another id.'
  })
  .refine((v) => v.toLowerCase() !== 'manualsort', {
    error:
      'Column ID cannot be "manualSort" in any letter case: Grist keeps the row order in a hidden ' +
      'column of that id, so it would store yours as "manualSort2" and later operations would ' +
      'write into the row order. Choose another id.'
  })

const Cell = z.union(
  [
    z.null().describe('Empty cell'),
    z.string().describe('Text, or ISO date/datetime for Date/DateTime columns'),
    z.number().describe('Number, timestamp, or row ID for Ref columns'),
    z.boolean().describe('True or false'),
    z.array(z.union([z.string(), z.number()])).describe('Array for ChoiceList/RefList/Attachments')
  ],
  {
    error:
      'An object, such as the {"error": …} that marks a hidden or failed cell, is not a value. Send text, ' +
      'a number, true, false, null or a list of texts and numbers, or leave it out.'
  }
)

const RecordFields = z
  .record(z.string(), Cell)
  .describe(
    'Column-named natural values, e.g. {"Name":"Alice","Due":"2026-01-31","Tags":["a","b"]}. Write a ' +
      'date as "2026-01-31", which a DateTime reads as midnight, and a time as "2026-01-31T09:30" or ' +
      '"2026-01-31T09:30:00Z": without Z or an offset it is in the column\'s zone, or UTC when its type ' +
      'names none. A Date keeps only the day of such a text. A day or time that does not exist is refused. Any other ' +
      'text ("2026-1-31", "2026-01-31T09", "2026-01-31 9:30am", a stray space) Grist reads with the ' +
      "column's dateFormat first, which can swap day and month."
  )

const HexColor = z
  .string()
  .describe('Hex color "#RRGGBB" or "#RRGGBBAA" (named colors are not supported).')
  .refine((v) => HEX_COLOR_RE.test(v), { error: 'Color must be a hex color like "#FD8182"' })

/** The style keys Grist's conditional rules carry (app/common/Styles.ts). */
const RuleStyle = z.strictObject({
  fillColor: HexColor.optional(),
  textColor: HexColor.optional(),
  fontBold: z.boolean().optional(),
  fontItalic: z.boolean().optional(),
  fontUnderline: z.boolean().optional(),
  fontStrikethrough: z.boolean().optional()
})

const ConditionalRule = z.strictObject({
  formula: z
    .string()
    .describe(
      'Python predicate evaluated per row, e.g. "$Amount > 1000" or "$Status == \'Overdue\'" ' +
        '(any formula syntax, including lookups); the style applies where it is truthy.'
    ),
  style: RuleStyle.describe('What to apply where the formula is true.')
})

/** One column shape, shared by add_table / add_column; modify_column uses .partial(). */
const ColumnDef = z.strictObject({
  colId: ColId,
  type: z
    .string()
    .describe(
      'Grist type: Text, Numeric, Int, Bool, Date, DateTime, Choice, ChoiceList, ' +
        'Ref:TableId, RefList:TableId, Attachments, Any. Omitted, it is Text (or Any for a formula). ' +
        'Required on a new column that sets visibleCol or choices. A DateTime with no zone gets the ' +
        "document's (a column that is a DateTime already keeps its own); name one exactly, as " +
        'DateTime:Europe/London. The table a Ref/RefList names must already exist (or be created by an ' +
        'earlier add_table op); for two tables that reference each other, add both tables first, then ' +
        'add each reference column with add_column.'
    )
    .refine((v) => typeRefusal(v) === undefined, {
      error: ({ input }) => typeRefusal(input as string)
    })
    .optional(),
  label: z
    .string()
    .describe(
      'Column header text. Changing it with modify_column keeps the column id, and the column is ' +
        'then no longer tied to its label (Grist would otherwise rename the id to match).'
    )
    .optional(),
  description: z.string().describe('Column description (the header tooltip).').optional(),
  formula: z
    .string()
    .describe(
      'Python formula. It makes a formula column unless isFormula:false, which makes a DATA column ' +
        'whose formula runs as a default/trigger (see recalcWhen / recalcDeps). A formula set by ' +
        'modify_column on such a DATA column leaves it one; pass isFormula:true to convert it.'
    )
    .optional(),
  isFormula: z.boolean().optional(),
  choices: z
    .array(z.string())
    .describe('Choice/ChoiceList only: allowed values in natural form like ["Open","Closed"].')
    .optional(),
  visibleCol: ColId.describe(
    'Ref/RefList ONLY: the colId IN THE REFERENCED TABLE to display (e.g. "Name"). ' +
      'Pass the readable column name, never a number. The tool wires gristHelper_Display ' +
      'via SetDisplayFormula. Do NOT nest this inside widgetOptions.'
  ).optional(),
  widgetOptions: z
    .record(z.string(), z.unknown())
    .describe(
      'Grist widget settings, e.g. {numMode:"currency", currency:"GBP", decimals:2}, ' +
        '{dateFormat:"DD/MM/YYYY"}, {widget:"HyperLink"|"Markdown"|"Switch"|"CheckBox"}, {wrap:true}, ' +
        '{alignment:"right"}, cell/header styles (fillColor, textColor, fontBold, headerFillColor …), ' +
        'choiceOptions:{<choice>:{fillColor,textColor,fontBold}}. On modify_column these MERGE over ' +
        'the stored options, also when the type changes (null deletes a key). ' +
        'Must NOT contain visibleCol (top-level field) or rulesOptions (use `rules`).'
    )
    .optional(),
  rules: z
    .array(ConditionalRule)
    .describe(
      'Conditional cell styles for this column — the COMPLETE list, in priority order (a later ' +
        'rule overrides an earlier one on the keys it sets). [] removes them all. Omit to leave ' +
        'existing rules alone. Whole-row styles are a separate op: set_row_rules.'
    )
    .optional(),
  recalcWhen: z
    .enum(['default', 'never', 'manual'])
    .describe(
      'Trigger timing for a DATA column with a formula (isFormula:false): "default" = on new ' +
        'records and whenever a recalcDeps column changes; "never" = only when triggered by hand; ' +
        '"manual" = on new records and on any manual edit of the row. Ignored on pure formula columns. ' +
        'A value an operation gives this column is kept, except where Grist runs the formula over it: ' +
        'when recalcDeps names the column itself, and on an edit when the value given equals the one ' +
        'stored while something else in the row changes.'
    )
    .optional(),
  recalcDeps: z
    .array(ColId)
    .describe(
      'Trigger dependencies: colIds of THIS table whose change re-runs the formula (with recalcWhen ' +
        '"default"). Name the column itself for a data-cleaning formula that reacts to its own edits.'
    )
    .optional(),
  reverseCol: ColId.describe(
    'Ref/RefList ONLY: also create a two-way reverse reference column with this colId in the ' +
      'referenced table (a RefList back to this table). Editing either side updates the other.'
  ).optional()
})

// Bounded (2-level) page layout. Grist arranges widgets in a box tree whose orientation ALTERNATES
// with depth (the outer stack is vertical; one level in flips to horizontal), so we expose exactly the
// common case: a vertical stack of rows, where any row may hold several widgets side-by-side. Deeper
// nesting is intentionally out of scope (kept non-recursive → strict-mode-clean: a recursive z.lazy
// schema emits a $ref the strict-mode grammar rejects). Leaves are ALWAYS 0-based indexes into the
// op's own `widgets` — one dialect, in create_page and set_page alike.
const LayoutRow = z.union([
  z.strictObject({
    widget: z
      .number()
      .int()
      .describe('A single widget filling this row: the 0-based index into this op’s `widgets`.'),
    size: z
      .number()
      .describe(
        'Relative HEIGHT weight of this row against the other rows, above 0 (default 1; 2 is twice as ' +
          'tall). A row with no size counts as 1, so give small numbers such as 0.5, 1 or 2, not ' +
          'percentages or pixels.'
      )
      .optional()
  }),
  z.strictObject({
    columns: z
      .array(z.number().int())
      .describe(
        'Two or more widgets placed side-by-side, left→right (same 0-based indexes as `widget`). A ' +
          'row of one is fine but prefer `widget` for that.'
      ),
    sizes: z
      .array(z.number())
      .describe(
        'Relative WIDTH weights above 0, one per entry in `columns`, same order and same length. Omit ' +
          'for equal widths.'
      )
      .optional()
  })
])

const RelativeDate = z
  .array(
    z.strictObject({
      quantity: z.number().int(),
      unit: z.enum(['day', 'week', 'month', 'year']),
      endOf: z.boolean().optional()
    })
  )
  .refine((periods) => periods.length === 1 || periods.length === 2, {
    error: 'A relative date takes one or two periods, the most Grist can show.'
  })
  .describe(
    'A date relative to today, as Grist stores it: one or two periods applied in turn, e.g. ' +
      '[{quantity:-7, unit:"day"}] is 7 days ago and [{quantity:0, unit:"month"}] the 1st of this ' +
      'month; endOf:true takes the last day of that week, month or year instead.'
  )

const WidgetFilter = z.strictObject({
  colId: ColId.describe('The column to filter (a summary column for a groupBy widget).'),
  included: z
    .array(Cell)
    .describe(
      'Show only rows whose value is one of these (Ref, RefList: row ids; ChoiceList: single choices; ' +
        'Date: ISO strings; DateTime: the exact moment, as an ISO string with Z or an offset).'
    )
    .optional(),
  excluded: z.array(Cell).describe('Hide rows whose value is one of these.').optional(),
  min: z
    .union([z.number(), z.string(), RelativeDate])
    .describe(
      'Range lower bound (number; for Date/DateTime columns an ISO date or a relative date). On a ' +
        "DateTime, Grist shows the whole day, in the column's zone, that holds the bound: give noon with " +
        'that zone\'s offset, e.g. "2026-03-04T12:00-08:00" for 4 March in Los Angeles. Without an ' +
        'offset it is read as UTC, which can be another day there.'
    )
    .optional(),
  max: z
    .union([z.number(), z.string(), RelativeDate])
    .describe('Range upper bound, given as `min` is.')
    .optional(),
  pinned: z
    .boolean()
    .describe('Show the filter as a button in the widget’s filter bar (default true).')
    .optional()
})

/** The widget object create_page and set_page share. */
const PageWidget = z.strictObject({
  tableId: TableId.describe(
    'The existing data table this widget shows (the SOURCE table for a groupBy widget).'
  ),
  widgetType: z
    .enum(['grid', 'card', 'card_list', 'form', 'chart', 'custom'], {
      error:
        'widgetType takes grid, card, card_list, form, chart or custom. To keep a calendar that ' +
        'grist_get_schema reported, leave widgetType out; add a new calendar in Grist.'
    })
    .describe(
      'grid (table) | card (single record) | card_list (cards) | form | chart (needs `chart`) | ' +
        'custom (needs `custom`). Omitted, a widget with a `chart` or `custom` block is that type; ' +
        'otherwise a NEW widget defaults to grid and an EXISTING widget keeps its type.'
    )
    .optional(),
  groupBy: z
    .array(ColId)
    .describe(
      'Make this a SUMMARY widget: group tableId by these columns. Grist creates (or reuses) the ' +
        'summary table, normally "<tableId>_summary_<Col>_<Col>" (ids sorted; the step’s ' +
        'resolvedWidgetTables gives its id), holding the group columns, ' +
        '`count`, and a SUM per numeric column; add more with add_column on that table (e.g. ' +
        'formula "AVERAGE($group.Amount)"). `columns`, `sort`, `filters` and `chart` then name the ' +
        'summary table’s columns. [] groups everything into one row.'
    )
    .optional(),
  columns: z
    .array(ColId)
    .describe(
      'The columns this widget SHOWS, in order — the complete list; the rest are hidden in this ' +
        'widget only (data untouched). Omitted on a new widget: every column, or, with no groupBy, a ' +
        'chart’s first two, the table’s Record Card fields for a card or card_list, and a form’s first ' +
        'nine that are not formulas or attachments. A column that add_column adds later goes last in a ' +
        'grid, also in one given `columns`, and is not added to the other types. ' +
        'For a chart this is the axes: first = X axis, then one series per column (with ' +
        'chart.options.multiseries, the first column splits the series and the second is the X axis). ' +
        'A form never asks for a formula column, and once its layout is saved in Grist its questions ' +
        'can only be changed there.'
    )
    .optional(),
  sort: z
    .array(z.string())
    .describe(
      'Widget sort order: colIds, "-" prefix for descending, optional flag suffix ":emptyLast", ' +
        '":naturalSort" or ":orderByChoice", several joined by ";" — e.g. ["-Amount", ' +
        '"Name:emptyLast;naturalSort"]. Complete list; [] clears; omit to leave alone.'
    )
    .optional(),
  filters: z
    .array(WidgetFilter)
    .describe(
      'Widget filters, one per column — the complete list ([] clears; omit to leave alone). ' +
        'Each is included values, excluded values, or a min/max range on a Numeric, Int, Date or ' +
        'DateTime column.'
    )
    .optional(),
  chart: z
    .strictObject({
      type: z.enum(['bar', 'pie', 'donut', 'area', 'line', 'scatter', 'kaplan_meier']),
      options: z
        .record(z.string(), z.unknown())
        .describe(
          'Chart options, merged over the existing ones: stacked, orientation ("v"|"h"), ' +
            'invertYAxis, logYAxis, multiseries, isXAxisUndefined, lineConnectGaps, lineMarkers, ' +
            'errorBars ("symmetric"|"separate"), donutHoleSize (0–1), showTotal, textSize.'
        )
        .optional()
    })
    .describe('widgetType "chart": the chart type and options. Axes come from `columns`.')
    .optional(),
  custom: z
    .strictObject({
      url: z.string().describe('The widget URL (a Grist widget gallery URL works).'),
      access: z
        .enum(['none', 'read table', 'full'])
        .describe(
          'Data access granted to the widget. Omit to keep the stored access; with a new URL it is ' +
            'then "none", no access to the document.'
        )
        .optional()
    })
    .describe(
      'widgetType "custom": the widget URL and its access level. The same URL keeps the widget’s ' +
        'stored settings (column mapping, its own options); a new URL starts the widget afresh, ' +
        'as choosing a Custom URL in Grist does.'
    )
    .optional(),
  title: z
    .string()
    .describe(
      'Widget header. "" → Grist falls back to the table name. Omit to leave an existing title alone.'
    )
    .optional(),
  linkTo: z
    .union([z.number().int(), z.null()])
    .describe(
      'Link this widget to the row selected in another widget on the same page: the 0-based INDEX ' +
        'into this op’s `widgets` (NOT a sectionRef). Resolved automatically from the two tables: ' +
        'same table → this widget follows the selected record (a detail card); this table has a ' +
        'Ref/RefList to the source table → rows referencing the selection; the source table has a ' +
        'Ref to this table → the referenced record; a groupBy source → the rows of the selected ' +
        'group. See linkVia when several columns qualify. Forward references are fine; self-links, ' +
        'cycles and a chart as the source are rejected. null removes an existing link; omit to leave it alone.'
    )
    .optional(),
  linkVia: z
    .string()
    .refine((v) => ColId.safeParse(v).success, {
      error:
        'linkVia takes the id of one column. A value with a comma in it is how grist_get_schema ' +
        'gives a stored link that set_page cannot declare: leave out both linkTo and linkVia to ' +
        'keep it as it is.'
    })
    .describe(
      'colId of the Ref/RefList column that carries `linkTo`, in either table. Needed only when ' +
        'SEVERAL columns qualify — the error lists the candidates.'
    )
    .optional()
})

const PagePosition = z
  .number()
  .int()
  .describe(
    '0-based position in the page list (0 = first), counting every page of the document, ' +
      'including pages access rules hide from the caller. Omit to append (create) or keep (set). A ' +
      'position that would change which page any page is nested under is refused.'
  )
  .optional()

const operation = z.union([
  // ── TABLE ──
  z
    .strictObject({
      op: z.literal('add_table'),
      tableId: TableId,
      columns: z
        .array(ColumnDef)
        .describe('At least one column. Do NOT include manualSort — Grist adds it.')
    })
    .describe(
      'When Grist’s stock empty Table1 is the only table and nobody has put it to use, this also removes ' +
        'it and its page, unless the spec names Table1 or has a set_page or remove_page.'
    ),
  z.strictObject({
    op: z.literal('rename_table'),
    tableId: TableId,
    newTableId: TableId
  }),
  z
    .strictObject({ op: z.literal('remove_table'), tableId: TableId })
    .describe(
      'HARD delete: the table, its rows, its widgets and its summary tables, and every page then ' +
        'left with no widget, one that was already empty included. A Ref column to it takes the type ' +
        'and values of the column it showed, or becomes an Int of row ids; a RefList becomes Text; a ' +
        'formula that names the table errors. Reversible only via the undo token.'
    ),
  // ── COLUMN ──
  z
    .strictObject({ op: z.literal('add_column'), tableId: TableId, column: ColumnDef })
    .describe(
      'The new column goes last in every grid that shows the table, and on the table’s Record Card while ' +
        'nobody has changed that card. It goes in no other card, chart, form or custom widget. To place, ' +
        'hide or show it in a widget, use set_page with `columns`.'
    ),
  z.strictObject({
    op: z.literal('modify_column'),
    tableId: TableId,
    colId: ColId,
    changes: ColumnDef.partial().describe(
      'Fields to change; the rest stay as they are. type is needed only to change the type. A new type ' +
        "other than Any converts a data column's values as Grist's interface does, from the text each " +
        'cell shows: a ChoiceList becomes "VIP, New", a Ref the value it shows. In the same op give a ' +
        'new Ref or RefList its visibleCol, or the text is matched with row ids, and a new Date or ' +
        'DateTime the dateFormat its text is in, unless that is ISO. A cell Grist cannot read as the ' +
        'new type holds its text, and the step counts the ones you can read. Trigger formulas of other ' +
        'columns that depend on this one, or on any edit of the row, can run. Between Date and ' +
        "DateTime each date keeps its day in the column's zone, a DateTime loses its time, and text " +
        'stays. On-demand tables are not converted. Page filters on the column keep their old values: ' +
        'set them again.'
    )
  }),
  z.strictObject({
    op: z.literal('rename_column'),
    tableId: TableId,
    colId: ColId,
    newColId: ColId
  }),
  z.strictObject({ op: z.literal('remove_column'), tableId: TableId, colId: ColId }),
  z
    .strictObject({
      op: z.literal('set_row_rules'),
      tableId: TableId,
      rules: z
        .array(ConditionalRule)
        .describe('The complete list of row rules, in priority order. [] removes them all.')
    })
    .describe(
      'Conditional ROW styles for a table: Grist stores them on the table, so every widget showing it ' +
        'applies them. Per-column cell styles are the column’s own `rules` (add_column / modify_column).'
    ),
  // ── RECORDS ──
  z.strictObject({
    op: z.literal('add_records'),
    tableId: TableId,
    records: z
      .array(RecordFields)
      .describe(
        'At least one record; column-named natural values. A column a record leaves out takes ' +
          'its type default (0 for Numeric and Int, "" for Text, false for Bool, empty otherwise) ' +
          'or its trigger formula. Records naming different columns are applied shape by shape ' +
          'and load slower, so give every record of a bulk load the same columns. The step ' +
          'reports the new row ids in record order: rowIds up to 1,000 records, rowIdRanges above.'
      )
  }),
  z.strictObject({
    op: z.literal('update_records'),
    tableId: TableId,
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
    tableId: TableId,
    rowIds: z
      .array(z.number().int())
      .describe('Positive rowIds to delete. Keep batches reasonable (≤500 recommended).')
  }),
  // ── KEYED UPSERT ──
  z.strictObject({
    op: z.literal('upsert_records'),
    tableId: TableId,
    records: z
      .array(
        z.strictObject({
          require: RecordFields.describe(
            'Key columns used to find the existing row. Must be non-empty.'
          ),
          fields: RecordFields.describe('Columns written on insert or update.')
        })
      )
      .describe('Each row: {require, fields}. Compiles to BulkAddOrUpdateRecord.'),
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
    tableId: TableId,
    where: WhereFilter.describe(
      `${WhereFilter.description} Stricter than grist_query's: refused are a value the column's type ` +
        'does not store ("Alice" or null for a Ref, "5" for a number, 1 for a Bool, a time for a ' +
        'Date), a DateTime without Z or an offset, an empty list of ' +
        'values, and anything but null on a ChoiceList, RefList or Attachments column. To change ' +
        'those rows, list them with grist_query, then use update_records or remove_records. ' +
        "The matching rows are read before the write, so another user's edit in between is not seen."
    ),
    set: RecordFields,
    maxRows: z
      .number()
      .int()
      .describe(
        'Cap on rows this op may touch (default 1000). Matching MORE than the cap is an error — ' +
          'the op never silently writes a partial subset.'
      )
      .optional(),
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
    tableId: TableId,
    where: WhereFilter.refine((where) => Object.keys(where).length > 0, {
      error:
        'delete_where needs at least one column in "where": an empty filter matches every row. ' +
        'To delete chosen rows use remove_records with their ids (grist_query lists them); to ' +
        'drop the table use remove_table.'
    }).describe('As in update_where, with at least one column.'),
    maxRows: z
      .number()
      .int()
      .describe(
        'Cap on rows this op may delete (default 1000). Matching MORE than the cap is an error — ' +
          'the op never silently deletes a partial subset.'
      )
      .optional(),
    dryRun: z
      .boolean()
      .describe(
        'Preview: count the rows `where` matches and delete NOTHING. Cheap (one filter read, no fork). ' +
          'The step reports `matched`.'
      )
      .optional()
  }),
  // ── PAGES (views / widgets) ── read/apply-interleaved, inside the spec's one undo token.
  z
    .strictObject({
      op: z.literal('remove_page'),
      viewRef: z.number().int().describe('The page id to delete (a _grist_Views rowId).')
    })
    .describe(
      'HARD delete of a page and ALL its widgets. Data tables stay, but a summary table that no ' +
        'other widget shows is removed with its widget, including any columns added to it. ' +
        'Reversible only via the undo token, which restores the summary table too. Refused when ' +
        'access rules hide the table of any widget on the page from you.'
    ),
  z
    .strictObject({
      op: z.literal('create_page'),
      name: z.string().describe('Page title shown in the document nav tree.'),
      widgets: z
        .array(PageWidget)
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
        .optional(),
      position: PagePosition
    })
    .describe(
      'Create a new page (view) and its widgets in one reversible operation. Resolves each table, mints ' +
        'the page + sections, then sets the name, titles, cursor links and layout. Returns ' +
        'resolvedViewRef + resolvedSectionRefs (use them with set_page / remove_page).'
    ),
  z
    .strictObject({
      op: z.literal('set_page'),
      viewRef: z
        .number()
        .int()
        .describe(
          'The page id to reconcile (a _grist_Views rowId): resolvedViewRef from a prior create_page, ' +
            'or from grist_get_schema with includePages.'
        ),
      name: z.string().describe('New page title. Omit to leave the title unchanged.').optional(),
      widgets: z
        .array(
          PageWidget.extend({
            sectionRef: z
              .number()
              .int()
              .describe(
                'The LIVE widget this entry reconciles against (from grist_get_schema includePages, ' +
                  'or a prior create_page/set_page result). Omit and it matches the first unclaimed ' +
                  'live widget on the same tableId and groupBy, or is created when there is none.'
              )
              .optional()
          })
        )
        .describe(
          'The page’s COMPLETE desired widget set. Any live widget you do not list here is REMOVED ' +
            '(its data table stays, but a summary table no other widget shows goes with it, added ' +
            'columns included; the undo token restores it). Listed widgets are matched to live ones, by sectionRef ' +
            'when given and else by tableId and groupBy in declaration order, and updated in place; unmatched ones ' +
            'are created. Individual fields stay partial: omit title/widgetType/linkTo to leave those ' +
            'as they are. [] is rejected — use remove_page to delete a page. Refused when access rules ' +
            'hide the table of any widget on the page from you.'
        )
        .optional(),
      layout: z
        .array(LayoutRow)
        .describe(
          'New arrangement; leaves are 0-based indexes into `widgets` (so this requires `widgets`), ' +
            'every widget exactly once. Omit to keep the page’s current arrangement — removed widgets ' +
            'are dropped from it and new ones appended as full-width rows.'
        )
        .optional(),
      position: PagePosition
    })
    .describe(
      'Reconcile an existing page to a desired state, in one reversible operation: rename it, and/or ' +
        'declare the widgets it should have. Field-level partial — omitting name, widgets or layout ' +
        'leaves that aspect untouched, so {viewRef, name} is a pure rename. When `widgets` IS present ' +
        'it is the complete set, so this one op adds, removes, retitles, retypes, re-links and ' +
        'rearranges widgets together. Returns resolvedSectionRefs for the final widget set, in ' +
        'declaration order.'
    )
])

export const ApplySpecSchema = z.strictObject({
  docId: DocId,
  mode: z
    .enum(['apply', 'validate', 'undo'])
    .describe(
      'apply (default): mutate the doc. validate: dry-run the SAME operations on a throwaway fork and ' +
        'return a classified report — nothing touches the real doc. undo: revert a prior apply.'
    )
    .optional(),
  operations: z
    .union([
      z.array(operation),
      z
        .string()
        .describe(
          'The same operations array as a JSON-encoded string, for clients that serialize it'
        )
    ])
    .describe(
      'Ordered, heterogeneous operations, executed top-to-bottom inside ONE undo bundle: the returned ' +
        'undoToken reverts the whole spec in a single call, and a mid-spec failure rolls the committed ' +
        'operations back the same way. Required for mode apply. With mode validate, leave it out or ' +
        'pass [] to list the formula errors already in the document. Not used by mode undo.'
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
      'Returned by a prior apply. Required when mode is undo. Inverse replay of the bundled actions, ' +
        'not a DB rollback. Single-use: the undo is refused once history records an undo of the ' +
        'token, and also when the token’s last action is older than the document’s last 100 or ' +
        'access rules hide the history, because then that cannot be checked.'
    )
    .optional()
})

type SpecOperation = z.infer<typeof operation>

/** The parsed tool input — what runApplySpec takes. */
export type ApplySpecParams = z.infer<typeof ApplySpecSchema>

/**
 * The VALIDATION twin of ApplySpecSchema. Same members, different dispatch: the
 * wire schema above must stay a plain union (Anthropic strict mode rejects
 * `oneOf`, which is what a discriminated union emits), but a plain union's
 * failure reads "operations: Invalid input" — every member failed, so zod
 * reports none of them. Dispatching on `op` here makes a rejection name the
 * bad op ("Invalid discriminator value. Expected 'add_table' | …") or the bad
 * field inside the right member. The string form of `operations` is parsed
 * BEFORE the array check for the same reason: wrapped in a union with the
 * array, its issues would vanish too. src/index.ts registers this twin as the
 * validator and ApplySpecSchema as the advertised shape.
 */
export const ApplySpecValidator = ApplySpecSchema.extend({
  operations: z.preprocess((value) => {
    if (typeof value !== 'string') return value
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }, z.array(z.discriminatedUnion('op', operation.options)).optional())
})

// ─────────────────────────────────────────────────────────────────────────────
// Output schema
// ─────────────────────────────────────────────────────────────────────────────

const AppliedStepSchema = z.object({
  opIndex: z.number(),
  op: z.string(),
  // The applyUserActions this op rode. Several ops share one actionNum when they compile into the
  // same batch; -1 marks a step that wrote nothing (dry run, 0-match).
  actionNum: z.number(),
  actionHash: z.string().nullable(),
  summary: z.string(),
  // `isModification` from the apply envelope: false ⇒ the engine stored nothing (e.g. an update whose
  // submitted values already matched). true is emitted ONLY when this op was alone in its batch —
  // otherwise it belongs to the batch, not to this op, and reporting it would be a guess.
  modified: z.boolean().optional(),
  // Upsert only: input records the engine resolved to NO write (recordIds[i] === []),
  // i.e. multi-match under onMany:none, or onMissing/onMatch:skip. Derived from the
  // retValue, not a guess — 0 is omitted.
  skipped: z.number().optional(),
  rowIds: z
    .array(z.number())
    .optional()
    .describe(
      'add_records only: the ids of the new rows, in the order of its records. Above 1,000 records ' +
        'rowIdRanges takes its place.'
    ),
  rowIdRanges: z
    .array(z.array(z.number()).length(2))
    .optional()
    .describe(
      'add_records of more than 1,000 records: the ids of the new rows as [first, last] pairs, both ' +
        'included, in the order of its records. [[5, 2004]] is 2,000 rows, record 0 being row 5.'
    ),
  // Conditional ops (update_where/delete_where) only: how many rows the filter matched.
  // Always present for those ops (incl. dryRun previews and 0-match); the defining metric.
  matched: z.number().optional(),
  // True on a dryRun preview step (nothing was written). Set explicitly so the top-level
  // accounting never confuses a 0-match preview with a genuine 0-match no-op.
  dryRun: z.boolean().optional(),
  // Pages: the page id and its widget/section ids — minted by create_page, or the final
  // reconciled set (minted + matched, in declaration order) from set_page.
  resolvedViewRef: z.number().optional(),
  resolvedSectionRefs: z.array(z.number()).optional(),
  // Pages: parallel to resolvedSectionRefs, the table each widget shows — a groupBy widget
  // reports the engine-minted summary table id, which is what add_column / grist_query take.
  resolvedWidgetTables: z.array(z.string()).optional()
})

/** One (table, column, exception class) group of errored cells — validate.ts's FormulaErrorGroup. */
const FormulaErrorSchema = z.object({
  tableId: z.string(),
  colId: z.string(),
  name: z.string().describe('Python exception class, e.g. ZeroDivisionError.'),
  message: z.string().describe('The engine’s message for the lowest errored row of this group.'),
  traceback: z
    .string()
    .describe('Full Python traceback (identical across the rows of one formula).'),
  count: z.number().describe('How many cells of this column raised this exception.'),
  rowIds: z
    .array(z.number())
    .describe(
      'Up to 10 errored row ids, ascending — a sample, not the full set, once count exceeds 10.'
    )
})

const FormulaCheckIncomplete = z
  .string()
  .optional()
  .describe(
    'Present when the check of what the operations stored could not see every cell, with the reason: ' +
      'formulaErrors may then be short, and an empty list does not mean there are no errors.'
  )

/** The report shape — declared as the tool's outputSchema, so it is also the type the core returns. */
export const ApplySpecOutputSchema = z.object({
  success: z
    .boolean()
    .describe(
      'false when an apply failed mid-spec (see partial/reverted) or an undo reverted nothing.'
    ),
  mode: z.enum(['apply', 'validate', 'undo']),
  docId: z.string(),
  applied: z
    .array(AppliedStepSchema)
    .optional()
    .describe(
      'apply mode: the steps that finished, in the order they committed, with engine-resolved ' +
        'ids. The operation at failedOpIndex is listed too when its main write committed and a ' +
        'follow-up write (rules, trigger settings, a reverse column, unread text) failed. When it is not listed, ' +
        'some of its writes may still have committed; the rollback and the undoToken cover those too.'
    ),
  undoToken: z
    .object({ actionNums: z.array(z.number()), actionHashes: z.array(z.string()) })
    .optional()
    .describe(
      'apply mode: pass back verbatim with mode:"undo" to revert every operation in one call; ' +
        'single-use. Absent when Grist reports no change (dry runs, no matches, values already ' +
        'current); it reports one for a remove_records of rows already gone, so that gets a token. ' +
        'Also returned when Grist refused the rollback, so the committed part can still be reverted.'
    ),
  partial: z
    .boolean()
    .optional()
    .describe(
      'apply mode, on failure: true if some operations had committed, or may have, before the failure.'
    ),
  unconfirmedWrite: z
    .string()
    .optional()
    .describe(
      'apply mode, on failure: present when the connection to Grist closed before it answered a ' +
        'write or the rollback, which may then be on the document. Read the document before you retry.'
    ),
  failedOpIndex: z
    .number()
    .optional()
    .describe(
      'apply mode, on failure: the operation that failed. Absent when the failing engine call ' +
        'carried several operations; the message then names their range.'
    ),
  reverted: z
    .object({
      attempted: z.boolean(),
      reverted: z.boolean(),
      actionNum: z.number().optional(),
      note: z.string()
    })
    .optional()
    .describe(
      'apply mode, on failure: what the automatic compensating rollback did. reverted is true when ' +
        'Grist applied it and stored a change, as history action actionNum; Grist does not report ' +
        'the resulting values, and access rules can stop part of a rollback without an error.'
    ),
  formulaErrors: z
    .array(FormulaErrorSchema)
    .optional()
    .describe(
      'apply mode, on success: the formula cells this spec put in error, in tables it does not ' +
        'name too, one entry per (table, column, exception) group. The spec stays committed; fix ' +
        'the formula or undo. An error that was there before is listed only where the spec changed ' +
        'that formula or set that conditional rule. In an on-demand table only the formulas the spec set are checked.'
    ),
  formulaCheckIncomplete: FormulaCheckIncomplete,
  validation: z
    .object({
      ok: z
        .boolean()
        .describe(
          'true: on a fork of the document as it stands, every operation succeeded and put no cell ' +
            'in error. The caller owns the fork, so this does not check whether the caller may ' +
            'make the change: apply can still refuse a viewer, or an editor a rule blocks. A ' +
            'formula in a table with no rows has no cell to check, and in an on-demand table only the ' +
            'formulas the operations set are checked.'
        ),
      structuralError: z
        .string()
        .nullable()
        .describe('The operation that would fail and why, in the words apply would use.'),
      formulaErrors: z.array(FormulaErrorSchema),
      formulaCheckIncomplete: FormulaCheckIncomplete,
      note: z
        .string()
        .optional()
        .describe(
          'Which type changes left cells that hold text and no value of the new type, and how many; ' +
            'which tables an undo may not restore exactly; or why the fork could not be deleted.'
        )
    })
    .optional()
    .describe(
      'validate mode: what the same operations did on a throwaway fork, and one entry per (table, ' +
        'column, exception) group of cells they put in error, with its count, a row-id sample and ' +
        'the Python traceback. With no operations: every formula error the document holds now, ' +
        'on-demand tables left out. The real document was not touched.'
    ),
  undoResult: z
    .object({
      reverted: z.boolean(),
      actionNum: z.number(),
      warning: z.string()
    })
    .optional()
    .describe(
      'undo mode: the history action Grist recorded the undo as; reverted is false when it stored ' +
        'no change. Plus the caveats of inverse replay.'
    ),
  atomicityNote: z.string().optional(),
  message: z.string().describe('Human-readable summary of what happened.')
})

/** The report shape is the schema above — derived, so the two can never drift apart. */
export type AppliedStep = z.infer<typeof AppliedStepSchema>
export type ApplySpecOutput = z.infer<typeof ApplySpecOutputSchema>

const DEFAULT_MAX_ROWS = 1000

const BUNDLE_NOTE =
  'The undoToken covers every write that Grist confirmed for this spec. mode:"undo" reverts them as a ' +
  'single history action by replaying the inverse of each write; it is not a database transaction.'

// ─────────────────────────────────────────────────────────────────────────────
// Operation kinds — the DSL union parses straight into compile.ts / pages.ts
// ─────────────────────────────────────────────────────────────────────────────

type PagesSpecOp = Extract<SpecOperation, { op: 'create_page' | 'set_page' | 'remove_page' }>
type WhereSpecOp = Extract<SpecOperation, { op: 'update_where' | 'delete_where' }>
type RowRulesSpecOp = Extract<SpecOperation, { op: 'set_row_rules' }>
/** Everything compile.ts takes verbatim (the where-ops need row-id resolution first). */
type PlainSpecOp = Exclude<SpecOperation, PagesSpecOp | WhereSpecOp | RowRulesSpecOp>

const PAGES_OPS = new Set<SpecOperation['op']>(['create_page', 'set_page', 'remove_page'])

function isPagesOp(op: SpecOperation): op is PagesSpecOp {
  return PAGES_OPS.has(op.op)
}

function isWhereOp(op: SpecOperation): op is WhereSpecOp {
  return op.op === 'update_where' || op.op === 'delete_where'
}

function isRowRulesOp(op: SpecOperation): op is RowRulesSpecOp {
  return op.op === 'set_row_rules'
}

/**
 * A failure attributed to one operation, or to the range `opIndex`..`lastOpIndex` of operations
 * that shared the failing engine call. It is the only throw shape the spec walk produces.
 */
class OpFailure extends Error {
  constructor(
    readonly opIndex: number,
    readonly opName: string,
    message: string,
    readonly lastOpIndex = opIndex
  ) {
    super(message)
    this.name = 'OpFailure'
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Doc schema from the openDoc meta tables
// ─────────────────────────────────────────────────────────────────────────────

function metaColumn(table: TableDataAction, colId: string): unknown[] {
  return table[3][colId] ?? []
}

/** tableRef → tableId, off a `_grist_Tables` snapshot (what `_grist_Tables_column.parentId` points at). */
function tableIdsByRef(tables: TableDataAction): Map<number, string> {
  const byRef = new Map<number, string>()
  const tableIds = metaColumn(tables, 'tableId')
  for (const [i, ref] of tables[2].entries()) {
    const tableId = tableIds[i]
    if (typeof tableId === 'string') byRef.set(ref, tableId)
  }
  return byRef
}

/**
 * What Grist does with the trigger formula of the column `colRef`. It runs none in an on-demand table,
 * and it keeps recalcDeps when the formula is cleared.
 */
function triggerInfo(
  { formula, isFormula }: Pick<ColumnInfo, 'formula' | 'isFormula'>,
  colRef: unknown,
  recalcWhen: unknown,
  recalcDeps: unknown,
  onDemand = false
) {
  const deps = Array.isArray(recalcDeps) ? recalcDeps : []
  const runs = !onDemand && !isFormula && Boolean(formula)
  const followsDeps = runs && recalcWhen === RECALC_WHEN.default && deps.length > 0
  return {
    recomputes: followsDeps || (runs && recalcWhen === RECALC_WHEN.manual),
    recalcWhen: recalcWhen as number,
    runsOnNewRows: followsDeps,
    cleansItself: deps.includes(colRef)
  }
}

/**
 * tableId → its columns, built from the `_grist_Tables` / `_grist_Tables_column` snapshot openDoc
 * hands back for free. This is compile.ts's whole view of the document.
 */
function buildDocSchema(meta: Record<string, TableDataAction>): WorkingSchema {
  const tables = meta._grist_Tables
  const columns = meta._grist_Tables_column
  if (!tables || !columns) {
    throw new Error(
      'openDoc did not return the _grist_Tables / _grist_Tables_column metadata this tool needs to ' +
        'type-check the spec. The document may still be loading — retry the call.'
    )
  }
  const tableIdByRef = tableIdsByRef(tables)
  const schema: WorkingSchema = new Map()
  const summarySources = metaColumn(tables, 'summarySourceTable')
  const onDemand = metaColumn(tables, 'onDemand')
  for (const [ref, tableId] of tableIdByRef) {
    const row = tables[2].indexOf(ref)
    schema.set(tableId, {
      columns: new Map(),
      summaryOf: tableIdByRef.get(summarySources[row] as number),
      onDemand: onDemand[row] === true
    })
  }

  const parentIds = metaColumn(columns, 'parentId')
  const colIds = metaColumn(columns, 'colId')
  const types = metaColumn(columns, 'type')
  const widgetOptions = metaColumn(columns, 'widgetOptions')
  const isFormulas = metaColumn(columns, 'isFormula')
  const formulas = metaColumn(columns, 'formula')
  const recalcWhen = metaColumn(columns, 'recalcWhen')
  const recalcDeps = metaColumn(columns, 'recalcDeps')
  const visibleCols = metaColumn(columns, 'visibleCol')
  for (let i = 0; i < colIds.length; i++) {
    const table = schema.get(tableIdByRef.get(parentIds[i] as number) ?? '')
    const colId = colIds[i]
    if (table === undefined || typeof colId !== 'string') continue
    const stored = widgetOptions[i]
    const formula = formulas[i]
    // What the write guard in compile.ts reads: a formula column refuses data writes.
    const computed = {
      isFormula: isFormulas[i] === true,
      formula: typeof formula === 'string' ? formula : ''
    }
    table.columns.set(colId, {
      type: typeof types[i] === 'string' ? (types[i] as string) : 'Any',
      ...computed,
      ...triggerInfo(computed, columns[2][i], recalcWhen[i], recalcDeps[i], table.onDemand),
      colRef: columns[2][i],
      visibleCol: visibleCols[i] as number,
      ...(typeof stored === 'string' && stored ? { widgetOptions: stored } : {})
    })
  }
  return schema
}

// ─────────────────────────────────────────────────────────────────────────────
// Pristine-Table1 auto-drop — every new Grist doc is minted with a stock Table1
// ─────────────────────────────────────────────────────────────────────────────

/**
 * True iff nobody has put the stock Table1 to use: it is the only table, in the one widget of the one
 * page, none of them renamed or configured. How the widget looks (a width, sort, column order, hidden
 * column or theme) does not count. The
 * rows are read at the drop, not here.
 */
function isStockDoc({ meta }: DocHandle): boolean {
  const rows = (tableId: string): MetaRow[] => {
    const table = meta[tableId]
    return table ? metaRows(table) : []
  }
  const [table, ...otherTables] = rows('_grist_Tables')
  const [page, ...otherPages] = rows('_grist_Views')
  const columns = rows('_grist_Tables_column').filter((c) => c.colId !== 'manualSort')
  // The page's widget, then the raw data and record card views every table has.
  const sections = rows('_grist_Views_section')
  const [onPage, ...others] = sections
  return (
    table?.tableId === 'Table1' &&
    page?.name === 'Table1' &&
    otherTables.length + otherPages.length === 0 &&
    columns.map((c) => c.colId).join() === 'A,B,C' &&
    columns.every(
      (c) =>
        c.type === 'Any' &&
        c.isFormula &&
        c.label === c.colId &&
        !c.formula &&
        !c.description &&
        !c.widgetOptions
    ) &&
    onPage?.parentId === page.id &&
    onPage.parentKey === 'record' &&
    others.length === 2 &&
    sections.every((s) => !s.title && !s.description && !s.options) &&
    rows('_grist_Filters').length === 0 &&
    rows('_grist_Triggers').length === 0 &&
    // Grist keeps one default rule in a document that has no access rules.
    rows('_grist_ACLRules').length === 1
  )
}

/**
 * Whether the spec leaves the stock Table1 with no use. Deliberately conservative: set_page and
 * remove_page can name its page, and a spec whose JSON mentions "Table1" ANYWHERE (op target,
 * Ref:Table1 type, even a cell value) keeps it. A skipped cleanup is a cosmetic miss, a wrong drop
 * destroys a table.
 */
function wantsTable1Drop(operations: SpecOperation[]): boolean {
  return (
    operations.some((op) => op.op === 'add_table') &&
    !operations.some(({ op }) => op === 'set_page' || op === 'remove_page') &&
    !JSON.stringify(operations).includes('Table1')
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Compilation with spec-global error attribution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compile one segment, restating any failure with the operation's SPEC-GLOBAL index — a segment
 * starts wherever the previous pages/where op ended, so the segment-local index CompileError
 * carries would name the wrong operation in any spec that mixes them.
 */
function compileSegment(
  ops: CompileOp[],
  indexes: number[],
  { schema, timezone }: ApplySession
): CompiledBatch[] {
  try {
    return compileOps(ops, schema, timezone)
  } catch (err) {
    if (err instanceof CompileError) {
      throw new OpFailure(indexes[err.opIndex] ?? indexes[0] ?? 0, err.op, err.detail)
    }
    throw new OpFailure(indexes[0] ?? 0, ops[0]?.op ?? 'operation', (err as Error).message)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// where-ops — resolve matched row ids through the one REST read this tool makes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Row ids matching `where`, newest doc state, once `encodeFilter` has checked every filter value.
 * Over-fetches one row past maxRows: matching MORE than the cap is an error, never a silent partial write.
 */
async function resolveWhere(
  env: GristEnv,
  docId: string,
  tableId: string,
  where: Record<string, unknown>,
  maxRows: number,
  schema: WorkingSchema
): Promise<number[]> {
  const { records } = await rest<{ records: Array<{ id: number }> }>(
    env,
    'POST',
    `/docs/${docId}/tables/${tableId}/records/list`,
    { filter: encodeFilter(tableId, where, schema), limit: maxRows + 1 }
  )
  if (records.length > maxRows) {
    throw new Error(
      `more than ${maxRows} rows match the filter${maxRows === DEFAULT_MAX_ROWS ? ` (the default maxRows cap)` : ` (this op's maxRows cap)`}. ` +
        'Affecting only some of the matching rows would be a silent partial write, so nothing was changed. ' +
        'Raise maxRows to cover them all, or narrow the filter.'
    )
  }
  return records.map((r) => r.id)
}

/** The compile-side op a resolved where-op becomes. */
function whereToCompileOp(op: WhereSpecOp, matchedRowIds: number[]): CompileOp {
  return op.op === 'update_where'
    ? { op: 'update_where', tableId: op.tableId, matchedRowIds, set: op.set }
    : { op: 'delete_where', tableId: op.tableId, matchedRowIds }
}

// ─────────────────────────────────────────────────────────────────────────────
// visibleCol display wiring — needs colRefs the engine only reveals after the write
// ─────────────────────────────────────────────────────────────────────────────

const REF_TYPE_RE = /^(?:Ref|RefList):(.+)$/

/** The two meta tables the compiler's schema is built from, read FRESH from the engine. */
async function liveMeta(doc: DocHandle): Promise<Record<string, TableDataAction>> {
  const [tables, columns] = await Promise.all([
    doc.fetchTable('_grist_Tables'),
    doc.fetchTable('_grist_Tables_column')
  ])
  return { _grist_Tables: tables, _grist_Tables_column: columns }
}

/** `tableId.colId` → colRef, read FRESH: the openDoc snapshot predates this spec's own columns. */
async function readColRefs(doc: DocHandle): Promise<Map<string, number>> {
  const { _grist_Tables: tables, _grist_Tables_column: columns } = await liveMeta(doc)
  if (!tables || !columns)
    throw new Error('the engine returned no _grist_Tables / _grist_Tables_column')
  const tableIdByRef = tableIdsByRef(tables)
  const refs = new Map<string, number>()
  const parentIds = metaColumn(columns, 'parentId')
  const colIds = metaColumn(columns, 'colId')
  for (const [i, colRef] of columns[2].entries()) {
    const tableId = tableIdByRef.get(parentIds[i] as number)
    const colId = colIds[i]
    if (tableId !== undefined && typeof colId === 'string') refs.set(`${tableId}.${colId}`, colRef)
  }
  return refs
}

/**
 * Give a Ref/RefList column a readable display: a `gristHelper_Display` formula column plus the
 * visibleCol pointer, exactly as the Grist client writes them (ColumnRec.ts). The SetDisplayFormula
 * tuple takes field_ref BEFORE col_ref — passing the colRef as field_ref silently wires nothing.
 */
async function wireDisplay(
  session: ApplySession,
  opIndex: number,
  op: string,
  tableId: string,
  colId: string,
  colType: string,
  visibleColId: string
): Promise<AppliedStep> {
  const refTableId = REF_TYPE_RE.exec(colType)?.[1]
  if (refTableId === undefined) {
    throw new OpFailure(
      opIndex,
      op,
      `Column "${colId}" has visibleCol "${visibleColId}" but type "${colType}" is not a Ref/RefList type.`
    )
  }
  const refs = await readColRefs(session.doc)
  const colRef = refs.get(`${tableId}.${colId}`)
  if (colRef === undefined) {
    throw new OpFailure(
      opIndex,
      op,
      `Could not resolve colRef for "${tableId}.${colId}" to wire its display.`
    )
  }
  const visibleColRef = refs.get(`${refTableId}.${visibleColId}`)
  if (visibleColRef === undefined) {
    throw new OpFailure(
      opIndex,
      op,
      `visibleCol "${visibleColId}" not found in referenced table "${refTableId}" for ` +
        `"${tableId}.${colId}". Use a real colId from "${refTableId}".`
    )
  }
  const result = await applyOrFail(session, opIndex, op, [
    ['SetDisplayFormula', tableId, null, colRef, `$${colId}.${visibleColId}`],
    ['UpdateRecord', '_grist_Tables_column', colRef, { visibleCol: visibleColRef }]
  ])
  return {
    opIndex,
    op,
    actionNum: result.actionNum,
    actionHash: result.actionHash,
    summary: `Wired readable display ${tableId}.${colId} → ${visibleColId}`,
    ...(result.isModification ? {} : { modified: false })
  }
}

type ColumnDefSpec = Partial<z.infer<typeof ColumnDef>>

/**
 * The settings a column op cannot carry in its own AddVisibleColumn/AddTable payload: each needs an
 * engine-minted id, and `description` is silently dropped by doAddColumn (it copies a fixed key
 * set; ModifyColumn stores it), so on add it follows as a ModifyColumn against the resolved id.
 */
function needsWiring(c: ColumnDefSpec, onAdd: boolean): boolean {
  return (
    c.visibleCol !== undefined ||
    c.rules !== undefined ||
    c.recalcWhen !== undefined ||
    c.recalcDeps !== undefined ||
    c.reverseCol !== undefined ||
    (onAdd && c.description !== undefined)
  )
}

/** The columns of one op that asked for post-write wiring. */
function columnWirings(op: PlainSpecOp): Array<{ colId: string; spec: ColumnDefSpec }> {
  if (op.op === 'add_table') {
    return op.columns.flatMap((c) => (needsWiring(c, true) ? [{ colId: c.colId, spec: c }] : []))
  }
  if (op.op === 'add_column') {
    return needsWiring(op.column, true) ? [{ colId: op.column.colId, spec: op.column }] : []
  }
  if (op.op === 'modify_column' && needsWiring(op.changes, false)) {
    return [{ colId: op.colId, spec: op.changes }]
  }
  return []
}

/** Grist stores a table or column under another id when the one asked for is taken, and reports success. */
function assertStoredAs(opIndex: number, op: string, wanted: string, stored: unknown): void {
  if (stored === wanted || typeof stored !== 'string') return
  throw new OpFailure(
    opIndex,
    op,
    `Grist stored "${wanted}" as "${stored}", because "${wanted}" is already the id of something that ` +
      "access rules hide from this API key's user, or that someone else made while this call ran. " +
      `Later operations that name "${wanted}" would reach that one. Fix: choose another id.`
  )
}

/** A step for writes that ran through the recorder: named after the first apply, or -1 if there was none. */
function recordedStep(
  session: ApplySession,
  before: number,
  opIndex: number,
  op: string,
  summary: string,
  extra: Partial<AppliedStep> = {}
): AppliedStep {
  const own = session.recorded.slice(before)
  return {
    opIndex,
    op,
    actionNum: own[0]?.actionNum ?? -1,
    actionHash: own[0]?.actionHash ?? null,
    summary,
    ...(own.some((r) => r.isModification) ? {} : { modified: false }),
    ...extra
  }
}

/** Conditional cell styles — src/rules.ts does the reconcile, through the recorder. */
async function wireRules(
  session: ApplySession,
  opIndex: number,
  op: string,
  tableId: string,
  colId: string,
  rules: NonNullable<ColumnDefSpec['rules']>
): Promise<AppliedStep> {
  const before = session.recorded.length
  let sync: RulesSync
  try {
    sync = await syncColumnRules(session.doc, session.apply, tableId, colId, rules)
  } catch (err) {
    throw new OpFailure(
      opIndex,
      op,
      `conditional rules on ${tableId}.${colId}: ${(err as Error).message}`
    )
  }
  return recordedStep(session, before, opIndex, op, describeRules(`${tableId}.${colId}`, sync))
}

function describeRules(owner: string, sync: RulesSync): string {
  if (sync.added === 0 && sync.removed === 0) return `${owner}: no conditional rules to change`
  return `Set ${sync.added} conditional rule(s) on ${owner}${sync.removed > 0 ? ` (replaced ${sync.removed})` : ''}`
}

const RECALC_WHEN = { default: 0, never: 1, manual: 2 } as const

/** Trigger-formula settings: recalcDeps are colRefs of the same table, so they resolve after the write. */
async function wireRecalc(
  session: ApplySession,
  opIndex: number,
  op: string,
  tableId: string,
  colId: string,
  spec: ColumnDefSpec
): Promise<AppliedStep> {
  const refs = await readColRefs(session.doc)
  const colRef = refs.get(`${tableId}.${colId}`)
  if (colRef === undefined)
    throw new OpFailure(
      opIndex,
      op,
      `Could not resolve colRef for "${tableId}.${colId}" to set its trigger settings.`
    )
  const fields: Record<string, unknown> = {}
  if (spec.recalcWhen !== undefined) fields.recalcWhen = RECALC_WHEN[spec.recalcWhen]
  if (spec.recalcDeps !== undefined) {
    const deps = spec.recalcDeps.map((dep) => {
      const ref = refs.get(`${tableId}.${dep}`)
      if (ref === undefined)
        throw new OpFailure(
          opIndex,
          op,
          `recalcDeps on "${tableId}.${colId}" names "${dep}", which is not a column of ${tableId}. ` +
            'Dependencies are colIds of the SAME table (check them with grist_get_schema).'
        )
      return ref
    })
    fields.recalcDeps = deps.length > 0 ? ['L', ...deps] : null
  }
  const before = session.recorded.length
  await applyOrFail(session, opIndex, op, [
    ['UpdateRecord', '_grist_Tables_column', colRef, fields]
  ])
  const parts = [
    ...(spec.recalcWhen !== undefined ? [`recalcWhen ${spec.recalcWhen}`] : []),
    ...(spec.recalcDeps !== undefined ? [`deps [${spec.recalcDeps.join(', ')}]`] : [])
  ]
  return recordedStep(
    session,
    before,
    opIndex,
    op,
    `Set trigger settings on ${tableId}.${colId} (${parts.join(', ')})`
  )
}

/** A two-way reverse column: the engine mints it under its own label, then it is renamed to the requested id. */
async function wireReverse(
  session: ApplySession,
  opIndex: number,
  op: string,
  tableId: string,
  colId: string,
  colType: string | undefined,
  reverseCol: string
): Promise<AppliedStep> {
  const refTable = REF_TYPE_RE.exec(colType ?? '')?.[1]
  if (refTable === undefined)
    throw new OpFailure(
      opIndex,
      op,
      `Column "${tableId}.${colId}" sets reverseCol "${reverseCol}" but its type ` +
        `${colType ? `"${colType}"` : 'is unknown'} — a reverse column needs a Ref:Table or RefList:Table column.`
    )
  const before = session.recorded.length
  const added = await applyOrFail(session, opIndex, op, [['AddReverseColumn', tableId, colId]])
  const minted = (added.retValues[0] as { colId?: string } | undefined)?.colId ?? reverseCol
  if (minted !== reverseCol) {
    const renamed = await applyOrFail(session, opIndex, op, [
      ['RenameColumn', refTable, minted, reverseCol]
    ])
    assertStoredAs(opIndex, op, reverseCol, renamed.retValues[0])
    // RenameColumn keeps the engine's label; the id the caller asked for is the label they meant.
    await applyOrFail(session, opIndex, op, [
      ['ModifyColumn', refTable, reverseCol, { label: reverseCol }]
    ])
  }
  return recordedStep(
    session,
    before,
    opIndex,
    op,
    `Created reverse column ${refTable}.${reverseCol} ↔ ${tableId}.${colId}`
  )
}

/** Run every wiring one column asked for, in a fixed order: description, display, rules, trigger, reverse. */
async function wireColumn(
  session: ApplySession,
  opIndex: number,
  op: string,
  tableId: string,
  colId: string,
  spec: ColumnDefSpec
): Promise<void> {
  const type = spec.type ?? session.schema.get(tableId)?.columns.get(colId)?.type
  const { applied } = session
  if (spec.description !== undefined && op !== 'modify_column') {
    const before = session.recorded.length
    await applyOrFail(session, opIndex, op, [
      ['ModifyColumn', tableId, colId, { description: spec.description }]
    ])
    applied.push(
      recordedStep(session, before, opIndex, op, `Set description on ${tableId}.${colId}`)
    )
  }
  if (spec.visibleCol !== undefined)
    applied.push(
      await wireDisplay(session, opIndex, op, tableId, colId, type ?? '', spec.visibleCol)
    )
  if (spec.rules !== undefined)
    applied.push(await wireRules(session, opIndex, op, tableId, colId, spec.rules))
  if (spec.recalcWhen !== undefined || spec.recalcDeps !== undefined)
    applied.push(await wireRecalc(session, opIndex, op, tableId, colId, spec))
  if (spec.reverseCol !== undefined)
    applied.push(await wireReverse(session, opIndex, op, tableId, colId, type, spec.reverseCol))
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-op reporting
// ─────────────────────────────────────────────────────────────────────────────

interface UpsertRetVal {
  addRecordIds: number[]
  /** The rows matched, and those written, by each record. */
  updateRecordIds: number[][]
  recordIds: number[][]
}

/** Above this an add_records step gives ranges, so the report does not grow with the load. */
const MAX_LISTED_ROW_IDS = 1000

/** The ids in the same order, each stretch of consecutive ids as one [first, last] pair. */
export function idRanges(ids: number[]): number[][] {
  const ranges: Array<[number, number]> = []
  for (const id of ids) {
    const open = ranges.at(-1)
    if (open !== undefined && id === open[1] + 1) open[1] = id
    else ranges.push([id, id])
  }
  return ranges
}

const isUpsertRetVal = (v: unknown): v is UpsertRetVal =>
  typeof v === 'object' && v !== null && 'addRecordIds' in v

/** Count input records the engine actually wrote: recordIds[i] non-empty (=== [] is a skip). */
const writtenCount = (recordIds: number[][]): number =>
  recordIds.filter((ids) => ids.length > 0).length

/**
 * Fold added/updated counts across all grouped BulkAddOrUpdateRecord retValues, and
 * reconcile each group's per-input-record `recordIds` against the submitted count to
 * recover the SILENTLY SKIPPED records (recordIds[i] === []). `requested` is the total
 * input records across all groups; written = records with a non-empty recordIds entry;
 * skipped = requested − written. Counts are arithmetic from wire data, so the summary
 * can never read "0 added, 0 updated or unchanged" while quietly dropping records.
 */
function summarizeUpsert(
  retValues: unknown[],
  requested: number
): { summary: string; skipped: number } {
  const rets = retValues.filter(isUpsertRetVal)
  if (rets.length === 0) return { summary: 'applied', skipped: 0 }
  const added = rets.reduce((n, r) => n + r.addRecordIds.length, 0)
  const updated = rets.reduce((n, r) => n + r.updateRecordIds.flat().length, 0)
  const written = rets.reduce((n, r) => n + writtenCount(r.recordIds), 0)
  const skipped = Math.max(0, requested - written)
  const base = `${added} added, ${updated} updated or unchanged`
  return {
    summary:
      skipped > 0
        ? `${base}, ${skipped} of ${requested} skipped — no write (multi-match under onMany:none, or onMissing/onMatch:skip)`
        : base,
    skipped
  }
}

/**
 * Describe one compiled operation from the engine's own answer. `sent` is the op's first action and
 * `rets` are its retValues (compile.ts keeps opIndexes parallel to actions, which is how both are
 * recovered); `solo` says the op was alone in its batch, the only case where a true isModification
 * describes it.
 */
function describeOp(
  op: PlainSpecOp,
  opIndex: number,
  sent: UserAction,
  result: OpResult,
  rets: unknown[],
  solo: boolean
): AppliedStep {
  const base = {
    opIndex,
    op: op.op,
    actionNum: result.actionNum,
    actionHash: result.actionHash,
    ...(result.isModification ? {} : { modified: false })
  }
  switch (op.op) {
    case 'add_table': {
      assertStoredAs(opIndex, op.op, op.tableId, (rets[0] as { table_id?: string })?.table_id)
      return { ...base, summary: `Created table ${op.tableId} (${op.columns.length} columns)` }
    }
    case 'rename_table': {
      assertStoredAs(opIndex, op.op, op.newTableId, rets[0])
      return { ...base, summary: `Renamed table ${op.tableId} → ${op.newTableId}` }
    }
    case 'remove_table':
      return { ...base, summary: `Removed table ${op.tableId}` }
    case 'add_column': {
      assertStoredAs(opIndex, op.op, op.column.colId, (rets[0] as { colId?: string })?.colId)
      return { ...base, summary: `Added column ${op.tableId}.${op.column.colId}` }
    }
    case 'modify_column': {
      const keptAsData =
        op.changes.isFormula === undefined &&
        (sent[3] as { isFormula?: boolean }).isFormula === false
      return {
        ...base,
        summary:
          `Modified column ${op.tableId}.${op.colId}` +
          (keptAsData
            ? '. It stays a data column: the formula fills new and triggered cells and the stored ' +
              'values are kept. Pass isFormula:true to convert it to a formula column.'
            : '')
      }
    }
    case 'rename_column': {
      assertStoredAs(opIndex, op.op, op.newColId, rets[0])
      return { ...base, summary: `Renamed column ${op.tableId}.${op.colId} → ${op.newColId}` }
    }
    case 'remove_column':
      return { ...base, summary: `Removed column ${op.tableId}.${op.colId}` }
    case 'add_records': {
      // One BulkAddRecord per run of records, in record order, each returning its new row ids.
      const rowIds = (rets as number[][]).flat()
      return {
        ...base,
        summary: `Added ${op.records.length} record(s) to ${op.tableId}`,
        ...(rowIds.length > MAX_LISTED_ROW_IDS ? { rowIdRanges: idRanges(rowIds) } : { rowIds })
      }
    }
    case 'update_records':
      // BulkUpdateRecord returns null per action — the engine reports no count. The only wire signal
      // is isModification: false ⇒ every submitted value already matched. Grist fails on a missing
      // row only when a value given differs from its type's default.
      return result.isModification
        ? {
            ...base,
            summary: `Updated ${op.updates.length} record(s) in ${op.tableId}`,
            ...(solo ? { modified: true } : {})
          }
        : {
            ...base,
            summary: `update_records ${op.tableId}: 0 cells changed, submitted values already current for all ${op.updates.length} row(s), or a row does not exist and was given only empty or default values`
          }
    case 'remove_records':
      // BulkRemoveRecord returns null AND silently tolerates already-absent ids, so the engine does
      // not report how many rows existed. Report the REQUESTED count rather than implying an effect.
      return {
        ...base,
        summary:
          `Removed up to ${op.rowIds.length} requested record(s) from ${op.tableId} ` +
          `(already-absent ids are skipped silently; Grist reports no effect count)${result.undoNote ?? ''}`
      }
    case 'upsert_records': {
      const { summary, skipped } = summarizeUpsert(rets, op.records.length)
      return {
        ...base,
        summary: `Upserted into ${op.tableId} (${summary})`,
        ...(skipped > 0 ? { skipped } : {})
      }
    }
  }
}

/** Page ops report the engine-minted ids; the wording mirrors what each one changed. */
function pagesSummary(op: PagesSpecOp, result: PagesOpResult): string {
  const custom = (result.customWidgets ?? [])
    .map(({ url, access }) => `. Custom widget ${url} has access "${access}"`)
    .join('')
  switch (op.op) {
    case 'create_page':
      return `Created page "${op.name}" (page id ${result.resolvedViewRef}) with ${op.widgets.length} widget(s)${custom}`
    case 'remove_page':
      return (
        `Removed page ${op.viewRef} and its widgets (engine cascade; data tables stay, a summary ` +
        'table no other widget shows went with them). Reversible only via the undo token.'
      )
    // Counted from the diff, never guessed: "0 added, 0 updated, 0 removed" is a real, honest
    // outcome here (a faithful re-declaration writes nothing).
    case 'set_page': {
      const renamed = result.renamed ? ` renamed to "${op.name}",` : ''
      const c = result.changed
      const widgets = op.widgets
        ? ` ${c?.created ?? 0} widget(s) added, ${c?.updated ?? 0} changed, ${c?.removed ?? 0} removed`
        : ' widgets untouched'
      return `Page ${op.viewRef}:${renamed}${widgets}${custom}`
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Running a spec, segment by segment — on the document (apply) or on a fork of it (validate)
// ─────────────────────────────────────────────────────────────────────────────

interface RecordedApply {
  actionNum: number
  actionHash: string
  isModification: boolean
}

interface OpResult extends ApplyResult {
  /** What an undo of this apply will not put back as it was. */
  undoNote?: string
}

/** Grist undoes schema changes first, and then record changes oldest first: each kind is at risk after those listed. */
const UNDONE_WRONGLY_AFTER: Readonly<Record<string, string[]>> = {
  AddRecord: ['RenameTable'],
  UpdateRecord: ['RenameTable'],
  RemoveRecord: ['RenameTable', 'AddColumn', 'RenameColumn'],
  RenameTable: ['UpdateRecord', 'RemoveRecord']
}

/** What an undo can bring back with other values, or with none. */
const LOSES_VALUES = new Set(['RemoveColumn', 'RemoveTable', 'RetypeColumn'])

/** The types that SQLite stores as it stores another. */
const STORED_AS: Readonly<Record<string, string>> = {
  Choice: 'Text',
  Numeric: 'Int',
  Ref: 'Int',
  Date: 'Int'
}

/** SQLite stores a DateTime that names its zone as it stores Any. */
const storedAs = (type: string): string =>
  type.startsWith('DateTime:') ? 'Any' : (STORED_AS[baseType(type)] ?? baseType(type))

/** A column as an action that can change its type leaves it. */
function retyped(column: ColumnInfo, [name, , , info, given]: UserAction): ColumnInfo {
  const sent = name === 'ModifyColumn' ? (info as Partial<ColumnInfo>) : { type: String(given) }
  // Grist gives an Any formula column that becomes data the type Text, because its engine holds none of the rows.
  const isGuessed = column.isFormula && column.type === 'Any' && sent.isFormula === false
  return { ...column, ...(isGuessed && { type: 'Text' }), ...sent }
}

/** The tables that an undo of the calls recorded may not restore, by the names they had before them. */
export class OnDemandUndo {
  private readonly atRisk = new Set<string>()
  /** `Table change` and `Table trace` for what the earlier calls did. */
  private readonly earlier = new Set<string>()
  private readonly firstNames = new Map<string, string>()
  /** Names that a table has given up. Once an on-demand table has one, an undo takes rows under it for that table's. */
  private readonly leftNames = new Set<string>()
  /** What the calls have made of each table's columns since the schema was read. Grist can leave it out of `changes`. */
  private readonly columns = new WeakMap<TableColumns, Map<string, ColumnInfo>>()

  /** Take in one stored call: what it was sent, and `changes`, which access rules can withhold in part. */
  record(sent: UserAction[], { retValues, changes = [] }: ApplyResult, schema: DocSchema): void {
    const made = sent.map((action, i): UserAction => {
      const [name, table, colId] = action
      if (name === 'BulkAddRecord') return [name, table, retValues[i]]
      if (name !== 'ModifyColumn' && name !== 'ConvertFromColumn') return action
      const read: TableColumns = schema.get(String(table))?.columns ?? new Map()
      const known = this.columns.get(read) ?? new Map<string, ColumnInfo>()
      const before = known.get(String(colId)) ?? read.get(String(colId)) ?? { type: '' }
      const after = retyped(before, action)
      this.columns.set(read, known.set(String(colId), after))
      return storedAs(after.type) === storedAs(before.type) ? action : ['RetypeColumn', table]
    })
    const call = [...made, ...changes].flatMap(([action, table, target, info]) => {
      const name = String(table)
      const change = action.replace('Bulk', '').replace('Visible', '')
      if (change === 'RenameTable' || change === 'RemoveTable') this.leftNames.add(name)
      const tableId = this.firstNames.get(name) ?? (schema.get(name)?.onDemand ? name : undefined)
      if (tableId === undefined) return []
      if (change === 'RenameTable') {
        this.firstNames.set(String(target), tableId)
        if (this.leftNames.has(String(target))) this.atRisk.add(String(target))
      }
      return [{ tableId, change, ...this.traces(tableId, change, target, info) }]
    })
    for (const { tableId, change, meets } of call) {
      const clashes = [...meets, ...(UNDONE_WRONGLY_AFTER[change] ?? [])]
      if (
        LOSES_VALUES.has(change) ||
        clashes.some((what) => this.earlier.has(`${tableId} ${what}`))
      )
        this.atRisk.add(tableId)
    }
    for (const { tableId, change, leaves } of call)
      for (const what of [change, ...leaves]) this.earlier.add(`${tableId} ${what}`)
  }

  /** The traces of earlier calls that an undo of this change goes wrong after, and those it leaves itself. */
  private traces(tableId: string, change: string, target: unknown, info: unknown) {
    const rowIds = change.endsWith('Record') ? [target].flat() : []
    const rows = (kind: string) => rowIds.map((rowId) => `${kind} ${rowId}`)
    switch (change) {
      case 'AddRecord':
        return { meets: rows('removed'), leaves: rows('added') }
      case 'RemoveRecord':
        return { meets: [...rows('added'), ...rows('changed')], leaves: rows('removed') }
      case 'UpdateRecord': {
        const colIds = Object.keys(info as object)
        // An undo first takes out a row that the spec added, so the undo of a later change to it does nothing.
        const kept = rowIds.filter((rowId) => !this.earlier.has(`${tableId} added ${rowId}`))
        const cells = kept.flatMap((rowId) => colIds.map((colId) => `cell ${rowId} ${colId}`))
        const columns = colIds.map((colId) => `column ${colId}`)
        return { meets: [...cells, ...columns], leaves: [...cells, ...rows('changed')] }
      }
      case 'AddColumn':
        return { meets: [], leaves: [`column ${target}`] }
      case 'RenameColumn':
        return { meets: [], leaves: [`column ${info}`] }
      default:
        return { meets: [], leaves: [] }
    }
  }

  get warning(): string {
    return this.atRisk.size === 0
      ? ''
      : ` An undo or rollback of this spec may not restore table(s) ${[...this.atRisk].join(', ')} exactly, ` +
          'and Grist can refuse it, so check the rows there afterwards.'
  }
}

interface ApplySession {
  env: GristEnv
  /** The document being written: the fork's id in validate mode. */
  docId: string
  doc: DocHandle
  /** Every write goes through this; it is what makes pages writes part of the undo token. */
  apply: (actions: UserAction[]) => Promise<ApplyResult>
  /** Undo entries, oldest-first, across compiled batches AND pages ops. */
  recorded: RecordedApply[]
  applied: AppliedStep[]
  /** The doc schema, re-read from the engine as the walk goes, its column types kept up to date in between. */
  schema: WorkingSchema
  /** The document's own time zone, which no operation changes. */
  timezone: string
  /** What every write did to formula cells. */
  formulas: FormulaCheck
  onDemandUndo: OnDemandUndo
  /** The type changes that left text behind, for validate mode, which reports no steps. */
  unread: string[]
  /** Whether every operation has run. */
  walked: boolean
  /** Whether the connection closed on a write that Grist had been sent and had not answered. */
  unanswered: boolean
  /** What a write that Grist refused part-way still changes on the document, by running trigger formulas again. */
  aftermath?: string
}

/** The actions a document's history keeps by default (ActionHistoryImpl.ts). A rollback needs every one of a spec's. */
const HISTORY_ACTIONS = 1000

/** `beforeWrite` throws to stop the spec at its next write. */
function openSession(
  env: GristEnv,
  docId: string,
  doc: DocHandle,
  beforeWrite?: () => void
): ApplySession {
  const recorded: RecordedApply[] = []
  const formulas = new FormulaCheck()
  const onDemandUndo = new OnDemandUndo()
  const session: ApplySession = {
    env,
    docId,
    doc,
    recorded,
    applied: [],
    schema: buildDocSchema(doc.meta),
    timezone: String(doc.meta._grist_DocInfo?.[3].timezone?.[0] || 'UTC'),
    formulas,
    onDemandUndo,
    unread: [],
    walked: false,
    unanswered: false,
    apply: async (actions) => {
      beforeWrite?.()
      if (recorded.length >= HISTORY_ACTIONS) {
        throw new Error(
          `the spec needs more than ${HISTORY_ACTIONS} writes, and Grist keeps only the last ` +
            `${HISTORY_ACTIONS} in a document's history, so a longer spec cannot be relied on to undo. ` +
            'Fix: split the spec, or put records that name the same columns next to each other in one ' +
            'operation, which sends them in one write'
        )
      }
      const result = await doc.applyUserActions(actions).catch((err: Error) => {
        session.unanswered = err.message === UNANSWERED
        throw err
      })
      const { actionNum, actionHash, isModification } = result
      // An apply with no hash cannot be undone by id, so it never enters the token.
      if (actionHash !== null) recorded.push({ actionNum, actionHash, isModification })
      if (isModification) onDemandUndo.record(actions, result, session.schema)
      if (result.resultLost) {
        throw new Error(
          `another undo on this document overlapped this write, so Grist stored it as action #${actionNum} but returned an error in place of its result`
        )
      }
      formulas.record(actions, result)
      return result
    }
  }
  return session
}

/** What Grist's bare "require values must be unique" means once compile has split the plain repeats. */
const REPEATED_KEY =
  'two upsert_records records have the same require key once Grist reads the values (5 and "5.0", ' +
  'true and 1, or, in a DateTime column with a zone, a time without one and the same moment with Z ' +
  'are each one key), and one engine call cannot match a key twice ("require values must be ' +
  'unique"). Fix: write the key in the same form in both records, which then apply in order, or ' +
  'merge them into one record.'

/** Grist adds an upsert's new rows before it updates the matched ones, and can refuse the update. */
const UPSERT_REFUSED_PART_WAY =
  "Grist can have added the upsert's new rows before it refused the rest. It took them out again, but at " +
  'the next write to the document it can still run trigger formulas again on rows that they referred to ' +
  'or that this spec had deleted, so check those rows after it.'

function stopsPartWay(session: ApplySession, actions: UserAction[], message: string): boolean {
  return (
    message.includes('UNIQUE reference') &&
    actions.some(
      (action) =>
        action[0] === 'BulkAddOrUpdateRecord' &&
        (recomputesColumns(session.schema) || fillsNewRows(session.schema, action))
    )
  )
}

/** Grist's answers to an empty upsert into a table that the caller can read in full. */
const READ_CHECK_PASSED = /require is empty|Blocked by table create access rules/

/**
 * A read leaves out the rows that access rules hide and says nothing of it. An upsert needs the whole
 * table readable, and Grist checks that first, so an empty one, which it never stores, tells.
 */
async function assertReadsWholeTable(session: ApplySession, tableId: string): Promise<void> {
  try {
    await session.apply([['BulkAddOrUpdateRecord', tableId, {}, {}, {}]])
    throw new Error(
      `Grist accepted an empty upsert into table "${tableId}", which it used to refuse, so the tool cannot ` +
        'tell whether you can read the whole table. Fix: please report this with the version of Grist.'
    )
  } catch (err) {
    const { message } = err as Error
    if (message.includes('Blocked by table read access rules')) {
      throw new Error(
        `Access rules can hide part of table "${tableId}" from this API key's user, and Grist does not ` +
          `say which part. ${READS_WHOLE_COLUMN}`
      )
    }
    if (!READ_CHECK_PASSED.test(message)) throw err
  }
}

/** ApplyDocActions stores a value as it is; a plain update would read "2026-02-01" as a date. */
function writeAsIs(
  tableId: string,
  colId: string,
  cells: Array<{ rowId?: number; cell: unknown }>
): UserAction {
  const values = { [colId]: cells.map(({ cell }) => cell) }
  const update = ['BulkUpdateRecord', tableId, cells.map(({ rowId }) => rowId), values]
  return ['ApplyDocActions', [update]]
}

/**
 * ConvertFromColumn moves the dates of a column, but it also reads any text there as a date, loosely
 * ("15 Mar 23" becomes 2026-03-15). So its call ends by writing back each cell that held no number. It
 * starts with the same write, because an undo runs backwards and so stores that text last.
 */
async function keepingTexts(session: ApplySession, actions: UserAction[]): Promise<UserAction[]> {
  const [modify, convert] = actions
  if (!modify || convert?.[0] !== 'ConvertFromColumn') return actions
  const [, tableId, colId, info] = modify as [string, string, string, { type?: string }]
  if (!convertsDays(info.type ?? '', convert[4] as string)) return actions
  const table = session.schema.get(tableId)
  // Grist converts no cell of an on-demand table.
  if (table?.onDemand) return actions
  await assertReadsWholeTable(session, tableId)
  const [, , rowIds, cells] = await session.doc.fetchTable(tableId)
  const texts = (cells[colId] ?? []).flatMap((cell, i) =>
    cell === null || typeof cell === 'number' ? [] : [{ rowId: rowIds[i], cell }]
  )
  if (texts.length === 0) return actions
  const writeBack = writeAsIs(tableId, colId, texts)
  if (table?.columns.get(colId)?.recalcWhen !== RECALC_WHEN.manual)
    return [writeBack, modify, convert, writeBack]
  // The column's own trigger would replace the converted dates once another action follows.
  return [
    writeBack,
    ['ModifyColumn', tableId, colId, { ...info, recalcWhen: RECALC_WHEN.never }],
    convert,
    writeBack,
    ['ModifyColumn', tableId, colId, { recalcWhen: RECALC_WHEN.manual }]
  ]
}

/** Grist lets a user add or delete a row, or a document over its data limit lose one, whose cells may not change. */
const MAY_NOT_CHANGE = /update access rules|delete-only mode/

/**
 * An undo that brings a row back runs its trigger formulas with recalcDeps again, unless the same undo
 * also updates those cells. So the call that removes the rows first writes the cells as they are.
 */
async function removeRows(session: ApplySession, removal: UserAction): Promise<OpResult> {
  const [, tableId, removed] = removal as [string, string, number[]]
  const colIds = triggersOnNewRows(session.schema, tableId)
  if (colIds.length === 0) return await session.apply([removal])
  const [, , rowIds, cells] = await session.doc.fetchTable(tableId)
  const going = new Set(removed)
  const present = rowIds.flatMap((rowId, i) => (going.has(rowId) ? [i] : []))
  if (present.length === 0) return await session.apply([removal])
  const asTheyAre = [
    'BulkUpdateRecord',
    tableId,
    present.map((i) => rowIds[i]),
    Object.fromEntries(
      colIds.map((colId) => [colId, present.map((i) => cells[colId]?.[i] ?? null)])
    )
  ]
  try {
    return await session.apply([['ApplyDocActions', [asTheyAre]], removal])
  } catch (err) {
    if (!MAY_NOT_CHANGE.test((err as Error).message)) throw err
    const result = await session.apply([removal]).catch((refused: Error) => {
      if (!refused.message.includes('row delete')) throw refused
      session.aftermath =
        'Grist made the deletion before it refused it, and put the rows back with ' +
        `${colIds.join(', ')} calculated anew by the trigger formula.`
      throw refused
    })
    return {
      ...result,
      undoNote:
        `. An undo or rollback brings these rows back with ${colIds.join(', ')} calculated anew by ` +
        'the trigger formula, because Grist lets you delete these rows but not write to them'
    }
  }
}

async function applyOrFail(
  session: ApplySession,
  opIndex: number,
  op: string,
  actions: UserAction[],
  lastOpIndex = opIndex
): Promise<OpResult> {
  const [first] = actions
  try {
    return first?.[0] === 'BulkRemoveRecord' && actions.length === 1
      ? await removeRows(session, first)
      : await session.apply(await keepingTexts(session, actions))
  } catch (err) {
    const { message } = err as Error
    // Makes Grist run those formulas now, where the rollback takes back what they store.
    if (stopsPartWay(session, actions, message))
      await session.apply([['Calculate']]).catch(() => {
        session.aftermath = UPSERT_REFUSED_PART_WAY
      })
    let detail = message.includes('require values must be unique') ? REPEATED_KEY : message
    if (first?.[0] === 'ApplyDocActions' && message.endsWith('update access rules'))
      detail += '. Fix: have a user who can change every cell of the column make the change.'
    throw new OpFailure(opIndex, op, detail, lastOpIndex)
  }
}

async function textCells(
  session: ApplySession,
  tableId: string,
  colId: string
): Promise<Array<{ rowId?: number; cell: string }>> {
  const [, , rowIds, cells] = await session.doc.fetchTable(tableId)
  return (cells[colId] ?? []).flatMap((cell, i) =>
    typeof cell === 'string' ? [{ rowId: rowIds[i], cell }] : []
  )
}

/** Int and Numeric are left out, because Grist reads any such text as their type. */
const MAKES_TEXT_A_NUMBER = /^(?:Bool|Date|DateTime|Ref:.+)$/

/**
 * Grist does not store again the text it cannot read as the new type, so SQLite makes the text "3" the
 * number 3, which in a reference is a link to row 3, at the next write to the row. The change itself can
 * make that write. Stored before the change, the text is what an undo, which runs backwards, stores
 * last. keepUnreadText stores it after the change.
 */
async function storeNumberTexts(
  session: ApplySession,
  opIndex: number,
  [, convert]: UserAction[]
): Promise<Set<number | undefined>> {
  if (convert?.[0] !== 'ConvertFromColumn') return new Set()
  const [, tableId, colId, , type] = convert as [string, string, string, string, string]
  const table = session.schema.get(tableId)
  const types = [table?.columns.get(colId)?.type ?? '', type] as const
  if (table?.onDemand || convertsDays(...types)) return new Set()
  if (!types.some((either) => MAKES_TEXT_A_NUMBER.test(either))) return new Set()
  const texts = await textCells(session, tableId, colId)
  const numbers = texts.filter(({ cell }) => cell.trim() !== '' && !Number.isNaN(Number(cell)))
  if (numbers.length > 0)
    await applyOrFail(session, opIndex, 'modify_column', [writeAsIs(tableId, colId, numbers)])
  return new Set(numbers.map(({ rowId }) => rowId))
}

/** Grist's answer to a type change does not say that it left text it cannot read as the new type. */
async function keepUnreadText(
  session: ApplySession,
  step: AppliedStep,
  sent: UserAction[],
  numberRows: Set<number | undefined>
): Promise<void> {
  const [, tableId, colId, , type] = (sent.find(([name]) => name === 'ConvertFromColumn') ??
    []) as string[]
  if (!tableId || !colId || !type || type === 'Text' || type === 'Choice') return
  const texts = await textCells(session, tableId, colId)
  if (texts.length === 0) return
  const numbers = texts.filter(({ rowId }) => numberRows.has(rowId))
  if (numbers.length > 0)
    await applyOrFail(session, step.opIndex, step.op, [writeAsIs(tableId, colId, numbers)])
  const goesThroughAny =
    (type === 'Int' || type.startsWith('Ref:')) && sent.some(([name]) => name === 'ApplyDocActions')
  const unwrapped = texts.filter(
    ({ rowId, cell }) =>
      goesThroughAny && !numberRows.has(rowId) && cell.trim() !== '' && !Number.isNaN(Number(cell))
  )
  let barred = ''
  if (unwrapped.length > 0)
    await session.apply([writeAsIs(tableId, colId, unwrapped)]).catch(({ message }: Error) => {
      if (!MAY_NOT_CHANGE.test(message)) throw new OpFailure(step.opIndex, step.op, message)
      barred =
        `; access rules stopped the tool from storing ${unwrapped.length} of them again, so Grist can turn ` +
        'that text into a number, or in a reference into a link, when its row next changes. Fix: have a ' +
        'user who can change those rows undo this spec with its undoToken, if it was applied, and run it, ' +
        `which keeps the text, or write a value of type ${type} or null there`
    })
  const unread = `${texts.length} cell(s) hold text and no ${type} value${barred}`
  step.summary += ` (${unread})`
  session.unread.push(`Operation ${step.opIndex} (${step.op}): ${unread}.`)
}

/** The rows each record of a record action wrote, off the action or its return value; none for any other action. */
function writtenRows([name, , target]: UserAction, ret: unknown): number[][] {
  if (name === 'BulkAddOrUpdateRecord') return (ret as UpsertRetVal).recordIds
  if (name !== 'BulkAddRecord' && name !== 'BulkUpdateRecord') return []
  return ((name === 'BulkAddRecord' ? ret : target) as number[]).map((rowId) => [rowId])
}

/** The values given to new rows in `colIds`, as Grist read them, each a doc action that writes them once more. */
function givenAgain(changes: UserAction[], tableId: string, colIds: string[]): UserAction[] {
  return changes.flatMap((change): UserAction[] => {
    const added = change[0].endsWith('AddRecord') ? storedCells(change) : undefined
    if (added?.tableId !== tableId) return []
    return colIds.flatMap((colId): UserAction[] => {
      const seen = (added.cells[colId] ?? []).flatMap((value, i) =>
        isHidden(value) ? [] : [{ rowId: added.rowIds[i], value }]
      )
      if (seen.length === 0) return []
      const values = { [colId]: seen.map(({ value }) => value) }
      return [['BulkUpdateRecord', tableId, seen.map(({ rowId }) => rowId), values]]
    })
  })
}

/** Access rules send a cell they hide as ["C"]. */
const isHidden = (value: CellValue): boolean => Array.isArray(value) && value[0] === 'C'

/**
 * Grist runs a trigger formula with recalcDeps over the value a new row is given, so the value is
 * written once more. Not where the formula is there to clean its own column.
 */
async function keepGivenToNewRows(
  session: ApplySession,
  { opIndex, op }: { opIndex: number; op: string },
  action: UserAction,
  answer: OpResult
): Promise<OpResult> {
  const { changes = [] } = answer
  const tableId = String(action[1])
  const given = givenCells(action)
  const colIds = triggersOnNewRows(session.schema, tableId).filter(
    (colId) => colId in given && !session.schema.get(tableId)?.columns.get(colId)?.cleansItself
  )
  const again = givenAgain(changes, tableId, colIds)
  if (again.length === 0) return answer
  const rewritten = await session
    .apply([['ApplyDocActions', again]])
    .catch(({ message }: Error) => {
      const why = MAY_NOT_CHANGE.test(message)
        ? `. Grist runs the trigger formula of ${colIds.join(', ')} over the value a new row ` +
          "is given, so the tool writes the value again, which access rules refuse to this API key's " +
          `user. Fix: leave ${colIds.join(', ')} out of the records.`
        : ''
      throw new OpFailure(opIndex, op, message + why)
    })
  return { ...answer, changes: [...changes, ...(rewritten.changes ?? [])] }
}

/** The types that store no text, with a value each takes. */
const TEXTLESS_TYPES: Readonly<Record<string, string>> = {
  Numeric: '1.5',
  Int: '5',
  Bool: 'true',
  Date: '"2026-01-31"',
  DateTime: '"2026-01-31T09:30:00Z"'
}

/** Take the columns a change makes or retypes into `schema`. */
function followTypes(schema: WorkingSchema, [name, table, target, info]: UserAction): void {
  if (name === 'AddTable') {
    const columns = target as Array<ColumnInfo & { id: string }>
    schema.set(String(table), { columns: new Map(columns.map((c) => [c.id, c])) })
  } else if (name === 'AddColumn' || name === 'ModifyColumn') {
    const columns = schema.get(String(table))?.columns
    columns?.set(String(target), { ...columns.get(String(target)), ...(info as ColumnInfo) })
  }
}

/**
 * The changes that hold what Grist read in the `given` cells of one record action: those that add its rows,
 * and its own update, which names only given cells of other rows. Grist sends the other side of a two-way
 * reference before that update and what the trigger formulas make after it, each a column at a time.
 */
function changesAsRead(changes: UserAction[], given: ReadonlyMap<string, unknown>) {
  const cellsOf = (change: UserAction) => {
    const { tableId, rowIds, cells } = storedCells(change) ?? { tableId: '', rowIds: [], cells: {} }
    return Object.keys(cells).flatMap((colId) => rowIds.map((id) => `${tableId}.${colId} ${id}`))
  }
  const adds = changes.filter(([name]) => name.endsWith('AddRecord'))
  const added = new Set(adds.flatMap(cellsOf))
  const updates = changes.filter((change) => {
    const cells = cellsOf(change)
    return cells.length > 0 && cells.every((cell) => given.has(cell) && !added.has(cell))
  })
  const ofSeveralColumns = updates.find(([, , , cells]) => Object.keys(cells as object).length > 1)
  return new Set([...adds, ofSeveralColumns ?? updates[0]])
}

/** What a run of changes stores in each data cell whose column's type stores no text, and what Grist read there. */
function textlessCells(
  schema: WorkingSchema,
  changes: UserAction[],
  given: ReadonlyMap<string, unknown>
) {
  const found = new Map<string, { read?: CellValue; stored?: CellValue }>()
  const asRead = changesAsRead(changes, given)
  for (const change of changes) {
    followTypes(schema, change)
    const { tableId, rowIds, cells } = storedCells(change) ?? { tableId: '', rowIds: [], cells: {} }
    const columns = schema.get(tableId)?.columns
    const textless = Object.entries(cells).filter(([colId]) => {
      const { type, isFormula } = columns?.get(colId) ?? { type: '' }
      return !isFormula && baseType(type) in TEXTLESS_TYPES
    })
    for (const [colId, values] of textless) {
      for (const [i, stored] of values.entries()) {
        const cell = `${tableId}.${colId} ${rowIds[i]}`
        found.set(cell, { read: asRead.has(change) ? stored : found.get(cell)?.read, stored })
      }
    }
  }
  return found
}

/** The last value a call's actions gave each cell, with the action that gave it. */
function givenByCell(sent: UserAction[], retValues: unknown[]) {
  const given = new Map<string, { k: number; colId: string; rowId: number; value?: CellValue }>()
  for (const [k, action] of sent.entries()) {
    for (const [i, rowIds] of writtenRows(action, retValues[k]).entries()) {
      for (const [colId, values] of Object.entries(givenCells(action))) {
        for (const rowId of rowIds)
          given.set(`${action[1]}.${colId} ${rowId}`, { k, colId, rowId, value: values[i] })
      }
    }
  }
  return given
}

/** Only Grist knows which texts it reads as a number, date or boolean, so what it stored is what tells. */
function refuseUnreadText(
  session: ApplySession,
  sent: UserAction[],
  { changes = [], retValues }: ApplyResult,
  opOf: (actionIndex: number) => { opIndex: number; op: string }
): void {
  const given = givenByCell(sent, retValues)
  const cells = textlessCells(session.schema, changes, given)
  const columnOf = (k: number, colId: string) =>
    session.schema.get(String(sent[k]?.[1]))?.columns.get(colId)
  const unread = [...given].flatMap(([cell, { k, colId, rowId, value }]) => {
    const { read, stored } = cells.get(cell) ?? {}
    const isUnread = stored === null || typeof stored === 'string'
    if (typeof value !== 'string' || value === '' || !isUnread) return []
    const isFormulas = columnOf(k, colId)?.recomputes && stored !== read
    return isFormulas ? [] : [{ k, colId, rowId, value, stored }]
  })
  const [first] = unread
  if (!first) return
  const { k, colId, rowId, value, stored } = first
  const type = columnOf(k, colId)?.type ?? ''
  const outcome =
    stored === null
      ? `it left the cell of row ${rowId} empty`
      : `it stored it as text in row ${rowId}`
  const others = unread.length > 1 ? ` (and ${unread.length - 1} more like it)` : ''
  const { opIndex, op } = opOf(k)
  throw new OpFailure(
    opIndex,
    op,
    `Column "${sent[k]?.[1]}.${colId}" has type ${type}, and Grist could not read ` +
      `${JSON.stringify(value)} as one: ${outcome}${others}. Fix: ` +
      `send a value of the column's type, like ${TEXTLESS_TYPES[baseType(type)]}, or null for an empty ` +
      'cell; or first make the column Text, with modify_column.'
  )
}

async function applyBatch(
  session: ApplySession,
  { actions, opIndexes, endsCall }: CompiledBatch,
  ops: PlainSpecOp[],
  indexes: number[]
): Promise<void> {
  /** Parallel to the actions sent so far: the answer of the call each one rode, and its own value. */
  const answers: OpResult[] = []
  const retValues: unknown[] = []
  const opOf = (local: number) => ({
    opIndex: indexes[local] as number,
    op: (ops[local] as PlainSpecOp).op
  })
  const firstIndex = indexes[opIndexes[0] as number] as number
  const numberRows = await storeNumberTexts(session, firstIndex, actions)
  while (answers.length < actions.length) {
    const from = answers.length
    const end = endsCall.indexOf(true, from)
    const to = end < 0 ? actions.length : end + 1
    const locals = [...new Set(opIndexes.slice(from, to))]
    const sent = actions.slice(from, to)
    const last = opOf(locals.at(-1) as number)
    // Grist answers a failed call with one error and no action index, so a failure of a call that
    // carried several ops is reported against their whole range.
    const landed = await applyOrFail(
      session,
      indexes[locals[0] as number] as number,
      [...new Set(locals.map((local) => ops[local]?.op))].join(', '),
      sent,
      last.opIndex
    )
    // An action that gives a trigger column a value ends its call, so it is the last one sent.
    const answer = await keepGivenToNewRows(session, last, sent.at(-1) as UserAction, landed)
    refuseUnreadText(session, sent, answer, (k) => opOf(opIndexes[from + k] as number))
    for (let k = from; k < to; k++) answers.push(answer)
    retValues.push(...answer.retValues)

    for (const local of locals) {
      if (opIndexes.lastIndexOf(local) >= to) continue
      const op = ops[local] as PlainSpecOp
      const opIndex = indexes[local] as number
      const own = answers.filter((_, k) => opIndexes[k] === local)
      const result = {
        ...(own[0] as OpResult),
        isModification: own.some((a) => a.isModification)
      }
      const rets = retValues.filter((_, k) => opIndexes[k] === local)
      const firstSent = actions[opIndexes.indexOf(local)] as UserAction
      const solo = opIndexes.every((other) => other === local)
      const step = describeOp(op, opIndex, firstSent, result, rets, solo)
      session.applied.push(step)
      await keepUnreadText(
        session,
        step,
        actions.filter((_, k) => opIndexes[k] === local),
        numberRows
      )
      // Display, rules, trigger and reverse wiring run AFTER the column exists — every one of
      // them needs an id the engine only hands out on the write.
      for (const { colId, spec } of columnWirings(op)) {
        await wireColumn(session, opIndex, op.op, op.tableId, colId, spec)
      }
    }
  }
}

/**
 * Compile against the schema as it stands, apply, then re-read the schema from the engine: after
 * a segment has landed, the live meta is the truth (it carries the widgetOptions the rule wiring
 * just added), where a projection would only be our guess. What follows an op that left Grist to type a
 * column is compiled again against the type it chose.
 */
async function runSegment(
  session: ApplySession,
  ops: PlainSpecOp[],
  indexes: number[]
): Promise<void> {
  let next = ops.length
  for (const batch of compileSegment(ops, indexes, session)) {
    await applyBatch(session, batch, ops, indexes)
    if (!batch.rereadsSchema) continue
    next = (batch.opIndexes.at(-1) as number) + 1
    break
  }
  session.schema = buildDocSchema(await liveMeta(session.doc))
  if (next < ops.length) await runSegment(session, ops.slice(next), indexes.slice(next))
}

/** set_row_rules — table-scoped, engine-state op (needs the raw section), so it breaks a segment. */
async function runRowRulesOp(
  session: ApplySession,
  op: RowRulesSpecOp,
  opIndex: number
): Promise<AppliedStep> {
  const before = session.recorded.length
  let sync: RulesSync
  try {
    sync = await syncRowRules(session.doc, session.apply, op.tableId, op.rules)
  } catch (err) {
    throw new OpFailure(opIndex, op.op, (err as Error).message)
  }
  return recordedStep(session, before, opIndex, op.op, describeRules(`rows of ${op.tableId}`, sync))
}

async function runWhereOp(
  session: ApplySession,
  op: WhereSpecOp,
  opIndex: number
): Promise<AppliedStep> {
  let matched: number[]
  try {
    matched = await resolveWhere(
      session.env,
      session.docId,
      op.tableId,
      op.where,
      op.maxRows ?? DEFAULT_MAX_ROWS,
      session.schema
    )
  } catch (err) {
    throw new OpFailure(opIndex, op.op, (err as Error).message)
  }
  const base = { opIndex, op: op.op, actionNum: -1, actionHash: null, matched: matched.length }
  // Before any return, because a mistyped `set` is wrong on a dry run and whether or not a row matches today.
  const batches = compileSegment([whereToCompileOp(op, matched)], [opIndex], session)

  if (op.dryRun) {
    const verb = op.op === 'delete_where' ? 'nothing deleted' : 'nothing written'
    return {
      ...base,
      summary: `${op.op} ${op.tableId}: dry run — ${matched.length} row(s) match, ${verb}`,
      dryRun: true
    }
  }
  if (matched.length === 0) {
    return {
      ...base,
      summary:
        `${op.op} ${op.tableId}: 0 rows matched. An empty cell can hold null, "" or 0. If rows ` +
        'should have matched, list them with grist_query, then use update_records or ' +
        'remove_records by row id.'
    }
  }

  const actions = batches.flatMap((b) => b.actions)
  const result = await applyOrFail(session, opIndex, op.op, actions)
  refuseUnreadText(session, actions, result, () => ({ opIndex, op: op.op }))
  if (op.op === 'delete_where') {
    return {
      ...base,
      actionNum: result.actionNum,
      actionHash: result.actionHash,
      summary: `delete_where ${op.tableId}: deleted ${matched.length} row(s)${result.undoNote ?? ''}`
    }
  }
  return {
    ...base,
    actionNum: result.actionNum,
    actionHash: result.actionHash,
    summary: result.isModification
      ? `update_where ${op.tableId}: updated ${matched.length} row(s)`
      : `update_where ${op.tableId}: matched ${matched.length} row(s) but 0 cells changed — values already current`,
    modified: result.isModification
  }
}

async function runPagesOp(
  session: ApplySession,
  op: PagesSpecOp,
  opIndex: number
): Promise<AppliedStep> {
  const before = session.recorded.length
  // The annotation is the seam check: the DSL parses straight into pages.ts's frozen input type.
  const pagesOp: PagesOperation = op
  let result: PagesOpResult
  try {
    result = await executePagesOp(pagesOp, session.doc, session.apply)
  } catch (err) {
    throw new OpFailure(opIndex, op.op, (err as Error).message)
  }
  return recordedStep(session, before, opIndex, op.op, pagesSummary(op, result), {
    ...(result.resolvedViewRef !== undefined ? { resolvedViewRef: result.resolvedViewRef } : {}),
    ...(result.resolvedSectionRefs !== undefined
      ? { resolvedSectionRefs: result.resolvedSectionRefs }
      : {}),
    ...(result.resolvedWidgetTables !== undefined
      ? { resolvedWidgetTables: result.resolvedWidgetTables }
      : {})
  })
}

/** Ops the engine carries into other tables: summary tables follow their source, references are retyped. */
const REACHES_OTHER_TABLES = new Set<SpecOperation['op']>([
  'rename_table',
  'remove_table',
  'rename_column',
  'remove_column'
])

/**
 * Walk the spec. Compilable ops accumulate into a segment that flushes when a pages or where op
 * needs the engine state they produce (both read the document, so neither can be compiled ahead),
 * after an op that reaches other tables, and around an op with post-write wiring, which names
 * columns by id and stores what later ops change or compile against.
 */
async function walkSpec(session: ApplySession, operations: SpecOperation[]): Promise<void> {
  let pending: PlainSpecOp[] = []
  let indexes: number[] = []
  const flush = async () => {
    if (pending.length === 0) return
    await runSegment(session, pending, indexes)
    pending = []
    indexes = []
  }

  for (const [i, op] of operations.entries()) {
    if (isPagesOp(op)) {
      await flush()
      session.applied.push(await runPagesOp(session, op, i))
      // A groupBy widget may have minted a summary table that later ops in the spec name.
      session.schema = buildDocSchema(await liveMeta(session.doc))
    } else if (isWhereOp(op)) {
      await flush()
      session.applied.push(await runWhereOp(session, op, i))
      // `set` gives a column with no type yet its type.
      session.schema = buildDocSchema(await liveMeta(session.doc))
    } else if (isRowRulesOp(op)) {
      await flush()
      session.applied.push(await runRowRulesOp(session, op, i))
    } else {
      const ownSegment = columnWirings(op).length > 0
      if (ownSegment) await flush()
      pending.push(op)
      indexes.push(i)
      if (ownSegment || REACHES_OTHER_TABLES.has(op.op)) await flush()
    }
  }
  await flush()
}

/**
 * Everything a spec does to its document: the operations, then the drop of a stock Table1. Returns
 * what to say about that drop.
 */
async function runSpec(session: ApplySession, operations: SpecOperation[]): Promise<string> {
  const { doc } = session
  // Decide BEFORE the walk (against the untouched doc), drop AFTER it, so the
  // spec's own ops land first and the drop can be re-checked against the live
  // table list: the engine will happily leave a doc with ZERO tables (live-
  // proven: add_table Foo, add_records Foo, remove_table Foo), so Table1 stays
  // whenever it would be the last table standing.
  const dropTable1 = wantsTable1Drop(operations) && isStockDoc(doc)
  await walkSpec(session, operations)
  session.walked = true
  if (!dropTable1 || session.schema.size === 1) return ''
  // Read last, so that a row somebody typed in while the spec ran is kept.
  const [, , rowIds] = await doc.fetchTable('Table1')
  if (rowIds.length > 0) return ''
  // Its own apply, never injected into a compiled batch: CompiledBatch.opIndexes is parallel to
  // actions, and an extra RemoveTable would shift every retValue attribution.
  await session.apply([['RemoveTable', 'Table1']])
  return (
    " The only table was Grist's stock empty Table1, so it and its page were removed (undone by the " +
    "same undoToken if that's unwanted)."
  )
}

const asOpFailure = (err: unknown): OpFailure =>
  err instanceof OpFailure ? err : new OpFailure(-1, 'spec', (err as Error).message)

/** `operation${...}` of a failure: one operation, or the range that shared the failed call. */
function failedOperation({ opIndex, lastOpIndex, opName }: OpFailure): string {
  return lastOpIndex === opIndex
    ? ` ${opIndex} (${opName})`
    : `s ${opIndex} to ${lastOpIndex} (${lastOpIndex - opIndex + 1} operations: ${opName}), ` +
        'applied together in one engine call,'
}

const GROUPING_FAILED =
  /in referenced cell \w+_summary|unhashable type|OrderError Cell value not available yet/

const RELOAD_FIRST =
  ' Grist failed to group a summary table, as it does by a list in a column of type Any or by an ' +
  'Attachments column, and what it holds in memory may no longer match what is stored. Until it loads ' +
  'the document again it can refuse every write, accept a write without storing it, and show refused ' +
  'writes in a read with tableId. ' +
  'Fix: before any other write or undo, have a user with edit access choose "Reload data engine" in ' +
  'Document Settings, or send POST /api/docs/{docId}/force-reload.'

const GROUP_BY_CHOICE_LIST =
  ' Before you repeat the change, make sure that it does not leave a summary table grouped by a list in a ' +
  'column of type Any. Make that column a ChoiceList instead.'
const UNGROUP_ATTACHMENTS =
  ' Before you repeat the change, remove any widgets that show the summary table, because Grist cannot ' +
  'group by an Attachments column.'

/** The words both modes report a failed spec in. */
function failureText(failure: OpFailure, walked: boolean, reload = ''): string {
  const failed =
    failure.opIndex >= 0
      ? `Operation${failedOperation(failure)}`
      : `The spec${walked ? ' (every operation had committed)' : ''}`
  const ungroupable = failure.message.includes('RecordSet')
    ? UNGROUP_ATTACHMENTS
    : GROUP_BY_CHOICE_LIST
  const advice = GROUPING_FAILED.test(failure.message) ? ungroupable : ''
  return (
    `${failed} failed: ${failure.message}${failure.message.endsWith('.') ? '' : '.'}` +
    (failure.lastOpIndex === failure.opIndex
      ? ''
      : ' Grist reports one error for the whole call, not which of them caused it.') +
    reload +
    advice
  )
}

const countFormulaErrors = (errors: FormulaReport['formulaErrors']): string =>
  `${errors.length} formula error(s) across ${errors.reduce((n, e) => n + e.count, 0)} cell(s)`

const incompleteText = ({ formulaCheckIncomplete: reason }: FormulaReport): string =>
  reason === undefined ? '' : ` The formula check is incomplete: ${reason}.`

// ─────────────────────────────────────────────────────────────────────────────
// apply mode — one socket, one bundle, one undo token
// ─────────────────────────────────────────────────────────────────────────────

type UndoToken = NonNullable<ApplySpecOutput['undoToken']>

/**
 * What undoes the recorded applies, or undefined when none of them changed anything. Grist numbers
 * an apply that changes nothing and links the next one to it, so beside a real change it stays in.
 */
function undoTokenOf(recorded: RecordedApply[]): UndoToken | undefined {
  if (!recorded.some((r) => r.isModification)) return undefined
  return {
    actionNums: recorded.map((r) => r.actionNum),
    actionHashes: recorded.map((r) => r.actionHash)
  }
}

const UNCONFIRMED =
  'Access rules can stop part of an undo without an error, and a trigger formula can run again where the ' +
  'undo restores a column it depends on (recalcDeps). Grist reports neither, nor the resulting values'

const LOST_WRITE =
  'The connection to Grist closed before it answered a write, so that write may be on the document. No ' +
  'undoToken covers it, and one given here is refused if that write was stored. Read the document before ' +
  'you retry.'
const LOST_ROLLBACK =
  'The connection to Grist closed before it answered the rollback, so the rollback may have been made. ' +
  'Read the document before you retry. Passing the undoToken back is safe: it is refused if the rollback ' +
  'was made.'

function undoOutcome(what: string, { isModification, actionNum }: ApplyResult): string {
  return isModification
    ? `Grist applied the ${what} as action #${actionNum}. ${UNCONFIRMED}, so check the document`
    : `Grist recorded the ${what} as action #${actionNum} but stored no change, so nothing was ` +
        'reverted (access rules can stop an undo without an error, and an apply that only removed ' +
        'rows already gone leaves nothing to revert)'
}

/** An undo or rollback that the engine refused part-way can still make it run trigger formulas again. */
const refusedUndoAftermath = ({ meta }: DocHandle, message: string): string =>
  message.startsWith('[Sandbox]') && recomputesColumns(buildDocSchema(meta))
    ? '. At the next write to the document Grist can still run trigger formulas again on rows that this ' +
      'had reached before it was refused, so check those rows after it'
    : ''

/** One call undoes every recorded apply, as a single new history action (probe A3). */
async function compensatingRollback(
  doc: DocHandle,
  token: UndoToken | undefined,
  mayHaveChanged: boolean
): Promise<NonNullable<ApplySpecOutput['reverted']>> {
  if (!token) {
    const note = mayHaveChanged ? 'nothing was rolled back' : 'nothing to undo'
    return { attempted: false, reverted: false, note }
  }
  try {
    const undo = await doc.applyUserActionsById(token.actionNums, token.actionHashes, true)
    return {
      attempted: true,
      reverted: undo.isModification,
      actionNum: undo.actionNum,
      note: undoOutcome('rollback', undo) + (undo.isModification ? ' before re-running' : '')
    }
  } catch (err) {
    const { message } = err as Error
    return {
      attempted: true,
      reverted: false,
      note: `compensating undo failed: ${message}${refusedUndoAftermath(doc, message)}`
    }
  }
}

/**
 * Assemble the success result. Separates committed changes, dryRun previews (explicitly tagged),
 * genuine 0-match no-ops, and skipped upsert records into an honest message. A spec that changed
 * nothing (all dry runs, no-ops, a faithful set_page re-declaration) gets NO undoToken and no
 * bundle note: an empty token is a promise of an undo that does not exist.
 */
function applySuccess(
  docId: string,
  applied: AppliedStep[],
  token: UndoToken | undefined,
  note: string,
  formulas: FormulaReport
): ApplySpecOutput {
  const opCount = (steps: AppliedStep[]) => new Set(steps.map((s) => s.opIndex)).size
  const committed = token
    ? opCount(applied.filter((s) => s.actionNum >= 0 && s.modified !== false))
    : 0
  const previewed = opCount(applied.filter((s) => s.dryRun === true))
  const noOps = opCount(applied) - committed - previewed
  const skipped = applied.reduce((n, s) => n + (s.skipped ?? 0), 0)
  const caveats =
    (previewed > 0 ? `; ${previewed} op(s) previewed (dry run, nothing written)` : '') +
    (noOps > 0 ? `; ${noOps} op(s) changed nothing (0 rows matched, or already current)` : '') +
    (skipped > 0 ? `; ${skipped} upsert record(s) skipped (no write)` : '')
  const undoHint = token
    ? ' Pass the undoToken back with mode:"undo" to revert the whole spec.'
    : ' Nothing changed, so there is nothing to undo and no undoToken.'
  return {
    success: true,
    mode: 'apply',
    docId,
    applied,
    ...(token ? { undoToken: token, atomicityNote: BUNDLE_NOTE } : {}),
    ...formulas,
    message:
      `Committed ${committed} operation(s) to ${docId}${caveats}.${note}` +
      (formulas.formulaErrors.length > 0
        ? ` The spec left ${countFormulaErrors(formulas.formulaErrors)}, listed in formulaErrors.`
        : '') +
      `${incompleteText(formulas)}${undoHint}`
  }
}

/**
 * Assemble the failure result, after the compensating rollback has run. `walked`: every operation
 * had committed before the throw (the Table1 drop or the bundle close failed). `clientGone`: no
 * operation failed, the call stopped at a write the client no longer awaited. A refused rollback
 * hands the undoToken back, the one way left to revert what committed; a rollback Grist recorded
 * without a change has spent the token.
 */
function applyFailure(
  docId: string,
  applied: AppliedStep[],
  token: UndoToken | undefined,
  failure: OpFailure,
  reverted: NonNullable<ApplySpecOutput['reverted']>,
  {
    walked,
    clientGone,
    reload,
    unconfirmedWrite,
    aftermath,
    onDemandUndo
  }: Pick<ApplySession, 'walked' | 'aftermath' | 'onDemandUndo'> & {
    clientGone: boolean
    reload: string
    unconfirmedWrite: string | undefined
  }
): ApplySpecOutput {
  const named = failure.opIndex >= 0
  const exact = failure.lastOpIndex === failure.opIndex
  const stopped = named
    ? `before operation${failedOperation(failure)} finished`
    : 'after its last operation'
  const cause = clientGone
    ? `The call stopped ${stopped}: ${CLIENT_GONE}.${reload}`
    : failureText(failure, walked, reload)
  const stranded = token !== undefined && !reverted.reverted
  const retryable = stranded && reverted.actionNum === undefined
  const remedy = retryable
    ? 'Pass the undoToken back with mode:"undo" to revert them all'
    : 'Revert them all with explicit operations (grist_query shows the current values)'
  return {
    success: false,
    mode: 'apply',
    docId,
    applied,
    partial: token !== undefined || unconfirmedWrite !== undefined,
    ...(unconfirmedWrite ? { unconfirmedWrite } : {}),
    ...(named && exact && !clientGone ? { failedOpIndex: failure.opIndex } : {}),
    ...(retryable ? { undoToken: token, atomicityNote: BUNDLE_NOTE } : {}),
    reverted,
    message:
      `${cause} ${reverted.note}.` +
      (aftermath ? ` ${aftermath}` : '') +
      onDemandUndo.warning +
      (unconfirmedWrite ? ` ${unconfirmedWrite}` : '') +
      (stranded
        ? ` Any change the committed applies made ${unconfirmedWrite === LOST_ROLLBACK ? 'may still be' : 'is still'} ` +
          'on the doc; do NOT re-run the spec (it would ' +
          'apply twice). `applied` may not list every write of an operation that stopped part-way. ' +
          `${remedy}, or continue from the current state.`
        : '')
  }
}

const CLIENT_GONE =
  'the client stopped waiting for this call (it cancelled, timed out or disconnected)'

async function runApply(
  env: GristEnv,
  docId: string,
  operations: SpecOperation[],
  signal: AbortSignal | undefined
): Promise<ApplySpecOutput> {
  return await withDoc(env, docId, async (doc) => {
    let clientGone = false
    const stopIfClientGone = () => {
      if (!signal?.aborted) return
      clientGone = true
      throw new Error(CLIENT_GONE)
    }
    const session = openSession(env, docId, doc, stopIfClientGone)
    const { applied, recorded, onDemandUndo } = session

    await doc.startBundle()
    // Everything that can throw after the first commit lives inside this try — the
    // Table1 drop and stopBundle included. A throw that escaped it (a socket drop
    // at stopBundle is the reachable one) would reach the caller as a bare error,
    // losing the `applied` steps and the undoToken of a spec that has FULLY
    // committed; a retry would then double-apply it. A client that stopped waiting
    // takes the same path.
    try {
      const note = await runSpec(session, operations)
      const formulas = await session.formulas.report(doc).catch((err: Error) => ({
        formulaErrors: [],
        formulaCheckIncomplete: `it stopped part-way (${err.message})`
      }))
      await doc.stopBundle()
      stopIfClientGone()
      return applySuccess(
        docId,
        applied,
        undoTokenOf(recorded),
        note + onDemandUndo.warning,
        formulas
      )
    } catch (err) {
      await doc.stopBundle().catch(() => undefined)
      const token = undoTokenOf(recorded)
      const { walked, unanswered, aftermath } = session
      const reverted = await compensatingRollback(doc, token, unanswered || aftermath !== undefined)
      const unconfirmedWrite = unanswered
        ? LOST_WRITE
        : reverted.note.endsWith(UNANSWERED)
          ? LOST_ROLLBACK
          : undefined
      const failure = asOpFailure(err)
      const reload = GROUPING_FAILED.test(`${failure.message} ${reverted.note}`) ? RELOAD_FIRST : ''
      return applyFailure(docId, applied, token, failure, reverted, {
        walked,
        clientGone,
        reload,
        unconfirmedWrite,
        aftermath,
        onDemandUndo
      })
    }
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// validate mode — the same walk on a throwaway fork
// ─────────────────────────────────────────────────────────────────────────────

/** The formula errors the document holds as it stands. */
async function existingErrors(env: GristEnv, docId: string): Promise<ApplySpecOutput> {
  const formulas = await withDoc(env, docId, async (doc) => {
    const check = new FormulaCheck()
    await check.readDocument(doc)
    return await check.report(doc)
  })
  const { formulaErrors, formulaCheckIncomplete } = formulas
  return {
    success: true,
    mode: 'validate',
    docId,
    validation: {
      ok: formulaErrors.length === 0 && formulaCheckIncomplete === undefined,
      structuralError: null,
      ...formulas
    },
    message:
      `No operations given, so the document was read as it stands: ` +
      `${countFormulaErrors(formulaErrors)}.${incompleteText(formulas)}`
  }
}

async function runValidate(
  env: GristEnv,
  docId: string,
  operations: SpecOperation[]
): Promise<ApplySpecOutput> {
  const { result, note } = await onFork(env, docId, async (fork, forkDocId) => {
    const session = openSession(env, forkDocId, fork)
    const structuralError = await runSpec(session, operations).then(
      () => null,
      (err) => failureText(asOpFailure(err), session.walked)
    )
    return {
      structuralError,
      formulas: await session.formulas.report(fork),
      unread: session.unread,
      undoWarning: session.onDemandUndo.warning
    }
  })
  const { structuralError, formulas, unread, undoWarning } = result
  const { formulaErrors, formulaCheckIncomplete } = formulas
  const found = structuralError !== null || formulaErrors.length > 0
  const ok = !found && formulaCheckIncomplete === undefined
  const notes = [...unread, undoWarning.trim(), note].filter(Boolean).join(' ')
  return {
    success: true,
    mode: 'validate',
    docId,
    validation: { ok, structuralError, ...formulas, ...(notes ? { note: notes } : {}) },
    message: ok
      ? `Validation passed: ${operations.length} operation(s) applied cleanly on a fork; no structural or formula errors.`
      : (found
          ? `Validation found issues: ${structuralError ? '1 structural error; ' : ''}${countFormulaErrors(formulaErrors)}.`
          : 'Validation found no errors, but it is not a pass.') +
        `${incompleteText(formulas)} Nothing was written to the real doc.`
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// undo mode
// ─────────────────────────────────────────────────────────────────────────────

/** The engine asserts an inverse action trips when its target is already gone (or already back). */
const ALREADY_REVERTED_RE =
  /non-existent record|existing record|already exists|doesn't exist|not in table|KeyError/

const REFUSED = 'Undo was refused, so this call reverted nothing:'

const SECOND_UNDO_HARM =
  'A second undo of one token writes its old values over any later edit and deletes rows that ' +
  'have since taken its row ids. If the changes are still on the document, revert them with ' +
  'explicit operations instead; grist_query shows the current values.'

/** Why recent history does not show the token to be one whole apply that was never undone, or null. */
function undoRefusal(
  { actions, censored }: RecentHistory,
  actionNums: number[],
  newest: number
): string | null {
  if (censored) {
    return (
      "Grist withholds this document's action history from this API key's user, because access " +
      'rules limit what that user can read (any read rule that depends on row values does, for ' +
      'owners too), so the tool cannot check that this token has not been undone already. ' +
      SECOND_UNDO_HARM
    )
  }
  if (newest < (actions[0]?.actionNum ?? Number.POSITIVE_INFINITY)) {
    return (
      `the token's last action (#${newest}) is older than the document's last 100 actions, the ` +
      'most Grist reports, so the tool cannot check that this token has not been undone already. ' +
      SECOND_UNDO_HARM
    )
  }
  const mismatch = actions.find(({ actionNum, linkId }) => {
    const at = actionNums.lastIndexOf(actionNum)
    return at < 0 ? linkId === newest : linkId !== (actionNums[at - 1] ?? 0)
  })
  if (mismatch) {
    return (
      "the token's actions are not exactly those of one apply (the document's history differs at " +
      `action #${mismatch.actionNum}), so the token was cut, merged, reordered or edited. Pass ` +
      'back one undoToken per call, exactly as its apply returned it.'
    )
  }
  const priorUndo = actions.find((a) => a.isUndo && actionNums.includes(a.otherId))
  if (priorUndo) {
    return (
      `action #${priorUndo.actionNum} already records an undo of this token (one that may have ` +
      'reverted nothing: access rules can stop an undo without an error, and when Grist refuses an ' +
      'undo it can still record the new value of a volatile formula such as NOW or RAND as one). ' +
      SECOND_UNDO_HARM
    )
  }
  return null
}

async function runUndo(
  env: GristEnv,
  docId: string,
  { actionNums, actionHashes }: UndoToken
): Promise<ApplySpecOutput> {
  if (actionNums.length !== actionHashes.length) {
    throw new Error(
      `undoToken actionNums (${actionNums.length}) and actionHashes (${actionHashes.length}) must be the same length and order.`
    )
  }
  const newest = actionNums.at(-1)
  if (newest === undefined) throw new Error('undoToken is empty, so there is nothing to undo.')
  const undo = await withDoc(env, docId, async (doc) => {
    const refusal = undoRefusal(await doc.recentHistory(), actionNums, newest)
    if (refusal) throw new Error(`${REFUSED} ${refusal}`)
    return await doc.applyUserActionsById(actionNums, actionHashes, true).catch((err: Error) => {
      const { message } = err
      if (message === OVERLAPPED) {
        throw new Error(
          `${REFUSED} ${message}. Retry the undo with the same token; on a document with a ` +
            'volatile formula such as NOW or RAND the retry can be refused as already undone.'
        )
      }
      if (message === UNANSWERED) {
        throw new Error(
          'The connection to Grist closed before it answered the undo, so the undo may have been made. ' +
            'Pass the same token again: it is refused if the undo was made.'
        )
      }
      if (GROUPING_FAILED.test(message)) {
        throw new Error(
          `${REFUSED} ${message}.${RELOAD_FIRST} Then pass the same token again. If it fails in the same ` +
            'way, reload again, remove the widgets that show the summary table, and pass the token once ' +
            'more. If Grist then refuses it because the summary table is gone, revert the changes with ' +
            'explicit operations.'
        )
      }
      if (!ALREADY_REVERTED_RE.test(message)) throw err
      throw new Error(
        `${REFUSED} ${message}. Either an earlier undo of this token is not recorded against it ` +
          '(made by an older version of this server or by another client), or a row or table it ' +
          'touches changed since the apply, in which case its changes are still on the document; ' +
          'check with grist_query / grist_get_schema and revert them with explicit operations' +
          `${refusedUndoAftermath(doc, message)}.`
      )
    })
  })
  return {
    success: undo.isModification,
    mode: 'undo',
    docId,
    undoResult: {
      reverted: undo.isModification,
      actionNum: undo.actionNum,
      warning:
        'Undo replays the inverse of each action as one new history action; it is not a ' +
        'transaction. Each cell the token wrote goes back to its value before the apply, over any ' +
        'later edit by anyone; rows the apply added are removed with their later edits, and rows ' +
        `already removed are skipped. ${UNCONFIRMED}.`
    },
    message:
      `${undoOutcome(`undo of ${actionNums.length} action(s) on ${docId}`, undo)}. ` +
      (undo.isModification
        ? 'The token is now spent.'
        : 'The token is now spent; check with grist_query, and revert any change still on the ' +
          'document with explicit operations.')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Some MCP clients serialize nested object parameters as JSON strings (v5 repaired
 * this too, as a documented observed behavior). Parse and re-validate through the
 * same operation schema, or fail with the repair spelled out.
 */
function operationsArray(
  operations: ApplySpecParams['operations']
): Exclude<ApplySpecParams['operations'], string> {
  if (typeof operations !== 'string') return operations
  try {
    return z.array(operation).parse(JSON.parse(operations))
  } catch {
    throw new Error(
      '"operations" arrived as a string that does not parse as a JSON operations array. ' +
        'Pass an array of operation objects, e.g. [{"op":"add_records","tableId":"T","records":[…]}].'
    )
  }
}

export async function runApplySpec(
  env: GristEnv,
  params: ApplySpecParams,
  signal?: AbortSignal
): Promise<ApplySpecOutput> {
  const { docId, mode = 'apply', undoToken } = params
  const operations = operationsArray(params.operations)

  if (mode === 'undo') {
    if (!undoToken) {
      throw new Error(
        'mode:"undo" requires undoToken (the {actionNums,actionHashes} returned by a prior apply). Pass it back verbatim.'
      )
    }
    if (operations && operations.length > 0) {
      throw new Error(
        'mode:"undo" ignores "operations"; it reverts a prior apply by token. Remove "operations" or change mode.'
      )
    }
    return await runUndo(env, docId, undoToken)
  }

  if (!operations || operations.length === 0) {
    if (mode === 'validate') return await existingErrors(env, docId)
    throw new Error(
      `grist_apply_spec needs at least one operation for mode "${mode}". Add an op, e.g. {op:"add_records", tableId:"T", records:[{...}]}.`
    )
  }

  return mode === 'validate'
    ? runValidate(env, docId, operations)
    : runApply(env, docId, operations, signal)
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP surface — the metadata src/index.ts advertises alongside ApplySpecSchema.
// ─────────────────────────────────────────────────────────────────────────────

export const APPLY_SPEC_TOOL = {
  name: 'grist_apply_spec',
  title: 'Apply Spec',
  description:
    'Declarative, validated, reversible document mutation. Run an ordered list of operations as one call, in one ' +
    'undo bundle: create/modify/remove tables & columns (types, formulas, widgetOptions formatting, conditional ' +
    'cell rules, descriptions, trigger formulas, two-way reverse refs), add/update/remove records, keyed upsert, ' +
    'conditional update/delete, table row rules (set_row_rules), and pages: create_page/set_page/remove_page with ' +
    'grid/card/card_list/form/chart/custom widgets, summary (groupBy) widgets, cursor links, per-widget columns, ' +
    'sort, filters, layout and page position. mode:"validate" runs the same operations on a throwaway ' +
    'fork and reports what would fail and the formula cells they would break, with tracebacks, without touching ' +
    'the doc; with no operations it lists the formula errors already in the doc. mode:"undo" reverts a prior apply via its undoToken, ' +
    'once. An apply the client cancels or disconnects from before it reports is rolled back. A client that only ' +
    'stops waiting leaves it running, so after a timeout read the document before sending the spec again, and ' +
    'split a load that could outlast the client’s timeout. Readable Ref displays via visibleCol are wired automatically.',
  purpose:
    'Change tables, columns, records and pages with a list of operations that can be tested first and undone',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true
  }
}
