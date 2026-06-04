# v5 wire-validation results (live Docker Grist, v1.7.x)

Run against `npm run grist start` (Grist self-hosted, `GRIST_SINGLE_ORG=example`). All facts observed directly on the wire — not from release notes. These gate the v5 read/write lanes.

## Setup gotcha (for any future live test)
- Docker Grist runs `GRIST_SINGLE_ORG=example`: **docs must be created in the `example` org** (find by `domain === 'example'`), not `orgs[0]` (Personal). Creating in Personal makes the doc 404 on `/api/docs/{id}` (org-scoped resolution).
- A freshly created doc returns a transient **404 until its engine loads**; `GristClient` does **not** retry 404. Poll `GET /docs/{id}/tables` until it succeeds before the first `/apply`.

## Read lane (CONFIRMED ✅)
- **Formula results are materialized into the downloaded `.grist` SQLite.** Downloaded immediately after `/apply` (no sleep): a `Total = $Qty*$Price` column and a chained `Doubled = $Total*2` column both held computed values (20/60/150, 40/120/300). **No recalc lag for synchronous formulas.** The keyless read-as-database lane is real. (Async/heavy recalc unverified — note as an edge.)
- Download is `application/x-sqlite3`, ~180 KB for a tiny doc.

## Version pointer / concurrency (CONFIRMED ✅ — corrects the adversarial "falsified" verdict)
- **`_grist_DocInfo.documentSettings` carries `baseAction: {n, h}`** on a real doc with action history — keyless version stamp works. (The adversarial agent saw `{locale,engine}` only because it tested an *empty* doc with no actions yet.)
- **`?nohistory=true` keeps `baseAction`** (it lives in `documentSettings`, not in the action-history table) — the "nohistory strips the version pointer" claim is false.
- **`GET /docs/{id}/states`** → `{states:[{n,h},...]}` HEAD-first, exactly as planned.
- **`/apply`** returns `{actionNum, actionHash, retValues:[{colRef,colId}], isModification}`.

## Write lane (CONFIRMED ✅)
- **Intra-batch string-id composability:** `[AddTable T1, AddColumn T1.B, BulkAddRecord T1]` in one `/apply` → `retValues.length === 3`. Atomic multi-action batches work; later actions reference earlier-created tables/columns by string id.
- **Ref column atomic in a batch:** `AddTable People + AddColumn Orders.Owner {type:'Ref:People'}` in one `/apply` creates the ref column (`displayCol:0, visibleCol:0` — the visibleCol *display* still needs the encapsulated UpdateRecord+SetDisplayFormula dance, as modeled).
- **Keyed `BulkAddOrUpdateRecord` (REST `PUT /tables/:t/records` with `require`):** deleted row A (id 1, never reused), then upserted by key → A **re-inserted at new id 3**, B **updated in place** at id 2 (`{addRecordIds:[3], updateRecordIds:[[2]]}`). Proves key-based re-resolution at apply time, immune to row-id drift — the concurrency correctness pillar.

## `/copy` fork
- `POST /docs/{id}/copy {documentName, workspaceId}` → new docId string, **~391 ms** for a tiny doc. Acceptable for on-demand `validate:true`; it's a full named doc (clean up after).

## WS-native apply/validate/undo lane (CONFIRMED ✅ — probe7/probe8, Bun)

The cohesive path: **all document mutation over the Comm WebSocket `applyUserActions` on one session** (mirrors the Grist client; REST `/apply` is just an HTTP wrapper over the same engine path). One session also does validate (`getFormulaError`) and undo (`applyUserActionsById`).

