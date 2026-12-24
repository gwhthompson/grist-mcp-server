# v6 Clean-Slate Rebuild — Optimum Plan (WS-maximal, source-verified)

## Context

`.claude/research/v6-rewrite-plan.md` (branch `v6-clean-slate`, off gate-green `6833eda`) defines the Bun-native rewrite. This plan supersedes it after (a) validating it against the actual tree (10,322 src LOC / 13,192 test LOC) and (b) a **full sweep of the grist-core WS Comm surface at v1.7.14** — confirmed the latest release (published 2026-05-28; checked 2026-06-10). Every claim below has file:line grounding in v1.7.14 source.

The sweep answers "what can WS achieve" decisively, and it tightens the architecture into one coherent rule:

> **WS is THE doc lane. One socket per tool call: `openDoc` hands you every `_grist_` meta table + an action log for free, then all doc-scoped work (writes, undo, fork, validate scan, schema, tracebacks) flows over that socket. REST is exactly the irreducible residue: home API, `/sql`, typed reads, `/download`, `DELETE /docs/:id`.**

### What the source sweep changed (vs the prior plan)

1. **`openDoc` returns all `_grist_` meta tables in one call** (`DocListAPI.ts:72-82` — `doc: {tableId: TableDataAction}`). Kills the planned "one typed REST metatable read" everywhere: pages' `set_layout` section reads, `create_page` tableRef resolution, and get-schema/.pyi enrichment all read from the already-open doc handle. schema-cache stays dead with no REST replacement needed.
2. **Validate lane: WS `fork()` replaces REST `/copy`** (`ActiveDoc.ts:1844-1901`, `DocWorker.ts:146`, viewers role). Fork = local file copy + 1 DB row, **no workspace** (`HomeDBManager.ts:2762-2775`) — the tool's `workspaceId` param for validate dies. Creator is auto-owner (`HomeDBManager.ts:4116-4150`); formulas recompute normally; `DELETE /docs/:forkId` is hard-delete, no trash (`HomeDBManager.ts:1981-1995`); Housekeeper GCs leaked forks after 30 days (`Housekeeper.ts:33,175-196`).
3. **The validate error-scan needs zero schema**: raw WS `fetchTable` error cells are self-describing `['E',name,msg,details?]` (`objtypes.py:261-302`), identical raw vs typed. Scan = `Array.isArray(v) && v[0]==='E'`. The REST typed-scan leg of validate dies.
4. **Whole-spec atomic undo via bundling**: `startBundleUserActions` auto-chains `linkId` across applies on the docFD (`Sharing.ts:78-80,217`); undoToken = the returned `{actionNum, actionHash}` pairs; `applyUserActionsById(nums, hashes, undo:true)` undoes the lot **as one history action** with **enforced hash verification** (`ActiveDoc.ts:1657-1664`). Same call serves compensating rollback on mid-spec failure. REST structurally cannot do this — `/apply` takes a bare action array, no options channel (`DocApi.ts:188-191`), and no REST undo endpoint exists.
5. **Critical wire-trap: `parseStrings` defaults differ by transport.** REST `/apply` defaults true; WS `applyUserActions` defaults **false** (`ActiveDoc.ts:1617-1620`, `ValueParser.ts:341-365`). Our WS client must pass `parseStrings: true` explicitly or even `"5"` → Numeric stores as AltText. Confirmed string-gated (`ValueParser.ts:325-327`) — coerceGuard remains load-bearing on every transport.
6. **WS error envelope ≥ REST**: `{reqId, error, errorCode?, details?, status?}` (`CommTypes.ts:26-44`); REST `/apply` sandbox errors are unwrapped 500s. Downgrades the old "REST error-translation" concern; one live lock (A2) remains.
7. **WS API-key calls are metered like REST** since 1.7.x (shared `DocApiUsageTracker`, parallel cap per doc, `DocWorker.ts:230-246`) — validate's per-error `getFormulaError` loop runs sequentially.
8. **Rejected after evaluation**: `PUT /records` server-side upsert grouping (loses bundling/undo coherence; still silent-AltText; one op of 17 — client `groupUpsert` stays, ~45 LOC); `useQuerySet` (subscription lifecycle for equality-only filters); REST `/tables`+`/columns` CRUD (compile to the same UserActions, shape-only validation); WS `DocListAPI` home methods (zero call sites in hosted core — home API is REST-irreducible, `FlexServer.ts:1611-1613` registers only `openDoc`).
9. **Raw-read ambiguity confirmed** — query's REST typed lane is justified: 5 of 12 column types are wire-ambiguous in raw `fetchTable` (Date/DateTime bare numbers, Ref bare int, RefList/Attachments both `['L',ints]`); `cellFormat=typed` is the server doing the decode we refuse to rebuild client-side (`DocApiUtils.ts:190-207`, `gristTypes.ts:68-92`).

