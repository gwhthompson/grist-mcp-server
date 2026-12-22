/**
 * Golden tests for the pure write compiler (src/compile.ts). No Docker, no wire.
 *
 * Three things are locked here, in rising order of how much damage they prevent:
 *  1. Exact UserAction tuples for all 13 non-pages ops — the wire contract.
 *  2. The coerce-guard truth table — every reject is a value live Grist stores as
 *     hidden AltText, every accept is a value the engine's parser genuinely saves
 *     ("$5", "1,234"). Ported from tests/unit/schemas/cell-codecs.test.ts.
 *  3. Record grouping (#17) — a heterogeneous bulk action injects fabricated nulls
 *     and silently blanks real data. Ported from tests/unit/services/record-grouping.test.ts.
 */

import { describe, expect, test } from 'bun:test'
import {
  assertRectangular,
  type ColumnInfo,
  type ColumnSpec,
  compileOps,
  type DocSchema,
  encodeFilter,
  isoToEpochSeconds,
  type Operation,
  type RecordFields
} from '../src/compile.js'
import { ApplySpecValidator } from '../src/tools/apply-spec.js'
import type { UserAction } from '../src/ws.js'

/**
 * Fixture schema: `{T: {Col: 'Type'}}`, or `{T: {Col: {type, widgetOptions, isFormula, formula}}}` for a
 * fuller column. `summaryOf` names the source table of each summary table.
 */
function docSchema(
  tables: Record<string, Record<string, string | ColumnInfo>>,
  summaryOf: Record<string, string> = {}
): DocSchema {
  return new Map(
    Object.entries(tables).map(([id, cols]) => [
      id,
      {
        columns: new Map(
          Object.entries(cols).map(([colId, c]) => [colId, typeof c === 'string' ? { type: c } : c])
        ),
        summaryOf: summaryOf[id]
      }
    ])
  )
}

const SCHEMA = docSchema({
  T: {
    Name: 'Text',
    Age: 'Numeric',
    Count: 'Int',
    Done: 'Bool',
    Owner: 'Ref:People',
    Watchers: 'RefList:People',
    Tags: 'ChoiceList',
    Files: 'Attachments',
    Due: 'Date',
    Note: 'Any'
  },
  People: { Name: 'Text', Email: 'Text' }
})

/** Compile ops expected to produce exactly one action, and return that action. */
function only(ops: Operation[], schema: DocSchema = SCHEMA): UserAction {
  const actions = compileOps(ops, schema).flatMap((b) => b.actions)
  if (actions.length !== 1) {
    throw new Error(`expected exactly one compiled action, got ${actions.length}`)
  }
  return actions[0] as UserAction
}

/** A spec as a function to expect on: `compiler(schema)(...ops)` compiles when called. */
const compiler =
  (schema: DocSchema) =>
  (...ops: Operation[]) =>
  () =>
    compileOps(ops, schema).flatMap((b) => b.actions)

/** The column map of a one-record add_records — the write path's encode output. */
function encodeWrite(fields: RecordFields): Record<string, unknown> {
  const action = only([{ op: 'add_records', tableId: 'T', records: [fields] }])
  return action[3] as Record<string, unknown>
}

const write = (fields: RecordFields) => () => encodeWrite(fields)

// ─────────────────────────────────────────────────────────────────────────────

describe('coerce guard — rejects only what Grist stores as silent AltText', () => {
  test('Numeric/Int accept every string the engine parser saves', () => {
    // Live-probed: "$5", "1,234" and "" all coerce with parseStrings:true.
    expect(encodeWrite({ Age: '$5' })).toEqual({ Age: ['$5'] })
    expect(encodeWrite({ Age: '1,234' })).toEqual({ Age: ['1,234'] })
    expect(encodeWrite({ Count: '1,234' })).toEqual({ Count: ['1,234'] })
    expect(encodeWrite({ Age: '123' })).toEqual({ Age: ['123'] })
    expect(encodeWrite({ Age: '' })).toEqual({ Age: [''] })
    expect(encodeWrite({ Age: null })).toEqual({ Age: [null] })
  })

  test('Numeric/Int reject a digitless string', () => {
    expect(write({ Age: 'banana' })).toThrow(/no digits and is not a number/)
    expect(write({ Age: 'Infinity' })).toThrow(/no digits and is not a number/)
    expect(write({ Count: 'banana' })).toThrow(/type Int but received the string/)
  })

  test('Int rejects 32-bit overflow but keeps floats (the engine truncates)', () => {
    expect(write({ Count: 2_147_483_648 })).toThrow(/32-bit/)
    expect(write({ Count: -2_147_483_649 })).toThrow(/32-bit/)
    expect(encodeWrite({ Count: 2_147_483_647 })).toEqual({ Count: [2_147_483_647] })
    expect(encodeWrite({ Count: 3.7 })).toEqual({ Count: [3.7] })
  })

  test('Bool accepts the recognized word set and numbers, rejects the rest', () => {
    for (const value of ['true', 'false', 'yes', 'no', '1', '0', '', 'TRUE', ' Yes ']) {
      expect(encodeWrite({ Done: value })).toEqual({ Done: [value] })
    }
    expect(encodeWrite({ Done: true })).toEqual({ Done: [true] })
    expect(encodeWrite({ Done: 2 })).toEqual({ Done: [2] })
    expect(write({ Done: 'banana' })).toThrow(/only true\/false\/yes\/no\/1\/0/)
    expect(write({ Done: 'on' })).toThrow(/only true\/false\/yes\/no\/1\/0/)
  })

  test('Ref rejects display strings and non-integers; row ids and "" pass', () => {
    expect(write({ Owner: 'Alice' })).toThrow(/numeric row id/)
    expect(write({ Owner: 'Alice' })).toThrow(/upsert_records/)
    expect(write({ Owner: 1.5 })).toThrow(/numeric row id/)
    expect(encodeWrite({ Owner: 7 })).toEqual({ Owner: [7] })
    expect(encodeWrite({ Owner: '' })).toEqual({ Owner: [''] })
  })

  test('RefList and Attachments reject a display string, alone or in the list', () => {
    expect(write({ Watchers: 'Alice' })).toThrow(/array of numeric row ids/)
    expect(write({ Watchers: ['Alice', 'Bob'] })).toThrow(
      /\(RefList:People\) but received \["Alice","Bob"\]/
    )
    expect(write({ Watchers: [1, '2'] })).toThrow(/array of numeric row ids/)
    expect(write({ Files: ['a.pdf'] })).toThrow(/array of numeric row ids/)
    const naturalForm = /received \["L",1,2\].*pass an array of numeric row ids \(e\.g\. \[1, 2\]\)/
    expect(write({ Watchers: ['L', 1, 2] })).toThrow(naturalForm)
    expect(write({ Files: ['L', 1, 2] })).toThrow(naturalForm)
    expect(encodeWrite({ Watchers: [1, 2] })).toEqual({ Watchers: [['L', 1, 2]] })
  })

  test('an array for a column that is not a list is refused, in a write and in an upsert key', () => {
    const stored = /has type Text but received the list \["a","b"\].*store an error/
    expect(write({ Name: ['a', 'b'] })).toThrow(stored)
    expect(write({ Name: [] })).toThrow(/has type Text but received the list \[\]/)
    expect(write({ Age: [1] })).toThrow(/has type Numeric but received the list \[1\]/)
    expect(write({ Owner: [1] })).toThrow(/has type Ref but received the list/)
    const require = { Name: ['a', 'b'] }
    const upsert: Operation = {
      op: 'upsert_records',
      tableId: 'T',
      records: [{ require, fields: {} }]
    }
    expect(compiler(SCHEMA)(upsert)).toThrow(stored)
  })

  test('types with no zero-false-positive rule are left to the engine', () => {
    expect(encodeWrite({ Due: 'not-a-date' })).toEqual({ Due: ['not-a-date'] })
    expect(encodeWrite({ Name: 123 })).toEqual({ Name: [123] })
    expect(encodeWrite({ Note: 'anything' })).toEqual({ Note: ['anything'] })
  })

  test('list columns take the ["L", …] wire form; scalars pass through', () => {
    expect(encodeWrite({ Tags: ['a', 'b'] })).toEqual({ Tags: [['L', 'a', 'b']] })
    expect(encodeWrite({ Tags: [] })).toEqual({ Tags: [['L']] })
    expect(encodeWrite({ Files: [10, 20] })).toEqual({ Files: [['L', 10, 20]] })
    expect(encodeWrite({ Name: 'plain' })).toEqual({ Name: ['plain'] })
  })

  test('an already-encoded or read-back wire value is rejected, single-letter choices are not', () => {
    expect(write({ Tags: ['L', 'a'] })).toThrow(/already-encoded list/)
    expect(write({ Name: ['E', 'ValueError', 'boom'] })).toThrow(/wire sentinel/)
    expect(write({ Age: ['C'] })).toThrow(/wire sentinel/)
    // A ChoiceList whose choices happen to be single letters is real data, not a sentinel.
    expect(encodeWrite({ Tags: ['E', 'D'] })).toEqual({ Tags: [['L', 'E', 'D']] })
  })

  describe('a ChoiceList value that starts with "L"', () => {
    const sizes = (choices?: string[]) =>
      docSchema({
        T: {
          Name: 'Text',
          Sizes: { type: 'ChoiceList', widgetOptions: choices && JSON.stringify({ choices }) }
        }
      })
    const Sizes = ['L', 'M']
    const add: Operation = { op: 'add_records', tableId: 'T', records: [{ Sizes }] }
    const routes: Operation[] = [
      add,
      { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { Sizes } }] },
      { op: 'update_where', tableId: 'T', matchedRowIds: [1], set: { Sizes } },
      { op: 'upsert_records', tableId: 'T', records: [{ require: { Sizes }, fields: {} }] },
      {
        op: 'upsert_records',
        tableId: 'T',
        records: [{ require: { Name: 'Shirt' }, fields: { Sizes } }]
      }
    ]

    test('is stored as given on every write route when "L" is a declared choice', () => {
      for (const op of routes) {
        expect(only([op], sizes(['S', 'M', 'L']))).toContainEqual({ Sizes: [['L', 'L', 'M']] })
      }
    })

    test('is refused with both ways out when "L" is not declared, or the column has no choices', () => {
      const refusal =
        'Column "Sizes" received ["L","M"], which reads as an already-encoded list: it starts with ' +
        `Grist's list marker "L", and "L" is not one of the column's choices. Fix: pass the natural ` +
        'form without the marker, ["a","b"] and not ["L","a","b"]; or, if "L" is a real choice, add ' +
        "it to the column's choices first (choices takes the complete list)."
      for (const op of routes) {
        expect(compiler(sizes(['S', 'M']))(op)).toThrow(refusal)
        expect(compiler(sizes())(op)).toThrow(refusal)
      }
    })

    test('follows the choices an earlier op in the same spec leaves on the column', () => {
      const setChoices = (choices: string[]): Operation => ({
        op: 'modify_column',
        tableId: 'T',
        colId: 'Sizes',
        changes: { choices }
      })
      const newTable: Operation = {
        op: 'add_table',
        tableId: 'New',
        columns: [{ colId: 'Sizes', type: 'ChoiceList', choices: ['L', 'M'] }]
      }
      const stored = { Sizes: [['L', 'L', 'M']] }
      expect(compiler(sizes(['S']))(setChoices(['L', 'M']), add)()[1]).toContainEqual(stored)
      expect(compiler(sizes())(newTable, { ...add, tableId: 'New' })()[1]).toContainEqual(stored)
      expect(compiler(sizes(['L', 'M']))(setChoices(['S', 'M']), add)).toThrow(/not one of the/)
    })
  })

  test('an unknown column throws instead of silently writing nowhere', () => {
    expect(write({ Naem: 'Acme' })).toThrow(/does not exist in table "T"/)
    expect(write({ Naem: 'Acme' })).toThrow(/Known columns: Name, Age/)
  })

  test('errors carry the failing operation index and op name', () => {
    const ops: Operation[] = [
      { op: 'add_records', tableId: 'T', records: [{ Name: 'ok' }] },
      { op: 'add_records', tableId: 'T', records: [{ Age: 'banana' }] }
    ]
    expect(() => compileOps(ops, SCHEMA)).toThrow(/^operation 1 \(add_records\):/)
  })
})

