# Contributing

Thanks for your interest in grist-mcp-server.

## Development

```bash
npm install            # or: bun install
npm run build          # tsc -> dist/, regenerates manifest.json + README tools table
npm run check          # format + lint (Biome)
npm test               # unit + integration (Docker auto-managed)
```

Bun is supported as a dev runtime (`bun run test:unit`, `bun run dev`). The
published artifact stays Node-compatible (`dist/` via `tsc`); CI exercises both
Node and Bun.

## Definition of done

`npm run build && npm run check && npm run lint:strict-mode && npm test` all
pass, with no `any` types in non-vendored source.

## Non-negotiable: integration-test wire changes against live Grist

Anything that touches the Grist wire format (record encode/decode, UserActions,
column types, response shapes) **must** be verified against a live Grist
instance — release notes are not a contract. `npm test` spins up Docker Grist
automatically; add an integration test for the behaviour you changed.

## The tool surface is generated

Tool definitions are the single source of truth. `manifest.json`, the
`server.json` description, the `package.json` description, and the README tools
table are all generated from `ALL_TOOLS` by `scripts/generate.mjs`, and CI fails
if they drift. Don't hand-edit generated sections — change the tool definition
and run `npm run build`.
