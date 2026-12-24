# Contributing

Thanks for your interest in grist-mcp-server.

## Development

```bash
bun install
bun run build          # tsc -> dist/, regenerates the manifest/README/server.json tool tables
bun run check          # format + lint (Biome, writes fixes)
bun test tests         # full suite (Docker Grist auto-managed)
bun run gate           # definition of done (below)
```

Bun ≥ 1.3 is the only runtime: for development, for the tests, and for the
product (`bunx grist-mcp-server`, or the `bun build --compile` binary inside the
per-platform `.mcpb`). There is no Node lane. Building the macOS arm64 binary
needs Bun 1.4.1 or newer: older versions write an invalid signature into it.

## Definition of done

`bun run gate` passes: Biome lint, `tsc` for `src/` and for `tests/` + `scripts/`,
the strict-mode schema lint, the apply-chokepoint lint, and the full test suite.
No `any` types.

## Non-negotiable: integration-test wire changes against live Grist

Anything that touches the Grist wire format (UserActions, cell encodings, meta
tables, WebSocket Comm calls, response shapes) **must** be verified against a
live Grist instance — release notes are not a contract. `bun test tests` spins
up Docker Grist automatically (one pinned image, the gate's reproducible
baseline; a weekly run on `gristlabs/grist:latest` catches drift); add a live test for the behaviour you changed, and record new wire facts in
`.claude/research/`.

## The MCP surface is tested twice

`tests/mcp-surface.test.ts` drives the server through the SDK's in-memory
transport with no Docker: server identity, instructions, every tool's
title/annotations/input schema/output schema, and how bad calls are rejected.
`tests/stdio-server.test.ts` and `tests/e2e-crm.test.ts` drive the real process
over stdio. Change a tool's product surface and both suites tell you.

## The tool tables are generated

Tool definitions are the single source of truth. `manifest.json`'s tool list,
the `server.json` and `package.json` descriptions, and the README tools table
are generated from the tool files by `scripts/generate.mjs` (part of
`bun run build`), and CI fails if they drift. Don't hand-edit generated sections
— change the tool file and run `bun run build`.