- **WS `applyUserActions(docFD, actions, {parseStrings})`** returns the same `{actionNum, actionHash, retValues, isModification}` as REST `/apply`; lands atomically. WS-write confirmed on Bun.
- **Keyed upsert as a UserAction:** `["AddOrUpdateRecord", tableId, requireObj, fieldsObj, {add:true,update:true}]` → retValue `{recordIds:[id], action:"ADD"|"UPDATE"}` per record. Second upsert on same key UPDATED in place (no dup), new value took. This is the rowsMatched/rowsAdded signal to surface. (`BulkAddOrUpdateRecord` = parallel-array form.)
- **CONSTRAINT:** `AddOrUpdateRecord`/`BulkAddOrUpdateRecord` **cannot share an apply with SCHEMA actions** → throws `"Can only combine AddOrUpdateRecord and BulkAddOrUpdateRecord with simple data changes"`. So a spec that creates schema **and** upserts is irreducibly ≥2 applies: schema apply, then data/upsert apply.
- **Bundling:** `startBundleUserActions(docFD)` → N×`applyUserActions` → `stopBundleUserActions(docFD)` over one session works. Each apply keeps its **own** actionNum (e.g. 2,3,4) but they're linkId-chained so a human's single Ctrl+Z reverts the group. The tool's own undo token = the **ordered actionNum+hash list**.
- **Readable Ref display, canonical client form** (`ColumnRec.ts:143-148`): `["SetDisplayFormula", tableId, null, colRef, "$Ref.VisibleCol"]` (field_ref = **null**, not 0) + `["UpdateRecord","_grist_Tables_column", colRef, {visibleCol}]`. Engine auto-creates `gristHelper_Display`, sets `displayCol`. colRef comes from the schema apply's retValue — no extra GET. Wired correctly in-bundle.
- **Undo = `applyUserActionsById(docFD, actionNums, actionHashes, undo:true)`.** Pass actionNums **OLDEST-FIRST** — the engine reverses internally (`useractions.py:343` `ApplyUndoActions` does `reversed()`); newest-first throws `"UpdateRecord for non-existent record"`. It is **best-effort inverse replay, NOT transactional rollback** (`ActiveDoc.ts:1671` "Undos are best effort"): reverts rows/cols it created even if since-edited (that edit lost with the row), skips already-deleted. Full multi-apply revert confirmed when oldest-first. Works cross-session (gated on `fromOwnHistory` = same API-key email + target action hash).
- **on-demand tables don't run formulas** (`["E","Formula not supported"]`); WS `getFormulaError` throws `"Cannot access cell"`. Formula-validation is for normal tables; adding a formula to an on-demand table should be a pre-flight WARN.

## apply_spec specifics (CONFIRMED ✅ — probe9, REST /apply write transport)

Post-red-team transport decision: **mutation = REST `POST /apply`** (reuse the hardened `grist-client` path: rate-limit, retry, 10 MB guard, encoding-error detection + the proven `encodeRecordForApi` pre-encode). WS is a **narrow specialist**, used ONLY for `getFormulaError` (validate depth) and `applyUserActionsById` (undo) — the two things REST genuinely can't do. No WS-write, no bundling, no persistent session.

- **Keyed upsert** `["BulkAddOrUpdateRecord", tableId, requireObj, fieldsObj, {add,update,on_many}]` (parallel-array form) → retValue `{addRecordIds:[…], updateRecordIds:[[…]]}`. Surface as recordsAdded / recordsUpdated.
- **`on_many`**: `first` (update first match) | `all` (update every match) | `none` (silently no-op when >1 match — NO error). Safe default `none`. Require **non-empty** `require`; do NOT expose `allow_empty_require` in v1 (empty-require errors without it; with it the count semantics are fuzzy — footgun).
- **Cross-apply is NOT atomic**: a structural error in apply k leaves applies 1..k-1 **committed** (engine does not roll back). apply_spec's recovery = best-effort **compensating undo** of the collected actionNums (oldest-first) — proven to fully revert.
- **Validate auto-resolves `workspaceId`** from `GET /docs/{id}.workspace.id` (= 26 in test). Model never supplies it.
- **Display over REST `/apply`**: `["SetDisplayFormula", tableId, null, colRef, "$Ref.Vis"]` (field_ref=**null**) + `UpdateRecord _grist_Tables_column` wires `displayCol`. colRef from the schema apply's retValue.

## Upsert heterogeneous-shape blanking (CONFIRMED BUG ✅ — 2026-06-02, `/tmp/upsert-probe.ts`)

The hazard: **one upsert op whose records carry DIFFERENT field keys.** Seed `Alice{Email:'a@x.com', Name:'Alice', Age:99, City:'NYC'}`. Batch: `r1={require:{Email:'a@x.com'}, fields:{Name:'AliceUpd'}}` (update Name only), `r2={require:{Email:'b@x.com'}, fields:{Age:30}}` (add, Age only).

