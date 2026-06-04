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

The server runs as a local stdio process, so both the key and (when self-hosting)
the Grist instance stay on your machine.
