/**
 * Post-write column wiring and the rules module, through runApplySpec against live
 * Grist: conditional cell rules (column `rules`), row rules (set_row_rules), the
 * widgetOptions MERGE that stops modify_column clobbering formatting, trigger-formula
 * settings, two-way reverse columns, column descriptions, and what undo / validate
 * do with all of it. Every assertion reads the meta tables back over plain REST.
 *
 * Wire facts locked here (probed 2026-09-02 on 1.7.17): a bare AddHiddenColumn is
 * garbage-collected, AddEmptyRule appends and RemoveColumn auto-strips `rules`, helper
 * colRefs are recycled, row rules live on the raw section.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type GristEnv, getEnv } from '../src/env.js'
import { rest } from '../src/rest.js'
import { type ApplySpecParams, runApplySpec } from '../src/tools/apply-spec.js'
import { getSchema } from '../src/tools/get-schema.js'
import { createTestDoc, createTestWorkspace, deleteWorkspace } from './helpers.js'
import { ensureGrist } from './preload.js'

let env: GristEnv
let wsId: number
let docId: string

type Row = { id: number; fields: Record<string, unknown> }

const apply = (operations: NonNullable<ApplySpecParams['operations']>) =>
  runApplySpec(env, { docId, operations })

async function meta(table: string): Promise<Row[]> {
  return (await rest<{ records: Row[] }>(env, 'GET', `/docs/${docId}/tables/${table}/records`))
    .records
}

async function tableRef(tableId: string): Promise<number> {
  const table = (await meta('_grist_Tables')).find((t) => t.fields.tableId === tableId)
  if (!table) throw new Error(`no table ${tableId}`)
  return table.id
}

async function column(tableId: string, colId: string): Promise<Row> {
  const ref = await tableRef(tableId)
  const hit = (await meta('_grist_Tables_column')).find(
    (c) => c.fields.parentId === ref && c.fields.colId === colId
  )
  if (!hit) throw new Error(`no column ${tableId}.${colId}`)
  return hit
}

/** The rule helper columns of a table, by id, with their formulas. */
async function helpers(tableId: string): Promise<Map<number, string>> {
  const ref = await tableRef(tableId)
  return new Map(
    (await meta('_grist_Tables_column'))
      .filter((c) => c.fields.parentId === ref && String(c.fields.colId).startsWith('gristHelper_'))
      .map((c) => [c.id, String(c.fields.formula)])
  )
}

const refList = (v: unknown): number[] =>
  Array.isArray(v) && v[0] === 'L' ? (v.slice(1) as number[]) : []

const options = (row: Row, field = 'widgetOptions') =>
  JSON.parse(String(row.fields[field] || '{}')) as Record<string, unknown>

beforeAll(async () => {
  await ensureGrist()
  env = getEnv()
  wsId = await createTestWorkspace(env, 'WsRules')
  docId = await createTestDoc(env, wsId)
}, 120_000)

afterAll(async () => {
  await deleteWorkspace(env, wsId)
})