describe('encodeFilter — only the values a column stores', () => {
  const BY_ROW_ID =
    'list the rows with grist_query, then use update_records or remove_records by row id, or filter by {"id": [1, 2]}.'

  test('encodes scalars, IN-lists and row ids; null on a list column is also []', () => {
    expect(
      encodeFilter('T', { Name: 'a', Age: [1, 2], id: 3, Owner: 0, Watchers: null }, SCHEMA)
    ).toEqual({ Name: ['a'], Age: [1, 2], id: [3], Owner: [0], Watchers: [null, []] })
  })

  test('a value the column does not store is refused, with what it stores and the row-id route', () => {
    expect(() => encodeFilter('T', { Owner: [1, 'Alice'] }, SCHEMA)).toThrow(
      'Column "Owner" (Ref:People) stores a row id, and "where" compares with the stored value. ' +
        '"Alice" is not such a value, so it would select only cells that hold exactly that text. ' +
        "Fix: filter by the referenced row's numeric row id, never the text it shows, or by 0, the " +
        `default of an empty cell. Or ${BY_ROW_ID}`
    )
    expect(() => encodeFilter('T', { Name: 5 }, SCHEMA)).toThrow(
      'Column "Name" (Text) stores text, and "where" compares with the stored value. 5 is not such ' +
        `a value. Fix: filter by a text ("5", not 5), or by "" and null for empty cells. Or ${BY_ROW_ID}`
    )
  })

  test('a row id no row has is refused, with one piece of advice', () => {
    expect(() => encodeFilter('T', { id: [1, 0] }, SCHEMA)).toThrow(
      /^Column "id" \(Id\) stores a row id, 1 or higher, and .* 0 is not such a value\. Fix: filter by the row ids grist_query returns\.$/
    )
  })

  test('an empty list of values is refused', () => {
    expect(() => encodeFilter('T', { Owner: [] }, SCHEMA)).toThrow(
      'Column "Owner" (Ref:People) received an empty list in "where", which names no value and so ' +
        'matches no row. Fix: give at least one value, or leave this operation out of the spec.'
    )
  })

  test('a list column takes only null, and the refusal gives the SQL for one member', () => {
    expect(() => encodeFilter('T', { Watchers: [null, 1] }, SCHEMA)).toThrow(
      'Column "Watchers" (RefList:People) stores a list, and "where" compares with the stored value ' +
        'without looking inside it, so a write filters this column only by null, for empty cells. ' +
        `It received 1. Fix: ${BY_ROW_ID} For the rows whose list holds one value, use its sql, ` +
        'which needs full read access to the document: SELECT T.id FROM "T" T WHERE EXISTS (SELECT 1 ' +
        'FROM json_each(CASE WHEN json_valid(T."Watchers") OR substr(T."Watchers", 6, 6) = ' +
        "x'75010000004C' THEN T.\"Watchers\" END) WHERE typeof(key) = 'integer' AND value = ?). If " +
        'the SQL fails with "malformed JSON", the column holds cells from before its type was ' +
        'changed: find the rows by reading the column with grist_query.'
    )
  })

  test('manualSort is filtered by the number it stores', () => {
    const columns = new Map([['manualSort', { type: 'ManualSortPos' }]])
    expect(encodeFilter('T', { manualSort: 1.5 }, new Map([['T', { columns }]]))).toEqual({
      manualSort: [1.5]
    })
  })

  test('an untyped column and an on-demand table take only id', () => {
    expect(() => encodeFilter('T', { Note: 'plain' }, SCHEMA)).toThrow(
      'Column "Note" (Any) has no type, so what its cells store is not known: a formula can return a ' +
        'record, a date or a list, which reads as 1, "2026-01-31" or [] and may not be found by that ' +
        'value. A write can filter here only by "id". Fix: give the column its type first with ' +
        `modify_column. Or ${BY_ROW_ID}`
    )
    const columns = SCHEMA.get('T')?.columns ?? new Map()
    const onDemand: DocSchema = new Map([['T', { columns, onDemand: true }]])
    expect(() => encodeFilter('T', { id: 1, Age: null }, onDemand)).toThrow(
      'Column "Age" (Numeric) is in an on-demand table, which compares in the database and not as ' +
        'Grist does, so null finds no empty cell. A write can filter here only by "id". Fix: ' +
        BY_ROW_ID
    )
    for (const schema of [SCHEMA, onDemand])
      expect(encodeFilter('T', { id: [1, 2] }, schema)).toEqual({ id: [1, 2] })
  })

  test('an unknown filter column throws rather than 0-matching silently', () => {
    expect(() => encodeFilter('T', { Naem: 'a' }, SCHEMA)).toThrow(/does not exist in table "T"/)
    expect(() => encodeFilter('Nope', { Name: 'a' }, SCHEMA)).toThrow(/Known tables: T, People/)
  })
})

