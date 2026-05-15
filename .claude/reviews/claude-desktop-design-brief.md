# MCP code-execution patterns: a handoff brief

## What this is

A design brief for a Grist-shaped MCP server that uses the "code execution with MCP" pattern instead of the traditional tools-shaped pattern. Written after a conversation in claude.ai exploring how Claude's sandbox capabilities compose with MCP servers, and how to apply the resulting patterns to a relational-spreadsheet target like Grist.

Audience: Claude Code, picking this up to scaffold or build the thing.

---

## 1. What Claude (in claude.ai) can actually do at runtime

**Sandbox.** Each claude.ai conversation has an Ubuntu 24 container attached. Python 3 and Node.js are available. `pip install --break-system-packages` works; `npm install` works; network is allowed.

**Tools that drive it:**
- `bash_tool` — runs shell commands.
- `create_file` — writes a file at a given path.
- `str_replace` — surgical edits by unique-string match.
- `view` — reads files, lists directories.

**Working directories:**
- `/home/claude` — scratch space, not visible to the user.
- `/mnt/user-data/uploads` — read-only, where uploaded files land.
- `/mnt/user-data/outputs` — where finished files go to become downloadable.

**Persistence:**
- **Within a conversation:** yes. State (installed packages, files, running processes) carries across turns.
- **Between conversations:** no. Each new chat is a fresh container.

---

## 2. How MCPs compose with this

Two directions:

**MCP → sandbox.** Server returns data, code, or schemas; Claude writes them to disk and executes locally. The sandbox becomes the "verify and iterate" layer for whatever the MCP surfaces.

**Sandbox → MCP.** Claude composes multi-step operations as code, calling the MCP's tools from inside that code rather than via separate tool-call round trips. This is the high-leverage direction.

---

## 3. The validator/grammar-shipping pattern

The general idea: instead of N round trips of "submit → server validates → server rejects → retry," the server ships the validator/grammar/schema to the host, and the host iterates locally until it has something valid. One MCP round trip brackets some local iteration.

Concrete shapes:
- **Schema only:** ship a JSON Schema. Both ends validate using `jsonschema` (Python) or `ajv`/`zod` (TS).
- **Typed SDK:** ship the schemas; the host generates a typed SDK from them. Calls that don't typecheck never leave the sandbox.
- **Schema + property tests:** ship a Hypothesis or fast-check test file; iterate against goldens locally.
- **Grammar + parser:** for DSL-shaped outputs, ship a Lark or peggy grammar; parse locally with exact line/column errors.

Wins: kill N model turns. Intermediate failures never hit the wire. Local errors are actual library output, not serialised versions.

---

## 4. The canonical 2025–2026 patterns

### Code Execution with MCP (Anthropic, November 2025)

Tools-as-files. Each MCP tool becomes a TypeScript file on disk wrapping `callMCPTool()`. Agent navigates the filesystem to discover tools, imports the ones it needs, composes multi-step workflows in code. Big wins from filtering data in the execution environment before it reaches the model context.

### Code Mode (Cloudflare, September 2025)

Single `execute_code` tool. Agent gets one tool that runs TypeScript in a sandbox; the MCP server's tools become a typed TS API inside that sandbox. Cloudflare's MCP server exposes 2,500+ Cloudflare API endpoints through two tools (`search`, `execute`) in ~1,000 tokens.

### Measurements

- Anthropic's Google-Drive-to-Salesforce example: 150K tokens → 2K tokens (98.7% reduction).
- AIMultiple's GPT-4.1 test against Bright Data MCP: 78.5% input token reduction, 2.2× output, 77.4% net reduction, 100% task success.
- Cloudflare API: 2,500 endpoints → 2 tools, ~1,000 tokens.

---

## 5. MCP protocol-level foundations

### Spec revision 2025-06-18

- **`outputSchema`** — JSON Schema declaring the structure of tool results.
- **`structuredContent`** — the validated structured field in `CallToolResult`.

### Spec revision 2025-11-25

- **Sampling with tools** — servers can call back into the host LLM mid-tool.
- **URL mode elicitation** (SEP-1036) — out-of-band flows for OAuth, payments, credential collection.
- **Tool/resource icons**, default values for elicitation fields.

---

## 6. Recommended stacks

### TypeScript

- `@modelcontextprotocol/sdk` 1.x — server SDK.
- **Zod** as source of truth. Emit JSON Schema for the wire via `z.toJSONSchema()`; generate sandbox `.d.ts` from the same source.
- `@cloudflare/codemode` — `generateTypes()` usable standalone. `DynamicWorkerExecutor` for V8-isolate sandboxing.
- **Sandboxing:** Deno permissions, V8 isolates, or Node `vm` (weakest).

### Python

- **FastMCP 2.x** — type-annotated returns automatically become structured outputs.
- **Pydantic** for all schema-shaped things.

### Schema-as-source-of-truth

Write once in Zod or Pydantic. Emit:
1. JSON Schema for the MCP `inputSchema` / `outputSchema` on the wire.
2. Language-specific types for the sandbox (`.d.ts` for TS, `.py` for Python).

---

## 7. Applying this to Grist

### Why Grist is a high-value target for code execution