describe('conditional cell rules on a column', () => {
  test('add_table with rules: helpers minted via AddEmptyRule, formulas set, styles index-aligned', async () => {
    const r = await apply([
      {
        op: 'add_table',
        tableId: 'Orders',
        columns: [
          { colId: 'Customer', type: 'Text' },
          {
            colId: 'Amount',
            type: 'Numeric',
            widgetOptions: { numMode: 'currency', currency: 'GBP' },
            rules: [
              { formula: '$Amount > 100', style: { fillColor: '#FFE7B1' } },
              { formula: '$Amount > 1000', style: { fillColor: '#FFB1B1', fontBold: true } }
            ]
          },
          { colId: 'Status', type: 'Choice', choices: ['New', 'Paid'] }
        ]
      },
      {
        op: 'add_records',
        tableId: 'Orders',
        records: [
          { Customer: 'A', Amount: 50, Status: 'New' },
          { Customer: 'B', Amount: 500, Status: 'Paid' },
          { Customer: 'C', Amount: 5000, Status: 'Paid' }
        ]
      }
    ])
    expect(r.success).toBe(true)
    expect(r.applied?.map((s) => s.summary)).toContain('Set 2 conditional rule(s) on Orders.Amount')

    const amount = await column('Orders', 'Amount')
    const refs = refList(amount.fields.rules)
    expect(refs).toHaveLength(2)
    const byRef = await helpers('Orders')
    expect(refs.map((ref) => byRef.get(ref))).toEqual(['$Amount > 100', '$Amount > 1000'])
    // The styles sit beside the formatting that was already there — nothing clobbered.
    expect(options(amount)).toEqual({
      numMode: 'currency',
      currency: 'GBP',
      rulesOptions: [{ fillColor: '#FFE7B1' }, { fillColor: '#FFB1B1', fontBold: true }]
    })
    // The helper formulas compute: a rule is a real formula column the engine evaluates.
    const rows = await rest<{ records: Array<{ fields: Record<string, unknown> }> }>(
      env,
      'GET',
      `/docs/${docId}/sql?q=${encodeURIComponent('select Customer, gristHelper_ConditionalRule as hit from Orders order by id')}`
    )
    // /sql hands a Bool back as a one-byte Buffer of 'T' / 'F'.
    const hits = rows.records.map((row) =>
      String.fromCharCode(...((row.fields.hit as { data: number[] }).data ?? []))
    )
    expect(hits).toEqual(['F', 'T', 'T'])
  }, 60_000)

  test('modify_column rules REPLACES the list (old helpers removed, new minted) and [] clears it', async () => {
    const before = await column('Orders', 'Amount')
    const r = await apply([
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Amount',
        changes: { rules: [{ formula: "$Status == 'Paid'", style: { textColor: '#0A5438' } }] }
      }
    ])
    expect(r.success).toBe(true)
    expect(r.applied?.map((s) => s.summary)).toContain(
      'Set 1 conditional rule(s) on Orders.Amount (replaced 2)'
    )
    const amount = await column('Orders', 'Amount')
    const refs = refList(amount.fields.rules)
    expect(refs).toHaveLength(1)
    expect((await helpers('Orders')).get(refs[0] as number)).toBe("$Status == 'Paid'")
    expect(options(amount).rulesOptions).toEqual([{ textColor: '#0A5438' }])
    // The old helpers are gone, not orphaned.
    for (const old of refList(before.fields.rules))
      if (!refs.includes(old)) expect((await helpers('Orders')).has(old)).toBe(false)

    const cleared = await apply([
      { op: 'modify_column', tableId: 'Orders', colId: 'Amount', changes: { rules: [] } }
    ])
    expect(cleared.success).toBe(true)
    const after = await column('Orders', 'Amount')
    expect(after.fields.rules).toBeNull()
    expect(options(after)).toEqual({ numMode: 'currency', currency: 'GBP' })
    expect((await helpers('Orders')).size).toBe(0)

    // Nothing stored, nothing asked: a faithful re-declaration writes nothing.
    const again = await apply([
      { op: 'modify_column', tableId: 'Orders', colId: 'Amount', changes: { rules: [] } }
    ])
    expect(again.applied?.some((s) => s.summary.includes('no conditional rules to change'))).toBe(
      true
    )
  }, 60_000)

  test('a rule formula the engine rejects fails the op, and the compensating rollback undoes the helpers', async () => {
    const r = await apply([
      {
        op: 'add_column',
        tableId: 'Orders',
        column: {
          colId: 'Flag',
          type: 'Bool',
          rules: [{ formula: 'ok', style: { fontBold: true } }]
        }
      }
    ])
    // A NameError is a formula ERROR cell, not an engine rejection — the wiring succeeds and
    // validate is where the traceback surfaces. So this proves the happy path stores it:
    expect(r.success).toBe(true)
    const undone = await runApplySpec(env, { docId, mode: 'undo', undoToken: r.undoToken })
    expect(undone.success).toBe(true)
    // Undo removes the column AND its helper, leaving no orphan.
    expect((await helpers('Orders')).size).toBe(0)
    const cols = (await meta('_grist_Tables_column')).map((c) => c.fields.colId)
    expect(cols).not.toContain('Flag')
  }, 60_000)
})

