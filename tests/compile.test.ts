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

import { describe, expect, spyOn, test } from 'bun:test'
import {
  assertRectangular,
  type ColumnInfo,
  type ColumnSpec,
  compileOps,
  type DocSchema,
  encodeFilter,
  isoToEpochSeconds,
  type Operation,
  type RecordFields,
  type TableInfo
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
  const actions = compileOps(ops, schema, 'UTC').flatMap((b) => b.actions)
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
    compileOps(ops, schema, 'UTC').flatMap((b) => b.actions)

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

  test('Int rejects 32-bit overflow and a fraction, which Grist would drop', () => {
    expect(write({ Count: 2_147_483_648 })).toThrow(/32-bit/)
    expect(write({ Count: -2_147_483_649 })).toThrow(/32-bit/)
    expect(encodeWrite({ Count: 2_147_483_647 })).toEqual({ Count: [2_147_483_647] })
    expect(encodeWrite({ Count: 3.0 })).toEqual({ Count: [3] })
    for (const Count of [3.7, -0.5])
      expect(write({ Count })).toThrow(
        `Column "Count" has type Int but received ${Count}, and Grist would drop the fraction. Fix: pass ` +
          `a whole number, or change the column to Numeric; the text "${Count}" would lose its fraction too.`
      )
    expect(encodeWrite({ Age: 3.7 })).toEqual({ Age: [3.7] })
  })

  test('Bool accepts true, false, 0, 1 and the words Grist reads, rejects the rest', () => {
    for (const value of ['true', 'false', 'yes', 'no', '1', '0', '', 'TRUE', 0, 1, false]) {
      expect(encodeWrite({ Done: value })).toEqual({ Done: [value] })
    }
    expect(encodeWrite({ Done: true })).toEqual({ Done: [true] })
    for (const Done of [5, -1, 0.5, ' Yes ', 'on', 'banana'])
      expect(write({ Done })).toThrow(
        `Column "Done" has type Bool but received ${JSON.stringify(Done)}. Grist reads only ` +
          'true/false/yes/no/1/0 for Bool (text in any case, with no spaces around it).'
      )
  })

  test('Date and DateTime reject a boolean and a number outside the years 0000 to 9999', () => {
    for (const type of ['Date', 'DateTime:Europe/London']) {
      const add = (Due: number | boolean) =>
        compiler(docSchema({ T: { Due: type } }))({
          op: 'add_records',
          tableId: 'T',
          records: [{ Due }]
        })
      for (const seconds of [-62167219200, 0, 1769817600.5, 253402300799])
        expect(add(seconds)()[0]?.[3]).toEqual({ Due: [seconds] })
      for (const value of [1769817600000, -62167219201, 253402300800, true, false])
        expect(add(value)).toThrow(
          `but received ${value}. The only number it holds is epoch seconds (not milliseconds) in the ` +
            'years 0000 to 9999. Fix: pass ISO text, like "2026-01-31" or "2026-01-31T09:30:00Z", epoch ' +
            'seconds, or null for an empty cell.'
        )
    }
  })

  test('Ref rejects display strings and numbers that are not row ids; row ids and empty values pass', () => {
    expect(write({ Owner: 2 ** 31 })).toThrow(
      'Column "Owner" is a reference (Ref:People) but received 2147483648. A Grist reference stores the ' +
        'numeric row id of the target row, from 1 to 2147483647, or 0 for none. There is NO lookup by ' +
        'display value on write, and Grist reads true as row 1 and can store anything else as hidden ' +
        'AltText. Fix: pass the target\'s numeric row id. grist_query with tableId:"People" and ' +
        'where:{<shownColumn>: 2147483648} returns each row that holds it, with its id.'
    )
    for (const Owner of ['Alice', '1', 1.5, -1, -(2 ** 31) - 1, 2 ** 40, 1e300, true, false])
      expect(write({ Owner })).toThrow(/Column "Owner" is a reference/)
    for (const Owner of [0, 7, 2 ** 31 - 1, '', null])
      expect(encodeWrite({ Owner })).toEqual({ Owner: [Owner] })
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

  test('RefList and Attachments reject every list Grist does not keep as a list', () => {
    expect(write({ Watchers: [0, 1] })).toThrow(
      'Column "Watchers" is a reference list (RefList:People) but received [0,1]. A reference list ' +
        'stores an array of numeric row ids, each from 1 to 2147483647. There is NO lookup by display ' +
        'value on write, and Grist reads true as row 1 and refuses a list that holds anything else or ' +
        'turns it into text, in some cases only once the document is reopened. Fix: pass an array of ' +
        'numeric row ids (e.g. [1, 2]), or [] for an empty cell.'
    )
    const refused = [
      [0],
      [1, 0],
      [''],
      [1, ''],
      [-1],
      [1, 1.5],
      [1, 2 ** 31],
      -1,
      1.5,
      2 ** 31,
      true,
      false
    ]
    const kept = [[], [1], [2, 1], [1, 1], [99], [2 ** 31 - 1], 1, 0, '', null]
    for (const colId of ['Watchers', 'Files']) {
      const refusal = new RegExp(`Column "${colId}" is a reference list`)
      for (const value of refused) expect(write({ [colId]: value })).toThrow(refusal)
      for (const value of kept) expect(write({ [colId]: value })).not.toThrow()
    }
  })

  test('ChoiceList rejects a number or boolean on its own, and takes a number in a list as its text', () => {
    expect(write({ Tags: 5 })).toThrow(
      'Column "Tags" has type ChoiceList but received 5. A ChoiceList stores a list of texts, and Grist ' +
        'would store this as hidden AltText. Fix: pass an array of texts, ["5"], or [] for an empty cell.'
    )
    for (const Tags of [1.5, -5, 2 ** 31, 1e300, true])
      expect(write({ Tags })).toThrow(/Column "Tags" has type ChoiceList/)
    for (const Tags of [0, false])
      expect(write({ Tags })).toThrow(
        `Column "Tags" has type ChoiceList but received ${Tags}. A ChoiceList stores a list of texts, and Grist ` +
          `would store this as an empty cell. Fix: pass an array of texts, ["${Tags}"], or [] for an empty cell.`
      )
    for (const Tags of ['VIP', '', '[]', null])
      expect(encodeWrite({ Tags })).toEqual({ Tags: [Tags] })
    expect(encodeWrite({ Tags: ['VIP', 5, 2 ** 31, 0.00001] })).toEqual({
      Tags: [['L', 'VIP', '5', '2147483648', '0.00001']]
    })
  })

  test('a list column is refused as an upsert key, but for a ChoiceList key that finds its empty cells', () => {
    const upsertOn = (key: RecordFields) =>
      compiler(SCHEMA)({
        op: 'upsert_records',
        tableId: 'T',
        records: [{ require: { Name: 'a', ...key }, fields: { Watchers: [1], Tags: ['x'] } }]
      })
    const refusal = (received: string, orNull = '') =>
      `${received} in "require", but it stores a list, and Grist cannot match an upsert on a list. Fix: ` +
      `put another column in "require"${orNull}, or find the rows with grist_query and write to them ` +
      'with update_records by row id.'
    expect(upsertOn({ Watchers: [1, 2] })).toThrow(
      refusal('Column "Watchers" (RefList:People) received [1,2]')
    )
    expect(upsertOn({ Tags: ['VIP'] })).toThrow(
      refusal('Column "Tags" (ChoiceList) received ["VIP"]', ' (or null here, for empty cells)')
    )
    for (const colId of ['Watchers', 'Files'])
      for (const value of [[], [0, 1], 1, 0, '', 'Alice', null, true])
        expect(upsertOn({ [colId]: value })).toThrow(/Grist cannot match an upsert on a list/)
    for (const Tags of [[], 'VIP', '["VIP"]', '5', 5, 1.5, true, false, 0])
      expect(upsertOn({ Tags })).toThrow(/Grist cannot match an upsert on a list/)
    for (const Tags of [null, '', ' ', '[]']) expect(upsertOn({ Tags })).not.toThrow()
    expect(upsertOn({})).not.toThrow()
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
    expect(() => compileOps(ops, SCHEMA, 'UTC')).toThrow(/^operation 1 \(add_records\):/)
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
        'which needs full read access to the document: SELECT T.id FROM "T" T WHERE (SELECT ' +
        "max(atom = ?) AND (min(type = 'text') OR min(type = 'integer')) FROM json_each(CASE WHEN " +
        'json_valid(T."Watchers") AND T."Watchers" LIKE \'[%\' OR substr(T."Watchers", 6, 6) = ' +
        'x\'75010000004C\' THEN T."Watchers" END)).'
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
      SCHEMA,
      'UTC'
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
      SCHEMA,
      'UTC'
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
        SCHEMA,
        'UTC'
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
      'AddVisibleColumn',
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
    expect(() =>
      compileOps([{ op: 'add_table', tableId: 'X', columns: [] }], SCHEMA, 'UTC')
    ).toThrow(/needs at least one column/)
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
    ).toEqual(['AddVisibleColumn', 'T', 'Notes', { type: 'Text' }])
    expect(
      only([
        {
          op: 'add_column',
          tableId: 'T',
          column: { colId: 'Lead', type: 'Ref:People', visibleCol: 'Email' }
        }
      ])
    ).toEqual(['AddVisibleColumn', 'T', 'Lead', { type: 'Ref:People' }])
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
      only([{ op: 'modify_column', tableId: 'T', colId: 'Age', changes: { label: 'Years' } }])
    ).toEqual(['ModifyColumn', 'T', 'Age', { label: 'Years', untieColIdFromLabel: true }])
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
        SCHEMA,
        'UTC'
      )
    ).toThrow(/use a rename_column op/)
  })

  test('visibleCol must pair with a reference type', () => {
    const bad = (column: { colId: string; type?: string; visibleCol?: string }) => () =>
      compileOps([{ op: 'add_column', tableId: 'T', column }], SCHEMA, 'UTC')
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
        SCHEMA,
        'UTC'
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
    expect(compileOps(ops, SCHEMA, 'UTC')).toEqual([])
  })

  test('a data op against an unknown table names the tables it does know', () => {
    expect(() =>
      compileOps([{ op: 'add_records', tableId: 'Nope', records: [{ Name: 'a' }] }], SCHEMA, 'UTC')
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
    const batches = compileOps(ops, SCHEMA, 'UTC')

    expect(batches.map((b) => b.kind)).toEqual(['schema', 'data', 'schema'])
    expect(batches.map((b) => b.actions.map((a) => a[0]))).toEqual([
      ['AddTable'],
      ['BulkAddRecord', 'BulkAddOrUpdateRecord'],
      ['AddVisibleColumn']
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
    const batches = compileOps(ops, SCHEMA, 'UTC')
    expect(batches).toHaveLength(1)
    const batch = batches[0] as (typeof batches)[number]
    expect(batch.opIndexes).toHaveLength(batch.actions.length)
    // op 1 grouped into two actions, so its index appears twice.
    expect(batch.opIndexes).toEqual([0, 1, 1])
  })

  test('with a recomputing trigger column anywhere in the document, every record action has a call of its own, and a conversion has one in any document', () => {
    const By: ColumnInfo = { type: 'Text', isFormula: false, formula: '"auto"' }
    const modify = (colId: string, changes: object): Operation => ({
      op: 'modify_column',
      tableId: 'T',
      colId,
      changes
    })
    const calls = (recomputes: boolean) =>
      compileOps(
        [
          { op: 'add_records', tableId: 'T', records: [{ K: 'a' }, { N: 1 }] },
          { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { K: 'b' } }] },
          { op: 'upsert_records', tableId: 'T', records: [{ require: { K: 'a' }, fields: {} }] },
          { op: 'remove_records', tableId: 'T', rowIds: [1] },
          modify('K', { label: 'Key' }),
          { op: 'add_column', tableId: 'T', column: { colId: 'New', type: 'Text' } },
          modify('K', { type: 'Any' }),
          modify('N', { type: 'Text', widgetOptions: { alignment: 'right' } }),
          modify('N', { isFormula: true, formula: '1' }),
          modify('Day', { type: 'DateTime:UTC' })
        ],
        docSchema({
          T: { K: 'Text', N: 'Int', Day: 'Date' },
          Other: { By: { ...By, recomputes } }
        }),
        'UTC'
      ).map((b) => b.actions.map(([name], i) => [name, b.endsCall[i]]))
    const alone = (names: string[], ends: boolean) => names.map((name) => [name, ends])
    const together = (names: string[]) => alone(names, false)
    const data = [
      'BulkAddRecord',
      'BulkAddRecord',
      'BulkUpdateRecord',
      'BulkAddOrUpdateRecord',
      'BulkRemoveRecord'
    ]
    const conversion = [...together(['ModifyColumn']), ...alone(['ConvertFromColumn'], true)]
    const encodedAgain = [
      ...together(['ModifyColumn', 'ConvertFromColumn']),
      ...alone(['ApplyDocActions'], true)
    ]
    for (const ends of [true, false])
      expect(calls(ends)).toEqual([
        alone(data, ends),
        together(['ModifyColumn', 'AddVisibleColumn', 'ModifyColumn']),
        [...encodedAgain, ...together(['ModifyColumn'])],
        together(['ModifyColumn']),
        conversion
      ])
  })

  test('an action that adds rows to a table with a trigger formula ends its call', () => {
    const trigger = (isFormula: boolean) =>
      docSchema({
        T: { K: 'Text', Made: { type: 'DateTime:UTC', isFormula, formula: 'NOW()' } },
        Plain: { K: 'Text' }
      })
    const add = (tableId: string): Operation => ({
      op: 'add_records',
      tableId,
      records: [{ K: 'a' }]
    })
    const ops: Operation[] = [
      add('T'),
      add('Plain'),
      { op: 'upsert_records', tableId: 'T', records: [{ require: { K: 'a' }, fields: {} }] },
      { op: 'update_records', tableId: 'T', updates: [{ id: 1, fields: { K: 'b' } }] }
    ]
    const ends = (isFormula: boolean) =>
      compileOps(ops, trigger(isFormula), 'UTC').map(({ endsCall }) => endsCall)
    expect(ends(false)).toEqual([[true, false, true, false]])
    expect(ends(true)).toEqual([[false, false, false, false]])
  })

  test('writes to an on-demand table share a call, up to a second add or a row removed twice, and no other write joins it', () => {
    const recomputes = { type: 'Int', isFormula: false, formula: '1', recomputes: true }
    const [T] = docSchema({ T: { K: 'Text', Made: recomputes } }).values()
    const schema = new Map([
      ['Big', { ...(T as TableInfo), onDemand: true }],
      ['T', T as TableInfo]
    ])
    const add = (tableId: string): Operation => ({
      op: 'add_records',
      tableId,
      records: [{ K: 'a' }]
    })
    const remove: Operation = { op: 'remove_records', tableId: 'Big', rowIds: [1] }
    expect(
      compileOps(
        [add('Big'), remove, add('Big'), remove, remove, add('T'), add('Big')],
        schema,
        'UTC'
      ).map((b) => [b.opIndexes, b.endsCall])
    ).toEqual([
      [
        [0, 1, 2, 3, 4],
        [false, true, false, true, false]
      ],
      [[5], [true]],
      [[6], [false]]
    ])
  })

  test('a removal has a batch of its own where an undo would run a trigger formula over the rows', () => {
    const Price: ColumnInfo = { type: 'Numeric', isFormula: false, formula: '$Product.Price' }
    const batches = (runsOnNewRows: boolean) =>
      compileOps(
        [
          { op: 'add_records', tableId: 'T', records: [{ K: 'a' }] },
          { op: 'remove_records', tableId: 'T', rowIds: [1] },
          { op: 'delete_where', tableId: 'T', matchedRowIds: [2] },
          { op: 'add_records', tableId: 'T', records: [{ K: 'b' }] }
        ],
        docSchema({ T: { K: 'Text', Price: { ...Price, runsOnNewRows } } }),
        'UTC'
      ).map((b) => b.opIndexes)
    expect(batches(true)).toEqual([[0], [1], [2], [3]])
    expect(batches(false)).toEqual([[0, 1, 2, 3]])
  })

  test('a batch ends with the op that leaves Grist to type a column, and says so', () => {
    const batches = (Empty: ColumnInfo, first: Operation) =>
      compileOps(
        [first, { op: 'add_records', tableId: 'T', records: [{ Empty: 'x' }] }],
        docSchema({ T: { K: 'Text', Empty } }),
        'UTC'
      ).map((b) => [b.opIndexes, b.rereadsSchema])
    const write: Operation = { op: 'add_records', tableId: 'T', records: [{ Empty: '1001' }] }
    const untyped = { type: 'Any', isFormula: true, formula: '' }
    expect(batches(untyped, write)).toEqual([
      [[0], true],
      [[1], undefined]
    ])
    expect(batches({ ...untyped, type: 'Text' }, write)).toEqual([[[0, 1], undefined]])
    expect(batches({ type: 'Any', isFormula: false }, write)).toEqual([[[0, 1], undefined]])
    const toData: Operation = {
      op: 'modify_column',
      tableId: 'T',
      colId: 'Empty',
      changes: { isFormula: false }
    }
    expect(batches({ ...untyped, formula: '$K' }, toData)).toEqual([
      [[0], true],
      [[1], undefined]
    ])
  })

  test('remove_records sends a repeated row id once', () => {
    expect(only([{ op: 'remove_records', tableId: 'T', rowIds: [2, 1, 2] }])).toEqual([
      'BulkRemoveRecord',
      'T',
      [2, 1]
    ])
  })

  test('adding to a summary table is refused, naming the table to write to', () => {
    const add = compiler(
      docSchema(
        { Sales: { Cat: 'Text' }, Sales_summary_Cat: { Cat: 'Text' } },
        { Sales_summary_Cat: 'Sales' }
      )
    )
    const refusal =
      'Table "Sales_summary_Cat" is a summary of table "Sales": Grist makes its rows from the rows of ' +
      '"Sales", and drops one added to it without an error. Fix: write the record to "Sales", and the ' +
      'summary follows.'
    expect(
      add({ op: 'add_records', tableId: 'Sales_summary_Cat', records: [{ Cat: 'x' }] })
    ).toThrow(refusal)
    expect(
      add({
        op: 'upsert_records',
        tableId: 'Sales_summary_Cat',
        records: [{ require: { Cat: 'x' }, fields: {} }]
      })
    ).toThrow(refusal)
  })

  test('an upsert into an on-demand table is refused, because Grist does not look at its rows', () => {
    const [T] = docSchema({ T: { K: 'Text' } }).values()
    const upsert = compiler(new Map([['T', { ...(T as TableInfo), onDemand: true }]]))
    expect(
      upsert({ op: 'upsert_records', tableId: 'T', records: [{ require: { K: 'a' }, fields: {} }] })
    ).toThrow('Table "T" is an on-demand table, and Grist does not look at its rows for a match')
  })

  test('consecutive same-kind ops merge into one apply', () => {
    const ops: Operation[] = [
      { op: 'add_table', tableId: 'A', columns: [{ colId: 'Name', type: 'Text' }] },
      { op: 'add_table', tableId: 'B', columns: [{ colId: 'Name', type: 'Text' }] },
      { op: 'add_column', tableId: 'A', column: { colId: 'Age', type: 'Numeric' } }
    ]
    const batches = compileOps(ops, SCHEMA, 'UTC')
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
    const batches = compileOps(ops, docSchema({}), 'UTC')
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
    expect(() => compileOps(ops, docSchema({}), 'UTC')).toThrow(/no digits and is not a number/)
  })

  test('a column added mid-spec is visible to later ops', () => {
    const added: Operation[] = [
      { op: 'add_column', tableId: 'People', column: { colId: 'Age', type: 'Numeric' } },
      { op: 'add_records', tableId: 'People', records: [{ Age: 3 }] }
    ]
    expect(compileOps(added, SCHEMA, 'UTC')[1]?.actions[0]).toEqual([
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
      schema,
      'UTC'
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
        SCHEMA,
        'UTC'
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
        SCHEMA,
        'UTC'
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
      SCHEMA,
      'UTC'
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
      SCHEMA,
      'UTC'
    ).flatMap((b) => b.actions)
    expect(actions).toHaveLength(2)
  })
})

