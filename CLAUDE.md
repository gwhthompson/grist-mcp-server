# CLAUDE.md

## Commands

```bash
npm run build              # Compile TypeScript (production target: Node)
npm test                   # Full test suite (Docker auto-managed)
npm run check              # Format + lint with Biome
npm run lint:strict-mode   # Audit tool input schemas for Anthropic strict-mode compatibility
npm run grist              # Docker management (see below)
```

**Bun is supported as a dev runtime.** `bun install`, `bun run test:unit`, `bun run dev` all work. CI matrix tests both Node 20+ and Bun 1.3.x. Production artifact stays Node-compatible (`dist/` via `tsc`) for npm/MCPB/Cloudflare Workers reach. `bun.lock` is committed alongside `package-lock.json`.

**Definition of done:** `npm run build && npm run check && npm test` all pass. No `any` types.

---

## Grist Docker Management

```bash
# Container lifecycle
npm run grist start              # Start with ephemeral port, print env vars
npm run grist stop               # Stop container
npm run grist status             # Show URL and API key if running

# MCP Inspector
npm run grist inspect            # GUI mode (web UI)
npm run grist inspect dev        # GUI + hot reload (tsx)
npm run grist inspect cli -- --method tools/list
npm run grist inspect cli -- --method tools/call --tool-name grist_list_tables
```

---

## Testing CLI Args

All test variations use CLI args (no dedicated scripts):

```bash
npm test                               # Full suite
npm test -- tests/unit                 # Unit tests only
npm test -- tests/contracts            # Contract tests
npm test -- --coverage                 # Coverage report
npm test -- --reporter=verbose         # Verbose output
npm test -- --ui                       # Browser UI
npm run test:watch                     # Watch mode
npm run test:watch -- tests/unit       # Watch unit tests
SKIP_CLEANUP=true npm test             # Keep container for debugging
```

Tests require `dangerouslyDisableSandbox: true` in Bash tool.

---

## Key Paths

- `src/registry/types.ts` - ToolDefinition interface and annotation presets
- `src/registry/tool-definitions.ts` - ALL_TOOLS aggregator
- `src/tools/*.ts` - Tool implementations with co-located definitions
- `src/schemas/` - Zod validation schemas
- Grist API reference: Invoke `grist-reference` skill

---

## Tool Patterns

`executeInternal()` returns raw data. `formatResponse()` wraps it.

```typescript
// Standard pattern (95% of tools)
protected async executeInternal(params: Input): Promise<Output> {
  return { success: true, data: await this.client.getData() }
}
// Base class handles formatting
```

Never return MCPToolResponse from executeInternal - causes double-wrapping.

**Tool naming:** `grist_{verb}_{noun}`

**Annotations:** Use presets from tool-definitions.ts (READ_ONLY, WRITE_SAFE, WRITE_IDEMPOTENT, DESTRUCTIVE)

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

- Prefer unit tests for preprocessing, validation, formatting
- Integration tests only for workflows requiring actual Grist
- Test natural formats, not internal encoding
- `cell-values.ts` helpers are for verifying Grist responses, not simulating input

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
| Branded types | `src/schemas/common.ts:107-138` | Compile-time safety, zero runtime cost |
| Fluent builders | `src/tools/utils/next-steps.ts:25-114` | Replaces if-spaghetti with chainable methods |
| Specialized factories | `src/tools/factory/define-tool.ts:100-150` | Not mega-factories; better type inference |
| Discriminated unions | `src/tools/manage-records.ts:50-126` | Type-safe action handling |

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
| Complex types | Invoke `typescript-pro` agent |

**Zod docs:** Fetch https://zod.dev/llms-full.txt (LLM-optimized)

---

## Documentation

- Tool docs: `tool.docs` in each tool file (single source of truth)
- API quirks: Invoke `grist-reference` skill (see references/grist-api-behavior.md)
- Build generates manifest.json and README tools table from ALL_TOOLS