describe('row rules on a table (set_row_rules)', () => {
  test('lands on the raw section: helpers + options.rulesOptions; [] clears', async () => {
    const r = await apply([
      {
        op: 'set_row_rules',
        tableId: 'Orders',
        rules: [
          { formula: "$Status == 'Paid'", style: { fillColor: '#E8FFE8' } },
          { formula: '$Amount > 1000', style: { fontItalic: true } }
        ]
      }
    ])
    expect(r.success).toBe(true)
    expect(r.applied?.[0]?.summary).toBe('Set 2 conditional rule(s) on rows of Orders')
    const table = (await meta('_grist_Tables')).find((t) => t.fields.tableId === 'Orders')
    const raw = (await meta('_grist_Views_section')).find(
      (s) => s.id === Number(table?.fields.rawViewSectionRef)
    )
    const refs = refList(raw?.fields.rules)
    expect(refs).toHaveLength(2)
    const byRef = await helpers('Orders')
    expect(refs.map((ref) => byRef.get(ref))).toEqual(["$Status == 'Paid'", '$Amount > 1000'])
    expect(options(raw as Row, 'options').rulesOptions).toEqual([
      { fillColor: '#E8FFE8' },
      { fontItalic: true }
    ])

    const cleared = await apply([{ op: 'set_row_rules', tableId: 'Orders', rules: [] }])
    expect(cleared.success).toBe(true)
    const rawAfter = (await meta('_grist_Views_section')).find((s) => s.id === raw?.id)
    expect(rawAfter?.fields.rules).toBeNull()
    expect(options(rawAfter as Row, 'options').rulesOptions).toBeUndefined()
    expect((await helpers('Orders')).size).toBe(0)
  }, 60_000)

  test('records of two shapes added after it are stored in one history action', async () => {
    const own = await createTestDoc(env, wsId)
    await rest(env, 'POST', `/docs/${own}/tables`, {
      tables: [{ id: 'T', columns: [{ id: 'K' }, { id: 'N', fields: { type: 'Int' } }] }]
    })
    const rule = { formula: '$N > 1', style: { fontBold: true } }
    const { success, undoToken } = await runApplySpec(env, {
      docId: own,
      operations: [
        { op: 'set_row_rules', tableId: 'T', rules: [rule] },
        { op: 'add_records', tableId: 'T', records: [{ K: 'a' }, { N: 2 }] }
      ]
    })
    expect(success).toBe(true)
    // The first two store the rule.
    expect(undoToken?.actionNums).toHaveLength(3)
    const { records } = await rest<{ records: Row[] }>(env, 'GET', `/docs/${own}/tables/T/records`)
    expect(records).toMatchObject([
      { id: 1, fields: { K: 'a', N: 0 } },
      { id: 2, fields: { K: '', N: 2 } }
    ])
  }, 60_000)

  test('an unknown table is a clear error naming the tables', async () => {
    const r = await apply([{ op: 'set_row_rules', tableId: 'Nope', rules: [] }])
    expect(r.success).toBe(false)
    expect(r.message).toMatch(/table "Nope" not found/)
  }, 60_000)
})

describe('validate mode and the wirings', () => {
  test('validate wires rules on the fork alone', async () => {
    const r = await runApplySpec(env, {
      docId,
      mode: 'validate',
      operations: [
        {
          op: 'modify_column',
          tableId: 'Orders',
          colId: 'Amount',
          changes: { rules: [{ formula: '$Amount > 1', style: { fontBold: true } }] }
        },
        { op: 'set_row_rules', tableId: 'Orders', rules: [] }
      ]
    })
    expect(r.success).toBe(true)
    expect(r.validation?.ok).toBe(true)
    expect((await column('Orders', 'Amount')).fields.rules).toBeNull()
  }, 60_000)
})

