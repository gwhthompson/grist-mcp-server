# v6 clean-slate rewrite — concrete, validated plan

Branch `v6-clean-slate` (off `6833eda`, the gate-green v5 + #32 + 1.7.14-pin snapshot). Target: grist-core **v1.7.14**, **Bun-native**, **WS engine lane + REST read/file lane**. Every fact below is grounded in v1.7.14 source (`gh api …?ref=v1.7.14`), the Bun docs, or the existing tested code — not inferred. Companion: `clean-slate-blueprint.md`.

---

## 1. Locked decisions (with grounding)

**Strategy — transform-in-place, green at every step (not from-scratch).** The audit proved the risk-bearing core (`coerceGuard`, upsert grouping, undo, validate, the spec compiler) is load-bearing and live-debugged (the #17/#22/#23 silent-data-loss class). Regenerating it blind reintroduces those bugs. We migrate tool-by-tool onto new Bun-native transport, keep the suite green throughout, then bulk-delete the orphaned machinery.

**Runtime — Bun-native** (validated against bun docs):
| Need | Bun API | Doc |
|---|---|---|
| Local `.grist` query (the read-as-DB moat) | `import { Database } from "bun:sqlite"` | bun.com/docs/runtime/sqlite.md |
| WS Comm spine (no `ws` dep) | global `WebSocket` w/ `{ headers: { Authorization } }` — **verified on Bun** at `grist-ws.ts:52-92` | bun.com/docs/runtime/http/websockets.md |
| REST + `.grist` download (no axios) | global `fetch`; `Bun.write`/`Bun.file` | bun.com/docs/runtime/networking/fetch.md |
| Env, tests, binary | `Bun.env`; `bun test`; `bun build --compile` | …/environment-variables, …/test, …/bundler/executables |

**Transport — WS = engine lane, REST = typed-read + file/home lane** (each grounded per-operation):
| Operation | Lane | Grounded reason |
|---|---|---|
| writes · undo · compensating-rollback | **WS** `applyUserActions` / `applyUserActionsById` | rollback is WS-only (`ActiveDoc.ts:1671` "Undos are best effort"); same engine path, richer error envelope |
| validate (`getFormulaError`) · schema (`fetchPythonCode`) | **WS** | no REST equivalent |
| typed record reads | **REST** `/records/list?cellFormat=typed` (`DocApi.ts:289`) | self-describing; WS `fetchTable` returns raw whole-table `TableDataAction` (`ActiveDoc.ts:1380`) needing type-aware decode + `useQuerySet` drags subscription lifecycle |
| arbitrary SQL · `.grist` download · home API | **REST** (+ `bun:sqlite` on the download) | no doc-Comm equivalent |

**Undo stays** (the blueprint had wrongly cut it; it's the rollback safety for CRM-scale builds). **No idempotency on `/apply`** (`DocApi.ts:258`) → no retry, no version guard.

**Keep (load-bearing, not defensive):** `coerceGuard` (zero-FP silent-AltText reject — `ValueParser.ts:325` is string-gated, so non-strings store as silent AltText; live-proven C1), upsert `groupUpsert` + homogeneity assert (#2193 per-row is PUT-only/`useractions.py:1129`; `/apply` needs client grouping), `validate` fork lane, the spec compiler.

**Delete (bounded manifest):** cell-codec decode tables, `action-serializer` 14-case IR, `schema-cache`, branded `HomogeneousCols` + brand-check, apply-response/`#29` verify apparatus, the dead Cloudflare worker + retry lanes, querystring filter helpers, axios + `ws` deps.

---

## 2. Target module tree (~11 files, ~900 LOC end-state)

```
src/
  index.ts          ~40   MCP stdio server (@modelcontextprotocol/sdk) over process.stdin/stdout; register 5 tools
  env.ts            ~25   Bun.env → {apiKey, baseUrl}; runtime detect (Code/Cowork vs Desktop)
  ws.ts            ~160   WS engine spine — native WebSocket {headers:Bearer}; openDoc→docFD; reqId→promise;
                          applyUserActions, applyUserActionsById (undo), getFormulaError, fetchPythonCode; open→call→close
  rest.ts           ~50   native fetch — home API, /records/list?cellFormat=typed, /sql, /copy, GET /download (→Bun.write)
  compile.ts       ~165   spec → UserAction tuples (direct); private groupUpsert, wrapList, coerceGuard, schema/data split
  validate.ts       ~95   validate:true — rest /copy → ws applyUserActions(fork) → rest typed-scan ['E'] → ws getFormulaError → rest DELETE
  tools/
    get-workspaces.ts ~35  rest home API
    create-document.ts ~30 rest home API
    get-schema.ts     ~70  ws fetchPythonCode + .pyi (additive typing from one typed _grist_Tables_column read)
    query.ts         ~100  rest /records/list (typed) + private marker-decode OR /sql; + bun:sqlite local-DB materialize
    apply-spec.ts    ~120  compile → ws applyUserActions batch; undoToken; modes apply/validate/undo
```
Marker decode and the bun:sqlite open/query are private to `query.ts` (single-caller → inline, per anti-slop).

---

## 3. Ordered, green-gated steps (each ships the full suite green on `gristlabs/grist:1.7.14`)

0. **Probe** — live-lock the wire facts on 1.7.14 (§4). Gates everything downstream.
1. **Transport spine** — build `rest.ts` (fetch) + `ws.ts` (engine lane) as new modules; live unit tests (a `rest` GET; an `openDoc`+`fetchPythonCode`+`getFormulaError` over `ws`, on **Bun**). Old client untouched.
2. **`compile.ts`** — port `groupUpsert`/`wrapList`/`coerceGuard`/split into one module; golden tests (heterogeneous upsert → rectangular batches; coerceGuard zero-FP; schema/data split; homogeneity-assert trips on fabricated drift).
3. **Migrate `apply-spec`** onto `ws.applyUserActions` + `compile` + `validate` + `applyUserActionsById` undo. Existing `apply-spec.test.ts` (incl. compensating-undo) passes.
4. **Migrate `query`** onto `rest` `/records/list?cellFormat=typed` + marker-decode / `/sql` + `bun:sqlite` materialize. `query.test.ts` passes.
5. **Migrate `get-schema`** onto `ws.fetchPythonCode` + typed metatable read (gated on S1 — drop `.pyi` if it adds no typing).
6. **Migrate `get-workspaces` + `create-document`** onto `rest`.
7. **`index.ts` + `env.ts`** — rewire bootstrap; `Bun.env`.
8. **Bulk-delete** the orphaned machinery (§1 delete-manifest) + drop axios/`ws` deps. Full gate green — safe because everything is migrated.
9. **Bun-native tooling** — vitest → `bun test`; `bun build --compile` smoke (single-file binary for `.mcpb`/Desktop).
10. **Regen + ship review (#14)** — manifest/README from ALL_TOOLS; the CRM e2e proof (build a CRM, force a mid-spec failure, show compensating-undo leaves the doc clean).

---

## 4. Live-probe gates (run on `gristlabs/grist:1.7.14`, Bun + Node)

- **R1** typed-read shapes: `Ref→['R',…]`, `Date→['d',ts]`, `DateTime→['D',ts,tz]`, `RefList→['r',…]`, `ChoiceList→['L',…]`, `error→['E',…]`, `Bool→true/false`, `Choice→string`.
- **R3** `POST /records/list` (`DocApi.ts:289`) filter body shape; confirm equality-set (richer filters → `/sql`).
- **A1** WS `Bearer` upgrade + `openDoc`/`fetchPythonCode`/`getFormulaError`/`applyUserActions`/`applyUserActionsById` on **Bun 1.3 and Node**.
- **R2** `GET /download` returns a `.grist` SQLite with formula columns materialised (`bun:sqlite` reads computed values).
- **S1** the `_grist_Tables_column` typed read adds `Literal[…]`/Ref typing beyond `fetchPythonCode` — else delete the `.pyi`.
- **V2** a `/copy`'d fork recomputes `['E']` for the new spec (gates the moat's correctness).
- **C1** (already green via existing FM4 suite on 1.7.14): coerceGuard zero-FP — digitless→Numeric/string→Ref/2³¹→Int reject; `"$5"`/`"1,234"` pass.

---

## 5. Definition of done

`bun run build` · `check` · `lint:strict-mode`/`brands`/`apply`/`vendor` · **`bun test`** all green on `1.7.14`; **no `any`**; the 5 tools verified live; the CRM e2e proof passes (build + mid-spec-fail + clean compensating-undo); axios and `ws` deps gone; single-file `bun build --compile` binary builds; end-state ~900 LOC, net-negative vs today.