describe('record grouping (#17) — no fabricated nulls', () => {
  test('a heterogeneous upsert splits into rectangular homogeneous batches', () => {
    // r1 updates Name only, r2 adds Email only — the live-confirmed data-loss case: unioned,
    // the transpose would write null into r1.Email and blank it.
    const batches = compileOps(
      [
        {
          op: 'upsert_records',
          tableId: 'People',
          records: [
            { require: { Email: 'a@x.com' }, fields: { Name: 'AliceUpd' } },
            { require: { Name: 'Bob' }, fields: { Email: 'b@x.com' } }
          ]
        }
      ],
      SCHEMA
    )
    const actions = batches[0]?.actions ?? []
    expect(actions).toHaveLength(2)
    // Spec order: one action per run of consecutive records with the same columns.
    expect(actions[0]).toEqual([
      'BulkAddOrUpdateRecord',
      'People',
      { Email: ['a@x.com'] },
      { Name: ['AliceUpd'] },
      { add: true, update: true, on_many: 'none' }
    ])
    expect(actions[1]).toEqual([
      'BulkAddOrUpdateRecord',
      'People',
      { Name: ['Bob'] },
      { Email: ['b@x.com'] },
      { add: true, update: true, on_many: 'none' }
    ])
    for (const action of actions) {
      for (const cols of [action[2], action[3]] as Array<Record<string, unknown[]>>) {
        for (const col of Object.values(cols)) expect(col).not.toContain(null)
      }
    }
  })

  test('same-shape upsert records coalesce into one action, order preserved', () => {
    const action = only([
      {
        op: 'upsert_records',
        tableId: 'People',
        records: [
          { require: { Email: 'a@x.com' }, fields: { Name: 'Alice' } },
          { require: { Email: 'b@x.com' }, fields: { Name: 'Bob' } }
        ]
      }
    ])
    expect(action[2]).toEqual({ Email: ['a@x.com', 'b@x.com'] })
    expect(action[3]).toEqual({ Name: ['Alice', 'Bob'] })
  })

  test('field-key ORDER is not part of the signature', () => {
    const action = only([
      {
        op: 'upsert_records',
        tableId: 'People',
        records: [
          { require: { Email: 'a@x.com' }, fields: { Name: 'Alice', Email: 'a@x.com' } },
          { require: { Email: 'b@x.com' }, fields: { Email: 'b@x.com', Name: 'Bob' } }
        ]
      }
    ])
    expect(action[3]).toEqual({ Name: ['Alice', 'Bob'], Email: ['a@x.com', 'b@x.com'] })
  })

  test('a heterogeneous update splits into groups that carry their own rowIds, in spec order', () => {
    const batches = compileOps(
      [
        {
          op: 'update_records',
          tableId: 'T',
          updates: [
            { id: 1, fields: { Name: 'AliceUpd' } },
            { id: 2, fields: { Age: 30 } }
          ]
        }
      ],
      SCHEMA
    )
    expect(batches[0]?.actions).toEqual([
      ['BulkUpdateRecord', 'T', [1], { Name: ['AliceUpd'] }],
      ['BulkUpdateRecord', 'T', [2], { Age: [30] }]
    ])
  })

  test('two updates to one row: the last write is the one stored, in one action when both name the same columns', () => {
    const updates = (...rows: Array<[number, RecordFields]>): Operation => ({
      op: 'update_records',
      tableId: 'T',
      updates: rows.map(([id, fields]) => ({ id, fields }))
    })
    // Different shapes: two actions, never re-sorted by column set.
    expect(
      compiler(SCHEMA)(updates([1, { Name: 'first', Age: 1 }], [1, { Name: 'last' }]))()
    ).toEqual([
      ['BulkUpdateRecord', 'T', [1], { Name: ['first'], Age: [1] }],
      ['BulkUpdateRecord', 'T', [1], { Name: ['last'] }]
    ])
    // Same shape: one action naming the row once. Grist drops a value equal to the one stored
    // before the action, and a second action would recompute row 2's trigger columns.
    expect(
      only([updates([1, { Name: 'Closed' }], [2, { Name: 'Closed' }], [1, { Name: 'Open' }])])
    ).toEqual(['BulkUpdateRecord', 'T', [1, 2], { Name: ['Open', 'Closed'] }])
  })

  test('records group only while CONSECUTIVE records name the same columns; a column left out is never null-filled', () => {
    // A filled null would store blank where the record alone stores the type default, and would
    // suppress a trigger formula (both probed on 1.7.20).
    const actions = compiler(SCHEMA)({
      op: 'add_records',
      tableId: 'T',
      records: [{ Name: 'a' }, { Name: 'b', Age: 1 }, { Age: 2, Name: 'c' }, { Name: 'd' }]
    })
    expect(actions()).toEqual([
      ['BulkAddRecord', 'T', [null], { Name: ['a'] }],
      ['BulkAddRecord', 'T', [null, null], { Name: ['b', 'c'], Age: [1, 2] }],
      ['BulkAddRecord', 'T', [null], { Name: ['d'] }]
    ])
  })

  test('an upsert that repeats a key starts a new action (require values must be unique)', () => {
    const actions = compiler(SCHEMA)({
      op: 'upsert_records',
      tableId: 'People',
      records: [
        { require: { Email: 'a@x.com' }, fields: { Name: 'first' } },
        { require: { Email: 'b@x.com' }, fields: { Name: 'other' } },
        { require: { Email: 'a@x.com' }, fields: { Name: 'last' } }
      ]
    })
    expect(actions().map((a) => [a[2], a[3]])).toEqual([
      [{ Email: ['a@x.com', 'b@x.com'] }, { Name: ['first', 'other'] }],
      [{ Email: ['a@x.com'] }, { Name: ['last'] }]
    ])
  })

  test('a key repeated as text is a repeat too: 1001 and "1001", true and "true"', () => {
    const requires = (...keys: RecordFields[]) =>
      compiler(SCHEMA)({
        op: 'upsert_records',
        tableId: 'T',
        records: keys.map((require) => ({ require, fields: { Note: 'x' } }))
      })().map((a) => a[2])
    expect(requires({ Name: 1001 }, { Name: '1001' })).toEqual([
      { Name: [1001] },
      { Name: ['1001'] }
    ])
    expect(requires({ Done: true }, { Done: 'true' })).toEqual([
      { Done: [true] },
      { Done: ['true'] }
    ])
    expect(requires({ Name: 1001 }, { Name: '1002' })).toEqual([{ Name: [1001, '1002'] }])
  })

  test('same-shape updates coalesce into one BulkUpdateRecord', () => {
    const action = only([
      {
        op: 'update_records',
        tableId: 'T',
        updates: [
          { id: 1, fields: { Name: 'Alice', Age: 1 } },
          { id: 2, fields: { Name: 'Bob', Age: 2 } }
        ]
      }
    ])
    expect(action).toEqual([
      'BulkUpdateRecord',
      'T',
      [1, 2],
      { Name: ['Alice', 'Bob'], Age: [1, 2] }
    ])
  })

  test('an explicit null is a real value and survives grouping', () => {
    const action = only([
      { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { Name: null } }] }
    ])
    expect(action[3]).toEqual({ Name: [null] })
  })

  test('upsert requires non-empty require keys', () => {
    expect(() =>
      compileOps(
        [
          {
            op: 'upsert_records',
            tableId: 'People',
            records: [{ require: {}, fields: { Name: 'Alice' } }]
          }
        ],
        SCHEMA
      )
    ).toThrow(/non-empty "require"/)
  })

  test('the homogeneity assert trips on fabricated drift', () => {
    expect(() => assertRectangular({ A: [1, 2], B: [3, 4] }, 2, 'test')).not.toThrow()
    // Hand-corrupted: B is one value short, which would blank row 2's B on the wire.
    expect(() => assertRectangular({ A: [1, 2], B: [3] }, 2, 'test')).toThrow(
      /non-homogeneous batch — column "B" carries 1 value\(s\) for 2 row\(s\)/
    )
    expect(() => assertRectangular({ A: [1, 2, 3] }, 2, 'test')).toThrow(/compiler bug/)
  })
})

describe('golden emits — schema ops', () => {
  test('add_table folds choices into widgetOptions; type defaults Text for data, Any for formulas', () => {
    const action = only([
      {
        op: 'add_table',
        tableId: 'Tasks',
        columns: [
          { colId: 'Name', type: 'Text', label: 'Task name' },
          { colId: 'Status', type: 'Choice', choices: ['Open', 'Closed'] },
          { colId: 'Doubled', formula: '$Age * 2', isFormula: true },
          { colId: 'Owner', type: 'Ref:People', visibleCol: 'Email' },
          { colId: 'Untyped' }
        ]
      }
    ])
    expect(action).toEqual([
      'AddTable',
      'Tasks',
      [
        { id: 'Name', type: 'Text', label: 'Task name' },
        { id: 'Status', type: 'Choice', widgetOptions: '{"choices":["Open","Closed"]}' },
        { id: 'Doubled', type: 'Any', formula: '$Age * 2', isFormula: true },
        // visibleCol needs the new column's colRef, so the orchestrator wires it afterwards.
        { id: 'Owner', type: 'Ref:People' },
        { id: 'Untyped', type: 'Text' }
      ]
    ])
  })

  test('a bare formula implies a formula column (the DSL promise the engine does not make)', () => {
    // Without this implication the engine mints a Text DATA column whose formula runs once as a
    // default — stringified results, and validate finds no formula to error on (live-caught, e2e).
    const table = only([
      {
        op: 'add_table',
        tableId: 'Calc',
        columns: [{ colId: 'Weighted', formula: '$Amount * 0.3' }]
      }
    ])
    expect(table[2]).toEqual([
      { id: 'Weighted', type: 'Any', formula: '$Amount * 0.3', isFormula: true }
    ])

    const column = only([
      { op: 'add_column', tableId: 'People', column: { colId: 'Upper', formula: '$Name.upper()' } }
    ])
    expect(column).toEqual([
      'AddColumn',
      'People',
      'Upper',
      { type: 'Any', formula: '$Name.upper()', isFormula: true }
    ])

    // Explicit isFormula:false (a trigger/default formula) is respected, and keeps the Text default.
    const trigger = only([
      {
        op: 'add_table',
        tableId: 'Log',
        columns: [{ colId: 'Stamp', formula: 'NOW()', isFormula: false }]
      }
    ])
    expect(trigger[2]).toEqual([{ id: 'Stamp', type: 'Text', formula: 'NOW()', isFormula: false }])
  })

  test('add_table rejects an empty column list', () => {
    expect(() => compileOps([{ op: 'add_table', tableId: 'X', columns: [] }], SCHEMA)).toThrow(
      /needs at least one column/
    )
  })

  test('rename_table / remove_table', () => {
    expect(only([{ op: 'rename_table', tableId: 'T', newTableId: 'T2' }])).toEqual([
      'RenameTable',
      'T',
      'T2'
    ])
    expect(only([{ op: 'remove_table', tableId: 'T' }])).toEqual(['RemoveTable', 'T'])
  })

  test('add_column emits colInfo without the id and without visibleCol', () => {
    expect(
      only([{ op: 'add_column', tableId: 'T', column: { colId: 'Notes', type: 'Text' } }])
    ).toEqual(['AddColumn', 'T', 'Notes', { type: 'Text' }])
    expect(
      only([
        {
          op: 'add_column',
          tableId: 'T',
          column: { colId: 'Lead', type: 'Ref:People', visibleCol: 'Email' }
        }
      ])
    ).toEqual(['AddColumn', 'T', 'Lead', { type: 'Ref:People' }])
  })

  test('add_column passes arbitrary widgetOptions keys through as JSON', () => {
    const action = only([
      {
        op: 'add_column',
        tableId: 'T',
        column: { colId: 'Price', type: 'Numeric', widgetOptions: { numMode: 'currency' } }
      }
    ])
    expect(action[3]).toEqual({ type: 'Numeric', widgetOptions: '{"numMode":"currency"}' })
  })

  test('modify_column / rename_column / remove_column', () => {
    expect(
      only([{ op: 'modify_column', tableId: 'T', colId: 'Age', changes: { type: 'Int' } }])
    ).toEqual(['ModifyColumn', 'T', 'Age', { type: 'Int' }])
    expect(only([{ op: 'rename_column', tableId: 'T', colId: 'Age', newColId: 'Years' }])).toEqual([
      'RenameColumn',
      'T',
      'Age',
      'Years'
    ])
    expect(only([{ op: 'remove_column', tableId: 'T', colId: 'Age' }])).toEqual([
      'RemoveColumn',
      'T',
      'Age'
    ])
  })

  test('modify_column refuses to rename a column', () => {
    expect(() =>
      compileOps(
        [{ op: 'modify_column', tableId: 'T', colId: 'Age', changes: { colId: 'Years' } }],
        SCHEMA
      )
    ).toThrow(/use a rename_column op/)
  })

  test('visibleCol must pair with a reference type', () => {
    const bad = (column: { colId: string; type?: string; visibleCol?: string }) => () =>
      compileOps([{ op: 'add_column', tableId: 'T', column }], SCHEMA)
    expect(bad({ colId: 'X', visibleCol: 'Email' })).toThrow(/but no type/)
    expect(bad({ colId: 'X', type: 'Text', visibleCol: 'Email' })).toThrow(
      /applies only to Ref:TableId/
    )
  })

  test('widgetOptions must be a plain object and must not nest visibleCol', () => {
    const withOptions = (widgetOptions: unknown) => () =>
      compileOps(
        [
          {
            op: 'add_column',
            tableId: 'T',
            column: {
              colId: 'X',
              type: 'Ref:People',
              widgetOptions: widgetOptions as Record<string, unknown>
            }
          }
        ],
        SCHEMA
      )
    expect(withOptions('{"a":1}')).toThrow(/must be a plain object/)
    expect(withOptions(['a'])).toThrow(/must be a plain object/)
    expect(withOptions({ visibleCol: 3 })).toThrow(/top-level column property/)
  })
})

