# CLAUDE.md

## Commands

```bash
bun run build              # tsc → dist/ + regen manifest/README/server.json tool tables
bun test tests             # Full suite (Docker auto-managed by tests/preload.ts)
bun run check              # Format + lint with Biome (writes fixes)
bun run gate               # Definition of done: lint + tsc(src+tests) + strict-mode + apply + tests + tests on Node
bun run compile            # One self-contained binary → build/grist-mcp-server
bun run package [target]   # Binaries + .mcpb per platform → release/ (scripts/package.ts)
bun run grist              # Docker management (see below)
```

**Bun for development, Node or Bun for users.** Bun ≥1.3 runs dev, tests, scripts and the compiled binaries. The npm package runs on Node ≥22.12 (`npx -y grist-mcp-server@latest`; with no tag, npm gives an older Node 2.0.34 and says nothing) and on Bun (`bunx --bun grist-mcp-server`): `dist/bin.js` (from `src/bin.ts`) carries a `node` shebang. `bun run test:node` runs the process tests against the built server under Node. Do not take runtime-dependent answers from `Intl` or from error text: Node renames time zones and hides the reason for a failed `fetch` in `cause`. Building the macOS arm64 binary needs Bun 1.4.1 or newer, because older versions write an invalid signature into it. The binaries are wrapped in a per-platform `.mcpb` (Claude Desktop). `bun.lock` is the only lockfile.

**MCP SDK v2** (`@modelcontextprotocol/server`, `@modelcontextprotocol/client` for tests). `serveStdio(createServer)` is the entry and serves both protocol eras (2025 `initialize`, 2026-07-28 `server/discover`) from the one factory. Tool handlers get `(params, ctx)`; `ctx.mcpReq.signal` is the cancellation signal.

**Definition of done:** `bun run gate` passes (read-only lint, both typechecks, strict-mode + apply-chokepoint lints, full test suite, process tests on Node). No `any` types.

---

## Grist Docker Management

```bash
# Container lifecycle
bun run grist start              # Start with ephemeral port, print env vars (GRIST_URL, GRIST_API_KEY)
bun run grist stop               # Stop container
bun run grist status             # Show URL and API key if running

# MCP Inspector
bun run grist inspect            # GUI mode (web UI)
bun run grist inspect dev        # GUI + hot reload (bun --watch)
bun run grist inspect cli -- --method tools/list
bun run grist inspect cli -- --method tools/call --tool-name grist_get_workspaces
```

---

## Testing

```bash
bun test tests                         # Full suite (boots Docker lazily on first live test)
bun test tests/compile.test.ts         # One file (compile tests are pure — no Docker)
bun test tests --coverage              # Coverage (src-only, thresholds in bunfig.toml)
bun run test:watch                     # Watch mode
SKIP_CLEANUP=true bun test tests       # Keep container running for reruns/debugging
```

A preset `GRIST_URL` + `GRIST_API_KEY` is treated as an external instance (no Docker
management, no teardown). Tests require `dangerouslyDisableSandbox: true` in Bash tool.

---

## Key Paths

- `src/{env,rest,ws,compile,validate}.ts` - the spine: env, REST residue, WS doc lane, pure spec compiler, formula check + validate's fork
- `src/tools/*.ts` - the 5 tools: MCP-free core + exported input/output schemas + `*_TOOL` metadata per file
- `src/index.ts` - the server: `createServer()` + `SERVER_INSTRUCTIONS`; registers each tool concretely (in-process testable)
- `src/bin.ts` - the process shell: old-Node refusal, `.env` guard under Bun, env fail-fast, `serveStdio`, shutdown (covered by spawning; excluded from coverage)
- `tests/mcp-surface.test.ts` - the advertised MCP surface over the in-memory transport (no Docker)
- `scripts/package.ts` - release packaging (compile per target + mcpb pack)
- `.claude/research/v6-probe-results.md` - live wire-fact locks
- Grist behaviour and how to read its source: Invoke `grist-reference` skill

---

## Tool Patterns

Each tool file exports four things; `src/index.ts` wires them:

