# v6 step-0 probe results — live on gristlabs/grist:1.7.14 (Bun 1.3.13)

Run: 2026-06-10, `bun scripts/probe-v6-ws.ts` against the Docker test container.
The script is no longer in the tree. Read it with `git show 8e397ec:scripts/probe-v6-ws.ts`.
All five gates from the approved v6 plan are now LOCKED. Source citations are
grist-core @ v1.7.14 (latest release, published 2026-05-28).

## H1 (harness, found incidentally) — fresh 1.7.14 installs gate the API

A fresh install with `GRIST_BOOT_KEY` seeds `GRIST_IN_SERVICE=false` into install
prefs; `FlexServer.addSetupGate` then 503s ("Grist is not yet configured. Visit
/boot…") every non-install-admin API call — including the home server's own
internal doc-worker calls, so **workspace/doc deletion fails** even when direct
API-key calls (admin user) succeed. Fix shipped in `scripts/grist-docker.ts`:
`-e GRIST_IN_SERVICE=true` (env var beats the DB pref). The v5 vitest suite
shares this container script, so the fix covers both runners. ⚠️ Any v5
"gate-green" run on a *fresh* container after the 1.7.14 pin would have hit this;
green runs evidently reused a pre-gate container.

## P1 — parseStrings over WS: trap CONFIRMED (with a refinement)

- `{N: "$5"}` via WS `applyUserActions` **without** options → stored as AltText
  `"$5"` (silent, isModification true).
- Same with `{parseStrings: true}` → stored as `5` (Numeric).
- Refinement: plain `"5"` parses **engine-side** regardless (sandbox usertypes
  coercion) — the Node ValueParser that `parseStrings` gates only matters for the
  richer formats (currency, thousands separators, dates, refs by display value).
  REST `/apply` defaults parseStrings **true**; WS defaults **false**.

**Decision locked: `ws.applyUserActions` hardcodes `parseStrings: true`.**
coerceGuard stays load-bearing for non-string wrong-typed values (unchanged).

## A2 — WS sandbox-error envelope: LOCKED

Sandbox failures come back as a plain error frame, same text REST wraps in a 500:

```json
{"reqId": 3, "error": "[Sandbox] AssertionError docactions.[Bulk]UpdateRecord for non-existent record #99999", "seqId": 5}
{"reqId": 4, "error": "[Sandbox] KeyError 'NoSuchTable'", "seqId": 6}
```

No `errorCode`/`details`/`status` for sandbox errors. Error-translation parity
with REST `/apply` confirmed → no REST fallback lane needed for writes. Anchor
tests should assert **pattern** (`/\[Sandbox\].*non-existent record/`), not exact text.

## A3 — session bundling + one-call undo: LOCKED

- `startBundleUserActions(fd)` → 2× `applyUserActions` → `stopBundleUserActions(fd)`
  returned actionNums [5, 6] with hashes.
- `applyUserActionsById(fd, [5,6], [h5,h6], true)` undid **both** in one new
  history action (actionNum 7); record count 4 → 2.
- Hash enforcement is real: a wrong hash throws
  `"Hash mismatch for actionNum 5: expected 0000… but got ad26…"`.

**undoToken format locked: `[{actionNum, actionHash}, …]`; undo + compensating
rollback = one `applyUserActionsById(nums, hashes, true)` call.**

## S1 — .pyi enrichment: DECIDED — KEEP

`fetchPythonCode` for a Choice column with choices `["Red","Green"]` emits only:

```python
class T1:
  N = grist.Numeric()
  C = grist.Choice()          # ← no choice values
  R = grist.Reference('T1')   # ← Ref target IS present
```

The choices live **only** in `_grist_Tables_column.widgetOptions`
(`{"choices":["Red","Green"]}`), which arrives free in the `openDoc` meta tables.
→ `.pyi` `Literal['Red','Green']` synthesis is genuinely additive; source it from
openDoc meta (no extra read, schema-cache stays dead). Ref targets need no
enrichment (already in the Python).

## V4 — fork validate lane: LOCKED

- WS `fork(fd)` → `{forkId, docId: "TRUNK~FORK~5", urlId}`; `openDoc(fork.docId)`
  works on the same socket; `applyUserActions` on the fork recomputes formulas.
- Raw `fetchTable(ffd, "T2", true)` error cells are self-describing but **terse**:
  `["E","NameError"]` — name only, no message. `getFormulaError(ffd, t, col, rowId)`
  supplies the full message + friendly traceback. (Scan finds, getFormulaError
  explains — exactly the planned split.)
- Trunk isolation confirmed (T2 absent on trunk).
- **Cleanup order matters: `closeDoc(ffd)` BEFORE `DELETE /docs/:forkId`.**
  Deleting a doc this socket holds open hangs subsequent calls on the socket
  (this took out the first probe run). validate.ts must close, then delete.
- `GET /docs/:forkId` after deletion returns 200 (composite id resolves against
  the trunk) — NOT a deletion check. `openDoc` correctly fails:
  `"Document fork not found"`.

## Also retired (step-0 spike)

MCP SDK stdio under Bun works both ends: `StdioClientTransport` spawning
`bun tests/v6/fixtures/mini-mcp-server.ts` lists + calls tools
(`tests/v6/mcp-stdio.test.ts`, green). Risk #3 closed.