describe('golden emits — data ops', () => {
  test('remove_records emits the rowIds verbatim', () => {
    expect(only([{ op: 'remove_records', tableId: 'T', rowIds: [1, 2] }])).toEqual([
      'BulkRemoveRecord',
      'T',
      [1, 2]
    ])
  })

  test('upsert_records maps onMissing/onMatch/onMany to engine options', () => {
    const action = only([
      {
        op: 'upsert_records',
        tableId: 'People',
        records: [{ require: { Email: 'a@x.com' }, fields: { Name: 'Alice' } }],
        onMissing: 'skip',
        onMatch: 'skip',
        onMany: 'all'
      }
    ])
    expect(action[4]).toEqual({ add: false, update: false, on_many: 'all' })
  })

  test('update_where broadcasts one value per pre-resolved matched row', () => {
    expect(
      only([{ op: 'update_where', tableId: 'T', matchedRowIds: [3, 4], set: { Name: 'x' } }])
    ).toEqual(['BulkUpdateRecord', 'T', [3, 4], { Name: ['x', 'x'] }])
  })

  test('delete_where emits the pre-resolved matched rows', () => {
    expect(only([{ op: 'delete_where', tableId: 'T', matchedRowIds: [5, 6] }])).toEqual([
      'BulkRemoveRecord',
      'T',
      [5, 6]
    ])
  })

  test('ops that resolve to nothing emit no actions at all', () => {
    const ops: Operation[] = [
      { op: 'update_where', tableId: 'T', matchedRowIds: [], set: { Name: 'x' } },
      { op: 'delete_where', tableId: 'T', matchedRowIds: [] },
      { op: 'remove_records', tableId: 'T', rowIds: [] },
      { op: 'add_records', tableId: 'T', records: [] },
      { op: 'upsert_records', tableId: 'T', records: [] }
    ]
    expect(compileOps(ops, SCHEMA)).toEqual([])
  })

  test('a data op against an unknown table names the tables it does know', () => {
    expect(() =>
      compileOps([{ op: 'add_records', tableId: 'Nope', records: [{ Name: 'a' }] }], SCHEMA)
    ).toThrow(/Known tables: T, People/)
  })
})

describe('batching', () => {
  test('a schema+data spec splits, keeping the upsert out of any schema apply', () => {
    const ops: Operation[] = [
      { op: 'add_table', tableId: 'Tasks', columns: [{ colId: 'Name', type: 'Text' }] },
      { op: 'add_records', tableId: 'Tasks', records: [{ Name: 'a' }] },
      {
        op: 'upsert_records',
        tableId: 'Tasks',
        records: [{ require: { Name: 'a' }, fields: { Name: 'b' } }]
      },
      { op: 'add_column', tableId: 'Tasks', column: { colId: 'Age', type: 'Numeric' } }
    ]
    const batches = compileOps(ops, SCHEMA)

    expect(batches.map((b) => b.kind)).toEqual(['schema', 'data', 'schema'])
    expect(batches.map((b) => b.actions.map((a) => a[0]))).toEqual([
      ['AddTable'],
      ['BulkAddRecord', 'BulkAddOrUpdateRecord'],
      ['AddColumn']
    ])
    // The invariant: no apply carries BulkAddOrUpdateRecord alongside a schema action.
    for (const batch of batches) {
      const names = batch.actions.map((a) => a[0])
      if (names.includes('BulkAddOrUpdateRecord')) expect(batch.kind).toBe('data')
    }
  })

  test('opIndexes is parallel to actions, so retValues map back to ops', () => {
    const ops: Operation[] = [
      { op: 'add_records', tableId: 'T', records: [{ Name: 'a' }] },
      {
        op: 'update_records',
        tableId: 'T',
        updates: [
          { id: 1, fields: { Name: 'x' } },
          { id: 2, fields: { Age: 3 } }
        ]
      }
    ]
    const batches = compileOps(ops, SCHEMA)
    expect(batches).toHaveLength(1)
    const batch = batches[0] as (typeof batches)[number]
    expect(batch.opIndexes).toHaveLength(batch.actions.length)
    // op 1 grouped into two actions, so its index appears twice.
    expect(batch.opIndexes).toEqual([0, 1, 1])
  })

  test('an engine call ends after an action that gives an existing row a value a trigger would replace', () => {
    const By: ColumnInfo = { type: 'Text', isFormula: false, formula: '"auto"' }
    const calls = (recomputes: boolean) =>
      compileOps(
        [
          { op: 'add_records', tableId: 'T', records: [{ By: 'new row' }] },
          { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { By: 'me' } }] },
          {
            op: 'upsert_records',
            tableId: 'T',
            records: [{ require: { K: 'a' }, fields: { By: 'me' } }]
          },
          { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { K: 'b' } }] }
        ],
        docSchema({ T: { K: 'Text', By: { ...By, recomputes } } })
      ).map((b) => b.endsCall)
    expect(calls(true)).toEqual([[false, true, true, false]])
    expect(calls(false)).toEqual([[false, false, false, false]])
  })

  test('consecutive same-kind ops merge into one apply', () => {
    const ops: Operation[] = [
      { op: 'add_table', tableId: 'A', columns: [{ colId: 'Name', type: 'Text' }] },
      { op: 'add_table', tableId: 'B', columns: [{ colId: 'Name', type: 'Text' }] },
      { op: 'add_column', tableId: 'A', column: { colId: 'Age', type: 'Numeric' } }
    ]
    const batches = compileOps(ops, SCHEMA)
    expect(batches).toHaveLength(1)
    expect(batches[0]?.opIndexes).toEqual([0, 1, 2])
  })
})

describe('schema projection', () => {
  test('records can target a table the same spec creates', () => {
    const ops: Operation[] = [
      {
        op: 'add_table',
        tableId: 'Tasks',
        columns: [
          { colId: 'Title', type: 'Text' },
          { colId: 'Est', type: 'Numeric' }
        ]
      },
      { op: 'add_records', tableId: 'Tasks', records: [{ Title: 'a', Est: '$5' }] }
    ]
    const batches = compileOps(ops, docSchema({}))
    expect(batches[1]?.actions[0]).toEqual([
      'BulkAddRecord',
      'Tasks',
      [null],
      { Title: ['a'], Est: ['$5'] }
    ])
  })

  test('the projected types still guard: a bad value into a just-created column throws', () => {
    const ops: Operation[] = [
      { op: 'add_table', tableId: 'Tasks', columns: [{ colId: 'Est', type: 'Numeric' }] },
      { op: 'add_records', tableId: 'Tasks', records: [{ Est: 'banana' }] }
    ]
    expect(() => compileOps(ops, docSchema({}))).toThrow(/no digits and is not a number/)
  })

  test('a column added mid-spec is visible to later ops', () => {
    const added: Operation[] = [
      { op: 'add_column', tableId: 'People', column: { colId: 'Age', type: 'Numeric' } },
      { op: 'add_records', tableId: 'People', records: [{ Age: 3 }] }
    ]
    expect(compileOps(added, SCHEMA)[1]?.actions[0]).toEqual([
      'BulkAddRecord',
      'People',
      [null],
      { Age: [3] }
    ])
  })

  test('the caller’s schema map is never mutated', () => {
    const schema = docSchema({ People: { Name: 'Text' } })
    compileOps(
      [
        { op: 'add_column', tableId: 'People', column: { colId: 'Age', type: 'Numeric' } },
        { op: 'add_table', tableId: 'New', columns: [{ colId: 'X', type: 'Text' }] }
      ],
      schema
    )
    expect([...schema.keys()]).toEqual(['People'])
    expect([...(schema.get('People')?.columns.keys() ?? [])]).toEqual(['Name'])
  })
})