```typescript
export const QuerySchema = z.strictObject({ ... })        // audited input surface (strict)
export const QueryOutputSchema = z.object({ ... })        // declared outputSchema; the report type derives from it
export async function runQuery(env: GristEnv, params: QueryParams): Promise<QueryOutput>
export const QUERY_TOOL = { name, title, description, annotations, purpose }
```

index.ts registers each tool with `toolConfig(meta, input, output)` and wraps the core in
`call(meta, ctx, run)`, which publishes the report as `structuredContent` + the same JSON as
text, turns a throw into an `isError` result prefixed by the tool name, and attaches
`ctx.mcpReq.signal` as `env.signal` for read-only tools only (it drops the socket).
`runApplySpec(env, params, signal)` takes the signal as its own parameter, and only apply mode
reads it: an apply the client stops waiting for stops before its next write and is rolled back on
its still-open socket. Validate and undo mode and `grist_create_document` run to completion. `call()` writes the
recovery facts of an undelivered report (`RECOVERY_KEYS`), or the error, to stderr; for validate mode,
which commits nothing, only an error. An apply or an undo has no timeout, so one hung on an unresponsive
Grist holds the process until a second SIGTERM or a SIGKILL, and either kills a write part-way;
`grist_create_document` times out after 30 seconds, and the document may exist.
The undo token is single-use and must be exactly one bundle. `runUndo` checks both in the
document's last 100 actions and refuses when the token's newest action is older than those or
access rules hide the history. Not caught: a token cut or merged at a point older than the window
(refusing it would refuse any token of more than 100 applies at birth), and an undo that lands
between another undo's history read and its write. Refused though genuine, on a document with a
volatile formula (`NOW`, `RAND`), because Grist can store its new value as an action even when it
refuses the write: after a refused undo or rollback that action reads as an undo of the token, and
after a denied operation whose rollback was refused it links to the token's last action.

Cores are MCP-free (take `GristEnv`, return a plain JSON report) — tests call them
directly; only index.ts speaks MCP. WS is THE doc lane (`withDoc` opens one socket per
document, so a validate opens two: the document's and its fork's); REST is the irreducible residue
(home API, the worker lookup, /sql, typed reads, fork DELETE). Every engine write in apply-spec goes through the session recorder —
`lint:apply` enforces this.

A record action on an ordinary table ends its engine call in a document with a recalculating trigger column, because Grist
keeps a value given to one only until the call's next action and, after a refusal, recalculates the rows
the call had reached; and in any document when it adds rows to a table with a trigger formula, which
Grist, after a refusal, would run later on the next rows with the same ids. A type conversion, and a removal whose undo would
run a trigger formula, have a call of their own because the tool reads the cells first; consecutive
writes to on-demand tables share calls as far as they can, because Grist undoes several such calls in
the wrong order, and no other write joins them, because Grist can fail a call that holds both.
Each call is one action in the document's history, and one token covers them all. The recorder refuses
a spec's 1,001st write, and the spec is rolled back, because Grist can drop all but a document's last
1,000 actions. An apply is sent once more when Grist fails it with "no active bundle" and the `openDoc`
log shows that it was not stored; an undo is never sent again.

Apply and validate run one walk, `runSpec`, so what one refuses the other refuses, but for whether
the caller may make the change: they own the fork, so a viewer, or an editor a rule blocks,
can get `ok: true` and be refused by apply. `runApply` wraps it in the undo bundle and the rollback; `runValidate`
runs it on a throwaway fork (`onFork`) with neither. The recorder hands every write's change messages
(`ApplyResult.changes`) to a `FormulaCheck` (`src/validate.ts`), which keeps the cells the spec put in
error and reads back only the columns whose formula it changed. Grist can store a write
and send `{ error }` in place of its changes, so a missing `changes` never means a failed write, only an
incomplete check.
Validate with no operations reads every table but the on-demand ones into the same check. A check that could not see everything sets
`formulaCheckIncomplete`, and then validate is never `ok`.

**Tool naming:** `grist_{verb}_{noun}`

---

## Validation Rules

- **DocId:** Base58, 22 chars, excludes `0OIl`
- **TableId:** UPPERCASE start, Python identifier, no Python keywords
- **ColId:** Python identifier, no `gristHelper_` prefix

---

## Critical Gotchas

