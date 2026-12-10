# Security Policy

## Reporting a vulnerability

Please report security issues **privately** via
[GitHub Security Advisories](https://github.com/gwhthompson/grist-mcp-server/security/advisories/new).
Do not open public issues for security reports. We aim to acknowledge reports
within a few business days.

## Security posture

grist-mcp-server is designed so that **your Grist API key never enters the
model's sandbox**:

- The key is held only by the MCP server process. It authenticates every call to
  Grist — the REST home API and the WebSocket engine channel alike. The model
  receives data, never the credential.
- The server runs model-authored SQL only as read-only SELECT (`grist_query`,
  against Grist's `/sql` endpoint or a temporary local copy that is downloaded
  for the call and deleted afterwards), and model-authored Python formulas only
  inside Grist's own sandboxed data engine, in the document, exactly as a human
  author's formulas run. Treat a key with write access as equivalent to editor
  access in the Grist UI.
- Every other operation is *declared intent*: structured, schema-validated tool
  inputs, so injected document content cannot turn the server into a "confused
  deputy" acting on attacker-chosen documents.

The server runs as a local stdio process, so both the key and (when self-hosting)
the Grist instance stay on your machine.