describe('visibleCol existence', () => {
  test('visibleCol must name an existing column of the referenced table', () => {
    expect(() =>
      compileOps(
        [
          {
            op: 'add_column',
            tableId: 'T',
            column: { colId: 'X', type: 'Ref:People', visibleCol: 'Nope' }
          }
        ],
        SCHEMA
      )
    ).toThrow(/is not a column of "People".*Available columns: Name, Email/)
  })

  test('a Ref to a table that exists nowhere names the missing table', () => {
    expect(() =>
      compileOps(
        [
          {
            op: 'add_column',
            tableId: 'T',
            column: { colId: 'X', type: 'Ref:Ghost', visibleCol: 'Name' }
          }
        ],
        SCHEMA
      )
    ).toThrow(/references table "Ghost", which does not exist/)
  })

  test('a self-referential add_table sees its own columns', () => {
    const actions = compileOps(
      [
        {
          op: 'add_table',
          tableId: 'Employees',
          columns: [
            { colId: 'Name', type: 'Text' },
            { colId: 'Manager', type: 'Ref:Employees', visibleCol: 'Name' }
          ]
        }
      ],
      SCHEMA
    ).flatMap((b) => b.actions)
    expect(actions[0]?.[0]).toBe('AddTable')
  })

  test('visibleCol resolves against a table created earlier in the same spec', () => {
    const actions = compileOps(
      [
        { op: 'add_table', tableId: 'Vendors', columns: [{ colId: 'Title', type: 'Text' }] },
        {
          op: 'add_column',
          tableId: 'T',
          column: { colId: 'V', type: 'Ref:Vendors', visibleCol: 'Title' }
        }
      ],
      SCHEMA
    ).flatMap((b) => b.actions)
    expect(actions).toHaveLength(2)
  })
})

describe('widgetOptions value guards — Grist stores the string opaquely, so a typo is silent', () => {
  const col = (widgetOptions: Record<string, unknown>) => () =>
    compileOps(
      [{ op: 'add_column', tableId: 'T', column: { colId: 'W', type: 'Text', widgetOptions } }],
      SCHEMA
    )

  test('colors must be hex, not names', () => {
    expect(col({ fillColor: 'red' })).toThrow(/must be a hex color/)
    expect(col({ textColor: '#12345' })).toThrow(/must be a hex color/)
  })

  test('alignment is a closed enum', () => {
    expect(col({ alignment: 'middle' })).toThrow(/"left", "center" or "right"/)
  })

  test('currency must be a 3-letter uppercase code', () => {
    expect(col({ currency: 'usd' })).toThrow(/ISO-4217/)
  })

  test('valid values and unknown keys pass through verbatim', () => {
    const action = only([
      {
        op: 'add_column',
        tableId: 'T',
        column: {
          colId: 'W',
          type: 'Text',
          widgetOptions: { fillColor: '#FF0000', alignment: 'right', currency: 'USD', custom: 'x' }
        }
      }
    ])
    const info = action[3] as { widgetOptions: string }
    expect(JSON.parse(info.widgetOptions)).toEqual({
      fillColor: '#FF0000',
      alignment: 'right',
      currency: 'USD',
      custom: 'x'
    })
  })
})

describe('update_where empty-match typing', () => {
  test('the `set` is type-checked even when no rows matched', () => {
    expect(() =>
      compileOps(
        [{ op: 'update_where', tableId: 'T', matchedRowIds: [], set: { Age: 'ancient' } }],
        SCHEMA
      )
    ).toThrow(/contains no digits/)
  })
})

describe('modify_column widgetOptions MERGE over the stored options (clobber fix, probed 2026-09-02)', () => {
  const stored = docSchema({
    T: {
      Amount: {
        type: 'Numeric',
        widgetOptions: '{"numMode":"currency","currency":"GBP","decimals":2}'
      },
      Status: {
        type: 'Choice',
        widgetOptions: '{"choices":["New","Paid"],"choiceOptions":{"Paid":{"fillColor":"#B1FFE2"}}}'
      },
      Owner: { type: 'Ref:People' },
      Score: {
        type: 'Numeric',
        widgetOptions: '{"numMode":"percent","rulesOptions":[{"fillColor":"#FFE7B1"}]}'
      }
    },
    People: { Name: 'Text', Email: 'Text' }
  })
  const modify = (colId: string, changes: Record<string, unknown>) => {
    const action = only([{ op: 'modify_column', tableId: 'T', colId, changes }], stored)
    const info = action[3] as { widgetOptions?: string; type?: string; description?: string }
    return { info, options: info.widgetOptions ? JSON.parse(info.widgetOptions) : undefined }
  }

  test('a partial widgetOptions keeps every stored key it does not name', () => {
    expect(modify('Amount', { widgetOptions: { decimals: 0 } }).options).toEqual({
      numMode: 'currency',
      currency: 'GBP',
      decimals: 0
    })
  })

  test('choices alone keeps the choice colours', () => {
    expect(modify('Status', { choices: ['New', 'Paid', 'Refunded'] }).options).toEqual({
      choices: ['New', 'Paid', 'Refunded'],
      choiceOptions: { Paid: { fillColor: '#B1FFE2' } }
    })
  })

  test('a key set to null is deleted — the only way to drop a setting without restating the rest', () => {
    expect(
      modify('Amount', { widgetOptions: { currency: null, numMode: 'decimal' } }).options
    ).toEqual({
      numMode: 'decimal',
      decimals: 2
    })
  })

  test('a change of base type starts clean (as the Grist UI does); the same type still merges', () => {
    expect(modify('Amount', { type: 'Text', widgetOptions: { wrap: true } }).options).toEqual({
      wrap: true
    })
    expect(modify('Amount', { type: 'Numeric', widgetOptions: { decimals: 0 } }).options).toEqual({
      numMode: 'currency',
      currency: 'GBP',
      decimals: 0
    })
  })

  test('a type change keeps rulesOptions — the conditional STYLES that stay aligned with the surviving rules', () => {
    // The column's `rules` RefList survives a type change, so dropping the index-aligned styles
    // leaves rules that evaluate and paint nothing (live-proven). Only that key crosses the reset.
    expect(
      modify('Score', { type: 'Text', widgetOptions: { alignment: 'right' } }).options
    ).toEqual({ rulesOptions: [{ fillColor: '#FFE7B1' }], alignment: 'right' })
    expect(modify('Score', { type: 'Text', choices: ['a'] }).options).toEqual({
      rulesOptions: [{ fillColor: '#FFE7B1' }],
      choices: ['a']
    })
    // Same type: everything merges, styles included.
    expect(modify('Score', { widgetOptions: { decimals: 1 } }).options).toEqual({
      numMode: 'percent',
      rulesOptions: [{ fillColor: '#FFE7B1' }],
      decimals: 1
    })
  })

  test('a modify with no widgetOptions and no choices leaves the stored options alone (nothing emitted)', () => {
    expect(modify('Amount', { label: 'Gross' }).info.widgetOptions).toBeUndefined()
  })

  test('the merge base follows the spec: a later modify merges over what an earlier op in the SAME spec set', () => {
    const actions = compileOps(
      [
        {
          op: 'add_column',
          tableId: 'T',
          column: { colId: 'Price', type: 'Numeric', widgetOptions: { numMode: 'currency' } }
        },
        {
          op: 'modify_column',
          tableId: 'T',
          colId: 'Price',
          changes: { widgetOptions: { decimals: 0 } }
        }
      ],
      stored
    ).flatMap((b) => b.actions)
    const info = actions[1]?.[3] as { widgetOptions: string }
    expect(JSON.parse(info.widgetOptions)).toEqual({ numMode: 'currency', decimals: 0 })
  })

  test('description rides in the column info', () => {
    expect(modify('Amount', { description: 'Gross value' }).info.description).toBe('Gross value')
    const added = only([
      { op: 'add_column', tableId: 'T', column: { colId: 'Memo', description: 'Free text' } }
    ])
    expect((added[3] as { description: string }).description).toBe('Free text')
  })

  test('visibleCol alone on modify resolves against the stored Ref type (no type restatement needed)', () => {
    const { info } = modify('Owner', { visibleCol: 'Email' })
    expect(info.type).toBeUndefined()
    expect(() => modify('Amount', { visibleCol: 'Email' })).toThrow(
      /visibleCol applies only to Ref/
    )
  })
})

