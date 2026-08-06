# Grist MCP Server

[![CI](https://github.com/gwhthompson/grist-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/gwhthompson/grist-mcp-server/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/gwhthompson/grist-mcp-server/graph/badge.svg)](https://codecov.io/gh/gwhthompson/grist-mcp-server)
[![npm](https://img.shields.io/npm/v/grist-mcp-server)](https://www.npmjs.com/package/grist-mcp-server)
[![License](https://img.shields.io/badge/license-Apache--2.0-green.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-1.0-purple.svg)](https://modelcontextprotocol.io)

MCP server for Grist — 5 tools for documents, schema, and records.

**Requires Grist Core v1.7.13 or newer** (April 2026 release; CI pinned to v1.7.14). Earlier versions are not supported — the server relies on `(Bulk)AddOrUpdateRecord` returned-IDs (v1.7.13) and `cellFormat=typed` reads (v1.7.12). Grist Cloud (`getgrist.com`) is always current.

## Quick Start

### Claude Code (recommended)

```bash
claude mcp add grist --env GRIST_API_KEY=your_api_key --env GRIST_BASE_URL=https://docs.getgrist.com -- npx -y grist-mcp-server
```

### Claude Desktop (MCPB bundle)

1. Download `grist-mcp-server.mcpb` from [Releases](https://github.com/gwhthompson/grist-mcp-server/releases)
2. In Claude Desktop: Settings → Developer → MCP Servers → Install from MCPB
3. Configure your Grist API key and base URL
4. Restart Claude Desktop

### Manual configuration (.mcp.json)

Add to your `.mcp.json` file:

```json
{
  "mcpServers": {
    "grist": {
      "command": "npx",
      "args": ["-y", "grist-mcp-server"],
      "env": {
        "GRIST_API_KEY": "your_api_key",
        "GRIST_BASE_URL": "https://docs.getgrist.com"
      }
    }
  }
}
```

### Install from source

```bash
git clone https://github.com/gwhthompson/grist-mcp-server.git
cd grist-mcp-server
npm install && npm run build
```

Add to your MCP config:

```json
{
  "mcpServers": {
    "grist": {
      "command": "node",
      "args": ["/path/to/grist-mcp-server/dist/index.js"],
      "env": {
        "GRIST_API_KEY": "your_api_key",
        "GRIST_BASE_URL": "https://docs.getgrist.com"
      }
    }
  }
}
```

## Tools

<!-- TOOLS_TABLE_START -->
| Tool | Purpose |
|------|---------|
| `grist_get_workspaces` | List workspaces with their documents |
| `grist_create_document` | Create new Grist documents or copy existing ones |
| `grist_get_schema` | Typed Python schema view (engine Python + synthesized stubs) |
| `grist_query` | The read primitive: typed table reads, or SQL over the whole document |
| `grist_apply_spec` | The write/validate primitive: declarative spec → bundled applies, engine-validated, reversible |
<!-- TOOLS_TABLE_END -->

## Examples

### Discover and inspect

```
1. grist_get_workspaces → find a docId (lists workspaces and their documents)
2. grist_get_schema(docId) → typed schema view (engine Python + .pyi stubs)
```

### Create a document

```
1. grist_get_workspaces → find a workspace
2. grist_create_document → create a document (returns docId)
```

### Conditional bulk update

```
1. grist_get_schema(docId) → confirm table and column names
2. grist_apply_spec op:"update_where" → filter + update in one call (set dryRun:true to preview)
```

## Troubleshooting

**Server won't start:** Check `GRIST_API_KEY` is set in config.

**Authentication fails:** Verify API key at https://docs.getgrist.com/settings/keys.

**Empty document list:** Check `GRIST_BASE_URL` matches your Grist instance.

**Connection errors (self-hosted):** Verify URL includes `https://` and server is reachable.

## Testing

```bash
npm test  # Docker required - container lifecycle is automatic
```

## Documentation

Each tool ships its own description, input schema, and examples (returned via MCP `tools/list`).

See [CHANGELOG.md](CHANGELOG.md) for version history.

## Links

- [Grist Documentation](https://support.getgrist.com)
- [Grist Community](https://community.getgrist.com)
- [MCP Protocol](https://modelcontextprotocol.io)
- [Report Issues](https://github.com/gwhthompson/grist-mcp-server/issues)
