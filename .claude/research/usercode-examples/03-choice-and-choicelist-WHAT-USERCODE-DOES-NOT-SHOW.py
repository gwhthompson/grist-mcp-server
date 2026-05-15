# ============================================================================
# CRITICAL GAP: Choice and ChoiceList columns in usercode.py vs formula_prompt.
# Source schema: ~/grist-research/grist-core/sandbox/grist/test_formula_prompt.py:86-104
# Schema fixture exact bytes:
#   [10, "choice",     "Choice",     False, "", "", '{"choices": ["a", "b", "c"]}'],
#   [11, "choicelist", "ChoiceList", False, "", "", '{"choices": ["x", "y", "z"]}'],
#
# DEMONSTRATES:
#   - The widgetOptions JSON (last column) is where choice VALUES live.
#   - usercode.py loses this information — gencode.py only sees the type
#     string "Choice"/"ChoiceList" and emits a bare `grist.Choice()` /
#     `grist.ChoiceList()` (technically Choice subclasses Text, so it would
#     more typically render as grist.Text()).
#   - formula_prompt.column_type() (formula_prompt.py:25-28 + choices() at
#     :46-51) is the function that READS widgetOptions and emits
#     `Literal['a', 'b', 'c']` / `tuple[Literal['x','y','z'], ...]`.
#   - This is the SAME information our schema-synth.ts already extracts.
# ============================================================================

# --- WHAT usercode.py CONTAINS (lossy) ---------------------------------------
# Schemas with Choice columns would render approximately as:

import grist
from functions import *
import datetime, math, re


@grist.UserTable
class Table2:
  text = grist.Text()
  numeric = grist.Numeric()
  int = grist.Int()
  bool = grist.Bool()
  date = grist.Date()
  datetime = grist.DateTime()
  attachments = grist.Attachments()
  ref = grist.Reference('Table2')
  reflist = grist.ReferenceList('Table2')
  choice = grist.Text()          # <-- NOTE: no choice values surfaced!
  choicelist = grist.ChoiceList()  # <-- same problem

  def ref_formula(rec, table):
    return rec.ref or None

  def numeric_formula(rec, table):
    return 1 / rec.numeric


# --- WHAT formula_prompt.class_schema PRODUCES (rich, PEP-484) ---------------
# Same doc, same columns, but emitted via formula_prompt.py:
# (exact output, test_formula_prompt.py:132-150)
"""
class Table2:
    text: str
    numeric: float
    int: int
    bool: bool
    date: datetime.date
    datetime: datetime.datetime
    attachments: Any
    ref: Table2
    reflist: list[Table2]
    choice: Literal['a', 'b', 'c']
    choicelist: tuple[Literal['x', 'y', 'z'], ...]
    ref_formula: Optional[Table2]
    numeric_formula: float
"""
# Pros: types are precise, Literal[...] makes valid values explicit,
#       Optional[X] surfaces nullability.
# Cons: formula bodies are GONE. Only signatures remain.
#       The function being prompted has empty body (`def new_formula(rec) -> float:`
#       — caller fills it in).
