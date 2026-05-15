# ============================================================================
# usercode.py emitted for a doc WITH a summary table.
# Source: ~/grist-research/grist-core/sandbox/grist/test_summary.py:222-247
# Exercised via: engine.fetch_table_schema() which calls
#                gencode.get_user_text() — the SAME thing fetchPythonCode RPC
#                serves to clients.
#
# DEMONSTRATES:
#   - Summary tables are NOT emitted as separate top-level classes in the
#     user-facing text; they appear as a nested `class _Summary:` block on
#     the source table.
#   - `group` column is a `RefList:<source>` — typed as ReferenceList.
#   - Aggregation formulas (`count`, `amount`) are emitted with their
#     `@grist.formulaType(grist.Int())` / `Numeric()` annotation so the
#     return type is unambiguous.
#   - Formula body uses `rec.group.amount` — implicit broadcasting over
#     the RefList that produces an iterable for SUM().
#   - This is the EXACT user-facing schema, the same code engine.py routes
#     through `fetch_table_schema()` (= `gencode.get_user_text()`).
# ============================================================================

import grist
from functions import *       # global uppercase functions
import datetime, math, re     # modules commonly needed in formulas


@grist.UserTable
class Address:
  city = grist.Text()
  state = grist.Text()
  amount = grist.Numeric()

  class _Summary:

    @grist.formulaType(grist.ReferenceList('Address'))
    def group(rec, table):
      return table.getSummarySourceGroup(rec)

    @grist.formulaType(grist.Int())
    def count(rec, table):
      return len(rec.group)

    @grist.formulaType(grist.Numeric())
    def amount(rec, table):
      return SUM(rec.group.amount)