describe('collision refusal — the engine suffixes a taken id and reports success (live-proven)', () => {
  const table = (tableId: string): Operation => ({
    op: 'add_table',
    tableId,
    columns: [{ colId: 'Name', type: 'Text' }]
  })

  test('add_table of an existing table is refused, with the retry hint', () => {
    expect(() => compileOps([table('People')], SCHEMA)).toThrow(
      /Table "People" already exists.*would store it as "People2".*still target the existing "People".*undoToken.*rename_table/
    )
  })

  test('the collision is case-insensitive, as the engine’s is, and names the existing id', () => {
    expect(() => compileOps([table('PEOPLE')], SCHEMA)).toThrow(
      /already exists in this document \(as "People" — ids collide case-insensitively\)/
    )
  })

  test('a table created earlier in the SAME spec is taken too, and the error names the op', () => {
    expect(() => compileOps([table('Tasks'), table('Tasks')], docSchema({}))).toThrow(
      /^operation 1 \(add_table\): Table "Tasks" already exists/
    )
  })

  test('add_table naming one colId twice is refused (the engine would suffix the second)', () => {
    const ops: Operation[] = [
      {
        op: 'add_table',
        tableId: 'Tasks',
        columns: [
          { colId: 'Name', type: 'Text' },
          { colId: 'name', type: 'Numeric' }
        ]
      }
    ]
    expect(() => compileOps(ops, docSchema({}))).toThrow(
      /names column "name" twice \(as "Name" — ids collide case-insensitively\)/
    )
  })

  test('add_column of an existing column is refused, with the retry hint', () => {
    const add = (colId: string) => () =>
      compileOps([{ op: 'add_column', tableId: 'T', column: { colId, type: 'Text' } }], SCHEMA)
    expect(add('Age')).toThrow(
      /Column "Age" already exists in table "T".*would store it as "Age2".*undoToken.*modify_column/
    )
    expect(add('AGE')).toThrow(/\(as "Age" — ids collide case-insensitively\)/)
  })

  test('rename_table onto an existing table is refused (the engine would store it as People2)', () => {
    const rename = (newTableId: string) => () =>
      compileOps([{ op: 'rename_table', tableId: 'T', newTableId }], SCHEMA)
    expect(rename('People')).toThrow(
      /^operation 0 \(rename_table\): Table "People" already exists in this document\. rename_table would store it as "People2".*still target the existing "People".*different newTableId/
    )
    expect(rename('PEOPLE')).toThrow(/\(as "People" — ids collide case-insensitively\)/)
    // A table may be renamed to another casing of its own id: only OTHER ids are taken.
    expect(rename('t')).not.toThrow()
  })

  test('rename_column onto an existing column is refused the same way', () => {
    const rename = (newColId: string) => () =>
      compileOps([{ op: 'rename_column', tableId: 'T', colId: 'Name', newColId }], SCHEMA)
    expect(rename('Age')).toThrow(
      /Column "Age" already exists in table "T"\. rename_column would store it as "Age2".*different newColId/
    )
    expect(rename('AGE')).toThrow(/\(as "Age" — ids collide case-insensitively\)/)
    expect(rename('NAME')).not.toThrow()
  })

  const compile = compiler(
    docSchema(
      {
        People: { Name: 'Text', Team: 'Text', Pay: 'Numeric' },
        People_summary_Team: { Team: 'Text', group: 'Any', count: 'Int', Avg: 'Any', Pay: 'Any' },
        Orders: { Item: 'Text', Lead: 'Ref:People' }
      },
      { People_summary_Team: 'People' }
    )
  )

  test('a source column id that one of its summary tables holds is refused (Grist stores count2)', () => {
    const add = (tableId: string, colId: string) =>
      compile({ op: 'add_column', tableId, column: { colId, type: 'Int' } })
    const rename = (colId: string, newColId: string) =>
      compile({ op: 'rename_column', tableId: 'People', colId, newColId })

    expect(add('People', 'count')).toThrow(
      /^operation 0 \(add_column\): Column "count" cannot be used in table "People": its summary table "People_summary_Team" has a column "count".*would store it as "count2".*rename_column "count" on "People_summary_Team" first/
    )
    expect(add('People', 'AVG')).toThrow(/has a column "Avg".*in any letter case/)
    expect(add('People', 'group')).toThrow(/Fix: choose a different id\.$/)
    expect(rename('Name', 'Count')).toThrow(/has a column "count".*rename_column would store it/)

    // The summary's Pay is this column's own SUM: Grist renames the two together.
    expect(rename('Pay', 'PAY')).not.toThrow()
    expect(add('People', 'Free')).not.toThrow()
    expect(add('Orders', 'count')).not.toThrow()
    // A column the spec adds to the summary table is taken for the ops after it.
    const mean: Operation = {
      op: 'add_column',
      tableId: 'People_summary_Team',
      column: { colId: 'Mean', formula: 'AVERAGE($group.Pay)' }
    }
    const source: Operation = {
      op: 'add_column',
      tableId: 'People',
      column: { colId: 'Mean', type: 'Int' }
    }
    expect(compile(mean, source)).toThrow(/^operation 1 .*has a column "Mean"/)
  })

  test('a reverseCol id the referenced table or its summary table holds is refused (Grist stores Name2)', () => {
    const add = (colId: string, reverseCol: string): Operation => ({
      op: 'add_column',
      tableId: 'Orders',
      column: { colId, type: 'Ref:People', reverseCol }
    })
    expect(compile(add('Who', 'name'))).toThrow(
      /^operation 0 \(add_column\): Column "Who" sets reverseCol "name", but table "People" has a column "Name".*any letter case.*as "name2".*Fix: choose a different reverseCol/
    )
    expect(compile(add('Who', 'Count'))).toThrow(
      /Column "Count" cannot be used in table "People": its summary table "People_summary_Team" has a column "count".*reverseCol would store it as "Count2"/
    )
    // On modify the stored type names the referenced table.
    expect(
      compile({
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Lead',
        changes: { reverseCol: 'Team' }
      })
    ).toThrow(/Column "Lead" sets reverseCol "Team", but table "People" has a column "Team"/)

    const table = (...columns: ColumnSpec[]): Operation => ({
      op: 'add_table',
      tableId: 'Emp',
      columns
    })
    expect(compile(table({ colId: 'Boss', type: 'Ref:Emp', reverseCol: 'Boss' }))).toThrow(
      /table "Emp" has a column "Boss"/
    )
    expect(
      compile(
        table(
          { colId: 'A', type: 'Ref:People', reverseCol: 'Staff' },
          { colId: 'B', type: 'Ref:People', reverseCol: 'staff' }
        )
      )
    ).toThrow(/Column "B" sets reverseCol "staff", but table "People" has a column "Staff"/)

    expect(compile(add('Who', 'Orders'), add('Helper', 'Helps'))).not.toThrow()
    expect(compile(table({ colId: 'Boss', type: 'Ref:Emp', reverseCol: 'Reports' }))).not.toThrow()
  })

  test('rename_table and rename_column to the id already held are accepted (Grist does nothing)', () => {
    expect(
      compile(
        { op: 'rename_table', tableId: 'People', newTableId: 'People' },
        { op: 'rename_column', tableId: 'People', colId: 'Name', newColId: 'Name' }
      )
    ).not.toThrow()
  })
})

describe('encodeFilter — Date/DateTime compare against the STORED epoch seconds', () => {
  test('an ISO date becomes UTC-midnight epoch seconds (1769817600 matched Due=2026-01-31 live)', () => {
    expect(encodeFilter('T', { Due: '2026-01-31' }, SCHEMA)).toEqual({ Due: [1769817600] })
    expect(encodeFilter('T', { Due: ['2026-01-31', '2026-02-01'] }, SCHEMA)).toEqual({
      Due: [1769817600, 1769904000]
    })
  })

  test('epoch numbers and null (empty cells) pass through', () => {
    expect(encodeFilter('T', { Due: 1769817600 }, SCHEMA)).toEqual({ Due: [1769817600] })
    expect(encodeFilter('T', { Due: null }, SCHEMA)).toEqual({ Due: [null] })
  })

  test('isoToEpochSeconds — the one conversion every filter lane shares', () => {
    expect(isoToEpochSeconds('2026-01-31')).toBe(1769817600)
    expect(isoToEpochSeconds('2026-01-31T09:00:00Z')).toBe(1769850000)
    expect(isoToEpochSeconds('2026-01-31T10:00:00+01:00')).toBe(1769850000)
    // A zone-less datetime is UTC (what the typed read emits), NEVER the server's local time —
    // bare Date.parse would make the same filter mean different rows on different hosts.
    // `bun test` forces UTC, so the host zone is moved for these or they could not fail.
    process.env.TZ = 'America/New_York'
    try {
      expect(isoToEpochSeconds('2026-01-31T09:00:00')).toBe(1769850000)
      expect(isoToEpochSeconds('2026-01-31T09:00')).toBe(1769850000)
      expect(isoToEpochSeconds('2026-01-31 09:00:00')).toBe(1769850000)
    } finally {
      process.env.TZ = 'UTC'
    }
    // Fractional seconds convert exactly: a stored fractional value is matched, not a floored one.
    expect(isoToEpochSeconds('2026-01-31T09:00:00.500Z')).toBe(1769850000.5)
    expect(isoToEpochSeconds('2026-01-31T09:00:00.5')).toBe(1769850000.5)
    for (const junk of ['banana', '', ' ', '1769817600', 'next week']) {
      expect(isoToEpochSeconds(junk)).toBeNull()
    }
  })

  test('only ISO converts, and only a date the calendar has', () => {
    // Date.parse alone reads the first two and rolls 29 Feb 2026 over to 1 March.
    for (const notIso of ['01/31/2026', 'Jan 31 2026', '2026-1-31', '2026', '2026-01']) {
      expect(isoToEpochSeconds(notIso)).toBeNull()
    }
    for (const noSuchDay of ['2026-02-29', '2026-02-30T09:00:00Z', '2026-13-01', '2026-01-32']) {
      expect(isoToEpochSeconds(noSuchDay)).toBeNull()
    }
    expect(isoToEpochSeconds('2024-02-29')).toBe(1709164800)
  })

  test('a date Grist would store otherwise when it is written is refused, with the form to send', () => {
    const DAY = '2026-01-31'
    const LOCAL = '2026-01-31 09:00'
    const INSTANT = '2026-01-31T09:00:00Z'
    const OFFSET = '2026-01-31T10:00:00+01:00'
    const stored = (type: string) =>
      [DAY, LOCAL, INSTANT, OFFSET].map((At) => {
        try {
          return encodeFilter('T', { At }, docSchema({ T: { At: type } })).At?.[0]
        } catch {
          return 'refused'
        }
      })
    expect(stored('Date')).toEqual([1769817600, 'refused', 'refused', 'refused'])
    for (const type of ['DateTime', 'DateTime:UTC', 'DateTime:Europe/London'])
      expect(stored(type)).toEqual(['refused', 'refused', 1769850000, 1769850000])

    expect(() => encodeFilter('T', { Due: INSTANT }, SCHEMA)).toThrow(
      'Column "Due" (Date) stores a date, and "where" compares with the stored value. ' +
        '"2026-01-31T09:00:00Z" is not such a value. Fix: filter by an ISO date that exists, with no ' +
        'time, like "2026-01-31", by epoch seconds, or by null for empty cells.'
    )
    expect(() =>
      encodeFilter('T', { At: LOCAL }, docSchema({ T: { At: 'DateTime:Europe/London' } }))
    ).toThrow(
      'Column "At" (DateTime:Europe/London) stores a point in time, and "where" compares with the ' +
        'stored value. "2026-01-31 09:00" is not such a value. Fix: filter by an ISO date and time ' +
        'that exists, with Z or an offset, like "2026-01-31T09:00:00Z" (Grist decides what one ' +
        'without means), by epoch seconds, or by null for empty cells.'
    )
  })

  test('the WRITE path is untouched — the engine’s own parser saves date strings', () => {
    expect(encodeWrite({ Due: '2026-01-31' })).toEqual({ Due: ['2026-01-31'] })
  })
})