### Carried over from prior validation (unchanged)

- **Undo stays** (v6-plan reversal of the blueprint cut) — now cheaper via bundling.
- **Pages ops are shipped** (9 green tests) and are read/apply-interleaved orchestrations → `tools/pages.ts`, not `compile.ts`.
- **Keep**: coerceGuard, groupUpsert + homogeneity assert (#17), spec compiler → direct tuples, validate moat, Zod spec DSL (`.describe()` text is product surface).
- **Delete**: grist-client (axios), schema-cache, action-builder IR + action-serializer, apply-response/#29 apparatus, decode tables, brands + brand scripts, response-cache, rate-limiter, error hierarchy, formatter layer, registry/factory/server.ts, 412-LOC widget-options schema (→ ~30 LOC structural guard).
- **Bun-only, 3.0.0** (`engines: {"bun": ">=1.3"}`, `#!/usr/bin/env bun`; `bunx` works, `npx` fails loudly). Native WebSocket-with-headers and `bun:sqlite` are Bun-only by construction.

## Target module tree (~1,400 LOC, 12 files)

```
src/
  index.ts            ~40   MCP stdio server, 5 tools
  env.ts              ~25   Bun.env → {apiKey, baseUrl}; runtime detect; NOTE: openDoc needs org
                            context from hostname (Comm.ts:253-258) — baseUrl must carry org for multi-org hosts
  ws.ts              ~190   one socket per tool call: connect (Bearer upgrade, Authorizer.ts:277-280;
                            dedupe the dup clientConnect, Client.ts:364-371; no heartbeat obligations)
                            → openDoc (exposes meta tables) → call → closeDoc. Methods: applyUserActions
                            (parseStrings:true default), applyUserActionsById, fork, fetchTable,
                            getFormulaError, fetchPythonCode, startBundle/stopBundle, waitForInitialization
  rest.ts             ~50   fetch: home API, /records/list?cellFormat=typed, /sql, GET /download→Bun.write,
                            DELETE /docs/:id (fork cleanup — no WS delete exists)
  compile.ts         ~280   13 non-pages ops → UserAction tuples directly; private groupUpsert, coerceGuard,
                            wrapList, schema/data split, widgetOptions structural guard
  validate.ts         ~75   ws.fork → openDoc(forkId) → bundled replay → fetchTable scan v[0]==='E'
                            (schema-free) → getFormulaError per hit (sequential) → rest DELETE in finally.
                            No workspaceId param. Fork-of-fork rejected by engine (ActiveDoc.ts:1863) →
                            clear error if target doc is itself a fork
  tools/
    apply-spec.ts    ~360   Zod spec DSL (~220) + orchestration; startBundle → batches → stopBundle;
                            undoToken = [{actionNum, actionHash}]; modes apply/validate/undo;
                            undo + compensating rollback = one applyUserActionsById(nums, hashes, true)
    pages.ts         ~210   create_page 3-phase retValue threading, rename/remove_page, set_layout;
                            tableRefs + live section reads from openDoc meta tables (zero REST)
    query.ts         ~100   REST typed reads + private marker decode, /sql, bun:sqlite materialize
    get-schema.ts     ~70   fetchPythonCode + openDoc meta on one socket (+~25 .pyi iff S1)
    get-workspaces.ts ~35   REST home API (irreducible)
    create-document.ts ~30  REST home API (irreducible)
```

## Test strategy: dual-runner, tests move with their subject

Vitest-on-Node cannot import Bun-only modules (WS headers, `bun:sqlite`), and vitest-under-Bun is unsupported upstream — so the runner move happens at **step 0**, not step 9:

- New harness `tests/v6/` (renamed `tests/` at step 8): `bunfig.toml` `[test] preload`; preload ports `globalSetup.ts`+`setup.ts` (one process — no provide/inject; lazy `ensureGrist()` so pure tests skip Docker; `scripts/grist-docker.ts` is plain node:child_process, Bun-compatible). Port `custom-matchers.ts` once (`expect.extend` works; `declare module 'bun:test'`). Add `bun-types`.
- Integration anchors use zero `vi.*` (verified): per-file port = `'vitest'`→`'bun:test'` + drop `inject()`. The 3 `vi.mock` users are all doomed files — never ported.
- Legacy vitest suite shrinks monotonically; each tool's tests port in the same commit the tool flips; wholesale delete at step 8.
- **Gate, steps 0–7**: `npm run check && npx tsc --noEmit && npm test && bun test tests/v6` (as `npm run gate`). **Step 8+**: `bun run check && bunx tsc --noEmit && bun test`.

**Disposition** — Port (anchors): `pages-ops.test.ts` (9), `apply-spec.test.ts` (#17 regression), `apply-spec-validate-display-undo.test.ts`, `query.test.ts`, `get-schema.test.ts`, `get-workspaces`/`create-document`, coerceGuard truth table + `record-grouping.test.ts` → `tests/v6/compile.test.ts`, layout-schema cases, `python-emit` iff S1. Validate-lane assertions update from /copy to fork semantics. **Dies with subject (step 8)**: ~37 of 42 unit files ≈ 9,300 LOC (grist-client, schema-cache, action-builder ×3, apply-response + verification errors, rate-limiter, response-cache, error-class suite, column-resolver ×2, formatter/next-steps/pagination, registry, api-responses/brands, most widget-options, misc utils). End-state corpus ≈ 3,000 LOC.

## Ordered steps (every step green on `gristlabs/grist:1.7.14`)

**Step 0 — Bun harness + probes (no src changes).** `bunfig.toml`, `tests/v6/preload.ts`, ported helpers, live smoke test. MCP-SDK-stdio-under-Bun spike. Probes (live, on 1.7.14, recorded in `.claude/research/`):
- **A2** WS sandbox-error envelope for a known-bad action (source says `{error, details}` — lock the text shape assertions will use)
- **A3** bundle semantics: startBundle → 2 applies → stopBundle → `applyUserActionsById(nums, hashes, true)` undoes both as one history action; hash mismatch throws
- **V4** fork lane: `fork()` → openDoc fork → apply → raw `fetchTable` shows `['E',...]` for a bad formula → `getFormulaError` traceback → REST DELETE hard-removes
- **P1** `parseStrings:true` over WS matches REST parsing; omitted → `"5"`→Numeric stores AltText (confirms the trap)
- **S1** (simplified): does `_grist_Tables_column.widgetOptions` from openDoc meta add `Literal[...]`/Ref typing beyond `fetchPythonCode`? → keep/delete `.pyi`
Add CI job `test-v6-bun`. Gate: dual.

**Step 1 — Transport spine.** `src/rest.ts`, `src/ws.ts`, `src/env.ts`; old code untouched. Live bun tests: REST GET/POST/DELETE; WS connect (Bearer, dup-clientConnect dedupe) → openDoc (meta tables exposed) → fetchPythonCode → getFormulaError → applyUserActions(parseStrings:true) → applyUserActionsById round-trip; error-envelope assertion (A2 baked into the suite). Gate: dual.

**Step 2 — `compile.ts` + golden tests** (pure, no Docker, before any tool flips): 13 op emitters → tuples, private groupUpsert/coerceGuard/wrapList/split/widget-guard. Golden: coerceGuard zero-FP truth table (`"$5"`/`"1,234"` pass; digitless→Numeric, string→Ref, ≥2³¹→Int reject), heterogeneous upsert → rectangular batches, homogeneity assert trips on fabricated drift, schema+data → ≥2 batches. Isolates the #17-class risk before any wire. Gate: dual.

**Step 3 — `validate.ts` standalone** (fork-based, per V4), driven by live bun tests with hand-built batches; apply-spec untouched. Sequential getFormulaError (WS metering). Gate: dual.

**Step 4 — apply-spec flip: all modes, all 17 ops incl. pages, one green-gated step.** Forced atomicity: once apply-spec imports ws.ts, its 3 integration files move to bun together. Commit sequence: (a) data/schema ops on compile+ws with session bundling, (b) `tools/pages.ts` — retValue threading via WS retValues; tableRefs + set_layout sections from openDoc meta (replaces `schemaCache.getPageSections`), (c) undo: undoToken = bundled `[{actionNum, actionHash}]`, undo mode + compensating rollback = one `applyUserActionsById(..., true)`, (d) wire validate.ts (validate mode loses its workspaceId param — tool schema updated), (e) move 3 integration files to `tests/v6/`. Update `lint:apply` allowlist. Gate: dual.

**Step 5 — query flip.** REST typed reads + private marker decode (closed tag set), `/sql`, `bun:sqlite` materialize. Port `query.test.ts`.
**Step 6 — get-schema flip.** One socket: openDoc meta + fetchPythonCode; S1-decided `.pyi`. Port tests.
**Step 7 — home tools + bootstrap.** get-workspaces/create-document on rest.ts; new `index.ts`/`env.ts`; registry/factory/server.ts off the live path; bun stdio round-trip test (spawn `bun src/index.ts`, SDK `tools/list` + one call). Vitest integration project now empty. Gates 5–7: dual.

**Step 8 — Bulk delete + CI flip (one commit-series).** Delete manifest src + ~37 dead unit files + vitest config/deps + axios + brand/vendor scripts; `tests/v6/` → `tests/`; CI: single `bun test` job replaces test-unit/test-unit-bun/test-integration, lint/typecheck on bun; `engines` → bun; coverage via `bun test --coverage` (lcov → Codecov). Gate: `bun run check && bunx tsc --noEmit && bun test`.

**Step 9 — Packaging + ship review (#14).** `bun build --compile` smoke; per-platform compiled-binary `.mcpb` release artifacts; npm stays source-run-under-bun; version 3.0.0; regen manifest/README from ALL_TOOLS; **CRM e2e proof** (build CRM, force mid-spec failure, one-call compensating rollback leaves doc clean); live Claude Code/Desktop check before tagging. Gate: step-8 gate + bundle + e2e.

## Risk register

| # | Risk | Mitigation |
|---|---|---|
| 1 | bun:test gaps vs vitest | `vi.mock` users all die unported; env via preload; per-test `{retry:1}` for Docker flakes; budget ½ day at step 4 |
| 2 | Docker lifecycle under bun test | preload run-scoped beforeAll/afterAll; lazy `ensureGrist()`; existing container-reuse + SIGINT cleanup is Bun-compatible |
| 3 | MCP SDK stdio under Bun / `--compile` bundling | step-0 spike; step-7 spawn round-trip; step-9 compile smoke; pre-tag live check |
| 4 | Bun-only npm + multi-platform mcpb (~50–60 MB/binary) | 3.0.0 major; engines+shebang; per-platform `.mcpb` artifacts; validate `mcpb pack` size at step 9 |
| 5 | WS metering (shared per-doc parallel cap, 429s) | sequential getFormulaError; one socket per tool call; no fan-out applies |
| 6 | Fork edge cases | fork-of-fork rejected by engine → clear error when target is a fork; leaked forks GC'd in 30 days; DELETE is REST (no WS delete) — keep in `finally` |
| 7 | parseStrings WS default-false trap | P1 probe + golden integration assertion; `ws.applyUserActions` hardcodes `parseStrings:true` |

## Definition of done

`bun run check` · `bunx tsc --noEmit` · `lint:strict-mode`/`apply` · **`bun test`** green on 1.7.14 incl. all anchors (9 pages tests, #17 regression, bundled-undo, fork-validate, coerceGuard truth table); no `any`; 5 tools live over stdio under Bun; CRM e2e proof passes; axios + vitest gone; compiled binary builds; end-state ~1,400 src LOC / ~3,000 test LOC (net −~8,900 / −~10,000).
