import type { ApplyResponse } from '../types.js'

export class ApplyResponseValidationError extends Error {
  constructor(
    message: string,
    public readonly context?: string
  ) {
    super(message)
    this.name = 'ApplyResponseValidationError'
  }
}

/**
 * Validates Grist API response contains expected retValues array.
 * @throws {ApplyResponseValidationError} if retValues missing, wrong count, or contains error objects
 */
export function validateRetValues(
  response: ApplyResponse,
  options?: { expectedCount?: number; context?: string }
): unknown[] {
  const { expectedCount, context } = options ?? {}
  const contextSuffix = context ? ` Context: ${context}.` : ''

  if (!Array.isArray(response.retValues) || response.retValues.length === 0) {
    throw new ApplyResponseValidationError(
      `Grist API returned invalid response - missing retValues array.${contextSuffix}`,
      context
    )
  }

  // Check for error objects in retValues (silent failures from Grist API)
  for (let i = 0; i < response.retValues.length; i++) {
    const retVal = response.retValues[i]
    if (retVal && typeof retVal === 'object' && !Array.isArray(retVal)) {
      const obj = retVal as Record<string, unknown>
      if ('error' in obj) {
        throw new ApplyResponseValidationError(
          `Grist API action ${i + 1} failed: ${obj.error}.${contextSuffix}`,
          context
        )
      }
    }
  }

  if (expectedCount !== undefined && response.retValues.length !== expectedCount) {
    throw new ApplyResponseValidationError(
      `Grist API returned ${response.retValues.length} retValues but expected ${expectedCount}.${contextSuffix}`,
      context
    )
  }

  return response.retValues
}

/**
 * Extracts first return value from API response with validation.
 * @throws {ApplyResponseValidationError} if response is invalid
 */
export function extractFirstRetValue<T>(response: ApplyResponse, context?: string): T {
  const retValues = validateRetValues(response, { context })
  return retValues[0] as T
}

// ─────────────────────────────────────────────────────────────────────────────
// Chokepoint envelope gate
//
// One validator for EVERY /apply, keyed on the engine action name (action.action,
// the literal tuple head emitted by serializeUserAction). Replaces the per-op
// `validateRetValues` sprinkle (was 4 of 13 ops) with a single gate that:
//   1. asserts arity — exactly one retValue per submitted action (ActiveDocAPI.ts:
//      "retValues: array of return values, one for each of the passed-in actions");
//   2. rejects an embedded {error} on any action (the silent in-band failure);
//   3. checks the retValue SHAPE for the actions that carry one.
//
// The hard limit (proven live 2026-06-02, reference-apply-response-wire): Update/
// Remove/Modify/Remove* actions return `null` — so for them the gate asserts arity
// and claims NOTHING. A green envelope is "the engine accepted N actions", never
// "the mutation landed". Semantic truth (did your rows take your values) needs
// read-after-write, not this gate.
// ─────────────────────────────────────────────────────────────────────────────

/** retValue shape per engine action — only the actions that return verifiable data; everything else is 'any'. */
type RetShape = 'rowIds' | 'upsert' | 'addCol' | 'addTable' | 'viewSection' | 'any'