describe('a column with no type yet is written in one action (Grist types it from the first)', () => {
  const empty: ColumnInfo = { type: 'Any', isFormula: true, formula: '' }
  const compile = compiler(docSchema({ Table1: { A: empty, B: empty, Name: 'Text' } }))
  const add = (...records: RecordFields[]): Operation => ({
    op: 'add_records',
    tableId: 'Table1',
    records
  })
  const REFUSED =
    /Column "Table1\.A" has no type yet, and these records reach it in \d separate writes, because they name different columns\. .*modify_column, e\.g\. changes:\{type:"Text"\} on "A", or give every record the same columns\.$/

  test('add and update records that would write it across actions are refused', () => {
    expect(compile(add({ A: '1001' }, { A: 'N/A', B: 'x' }, { A: 'AB-7' }))).toThrow(REFUSED)
    expect(
      compile({
        op: 'update_records',
        tableId: 'Table1',
        updates: [
          { id: 1, fields: { A: '1001' } },
          { id: 1, fields: { A: 'N/A', B: 'x' } }
        ]
      })
    ).toThrow(REFUSED)
  })

  test('for an upsert the only way out offered is a type: Grist writes new and matched rows apart', () => {
    expect(
      compile({
        op: 'upsert_records',
        tableId: 'Table1',
        records: [
          { require: { A: '1' }, fields: { Name: 'x' } },
          { require: { A: 'N/A' }, fields: { Name: 'y', B: 'z' } }
        ]
      })
    ).toThrow(
      /in 2 separate writes, because they name different columns or repeat a key\. .*Fix: give it a type first with modify_column, e\.g\. changes:\{type:"Text"\} on "A"\.$/
    )
  })

  test('one action with a value, or a column the mixed records leave out or blank, passes', () => {
    expect(compile(add({ A: '1001' }, { A: 'N/A' }))()).toHaveLength(1)
    expect(compile(add({ Name: 'a' }, { Name: 'b', A: '1001' }, { Name: 'c' }))()).toHaveLength(3)
    expect(compile(add({ A: '' }, { A: '1001', B: 'x' }, { A: null }))()).toHaveLength(3)
  })

  test('it has a type once an earlier op gave it one or wrote a value to it', () => {
    const mixed = add({ A: '1001' }, { A: 'N/A', B: 'x' })
    const typed: Operation = {
      op: 'modify_column',
      tableId: 'Table1',
      colId: 'A',
      changes: { type: 'Text' }
    }
    expect(compile(typed, mixed)).not.toThrow()
    expect(compile(add({ A: 'x' }), mixed)).not.toThrow()
    expect(compile(add({ A: '' }), mixed)).toThrow(REFUSED)
  })

  test('an Any data column is never typed from its values, so mixed records pass', () => {
    const data = docSchema({ T: { A: { type: 'Any', isFormula: false, formula: '' }, B: 'Text' } })
    expect(
      compiler(data)({ op: 'add_records', tableId: 'T', records: [{ A: 1 }, { A: 'x', B: 'y' }] })
    ).not.toThrow()
  })
})

describe('formula-column write guard (engine: _ensure_column_accepts_data, v1.7.17)', () => {
  const deals = docSchema({
    Deals: {
      Amount: 'Numeric',
      Total: { type: 'Numeric', isFormula: true, formula: '$Amount * 2' },
      // An EMPTY formula column accepts data — the engine converts it on first write.
      Empty: { type: 'Any', isFormula: true, formula: '' },
      // A data column with a trigger formula is a data column.
      Stamp: { type: 'DateTime', isFormula: false, formula: 'NOW()' }
    }
  })
  const REFUSED =
    /Column "Deals.Total" is a formula column \(= \$Amount \* 2\): its values are computed, not stored.*drop "Total" from the record.*isFormula:false/

  test('every record-write op refuses a value into a formula column', () => {
    const ops: Operation[] = [
      { op: 'add_records', tableId: 'Deals', records: [{ Amount: 1, Total: 2 }] },
      { op: 'update_records', tableId: 'Deals', updates: [{ id: 1, fields: { Total: 2 } }] },
      { op: 'update_where', tableId: 'Deals', matchedRowIds: [], set: { Total: 2 } },
      {
        op: 'upsert_records',
        tableId: 'Deals',
        records: [{ require: { Amount: 1 }, fields: { Total: 2 } }]
      }
    ]
    for (const op of ops) expect(() => compileOps([op], deals)).toThrow(REFUSED)
  })

  test('upsert may MATCH on a formula column — require keys only select rows', () => {
    expect(
      compileOps(
        [
          {
            op: 'upsert_records',
            tableId: 'Deals',
            records: [{ require: { Total: 4 }, fields: { Amount: 2 } }]
          }
        ],
        deals
      )[0]?.actions[0]
    ).toEqual([
      'BulkAddOrUpdateRecord',
      'Deals',
      { Total: [4] },
      { Amount: [2] },
      { add: true, update: true, on_many: 'none' }
    ])
  })

  test('an empty formula column and a trigger-formula data column accept writes', () => {
    expect(
      compileOps(
        [{ op: 'add_records', tableId: 'Deals', records: [{ Empty: 'x', Stamp: 1 }] }],
        deals
      )[0]?.actions[0]
    ).toEqual(['BulkAddRecord', 'Deals', [null], { Empty: ['x'], Stamp: [1] }])
  })

  test('a schema without the fields is judged as before (nothing changes)', () => {
    expect(encodeWrite({ Note: 'anything' })).toEqual({ Note: ['anything'] })
  })

  test('a formula column the spec itself creates is guarded the same way', () => {
    const create: Operation = {
      op: 'add_table',
      tableId: 'Calc',
      columns: [
        { colId: 'Amount', type: 'Numeric' },
        { colId: 'Double', formula: '$Amount * 2' }
      ]
    }
    const write: Operation = { op: 'add_records', tableId: 'Calc', records: [{ Double: 1 }] }
    expect(() => compileOps([create, write], docSchema({}))).toThrow(
      /operation 1 \(add_records\): Column "Calc.Double" is a formula column \(= \$Amount \* 2\)/
    )
    const added: Operation = {
      op: 'add_column',
      tableId: 'T',
      column: { colId: 'Upper', formula: '$Name.upper()' }
    }
    expect(() =>
      compileOps([added, { op: 'add_records', tableId: 'T', records: [{ Upper: 'X' }] }], SCHEMA)
    ).toThrow(/"T.Upper" is a formula column/)
  })

  test('modify_column tracks formula-ness for later ops in the spec', () => {
    const toData: Operation = {
      op: 'modify_column',
      tableId: 'Deals',
      colId: 'Total',
      changes: { isFormula: false }
    }
    const write: Operation = { op: 'add_records', tableId: 'Deals', records: [{ Total: 2 }] }
    expect(() => compileOps([toData, write], deals)).not.toThrow()

    const toFormula: Operation = {
      op: 'modify_column',
      tableId: 'Deals',
      colId: 'Amount',
      changes: { formula: '$Total / 2' }
    }
    expect(() =>
      compileOps(
        [toFormula, { op: 'add_records', tableId: 'Deals', records: [{ Amount: 1 }] }],
        deals
      )
    ).toThrow(/"Deals.Amount" is a formula column \(= \$Total \/ 2\)/)
  })
})