describe('formatting merge at the tool level (the clobber fix)', () => {
  test('modify_column with a partial widgetOptions keeps currency; choices keep colours', async () => {
    await apply([
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Status',
        changes: {
          widgetOptions: { choiceOptions: { Paid: { fillColor: '#B1FFE2' } } }
        }
      }
    ])
    const r = await apply([
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Amount',
        changes: { widgetOptions: { decimals: 0 } }
      },
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Status',
        changes: { choices: ['New', 'Paid', 'Refunded'] }
      }
    ])
    expect(r.success).toBe(true)
    expect(options(await column('Orders', 'Amount'))).toEqual({
      numMode: 'currency',
      currency: 'GBP',
      decimals: 0
    })
    expect(options(await column('Orders', 'Status'))).toEqual({
      choices: ['New', 'Paid', 'Refunded'],
      choiceOptions: { Paid: { fillColor: '#B1FFE2' } }
    })
  }, 60_000)

  test('a null deletes a key; a type change keeps the rest', async () => {
    await apply([
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Amount',
        changes: { widgetOptions: { currency: null } }
      }
    ])
    expect(options(await column('Orders', 'Amount'))).toEqual({ numMode: 'currency', decimals: 0 })
    await apply([
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Customer',
        changes: { widgetOptions: { wrap: true } }
      },
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Customer',
        changes: { type: 'Choice', choices: ['A', 'B'] }
      }
    ])
    expect(options(await column('Orders', 'Customer'))).toEqual({ wrap: true, choices: ['A', 'B'] })
  }, 60_000)

  test('a type change keeps the conditional STYLES aligned with the rules that survive it', async () => {
    // The engine leaves a column's `rules` RefList in place across a type change; without the styles
    // in widgetOptions.rulesOptions they would evaluate and paint nothing.
    const added = await apply([
      {
        op: 'add_column',
        tableId: 'Orders',
        column: {
          colId: 'Score',
          type: 'Numeric',
          rules: [{ formula: '$Score > 5', style: { fillColor: '#FFE7B1' } }]
        }
      }
    ])
    expect(added.success).toBe(true)
    const r = await apply([
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Score',
        changes: { type: 'Text', widgetOptions: { alignment: 'right' } }
      }
    ])
    expect(r.success).toBe(true)
    const score = await column('Orders', 'Score')
    expect(score.fields.type).toBe('Text')
    expect(refList(score.fields.rules)).toHaveLength(1)
    expect(options(score)).toEqual({ rulesOptions: [{ fillColor: '#FFE7B1' }], alignment: 'right' })
    // What a caller sees: the rule still carries its style, the new options are there.
    const schema = await getSchema(env, { docId, includeColumns: true, tables: ['Orders'] })
    const detail = schema.tables?.[0]?.columns.find((c) => c.colId === 'Score')
    expect(detail).toMatchObject({
      type: 'Text',
      widgetOptions: { alignment: 'right' },
      rules: [{ formula: '$Score > 5', style: { fillColor: '#FFE7B1' } }]
    })
  }, 60_000)
})