- **STRATEGY 1 — our current code** (single unioned `BulkAddOrUpdateRecord` via `/apply`): `require={Email:[a,b]}`, `fields={Name:['AliceUpd',null], Age:[null,30]}` → **Alice.Age BLANKED 99 → null (SILENT DATA LOSS)**, Bob.Name=null. The unioned `null` overwrites the existing cell. Confirmed bug in `apply-spec.ts` `upsert_records` (`toBulkColValues` unions all keys, fills missing with `null`). Response carries `{actionNum, actionHash, …}` (undo token present).
- **STRATEGY 2 — native `PUT /docs/{id}/tables/{tbl}/records`**: Alice.Age **preserved = 99 (CORRECT)** — Grist groups server-side via its own `TableOperationsImpl`. BUT response = `{recordIds, addRecordIds, updateRecordIds}` only — **NO actionNum/actionHash** → cannot feed the WS undo token. (Refines line 22: PUT is correct + key-re-resolving, but **un-undoable** via our token.)
- **STRATEGY 3 — client-grouped** (group records by `(require-keys:fields-keys)` signature, emit one `BulkAddOrUpdateRecord` per group, ALL in ONE `/apply`): Alice.Age **preserved = 99 (CORRECT)**. Response = **one** `{actionNum, actionHash}`, `retValues` = array of length #groups. Undo token = single entry, correct. This is exactly what vendored `TableOperationsImpl.upsert` (`:79-126`) does — group, apply all in one batch, aggregate `retValues` back to original record order. Vendored file is **reference-only** (imports `app/plugin/*` + `lodash`; neither resolves in our build) → port the algorithm vanilla, per the `python-emit/column-type.ts` ← `formula_prompt.py` precedent.

**Decision (design panel `wf_d6e34d19-cba`, unanimous 9/9/9 across correctness-safety / native-cleanliness / constraints-fit):** **Strategy 3 — port the canonical grouping vanilla.** It is the only option that fixes the bug AND preserves the undo token (one `/apply` → one actionNum/hash → one AppliedStep, unchanged) AND keeps actionable errors. Native PUT was **disqualified**: it loses the undo token *and* — newly falsified against `grist-client.ts:596` — loses the 500-encoding-error translation, which is gated to the `/apply` path only (PUT `/records` returns bare `"Server error"`). Schema-constrain was a capability regression (stricter than the platform; forces N non-atomic applies). **Graft (all 3 judges converged):** the group key `sortedRequireKeys.join(',')+':'+sortedFieldsKeys.join(',')` IS the homogeneity signature — compute it on **pre-encode** keys; after grouping, **assert each group is internally homogeneous** (equal-length arrays, no missing key) and throw the reject-option's actionable message (`"records differ in key shape; mixing shapes blanks unspecified columns"`) if it ever trips — converts any future grouping drift from silent re-blanking into a loud throw. Port lives in `src/services/upsert-grouping.ts` + golden test, mirroring the `python-emit/column-type.ts` ← `formula_prompt.py` precedent. Collateral fact worth keeping: **the 500-encoding-error translation only fires for `/apply`** (`grist-client.ts:596` `path.includes('/apply')`).

## Still ungated
- **Cowork VirtioFS host→VM file pass** — needs a Cowork environment; cannot test from CLI. Keep gated; Cowork's keyless local-read remains "not delivered" until probed.
- **Async/heavy formula recalc lag at download** — synchronous case is clean; complex/async recompute could differ. Test if/when a doc with heavy formulas is in scope.
- **WS `fork()` vs REST `/copy` for validate** — `/copy` proven (~391 ms); the lighter WS `fork()` unverified. Workflow `wbmc4sb7m` is evaluating which the validate lane should use.
- **Mid-spec apply failure** (apply 2 of 3 throws) — need to confirm whether to auto-undo the already-applied actions to keep the spec atomic; live test pending.

## Encode-side type coercion truth table (FM4/FM6) — CONFIRMED ✅ (2026-06-03, `/tmp/encode-probe.ts`, live v1.7.13)

Sent each value via `BulkAddRecord` over `/apply`, read back (`cellFormat=typed` + default), classified. **This is the authority for `encodeChecked`'s reject-rules — it OVERTURNS the naive "reject string→Numeric" design.** The engine runs a permissive `ValueParser` on write; `isRightType` (gristTypes.ts:201) is a *client display* check, NOT the write authority.