const RET_SHAPE: Record<string, RetShape> = {
  AddRecord: 'rowIds',
  BulkAddRecord: 'rowIds',
  // Singular AddOrUpdateRecord returns {recordIds, action} with NO addRecordIds — the 'upsert' shape
  // would FALSE-REJECT it. We never emit the singular form (only BulkAddOrUpdateRecord), so it is
  // intentionally absent: a dead mapping that can only mis-fire is worse than none.
  BulkAddOrUpdateRecord: 'upsert',
  AddColumn: 'addCol',
  AddHiddenColumn: 'addCol',
  AddTable: 'addTable',
  AddEmptyTable: 'addTable',
  AddRawTable: 'addTable',
  // CreateViewSection → {tableRef, viewRef, sectionRef} (live-verified v1.7.13, no fieldRefs). Pages ops
  // read sectionRef/viewRef off the retValue (like add_table reads table_id); assert the load-bearing
  // sectionRef so a wire regression that drops it becomes a clear throw, not a silent undefined.
  CreateViewSection: 'viewSection'
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Per-shape retValue contract: a predicate proving the action returned what downstream code reads, plus a
 * human label + expected-shape string for the error. All shapes live-verified v1.7.13. 'any' (the null-
 * returning Update/Remove/Modify/rename/metadata actions) has NO entry — arity + embedded-error are already
 * checked upstream, and there is no useful retValue to assert.
 */
const SHAPE_CONTRACT: Record<
  Exclude<RetShape, 'any'>,
  { ok: (v: unknown) => boolean; label: string; expected: string }
> = {
  // BulkAddRecord → int[]; AddRecord → int. An object/string here is a wire regression.
  rowIds: {
    ok: (v) => typeof v === 'number' || Array.isArray(v),
    label: 'record-add',
    expected: 'the created row id(s)'
  },
  // BulkAddOrUpdateRecord → {recordIds, addRecordIds, updateRecordIds}; addRecordIds is load-bearing.
  upsert: {
    ok: (v) => isPlainObject(v) && Array.isArray(v.addRecordIds),
    label: 'upsert',
    expected: '{recordIds, addRecordIds, updateRecordIds}'
  },
  // AddColumn → {colRef, colId}: colRef wires visibleCol, colId is the FM7 resolved id.
  addCol: {
    ok: (v) => isPlainObject(v) && typeof v.colRef === 'number' && typeof v.colId === 'string',
    label: 'add-column',
    expected: '{colRef, colId}'
  },
  // AddTable → {id, table_id, columns}: FM7 reads the (possibly collision-suffixed) snake_case table_id +
  // the positional resolved colIds for the visibleCol follow-up.
  addTable: {
    ok: (v) => isPlainObject(v) && typeof v.table_id === 'string' && Array.isArray(v.columns),
    label: 'add-table',
    expected: '{id, table_id, columns}'
  },
  // CreateViewSection → {tableRef, viewRef, sectionRef}: sectionRef is what pages ops wire.
  viewSection: {
    ok: (v) => isPlainObject(v) && typeof v.sectionRef === 'number',
    label: 'CreateViewSection',
    expected: '{tableRef, viewRef, sectionRef}'
  }
}

/** Assert one retValue matches the shape its action is proven to return; throw a clear error otherwise. */
function checkShape(retVal: unknown, shape: RetShape, index: number, contextSuffix: string): void {
  if (shape === 'any') return
  const contract = SHAPE_CONTRACT[shape]
  if (!contract.ok(retVal))
    throw new ApplyResponseValidationError(
      `Grist API action ${index + 1} (${contract.label}) returned ${JSON.stringify(retVal)}, expected ${contract.expected}.${contextSuffix}`
    )
}

/**
 * The single structural gate at the /apply chokepoint. Validates the whole envelope
 * against the actions that produced it: arity, no embedded {error}, per-action shape.
 * Returns the validated retValues (callers read e.g. retValues[0].colRef / .recordIds).
 *
 * NOTE: does NOT and CANNOT confirm a mutation for null-returning actions — see header.
 * @throws {ApplyResponseValidationError}
 */
export function assertRetValueEnvelope(
  response: ApplyResponse,
  actionNames: string[],
  context?: string
): unknown[] {
  // Reuses the tested error-key + missing-array logic, and finally exercises the arity check (expectedCount).
  const retValues = validateRetValues(response, { expectedCount: actionNames.length, context })
  const contextSuffix = context ? ` Context: ${context}.` : ''
  for (let i = 0; i < actionNames.length; i++) {
    checkShape(retValues[i], RET_SHAPE[actionNames[i] as string] ?? 'any', i, contextSuffix)
  }
  return retValues
}