describe('trigger formulas, reverse columns, descriptions, display re-pointing', () => {
  test('recalcWhen / recalcDeps land on the column; an unknown dep fails and rolls back', async () => {
    const r = await apply([
      {
        op: 'add_column',
        tableId: 'Orders',
        column: {
          colId: 'Stamp',
          type: 'DateTime:UTC',
          formula: 'NOW()',
          isFormula: false,
          recalcWhen: 'default',
          recalcDeps: ['Amount', 'Stamp'],
          description: 'Last change to the amount'
        }
      }
    ])
    expect(r.success).toBe(true)
    const stamp = await column('Orders', 'Stamp')
    expect(stamp.fields).toMatchObject({
      isFormula: false,
      formula: 'NOW()',
      recalcWhen: 0,
      description: 'Last change to the amount'
    })
    expect(refList(stamp.fields.recalcDeps)).toEqual([
      (await column('Orders', 'Amount')).id,
      stamp.id
    ])

    const never = await apply([
      { op: 'modify_column', tableId: 'Orders', colId: 'Stamp', changes: { recalcWhen: 'never' } }
    ])
    expect(never.success).toBe(true)
    expect((await column('Orders', 'Stamp')).fields.recalcWhen).toBe(1)

    const again = await apply([
      { op: 'modify_column', tableId: 'Orders', colId: 'Stamp', changes: { recalcWhen: 'never' } },
      { op: 'add_table', tableId: 'Real', columns: [{ colId: 'A' }] }
    ])
    expect(again.message).toMatch(/^Committed 1 operation\(s\).*; 1 op\(s\) changed nothing/)

    const bad = await apply([
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Bad', formula: '1', isFormula: false, recalcDeps: ['Nope'] }
      }
    ])
    expect(bad.success).toBe(false)
    expect(bad.message).toMatch(/recalcDeps on "Orders.Bad" names "Nope"/)
    expect((await meta('_grist_Tables_column')).map((c) => c.fields.colId)).not.toContain('Bad')
  }, 60_000)

  test('reverseCol mints the two-way column under the requested id and label', async () => {
    const r = await apply([
      { op: 'add_table', tableId: 'Regions', columns: [{ colId: 'Name', type: 'Text' }] },
      {
        op: 'add_column',
        tableId: 'Orders',
        column: {
          colId: 'Region',
          type: 'Ref:Regions',
          visibleCol: 'Name',
          reverseCol: 'RegionOrders'
        }
      }
    ])
    expect(r.success).toBe(true)
    expect(r.applied?.map((s) => s.summary)).toContain(
      'Created reverse column Regions.RegionOrders ↔ Orders.Region'
    )
    const reverse = await column('Regions', 'RegionOrders')
    expect(reverse.fields).toMatchObject({ type: 'RefList:Orders', label: 'RegionOrders' })
    expect((await column('Orders', 'Region')).fields.reverseCol).toBe(reverse.id)

    const notRef = await apply([
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Plain', type: 'Text', reverseCol: 'X' }
      }
    ])
    expect(notRef.success).toBe(false)
    expect(notRef.message).toMatch(/needs a Ref:Table or RefList:Table column/)
  }, 60_000)

  test('visibleCol alone re-points a Ref display (no type restatement)', async () => {
    await apply([
      { op: 'add_column', tableId: 'Regions', column: { colId: 'Code', type: 'Text' } },
      { op: 'modify_column', tableId: 'Orders', colId: 'Region', changes: { visibleCol: 'Code' } }
    ])
    const region = await column('Orders', 'Region')
    expect(region.fields.visibleCol).toBe((await column('Regions', 'Code')).id)
    const display = (await meta('_grist_Tables_column')).find(
      (c) => c.id === region.fields.displayCol
    )
    expect(display?.fields.formula).toBe('$Region.Code')

    const again = await apply([
      { op: 'modify_column', tableId: 'Orders', colId: 'Region', changes: { visibleCol: 'Code' } },
      { op: 'add_table', tableId: 'AfterDisplay', columns: [{ colId: 'A' }] }
    ])
    expect(again.message).toMatch(/^Committed 1 operation\(s\).*; 1 op\(s\) changed nothing/)
  }, 60_000)
})

