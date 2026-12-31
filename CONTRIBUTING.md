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

Development, the tests and the binaries use Bun 1.3 or newer. The npm package runs on Node.js 22.12
or newer and on Bun, so code in `src/` must not call a `Bun` API unless it first checks that Bun is
running. `bun run test:node` builds the server and runs the tests that start it as a process against
Node.js. The gate includes it, so you need Node.js too. Building the macOS arm64 binary needs Bun
1.4.1 or newer: older versions write an invalid signature into it.

To run the server from source:

```bash
git clone https://github.com/gwhthompson/grist-mcp-server.git
cd grist-mcp-server
bun install
GRIST_API_KEY=your_api_key GRIST_URL=https://docs.getgrist.com bun src/bin.ts
```

`bun run dev` does the same and restarts when a file changes.

To build the binaries:

```bash
bun run compile        # one binary for this computer, build/grist-mcp-server
bun run package        # the binaries and .mcpb bundles for all four platforms, in release/
```

Test coverage is on [Codecov](https://codecov.io/gh/gwhthompson/grist-mcp-server).

## Definition of done

`bun run gate` passes: Biome lint, `tsc` for `src/` and for `tests/` + `scripts/`,
the strict-mode schema lint, the apply-chokepoint lint, the full test suite, and
the process tests again with the server on Node.js.
No `any` types.

## Non-negotiable: integration-test wire changes against live Grist

Anything that touches the Grist wire format (UserActions, cell encodings, meta
tables, WebSocket Comm calls, response shapes) **must** be verified against a
live Grist instance, because release notes are not a contract. `bun test tests` spins
up Docker Grist automatically (one pinned image, the gate's reproducible
baseline; a weekly run on `gristlabs/grist:latest` catches drift); add a live test for the behaviour you changed, and record new wire facts in
`.claude/research/`.

## What the server offers a client

- The server is built on the MCP TypeScript SDK v2. [COMPATIBILITY.md](COMPATIBILITY.md#mcp-clients) lists the protocol versions it serves.
- `tools/list` carries each tool's description, strict input schema and output schema. The server's `instructions` say how the tools work together.
- Every tool returns `structuredContent`, checked against its `outputSchema` before it leaves the server, and the same JSON as text.
- `grist_get_workspaces`, `grist_get_schema` and `grist_query` are marked `readOnlyHint`. Only `grist_apply_spec` is marked `destructiveHint`.
- An input error comes back as an `isError` result that names the field and the rule, so that the model can correct the call.

## The MCP surface is tested twice

`tests/mcp-surface.test.ts` drives the server through the SDK's in-memory
transport with no Docker: server identity, instructions, every tool's
title/annotations/input schema/output schema, and how bad calls are rejected.
`tests/stdio-server.test.ts` and `tests/e2e-crm.test.ts` drive the real process
over stdio. Change a tool's product surface and both suites tell you.

## The tool tables are generated

Tool definitions are the single source of truth. `scripts/generate.mjs` (part of
`bun run build`) writes `manifest.json`'s tool list and the README tools table from the tool files.
It also holds the README's first sentence and the `description` field of `manifest.json`,
`server.json` and `package.json`. CI fails if any of them drift. Do not hand-edit generated sections.
Instead, change the tool file, or the script for a description, and run `bun run build`.
Edit `long_description` in `manifest.json` by hand.
