import { describe, expect, it } from 'vitest'
import {
  type EncodedUpdate,
  type EncodedUpsertRecord,
  groupUpdateRecords,
  groupUpsertRecords
} from '../../../src/services/record-grouping.js'

/**
 * Golden tests for the keyed-write grouping ported from grist-core
 * TableOperationsImpl.upsert (src/vendor/grist-core/TableOperationsImpl.ts:73-103).
 *
 * The bar: a heterogeneous batch must split into homogeneous groups with NO fabricated
 * `null` — the exact failure verified live (a unioned action blanks Alice.Age 99→null).
 */

describe('groupUpsertRecords', () => {
  it('splits the verified hazard (same require key, different field keys) into null-free groups', () => {
    // r1 updates Name only, r2 adds Age only — the live-confirmed data-loss case.
    const records: EncodedUpsertRecord[] = [
      { require: { Email: 'a@x.com' }, fields: { Name: 'AliceUpd' } },
      { require: { Email: 'b@x.com' }, fields: { Age: 30 } }
    ]
    const groups = groupUpsertRecords(records)

    expect(groups).toHaveLength(2)
    // Deterministic order: "Email:Age" sorts before "Email:Name".
    expect(groups[0]).toEqual({
      require: { Email: ['b@x.com'] },
      fields: { Age: [30] },
      indexes: [1]
    })
    expect(groups[1]).toEqual({
      require: { Email: ['a@x.com'] },
      fields: { Name: ['AliceUpd'] },
      indexes: [0]
    })
    // The crux: no column array contains a fabricated null.
    for (const g of groups) {
      for (const col of [...Object.values(g.require), ...Object.values(g.fields)]) {
        expect(col).not.toContain(null)
      }
    }
  })

  it('coalesces same-shape records into one group, preserving order', () => {
    const records: EncodedUpsertRecord[] = [
      { require: { Email: 'a@x.com' }, fields: { Name: 'Alice', Age: 1 } },
      { require: { Email: 'b@x.com' }, fields: { Name: 'Bob', Age: 2 } }
    ]
    const groups = groupUpsertRecords(records)

    expect(groups).toHaveLength(1)
    expect(groups[0]).toEqual({
      require: { Email: ['a@x.com', 'b@x.com'] },
      fields: { Name: ['Alice', 'Bob'], Age: [1, 2] },
      indexes: [0, 1]
    })
  })

  it('treats field-key order as irrelevant (same signature regardless of insertion order)', () => {
    const records: EncodedUpsertRecord[] = [
      { require: { Email: 'a@x.com' }, fields: { Name: 'Alice', Age: 1 } },
      { require: { Email: 'b@x.com' }, fields: { Age: 2, Name: 'Bob' } }
    ]
    expect(groupUpsertRecords(records)).toHaveLength(1)
  })

  it('separates records that differ in require-key shape', () => {
    const records: EncodedUpsertRecord[] = [
      { require: { Email: 'a@x.com' }, fields: { Name: 'Alice' } },
      { require: { Id: 7 }, fields: { Name: 'Bob' } }
    ]
    expect(groupUpsertRecords(records)).toHaveLength(2)
  })

  it('returns an empty array for no records', () => {
    expect(groupUpsertRecords([])).toEqual([])
  })
})

describe('groupUpdateRecords', () => {
  it('splits heterogeneous field shapes into null-free groups, carrying rowIds', () => {
    const updates: EncodedUpdate[] = [
      { rowId: 1, fields: { Name: 'AliceUpd' } },
      { rowId: 2, fields: { Age: 30 } }
    ]
    const groups = groupUpdateRecords(updates)

    expect(groups).toHaveLength(2)
    expect(groups[0]).toEqual({ rowIds: [2], fields: { Age: [30] } })
    expect(groups[1]).toEqual({ rowIds: [1], fields: { Name: ['AliceUpd'] } })
    for (const g of groups) {
      for (const col of Object.values(g.fields)) expect(col).not.toContain(null)
    }
  })

  it('coalesces same-shape updates into one BulkUpdateRecord batch', () => {
    const updates: EncodedUpdate[] = [
      { rowId: 1, fields: { Name: 'Alice', Age: 1 } },
      { rowId: 2, fields: { Name: 'Bob', Age: 2 } }
    ]
    const groups = groupUpdateRecords(updates)

    expect(groups).toHaveLength(1)
    expect(groups[0]).toEqual({ rowIds: [1, 2], fields: { Name: ['Alice', 'Bob'], Age: [1, 2] } })
  })

  it('preserves a branded rowId type through grouping', () => {
    // R is inferred from the caller; here a nominal brand stand-in.
    type RowId = number & { readonly __brand: 'RowId' }
    const updates: EncodedUpdate<RowId>[] = [{ rowId: 5 as RowId, fields: { Name: 'X' } }]
    const groups = groupUpdateRecords(updates)
    const ids: RowId[] = groups[0]?.rowIds ?? []
    expect(ids).toEqual([5])
  })
})
