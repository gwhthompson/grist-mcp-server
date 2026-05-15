# Grist API Reference — Complete Surface

This document catalogs **every** publicly-callable endpoint, WebSocket RPC, push event, and UserAction verb in `grist-core` (cloned at `~/grist-research/grist-core`). It is the authoritative reference for the grist-mcp-server project; consult before designing new tools or assuming a capability does not exist.

Repo head examined: `~/grist-research/grist-core` (master). All file:line refs point to that checkout.

---

## §1. Authentication and connection

### API key (Bearer header) — primary REST auth

Code: `app/server/lib/Authorizer.ts:160-200`

```
Authorization: Bearer <api-key>
```

The header MUST be exactly `Bearer <key>` — any other scheme is rejected with HTTP 401 ("Bad request: unsupported Authorization scheme, expected 'Bearer'"). The anonymous user cannot present an API key (also 401).

Service accounts have the same header shape; they are wrapped users (`type === "service"`) whose `serviceUser.apiKey` is what you send. If the owner is disabled or the service account expired, you get 403/401.

### Query-param access token (`?auth=…`)

Code: `app/server/lib/Authorizer.ts:259-274`, `app/server/lib/AccessTokens.ts`

When a request URL has `?auth=<token>`, Grist verifies the token via `gristServer.getAccessTokens().verify(auth)` and treats the caller as an *anonymous user with a scoped access token*. Tokens are scoped to a single document (see `getAccessToken` RPC below) and to either read-only or read-write.

The token's permitted scope is contained in `AccessTokenInfo` (`app/server/lib/AccessTokens.ts:24`). Tokens grant access only to endpoints dealing with **internal document content** (tables, cells); document metadata (sharing info, names) is NOT accessible.

CSRF note: access tokens carry `explicitAuth: false`, so the CSRF check (which requires `X-Requested-With` or `Content-Type: application/json` on mutating requests) still applies.

### Boot key (`x-boot-key` header)

Code: `app/server/lib/Authorizer.ts:282-290` (in `resolveIdentity`)

Used for admin-bootstrap endpoints. Looked up against `GRIST_BOOT_KEY` env var.

### Cookie session

Standard `connect.sid` session cookie issued at `/login`, `/signin`, `/signup` flows. Resolved via `resolveIdentity()` → `getSessionProfile()`. For mutating REST requests, CSRF is enforced unless `Content-Type: application/json` or `X-Requested-With` is present.

### WebSocket connection

Code: `app/server/lib/Comm.ts:184-243`, `app/server/lib/GristSocketServer.ts`

```
ws://host/?clientId=<existing>&browserSettings=<json>&newClient=0|1&lastSeqId=<int>&counter=<n>&user=<sel>
```

Auth on upgrade uses the **same identity resolution** as REST (`resolveIdentity()` is called against the upgrade request). That means:
- Send `Authorization: Bearer <key>` on the upgrade request to authenticate as the API-key user
- OR rely on cookie-based session
- OR present `?auth=<token>` access token

After successful upgrade, the server emits a `clientConnect` message with the generated/reused `clientId` and any `missedMessages` if reconnecting.

Origin verification: `trustOrigin(req)` is called in `verifyClient` (`Comm.ts:251-268`). Requests from unrecognized origins fail. `req.url` is normalized to strip `/dw/...` (doc-worker id) and `/v/...` (version tag) before processing.

### Per-doc access tokens — `getAccessToken` RPC

Code: `app/common/ActiveDocAPI.ts:500-504`, `app/plugin/GristAPI.ts:241-274`

```typescript
getAccessToken(options: AccessTokenOptions): Promise<AccessTokenResult>
// AccessTokenOptions: { readOnly?: boolean }
// AccessTokenResult: { token: string, baseUrl: string, ttlMsecs: number }
```

Used by custom widgets to obtain a short-lived (minutes) token that can be passed as `?auth=` to the document's `/api/docs/<docId>/…` endpoints. The `baseUrl` returned is pre-scoped to the doc, e.g. `https://…/api/docs/<docId>`.

### CSRF middleware behavior

For *mutating* requests (POST/PUT/PATCH/DELETE) without explicit credentials, the server requires a CORS-triggering header (`X-Requested-With` or `Content-Type: application/json`) to defeat cross-site form submissions. This is keyed off `IdentityResult.explicitAuth` (`Authorizer.ts:221-233`).

---

## §2. REST API — full endpoint reference

Two server-side files own the REST surface:

- `app/server/lib/DocApi.ts` — document-scoped endpoints, attached by `addDocApiRoutes()` (line 2259-2266)
- `app/gen-server/ApiServer.ts` — org / workspace / doc-metadata / profile / session / service-account endpoints
- `app/server/lib/DocApiTriggers.ts` — webhook + trigger endpoints
- `app/server/lib/AppEndpoint.ts` — doc-routing endpoints (`/api/worker/:docId`, page routes)
- `app/server/lib/FlexServer.ts` — admin/system endpoints (status, login, doom)

### §2.1 Organizations (sites)

File: `app/gen-server/ApiServer.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/orgs` | List orgs the user can access | session/key | `ApiServer.ts:153` |
| GET | `/api/orgs/:oid` | Get org by id | session/key | `ApiServer.ts:173` |
| GET | `/api/orgs/:oid/workspaces` | List workspaces + nested docs | session/key | `ApiServer.ts:181` |
| GET | `/api/orgs/:oid/usage` | Usage summary (owners only) | owner | `ApiServer.ts:190` |
| GET | `/api/orgs/:oid/access` | ACL info for org | session | `ApiServer.ts:434` |
| POST | `/api/orgs` | Create org (admin or feature-gated) | admin/auth | `ApiServer.ts:199` |
| PATCH | `/api/orgs/:oid` | Update org (name/domain) | owner | `ApiServer.ts:220` |
| PATCH | `/api/orgs/:oid/access` | Update org ACL rules | owner | `ApiServer.ts:376` |
| DELETE | `/api/orgs/:oid/:name` | Delete org (`name` must match or be `force-delete`) | owner | `ApiServer.ts:233` |
| DELETE | `/api/orgs/:oid` | Deprecated (returns 410 unless `ALLOW_DEPRECATED_BARE_ORG_DELETE`) | owner | `ApiServer.ts:238` |

**`GET /api/orgs` query params:** `merged` (bool) — merge personal orgs into a single virtual org.

**`POST /api/orgs` body:**
```json
{ "name": "string", "domain": "subdomain-string" }
```

**`PATCH /api/orgs/:oid/access` body:**
```json
{ "delta": { "users": { "alice@x.com": "owners", "bob@x.com": null }, "maxInheritedRole": "viewers" } }
```
Set user value to `null` to revoke. `maxInheritedRole` is `roles.BasicRole | null`.

### §2.2 Workspaces

File: `app/gen-server/ApiServer.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/workspaces/:wid` | Get workspace + nested docs | viewer | `ApiServer.ts:165` |
| GET | `/api/workspaces/:wid/access` | Get workspace ACL | viewer | `ApiServer.ts:444` |
| POST | `/api/orgs/:oid/workspaces` | Create workspace under org | editor | `ApiServer.ts:252` |
| POST | `/api/workspaces/:wid/docs` | Create doc in workspace | editor | `ApiServer.ts:304` |
| POST | `/api/workspaces/:wid/import` | Import file as new doc | editor | `DocApi.ts:1190` |
| POST | `/api/workspaces/:wid/remove` | Soft-delete (or `?permanent=1`) | editor | `ApiServer.ts:280` |
| POST | `/api/workspaces/:wid/unremove` | Undo soft-delete | editor | `ApiServer.ts:295` |
| PATCH | `/api/workspaces/:wid` | Rename workspace | editor | `ApiServer.ts:262` |
| PATCH | `/api/workspaces/:wid/access` | Update workspace ACL | editor | `ApiServer.ts:386` |
| DELETE | `/api/workspaces/:wid` | Permanently delete | editor | `ApiServer.ts:271` |

**`POST /api/workspaces/:wid/import` body** (multipart or JSON):
```json
{ "uploadId": 123, "documentName": "string?", "timezone": "string?", "browserSettings": {} }
```

### §2.3 Documents — metadata

File: `app/gen-server/ApiServer.ts` (CRUD + metadata) and `app/server/lib/DocApi.ts` (data + admin actions)

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:did` | Get doc metadata | viewer | `ApiServer.ts:396` |
| GET | `/api/docs/:did/access` | Get doc ACL | viewer | `ApiServer.ts:452` |
| PATCH | `/api/docs/:did` | Rename / change type | editor | `ApiServer.ts:346` |
| PATCH | `/api/docs/:did/access` | Update doc ACL | editor | `ApiServer.ts:403` |
| PATCH | `/api/docs/:did/move` | Move doc to another workspace | editor | `ApiServer.ts:413` |
| PATCH | `/api/docs/:did/pin` | Pin doc | editor | `ApiServer.ts:420` |
| PATCH | `/api/docs/:did/unpin` | Unpin doc | editor | `ApiServer.ts:426` |
| POST | `/api/docs/:did/unremove` | Undo soft-delete | editor | `ApiServer.ts:368` |

`PATCH /api/docs/:did` accepts `{ "name": "string", "type": "normal" | "template" | "tutorial" }`. Other types are rejected with 400.

### §2.4 Documents — content + lifecycle

File: `app/server/lib/DocApi.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| POST | `/api/docs` | Create new doc (4 modes — see below) | session/key | `DocApi.ts:1301` |
| POST | `/api/docs/:docId/apply` | Apply UserActions array | editor | `DocApi.ts:188` |
| POST | `/api/docs/:docId/copy` | Copy doc to workspace | viewer | `DocApi.ts:1357` |
| POST | `/api/docs/:docId/fork` | Create a fork | viewer | `DocApi.ts:671` |
| POST | `/api/docs/:docId/create-fork` | Internal fork init (permit-only) | editor | `DocApi.ts:677` |
| POST | `/api/docs/:docId/force-reload` | Force reload (close + auto-reopen) | editor | `DocApi.ts:846` |
| POST | `/api/docs/:docId/flush` | Flush doc to disk | editor | `DocApi.ts:941` |
| POST | `/api/docs/:docId/recover` | Toggle recovery mode (`{ recoveryMode: bool }`) | owner | `DocApi.ts:855` |
| POST | `/api/docs/:docId/assign` | Reassign doc to different worker (`?group=`) | editor | `DocApi.ts:961` |
| POST | `/api/docs/:docId/replace` | Replace contents with another doc/snapshot | editor | `DocApi.ts:990` |
| POST | `/api/docs/:docId/remove` | Soft-delete (`?permanent=1` for hard) | editor | `DocApi.ts:876` |
| POST | `/api/docs/:docId/disable` | Admin: disable doc | admin | `DocApi.ts:890` |
| POST | `/api/docs/:did/enable` | Admin: re-enable doc | admin | `DocApi.ts:896` |
| DELETE | `/api/docs/:docId` | Permanently delete | editor | `DocApi.ts:868` |

