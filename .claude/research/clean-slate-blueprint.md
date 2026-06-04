All facts grounded. The wire-validation results (the maintainer's own live v1.7.13 truth table) decisively resolve the central dispute: **the encode-side rejections are load-bearing, not defensive** — because `ValueParser.ts:325` is string-gated, so `"Alice"→Ref`, `1.5→Ref`, `2147483648→Int`, bare arrays all store as silent AltText/null with `isModification:true` and no error. The "defensive" critique's blanket-delete of `encodeChecked` is wrong; the "leak" critique's INVERSE-direction finding is correct and overrides it.

I have everything. Writing the final blueprint.

---

# FINAL CLEAN-SLATE BLUEPRINT — grist-mcp-server, derived from grist-core v1.7.14

All engine claims re-grounded at tag `v1.7.14` during this pass (not inferred). The three critiques are folded: every **delete** verdict applied; every **justified-keep** carries its one engine fact. Where two critiques conflicted, **v1.7.14 source + the maintainer's live wire-validation truth table** (`.claude/research/wire-validation-results.md`, live v1.7.13, re-confirmed against v1.7.14 source here) is the tiebreaker. The decisive correction below reverses the proposed design on its single biggest point.

---

## 0. THE THREE CONFLICTS THE CRITIQUES EXPOSED — RESOLVED AGAINST SOURCE

### Conflict A — Encode-side rejections (`encodeChecked`): the proposed design's biggest error

- **"Defensive" critique:** DELETE all of `rejectNumeric/rejectBool/rejectRef/rejectRefList` — "parseStrings types every string server-side; re-checking is defensive."
- **"Leak" critique:** KEEP them — "parseStrings is string-gated; non-strings bypass it and store as silent AltText."
- **SOURCE VERDICT — "leak" wins, decisively.** `ValueParser.ts:325@v1.7.14`: `return typeof val === "string" ? parser.cleanParse(val) : val;` — the parser **only runs on strings**. `ReferenceParser.cleanParse` returns raw on no-match → `ValueParser.ts:205` "We need to return a string which will become AltText". Live truth table (wire-validation-results.md:83-96) confirms: `"Alice"→Ref→AltText`, `1.5→Ref→AltText`, `2147483648→Int→AltText`, bare `["A","B"]→ChoiceList→null` — **all with `isModification:true` and no error field** (ApplyUAResult has none, `ActiveDocAPI.ts:30-34`). These are **silent data-loss the engine never reports**. A zero-false-positive static reject (digitless-string→Numeric, any-string/non-int-number→Ref, 32-bit-overflow→Int, non-empty-string→RefList) is **the only channel that surfaces them pre-wire**. This is the exact class the maintainer closed in Tasks #17/#22/#23/#28. **The proposed design's blanket-delete of `encodeChecked` is rejected.** A trimmed `spec/coerce-guard.ts` survives, scoped to the live-proven zero-FP predicates only.

### Conflict B — The undo lane, transport choice, and `spec/upsert-group.ts`

- **"Redundant" critique:** the 5-tool surface (`§2.5 = {docId, spec, validate?}`) has **no undo tool**; undo only exists in the *current* code (`apply-spec.ts:346` enum `['apply','validate','undo']` — confirmed). So `applyUserActionsById` is never called; the `{actionNum,actionHash}` envelope's only consumer is gone; `validate.ts` reads from a separate `/copy` and never touches the apply envelope. Therefore: switch to `PUT /records`, **delete the grouping port**.
- **SOURCE + PRODUCT VERDICT — partially upheld, then OVERRULED by a non-undo fact the "redundant" critique missed.** The brief's surface does cut undo (no undo tool in §2.4–2.5), so the *undo* justification for `/apply` is struck. **But** the maintainer's live finding (wire-validation-results.md:57) records a *third*, non-undo reason `PUT /records` was disqualified 9/9/9: **`PUT /records` loses the 500-encoding-error translation** — that translation is gated to `/apply` paths only (`grist-client.ts:596` `path.includes('/apply')`); `PUT /records` returns a bare `"Server error"`. So even with undo gone, `/apply` is still required for **actionable write errors**, and the grouping port stays. **Net: undo deleted; `/apply` + grouping port kept on the error-translation fact, not the undo fact.** This corrects BOTH the proposed design (whose undo rationale was indeed void) AND the "redundant" critique (whose PUT-switch conclusion was wrong for a reason it didn't have).

### Conflict C — File granularity (`list-marker.ts`, `upsert-group.ts`, `validate.ts`, `spec/` dir)

- **"Redundant" critique:** inline `wrapList` (1 line, 1 caller) and `groupUpsert` (1 caller) into `compile.ts`; collapse `spec/` to one file; `validate.ts` borderline-keep only if `apply-spec.ts` would exceed ~250 LOC.
- **VERDICT — upheld in full.** CLAUDE.md single-caller rule is explicit. `wrapList` and the coerce-guard fold into `compile.ts` as private functions. `groupUpsert` folds in too (its sole caller is `compileSpec`). `spec/` directory collapses to a single `src/compile.ts`. `validate.ts` stays a separate file: at ~95 LOC of `/copy`→replay→typed-scan→`getFormulaError`→`DELETE` lifecycle it clears the "significant complexity reduction" escape hatch, and isolating the throwaway-doc lifecycle keeps `apply-spec.ts` legible.

---

## 1. FINAL src/ MODULE TREE

Total budget: **~830 LOC across 11 files** (down from the proposed ~950/14 — the critiques' inlining removed 3 files; the encode-guard correction added back ~40 LOC). Excludes tests and SDK registration boilerplate.

```
src/
├── index.ts                ~40   MCP stdio bootstrap, tool registration, env read
├── env.ts                  ~25   GRIST_API_KEY + GRIST_BASE_URL from process.env; runtime detect (Code/Cowork vs Desktop)
│
├── rest.ts                 ~55   Single fetch wrapper: Bearer, base-URL join, JSON, throw (await res.json()).error on !ok. NO statusText/text() fallback.
├── ws.ts                   ~95   One WS lane: Bearer-on-upgrade, openDoc→docFD, reqId→promise map, socket-close rejects in-flight. NO call-timeout. CommResponse carries data | {error, details?}.
│
├── compile.ts             ~165  Spec → UserAction tuples (DIRECT, no object IR). Private: groupUpsert (heterogeneous→rectangular), wrapList (['L',…]), coerceGuard (zero-FP silent-AltText reject), split-bundle (schema vs simple-data).
├── validate.ts             ~95  validate:true — /copy → replay → typed-read ['E'] scan → WS getFormulaError → DELETE in finally.
│
└── tools/
    ├── get-workspaces.ts   ~35   grist_get_workspaces  — GET /orgs → /workspaces passthrough
    ├── create-document.ts  ~30   grist_create_document — POST /workspaces/:id/docs passthrough
    ├── get-schema.ts        ~70  grist_get_schema      — WS fetchPythonCode + additive .pyi stub (re-sourced; see §4)
    ├── query.ts            ~100  grist_query          — POST /records/list (typed) OR POST /sql; optional .grist download
    └── apply-spec.ts       ~120  grist_apply_spec     — compileSpec → /apply batch (split if needed); envelope relay; optional validate
```

**Gone vs proposed design:** no `transport/` dir (rest.ts + ws.ts flat at root — only rest has 3+ callers; the dir earned nothing). No `spec/` dir — `compile.ts` absorbs `list-marker.ts` + `upsert-group.ts`. No standalone `wrapList`/`groupUpsert` modules (single-caller → private). The proposed `validate.ts` survives as the one justified separate-file orchestration.

### Public contracts

```typescript
// rest.ts
export async function rest<T>(method: "GET"|"POST"|"DELETE"|"PUT", path: string, body?: unknown): Promise<T>;
//   !res.ok → throw new Error((await res.json()).error). No fallback parse — every v1.7.14 REST error is JSON ApiError.

// ws.ts
export interface WsDoc { call<T>(method: string, args: unknown[]): Promise<T>; close(): void; }
export async function openWsDoc(docId: string): Promise<WsDoc>;   // Bearer upgrade + openDoc→docFD

// compile.ts
export interface ApplySpec { /* schema ops + data ops (default keyed upsert {require, fields}) */ }
export function compileSpec(spec: ApplySpec): { batches: UserAction[][]; tables: string[] };
//   batches = ordered, length≥1; >1 ONLY when schema ops coexist with AddOrUpdate (engine bundling rule). tables = touched, for validate scan.
//   private: groupUpsert, wrapList, coerceGuard

// validate.ts
export interface FormulaError { table: string; col: string; row: number; message: string; traceback: string; }
export async function validateSpec(docId: string, workspaceId: number, batches: UserAction[][]): Promise<FormulaError[]>;
```

---

## 2. PER-TOOL DATA FLOW (v1.7.14 feature per step)

### 2.1 `grist_get_workspaces` — discovery
`{}` → `{orgs:[{id,name,workspaces:[{id,name,docs:[{id,name}]}]}]}`. `rest("GET","/orgs")` → `rest("GET","/orgs/:id/workspaces")`. Pure passthrough. *Feature: Bearer REST auth, `Authorizer.ts:277 getApiKeyUser`.*

### 2.2 `grist_create_document` — bootstrap
`{workspaceId, name}` → `{docId}`. `rest("POST","/workspaces/:id/docs",{name})`. Passthrough.

### 2.3 `grist_get_schema` — Python + .pyi grounding
`{docId}` → `{python, pyi}`.
1. `openWsDoc(docId).call("fetchPythonCode",[])` → verbatim `@grist.UserTable` Python. *Feature: WS `fetchPythonCode` (`ActiveDocAPI.ts:381`), Bearer-on-upgrade.*
2. `.pyi` stub: **re-sourced** — synthesized over the WS-returned `_grist_Tables_column` metatable (one typed `records/list` read), NOT over a deleted `schema-cache.ts`. See §4 for the dependency-coherence fix the "redundant" critique exposed. **MUST-PROBE-S1** gates the value claim.

### 2.4 `grist_query` — READ
`{docId, table, filter?, sort?, limit?, sql?, materialize?}`.
- **filter/sort/limit → typed rows:** `rest("POST","/docs/:id/tables/:t/records/list", {filter, sort, limit, cellFormat:"typed"})`. *Feature: POST /records/list body (`DocApi.ts:289`) + cellFormat=typed (`DocApi.ts:247 keepExceptions`).* Each cell is **either** a raw JSON primitive (Numeric/Int/Bool/Text/Choice — use as-is) **or** a self-describing tuple — switch on `value[0]`: `'R'`/`'r'`/`'d'`/`'D'`/`'L'`/`'E'`. **CLOSED tag set — NO default/else decode arm** (the "defensive" critique's correct catch: a catch-all reintroduces deleted codec inference; a non-array is always a raw scalar). *Feature: `reencodeAsTypedCellValue` self-describes server-side (`gristTypes.ts:76-92`); no client column-type map.*
- **`sql` → aggregates:** `rest("POST","/docs/:id/sql",{sql})`, **verbatim, zero client SQL guards** (the "defensive" critique: SELECT-only + injection-wrap + single-statement + 1s timeout all server-side, `runSQLQuery.ts:38-89`). Raw untyped SQLite scalars — documented to the model.
- **NO client `Array.isArray`-per-filter-value re-check** ("defensive" critique: `readTable` throws `ApiError("filter values must be arrays",400)` at `DocApi.ts:203`; send as-is, let it propagate).
- **`materialize:true` (Code/Cowork only):** `rest("GET","/docs/:id/download")` → write `.grist` → return `{path}` for native pandas/sqlite. *MUST-PROBE-R2.*

### 2.5 `grist_apply_spec` — WRITE (the moat)
`{docId, spec, validate?}` → `{applied:[{actionNum, actionHash, isModification, recordIds?, addRecordIds?, updateRecordIds?}], errors?}`. **No `undo` mode** (cut per brief surface).
1. `compileSpec(spec)` → `{batches, tables}`. Schema ops → `["AddTable",…]` tuples built **DIRECTLY** (no `UserActionObject`→tuple serializer — the "redundant" critique: the current `action-serializer.ts` 14-case switch is a deletable IR; emit tuples inline). Data upserts → private `groupUpsert` → rectangular `BulkAddOrUpdateRecord` per `${require.keys.sort()}:${fields.keys.sort()}` signature. *Feature: #2193 rectangular (`useractions.py:1078,1129`); result keys `recordIds`/`addRecordIds`/`updateRecordIds` (`useractions.py:1114-1116` — NOT `created*`/`updated*`, brief's names don't exist).*
2. Per list-valued cell: `wrapList` → `['L',…]`. Per typed-column value: `coerceGuard` rejects the **zero-FP** silent-AltText cases (digitless-string→Numeric `:93`, any-string/non-int-number→Ref `:95`, ≥2³¹/<−2³¹→Int `:94`, non-empty-string→RefList `:96`, narrow Bool-string set `:92`). **These two are the ONLY pre-wire transforms.** *Feature/anti-feature: ValueParser is string-gated (`ValueParser.ts:325`) → everything else is the engine's job; the guards catch what bypasses it.*
3. **Split rule:** if a batch mixes schema ops with `AddOrUpdateRecord`, `compileSpec` emits ≥2 sequential batches. *Feature: `_assertOnlyBundledWithSimpleDataActions` throws `"Can only combine … with simple data changes"` (`GranularAccess.ts:1533`); AddTable/AddColumn are SCHEMA_ACTIONS, `isDataAction=false`.* Cross-batch is **non-atomic; surface partial-commit honestly, add NO client rollback** (a synthesized rollback is defensive overreach — both "defensive" and "redundant" critiques agree).
4. `rest("POST","/docs/:id/apply", batch)` per batch (parseStrings default ON, `DocApi.ts:189`). Read envelope **ONCE**: relay `actionNum`/`actionHash`/`isModification` and per-row `recordIds[i]` (`[]`=skipped), `addRecordIds`, `updateRecordIds`. **NO scan of `retValues` for an embedded `{error}`** (the "defensive" critique's correct catch: ApplyUAResult has no error field; a failed action throws non-2xx, caught by `rest.ts` — there is no 200-body error channel to scan). **NO read-back-to-count** (intent-vs-effect is on the wire, `useractions.py:1159-1196`).
5. **NO retry, NO version guard** (#32: raw /apply non-idempotent on transport retry; keyed upsert idempotent by `require` re-resolve `useractions.py:1163-1166` — neither guard needed; ensure no request-id dedupe sneaks in).
6. If `validate:true`: run `validateSpec(docId, workspaceId, batches)` first; return `errors` (apply-then-report or report-only per product choice).

### 2.6 validate:true sub-flow (`validate.ts`)
1. `rest("POST","/docs/:id/copy",{workspaceId})` → throwaway independent SQLite doc. *Feature: /copy is real independent doc, not a prefork — prefork-as-owner throws AUTH_NO_EDIT (`GranularAccess.ts:920`).*
2. `rest("POST","/docs/:copyId/apply", batch)` per batch → engine recomputes formulas live, stores `['E',…]`.
3. `rest("POST","/docs/:copyId/tables/:t/records/list",{cellFormat:"typed"})` per touched table → collect `value[0]==='E'`. *Feature: typed read inlines exceptions (`DocApi.ts:247`).* **Two-phase scan is the ONLY error channel** (ApplyUAResult has no error field, `ActiveDocAPI.ts:30-34`) — load-bearing, all three critiques agree.
4. `openWsDoc(copyId).call("getFormulaError",[t,col,row])` per error cell → `['E',name,message,traceback]`; take `[2]`/`[3]`. *Feature: `getFormulaError` live-recomputes one cell, rolls back own side-effects (`ActiveDocAPI.ts:447`).*
5. `rest("DELETE","/docs/:copyId")` in `finally` (best-effort, swallow-and-at-most-log — legitimate resource lifecycle, NOT engine-contract defense; the one acceptable catch-and-ignore). *MUST-PROBE-V1 hard-delete vs trash.*

---

## 3. FINAL DELETION MANIFEST

| Current machinery | Verdict | Killing v1.7.14 feature / fact |
|---|---|---|
| `cell-codecs.ts` decode table (`decodeFromApi`/`decodeRecordFromApi`/`decodeMarkerArray`) | **DELETE** | cellFormat=typed self-describes (`gristTypes.ts:76-92`); switch on `value[0]`, no column-type map |
| `cell-codecs.ts` **bare-timestamp→ISO** + **string→Date** helpers | **DELETE** | ValueParser handles ISO-string→Date on write; typed reads return raw epoch (conscious decode-free contract, documented) |
| `cell-codecs.ts` `columnType===undefined` "structural-only SQL decode" branch | **DELETE** | /sql is documented untyped scalars (`runSQLQuery` returns `docStorage.all` verbatim) |
| `cell-codecs.ts` `encodeChecked` rejects (`rejectNumeric/Bool/Ref/RefList/Int-overflow`) | **KEEP → `compile.ts` private `coerceGuard` (~40 LOC, trimmed to zero-FP predicates only)** | **ValueParser is string-gated (`ValueParser.ts:325`)** → non-strings bypass it, store as silent AltText with `isModification:true`, no error field. Live truth table (wire-validation-results.md:92-96). NOT a re-check — the only silent-data-loss channel. **(Reverses proposed-design DELETE.)** |
| `cell-codecs.ts` `LIST_CODECS` (`['L',…]` wrap) | **KEEP → `compile.ts` private `wrapList` (1 line)** | parseStrings does NOT wrap bare arrays; `["A","B"]→ChoiceList→null` (`gristTypes.ts:84` slices List from idx 1). Single-caller → inline, not a file |
| `services/record-grouping.ts` (`groupUpsertRecords`/`groupUpdateRecords`/`transpose`/`homogeneous`/`assertWidths`, ~170 LOC) | **DELETE file → `compile.ts` private `groupUpsert` (~45 LOC) + ~3-line post-group homogeneity assert** | #2193 made `BulkAddOrUpdateRecord` **rectangular not heterogeneous** (`useractions.py:1129`); server grouping is PUT-only (`TableOperationsImpl.ts:80-123`); /apply (kept for error-translation) needs client grouping. Drop `transpose`/separate update path. **KEEP the post-group equal-length assert** — guards the client's OWN grouping correctness, NOT the engine: engine ValueError sees only the final rectangular payload, cannot catch a client union-then-null-fill that silently blanks cells (#17 bug was rectangular, passed the engine) |
| Branded `HomogeneousCols` + `check-brand-casts.sh` | **DELETE** | The brand was scaffolding around `assertWidths`; the surviving ~3-line assert needs no branded type |
| `services/schema-cache.ts` | **DELETE** | Typed reads need no column-type map. `.pyi` synth re-sourced to a single live `_grist_Tables_column` read (§4) |
| `validators/apply-response.ts` + read-after-write verify (#29) | **DELETE / COLLAPSE** to one envelope read | Intent-vs-effect on the wire: `recordIds[i]=[]`/`addRecordIds`/`updateRecordIds`/`isModification` (`useractions.py:1159-1196`, `ActiveDocAPI.ts:34`). Read-back-to-count obsolete |
| `action-serializer.ts` `serializeUserAction` 14-case switch + `serializeUserActions` map-wrapper | **DELETE** | `compile.ts` emits positional tuples DIRECTLY; the `UserActionObject` IR is an unjustified intermediate layer (`useractions.py` @useraction = tuples on the wire) |
| **`undo` mode** in `apply-spec.ts` (`:346` enum, `undoToken`, `applyUserActionsById` call) | **DELETE** | **Not in the brief's 5-tool surface** (§2.4–2.5 = `{docId, spec, validate?}`). Removes the proposed design's undo-justification for `/apply` (replaced by the error-translation fact) |
| Retry layer (`utils/runtime.ts retryWithBackoff` on writes) | **STAYS DELETED** | Raw /apply non-idempotent on transport retry (#32); keyed upsert idempotent by key — no retry, no version guard |
| WS cookie/session/clientId/needReload/reconnect-resync bootstrap | **DELETE** | WS auth = one `Authorization: Bearer` on upgrade (`Authorizer.ts:161-178, 276-279`, same path as REST). Per-call short-lived lane — no stateful session machinery |
| WS per-call **timeout-reject** timer | **NEVER ADD** | No engine timeout contract for `fetchPythonCode`/`getFormulaError`; a speculative timer defends an imagined hang AND risks killing a slow large-doc fetch. Keep reqId→promise map + socket-close rejection (lifecycle) only |
| `CommResponse` **`shouldFork?`/`status?`** widen | **DO NOT ADD** (keep `details?` only) | Surviving WS lane = `fetchPythonCode` + `getFormulaError`-on-/copy; neither is a forkable write, so `shouldFork` can never arrive ("defensive" critique). Keep `details?` — `getFormulaError` tracebacks may populate it (MUST-PROBE-V3) |
| `rest.ts` non-JSON error fallback (`statusText`/`text()`) | **NEVER ADD** | Every v1.7.14 REST error is JSON `ApiError` (`ApiError.ts`); a `statusText` fallback is dead code guarding an impossible engine response |
| `worker.ts`, `wrangler.jsonc`, Cloudflare lane | **DELETE** | Bun-only stdio MCP; no server-side execution target |
| `X-Limit` header / querystring filter-encoding helpers | **DELETE** | filter/sort/limit ride the POST /records/list JSON body |
| ACL pre-flight / "can I write here" probes | **NEVER ADD** | Denials throw `ACL_DENY` loudly pre-engine (`GranularAccess.ts:479/1467`); let it propagate |
| RunPython / eval / code-exec bridge | **NEVER ADD** | UserActions are a closed declarative enum; key-never-near-model is structural |

---

## 4. WHY EACH KEPT MODULE IS NEITHER DEFENSIVE NOR REDUNDANT

- **`index.ts`** — SDK-required MCP stdio registration entrypoint. Engine-orthogonal plumbing.
- **`env.ts`** — Reads the server-held key from env so it never enters the model sandbox; runtime-detect gates `.grist` materialise. The trust-boundary mechanism = the product's core promise.
- **`rest.ts`** — One fetch wrapper, 4 tool callers (>3). Surfaces engine `{error}` verbatim; no retry, no classification, no re-validation, no non-JSON fallback. Minimal correct relay.
- **`ws.ts`** — The only WS lane, **2 callers** (`get-schema` fetchPythonCode, `validate` getFormulaError) — both RPCs unreachable over REST (`ActiveDocAPI.ts:381/447`). Below the 3-caller bar but justified by the *complexity-reduction* escape hatch: it collapses the current 3-layer `withWS`/`withDoc`/`fetchPythonCode` forwarding stack into one `openWsDoc`. Bearer-on-upgrade is the entire auth; no handshake, no timeout, no dispatch.
- **`compile.ts`** — Translates the declarative product surface (the spec DSL = the product's value) into UserAction tuples directly. Absorbs `wrapList` (load-bearing wire encode, 1 caller), `groupUpsert` (heterogeneous→rectangular, required because /apply doesn't group, 1 caller), `coerceGuard` (the silent-AltText reject channel ValueParser's string-gate leaves open), and the schema/data split (engine bundling rule). Each is genuine product/engine work; none guards a condition the engine prevents. The post-group homogeneity assert guards the client's OWN transform, which the engine cannot see.
- **`validate.ts`** — The moat. Load-bearing: ApplyUAResult has no error field, so the `/copy`→replay→typed-`['E']`-scan→`getFormulaError` two-phase is the *only* error-discovery channel. Non-mutating (`getFormulaError` self-checkpoints; `/copy` is throwaway). Separate file justified by the ~95-LOC `/copy`→`DELETE` lifecycle isolation (complexity-reduction escape hatch), not by caller count.
- **5 tool files** — One per product capability; each the thinnest orchestration of engine calls. None guards.

**`.pyi` stub — the dependency-coherence fix the "redundant" critique forced:** the proposed design said "synth over the Python's column annotations" while ALSO deleting `schema-cache.ts` — incoherent, because `fetchPythonCode` returns `@grist.UserTable` Python **without** Choice/ChoiceList `Literal[...]` values or `visibleCol`. **Resolution:** the stub draws `Literal[...]`/Ref enrichment from a single typed `records/list` read of `_grist_Tables_column` `widgetOptions` inside `get-schema.ts` — not a resurrected cache, not a reimplementation of core schema, just one read feeding additive typing the Python lacks. **Gated by MUST-PROBE-S1**: if that one read does not add typing beyond `fetchPythonCode`, the `.pyi` is deleted entirely.

---

## 5. MUST-PROBE LIST (live v1.7.14 facts on `gristlabs/grist:1.7.14`, Bun 1.3 + Node, before building the dependent module)

- **T1 (transport — RESOLVED by source + live, no probe needed):** `PUT /records` returns `ops.upsert()` verbatim = `{recordIds,addRecordIds,updateRecordIds}`, **no `actionNum`** (`DocApi.ts:780`), AND loses the `/apply`-only 500-encoding-error translation (`grist-client.ts:596`, live wire-validation-results.md:57). → keep `/apply` + `compile.ts` `groupUpsert`. **No flip remains.**
- **W1 (bundling — RESOLVED by source):** `_assertOnlyBundledWithSimpleDataActions` throws unconditionally for AddOrUpdate + schema action (`GranularAccess.ts:1533`); AddTable/AddColumn `isDataAction=false`. → `compile.ts` MUST split; cross-batch non-atomic, no rollback.
- **R1 (typed wire):** Live-confirm `cellFormat=typed` tags Ref→`['R',tid,row]`, RefList/Attachments→`['r',…]`, Date→`['d',ts]`, DateTime→`['D',ts,tz]`, ChoiceList→`['L',…]`, error→`['E',…]`; **Bool→JSON `true`/`false`**, **Choice→bare string**; metatables (columns null) fall back to passthrough.
- **R2 (materialise):** `GET /docs/:id/download` returns full `.grist` SQLite AND formula columns are materialised as stored scalars (pandas/sqlite sees computed results).
- **R3 (filter semantics):** Confirm POST /records/list `filter{colId:[vals]}` is equality-set membership only (no operators) — so richer filtering routes through `/sql` (`DocApi.ts:203` confirmed in source; verify no operator surface live).
- **A1 (WS auth):** Confirm WS upgrade accepts `Authorization: Bearer <key>` on the 1.7.14 image (path proven `Authorizer.ts:277`; prior live proof v1.7.13). Re-run openDoc + fetchPythonCode + getFormulaError on **Bun 1.3 AND Node**.
- **S1 (.pyi value):** Confirm the single `_grist_Tables_column` typed read yields Choice/ChoiceList `Literal[...]` + Ref target info that `fetchPythonCode` omits — i.e. the stub adds typing. **If not → delete the `.pyi` synth.**
- **V1 (validate residue):** `DELETE /docs/:copyId` **hard-removes** (vs soft-delete to trash) — validate leaves no residue.
- **V2 (validate freshness):** A `/copy`'d doc, after replaying the spec, has **freshly recomputed** `['E',…]` reflecting the new spec (import triggers full recompute), not stale trunk state. **Gates the moat's correctness.**
- **V3 (error envelope):** `getFormulaError` returns traceback as `fe[3]` in `data`; confirm whether WS `details` (`Client.ts:467`) is populated — drives the `CommResponse` `details?` keep.
- **C1 (coerce-guard zero-FP — re-confirm at 1.7.14):** Re-run the encode truth table on the **1.7.14** image (prior proof v1.7.13): digitless-string→Numeric→AltText, any-string/non-int-number→Ref→AltText, ≥2³¹→Int→AltText, non-empty-string→RefList→AltText, narrow Bool-string set. **Gates `coerceGuard` predicates** — they must stay zero-false-positive (`"$5"`/`"1,234"`/`"0x1F"` must still pass).

---

## 6. BUILD SEQUENCE (each module independently live-testable against `gristlabs/grist:1.7.14`)

1. **`env.ts` + `rest.ts`** — probe T1/R3 facts; test against `GET /orgs`. The transport spine.
2. **`tools/get-workspaces.ts` + `tools/create-document.ts`** — pure passthrough; first end-to-end MCP round-trip; bootstraps a throwaway doc for every later probe.
3. **`ws.ts`** — probe **A1** (Bun + Node, Bearer-on-upgrade, openDoc). Gates 4 and 6.
4. **`tools/get-schema.ts`** — `fetchPythonCode` over `ws.ts`; probe **S1** (does the `_grist_Tables_column` read add typing → keep or delete `.pyi`).
5. **`tools/query.ts`** — probe **R1** (typed tags), **R3** (filter membership), **R2** (materialise). Read path fully live before any write.
6. **`compile.ts`** — probe **C1** (coerce-guard zero-FP on 1.7.14) + **W1** (split confirmed by source). Golden test: heterogeneous upsert → N rectangular `BulkAddOrUpdateRecord`, post-group homogeneity assert trips loudly on a fabricated drift. Schema+data spec → ≥2 batches.
7. **`tools/apply-spec.ts` (apply path only)** — live: keyed upsert idempotency (apply twice → second `isModification:false`/`recordIds` re-resolve), skip accounting (`recordIds[i]=[]`), split non-atomicity surfaced. No retry, no read-back.
8. **`validate.ts` + apply-spec `validate:true`** — probe **V2** (fresh recompute = the moat's correctness gate), **V1** (hard-delete), **V3** (traceback `fe[3]` + `details`). The moat lands last, on a proven read+write+WS substrate.
9. **`index.ts`** — register all 5 tools; full MCP `tools/list` + `tools/call` round-trip on Bun. Gate: `bun run build && bun run check && bun test`.

---

## 7. SELF-ATTESTATION

**No module here is defensive or redundant.** Per-module justification:

- **`index.ts`** — SDK-required registration. Plumbing, not a guard.
- **`env.ts`** — The key-never-near-model trust boundary. Product-core.
- **`rest.ts`** — Verbatim engine-error relay; >3 callers; no retry/classify/fallback.
- **`ws.ts`** — Only path to 3 REST-unreachable RPCs (now 2 in use); collapses a 3-layer forwarding stack (complexity-reduction escape hatch, not caller-count). No handshake/timeout.
- **`compile.ts`** — The spec DSL (product value) → tuples, plus four engine-forced transforms: `wrapList` (wire needs `['L',…]`), `coerceGuard` (the silent-AltText channel ValueParser's string-gate leaves open — **load-bearing, not a re-check**), `groupUpsert` (/apply doesn't group), split (bundling rule). Post-group assert guards the client's own correctness the engine can't see.
- **`validate.ts`** — The moat; the sole formula-error channel (ApplyUAResult has no error field). Non-mutating.
- **5 tool files** — Thinnest orchestration of engine calls, one per capability.

**What I could NOT fully eliminate, stated honestly:**

1. **`ws.ts` sits below the 3-caller bar (2 callers).** It survives on the complexity-reduction escape hatch (collapsing the `withWS`/`withDoc`/`fetchPythonCode` stack), not on caller count. If `.pyi` is deleted at **S1**, `ws.ts` drops to a single caller (`validate.ts`) — at that point fold it into `validate.ts` and delete the file. **This is a probe-gated conditional keep, not an unconditional one.**

2. **`coerceGuard` is the one module that looks defensive and isn't — and I cannot make that obvious without the live evidence.** It *re-checks types the engine also processes*, which is the textbook defensive smell. It earns its place ONLY because `ValueParser.ts:325` is string-gated and the live truth table proves non-strings store as silent, unreported AltText. It is the single module whose justification rests on an *anti-feature* (a gap the engine does NOT close) rather than a feature. I have scoped it to live-proven zero-false-positive predicates to keep it minimal, but it is the one place a future reader will reasonably suspect slop — and the only defense is the `C1` probe staying green. If `C1` ever shows the engine started lookup-on-write or non-string coercion, **`coerceGuard` must be deleted that day.**

Everything else is unconditional: applied every critique delete verdict, inlined every single-caller helper, removed the undo lane and the object-IR serializer, and reversed the proposed design's two errors (deleting `encodeChecked`, and justifying `/apply` by undo instead of by error-translation).