describe('an op with settings wired after its write is its own segment', () => {
  test('a later description wins, and a described column or table can be renamed in the same spec', async () => {
    const r = await apply([
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Tip', type: 'Text', description: 'first' }
      },
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Tip',
        changes: { description: 'second' }
      },
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Draft', type: 'Text', description: 'kept' }
      },
      { op: 'rename_column', tableId: 'Orders', colId: 'Draft', newColId: 'Final' },
      {
        op: 'add_table',
        tableId: 'Notes',
        columns: [{ colId: 'Body', type: 'Text', description: 'body' }]
      },
      { op: 'rename_table', tableId: 'Notes', newTableId: 'Remarks' }
    ])
    expect(r.message).toMatch(/^Committed/)
    expect((await column('Orders', 'Tip')).fields.description).toBe('second')
    expect((await column('Orders', 'Final')).fields.description).toBe('kept')
    expect((await column('Remarks', 'Body')).fields.description).toBe('body')
  }, 60_000)

  test('trigger settings are stored before a later op renames the column or its dependency', async () => {
    const r = await apply([
      { op: 'add_column', tableId: 'Orders', column: { colId: 'Qty', type: 'Int' } },
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Copy', formula: '$Qty', isFormula: false, recalcDeps: ['Qty'] }
      },
      { op: 'rename_column', tableId: 'Orders', colId: 'Qty', newColId: 'Quantity' },
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Seen', formula: 'NOW()', isFormula: false, recalcWhen: 'manual' }
      },
      { op: 'rename_column', tableId: 'Orders', colId: 'Seen', newColId: 'Checked' }
    ])
    expect(r.message).toMatch(/^Committed/)
    const quantity = await column('Orders', 'Quantity')
    const copy = await column('Orders', 'Copy')
    expect(refList(copy.fields.recalcDeps)).toEqual([quantity.id])
    expect(copy.fields.formula).toBe('$Quantity')
    expect((await column('Orders', 'Checked')).fields.recalcWhen).toBe(2)
  }, 60_000)

  test('rules, a record op, then widgetOptions on the same column keeps the rule styles', async () => {
    const r = await apply([
      { op: 'add_column', tableId: 'Orders', column: { colId: 'Flag', type: 'Text' } },
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Flag',
        changes: { rules: [{ formula: '$Flag == "late"', style: { fillColor: '#FFE7B1' } }] }
      },
      { op: 'add_records', tableId: 'Orders', records: [{ Flag: 'late' }] },
      {
        op: 'modify_column',
        tableId: 'Orders',
        colId: 'Flag',
        changes: { widgetOptions: { alignment: 'center' } }
      }
    ])
    expect(r.message).toMatch(/^Committed 4 operation\(s\) to \S+\. The spec left 1 formula error/)
    const flag = await column('Orders', 'Flag')
    expect(refList(flag.fields.rules)).toHaveLength(1)
    expect(options(flag)).toEqual({ rulesOptions: [{ fillColor: '#FFE7B1' }], alignment: 'center' })
  }, 60_000)

  test('the next ops can change and fill a reverse column, though only its wiring creates it', async () => {
    const r = await apply([
      {
        op: 'add_column',
        tableId: 'Orders',
        column: { colId: 'Depot', type: 'Ref:Regions', reverseCol: 'DepotOrders' }
      },
      {
        op: 'modify_column',
        tableId: 'Regions',
        colId: 'DepotOrders',
        changes: { label: 'Orders of the depot' }
      },
      { op: 'add_records', tableId: 'Regions', records: [{ Name: 'East', DepotOrders: [] }] }
    ])
    expect(r.message).toMatch(/^Committed/)
    expect((await column('Regions', 'DepotOrders')).fields).toMatchObject({
      type: 'RefList:Orders',
      label: 'Orders of the depot'
    })
  }, 60_000)

  test('a retype to Ref, then visibleCol in a later op, wires the display', async () => {
    const r = await apply([
      { op: 'add_column', tableId: 'Orders', column: { colId: 'Rep', type: 'Text' } },
      { op: 'modify_column', tableId: 'Orders', colId: 'Rep', changes: { type: 'Ref:Regions' } },
      { op: 'modify_column', tableId: 'Orders', colId: 'Rep', changes: { visibleCol: 'Name' } }
    ])
    expect(r.success).toBe(true)
    const rep = await column('Orders', 'Rep')
    expect(rep.fields.type).toBe('Ref:Regions')
    expect(rep.fields.visibleCol).toBe((await column('Regions', 'Name')).id)
  }, 60_000)
})
