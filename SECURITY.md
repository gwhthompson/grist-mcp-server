# Security Policy

## Reporting a vulnerability

Please report security issues **privately** via
[GitHub Security Advisories](https://github.com/gwhthompson/grist-mcp-server/security/advisories/new).
Do not open public issues for security reports. We aim to acknowledge reports
within a few business days.

## Security posture

grist-mcp-server is designed so that **your Grist API key never enters the
model's sandbox**:

- The key is held only by the MCP server process and used to sign Grist REST
  calls. The model receives data, never the credential.
- The server executes **no model-authored code**. It validates and applies
  *declared intent* (structured, schema-validated tool inputs), so injected
  document content cannot turn the server into a "confused deputy" acting on
  attacker-chosen documents.
- The optional Cloudflare Worker deployment authenticates per request via the
  `X-Grist-API-Key` header, creates a fresh per-request server instance (no
  shared credentials between requests), and validates any `X-Grist-Base-URL`
  override against SSRF — rejecting private/internal network addresses and
  non-HTTP(S) schemes.

When self-hosting, prefer the local stdio server so both the key and the Grist
instance stay on your machine.