- **Dynamic schema.** A Grist document's tables and columns are user-editable, so you can't ship static models in a tool definition. Models have to be generated per-document at connection time.
- **Relational shape.** Refs and RefLists are the whole point of Grist over Excel. Multi-table joins in flat tool calls are painful; in code they're one SQL query or a comprehension.
- **Mixed read/write affordances.** The SQL endpoint is the right read path (joins, aggregates, filters happen in SQLite, not in the model context). The `/records` endpoint with `require`-based upsert is the right write path.
- **SQLite under the hood.** All Grist documents are SQLite databases. The SQL endpoint runs directly against SQLite with defensive measures and a configurable timeout (`GRIST_SQL_TIMEOUT_MSEC`, default 1000ms).

### Recommended architecture

**Two MCP tools, not twenty:**

1. `inspect_schema` — introspects the connected Grist document. Returns generated `models.py` (Pydantic models per table) plus a short skill-style README explaining the preloaded `doc` object. Costs a few hundred tokens, called once per session.
2. `execute_python` — runs Python in a sandbox with the typed client and models preloaded. Returns `{stdout, result, result_type, rows_inspected, rows_returned}`.

**Schema generation at connection time:**

```python
class Customer(BaseModel):
    id: int
    Name: str
    Region: Literal["EMEA", "NA", "APAC"]   # Choice column → Literal
    SignupDate: Optional[date] = None

class Invoice(BaseModel):
    id: int
    Number: str
    Customer: Optional[int] = None           # Ref:Customers → int (row id)
    Status: Literal["draft", "sent", "paid", "overdue"]
    Issued: Optional[date] = None
    Total: float
```

**Sandbox preamble** (preloaded, agent never writes):

```python
from grist_client import doc
from models import Customer, Invoice, ...
```

**Agent code (representative):**

```python
rows = doc.sql("""
    SELECT c.Name, SUM(i.Total) AS exposure
    FROM Invoices i
    JOIN Customers c ON i.Customer = c.id
    WHERE i.Status IN ('sent', 'overdue')
      AND c.Region = 'EMEA'
    GROUP BY c.Name
    ORDER BY exposure DESC
""")
result = rows[:10]
```

One MCP round trip. The other thousands of rows never enter the context window.

### Read vs write split

- **Read** through `doc.sql(...)`. Full SQL — joins, aggregates, window functions, CTEs.
- **Write** through `doc.{Table}.upsert(...)` which hits `/records` with the `require`-based upsert semantics.
- **Schema changes** through `doc.{Table}.add_column(...)` etc., gated behind a separate `schema_write` permission scope.

### Grist-specific gotchas

- Numeric columns are float-backed.
- The `id` column is special, hidden by default. Always include in models.
- Refs store row IDs, not values. Expose `.resolve()` for lazy lookup.
- Attachments are global int IDs, not paths.
- Table IDs start with capital letters; Grist prepends "T" if needed.
- SQL timeout — surface as structured exception so agent can retry with narrower query.
- Sandbox SQL is SELECT-only.

### outputSchema for `execute_python`

```json
{
  "type": "object",
  "properties": {
    "stdout": {"type": "string"},
    "result": {"description": "JSON-serialisable return value"},
    "result_type": {"type": "string"},
    "rows_inspected": {"type": "integer"},
    "rows_returned": {"type": "integer"},
    "elapsed_ms": {"type": "integer"}
  },
  "required": ["stdout", "result_type", "elapsed_ms"]
}
```

Surfacing `rows_inspected` vs `rows_returned` to the model is doing real work — it makes filtering efficiency observable.

### Permissions

Mirror Xe138's scope model: token-based per-document permissions with separate `read`, `write`, and `schema` scopes.

---

## 8. Suggested build order

1. **Schema introspector + model generator.** Standalone module: given a Grist API key and docId, emit a `models.py`.
2. **Typed client wrapper.** `doc` object with `.sql()`, `.{Table}.list()`, `.{Table}.upsert()`. Pydantic in, Pydantic out.
3. **Sandbox runner.** Subprocess + firejail or container.
4. **MCP server (FastMCP).** Two tools: `inspect_schema`, `execute_python`. `outputSchema` declared.
5. **Connection-time bootstrap.** On MCP `initialize`, run the introspector and write `models.py` into the sandbox.
6. **Permission scopes.** Read-only by default; opt in to write and schema scopes.

Stretch:
- TypeScript variant using `@cloudflare/codemode/generateTypes()`.
- Elicitation flows for destructive operations.
- Sampling-based "explain this column" affordances.

---

## 9. Open design questions

- Multi-document sessions — preload as `doc1`/`doc2` vs re-bootstrap per call?
- Schema change detection — invalidate on every call vs rely on user re-inspect?
- Formula columns — `Field(frozen=True)` and skip on upsert path?
- Caching SQL results per-session by hash?

---

## 10. References

- Anthropic — "Code execution with MCP" (Nov 2025): https://www.anthropic.com/engineering/code-execution-with-mcp
- Cloudflare — "Code Mode" (Sep 2025): https://blog.cloudflare.com/code-mode/
- Cloudflare — "Code Mode for MCP" (Feb 2026): https://blog.cloudflare.com/code-mode-mcp/
- MCP 2025-06-18 spec (outputSchema, structuredContent): https://modelcontextprotocol.io/specification/2025-06-18/
- MCP 2025-11-25 spec (sampling with tools, URL elicitation): https://modelcontextprotocol.io/specification/2025-11-25/
- `@cloudflare/codemode`: https://www.npmjs.com/package/@cloudflare/codemode
- Grist REST API: https://support.getgrist.com/api/
- `pygrister`: https://github.com/ricpol/pygrister
