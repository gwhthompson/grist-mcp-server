# ============================================================================
# Side-by-side comparison: usercode.py vs formula_prompt.class_schema for
# the SAME hypothetical Customer doc.
#
# The test_formula_prompt.py:132-150 assertion shows this is what
# `formula_prompt.get_formula_prompt()` actually emits — verified live by
# grist-core's test suite.
#
# This file is for reading. It is the answer to "what would option C look
# like next to the verbatim option A?".
# ============================================================================

# ---------------------------------------------------------------------------
# OPTION A: usercode.py verbatim (what fetchPythonCode returns today)
# ---------------------------------------------------------------------------
"""
import grist
from functions import *
import datetime, math, re


@grist.UserTable
class Customers:
  name = grist.Text()
  email = grist.Text()
  tier = grist.Text()              # actually Choice, but type was lost
  tags = grist.ChoiceList()        # values not surfaced
  signupDate = grist.Date()
  owner = grist.Reference('Users')
  orders = grist.ReferenceList('Orders')

  def lifetimeValue(rec, table):
    return SUM(rec.orders.amount)

  def isHighValue(rec, table):
    return rec.lifetimeValue > 10000

  @grist.formulaType(grist.Reference('Users'))
  def primaryContact(rec, table):
    return Users.lookupFirst(role='primary', customer=rec)
"""

# ---------------------------------------------------------------------------
# OPTION C: formula_prompt.class_schema output (PEP-484 typed view)
# ---------------------------------------------------------------------------
"""
class Users:
    name: str
    role: Literal['primary', 'secondary', 'billing']
    email: str

class Orders:
    amount: float
    placed: datetime.date
    status: Literal['pending', 'paid', 'refunded']

class Customers:
    name: str
    email: str
    tier: Literal['free', 'pro', 'enterprise']
    tags: tuple[Literal['vip', 'churn-risk', 'beta'], ...]
    signupDate: datetime.date
    owner: Users
    orders: list[Orders]
    lifetimeValue: float
    isHighValue: bool
    primaryContact: Users
    def __len__(self):
        return len(Customers.lookupRecords())
    @staticmethod
    def lookupRecords(sort_by=None) -> list[Customers]: ...
    @staticmethod
    def lookupOne(sort_by=None) -> Customers: ...
"""

# ---------------------------------------------------------------------------
# OBSERVATIONS for the agent doing "raise priority for customers > $10K":
#
# From A alone:
#   + You can READ lifetimeValue's formula and confirm it sums orders.amount
#   + You see grist.ReferenceList('Orders') so you know how to walk
#   + But Choice values for `tier`/`tags` are HIDDEN — you can't know
#     "priority" is a valid choice or what tier names exist
#
# From C alone:
#   + Literal['free','pro','enterprise'] makes valid Choice values explicit
#   + list[Orders] is more "Python natural" than ReferenceList
#   + But you DON'T see how lifetimeValue is computed — you just know it's
#     a float. If you need to write a similar formula, you have no template.
#
# From A + C together (status quo):
#   + Best of both. The agent reads stubs for type clarity, then reads the
#     verbatim Python to learn how existing formulas address the table.
# ---------------------------------------------------------------------------