describe('the "Known columns" hint lists only columns a caller may name', () => {
  const schema = docSchema({
    T: { manualSort: 'ManualSortPos', Name: 'Text', gristHelper_Display: 'Any' },
    People: { manualSort: 'ManualSortPos', Email: 'Text', gristHelper_Display2: 'Any' }
  })

  test('manualSort and gristHelper_ columns are left out of the missing-column error', () => {
    expect(() =>
      compileOps([{ op: 'add_records', tableId: 'T', records: [{ Naem: 'x' }] }], schema)
    ).toThrow(/Known columns: Name\. Column ids/)
  })

  test('…and out of the visibleCol suggestion', () => {
    expect(() =>
      compileOps(
        [
          {
            op: 'add_column',
            tableId: 'T',
            column: { colId: 'P', type: 'Ref:People', visibleCol: 'Nope' }
          }
        ],
        schema
      )
    ).toThrow(/Available columns: Email\./)
  })
})

describe('ids and types the engine would rewrite or store broken: input schema', () => {
  /** The validator's messages for a spec, [] when it parses. */
  const issues = (operations: unknown[]) => {
    const parsed = ApplySpecValidator.safeParse({ docId: 'aaaaaaaaaaaaaaaaaaaaaa', operations })
    return parsed.success ? [] : parsed.error.issues.map((i) => i.message)
  }
  const column = (column: Record<string, unknown>) => [{ op: 'add_column', tableId: 'T', column }]

  test('a leading underscore is refused on table and column ids (the engine strips it)', () => {
    const underscore = /strips a leading underscore/
    expect(issues([{ op: 'add_table', tableId: '_T', columns: [{ colId: 'A' }] }])).toEqual([
      expect.stringMatching(underscore)
    ])
    expect(issues(column({ colId: '_x' }))).toEqual([expect.stringMatching(underscore)])
    expect(issues([{ op: 'rename_column', tableId: 'T', colId: 'A', newColId: '_B' }])).toEqual([
      expect.stringMatching(underscore)
    ])
    expect(issues([{ op: 'add_table', tableId: 'T_1', columns: [{ colId: 'a_1' }] }])).toEqual([])
  })

  test('colId "id" is reserved in any letter case (the engine stores it as id2)', () => {
    for (const colId of ['id', 'ID', 'Id']) {
      expect(issues(column({ colId }))).toEqual([
        expect.stringMatching(/cannot be "id" in any letter case.*"id2"/)
      ])
    }
    expect(issues(column({ colId: 'Ident' }))).toEqual([])
  })

  test('colId "manualSort" is reserved: Grist keeps the row order under it', () => {
    const reserved = [expect.stringMatching(/cannot be "manualSort".*"manualSort2".*row order/)]
    expect(issues(column({ colId: 'manualSort' }))).toEqual(reserved)
    expect(issues([{ op: 'add_table', tableId: 'T', columns: [{ colId: 'manualsort' }] }])).toEqual(
      reserved
    )
    expect(
      issues([{ op: 'rename_column', tableId: 'T', colId: 'A', newColId: 'manualSort' }])
    ).toEqual(reserved)
    // As a record key it stays open: writing it is how rows are reordered.
    expect(
      issues([
        { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { manualSort: 5 } }] }
      ])
    ).toEqual([])
  })

  test('the BASE type must be a Grist column type; zone and target suffixes pass', () => {
    expect(issues(column({ colId: 'X', type: 'Bogus' }))).toEqual([
      expect.stringMatching(/Unknown column type/)
    ])
    expect(
      issues([{ op: 'modify_column', tableId: 'T', colId: 'X', changes: { type: 'Integer' } }])
    ).toEqual([expect.stringMatching(/Unknown column type/)])
    for (const type of ['DateTime:UTC', 'Ref:People', 'RefList:People', 'Attachments', 'Any']) {
      expect(issues(column({ colId: 'X', type }))).toEqual([])
    }
  })
})

describe('a Ref target must exist at the op that types the column', () => {
  const MISSING =
    /references table "\w+", which does not exist at this point in the spec\. Create it with an earlier add_table op/

  test('every typed column is checked, not only one with visibleCol', () => {
    const refused = compiler(SCHEMA)
    expect(
      refused({ op: 'add_column', tableId: 'T', column: { colId: 'X', type: 'Ref:Nope' } })
    ).toThrow(MISSING)
    expect(
      refused({
        op: 'add_table',
        tableId: 'Orders',
        columns: [{ colId: 'C', type: 'RefList:Nope' }]
      })
    ).toThrow(MISSING)
    expect(
      refused({ op: 'modify_column', tableId: 'T', colId: 'Name', changes: { type: 'Ref:Nope' } })
    ).toThrow(MISSING)
    expect(
      refused({ op: 'add_column', tableId: 'T', column: { colId: 'X', type: 'Ref' } })
    ).toThrow(/type "Ref" names no referenced table\. Write it as Ref:TableId/)
  })

  test('a Ref to a table the spec creates LATER is refused; both tables first, then add_column', () => {
    const later: Operation[] = [
      {
        op: 'add_table',
        tableId: 'Orders',
        columns: [{ colId: 'Customer', type: 'Ref:Customers' }]
      },
      { op: 'add_table', tableId: 'Customers', columns: [{ colId: 'Name', type: 'Text' }] }
    ]
    expect(() => compileOps(later, docSchema({}))).toThrow(
      /^operation 0 \(add_table\):.*"Customers", which does not exist.*add both tables first/
    )
    const mutual: Operation[] = [
      { op: 'add_table', tableId: 'Orders', columns: [{ colId: 'Qty', type: 'Int' }] },
      { op: 'add_table', tableId: 'Customers', columns: [{ colId: 'Name', type: 'Text' }] },
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Customer', type: 'Ref:Customers' }
      },
      {
        op: 'add_column',
        tableId: 'Customers',
        column: { colId: 'Orders', type: 'RefList:Orders' }
      }
    ]
    expect(() => compileOps(mutual, docSchema({}))).not.toThrow()
  })

  test('a change that does not set the type leaves a stored reference alone', () => {
    const broken = docSchema({ T: { Owner: 'Ref:Gone' } })
    const op: Operation = {
      op: 'modify_column',
      tableId: 'T',
      colId: 'Owner',
      changes: { label: 'Who' }
    }
    expect(only([op], broken)[0]).toBe('ModifyColumn')
  })
})

describe('label, untyped add_column, trigger formula', () => {
  test('a label change keeps the column id: untieColIdFromLabel rides with it', () => {
    expect(
      only([{ op: 'modify_column', tableId: 'T', colId: 'Name', changes: { label: 'Full Name' } }])
    ).toEqual(['ModifyColumn', 'T', 'Name', { label: 'Full Name', untieColIdFromLabel: true }])
    // On add the colId is sent explicitly, so a label there needs no untie.
    expect(
      only([{ op: 'add_column', tableId: 'T', column: { colId: 'Nick', label: 'Nick Name' } }])
    ).toEqual(['AddColumn', 'T', 'Nick', { label: 'Nick Name', type: 'Text' }])
  })

  test('add_column with no type is Text, as add_table makes it', () => {
    const op: Operation = { op: 'add_column', tableId: 'T', column: { colId: 'Code' } }
    expect(only([op])).toEqual(['AddColumn', 'T', 'Code', { type: 'Text' }])
  })

  test('a formula on a trigger-formula column keeps it a data column, in emit and projection', () => {
    const deals = docSchema({
      Deals: {
        Stamp: { type: 'Text', isFormula: false, formula: '"auto"' },
        Plain: { type: 'Text', isFormula: false, formula: '' }
      }
    })
    const retrigger: Operation = {
      op: 'modify_column',
      tableId: 'Deals',
      colId: 'Stamp',
      changes: { formula: '"auto2"' }
    }
    expect(only([retrigger], deals)).toEqual([
      'ModifyColumn',
      'Deals',
      'Stamp',
      { formula: '"auto2"', isFormula: false }
    ])
    // Still a data column, so a later write into it in the same spec is accepted.
    const write: Operation = { op: 'add_records', tableId: 'Deals', records: [{ Stamp: 'x' }] }
    expect(() => compileOps([retrigger, write], deals)).not.toThrow()
    // A data column with no formula still becomes a formula column (the DSL's promise).
    const toFormula: Operation = {
      op: 'modify_column',
      tableId: 'Deals',
      colId: 'Plain',
      changes: { formula: '1' }
    }
    expect(only([toFormula], deals)).toEqual([
      'ModifyColumn',
      'Deals',
      'Plain',
      { formula: '1', isFormula: true }
    ])
  })
})

test('an added column is projected from what AddTable stores', () => {
  const calc: Operation = {
    op: 'add_table',
    tableId: 'Calc',
    columns: [
      { colId: 'Amount', type: 'Numeric' },
      { colId: 'Double', formula: '$Amount * 2' },
      { colId: 'Stamp', formula: 'NOW()', isFormula: false }
    ]
  }
  const add = (fields: RecordFields) =>
    compiler(docSchema({}))(calc, { op: 'add_records', tableId: 'Calc', records: [fields] })
  expect(add({ Amount: 'x' })).toThrow(/has type Numeric/)
  expect(add({ Double: 1 })).toThrow(/formula column/)
  expect(add({ Amount: 1, Stamp: 'x' })).not.toThrow()
})
