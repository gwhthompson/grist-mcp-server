# Security & Testing Review (Task #4)

## CRITICAL

### 1. Three HIGH Dependency Vulnerabilities (`package.json`)
- **axios <=1.13.4**: DoS via `__proto__` key in mergeConfig (GHSA-43fc-jf86-j433, CVSS 7.5). Core HTTP client for all Grist API calls.
- **@modelcontextprotocol/sdk 1.10.0-1.25.3**: Cross-client data leak via shared server/transport reuse (GHSA-345p-7cg4-v4c7, CVSS 7.1). Workers mitigated by per-request instances (`src/worker.ts:92-99`).
- **agents <=0.3.10**: IDOR via header-based email routing (GHSA-r7x9-8ph7-w8cg) + transitive high from MCP SDK.
- All have fixes available via `npm audit fix`.

## HIGH

### 2. SSRF via User-Controlled `X-Grist-Base-URL` Header (`src/worker.ts:67`)
```typescript
const baseUrl = request.headers.get('X-Grist-Base-URL') || env.GRIST_BASE_URL || 'https://docs.getgrist.com'
```
Any client can set this header to an arbitrary URL. The server then makes authenticated API requests to that URL with the user's API key (`src/services/grist-client.ts:76-85`). This enables API key exfiltration to attacker-controlled servers and potential internal network access if deployed on traditional infrastructure.

**Recommendation**: Validate baseUrl against allowlist or at minimum reject private IPs, localhost, and non-HTTPS schemes.

### 3. Stack Traces in Production Logs (`src/index.ts:209-212`, `src/utils/logger.ts:93-94`)
Stack traces contain file paths leaking directory structure. The `sanitizer.ts` scrubs `/Users/xxx` and `/home/xxx` but only when messages pass through `sanitizeMessage()`. Stack traces in the logger may bypass this.

## MEDIUM

### 4. No URL Validation on `GRIST_BASE_URL` env var (`src/index.ts:34`)
No validation that URL is well-formed HTTPS. Users could accidentally send API key over cleartext HTTP.

### 5. Low Coverage Thresholds (`vitest.config.ts:49-53`)
Branch 50%, lines 61% vs stated 90% target. Key gaps: `src/services/declarative-layout/executor.ts`, `src/tools/*.ts`.

### 6. CORS Wildcard in Workers (`src/worker.ts:47,107`)
Documented as intentional. Acceptable with header-based API key auth (no CSRF risk). No change needed.

## LOW

### 7. Sanitizer Regex Edge Cases (`src/utils/sanitizer.ts:13`)
Pattern `/\b[A-Za-z0-9_-]{40,}\b/g` may false-positive on long identifiers.

### 8. Rate Limiter Per-Instance Only (`src/utils/rate-limiter.ts`)
No cross-request rate limiting in Workers. Would require Durable Objects.

### 9. Test Retry Masking (`vitest.config.ts:68`)
`retry: 1` could mask flaky tests.

## SECURITY STRENGTHS

- Zod validation on all inputs with branded types (DocId, TableId, ColId) in `src/schemas/common.ts`
- SQL parameterized queries supported (`src/tools/reading.ts:162`)
- Error messages sanitized via `sanitizeMessage()` before returning to clients
- Workers creates fresh server per request — no cross-user state sharing
- Comprehensive input validation in `src/validators/` (column types, data integrity, writable columns)
- Sanitizer covers Bearer tokens, Authorization headers, API keys, passwords, emails, file paths
- `.gitignore` properly excludes `.env`, `.mcp.json`, API keys, registry tokens
- Request payload size validation (10MB limit in `src/services/grist-client.ts:264-282`)
- Batch operation limits enforced (500 records, 10 operations per call)

## TEST INFRASTRUCTURE ASSESSMENT

### Quality: GOOD
- Unit/integration separation in vitest.config.ts with different timeouts
- `mockReset`, `restoreMocks`, `clearMocks` all enabled
- Test isolation via `uniqueResourceName()` with worker thread ID + timestamp + counter
- Docker lifecycle managed by globalSetup.ts with API key bootstrapping
- Workspace leak detection (count before/after tests)
- Cleanup verification (confirms resources actually deleted)
- Full-stack MCP protocol testing via InMemoryTransport

### Coverage Gaps
- No unit tests for `src/worker.ts` (zero coverage on Workers entry point)
- No dedicated security test file for `src/utils/sanitizer.ts`
- No tests for SSRF prevention or malicious URL inputs
- No tests for rate limiter under concurrent load
- No tests for cache invalidation edge cases

## OWASP API Security Top 10

| # | Category | Status | Notes |
|---|----------|--------|-------|
| API1 | Broken Object Level Auth | N/A | Delegates to Grist's own authz |
| API2 | Broken Authentication | PASS | API key required in both transports |
| API3 | Broken Property Level Auth | PASS | Zod strict schemas |
| API4 | Unrestricted Resource Consumption | PARTIAL | Rate limiter exists but per-instance |
| API5 | Broken Function Level Auth | PASS | Tool annotations (readOnly, destructive) |
| API6 | Unrestricted Business Flows | PASS | Batch limits enforced |
| API7 | SSRF | FAIL | X-Grist-Base-URL allows arbitrary URLs |
| API8 | Security Misconfiguration | PARTIAL | 3 HIGH dependency vulns |
| API9 | Improper Inventory Management | PASS | Tools have annotations, versioned |
| API10 | Unsafe API Consumption | PASS | Responses validated via Zod |

## PRIORITIZED RECOMMENDATIONS

1. **CRITICAL**: Run `npm audit fix` to update axios, @modelcontextprotocol/sdk, agents
2. **HIGH**: Add URL validation/allowlist for X-Grist-Base-URL in src/worker.ts
3. **MEDIUM**: Wrap stack trace logging with sanitizeMessage() in production
4. **MEDIUM**: Add basic URL validation for GRIST_BASE_URL env var (require https://)
5. **LOW**: Add dedicated security test suite for sanitizer, SSRF, malicious input
6. **LOW**: Drive coverage improvements toward 90% target, focus on src/worker.ts and src/tools/
