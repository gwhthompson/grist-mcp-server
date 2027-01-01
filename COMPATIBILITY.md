# Grist Compatibility

This MCP server is tested against various Grist versions. The table below shows the tested compatibility range.

**Note:** Grist has no documented API stability policy. Every wire fact this
server depends on (UserActions, cell encodings, meta tables, WebSocket Comm
calls) is probed against a live Grist and locked as a regression test, so a
breaking Grist change surfaces as a failing test rather than as silent
misbehaviour.

## Compatibility Strategy

- **Wire facts are tested, not assumed**: release notes are not a contract (see CONTRIBUTING.md).
- **Unusable values are refused, not coerced**: a value Grist would silently store as AltText is rejected before the write, naming the column, the rule and the fix.
- **One baseline, one drift check**: the test gate runs on one exact image (1.7.20, `GRIST_IMAGE` in `scripts/grist-docker.ts`). A weekly run of the full suite on `gristlabs/grist:latest` is the drift check: it opens an issue on failure and, on a pass, commits a row to master for a Grist version not yet in the table; the baseline moves only when that run fails or a newer Grist feature is needed.

## Tested Versions

| Grist Version | Test Date | Status |
|---------------|-----------|--------|
| 1.7.24 | 2027-01-01 | ✅ Passed (full suite against gristlabs/grist:latest, not hand-probed) |
| Grist Cloud | 2026-12-29 | ✅ Passed by hand on a personal site: see [Grist Cloud](#grist-cloud). A team site has not been run |
| 1.7.23 | 2026-12-29 | ✅ Passed (full suite on `gristlabs/grist:latest`) |
| 1.7.20 | 2026-12-29 | ✅ Passed (the gate baseline: full gate; wire probes on 2026-10-06) |
| 1.7.18 | 2026-09-07 | ✅ Passed (full gate; the previous pin) |
| 1.7.17 | 2026-09-07 | ✅ Passed (full gate + wire probes) |
| 1.7.16 | 2026-12-29 | ✅ Passed (minimum supported: the first release whose `AddEmptyRule` returns the rule column. Six tests of [Grist's failure to group a summary table by a list in an `Any` column](LIMITS.md#a-summary-table-that-groups-by-a-list-in-an-any-column) are skipped, because 1.7.16 stores such a grouping and leaves an error in the summary table's cells) |
| 1.7.14 | 2026-06-04 | ✅ Passed on 3.0.0-era code (before conditional formatting) |
| 1.7.13 | 2026-09-07 | ⚠️ 391/406 on the code of that date: conditional formatting failed (`AddEmptyRule` returns nothing before 1.7.16). Table reads, `update_where` and `delete_where` now need 1.7.14, the first release with `POST /docs/{docId}/tables/{tableId}/records/list` |

## Testing

Compatibility tests run automatically every Sunday via GitHub Actions.
To test manually against a specific version:

```bash
# Start Grist with specific version
docker run -d --name grist-test -p 127.0.0.1:8989:8484 \
  -e GRIST_BOOT_KEY=test_boot_key \
  -e GRIST_FORCE_LOGIN=true \
  -e GRIST_DEFAULT_EMAIL=test@example.com \
  -e GRIST_SINGLE_ORG=example \
  -e GRIST_IN_SERVICE=true \
  gristlabs/grist:1.7.20

# Get API key
sleep 10
API_KEY=$(curl -sf -X POST http://localhost:8989/api/profile/apiKey -H "x-boot-key: test_boot_key" | tr -d '"')

# Run tests (a preset GRIST_URL is treated as an external instance, with no Docker management)
GRIST_API_KEY=$API_KEY GRIST_URL=http://localhost:8989 bun test tests --timeout 30000

# Cleanup
docker rm -f grist-test
```

### Grist Cloud

Neither the gate nor the weekly run covers Grist Cloud, because the repository holds no API key for it.
Run the end-to-end test there by hand:

```bash
GRIST_API_KEY=your_api_key GRIST_URL=https://docs.getgrist.com \
  bun test tests/e2e-crm.test.ts --timeout 60000
```

It makes one workspace on the personal site of the key's user, with a name that starts with
`grist-mcp-scratch-`, and deletes it at the end.

On 2026-12-29 all 11 tests passed on the code of 3.1.0: create, apply, read, SQL, schema, validate, a rollback and an undo.
On 2026-12-28 a script cancelled an apply after three of its operations, and the server rolled it back.

## Runtimes

| Runtime | What is tested |
|---|---|
| Bun 1.4.3 | The full suite, on every change |
| Bun 1.3 | The full suite, every Sunday |
| Node.js 22.12.0, 24 and 26 | The tests that start the server as a process, on Linux, on every change |
| Node.js 26 | A start with `npx` from the packed npm package, on Linux, macOS and Windows, on every change |

Node.js 22.0 to 22.11 is not refused and is not tested. Node.js 22.11 starts the server, with a warning from Node.js about importing JSON modules.

The bundles and binaries contain Bun, and each is started on its own system.

## MCP clients

The server speaks MCP over stdio only, so the client must be able to start a program on your computer.
It serves clients that open with the 2025 handshake (`initialize`) and clients on the 2026-07-28 revision (`server/discover`, with an envelope for each request and cache hints for `tools/list`).

## Reporting Issues

If you encounter compatibility issues:
1. Check this document for your Grist version
2. Check [open issues](https://github.com/gwhthompson/grist-mcp-server/issues) for known problems
3. Report new issues with your Grist version and error details