**`POST /api/docs` modes** (`DocApi.ts:1301-1355`): the body fields chosen determine the path:
1. `sourceDocumentId` set → copy from existing doc (requires `workspaceId`, `documentName`; optional `asTemplate`)
2. `multipart/form-data` upload set → import the upload (params: `documentName`, `timezone`, `workspaceId?`)
3. `workspaceId` set (no upload, no source) → create new empty saved doc
4. Nothing set → create new **unsaved** doc

Returns: `docId` as a bare JSON string.

**`POST /api/docs/:docId/apply` body**: an array of UserAction tuples. Query param `noparse=true` disables string parsing.

```json
[["AddRecord", "Customers", null, {"Name": "Acme"}]]
```

**`POST /api/docs/:docId/replace` body**:
```json
{ "sourceDocId": "string?", "snapshotId": "string?", "resetTutorialMetadata": false }
```

**`POST /api/docs/:docId/fork` response**: `{ forkId, docId, urlId }` (see `ForkResult` in `ActiveDocAPI.ts:218-225`).

### §2.5 Tables

File: `app/server/lib/DocApi.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/tables` | List tables (with optional column expansion) | viewer | `DocApi.ts:311` |
| POST | `/api/docs/:docId/tables` | Create new tables | editor | `DocApi.ts:607` |
| PATCH | `/api/docs/:docId/tables` | Update tables | editor | `DocApi.ts:750` |

**`GET /api/docs/:docId/tables` query params:**
- `expand=columns,...` — comma-separated; `columns` includes column metadata in each table

**Response**: `{ "tables": [{ "id": "<tableId>", "fields": {…tableRef, …}, "columns"?: [...] }] }`

**`POST /api/docs/:docId/tables` body** (`Types.TablesPost`):
```json
{
  "tables": [
    {
      "id": "Customers",
      "columns": [
        { "id": "Name", "fields": { "type": "Text" } },
        { "id": "Email", "fields": { "type": "Text" } }
      ]
    }
  ]
}
```

**`PATCH /api/docs/:docId/tables` body** (`Types.TablesPatch`):
```json
{ "tables": [{ "id": "OldTable", "fields": { "tableId": "NewName" } }] }
```

### §2.6 Records (data)

File: `app/server/lib/DocApi.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/tables/:tableId/data` | Column-oriented | viewer | `DocApi.ts:271` |
| GET | `/api/docs/:docId/tables/:tableId/records` | Record-oriented | viewer | `DocApi.ts:278` |
| POST | `/api/docs/:docId/tables/:tableId/data` | Bulk add (column-oriented) | editor | `DocApi.ts:523` |
| POST | `/api/docs/:docId/tables/:tableId/records` | Add records | editor | `DocApi.ts:536` |
| POST | `/api/docs/:docId/tables/:tableId/records/list` | List with body params | viewer | `DocApi.ts:289` |
| PATCH | `/api/docs/:docId/tables/:tableId/data` | Bulk update (column-oriented) | editor | `DocApi.ts:693` |
| PATCH | `/api/docs/:docId/tables/:tableId/records` | Update records | editor | `DocApi.ts:706` |
| PUT | `/api/docs/:docId/tables/:tableId/records` | Upsert | editor | `DocApi.ts:768` |
| POST | `/api/docs/:docId/tables/:tableId/data/delete` | Delete records (body = rowId array) | editor | `DocApi.ts:620` |
| POST | `/api/docs/:docId/tables/:tableId/records/delete` | Delete records (alias) | editor | `DocApi.ts:716` |

**`GET …/records` query params** (`DocApi.ts:271-297`, `DocApiUtils.ts`):
- `filter=<json>` — JSON object of `{colId: [allowed values, ...]}`. Filter values **must be arrays** or 400 is returned ("filter values must be arrays")
- `sort=col1,-col2` — comma-separated colId list; prefix `-` for descending (also accepted as `X-Sort` header)
- `limit=N` — int (also accepted as `X-Limit` header)
- `hidden=1` — include `manualSort` and `gristHelper_*` columns
- `cellFormat=normal|typed` — see §6
- `immediate=1` — skip waiting for document initialization (returns whatever is cached)

**`POST /records` body** (`RecordsPost`):
```json
{ "records": [{ "fields": { "Name": "Acme", "Score": 10 } }] }
```
Query param `flat=1` allows a loose list of objects without `{records: [...]}` wrapper.

**`PATCH /records` body** (`RecordsPatch`):
```json
{ "records": [{ "id": 12, "fields": { "Score": 11 } }] }
```

**`PUT /records` body** (`RecordsPut` — upsert):
```json
{
  "records": [
    { "require": { "Email": "a@x.com" }, "fields": { "Name": "Alice" } }
  ]
}
```
Query params:
- `noadd=1` — only update, never add
- `noupdate=1` — only add, never update
- `onmany=first|none|all` — when `require` matches multiple, which to update (default `first`)
- `allow_empty_require=1` — allow empty `require` (otherwise rejected to prevent whole-column updates)

Returns: `BulkAddOrUpdateRecordResult` (`DocApiTypes.ts:58-69`) with `recordIds`, `addRecordIds`, `updateRecordIds`.

**`POST /records/list` body** (`RecordsListPost`, `DocApiTypes.ts:95-102`) — same as GET query params, but in JSON:
```json
{
  "filter": { "Status": ["Active"] },
  "sort": ["-CreatedAt"],
  "limit": 100,
  "hidden": false,
  "immediate": false,
  "cellFormat": "normal"
}
```

**`POST /tables/:tableId/data` body** — column-oriented:
```json
{ "Name": ["a", "b"], "Score": [1, 2] }
```
Returns the array of new row IDs.

### §2.7 Columns

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/tables/:tableId/columns` | List columns | viewer | `DocApi.ts:300` |
| POST | `/api/docs/:docId/tables/:tableId/columns` | Add columns (via `AddVisibleColumn`) | editor | `DocApi.ts:587` |
| PATCH | `/api/docs/:docId/tables/:tableId/columns` | Update column metadata | editor | `DocApi.ts:726` |
| PUT | `/api/docs/:docId/tables/:tableId/columns` | Upsert columns | editor | `DocApi.ts:785` |
| DELETE | `/api/docs/:docId/tables/:tableId/columns/:colId` | Remove a column | editor | `DocApi.ts:832` |

**`POST /columns` body** (`ColumnsPost`):
```json
{ "columns": [{ "id": "NewCol", "fields": { "type": "Text", "label": "New Column" } }] }
```
Adds via `AddVisibleColumn` (adds the column to **all** widgets of the table). To skip this, use `AddHiddenColumn` via `/apply`.

**`PUT /columns` query params:**
- `noadd=1` — don't add missing
- `noupdate=1` — don't update existing
- `replaceall=1` — remove columns not in payload

**`GET /columns` query params:** `hidden=1` to include helper columns.

### §2.8 SQL

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/sql?q=…` | Run SELECT (testing only) | viewer | `DocApi.ts:570` |
| POST | `/api/docs/:docId/sql` | Run SQL (recommended) | viewer | `DocApi.ts:580` |

**`POST /sql` body** (`SqlPost`, `DocApiTypes.ts:168-176`):
```json
{
  "sql": "SELECT * FROM Customers WHERE Status = ?",
  "args": ["Active"],
  "timeout": 5000
}
```

- Only `SELECT` is permitted.
- `timeout` is **maximum** — server may enforce a smaller default. Timeouts cannot be raised.
- `args` are positional `?` parameters. Named parameters are NOT supported (node-sqlite3 limitation).

**Response**: `{ "statement": "<original sql>", "records": [{ "fields": {...} }, ...] }`

**Common errors:**
- 400 with `{ error: "a slow statement resulted in a database interrupt" }` (timeout)
- 400 with SQLite error message for syntax/etc

### §2.9 Attachments

File: `app/server/lib/DocApi.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/attachments` | List in records format | viewer | `DocApi.ts:337` |
| POST | `/api/docs/:docId/attachments` | Upload (multipart) | editor | `DocApi.ts:323` |
| GET | `/api/docs/:docId/attachments/:attId` | Metadata | viewer | `DocApi.ts:469` |
| GET | `/api/docs/:docId/attachments/:attId/download` | Download | viewer | `DocApi.ts:477` |
| GET | `/api/docs/:docId/attachments/archive` | Bulk download | viewer | `DocApi.ts:398` |
| POST | `/api/docs/:docId/attachments/archive` | Upload tar of missing files | owner | `DocApi.ts:440` |
| GET | `/api/docs/:docId/attachments/store` | Get current store type | viewer | `DocApi.ts:358` |
| POST | `/api/docs/:docId/attachments/store` | Set store (internal/external) | owner | `DocApi.ts:367` |
| GET | `/api/docs/:docId/attachments/stores` | List stores | owner | `DocApi.ts:389` |
| POST | `/api/docs/:docId/attachments/transferAll` | Move all to default store | owner | `DocApi.ts:347` |
| GET | `/api/docs/:docId/attachments/transferStatus` | Transfer progress | viewer | `DocApi.ts:354` |
| POST | `/api/docs/:docId/attachments/updateUsed` | Mark used vs orphaned | editor | `DocApi.ts:496` |
| POST | `/api/docs/:docId/attachments/removeUnused` | Delete orphans (`?expiredonly=1`, `?verifyfiles=1`) | owner | `DocApi.ts:500` |
| POST | `/api/docs/:docId/attachments/verifyFiles` | Cross-check `_grist_Attachments` vs `_gristsys_Files` | owner | `DocApi.ts:509` |

**`GET /attachments/archive` query params:**
- `format=zip|tar` (default `zip`)

**Returns**: streaming archive with `Content-Disposition: attachment; filename="<doc>-Attachments.<ext>"`

**`POST /attachments` upload**: multipart form with field `upload` containing one or more files. Returns the array of new rowIds in `_grist_Attachments`.

### §2.10 Snapshots and history

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/snapshots` | List (`?raw=1` for unprocessed) | viewer | `DocApi.ts:900` |
| POST | `/api/docs/:docId/snapshots/remove` | Delete snapshots | owner | `DocApi.ts:911` |
| GET | `/api/docs/:docId/states` | List action history states | viewer | `DocApi.ts:1056` |
| POST | `/api/docs/:docId/states/remove` | Truncate history (`{ keep: N }`) | owner | `DocApi.ts:1061` |

**`POST /snapshots/remove` body**: one of:
```json
{ "snapshotIds": ["20240101_120000Z", ...] }
{ "select": "unlisted" }        // remove snapshots not in current inventory
{ "select": "past" }            // keep only the most recent
```

**`GET /states` response** (`DocStates`, `DocState.ts:10-12`):
```json
{ "states": [{ "n": 42, "h": "<sha-hash>" }, ...] }
```
Most recent first.

**`POST /states/remove` body**: `{ "keep": <int> }` — keep this many most-recent action numbers.

### §2.11 Comparison

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/compare/:docId2` | Compare two docs | viewer (canCopyEverything) | `DocApi.ts:1069` |
| GET | `/api/docs/:docId/compare` | Compare within doc | viewer (canCopyEverything) | `DocApi.ts:1089` |

