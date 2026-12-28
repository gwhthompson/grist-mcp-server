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
- The server never runs model-authored SQL itself: `grist_query` sends it to
  Grist's `/sql` endpoint, which runs only a read-only SELECT. Model-authored
  Python formulas run only inside Grist's own sandboxed data engine, in the
  document, exactly as a human author's formulas run. Treat a key with write access as equivalent to editor
  access in the Grist UI.
- Every other operation is *declared intent*: structured, schema-validated tool
  inputs, so injected document content cannot turn the server into a "confused
  deputy" acting on attacker-chosen documents.

The server runs as a local stdio process. It sends the key to `GRIST_URL` and, when
that address does not open a document itself, to the document worker it names. That
worker must be on `https://`, or at the same scheme, host and port as `GRIST_URL`.
