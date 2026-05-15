# ============================================================================
# RefList + reverse refs (two-way references) in usercode.py.
# Source: gencode.py:34-51 (get_grist_type) and gencode.py:98 (decorator emission).
# Also: test_completion.py:456-458 adds reflists in the same Students/Schools fixture.
#
# DEMONSTRATES:
#   - RefList columns render as `grist.ReferenceList('TargetTable')` — the
#     target table is visible right at the column declaration. Ref columns
#     emit `grist.Reference('TargetTable')`. So Ref vs RefList IS
#     distinguished, but only by `Reference` vs `ReferenceList`, NOT by
#     `list[...]` notation (that's what formula_prompt does).
#   - For reverse refs (two-way), gencode passes `reverse_of='colId'` —
#     visible at the column site.
#   - Formula return types: when an arbitrary formula returns a Ref/RefList,
#     it gets a `@grist.formulaType(...)` decorator (see school2 in
#     example 01). For all other Any/typed formulas, the type lives ONLY
#     on the decorator — formula body has no `-> T` annotation.
# ============================================================================

import grist
from functions import *
import datetime, math, re


@grist.UserTable
class Schools:
  name = grist.Text()
  address = grist.Reference('Address')

  # Synthetic example of what a reverse-ref column emits.
  # In real docs, gencode emits this when the column was created as the
  # "back" side of a two-way relationship via setReverseColumn UserAction.
  students = grist.ReferenceList('Students', reverse_of='school')


@grist.UserTable
class Students:
  firstName = grist.Text()
  lastName = grist.Text()
  school = grist.Reference('Schools')

  # An additional reflist column (from test_completion.py:456-458).
  moreAddresses = grist.ReferenceList('Address')

  # Formula returning a reflist — note the @grist.formulaType decorator.
  @grist.formulaType(grist.ReferenceList('Schools'))
  def relatedSchools(rec, table):
    return Schools.lookupRecords(name=rec.school.name)


@grist.UserTable
class Address:
  city = grist.Text()
  state = grist.Text()