**`GET /compare` query params:**
- `left=<hash>` (default `HEAD`)
- `right=<hash>` (default `HEAD`)
- `maxRows=<int>` (nullable; controls detail size)
- `detail=1` for `/compare/:docId2` to include `ActionSummary` details

**Response** (`DocStateComparison`, `DocState.ts:21-34`):
```json
{
  "left":   { "n": 42, "h": "..." },
  "right":  { "n": 40, "h": "..." },
  "parent": { "n": 38, "h": "..." } | null,
  "summary": "same|left|right|both|unrelated",
  "details": { "leftChanges": <ActionSummary>, "rightChanges": <ActionSummary> }
}
```

### §2.12 Forks, proposals, copy

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| POST | `/api/docs/:docId/fork` | Create a fork | viewer | `DocApi.ts:671` |
| POST | `/api/docs/:docId/copy` | Copy to workspace | viewer | `DocApi.ts:1357` |
| POST | `/api/docs/:docId/propose` | Submit fork as a proposal | editor (must be a fork) | `DocApi.ts:1116` |
| GET | `/api/docs/:docId/proposals` | List proposals (`?outgoing=1`) | viewer | `DocApi.ts:1150` |
| POST | `/api/docs/:docId/proposals/:proposalId/apply` | Merge proposal into trunk | editor | `DocApi.ts:1180` |

**`POST /propose` body**: `{ "retracted": false }` — set true to retract a previously-submitted proposal.

Response: a `Proposal` (`UserAPI.ts:239-254`) with `shortId`, `comparison`, `status`, `srcDocId/destDocId`, `createdAt/updatedAt/appliedAt`.

**`POST /proposals/:proposalId/apply` response**: `{ proposalId, changes: { proposal: Proposal, log: { changes: [{msg, fail?}], applied: bool } } }` (`ApplyProposalResult` + `PatchLog`, `ActiveDocAPI.ts:556-569`).

**`POST /copy` body**: `{ "workspaceId": N, "documentName": "string", "asTemplate"?: bool }`. Returns the new docId as a bare JSON string.

### §2.13 Downloads / exports

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/download` | Download `.grist` file | viewer (downloadable) | `DocApi.ts:630` |
| GET | `/api/docs/:docId/download/csv` | Export CSV | viewer | `DocApi.ts:1243` |
| GET | `/api/docs/:docId/download/tsv` | Export TSV | viewer | `DocApi.ts:1249` |
| GET | `/api/docs/:docId/download/dsv` | Custom delimiter export (emoji 💩 default) | viewer | `DocApi.ts:1255` |
| GET | `/api/docs/:docId/download/xlsx` | Export Excel | viewer | `DocApi.ts:1261` |
| GET | `/api/docs/:docId/download/table-schema` | Frictionless table schema | viewer | `DocApi.ts:1223` |
| GET | `/api/docs/:docId/send-to-drive` | Push to Google Drive (after `decodeGoogleToken`) | viewer | `DocApi.ts:1271` |

**`GET /download` query params:**
- `dryrun=1` (or `dryRun=1`) — return `{dryRun: "allowed"}` without producing content
- `nohistory=1` — strip action history from the downloaded `.grist`
- `template=1` — strip data AND history
- `title=<name>` — override filename

**`GET /download/csv,tsv,dsv,xlsx` query params:**
- `tableId=<id>` (required for CSV/TSV/DSV; XLSX exports whole doc if omitted)
- `viewSection=<int>` — filter to a specific view-section's filters/sort
- `activeSortSpec=<json>` / `filters=<json>` / `linkingFilter=<json>` — view-section-style overrides
- `title=<name>`
- `header=label|colId` (XLSX) — controls header cells

### §2.14 Forms

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/forms/:vsId` | Get form metadata for view-section vsId | viewer (or share key) | `DocApi.ts:1376` |

Returns:
```json
{
  "formFieldsById": { "<fieldRef>": { "colId", "description", "question", "options", "type", "refValues" } },
  "formLayoutSpec": "<JSON string>",
  "formTableId": "Submissions",
  "formTitle": "..."
}
```