describe('widgetOptions value guards — Grist stores the string opaquely, so a typo is silent', () => {
  const col = (widgetOptions: Record<string, unknown>) => () =>
    compileOps(
      [{ op: 'add_column', tableId: 'T', column: { colId: 'W', type: 'Text', widgetOptions } }],
      SCHEMA,
      'UTC'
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
        SCHEMA,
        'UTC'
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
        widgetOptions:
          '{"numMode":"percent","widget":"Spinner","rulesOptions":[{"fillColor":"#FFE7B1"}]}'
      },
      Paid: {
        type: 'Ref:People',
        visibleCol: 7,
        widgetOptions: '{"alignment":"right","rulesOptions":[{"fillColor":"#FFE7B1"}]}'
      }
    },
    People: {
      Name: 'Text',
      Email: 'Text',
      Pay: {
        type: 'Numeric',
        colRef: 7,
        widgetOptions: '{"numMode":"currency","rulesOptions":[{"fillColor":"#B1FFE2"}]}'
      }
    }
  })
  const modify = (colId: string, changes: Record<string, unknown>) => {
    const [batch] = compileOps(
      [{ op: 'modify_column', tableId: 'T', colId, changes }],
      stored,
      'UTC'
    )
    const info = batch?.actions.at(-1)?.[3] as {
      widgetOptions?: string
      type?: string
      description?: string
    }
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

  test('a change of type merges too, as in Grist’s interface', () => {
    const currency = { numMode: 'currency', currency: 'GBP', decimals: 2 }
    for (const type of ['Numeric', 'Int', 'Text', 'Date'])
      expect(modify('Amount', { type, widgetOptions: { decimals: 0 } }).options).toEqual({
        ...currency,
        decimals: 0
      })
    expect(
      modify('Status', { type: 'ChoiceList', widgetOptions: { alignment: 'right' } }).options
    ).toEqual({
      choices: ['New', 'Paid'],
      choiceOptions: { Paid: { fillColor: '#B1FFE2' } },
      alignment: 'right'
    })
  })

  test('a change of type drops the widget in a Bool, and a reference takes on the options of the column it shows', () => {
    const rulesOptions = [{ fillColor: '#FFE7B1' }]
    expect(modify('Score', { type: 'Bool' }).options).toEqual({ numMode: 'percent', rulesOptions })
    expect(modify('Score', { type: 'Bool', widgetOptions: { widget: 'Switch' } }).options).toEqual({
      numMode: 'percent',
      widget: 'Switch',
      rulesOptions
    })
    expect(modify('Paid', { type: 'Numeric' }).options).toEqual({
      alignment: 'right',
      numMode: 'currency',
      rulesOptions
    })
  })

  test('rulesOptions is refused, because it must match the rules', () => {
    expect(() => modify('Score', { widgetOptions: { rulesOptions: [] } })).toThrow(
      /^operation 0 \(modify_column\): Column "Score": rulesOptions is not a widgetOptions key you can set, .*in the top-level "rules"/
    )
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
      stored,
      'UTC'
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
    expect(() => compileOps([table('People')], SCHEMA, 'UTC')).toThrow(
      /Table "People" already exists.*would store it as "People2".*still target the existing "People".*undoToken.*rename_table/
    )
  })

  test('the collision is case-insensitive, as the engine’s is, and names the existing id', () => {
    expect(() => compileOps([table('PEOPLE')], SCHEMA, 'UTC')).toThrow(
      /already exists in this document \(as "People" — ids collide case-insensitively\)/
    )
  })

  test('a table created earlier in the SAME spec is taken too, and the error names the op', () => {
    expect(() => compileOps([table('Tasks'), table('Tasks')], docSchema({}), 'UTC')).toThrow(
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
    expect(() => compileOps(ops, docSchema({}), 'UTC')).toThrow(
      /names column "name" twice \(as "Name" — ids collide case-insensitively\)/
    )
  })

  test('add_column of an existing column is refused, with the retry hint', () => {
    const add = (colId: string) => () =>
      compileOps(
        [{ op: 'add_column', tableId: 'T', column: { colId, type: 'Text' } }],
        SCHEMA,
        'UTC'
      )
    expect(add('Age')).toThrow(
      /Column "Age" already exists in table "T".*would store it as "Age2".*undoToken.*modify_column/
    )
    expect(add('AGE')).toThrow(/\(as "Age" — ids collide case-insensitively\)/)
  })

  test('rename_table onto an existing table is refused (the engine would store it as People2)', () => {
    const rename = (newTableId: string) => () =>
      compileOps([{ op: 'rename_table', tableId: 'T', newTableId }], SCHEMA, 'UTC')
    expect(rename('People')).toThrow(
      /^operation 0 \(rename_table\): Table "People" already exists in this document\. rename_table would store it as "People2".*still target the existing "People".*different newTableId/
    )
    expect(rename('PEOPLE')).toThrow(/\(as "People" — ids collide case-insensitively\)/)
    // A table may be renamed to another casing of its own id: only OTHER ids are taken.
    expect(rename('t')).not.toThrow()
  })

  test('rename_column onto an existing column is refused the same way', () => {
    const rename = (newColId: string) => () =>
      compileOps([{ op: 'rename_column', tableId: 'T', colId: 'Name', newColId }], SCHEMA, 'UTC')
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

describe('isoToEpochSeconds against arithmetic that uses no Date', () => {
  let seed = 20260201
  const below = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * limit)
  }
  const pick = <T>(choices: readonly T[]) => choices[below(choices.length)] as T
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')

  const daysBefore = (year: number) =>
    365 * year + Math.ceil(year / 4) - Math.ceil(year / 100) + Math.ceil(year / 400)
  const dayNumber = (year: number, month: number, day: number) => {
    const february = daysBefore(year + 1) - daysBefore(year) - 337
    const lengths = [31, february, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    if (day < 1 || day > (lengths[month - 1] ?? 0)) return null
    const before = lengths.slice(0, month - 1).reduce((total, length) => total + length, 0)
    return daysBefore(year) - daysBefore(1970) + before + day - 1
  }

  const date = () => {
    const year = pick([below(120), below(10_000), 1900 + below(200)])
    const [month, day] = [below(14), below(33)]
    return {
      year,
      text: `${pad(year, 4)}-${pad(month)}-${pad(day)}`,
      days: dayNumber(year, month, day)
    }
  }
  const time = (digits: number) => {
    const [hour, minute, second, part] = [below(26), below(62), below(62), below(10 ** digits)]
    const units = (hour * 3600 + minute * 60 + second) * 10 ** digits + part
    const real = minute < 60 && second < 60 && units <= 86400 * 10 ** digits
    const fraction = digits ? `.${pad(part, digits)}` : ''
    return {
      text: `${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}`,
      units: real ? units : null
    }
  }
  const offset = () => {
    const [sign, hours, minutes] = [pick([1, -1]), below(26), pick([0, below(62)])]
    const tail = minutes === 0 ? '' : `${pick(['', ':'])}${pad(minutes)}`
    const real = hours < 24 && minutes < 60
    return pick([
      { text: '', seconds: 0 },
      { text: pick(['Z', 'z']), seconds: 0 },
      {
        text: `${sign < 0 ? '-' : '+'}${pad(hours)}${tail}`,
        seconds: real ? sign * (hours * 3600 + minutes * 60) : null
      }
    ])
  }

  test('every form in every century is the moment its digits name, or null when they name none', () => {
    const wrong: unknown[] = []
    for (let n = 0; n < 20_000; n++) {
      const day = date()
      // A double holds microseconds only near today.
      const digits = pick(day.year >= 1900 && day.year < 2100 ? [0, 3, 6] : [0, 3])
      const [clock, zone] = [time(digits), offset()]
      const text = `${day.text}${pick(['T', 't', ' '])}${clock.text}${zone.text}`
      const expected =
        day.days === null || clock.units === null || zone.seconds === null
          ? null
          : ((day.days * 86400 - zone.seconds) * 10 ** digits + clock.units) / 10 ** digits
      const read = isoToEpochSeconds(text)
      if (read !== expected) wrong.push({ text, read, expected })
    }
    expect(wrong).toEqual([])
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

  test('isoToEpochSeconds: the one conversion the write and every filter lane share', () => {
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
    // Date.parse alone cuts to the millisecond and reads no hour-only offset, which Postgres prints.
    expect(isoToEpochSeconds('2026-01-31T09:00:00.1234Z')).toBe(1769850000.1234)
    expect(isoToEpochSeconds('2026-01-31T09:00:00.123456789Z')).toBe(1769850000.123456)
    expect(isoToEpochSeconds('1960-02-01T09:30:00.000001Z')).toBe(-312906599.999999)
    expect(isoToEpochSeconds('2026-01-31 09:00:00+00')).toBe(1769850000)
    expect(isoToEpochSeconds('2026-01-31T09:00-05')).toBe(1769868000)
    expect(isoToEpochSeconds('2026-01-31T09:00:00.5+0530')).toBe(1769830200.5)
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

  test('isoToEpochSeconds reads a space as it reads "T", in the first centuries too', () => {
    const YEAR_1 = -62135596800
    for (const separator of ['T', ' ']) {
      const at = (time: string) => isoToEpochSeconds(time.replace('_', separator))
      expect(at('0001-01-01_00:00:00+00')).toBe(YEAR_1)
      expect(at('0022-04-16_08:42Z')).toBe(-61463805480)
      expect(at('9999-12-31_23:59:59.997Z')).toBe(253402300799.997)
      for (const unreal of ['2026-02-01_07:05+24:00', '2026-02-01_07:05-99', '0001-13-01_09:00'])
        expect(at(unreal)).toBeNull()
    }
    expect(isoToEpochSeconds('0001-01-01')).toBe(YEAR_1)
    expect(isoToEpochSeconds('0001-13-01')).toBeNull()
    expect(isoToEpochSeconds('0004-18-10')).toBeNull()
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
        'that exists, with Z or an offset, like "2026-01-31T09:00:00Z" (a filter does not apply ' +
        "the column's zone), by epoch seconds, or by null for empty cells."
    )
  })
})

describe('an ISO date is written in a form no dateFormat can misread', () => {
  const JAN_31 = 1769817600
  const DATES = docSchema({
    T: { Day: 'Date', Bare: 'DateTime', Utc: 'DateTime:UTC', Local: 'DateTime:Europe/Paris' }
  })
  const COLUMNS = ['Day', 'Bare', 'Utc', 'Local']
  const sent = (value: unknown, schema = DATES, columns = COLUMNS) => {
    const record = Object.fromEntries(columns.map((colId) => [colId, value]))
    const action = only([{ op: 'add_records', tableId: 'T', records: [record] }], schema)
    return Object.values(action[3] as Record<string, unknown[]>).map(([cell]) => cell)
  }

  test.each([
    ['2026-01-31T09:30Z', JAN_31 + 34200],
    ['2026-01-31t09:30:15z', JAN_31 + 34215],
    ['2026-01-31T23:59:59-05:00', JAN_31 + 86399 + 18000],
    ['2026-01-31 00:00:00+0530', JAN_31 - 19800],
    ['2026-01-31 09:30:00+05', JAN_31 + 34200 - 18000],
    ['2026-01-31T09:30:00.123456Z', JAN_31 + 34200.123456],
    ['2026-01-31 09:30:00.123456Z', JAN_31 + 34200.123456]
  ])('%s is its moment in a DateTime and its own day in a Date', (value, moment) => {
    expect(sent(value)).toEqual([JAN_31, moment, moment, moment])
  })

  test.each([
    ['2026-01-31', JAN_31, '1769817600T00:00'],
    ['2026-01-31T09:30', JAN_31 + 34200, '1769817600T09:30'],
    ['2026-01-31 09:30', JAN_31 + 34200, '1769817600T09:30'],
    ['2026-01-31 23:59:59', JAN_31 + 86399, '1769817600T23:59:59'],
    ['2026-01-31T24:00', JAN_31 + 86400, '1769817600T24:00']
  ])('%s, with no zone, is UTC in a column that is UTC or names no zone, and Grist applies any other', (value, utc, digits) => {
    expect(sent(value)).toEqual([JAN_31, utc, utc, digits])
  })

  test('a Date whose type carries a zone is a Date', () => {
    const suffixed = docSchema({ T: { Day: 'Date:UTC' } })
    expect(sent('2026-01-31', suffixed, ['Day'])).toEqual([JAN_31])
    expect(sent('2026-01-31T09:30', suffixed, ['Day'])).toEqual([JAN_31])
  })

  test('for a zoned column a fraction goes as given, and a day Grist does not read as 9 or 10 digits by the name of its month', () => {
    const local = (value: string) => sent(value, DATES, ['Local'])
    for (const value of ['2026-01-31T09:30:00.25', '1970-01-01', '1973-03-03 09:30'])
      expect(local(value)).toEqual([value])
    expect(local('1973-03-02T09:30')).toEqual(['March 2 1973 09:30'])
    expect(local('1973-03-04T09:30')).toEqual(['100051200T09:30'])
    expect(local('2286-11-20')).toEqual(['9999936000T00:00'])
    expect(local('2286-11-21')).toEqual(['November 21 2286 00:00'])
    expect(local('0099-02-01 23:59:59')).toEqual(['February 1 0099 23:59:59'])

    const utc = (value: string) => sent(value, DATES, ['Day', 'Bare', 'Utc'])
    expect(utc('2026-01-31 09:30:00.25')).toEqual([JAN_31, JAN_31 + 34200.25, JAN_31 + 34200.25])
    expect(utc('1970-01-01T09:30')).toEqual([0, 34200, 34200])
    expect(utc('1960-02-01')).toEqual([-312940800, -312940800, -312940800])
  })

  test('what is not an ISO date, and an ISO date in a column of another type, goes as given', () => {
    const others = [
      '01/02/2026',
      '2026-1-31',
      '2026-2-30',
      '2026-01-31T09',
      ' 2026-01-31',
      'soon',
      ''
    ]
    for (const value of [...others, 1769851800.5, 0, null])
      expect(sent(value)).toEqual(Array(4).fill(value))
    const texts = docSchema({ T: { Name: 'Text', Pick: 'Choice', Note: 'Any', Age: 'Numeric' } })
    expect(sent('2026-01-31', texts, ['Name', 'Pick', 'Note', 'Age'])).toEqual(
      Array(4).fill('2026-01-31')
    )
  })

  test('an ISO date, time or offset that does not exist is refused, in a write and in an upsert key', () => {
    const unreal = [
      '2026-02-29',
      '2026-02-30T09:30',
      '2026-13-01',
      '2026-00-10',
      '2026-02-01T25:00',
      '2026-02-01 24:01',
      '0001-13-01',
      '0001-13-01 09:30',
      '2026-02-01 07:05+24:00',
      '2026-02-01T09:30+05:60',
      '2026-02-01T09:60Z',
      '2026-02-01 09:30:60',
      '2026-02-01T09:30+25:00'
    ]
    for (const value of unreal)
      for (const colId of COLUMNS) {
        const refusal = `received the string "${value}", which is written as an ISO date but names a day`
        expect(() => sent(value, DATES, [colId])).toThrow(refusal)
        const records = [{ require: { [colId]: value }, fields: {} }]
        expect(() => compiler(DATES)({ op: 'upsert_records', tableId: 'T', records })()).toThrow(
          refusal
        )
      }
    expect(() => sent('2026-02-29', DATES, ['Day'])).toThrow(
      'Column "Day" has type Date but received the string "2026-02-29", which is written as an ISO ' +
        'date but names a day, time or offset that does not exist. Grist would empty the cell, or ' +
        'store hidden AltText or another date. Fix: pass a real one, like "2026-01-31" or ' +
        '"2026-01-31T09:30:00Z".'
    )
    expect(sent('2026-02-29', docSchema({ T: { Name: 'Text' } }), ['Name'])).toEqual(['2026-02-29'])
  })

  test('two upsert keys that are one date apply in order, as a repeated key does', () => {
    const actions = (...keys: RecordFields[]) =>
      compiler(DATES)({
        op: 'upsert_records',
        tableId: 'T',
        records: keys.map((require) => ({ require, fields: {} }))
      })().length
    expect(actions({ Day: '2026-01-31' }, { Day: '2026-01-31T10:00' })).toBe(2)
    expect(actions({ Day: '2026-01-31' }, { Day: JAN_31 })).toBe(2)
    expect(actions({ Local: '2026-01-31T09:30Z' }, { Local: '2026-01-31T10:30+01:00' })).toBe(2)
    expect(actions({ Day: '2026-01-31' }, { Day: '2026-02-01' })).toBe(1)
  })
})

describe('a DateTime column with no zone in the spec', () => {
  const EXISTING = docSchema({
    T: { Bare: 'DateTime', Utc: 'DateTime:UTC', Name: 'Text', Pick: 'Choice' }
  })
  const inParis = (...ops: Operation[]) =>
    compileOps(ops, EXISTING, 'Europe/Paris').flatMap(({ actions }) => actions)
  const retype = (colId: string, type: string): Operation => ({
    op: 'modify_column',
    tableId: 'T',
    colId,
    changes: { type }
  })
  const BARE = ['DateTime', 'DateTime:']

  test.each(
    BARE
  )('%s is created, or retyped, in the zone of the document; a named zone stays as given', (type) => {
    const [table, column, , bare, , , named] = inParis(
      {
        op: 'add_table',
        tableId: 'New',
        columns: [
          { colId: 'At', type },
          { colId: 'Tokyo', type: 'DateTime:Asia/Tokyo' }
        ]
      },
      { op: 'add_column', tableId: 'T', column: { colId: 'At', type } },
      retype('Name', type),
      retype('Pick', 'DateTime:Asia/Tokyo')
    )
    expect(table?.[2]).toMatchObject([
      { id: 'At', type: 'DateTime:Europe/Paris' },
      { id: 'Tokyo', type: 'DateTime:Asia/Tokyo' }
    ])
    expect(column?.[3]).toEqual({ type: 'DateTime:Europe/Paris' })
    expect(bare?.[4]).toBe('DateTime:Europe/Paris')
    expect(named?.[4]).toBe('DateTime:Asia/Tokyo')
  })

  test.each(
    BARE
  )('%s keeps the type of a column that is a DateTime already, as in Grist’s interface', (type) => {
    const types = inParis(retype('Utc', type), retype('Bare', type)).map(([, , , c]) => c)
    expect(types).toEqual([{ type: 'DateTime:UTC' }, { type: 'DateTime' }])
  })

  test('is written in that zone by the later operations of the spec', () => {
    const action = inParis(
      { op: 'add_column', tableId: 'T', column: { colId: 'At', type: 'DateTime' } },
      retype('Name', 'DateTime'),
      {
        op: 'add_records',
        tableId: 'T',
        records: [{ At: '2026-01-31T09:30', Name: '2026-01-31T09:30', Bare: '2026-01-31T09:30' }]
      }
    ).at(-1)
    const digits = '1769817600T09:30'
    expect(action?.[3]).toEqual({ At: [digits], Name: [digits], Bare: [1769817600 + 34200] })
  })
})

describe('a data column whose type changes has its values converted by Grist', () => {
  const dateFormat = '{"dateFormat":"DD/MM/YYYY"}'
  const STORED = docSchema({
    T: {
      Day: { type: 'Date', widgetOptions: dateFormat },
      Local: 'DateTime:Asia/Tokyo',
      Bare: 'DateTime',
      EmptyZone: 'DateTime:',
      Computed: { type: 'Date', isFormula: true, formula: '$Day' },
      Stamp: { type: 'DateTime:UTC', isFormula: false, formula: 'NOW()', recomputes: true },
      Other: 'Text',
      Tags: 'ChoiceList',
      Who: { type: 'Ref:People', visibleCol: 7 }
    },
    People: { Name: { type: 'Text', colRef: 7 }, Age: { type: 'Int', colRef: 8 } },
    Cities: { Name: { type: 'Text', colRef: 9 } }
  })
  const modify = (colId: string, changes: Partial<ColumnSpec>) =>
    compileOps(
      [{ op: 'modify_column', tableId: 'T', colId, changes }],
      STORED,
      'Europe/Paris'
    ).flatMap(({ actions }) => actions)

  test.each([
    ['Day', 'DateTime', 'Date', 'DateTime:Europe/Paris', dateFormat],
    ['Day', 'DateTime:Asia/Kolkata', 'Date', 'DateTime:Asia/Kolkata', dateFormat],
    ['Local', 'Date', 'DateTime:Asia/Tokyo', 'Date', ''],
    ['Bare', 'Date', 'DateTime:UTC', 'Date', ''],
    ['EmptyZone', 'Date', 'DateTime:UTC', 'Date', ''],
    ['Stamp', 'Date', 'DateTime:UTC', 'Date', ''],
    ['Day', 'Text', 'Date', 'Text', dateFormat],
    ['Tags', 'Text', undefined, 'Text', ''],
    ['Other', 'Ref:Cities', undefined, 'Ref:Cities', '']
  ])('%s to %s', (colId, type, from, to, options) => {
    const expected: UserAction[] = [
      ['ModifyColumn', 'T', colId, from ? { type: from } : {}],
      ['ConvertFromColumn', 'T', colId, colId, to, options, 0]
    ]
    const pair = ['Any', to].map((step) => ['ModifyColumn', 'T', colId, { type: step }])
    if (!to.startsWith('Date')) expected.push(['ApplyDocActions', pair])
    expect(modify(colId, { type })).toEqual(expected)
  })

  test('a conversion is encoded again in its own call', () => {
    const columns: Record<string, string | ColumnInfo> = {
      Word: 'Text',
      Who: 'Ref:People',
      Whole: 'Int',
      Spelt: { type: 'Text', isFormula: true, formula: 'str($Whole)' },
      Counted: { type: 'Int', isFormula: true, formula: '$Whole' }
    }
    const grouped = Object.fromEntries(
      Object.entries(columns).map(([colId, column]) => [
        colId,
        { type: typeof column === 'string' ? column : column.type, isFormula: false }
      ])
    )
    const schema: DocSchema = new Map([
      ...docSchema(
        {
          Alone: columns,
          T: columns,
          ByAll: grouped,
          ByWord: {
            Word: { type: 'Text', isFormula: false },
            Whole: { type: 'Int', isFormula: true, formula: 'SUM($group.Whole)' }
          },
          People: {}
        },
        { ByAll: 'T', ByWord: 'T' }
      ),
      ['Big', { columns: new Map([['Word', { type: 'Text' }]]), onDemand: true }]
    ])
    const batches = (tableId: string, colId: string, type: string) =>
      compileOps([{ op: 'modify_column', tableId, colId, changes: { type } }], schema, 'UTC')
    const again = (tableId: string, colId: string, type: string) =>
      batches(tableId, colId, type).flatMap(({ actions }) =>
        actions.flatMap(([name, steps]) => (name === 'ApplyDocActions' ? [steps] : []))
      )
    const pair = (tableId: string, colId: string, type: string, through = 'Any') =>
      [through, type].map((step) => ['ModifyColumn', tableId, colId, { type: step }])

    expect(batches('Alone', 'Word', 'Int')).toMatchObject([
      {
        actions: [
          ['ModifyColumn', 'Alone', 'Word', {}],
          ['ConvertFromColumn', 'Alone', 'Word', 'Word', 'Int', '', 0],
          ['ApplyDocActions', pair('Alone', 'Word', 'Int')]
        ],
        endsCall: [false, false, true]
      }
    ])
    for (const [type, through] of [
      ['Bool', 'Int'],
      ['Numeric', 'Int'],
      ['Date', 'DateTime'],
      ['DateTime:UTC', 'Date']
    ] as const)
      expect(again('Alone', 'Word', type)).toEqual([pair('Alone', 'Word', type, through)])
    expect(again('T', 'Word', 'ChoiceList')).toEqual([
      [
        ...pair('T', 'Word', 'ChoiceList'),
        ...pair('ByAll', 'Word', 'Choice'),
        ...pair('ByWord', 'Word', 'Choice')
      ]
    ])
    expect(again('T', 'Whole', 'Text')).toEqual([
      [...pair('T', 'Whole', 'Text'), ...pair('ByAll', 'Whole', 'Text')]
    ])
    expect(again('T', 'Who', 'RefList:People')).toEqual([
      [...pair('T', 'Who', 'RefList:People'), ...pair('ByAll', 'Who', 'Ref:People')]
    ])
    expect(batches('T', 'Spelt', 'Int')).toMatchObject([
      {
        actions: [
          ['ModifyColumn', 'T', 'Spelt', { type: 'Int' }],
          ['ApplyDocActions', pair('ByAll', 'Spelt', 'Int')]
        ],
        endsCall: [false, true]
      }
    ])
    for (const [tableId, colId, type] of [
      ['Alone', 'Spelt', 'Int'],
      ['T', 'Whole', 'Numeric'],
      ['T', 'Whole', 'Ref:People'],
      ['T', 'Counted', 'Numeric'],
      ['T', 'Word', 'Any'],
      ['Big', 'Word', 'Int']
    ] as const)
      expect([tableId, colId, again(tableId, colId, type)]).toEqual([tableId, colId, []])
  })

  test('matched on the column a reference is to show, or shows already, and otherwise on row ids', () => {
    const matched = (colId: string, changes: Partial<ColumnSpec>) =>
      modify(colId, changes).find(([name]) => name === 'ConvertFromColumn')?.[6]
    expect(matched('Other', { type: 'Ref:People', visibleCol: 'Age' })).toBe(8)
    expect(matched('Who', { type: 'Ref:Cities', visibleCol: 'Name' })).toBe(9)
    expect(matched('Who', { type: 'RefList:People' })).toBe(7)
    expect(matched('Who', { type: 'Ref:Cities' })).toBe(0)
    expect(matched('Who', { type: 'Text' })).toBe(0)
  })

  test('in a batch of its own, so its cells can be read after the earlier operations and before it', () => {
    const relabel: Operation = {
      op: 'modify_column',
      tableId: 'T',
      colId: 'Other',
      changes: { label: 'Next' }
    }
    const convert = (colId: string): Operation => ({
      op: 'modify_column',
      tableId: 'T',
      colId,
      changes: { type: 'DateTime' }
    })
    const converted = ['ModifyColumn', 'ConvertFromColumn']
    const ops = [
      relabel,
      convert('Day'),
      { ...convert('Local'), changes: { type: 'Date' } },
      relabel
    ]
    expect(
      compileOps(ops, STORED, 'UTC').map(({ actions }) => actions.map(([name]) => name))
    ).toEqual([['ModifyColumn'], converted, converted, ['ModifyColumn']])
  })

  test('also when the column was added and given its first value earlier in the spec', () => {
    const add: Operation = {
      op: 'add_column',
      tableId: 'T',
      column: { colId: 'New', type: 'Date' }
    }
    const retype: Operation = {
      op: 'modify_column',
      tableId: 'T',
      colId: 'New',
      changes: { type: 'DateTime' }
    }
    const last = (...ops: Operation[]) => compileOps(ops, STORED, 'UTC').at(-1)?.actions.at(-1)?.[0]
    const New = '2026-07-04'
    expect(last(add, { op: 'add_records', tableId: 'T', records: [{ New }] }, retype)).toBe(
      'ConvertFromColumn'
    )
    const twoWrites: RecordFields[] = [{ New }, { New, Other: 'x' }]
    expect(last(add, { op: 'add_records', tableId: 'T', records: twoWrites }, retype)).toBe(
      'ConvertFromColumn'
    )
    expect(last(add, retype)).toBe('ModifyColumn')
  })

  test('and any change to a column the schema does not show is refused', () => {
    for (const changes of [
      { type: 'DateTime' },
      { type: 'Text' },
      { label: 'Next' },
      { formula: '1' },
      { widgetOptions: { alignment: 'right' } }
    ])
      expect(() => modify('Hidden', changes)).toThrow(
        /^operation 0 \(modify_column\): Column "T\.Hidden" does not exist \(check the id\), or access rules hide it from this API key's user, .*have a user who can read the column make the change\.$/
      )
  })

  test('to the options the column ends with, which are stored last, also when it stops being a formula', () => {
    const widgetOptions = '{"dateFormat":"YYYY-DD-MM"}'
    expect(
      modify('Day', { type: 'DateTime', label: 'Due', widgetOptions: { dateFormat: 'YYYY-DD-MM' } })
    ).toEqual([
      ['ModifyColumn', 'T', 'Day', { type: 'Date', label: 'Due', untieColIdFromLabel: true }],
      ['ConvertFromColumn', 'T', 'Day', 'Day', 'DateTime:Europe/Paris', widgetOptions, 0],
      ['ModifyColumn', 'T', 'Day', { widgetOptions }]
    ])
    expect(modify('Computed', { type: 'DateTime', isFormula: false })).toEqual([
      ['ModifyColumn', 'T', 'Computed', { type: 'Date', isFormula: false }],
      ['ConvertFromColumn', 'T', 'Computed', 'Computed', 'DateTime:Europe/Paris', '', 0]
    ])
  })

  test('a formula column, a change to Any, or one that keeps the type or the table, is one action', () => {
    expect(modify('Computed', { type: 'DateTime' })).toHaveLength(1)
    expect(modify('Day', { type: 'DateTime', isFormula: true, formula: 'NOW()' })).toHaveLength(1)
    expect(modify('Local', { type: 'DateTime:UTC' })).toHaveLength(1)
    expect(modify('Day', { type: 'Any' })).toHaveLength(1)
    expect(modify('Who', { type: 'Ref:People' })).toHaveLength(1)
    expect(modify('Day', { label: 'Due' })).toHaveLength(1)
  })

  test('and a later operation of the spec writes to the type it ends with', () => {
    const actions = compileOps(
      [
        { op: 'modify_column', tableId: 'T', colId: 'Day', changes: { type: 'DateTime' } },
        { op: 'add_records', tableId: 'T', records: [{ Day: '2026-01-31' }] }
      ],
      STORED,
      'Europe/Paris'
    ).flatMap((batch) => batch.actions)
    expect(actions.at(-1)?.[3]).toEqual({ Day: ['1769817600T00:00'] })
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
    for (const op of ops) expect(() => compileOps([op], deals, 'UTC')).toThrow(REFUSED)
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
        deals,
        'UTC'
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
        deals,
        'UTC'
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
    expect(() => compileOps([create, write], docSchema({}), 'UTC')).toThrow(
      /operation 1 \(add_records\): Column "Calc.Double" is a formula column \(= \$Amount \* 2\)/
    )
    const added: Operation = {
      op: 'add_column',
      tableId: 'T',
      column: { colId: 'Upper', formula: '$Name.upper()' }
    }
    expect(() =>
      compileOps(
        [added, { op: 'add_records', tableId: 'T', records: [{ Upper: 'X' }] }],
        SCHEMA,
        'UTC'
      )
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
    expect(() => compileOps([toData, write], deals, 'UTC')).not.toThrow()

    const toFormula: Operation = {
      op: 'modify_column',
      tableId: 'Deals',
      colId: 'Amount',
      changes: { formula: '$Total / 2' }
    }
    expect(() =>
      compileOps(
        [toFormula, { op: 'add_records', tableId: 'Deals', records: [{ Amount: 1 }] }],
        deals,
        'UTC'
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
      compileOps([{ op: 'add_records', tableId: 'T', records: [{ Naem: 'x' }] }], schema, 'UTC')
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
        schema,
        'UTC'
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

  test('a Grist metadata table is refused with where to read it and how to change what it holds', () => {
    expect(issues([{ op: 'add_records', tableId: '_grist_ACLRules', records: [{}] }])).toEqual([
      "Table IDs that start with _grist_ are Grist's own metadata tables, which hold the document's " +
        'structure and access rules, and this server does not write to them by name. Fix: read one with ' +
        'grist_query, e.g. sql:"SELECT * FROM _grist_ACLRules" with an owner\'s API key; change tables, ' +
        "columns and pages with their own operations, and access rules in Grist's interface."
    ])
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

  test('a time zone must be one Grist knows, in its exact spelling, and only DateTime and references take a suffix', () => {
    const refusal = (type: string) => issues(column({ colId: 'X', type }))[0]
    for (const zone of [
      'GMT',
      'Etc/UTC',
      'US/Eastern',
      'Asia/Calcutta',
      'Asia/Kolkata',
      'Europe/Kiev'
    ])
      expect(refusal(`DateTime:${zone}`)).toBeUndefined()
    expect(refusal('DateTime:europe/london')).toMatch(
      /does not know in that spelling\. Fix: write it as "DateTime:Europe\/London"\.$/
    )
    expect(refusal('DateTime:Europe/Kyiv')).toMatch(/write it as "DateTime:Europe\/Kiev"\.$/)
    const unknown =
      /names a time zone that Grist, or this server, does not know in that spelling\. Fix: use an IANA zone name in its exact spelling/
    for (const zone of ['Europe/Lodnon', '+05:00', 'America/Ciudad_Juarez', 'US/Pacific-New'])
      expect(refusal(`DateTime:${zone}`)).toMatch(unknown)
    // Older versions of Bun know these.
    const { DateTimeFormat } = Intl
    const older = spyOn(Intl, 'DateTimeFormat').mockImplementation(((_locale, options) => ({
      resolvedOptions: () => ({ ...new DateTimeFormat().resolvedOptions(), ...options })
    })) as typeof DateTimeFormat)
    for (const zone of ['PST', 'BST', 'IST', 'SystemV/PST8'])
      expect(refusal(`DateTime:${zone}`)).toMatch(unknown)
    expect(refusal('DateTime:EST')).toBeUndefined()
    older.mockRestore()
    for (const type of ['Text:x', 'Int:5', 'Attachments:foo', 'Date:UTC'])
      expect(refusal(type)).toMatch(/takes nothing after its name\. Fix: write it as "\w+"\.$/)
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
    expect(() => compileOps(later, docSchema({}), 'UTC')).toThrow(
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
    expect(() => compileOps(mutual, docSchema({}), 'UTC')).not.toThrow()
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
    ).toEqual(['AddVisibleColumn', 'T', 'Nick', { label: 'Nick Name', type: 'Text' }])
  })

  test('add_column with no type is Text, as add_table makes it', () => {
    const op: Operation = { op: 'add_column', tableId: 'T', column: { colId: 'Code' } }
    expect(only([op])).toEqual(['AddVisibleColumn', 'T', 'Code', { type: 'Text' }])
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
    expect(() => compileOps([retrigger, write], deals, 'UTC')).not.toThrow()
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