| Input → Column | Result | Note |
|---|---|---|
| `"banana"` → Numeric/Int | **silent-AltText** | the headline bug; digitless string |
| `"123"` `"1.5"` `"  42  "` `"1,234"` `"$5"` → Numeric | **coerced** | engine parses currency/grouping/whitespace → **must NOT reject numeric-ish strings** |
| `""` → Numeric | null (empty) | benign |
| `123` → Numeric · `true` → Numeric | stored `123` · coerced `1` | |
| `3.7` → Int | coerced `3` (truncated) | |
| `true` `1` `2` `"true"` `"yes"` → Bool | **all → `true`** | Bool never AltTexts a scalar → no reject needed |
| `"2026-01-01"` / `"2026-01-01T12:00:00Z"` → Date/DateTime | **coerced** to ts | ISO must pass — **must NOT reject** |
| `"01/02/2026"` `"not-a-date"` `"garbage"` → Date | **silent-AltText** | locale/format-dependent → **NOT statically safe to reject** (punt to fork/verify) |
| `1767225600` → Date | stored | unix ts |
| `123` → Text · `true` → Text | coerced `"123"` · `"True"` | |
| `"Z"` (out-of-list) → Choice | stored `"Z"` | Choice does not enforce its list on write |
| `1` `999` → Ref:People | stored (even nonexistent rowId 999) | Ref stores the raw number |
| `"Alice"` → Ref:People | **silent-AltText** | **no lookup-on-write** — a string into Ref is ALWAYS AltText ⇒ statically rejectable, zero-FP; same check closes FM6 (where-by-display-text → silent 0-match) |
| bare `["A","B"]` → ChoiceList · bare `[1]` → RefList | **dropped to null** | confirms the `["L",…]`-marker encoder (cell-codecs `LIST_CODECS`) is load-bearing |