1. **UserAction format** - `[["AddTable", ...]]` not `{actions: [...]}`
2. **visibleCol** - Top-level property, NOT in widgetOptions
3. **Natural formats** - Users provide `["a","b"]` not `["L","a","b"]`
4. **Import extensions** - Use `.js` even for `.ts` files (Node16 ESM)

---

## Testing Philosophy

- Pure tests for compilation, validation, encoding (compile.test.ts runs in ms, no Docker)
- Live tests against real Grist for anything that touches the wire — release notes are
  not contract; wire facts get locked as regressions (see transport.test.ts)
- Test natural formats, not internal encoding
- Fixtures go through REST helpers (tests/helpers.ts), never through the code under test

---

## Code Simplicity: Anti-Slop Rules

### Decision Rules: When NOT to Write Code

1. **3-line test**: If the abstraction saves <3 lines per call site, inline it
2. **Single-caller test**: If only one place uses it, inline it there
3. **Abstraction ladder**: Each layer must justify 3+ callers OR significant complexity reduction

### Anti-Patterns to Avoid

| Pattern | Problem | Fix |
|---------|---------|-----|
| Duplicate accessor helpers | `getLimit(p)` and `getOffset(p)` doing the same thing | Single generic or inline `p.limit ?? DEFAULT` |
| Try-catch nesting | Multiple try-catches for validation steps | Single boundary try-catch, let errors propagate |
| Thin service wrappers | 1-2 line methods that just call client | Use client directly |
| Config objects for 2 params | `interface Options { a: string; b: number }` | Named parameters |
| Helper for single transform | `formatX()` used once | Inline the transform |

### Good Patterns to Replicate

| Pattern | Example | Why |
|---------|---------|-----|
| Discriminated unions | `Operation` in `src/compile.ts` | One `op` tag per operation; the compiler checks every `switch` is exhaustive |
| Schema-derived types | `QueryOutput = z.infer<typeof QueryOutputSchema>` in `src/tools/query.ts` | The report type and the advertised `outputSchema` cannot drift apart |
| Scoped resources | `withDoc` in `src/ws.ts` | One socket per document, closed in `finally`, so no caller can leak one |
| One chokepoint, enforced | the session recorder in `src/tools/apply-spec.ts`, checked by `scripts/check-apply-chokepoint.sh` | Every engine write joins the undo bundle because there is only one place to write from |
| Pure before the wire | `compileOps` in `src/compile.ts` | Refusals happen in milliseconds, in tests that need no Docker |

### Pre-Commit Checklist

Before adding any abstraction, answer these:

1. **Who else will use this?** If answer is "maybe someone", delete it
2. **Does this hide complexity or just move it?** Moving isn't simplifying
3. **Can I delete this and inline at call sites?** If yes, do that
4. **Am I adding this "for consistency"?** Consistency isn't a feature
5. **Would a new contributor understand this?** If it needs a comment explaining why it exists, reconsider
6. **Is this solving a problem I have or one I imagine?** Only solve real problems

### Error Message Format

Error messages must be actionable:

```
✗ "Invalid column type"
✓ "Column 'Status' has type 'Choice' but received number. Use string value like 'Active' or 'Pending'"
```

Include: what failed, why, and how to fix it.

### Code Smell Quick Reference

| Smell | Symptom | Action |
|-------|---------|--------|
| Premature abstraction | <3 call sites | Inline and wait |
| Config explosion | Options interface growing | Split into separate functions |
| Layer for layer's sake | Service that just calls another service | Remove the layer |
| "Flexible" code | Lots of optional params/flags | Make separate focused functions |
| Comment explaining existence | "This helper is used because..." | Delete helper, inline code |

---

## Agent Usage

| Task | Action |
|------|--------|
| MCP tools | Invoke `mcp-builder` skill |
| Zod schemas | Fetch https://zod.dev/llms-full.txt |

**Zod docs:** Fetch https://zod.dev/llms-full.txt (LLM-optimized)

---

## Documentation

- Tool descriptions: the schema `.describe()` texts + `*_TOOL` metadata in each tool file
- Grist behaviour that its own docs leave out: Invoke `grist-reference` skill
- Build generates manifest.json and README tools table from the tool files (scripts/generate.mjs)
