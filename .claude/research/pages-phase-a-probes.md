# Pages Phase-A wire probes — locked on gristlabs/grist:1.7.14

Live-run 2026-08-06 (scratchpad/probe-pages-v2.ts pattern; raw writes via the WS
doc lane, verified by fresh `fetchTable` meta reads). These facts drive the
`set_page` / linking / Table1 build.

## P-T1 — pristine Table1 signature
A fresh doc's Table1 is exactly: `manualSort` (ManualSortPos) + columns `A`, `B`,
`C`, each `type: "Any"`, `isFormula: true`, `formula: ""`, `label` == colId — and
**zero data rows** (`fetchTable` rowIds `[]`; the grid's visible "row 1" is the
phantom new-row). That tuple is the auto-drop guard: any deviation (renamed,
retyped, relabeled, any record) means the user touched it → never drop.

## P-L1 — link fields accept raw writes and read back verbatim
`UpdateRecord _grist_Views_section <sec> {linkSrcSectionRef: <srcSec>,
linkSrcColRef: 0, linkTargetColRef: <colRef of child's Ref column>}` is accepted
by the engine and reads back exactly as written. This is the whole linking wire
surface — same-page cursor→Ref filtering needs nothing else.

## P-P1 — parentKey is mutable on a live section
`UpdateRecord _grist_Views_section <sec> {parentKey: 'single'}` works ('record'
→ 'single' stored, and back). `set_page` can therefore change a widget's type
in place — no remove/re-add dance.

## P-P2 — raw section removal: fields cascade, layoutSpec does NOT
`BulkRemoveRecord _grist_Views_section [sec]` cascades the section's
`_grist_Views_section_field` rows (2 → 0) and leaves sibling sections intact,
**but the view's `layoutSpec` is left STALE** — it still contains the removed
leaf. Consequence: any `set_page` widget removal MUST rewrite `layoutSpec` in
the same batch; the engine will not clean it.

## P-L2 — remove_page cascade clears dangling inbound links
A section on another page whose `linkSrcSectionRef` pointed into the removed
page survives with `linkSrcSectionRef` reset to 0 by the engine's cascade.
Consequence: `remove_page` needs no manual link cleanup, and `set_page` removal
of a source section should be verified for the same behavior in tests (expected
same @override_action).