**Design consequence:** the only **zero-false-positive** static `encodeChecked` rejection is **Ref/RefList ← non-integer-number** (string/float/bool) — high value (models try to write Ref by name) and it doubles as the FM6 where-encoder fix. **Numeric/Int** rejection is unsafe as a blanket "no strings" rule (engine coerces `"$5"`,`"1,234"`); the only zero-FP subset is a **digitless string** (`"banana"` — can't be a number in any locale). **Date/DateTime** string-rejection is locale-dependent → not statically decidable → fork/verify catches it, not pre-encode. (Probe ran against `grist.gwht.uk`; local Docker has a doc-worker routing quirk that 404s the post-create `/apply`.)

### Probe 2 — gap-locking (2026-06-03, `/tmp/encode-probe2.ts`, live v1.7.13)

Run to settle every cell the source-only design left open. Final LOCKED reject-rules + FM7 shapes:

- **Bool**: `"banana"` `"on"` `"t"` → **AltText**; `"no"` `"false"` `"0"` → false; `"1"` `"TRUE"` → true; `""` → false. Recognized set = `{true,false,yes,no,1,0,""}` (case-insensitive, trimmed). ⇒ **a narrow Bool string rule IS justified** (my first probe was incomplete; the over-reject reviewer's "delete Bool" was wrong). Numbers/bools never rejected (`2`→true).
- **Numeric**: Grist's `ValueParser` is MORE permissive than Python `float` — `"0x1F"`→31, `"1_000"`→1000, `"1e3"`→1000 all **coerce**; `"Infinity"`/`"NaN"`→null; `"1e999"`→null; `"12banana"`→**AltText** (digit-bearing garbage — the digitless rule safely UNDER-rejects it to the fork); `"  "`→AltText; `""`→null. ⇒ predicate = **non-empty string with no `[0-9]`** (NOT `Number.isNaN(Number(x))`, which over-rejects `"$5"`/`"1,234"` and under-rejects `"0x1F"`/`"Infinity"`).
- **Int**: `2147483648` / `-2147483649` → **AltText** (32-bit overflow, stored as the string `"2147483648.0"`); `2147483647`→stored; `3.7`→3, `-3.7`→-3, `"12.5"`→12 (toward-zero truncate, coerced). ⇒ add **Int number-overflow** rule (`< -2³¹ || ≥ 2³¹`); never reject floats (they truncate).
- **Ref**: `"Alice"`→AltText, `1.5`→**AltText** (non-integer, NOT truncated), `""`→0. ⇒ reject **string (non-empty) OR non-integer number**.
- **RefList**: `"Alice"`→AltText; `["L",1]`→stored. ⇒ reject **non-empty string**.

**FM6 filter (LOCKED):** Ref filter by `"Alice"` → **0 rows** (no auto-resolve ⇒ throw is correct); Ref by `1` → 1 row. Numeric filter by `"12.5"` (string) → **0 rows** (filter does NOT coerce like writes) vs `12.5` (number) → 1 row — residual silent 0-match for numeric-strings, left to the improved 0-match message. RefList filter by `1` ALSO → 0 rows (simple filters don't do list membership) ⇒ FM6 throw scoped to **single Ref** only; RefList where left out of scope.

**require-key coercion:** the narrowed rules are safe on `require` by construction — a digitless string / Ref-by-string require key is *always* an unmatchable mistake (silently adds a garbage row), so rejecting it is correct; legit keys (`"a@x.com"`→Text, `"30"`→Numeric has a digit) pass.

### Probe — pages ops Phase 0 (2026-06-03, `tests/integration/tools/pages-probe.test.ts` throwaway, live v1.7.13 Docker)

Run before writing any pages-as-gated-`apply_spec`-ops code, to live-confirm the blueprint's load-bearing wire facts (the page wire-paths were mock-only). All 5 probes pass; engine truth matches the pinned-source reconciliation.

- **CreateViewSection retValue (LOCKED):** `CreateViewSection(table_ref, view_ref, section_type, groupby_colrefs, table_id)` returns **exactly `{tableRef, viewRef, sectionRef}`** — three keys, **NO `fieldRefs`** (live-confirms the source correction; `pages-builder.ts:495`'s `r.fieldRefs` read is a real latent bug — always `[]`). `view_ref=0` mints a `_grist_Views` row **and** a `_grist_Pages` row (doAddView). Section ids are read off this retValue exactly like `add_table` reads `table_id`.
- **`table_ref` gotcha:** `NaN`/`null`/`0` table_ref ⇒ engine **auto-creates an empty (raw) table** for the section (3 default cols) rather than erroring — so a pages op MUST resolve a real `tableRef` (SQL `_grist_Tables`) before `CreateViewSection`, or it silently spawns a stray table.
- **Auto-field count is widget-type-dependent (LOCKED):** `_RebuildViewFields` auto-adds fields for a new section: **grid/record = all visible cols** (3-col table → fields `[6,7,8]`), **chart = first 2** (`[6,7]`). ⇒ chart-axis config is a **reconcile** (remove unwanted auto-fields, reposition/add desired), not an insert — the blueprint's `buildChartFieldActions` remove/update/add triple is required.
- **layoutSpec (LOCKED):** a plain **Text column on `_grist_Views`**, written by `UpdateRecord('_grist_Views', viewRef, {layoutSpec})` (returns `null`; there is NO `UpdateLayout` action). Round-trips **verbatim** — `{"children":[{"leaf":10},{"leaf":11}]}` stored byte-identical, real sectionRefs as `leaf` ids. Format is `{children:[{leaf:<sectionRef>}…]}` (engine never sees placeholder negatives — slot→sectionRef substitution is client-side).
- **chartType/options (LOCKED):** `UpdateRecord('_grist_Views_section', sectionRef, {chartType, options})` stores + round-trips (`chartType:'bar'`, `options` JSON string verbatim).
- **remove cascade (LOCKED):** `BulkRemoveRecord('_grist_Views', [viewRef])` cascades engine-side (`@override_action`) — after it, `_grist_Views`/`_grist_Views_section`/`_grist_Views_section_field`/`_grist_Pages` rows for that view are **all 0**. ⇒ `remove_page` is ONE action = one undo entry.
- **SQL read shape:** raw `POST /docs/{id}/sql` returns records **wrapped as `{fields:{col:val}}`** (not flat) — pages-op SQL reads must unwrap `.fields`.

Verdict: the blueprint's wire model is sound; the only correction (drop `retValue.fieldRefs`, recover field ids via SQL on `_grist_Views_section_field`) is already in the design. No blockers found.

### WS-vs-REST write-path investigation (2026-06-03, source-grounded against pinned v1.7.13)

Question: is there a cleaner opportunity to do pages / the write path over the WebSocket vs REST `POST /apply`? **Answer: no — stay REST; the real win is multi-action batching, which is a REST property.**

- **WS action-bundling is NOT atomic.** `startBundleUserActions`/`stopBundleUserActions` (`ActiveDoc.ts:1713-1726`) only flip `docSession.shouldBundleActions` + seed `linkId`; each `applyUserActions` in a bundle is still its own `actionNum` + its own `docStorage.execTransaction` (`Sharing.ts:116,157,217`). The "one undo" is reconstructed **client-side** by walking the linkId chain (`UndoStack.ts:177-193`) — i.e. exactly what our REST undo token already does (`applyUserActionsById` over the ordered actionNum+hash list). So bundling buys nothing we lack, and adds a stateful session.
- **The atomic primitive is on REST already.** `POST /apply` IS `applyUserActions` (`DocApi.ts:188-190`). Multiple UserActions in ONE `/apply` body → ONE `actionNum`, ONE transaction, **truly atomic** (engine reverts the whole list on failure), ONE undo entry, `retValues[]` one-per-action. Design space: (1) N REST applies = current, non-atomic, N undo (token-grouped); (2) WS bundle = N actionNums, non-atomic, 1 client-undo, **stateful** — dominated; (3) single multi-action `/apply` = 1 actionNum, **atomic**, 1 undo, stateless — **best**. Caveat: actions needing an engine-assigned NUMERIC ref (`colRef`/`sectionRef`) from an EARLIER apply still split (string table/col ids CAN be forward-referenced in one call; numeric row ids' negative-placeholder forward-ref is UNVERIFIED — probe before relying on it for the pages `layoutSpec`).
- **The "moving writes to WS loses 4 guardrails" framing was OVERSTATED (RED-TEAM 2026-06-03 corrected it):** *atomicity is shared-core* — a single multi-action `applyUserActions([...])` is equally atomic over WS (`ActiveDoc.applyUserActions`→`_applyUserActions`→`Sharing.addUserAction`, one `execTransaction`, whole-list revert; `DocWorker.ts:242` dispatches it identically). The *500→"column type mismatch" translation is RICHER on WS, not lost*: REST `/apply` surfaces a raw 500 with only `err.message` (`DocApi.ts:188-190`, no `handleSandboxError` wrap); the WS reply (`Client.ts:462-471`) carries the same message PLUS `errorCode`/`details`/`status`. *Rate-limit is parity* (`DocWorker.ts:230` tracks API-key WS calls). The genuinely WS-awkward losses are narrow: response-cache invalidation (`grist-client.ts:750` — a WS write bypasses GristClient, leaving the REST read-cache stale; ~15 LOC to fix) + the client-side throttle/size-guard (trivial).
- **FM3 lint** survives a WS move (sharpens to a `call('applyUserActions')` method-name grep, more precise than the `/apply` path-substring) — but a 2nd forward-write transport is the un-lintable second path #30 exists to kill.
- **Other WS RPCs refuted:** `findColFromValues` returns **colRefs and excludes Ref columns** (`engine.py:432/458`) → cannot resolve Ref-by-display for FM6; `fork()` (vs REST `/copy`) and `useQuerySet`/`fetchTable` add lifecycle for no cleanliness win; `checkAclFormula`/`autocomplete` are real WS-only but only matter for tools we don't have.

⇒ **Decision (red-teamed, HIGH confidence): real-doc forward writes STAY REST — but on CHOKEPOINT-LOCALITY, not atomicity/parseStrings/500-translation (all false-or-neutral).** The hardened `applyTuples` gate already lives on REST; moving the real-doc write to WS buys zero correctness while re-opening the read-cache-invalidation gap. A near-tie that leans on inertia, NOT a REST-exclusive capability.
- **The real, transport-INDEPENDENT win:** collapse apply-spec's per-op fan-out (each op its own `/apply` + the visibleCol follow-up) into ONE atomic multi-action `applyUserActions` call per op-group. This is "one `applyUserActions` call," NOT "REST specifically" — do it on the current REST path (improves add_table/upsert/update_where/pages alike).
- **One sub-case FLIPS to WS:** the *fork* validate-applies. `runValidate` already forks (REST `/copy`) + applies-to-fork (REST) + opens a WS session for `getFormulaError` + deletes. Running the fork's applies over that SAME WS session is fewer connections, more coherent, and guardrail-IMMUNE (throwaway fork → no cache, double-apply harmless). Gate behind 2 cheap probes: WS `applyUserActions {parseStrings:true}` coerces byte-identically; WS error envelope maps for a type-mismatch.
- **Latent bug found:** `retryWithBackoff` (`grist-client.ts:460-499`) retries the non-idempotent POST `/apply` on connection-drop codes (ECONNRESET/ETIMEDOUT) → can DOUBLE-APPLY if the action landed but the socket dropped. Fix = restrict `/apply` retry to 429/5xx, not network-drop. Transport-agnostic correctness fix.
- **parseStrings:** coercion is shared-core; REST defaults `parseStrings:true` (we post no `?noparse`), WS needs an explicit `{parseStrings:true}` arg for identical coercion (#28 footgun if omitted, fully avoidable). Not a differentiator.
Supersedes the "WS-first" framing in [[project-ws-first-pivot]] for the *forward-write* path (real-doc REST on chokepoint-locality; fork-validate → WS).

**FM7 retValue shapes (LOCKED):**
- `AddTable` → `{"id":7,"table_id":"Coll2","columns":["A"],"views":[…]}` — resolved id is **snake_case `table_id`**; collision **silently suffixes** `Coll`→`Coll2` (no error). `columns` carries resolved colIds positionally.
- `AddColumn` → `{"colRef":27,"colId":"Foo2"}` — both keys present; collision suffixes `Foo`→`Foo2`.
- `RenameTable`/`RenameColumn` → bare resolved **string** (`"CollX"` / `"Bar"`).
- ⇒ `RET_SHAPE` += `AddTable/AddEmptyTable/AddRawTable:'addTable'` (assert `table_id:string` + `columns:array`); tighten `addCol` to assert `colId:string`; **delete dead `AddOrUpdateRecord:'upsert'`** (singular is never emitted — confirmed; the `'upsert'` shape would false-reject its `{recordIds,action}`). `runOperation` surfaces resolved table/col ids and uses them (not the requested id) for the visibleCol follow-up. Cross-op collision (a later op naming an earlier-suffixed table) is out of scope — documented.

### Pages ops SHIPPED — live-verified create_page/set_layout/rename_page/remove_page + get_schema includePages (2026-06-04, v1.7.13)

The core-first pages surface is built and **all 9 live integration tests pass** (`tests/integration/tools/pages-ops.test.ts`). Findings beyond the Phase 0 probes, all live-confirmed:

- **CreateViewSection 5th arg is `table_id`, NOT a title (source-confirmed + corrected in code).** `useractions.py` `CreateViewSection(table_ref, view_ref, section_type, groupby_colrefs, table_id)`: `table_id` is consumed ONLY on the `if not table_ref: AddRawTable(table_id)` path; with a real `tableRef` it is ignored, and `create_plain_view_section(..., title='')` **hardcodes an empty title**. ⇒ our `CreateViewSectionAction.title` field was a misnomer — renamed to **`tableId`** (types.ts + serializer). Widget TITLES require a follow-up `UpdateRecord('_grist_Views_section', sectionRef, {title})`; the page NAME a follow-up `UpdateRecord('_grist_Views', viewRef, {name})` (engine default name is `'New page'`).
- **A new section is NOT auto-added to the view layout.** `doAddView('empty')` seeds **no** `layoutSpec`; `create_plain_view_section` never touches the view's layout. ⇒ `create_page` MUST write `layoutSpec` or widgets don't render. Default we write = `{children:[{leaf:ref}…]}` (vertical stack); live-confirmed the widgets render.
- **BoxSpec wire format (Layout.ts `buildLayoutBox`/`_getBoxSpec`):** `{leaf?:sectionRef, children?:BoxSpec[], size?}` — **NO orientation field**; orientation **alternates by depth** (`isVBox = parent ? !parent.isVBox : true` → root vertical). Live-confirmed: a `{columns:[a,b]}` row compiles to a depth-1 `{children:[{leaf:a},{leaf:b}]}` and renders **horizontally**; the round-tripped spec stores `{"children":[{"children":[{"leaf":a},{"leaf":b}]},{"leaf":c}]}` byte-faithfully.
- **create_page = 3 atomic applies, one undo token (live):** (1) first `CreateViewSection(realTableRef, 0, parentKey, null, tableId)` → `{viewRef, sectionRef}`; (2) batch the rest with the known `viewRef`; (3) batch finalize `{name, titles, layoutSpec}`. `mode:"undo"` of the returned token removes the whole page (live-confirmed).
- **`tableRef` MUST be resolved real (≥1) or a stray table appears** — confirmed live: an unknown `tableId` now throws an actionable "table not found" (no stray table); the cache `getTableRef` returns the real `_grist_Tables.id`.
- **LATENT BUG FOUND + FIXED (the value of mandatory live-testing):** the pre-existing `SchemaCache.fetchPageSections` SQL selected `s.summarySourceTable`, a column that **does not exist on `_grist_Views_section`** (it lives on `_grist_Tables`; schema.py:182). It threw `SQLITE_ERROR: no such column` and would have broken `get_schema includePages` AND `set_layout` in production. Was never integration-tested (only callers were the now-deleted pages-builder/declarative-layout). Fixed `s.` → `t.summarySourceTable` (the JOINed `_grist_Tables`).
- **Dead subsystem removed:** `services/declarative-layout/`, `services/pages-builder.ts`, `schemas/pages-widgets.ts` + their tests deleted; orphaned types purged (`LayoutSpec`, `CreateViewSectionResult`, `WidgetType`, `PagePattern`, `ChartType`, `ChartOptions`, `RemoveView` tuple variant). 124→110 source files.
- **Deferred (documented, not bugs):** charts in create_page (the auto-field reconcile), `add_widgets`/`remove_widgets`/`reorder_page`/`link_widgets`, size-weighted / >2-level layouts.

### validate-mode / visibleCol display-wiring / compensating-undo — LIVE-VERIFIED (2026-06-04, v1.7.13)

The three previously-untested grist_apply_spec paths the uncommitted-tree audit flagged are now covered by live integration tests (`tests/integration/tools/apply-spec-validate-display-undo.test.ts`, 6 tests, green; full integration suite 71/71):

- **`mode:"validate"` is REAL — the moat works end-to-end.** A broken `$Revenue / $Cost` (Cost=0) validated against a `/copy` fork returns `validation.ok:false` with a **real Python `ZeroDivisionError` traceback** recovered over the WebSocket `getFormulaError`, and **nothing is written to the real doc** (the `Margin` column never appears on it; the fork is deleted in `finally`). A valid formula returns `ok:true` and also writes nothing. A structural error (column on a missing table) is **reported** (`validation.structuralError`), not thrown. ⇒ confirms fork → breadth-scan(`['E',…]` cells, typed REST) → depth-enrich(WS) → discard, the advertised differentiator, behaves as documented on a live engine.
- **`visibleCol` display-wiring confirmed on real metadata.** `add_column Deals.Owner type:'Ref:People' visibleCol:'Email'` wires a `gristHelper_Display*` helper column whose `formula` is `$Owner.Email`, sets `Owner.visibleCol` = `People.Email`'s colRef and `Owner.displayCol` = the helper's id (read back from `_grist_Tables_column`). A `visibleCol` naming an absent column is an actionable error.
- **Compensating-undo is a REAL rollback (not just the throw-before-commit branch).** A spec where op 0 (`add_table Keepers`) **commits** and op 1 (typo'd column → FM4 reject) **fails post-commit** returns `partial:true, failedOpIndex:1, reverted.attempted:true, reverted.reverted:true`, and the committed `Keepers` table is **gone** — `applyUserActionsById` reverted it. (Distinct from the FM4 tests, which throw at op 0 before anything commits → `partial:false`.)
- **Hygiene swept the same pass:** stale `tsconfig.json` vendor excludes (10 deleted files), the `existsSync`-guarded `worker.ts` block in `sync-version.mjs`, and a stale `vitest.config.ts` comment removed; the `ci.yml` brand-lint step renamed to cover both brands (HomogeneousCols + EncodedFields).