When accessed via share key (`/api/s/<key>` rewrite — see §2.20), the section MUST be a published form (`shareOptions.form` && `shareOptions.publish` && share's `options.publish`).

### §2.15 Timing / profiling

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/timing` | Get timing status + collected info | owner | `DocApi.ts:1516` |
| POST | `/api/docs/:docId/timing/start` | Start collecting | owner | `DocApi.ts:1528` |
| POST | `/api/docs/:docId/timing/stop` | Stop + return data | owner | `DocApi.ts:1540` |

**`GET /timing` response**:
```json
{ "status": "active|pending|disabled",
  "timing": [{ "tableId", "colId", "sum", "count", "average", "max", "marks"?: [...] }] }
```
`pending` means engine is busy and can't confirm; was active beforehand.

### §2.16 ACL / view-as

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/usersForViewAs` | Users worth proposing for View-As | owner | `DocApi.ts:906` |

Returns `PermissionDataWithExtraUsers` (`ActiveDocAPI.ts:232-235`) extending `PermissionData` with `attributeTableUsers` and `exampleUsers`.

### §2.17 AI Assistant

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| POST | `/api/docs/:docId/assistant` | Get AI completion | viewer | `DocApi.ts:1277` |

**Body** (`AssistanceRequest`, see `app/common/Assistance.ts`):
```json
{
  "conversationId": "string",
  "text": "Generate a formula that sums Amount column",
  "state": { "messages": [{"role": "user", "content": "..."}] },
  "context": { "tableId": "...", "colId": "...", "rowId": 42 }
}
```

Two context shapes:
- V1 (formula): `{ tableId, colId, evaluateCurrentFormula?, rowId? }`
- V2 (doc-wide): `{ viewId? }` plus `developerPromptVersion: "default" | "new-document"`

**Response** (`AssistanceResponse`):
- V1: `{ reply, state, limit, suggestedActions: DocAction[], suggestedFormula? }`
- V2: `{ reply, state, limit, appliedActions?: ApplyUAResult[], confirmationRequired? }`

### §2.18 Webhooks (deprecated names)

File: `app/server/lib/DocApiTriggers.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| POST | `/api/docs/:docId/webhooks` | Add webhooks (collection) | owner | `DocApiTriggers.ts:403` |
| GET | `/api/docs/:docId/webhooks` | List webhooks + status | owner | `DocApiTriggers.ts:493` |
| PATCH | `/api/docs/:docId/webhooks/:webhookId` | Update webhook | owner | `DocApiTriggers.ts:449` |
| DELETE | `/api/docs/:docId/webhooks/:webhookId` | Remove webhook | owner | `DocApiTriggers.ts:444` |
| DELETE | `/api/docs/:docId/webhooks/queue` | Clear all queued | owner | `DocApiTriggers.ts:434` |
| DELETE | `/api/docs/:docId/webhooks/queue/:webhookId` | Clear single | owner | `DocApiTriggers.ts:482` |
| POST | `/api/docs/:docId/tables/:tableId/_subscribe` | Deprecated — use `/webhooks` | owner | `DocApiTriggers.ts:419` |
| POST | `/api/docs/:docId/tables/:tableId/_unsubscribe` | Deprecated — use `DELETE /webhooks/:id` | editor | `DocApiTriggers.ts:429` |

**`POST /webhooks` body**:
```json
{
  "webhooks": [
    {
      "fields": {
        "url": "https://...",
        "eventTypes": ["add", "update"],
        "tableId": "Customers",
        "watchedColIds"?: ["Status"],
        "isReadyColumn"?: "ReadyFlag",
        "authorization"?: "Bearer ...",
        "memo"?: "...",
        "name"?: "..."
      }
    }
  ]
}
```

Webhook payload (sent to URL) — array of records with the watched column delta.

### §2.19 Triggers (general — webhooks unified)

File: `app/server/lib/DocApiTriggers.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/docs/:docId/triggers` | List triggers (`_grist_Triggers` w/ enriched secrets) | owner | `DocApiTriggers.ts:502` |
| POST | `/api/docs/:docId/triggers` | Add triggers (with secret extraction) | owner | `DocApiTriggers.ts:532` |
| PATCH | `/api/docs/:docId/triggers` | Update triggers | owner | `DocApiTriggers.ts:576` |
| POST | `/api/docs/:docId/triggers/delete` | Delete triggers by id | owner | `DocApiTriggers.ts:647` |
| GET | `/api/docs/:docId/triggers/monitor` | Delivery log + pending queue | owner | `DocApiTriggers.ts:687` |

Trigger records have `tableRef, eventTypes, isReadyColRef, actions (JSON), label, memo, enabled, watchedColRefList, condition`. The `actions` JSON is an array of action objects, each with a `type` (currently `"webhook"`) and a unique `id`. Webhook actions have secret fields (`url`, `authorization`) stored separately in homeDB.

**`GET /triggers/monitor` response** (delivery log + pending):
```json
{
  "delivered": [{ "id", "fields": { timestamp, actionId, actionType, triggerName, tableName, destination, rowIds, status, httpStatus, errorMessage } }],
  "pending":   [{ "id", "fields": { ... } }]
}
```

### §2.20 Share key rewrite

Code: `DocApi.ts:160-166`

```
/api/s/<share-key>/...  →  /api/docs/<SHARE_KEY_PREFIX><share-key>/...
```

Routes prefixed with `/api/s/` are rewritten transparently to `/api/docs/<SHARE_KEY_PREFIX>...`, allowing share-key-scoped access without an API key. The share key acts as the docId for routing; access is checked against the share's permissions.

### §2.21 Imports (form / file)

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| POST | `/api/workspaces/:wid/import` | Import to specific workspace (multipart or JSON) | session/key | `DocApi.ts:1190` |

Body params (form or JSON): `uploadId` (int, required), `documentName?`, `timezone?`, `browserSettings?`.

### §2.22 Profile / session / users

File: `app/gen-server/ApiServer.ts`

| Method | Path | Purpose | Auth | File:line |
|--------|------|---------|------|-----------|
| GET | `/api/profile/user` | Get current user | session | `ApiServer.ts:459` |
| POST | `/api/profile/user/name` | Update name | session | `ApiServer.ts:467` |
| POST | `/api/profile/user/locale` | Update locale | session | `ApiServer.ts:481` |
| POST | `/api/profile/allowGoogleLogin` | Toggle Google login | session (email user) | `ApiServer.ts:497` |
| POST | `/api/profile/isConsultant` | Support-only consultant toggle | support user | `ApiServer.ts:513` |
| GET | `/api/profile/apikey` | Read current API key | session | `ApiServer.ts:544` |
| POST | `/api/profile/apikey` | Create/rotate API key (`{ force }`) | session | `ApiServer.ts:556` |
| DELETE | `/api/profile/apikey` | Delete API key | session | `ApiServer.ts:566` |
| GET | `/api/session/access/active` | Active user + active org | session | `ApiServer.ts:579` |
| POST | `/api/session/access/active` | Switch active user (`{ email, org }`) | session | `ApiServer.ts:607` |
| GET | `/api/session/access/all` | All profiles + orgs | session | `ApiServer.ts:629` |
| DELETE | `/api/users/:uid` | Delete user (requires `{ name }` confirm) | session | `ApiServer.ts:646` |
| POST | `/api/users/:userId/disable` | Admin disable | admin | `ApiServer.ts:532` |
| POST | `/api/users/:userId/enable` | Admin enable | admin | `ApiServer.ts:537` |
| POST | `/api/domains/check` | Validate subdomain availability | session (non-anon) | `ApiServer.ts:659` |

### §2.23 Service accounts (when `GRIST_ENABLE_SERVICE_ACCOUNTS=true`)

| Method | Path | Purpose | File:line |
|--------|------|---------|-----------|
| POST | `/api/service-accounts` | Create | `ApiServer.ts:676` |
| GET | `/api/service-accounts` | List own | `ApiServer.ts:702` |
| GET | `/api/service-accounts/:said` | Read one | `ApiServer.ts:721` |
| PATCH | `/api/service-accounts/:said` | Update | `ApiServer.ts:740` |
| DELETE | `/api/service-accounts/:said` | Delete | `ApiServer.ts:764` |
| POST | `/api/service-accounts/:said/apikey` | Issue new key | `ApiServer.ts:776` |
| DELETE | `/api/service-accounts/:said/apikey` | Revoke key | `ApiServer.ts:802` |

### §2.24 Templates / widgets / misc

| Method | Path | Purpose | File:line |
|--------|------|---------|-----------|
| GET | `/api/templates/` | List templates | `ApiServer.ts:313` |
| GET | `/api/templates/:did` | Template info | `ApiServer.ts:325` |
| GET | `/api/widgets/` | List external widget definitions | `ApiServer.ts:337` |

### §2.25 System / admin

| Method | Path | Purpose | File:line |
|--------|------|---------|-----------|
| GET | `/status(/hooks)?` | Healthcheck | `FlexServer.ts:583` |
| GET | `/api/worker/:docId(/*)?` | Look up doc worker URL | `AppEndpoint.ts:54` |
| POST | `/api/log` | Client-side log forwarding | `FlexServer.ts:1085` |
| DELETE | `/api/doom/account` | Self-destruct account | `FlexServer.ts:1696` |
| DELETE | `/api/doom/org` | Self-destruct org | `FlexServer.ts:1727` |
| GET | `/attachment` | Doc-shared attachment URL | `FlexServer.ts:2316` |

`GET /api/worker/:docId` returns `PublicDocWorkerUrlInfo`: either `{ docWorkerUrl, docWorkerId, selfPrefix: null }` or `{ docWorkerUrl: null, docWorkerId: null, selfPrefix: "<prefix>" }` when the same server hosts the doc.

---

## §3. WebSocket Comm RPC — full method reference

Wire format (`app/common/CommTypes.ts:17-44`):
- Client → Server: `{ reqId: number, method: string, args: any[] }`
- Server → Client: `{ reqId, data: any }` OR `{ reqId, error: string, errorCode?, shouldFork?, details?, status? }`

All "doc methods" except `closeDoc` and `listActiveUserProfiles` require a `docFD` (doc file-descriptor) as the **first** arg. The full signature on the wire is `[clientId, docFD, ...args]` — but the client-side library handles this.

Methods are registered in `DocWorker.registerCommCore()` (`DocWorker.ts:121-159`) and `DocWorker.registerCommPlugin()` (`DocWorker.ts:163-172`). The role tag in column 2 below comes from those tables:

| Method | Role | Purpose | File:line |
|--------|------|---------|-----------|
| `closeDoc` | (none) | Close doc + unsubscribe from events | `DocWorker.ts:126`, `ActiveDocAPI.ts:371` |
| `fetchTable` | viewers | Fetch a full table | `DocWorker.ts:127`, `ActiveDocAPI.ts:376` |
| `fetchPythonCode` | viewers | Get generated Python code | `DocWorker.ts:128`, `ActiveDocAPI.ts:381` |
| `useQuerySet` | viewers | Subscribe to a query | `DocWorker.ts:129`, `ActiveDocAPI.ts:388` |
| `disposeQuerySet` | viewers | Unsubscribe from query | `DocWorker.ts:130`, `ActiveDocAPI.ts:394` |
| `applyUserActions` | editors | Apply UserAction array | `DocWorker.ts:131`, `ActiveDocAPI.ts:399` |
| `applyUserActionsById` | editors | Apply by `(actionNums, actionHashes, undo)` | `DocWorker.ts:132`, `ActiveDocAPI.ts:405` |
| `findColFromValues` | viewers | Find best matching column | `DocWorker.ts:133`, `ActiveDocAPI.ts:442` |
| `getFormulaError` | viewers | Get traceback for invalid cell | `DocWorker.ts:134`, `ActiveDocAPI.ts:447` |
| `importFiles` | editors | Set up hidden import tables | `DocWorker.ts:135`, `ActiveDocAPI.ts:411` |
| `finishImportFiles` | editors | Commit import | `DocWorker.ts:136`, `ActiveDocAPI.ts:417` |
| `cancelImportFiles` | editors | Discard import | `DocWorker.ts:137`, `ActiveDocAPI.ts:423` |
| `generateImportDiff` | editors | Preview import merge | `DocWorker.ts:138`, `ActiveDocAPI.ts:429` |
| `addAttachments` | editors | Save uploaded attachments | `DocWorker.ts:139`, `ActiveDocAPI.ts:436` |
| `startBundleUserActions` | editors | Begin undo bundle | `DocWorker.ts:140`, `ActiveDocAPI.ts:468` |
| `stopBundleUserActions` | editors | End undo bundle | `DocWorker.ts:141`, `ActiveDocAPI.ts:473` |
| `autocomplete` | viewers | Formula autocomplete | `DocWorker.ts:142`, `ActiveDocAPI.ts:458` |
| `fetchURL` | viewers | Fetch URL into doc | `DocWorker.ts:143`, `ActiveDocAPI.ts:452` |
| `getActionSummaries` | viewers | Recent ActionGroups w/ summaries | `DocWorker.ts:144`, `ActiveDocAPI.ts:463` |
| `reloadDoc` | editors | Force reload | `DocWorker.ts:145`, `ActiveDocAPI.ts:489` |
| `fork` | viewers | Create fork | `DocWorker.ts:146`, `ActiveDocAPI.ts:494` |
| `checkAclFormula` | viewers | Validate ACL formula syntax | `DocWorker.ts:147`, `ActiveDocAPI.ts:499` |
| `getAclResources` | viewers | List tables/cols for ACL editing | `DocWorker.ts:148`, `ActiveDocAPI.ts:511` |
| `waitForInitialization` | viewers | Wait until doc ready | `DocWorker.ts:149`, `ActiveDocAPI.ts:516` |
| `getUsersForViewAs` | viewers | View-As candidates | `DocWorker.ts:150`, `ActiveDocAPI.ts:521` |
| `getAccessToken` | viewers | Mint a doc-scoped token | `DocWorker.ts:151`, `ActiveDocAPI.ts:504` |
| `getShare` | owners | Get share by linkId | `DocWorker.ts:152`, `ActiveDocAPI.ts:526` |
| `startTiming` | owners | Begin formula timing | `DocWorker.ts:153`, `ActiveDocAPI.ts:531` |
| `stopTiming` | owners | End + return timing | `DocWorker.ts:154`, `ActiveDocAPI.ts:536` |
| `getAssistantState` | owners | Per-doc assistant state | `DocWorker.ts:155`, `ActiveDocAPI.ts:541` |
| `listActiveUserProfiles` | (none) | Users with doc open | `DocWorker.ts:156`, `ActiveDocAPI.ts:547` |
| `applyProposal` | owners | Merge proposal `(proposalId, {dismiss?})` | `DocWorker.ts:157`, `ActiveDocAPI.ts:549` |
| `getAssistance` | viewers | AI assist (RPC parallel of `/assistant`) | `DocWorker.ts:158`, `ActiveDocAPI.ts:553` |
| `forwardPluginRpc` | editors | grain-rpc → plugin | `DocWorker.ts:166`, `ActiveDocAPI.ts:478` |
| `reloadPlugins` | editors | Re-init plugins | `DocWorker.ts:170`, `ActiveDocAPI.ts:483` |

### Key return shapes

```typescript
// fetchTable
{ tableData: TableDataAction, attachments?: BulkAddRecord }

// useQuerySet
{ tableData, attachments?, querySubId: number }   // querySubId used in disposeQuerySet

// applyUserActions / applyUserActionsById
{ actionNum: number, actionHash: string | null, retValues: any[], isModification: boolean }

// fork
{ forkId: string, docId: string, urlId: string }

// getActionSummaries
{ actions: ActionGroup[], censored: boolean }

// getAclResources
{ tables: { [tableId]: { title, colIds, groupByColLabels } }, problems: AclRuleProblem[] }

// stopTiming
TimingInfo[]      // { sum, count, average, max, tableId, colId, marks? }

// getAccessToken
{ token: string, baseUrl: string, ttlMsecs: number }
```

### applyUserActions options

```typescript
interface ApplyUAOptions {
  desc?: string;       // override action description
  otherId?: number;    // for undo/redo: actionNum being inverted
  linkId?: number;     // bundle: previous actionNum
  parseStrings?: boolean;   // parse strings into typed values
}

// Extended (server-side only):
interface ApplyUAExtendedOptions extends ApplyUAOptions {
  bestEffort?: boolean;
  fromOwnHistory?: boolean;
  oldestSource?: number;
  attachment?: boolean;
}
```

### REST equivalents

Most RPC methods have a REST counterpart that proxies through the same `ActiveDoc.method()` machinery:

| RPC | REST equivalent |
|-----|-----------------|
| `applyUserActions` | `POST /api/docs/:docId/apply` |
| `fetchTable` | `GET /api/docs/:docId/tables/:tableId/data` (no subscription) |
| `useQuerySet` | (no REST equivalent — subscription requires WS) |
| `fork` | `POST /api/docs/:docId/fork` |
| `reloadDoc` | `POST /api/docs/:docId/force-reload` |
| `getActionSummaries` | (none — must use WS) |
| `getAclResources` | (none — must use WS) |
| `applyProposal` | `POST /api/docs/:docId/proposals/:proposalId/apply` |
| `getAssistance` | `POST /api/docs/:docId/assistant` |
| `startTiming` / `stopTiming` | `POST /api/docs/:docId/timing/start|stop` |
| `getAccessToken` | (none — WS only) |
| `getUsersForViewAs` | `GET /api/docs/:docId/usersForViewAs` |
| `checkAclFormula` | (none — WS only) |
| `addAttachments` | `POST /api/docs/:docId/attachments` (multipart) |

`useQuerySet`, `getActionSummaries`, `getAclResources`, `checkAclFormula`, `getAccessToken`, `findColFromValues`, `getFormulaError`, `autocomplete`, `fetchPythonCode`, `listActiveUserProfiles` — these are **WS-only**. Document any tool that needs them as requiring a WS client.

---

## §4. WebSocket push events

File: `app/common/CommTypes.ts:9-189`

The full set, registered by `ValidEvent` union (`CommTypes.ts:9-11`):
```
"docListAction", "docUserAction", "docShutdown", "docError",
"docUsage", "docChatter", "docUserPresenceUpdate", "clientConnect"
```

### `clientConnect` (`CommTypes.ts:166-189`)

```typescript
{
  type: "clientConnect",
  clientId: string,
  needReload?: boolean,       // server can't replay all missed events; reload
  missedMessages?: string[],  // serialized events to replay
  serverVersion?: string,
  settings?: { [key: string]: unknown },  // initial settings/features
  dup?: boolean               // duplicate (race condition)
}
```

Sent **once** when a WebSocket connects (or reconnects). Use this to detect a stale session that needs a full reload.

### `docUserAction` (`CommTypes.ts:80-93`)

**The big one.** Pushed whenever any user (including yourself) applies a UserAction to a doc you have open.

```typescript
{
  type: "docUserAction",
  docFD: number,
  fromSelf?: boolean,         // true if YOUR session caused this
  data: {
    docActions: DocAction[],  // the actual DocActions
    actionGroup: ActionGroup, // metadata + summary
    docUsage: FilteredDocUsageSummary,
    error?: string
  }
}
```

Use cases: live sync of remote changes, optimistic update reconciliation, audit logging, MCP cache invalidation.

### `docChatter` (`CommTypes.ts:99-121`)

Pushed for "softer" events that affect the doc but aren't a user action:
```typescript
{
  type: "docChatter",
  docFD: number,
  data: {
    webhooks?: { type: "webhookUpdate" | "webhookOverflowError" },
    timing?: { status: "active" | "disabled" },
    attachmentTransfer?: AttachmentTransferStatus,
    trigger?: {
      triggerId: number,
      rows: { rowId: number; data: Record<string, any> }[],
      actions: { id: string; type: string; blocked?: string }[]
    }
  }
}
```

Use cases: poll for webhook errors, react to attachment transfer progress, see trigger executions in real time.

### `docUserPresenceUpdate` (`CommTypes.ts:123-131`)

```typescript
{
  type: "docUserPresenceUpdate",
  docFD: number,
  data: {
    id: string,                         // session id
    profile: VisibleUserProfile | null  // null = user left
  }
}
```

`VisibleUserProfile` (`ActiveDocAPI.ts:359-365`): `{ id, name, email?, picture?, isAnonymous }`. Sent when another user opens/closes the doc.

### `docUsage` (`CommTypes.ts:133-143`)

```typescript
{
  type: "docUsage",
  docFD: number,
  data: { docUsage: FilteredDocUsageSummary, product?: Product }
}
```

Pushed on doc-usage changes (row count, file size etc.). Useful for hitting plan limits proactively.

### `docShutdown` (`CommTypes.ts:145-152`)

```typescript
{
  type: "docShutdown",
  docFD: number,
  data: null
}
```

Pushed when the doc is forcibly shut down server-side (worker reassignment, deletion). Client MUST reopen if it wants to continue.

### `docError` (`CommTypes.ts:154-164`)

```typescript
{
  type: "docError",
  docFD: number,
  data: { when: string, message: string }
}
```

Async error from doc open / engine. `when` is a stage-name string like `"opening"` or `"applying-action"`.

### `docListAction` (`CommTypes.ts:65-75`)

```typescript
{
  type: "docListAction",
  addDocs?: string[], removeDocs?: string[], renameDocs?: string[],
  addInvites?: string[], removeInvites?: string[]
}
```

Comment in code: **"This is entirely unused at the moment."** Document but don't rely on.

---

## §5. UserAction verbs

Source: `sandbox/grist/useractions.py` — all functions decorated `@useraction` are exposed via `applyUserActions`. There are **43 verbs** in current `master`.

Wire format: `[VerbName, ...positional-args]` inside a top-level array:
```json
[["AddRecord", "Customers", null, {"Name": "Acme"}]]
```

### §5.1 Doc-level / engine

| Verb | Args | Description | File:line |
|------|------|-------------|-----------|
| `InitNewDoc` | () | Sets up `_grist_DocInfo`, default views, etc. Called once on a new doc. | `useractions.py:310` |
| `ApplyDocActions` | (doc_actions) | Apply low-level DocAction list (bypasses validation). | `useractions.py:337` |
| `ApplyUndoActions` | (undo_actions) | Apply undo-action list. | `useractions.py:342` |
| `Calculate` | () | No-op that triggers calculation of dirty cells. | `useractions.py:347` |
| `UpdateCurrentTime` | () | Trigger recalc of `NOW()`-dependent cells. | `useractions.py:355` |
| `RespondToRequests` | (responses, cached_keys) | Feed REQUEST() responses to formula re-eval. | `useractions.py:363` |
| `RemoveStaleObjects` | () | Garbage collect orphan metadata rows. | `useractions.py:1555` |

### §5.2 Record CRUD

| Verb | Args | Description | File:line |
|------|------|-------------|-----------|
| `AddRecord` | (table_id, row_id, column_values) | Add one record. `row_id=null` → auto-assign. | `useractions.py:386` |
| `BulkAddRecord` | (table_id, row_ids, column_values) | Bulk add. `column_values` is `{colId: [v1, v2, ...]}`. | `useractions.py:392` |
| `ReplaceTableData` | (table_id, row_ids, column_values) | Wipe and replace all rows in table. | `useractions.py:400` |
| `UpdateRecord` | (table_id, row_id, columns) | Update one record. | `useractions.py:601` |
| `BulkUpdateRecord` | (table_id, row_ids, columns) | Bulk update. | `useractions.py:606` |
| `BulkAddOrUpdateRecord` | (table_id, require, col_values, options) | Upsert. See docstring. | `useractions.py:1077` |
| `AddOrUpdateRecord` | (table_id, require, col_values, options) | Single upsert. | `useractions.py:1203` |
| `RemoveRecord` | (table_id, row_id) | Remove single record. | `useractions.py:1279` |
| `BulkRemoveRecord` | (table_id, row_ids) | Bulk remove. | `useractions.py:1283` |

`BulkAddOrUpdateRecord` options (`useractions.py:1077` docstring):
- `on_many: "first" | "all" | "none"` — which records to update when several match
- `update: bool` (default true) — allow updates
- `add: bool` (default true) — allow adds
- `allow_empty_require: bool` — guard against whole-column updates

### §5.3 Column ops

| Verb | Args | Description | File:line |
|------|------|-------------|-----------|
| `AddColumn` | (table_id, col_id, col_info) | Add column (no widget changes). | `useractions.py:1683` |
| `AddHiddenColumn` | (table_id, col_id, col_info) | Add column hidden from all widgets. | `useractions.py:1691` |
| `AddVisibleColumn` | (table_id, col_id, col_info) | Add column to all widgets of the table. | `useractions.py:1699` |
| `RemoveColumn` | (table_id, col_id) | Drop column. | `useractions.py:1721` |
| `RenameColumn` | (table_id, old_col_id, new_col_id) | Rename column. | `useractions.py:1757` |
| `ModifyColumn` | (table_id, col_id, col_info) | Change column type / formula / options. | `useractions.py:1849` |
| `ConvertFromColumn` | (table_id, src_col_id, dst_col_id, typ, widgetOptions, visibleColRef) | Type-conversion w/ data migration. | `useractions.py:1885` |
| `CopyFromColumn` | (table_id, src_col_id, dst_col_id, widgetOptions) | Copy schema + data between columns. | `useractions.py:1951` |
| `MaybeCopyDisplayFormula` | (src_col_ref, dst_col_ref) | Conditional display formula copy. | `useractions.py:1966` |
| `SetDisplayFormula` | (table_id, field_ref, col_ref, formula) | Set/clear display formula on a field. | `useractions.py:1279` |
| `AddReverseColumn` | (table_id, col_id) | Auto-create reverse Ref/RefList column. | `useractions.py:2008` |
| `AddEmptyRule` | (table_id, field_ref, col_ref) | Add empty conditional-formatting rule. | `useractions.py:2042` |
| `RenameChoices` | (table_id, col_id, renames) | Bulk rename choice values; updates row data but NOT `widgetOptions.choices`. | `useractions.py:2129` |

`col_info` dict shape: `{ type, isFormula, formula, label, widgetOptions, ... }`. The fields match `_grist_Tables_column` columns.

### §5.4 Table ops

| Verb | Args | Description | File:line |
|------|------|-------------|-----------|
| `AddEmptyTable` | (table_id) | Create empty table (no columns). | `useractions.py:2108` |
| `AddTable` | (table_id, columns) | Create with columns. `columns = [col_info, ...]` with `id` keys. | `useractions.py:2118` |
| `AddRawTable` | (table_id) | Add table without primary view. Used internally. | `useractions.py:2224` |
| `RemoveTable` | (table_id) | Drop table (data + columns + views/sections). | `useractions.py:2232` |
| `RenameTable` | (old_table_id, new_table_id) | Rename. | `useractions.py:2241` |
| `DuplicateTable` | (existing_table_id, new_table_id, include_data=False) | Clone schema (optionally with data). | `useractions.py:2403` |

### §5.5 View / page / widget ops

| Verb | Args | Description | File:line |
|------|------|-------------|-----------|
| `AddView` | (table_id, view_type, name) | Create a page (`_grist_Views`). | `useractions.py:2483` |
| `RemoveView` | (view_id) | Delete page. | `useractions.py:2527` |
| `CreateViewSection` | (table_ref, view_ref, section_type, groupby_colrefs, table_id) | Create section. Use `table_ref=0` w/ `table_id` to auto-create the table. | `useractions.py:2456` |
| `AddViewSection` | (title, view_section_type, view_row_id, table_id) | Lower-level section add. | `useractions.py:2541` |
| `RemoveViewSection` | (view_section_id) | Drop section. | `useractions.py:2556` |
| `UpdateSummaryViewSection` | (section_ref, groupby_colrefs) | Change summary table grouping. | `useractions.py:2467` |
| `DetachSummaryViewSection` | (section_ref) | Convert summary to plain table. | `useractions.py:2467` |
| `GenImporterView` | (source_table_id, dest_table_id, transform_rule=None, options=None) | Build the temporary import-preview section. | `useractions.py:2610` |

**`section_type`** strings: `"record" | "detail" | "single" | "chart" | "calendar" | "custom" | "form"` (see `_grist_Views_section.parentKey`).

---

## §6. Wire format and query parameters

### `cellFormat=normal|typed`

Source: `app/plugin/GristAPI.ts:142-154`, `app/server/lib/DocApiUtils.ts:107-111` and `applyQueryParameters` at `:190-207`.

- **`normal`** (default for REST): values encoded according to column type. Dates as `secondsSinceEpoch` (number); Refs as integer rowId; Errors as `null` (with a separate `errors` field on the record).
- **`typed`**: every value is wrapped in a typed tuple. Dates become `["d", secondsSinceEpoch]`, RefList becomes `["r", tableId, [rowIds...]]`, errors become `["E", typeName, message?]`. This mirrors how `Any`-typed columns encode values internally.

Applies to `GET /tables/:tableId/records` and `POST /tables/:tableId/records/list`. Note the Custom Widget API uses a *hybrid* default for backward compat.

Example:
```bash
GET /api/docs/.../tables/Events/records?cellFormat=typed
# Date cell:    ["d", 1700000000]
# Error cell:   ["E", "ValueError", "..."]
```

### `noparse=true|false`

Source: `DocApi.ts:189`, `DocApi.ts:2273`.

Applies to `POST /apply` and Webhook event handling. When `true`, **disables** string parsing in user actions — values are stored verbatim. Default is `false` (parses strings into typed values per column type).

```bash
POST /api/docs/.../apply?noparse=true
[["UpdateRecord", "Events", 1, {"StartDate": "2024-01-15"}]]
# With noparse, "2024-01-15" stays as a string in a Date column rather than being parsed.
```

### `hidden=1`

Source: `DocApi.ts:282`, `DocApi.ts:303`, `DocApi.ts:241-242`.

Applies to `/tables/:tableId/records`, `/tables/:tableId/columns`. When set, includes `manualSort` and columns whose colId starts with `gristHelper_` (display columns, conditional-formatting rule columns, etc.).

### `immediate=1`

Source: `DocApi.ts:201`, `DocApi.ts:220`, `RecordsListPost` (`DocApiTypes.ts:100`).

Skips waiting for the document to finish initialization. The request returns whatever can be served from cache/partial state. Useful for polling status during big imports.

### `filter=<json>`

Source: `DocApi.ts:218`, `readTable()` at `:193-215`.

JSON object mapping `colId → array of allowed values`. **All values must be arrays** (validated; returns 400 "filter values must be arrays" otherwise).

```bash
GET /api/docs/.../tables/Customers/records?filter={"Status":["Active"],"Tier":["Gold","Platinum"]}
```

Multiple keys are AND'd. Values within a key are OR'd. Filter is *exact match against the encoded cell value* — for Choice columns pass strings, for Ref columns pass row IDs.

### `sort=<col1,-col2>`

Source: `DocApiUtils.ts:88-92`. Also accepted as `X-Sort` header. Comma-separated colIds; `-` prefix for descending. Supports sort flags per `Sort.SortSpec` (advanced).

### `limit=<int>`

Source: `DocApiUtils.ts:99-105`. Also accepted as `X-Limit` header. `0` means no limit.

### `expand=columns`

Source: `DocApi.ts:313-318`. On `/tables`, includes column metadata in each returned table.

### `dryrun=1` (download)

Source: `DocApi.ts:633`. On `/download`, returns `{"dryRun":"allowed"}` if the user has download rights; otherwise 403. Useful for permission probing.

### `flat=1` (records POST)

Source: `DocApi.ts:539-554`. On `POST /tables/:tableId/records`, allows a loose array body without `{records:[...]}` wrapping: `[{Name: "a"}, {Name: "b"}]`.

### `noadd / noupdate / replaceall / onmany / allow_empty_require`

Source: `DocApi.ts:772-781`. On `PUT /tables/:tableId/records` and `PUT /tables/:tableId/columns`. See §2.6.

### `permanent=1`

Source: `DocApi.ts:877`, `ApiServer.ts:282`. Converts soft-delete to permanent delete on `POST /remove` endpoints.

### `raw=1` (snapshots)

Source: `DocApi.ts:902`. On `GET /snapshots`, returns raw inventory before filtering.

### `outgoing=1` (proposals)

Source: `DocApi.ts:1157`. On `GET /proposals`, list proposals **from** this doc (otherwise: **to** this doc).

### `detail=1` (compare)

Source: `DocApi.ts:1074`. On `GET /compare/:docId2`, includes `ActionSummary` details for both sides.

### `maxRows=<int>` (compare)

Source: `DocApi.ts:1075`. Limits row-level details in comparison; useful for large diffs.

### `utm_source` (records POST)

Source: `DocApi.ts:558`. When `utm_source=grist-forms`, server logs the submission as a form event for telemetry. Not user-facing.

### `merged=1` (orgs)

Source: `ApiServer.ts:156-159`. On `GET /api/orgs`, flatten personal orgs into a single virtual org.

---

## §7. The `_grist_*` meta-tables

Source: `sandbox/grist/schema.py`. There are 23 meta-tables; `SCHEMA_VERSION = 46` (`schema.py:16`).

Format: schema is defined via `actions.AddTable(name, [make_column(name, type, ...), ...])`.

### `_grist_DocInfo` (`schema.py:29-44`)

Single record (id=1) of doc-level metadata.

| Column | Type | Notes |
|--------|------|-------|
| `docId` | Text | **Deprecated** (now in `_gristsys_FileInfo`) |
| `peers` | Text | **Deprecated** (replaced by `_grist_ACLPrincipals`) |
| `basketId` | Text | Online-storage id if a Basket exists |
| `schemaVersion` | Int | Document's schema version for migrations |
| `timezone` | Text | Doc-level timezone |
| `documentSettings` | Text (JSON) | Other doc settings |

### `_grist_Tables` (`schema.py:47-60`)

| Column | Type | Notes |
|--------|------|-------|
| `tableId` | Text | TableId (UPPERCASE start) |
| `primaryViewId` | Ref:_grist_Views | Default page |
| `summarySourceTable` | Ref:_grist_Tables | Non-null = summary table |
| `onDemand` | Bool | Skip data-engine; frontend-only |
| `rawViewSectionRef` | Ref:_grist_Views_section | The "raw data" view section |
| `recordCardViewSectionRef` | Ref:_grist_Views_section | The "card view" section |

### `_grist_Tables_column` (`schema.py:63-100`)

The single most important meta-table.

| Column | Type | Notes |
|--------|------|-------|
| `parentId` | Ref:_grist_Tables | Owning table |
| `parentPos` | PositionNumber | Column order |
| `colId` | Text | Column id (Python identifier) |
| `type` | Text | Grist type string |
| `widgetOptions` | Text (JSON) | Extends column widget options |
| `isFormula` | Bool | Formula vs data column |
| `formula` | Text | Formula text |
| `label` | Text | Display label |
| `description` | Text | Long-form description |
| `untieColIdFromLabel` | Bool | When false, renaming label renames colId |
| `summarySourceCol` | Ref:_grist_Tables_column | For summary group-by cols |
| `displayCol` | Ref:_grist_Tables_column | Display helper for Ref cols |
| `visibleCol` | Ref:_grist_Tables_column | Which col of target table is shown for Ref |
| `rules` | RefList:_grist_Tables_column | Conditional formatting rules |
| `reverseCol` | Ref:_grist_Tables_column | Two-way ref bind |
| `recalcWhen` | Int | 0=default, 1=never, 2=manual updates |
| `recalcDeps` | RefList:_grist_Tables_column | Cols that trigger formula recalc |

### `_grist_Imports` (`schema.py:103-120`) — DEPRECATED

Kept for compat. Stored CSV import settings.

### `_grist_External_database`, `_grist_External_table` (`schema.py:123-137`) — DEPRECATED

### `_grist_TableViews`, `_grist_TabItems` (`schema.py:140-150`) — DEPRECATED

### `_grist_TabBar` (`schema.py:151-154`)

Maps view → tab position. Cosmetic only.

### `_grist_Pages` (`schema.py:164-170`)

| Column | Type | Notes |
|--------|------|-------|
| `viewRef` | Ref:_grist_Views | The view this page shows |
| `indentation` | Int | Tree nesting via consecutive `indentation` diffs (no explicit parent) |
| `pagePos` | PositionNumber | Order |
| `shareRef` | Ref:_grist_Shares | Optional share |
| `options` | Text (JSON) | Misc |

**Tree inference**: there's no parent column; the panel infers parent-child from `indentation` of *consecutive* pages by `pagePos`. A diff of +1 means child-of; 0 means sibling; -1 means uncle.

### `_grist_Views` (`schema.py:173-177`)

| Column | Type | Notes |
|--------|------|-------|
| `name` | Text | Page name |
| `type` | Text | (Vestigial — most lookups go through `_grist_Pages`) |
| `layoutSpec` | Text (JSON) | Page-level layout |

### `_grist_Views_section` (`schema.py:182-207`)

Widgets / sections on pages.

| Column | Type | Notes |
|--------|------|-------|
| `tableRef` | Ref:_grist_Tables | Data source |
| `parentId` | Ref:_grist_Views | Owning page |
| `parentKey` | Text | Section type: `record / detail / single / chart / form / custom / calendar / ...` |
| `title` | Text | |
| `description` | Text | |
| `defaultWidth` | Int (formula 100) | |
| `borderWidth` | Int (formula 1) | |
| `theme` | Text | |
| `options` | Text (JSON) | Per-section options (custom-widget config, chart opts, etc.) |
| `chartType` | Text | If chart |
| `layoutSpec` | Text (JSON) | Detail/card layout |
| `sortColRefs` | Text | JSON list of column refs |
| `linkSrcSectionRef` | Ref:_grist_Views_section | Linking source section |
| `linkSrcColRef` | Ref:_grist_Tables_column | Linking source column |
| `linkTargetColRef` | Ref:_grist_Tables_column | Linking target column |
| `rules` | RefList:_grist_Tables_column | Section-level conditional formatting |
| `shareOptions` | Text (JSON) | Form publishing + share toggles |

Note: `filterSpec` (deprecated, replaced by `_grist_Filters`) and `embedId` (deprecated) still exist in the schema but should not be used.

### `_grist_Views_section_field` (`schema.py:209-223`)

The fields visible in a section.

| Column | Type | Notes |
|--------|------|-------|
| `parentId` | Ref:_grist_Views_section | Section |
| `parentPos` | PositionNumber | Field order |
| `colRef` | Ref:_grist_Tables_column | Underlying column |
| `width` | Int | Display width |
| `widgetOptions` | Text (JSON) | Field-level widget options (overrides column) |
| `displayCol` | Ref:_grist_Tables_column | Display helper (field-level) |
| `visibleCol` | Ref:_grist_Tables_column | Visible col override (field-level) |
| `rules` | RefList:_grist_Tables_column | Field-level conditional formatting |
| `filter` | Text | **Deprecated** (replaced by `_grist_Filters`) |

### `_grist_Validations` (`schema.py:226-230`)

Validation formulas (UI-level).

### `_grist_REPL_Hist` (`schema.py:233-237`)

REPL history (probably internal).

### `_grist_Attachments` (`schema.py:240-255`)

| Column | Type | Notes |
|--------|------|-------|
| `fileIdent` | Text | SHA checksum — keys into `_gristsys_Files` |
| `fileName` | Text | User-facing name |
| `fileType` | Text | MIME |
| `fileSize` | Int | Bytes |
| `fileExt` | Text | Including leading `.` (may be blank pre-Apr-2023) |
| `imageHeight` | Int | If image |
| `imageWidth` | Int | If image |
| `timeDeleted` | DateTime | Soft-delete timestamp |
| `timeUploaded` | DateTime | Upload time |

### `_grist_Triggers` (`schema.py:259-277`)

| Column | Type | Notes |
|--------|------|-------|
| `tableRef` | Ref:_grist_Tables | Watched table |
| `eventTypes` | ChoiceList | `add`, `update` (Choice values) |
| `isReadyColRef` | Ref:_grist_Tables_column | Optional gate column |
| `actions` | Text (JSON) | Array of action objects (`{type, id, ...}`). Webhook secrets stored in homeDB by id. |
| `label` | Text | Display |
| `memo` | Text | Notes |
| `enabled` | Bool | |
| `watchedColRefList` | RefList:_grist_Tables_column | Trigger only when these cols change |
| `options` | Text (JSON) | Misc |
| `condition` | Text or JSON `{text, parsed, ...}` | When string, engine reparses; when object, engine respects parsed form |

### `_grist_ACLRules` (`schema.py:280-313`)

| Column | Type | Notes |
|--------|------|-------|
| `resource` | Ref:_grist_ACLResources | Target |
| `permissions` | Int | **Deprecated** (replaced by `permissionsText`) |
| `principals` | Text | **Deprecated** |
| `aclFormula` | Text | Restricted-Python match formula |
| `aclColumn` | Ref:_grist_Tables_column | **Deprecated** |
| `aclFormulaParsed` | Text (JSON) | Parse tree |
| `permissionsText` | Text | Format `+CRUDS-X / all / none` |
| `rulePos` | PositionNumber | Order; default rule last |
| `userAttributes` | Text (JSON) | `{name, tableId, lookupColId, charId}` for UA rules; tied to `*:*` resource |
| `memo` | Text | Pre-v35 this was in `aclFormula` |

### `_grist_ACLResources` (`schema.py:317-320`)

`{tableId, colIds}` — table can be `*`; colIds is `*` or comma-separated.

Special row exists with empty tableId and empty colIds for backward compat (pre-Nov 2020); ignore.

### `_grist_ACLPrincipals`, `_grist_ACLMemberships` (`schema.py:323-339`) — DEPRECATED

### `_grist_Filters` (`schema.py:341-352`)

Replaces deprecated `filter` columns.

| Column | Type | Notes |
|--------|------|-------|
| `viewSectionRef` | Ref:_grist_Views_section | |
| `colRef` | Ref:_grist_Tables_column | |
| `filter` | Text (JSON) | `{included: [...]}` or `{excluded: [...]}` |
| `pinned` | Bool | Show in filter bar |

### `_grist_Cells` (`schema.py:355-374`)

Per-cell metadata (currently only comments).

| Column | Type | Notes |
|--------|------|-------|
| `tableRef` | Ref:_grist_Tables | |
| `colRef` | Ref:_grist_Tables_column | |
| `rowId` | Int | Note: not a `Ref` — see `parentId` for cells about cells |
| `root` | Bool | Marks root of nested tree (engine GC) |
| `parentId` | Ref:_grist_Cells | |
| `type` | Int | `1` = Comments (only value so far) |
| `content` | Text (JSON) | Body |
| `userRef` | Text | Who created |
| `timeCreated`, `timeUpdated` | DateTime | |
| `resolved` | Bool | Comments: resolved? |

### `_grist_Shares` (`schema.py:376-382`)

| Column | Type | Notes |
|--------|------|-------|
| `linkId` | Text | Matches records in homeDB |
| `options` | Text (JSON) | `{publish: bool, ...}` |
| `label` | Text | |
| `description` | Text | |

---

## §8. Custom Widget API and Plugin surface

Files: `app/plugin/*` (43 files; the public surface for custom widgets and SafeBrowser/SafePython plugins).

### Top-level plugin entry: `grist` global

The custom-widget runtime injects a `grist` global into the widget's iframe. The key types are exported from `app/plugin/`.

### `GristAPI` (`app/plugin/GristAPI.ts:79-104`)

Plugin-level (not widget-level) API. Available to SafeBrowser/SafePython plugins.

| Method | Signature | Purpose |
|--------|-----------|---------|
| `render(path, target, options?)` | `(string, RenderTarget, RenderOptions?) → Promise<number>` | Render iframe at `path` |
| `dispose(procId)` | `(number) → Promise<void>` | Remove rendered iframe |
| `subscribe(tableId)` | `(string) → Promise<void>` | Subscribe to table actions |
| `unsubscribe(tableId)` | `(string) → Promise<void>` | Unsubscribe |

### `GristDocAPI` (`GristAPI.ts:109-140`)

Document-level data access.

| Method | Signature |
|--------|-----------|
| `getDocName()` | `() → Promise<string>` |
| `listTables()` | `() → Promise<string[]>` |
| `fetchTable(tableId)` | `(string) → Promise<RowRecords>` |
| `applyUserActions(actions, options?)` | `(any[][], any?) → Promise<ApplyUAResult>` |
| `getAccessToken(options)` | `(AccessTokenOptions) → Promise<AccessTokenResult>` |

### `GristView` (`GristAPI.ts:206-236`)

Custom-section runtime helpers.

| Method | Signature | Purpose |
|--------|-----------|---------|
| `fetchSelectedTable(options?)` | `(FetchSelectedOptions?) → Promise<any>` | Get data for this widget's bound table |
| `fetchSelectedRecord(rowId, options?)` | `(number, FetchSelectedOptions?) → Promise<any>` | Single record |
| `allowSelectBy()` | `() → Promise<void>` | **Deprecated** (use `ready` message) |
| `setSelectedRows(rowIds)` | `(number[] \| null) → Promise<void>` | For widget linking |
| `setCursorPos(pos)` | `(CursorPos) → Promise<void>` | For widget linking |

### `FetchSelectedOptions` (`GristAPI.ts:168-201`)

```typescript
{
  keepEncoded?: boolean;             // raw vs decoded values
  format?: "rows" | "columns";       // result shape
  includeColumns?: "shown" | "normal" | "all";
  expandRefs?: boolean;              // resolve Refs to their visibleCol value
  cellFormat?: "normal" | "typed";
}
```

`"shown"` is the only value that doesn't require **full table access**.

### Other plugin types

- `WidgetAPI` (`app/plugin/WidgetAPI.ts`) — read/write widget-specific options
- `StorageAPI` (`StorageAPI.ts`) — persistent storage per-widget
- `CustomSectionAPI` (`CustomSectionAPI.ts`) — declarative widget config
- `TableOperations` (`TableOperations.ts`, `TableOperationsImpl.ts`) — the unified add/update/delete/upsert layer used by REST too
- `ImportSourceAPI`, `InternalImportSourceAPI`, `FileParserAPI` — pluggable importers
- `PluginManifest` — manifest schema for plugins

### What's useful for "code mode for Grist"

For a code-mode MCP, the **plugin surface is too restrictive** (single-document, no cross-doc, sandboxed). However, the *types* are exactly what we want:

- `TableOperationsImpl` is **the same code path REST uses**. Reading it shows what bulk-upsert really does.
- `AccessTokenOptions` / `AccessTokenResult` document the access-token mechanism for inter-doc bridging.
- `CellValue` types in `GristData.ts` are canonical.
- `FetchSelectedOptions.expandRefs` shows the convention for "resolve to visibleCol".

---

## §9. Surprises worth flagging

### 1. AI Assistant is fully integrated and callable

`POST /api/docs/:docId/assistant` (`DocApi.ts:1277`) and the `getAssistance` WS method (`DocWorker.ts:158`) hand off to `ActiveDoc.getAssistance(docSession, request)` which talks to a configured AI provider (`configureOpenAIAssistantV1.ts` etc.). The V2 context can apply doc actions directly (`appliedActions?: ApplyUAResult[]`). For an MCP, this is *another LLM* with deep doc access — possibly worth proxying.

### 2. `findColFromValues` and `getFormulaError` are WS-only

These are useful but have no REST equivalent. `findColFromValues(values, n, optTableId?)` is a smart search for "which column has these values?", returning up to `n` ranked column refs (`ActiveDocAPI.ts:442`). `getFormulaError(tableId, colId, rowId)` returns the full traceback for an `#ERROR` cell — much richer than just reading the cell.

### 3. `useQuerySet` is WS-only AND subscribes

Critical: the WS query subscription mechanism (`useQuerySet`, returns `querySubId`) is the only way to get **live updates** for a query. The doc will then push `docUserAction` events that affect this query's results, even after columns/tables are renamed (the subscription is rename-stable).

### 4. The `_subscribe` and `_unsubscribe` endpoints are deprecated

The single-table `POST /api/docs/:docId/tables/:tableId/_subscribe` (`DocApiTriggers.ts:419`) and `_unsubscribe` (`:429`) exist for back-compat — use `POST /webhooks` and `DELETE /webhooks/:id` instead.

### 5. `dryRun` for `/download` is a permission probe

`GET /api/docs/:docId/download?dryrun=1` returns `{"dryRun":"allowed"}` if the user has download rights (`DocApi.ts:633-644`). Use this to check downloadability without actually starting a (potentially huge) transfer.

### 6. `noparse` exists on `apply` AND `webhooks` ingestion

The query param `noparse=true` on `POST /apply` (`DocApi.ts:189`) and on webhook *outbound* events (`DocApi.ts:2273`) controls whether string values get parsed into typed values. Defaults differ — REST default parses, webhook default doesn't (or vice versa — check the call site).

### 7. `getActionSummaries` returns censored versions

`getActionSummaries()` (`ActiveDocAPI.ts:463-571`) returns `{actions: ActionGroup[], censored: boolean}`. If `censored` is true, ACL has redacted some content. Always check this flag if showing history to non-owners.

### 8. The "compare" endpoint is actually a 3-way merge tool

`GET /api/docs/:docId/compare/:docId2` (`DocApi.ts:1069`) is more than a diff — it computes the *common ancestor* (`parent` field in `DocStateComparison`) by intersecting hash-sets across action histories. Useful for any "did these two docs diverge?" workflow.

### 9. `getAccessToken` is the doc-bridge primitive

To call any doc API from a different security context (server-to-server, widget-to-server-to-widget), `getAccessToken({readOnly: false})` returns a short-lived (`ttlMsecs`, ~5 min) token plus `baseUrl` already scoped to this doc. The receiver appends `?auth=<token>` to any URL under `baseUrl` and gets in.

### 10. Webhook payload includes `unsubscribeKey`

When you `POST /webhooks`, the response includes `{id, unsubscribeKey}`. The `unsubscribeKey` lets you `DELETE /webhooks/:webhookId` even without owner credentials (it goes in the body). Useful for self-uninstall flows.

### 11. The form endpoint returns the layout spec for re-rendering

`GET /api/docs/:docId/forms/:vsId` (`DocApi.ts:1376`) gives you everything needed to render the form **outside Grist** — `formFieldsById`, `formLayoutSpec`, `formTableId`, `formTitle`. The layoutSpec is JSON describing a tree of `Layout / Section / Field / Label` nodes.

### 12. Snapshots `select: "unlisted"` is an undocumented cleanup

`POST /snapshots/remove` with body `{select: "unlisted"}` removes snapshots not in the current inventory (orphans). The comment calls it "an undocumented feature is just for fixing up problems" (`DocApi.ts:919-924`).

### 13. `assign` endpoint can change doc worker assignment

`POST /api/docs/:docId/assign?group=<name>` (`DocApi.ts:961`) is for hosted Grist worker pool management. With the right permit, you can change the worker-group label of a doc and force reassignment to a new pool. Likely not relevant for self-hosters.

### 14. `applyUserActionsById` for replay

`applyUserActionsById(actionNums, actionHashes, undo, options?)` (`ActiveDocAPI.ts:405`) applies actions by id reference. Hashes are verified — the server refuses if hashes don't match, preventing replay attacks against shifted history.

### 15. `cellFormat=typed` returns errors AS values

Normal mode hides cell errors in a separate `errors` field; `cellFormat=typed` returns them inline as `["E", typeName, message?]` (`DocApi.ts:247-256`). For any tool that wants to *programmatically detect* errors in cells, `typed` is correct.

### 16. Service accounts use the same Bearer scheme as regular keys

There's no distinguishing prefix on the wire — just check `User.type === "service"` server-side. Service accounts have `expiresAt`, owner's `disabledAt`, and a separate revocation flag.

### 17. The wire format for UserAction is a tuple, not an object

`["AddRecord", "Customers", null, {"Name": "Acme"}]` — **not** `{action: "AddRecord", args: [...]}`. The top level is always `[[verb, ...args], [verb, ...args], ...]` (a list of actions).

### 18. `parseStrings` semantics across the API

The `ApplyUAOptions.parseStrings` flag (`ActiveDocAPI.ts:17`) appears in three places:
- `applyUserActions(actions, {parseStrings: true})` — RPC arg
- `POST /apply?noparse=true` — query string (inverted!)
- `webhook outbound` — separate default

These are NOT the same — `noparse=true` sets `parseStrings: false`.

### 19. The "OnDemand" table mode

A table flagged `onDemand=true` in `_grist_Tables` is kept **out of the data engine** — it's only queryable from SQL/`/records` endpoints, never participates in formulas. This is for very large tables. Document this if your tool ever creates large tables.

### 20. `_grist_DocInfo.documentSettings` is a critical JSON blob

Per-doc settings (locale, currency formatting, engine version, etc.) live in this JSON column. Reading it for type-inference defaults is sometimes necessary.

---

## §10. Quick-reference cheatsheet

| To do this | Use this |
|------------|----------|
| List orgs | `GET /api/orgs` |
| List workspaces in org | `GET /api/orgs/:oid/workspaces` |
| List tables in doc | `GET /api/docs/:docId/tables` |
| List columns of table | `GET /api/docs/:docId/tables/:tableId/columns` |
| Read records (simple) | `GET /api/docs/:docId/tables/:tableId/records?filter={...}` |
| Read records (complex) | `POST /api/docs/:docId/tables/:tableId/records/list` |
| Run a JOIN/aggregation | `POST /api/docs/:docId/sql` |
| Add records | `POST /api/docs/:docId/tables/:tableId/records` |
| Update records | `PATCH /api/docs/:docId/tables/:tableId/records` |
| Upsert records | `PUT /api/docs/:docId/tables/:tableId/records` |
| Delete records | `POST /api/docs/:docId/tables/:tableId/records/delete` |
| Add columns | `POST /api/docs/:docId/tables/:tableId/columns` |
| Update columns | `PATCH /api/docs/:docId/tables/:tableId/columns` |
| Delete a column | `DELETE /api/docs/:docId/tables/:tableId/columns/:colId` |
| Create new table | `POST /api/docs/:docId/tables` |
| Rename a table | `PATCH /api/docs/:docId/tables` (or `RenameTable` via `/apply`) |
| Apply arbitrary UserActions | `POST /api/docs/:docId/apply` |
| Live subscribe to table changes | WS: `useQuerySet({tableId, filters: {}})` |
| Get raw schema | WS: `getAclResources()` OR `GET /tables?expand=columns` |
| Find which column has these values | WS: `findColFromValues(values, n)` |
| Why did this cell error? | WS: `getFormulaError(tableId, colId, rowId)` |
| Get formula autocomplete | WS: `autocomplete(txt, tableId, columnId, rowId)` |
| Get recent history | WS: `getActionSummaries()` |
| Get action states (hashes) | `GET /api/docs/:docId/states` |
| Compare two docs | `GET /api/docs/:docId/compare/:docId2?detail=1` |
| Fork a doc | `POST /api/docs/:docId/fork` |
| Submit fork as proposal | `POST /api/docs/:docId/propose` (must be a fork) |
| Apply proposal to trunk | `POST /api/docs/:docId/proposals/:proposalId/apply` |
| Mint doc-scoped access token | WS: `getAccessToken({readOnly: false})` |
| Download .grist file | `GET /api/docs/:docId/download` (optional `?nohistory=1`) |
| Export CSV | `GET /api/docs/:docId/download/csv?tableId=...` |
| Export Excel | `GET /api/docs/:docId/download/xlsx` |
| Create webhook | `POST /api/docs/:docId/webhooks` |
| List webhooks | `GET /api/docs/:docId/webhooks` |
| Delete webhook | `DELETE /api/docs/:docId/webhooks/:webhookId` |
| List trigger delivery log | `GET /api/docs/:docId/triggers/monitor` |
| Add page | `applyUserActions([["AddView", tableId, viewType, name]])` |
| Add view section to page | `applyUserActions([["CreateViewSection", tableRef, viewRef, "record", [], ""]])` |
| Get form metadata | `GET /api/docs/:docId/forms/:vsId` |
| List snapshots | `GET /api/docs/:docId/snapshots` |
| Take snapshot manually | (Snapshots are automatic; no manual endpoint) |
| Start formula timing | `POST /api/docs/:docId/timing/start` |
| Stop timing + get info | `POST /api/docs/:docId/timing/stop` |
| Get AI completion | `POST /api/docs/:docId/assistant` |
| Replace doc with another | `POST /api/docs/:docId/replace` |
| Truncate doc history | `POST /api/docs/:docId/states/remove` `{keep: N}` |
| Force-reload doc | `POST /api/docs/:docId/force-reload` |
| Probe download permission | `GET /api/docs/:docId/download?dryrun=1` |
| Get current user | `GET /api/profile/user` |
| Get/rotate API key | `GET / POST /api/profile/apikey` |
| Switch active user | `POST /api/session/access/active` `{email, org}` |
| Doc worker URL | `GET /api/worker/:docId` |
| Health check | `GET /status` |

### WebSocket event subscriptions

You don't subscribe to push events explicitly — opening a doc (via `openDoc` and obtaining a `docFD`) auto-subscribes you to `docUserAction`, `docChatter`, `docUserPresenceUpdate`, `docUsage`, `docShutdown`, `docError` for that doc. Close with `closeDoc` to unsubscribe.

### Common error codes

| Status | Meaning |
|--------|---------|
| 400 | Validation error (bad body, filter not array, etc.) |
| 401 | Bad/missing API key, expired access token |
| 403 | Insufficient role (e.g. need owner) or doc disabled |
| 404 | Doc/table/column not found |
| 410 | Endpoint removed (e.g. `DELETE /orgs/:oid` without `:name`) |
| 429 | Throttled (`throttled()` wrapper, see `DocApi.ts:184`) |
| 500 | Server / sandbox crash |

Error response shape (`CommResponseError` for WS, mirrored on REST):
```json
{ "error": "string", "errorCode"?: "string", "shouldFork"?: bool, "details"?: any, "status"?: number }
```

`shouldFork: true` is a hint to the client that the action would have succeeded if applied to a fork — Grist's signal that the user should fork the doc to make changes (when ACL blocks them).

---

## Appendix A — Files of interest (full list)

| File | What's in it |
|------|--------------|
| `app/server/lib/DocApi.ts` | Main REST API for documents (data, schema, history, etc.) |
| `app/server/lib/DocApiTriggers.ts` | Webhook + trigger endpoints |
| `app/server/lib/DocApiUtils.ts` | Query parameter handling (sort, limit, cellFormat) |
| `app/server/lib/DocWorker.ts` | Maps WS RPC method names to ActiveDoc methods |
| `app/server/lib/Comm.ts` | WebSocket connection, auth, method registry |
| `app/server/lib/Client.ts` | Per-client message dispatch |
| `app/server/lib/Authorizer.ts` | Identity resolution (Bearer, access token, boot key, session) |
| `app/server/lib/ActiveDoc.ts` | The doc model that implements all WS methods |
| `app/server/lib/AccessTokens.ts` | Access token mint/verify |
| `app/server/lib/AppEndpoint.ts` | Page routing + `/api/worker/:docId` |
| `app/server/lib/FlexServer.ts` | Top-level Express bootstrap + admin/login routes |
| `app/server/lib/runSQLQuery.ts` | SQL endpoint implementation |
| `app/server/lib/Assistant.ts` | AI assistance integration |
| `app/gen-server/ApiServer.ts` | Org/workspace/doc/profile/session CRUD |
| `app/common/ActiveDocAPI.ts` | TypeScript interface for all WS methods |
| `app/common/CommTypes.ts` | WS message types (push events) |
| `app/common/UserAPI.ts` | Client-side typed API; Proposal/Document/Workspace types |
| `app/common/DocState.ts` | State comparison types |
| `app/common/DocActions.ts` | DocAction/UserAction types + CellValue |
| `app/common/Assistance.ts` | Assistance request/response types |
| `app/plugin/DocApiTypes.ts` | REST body/query schemas (RecordsPost, RecordsPut, SqlPost, etc.) |
| `app/plugin/GristAPI.ts` | Custom widget API surface |
| `app/plugin/TableOperations.ts` + `TableOperationsImpl.ts` | The bulk operation engine REST uses |
| `sandbox/grist/useractions.py` | All 43 `@useraction` verbs |
| `sandbox/grist/schema.py` | `_grist_*` meta-table definitions (schema_version=46) |

— end of reference —
