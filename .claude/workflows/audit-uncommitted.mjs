export const meta = {
  name: 'audit-uncommitted-tree',
  description: 'Audit the uncommitted working tree on v5-cleanup: classify change-groups, find loose ends + dangling refs, propose a commit plan',
  phases: [
    { title: 'Classify' },
    { title: 'Cross-cut' },
    { title: 'Synthesize' },
  ],
}

const REPO = '/Volumes/george/Developer/grist-mcp-server'

const GROUP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['group', 'one_line', 'completeness', 'coherent_commit', 'loose_ends', 'risks', 'notes'],
  properties: {
    group: { type: 'string' },
    one_line: { type: 'string', description: 'One sentence: what this change-group does' },
    completeness: { type: 'string', enum: ['complete', 'incomplete', 'unclear'] },
    coherent_commit: { type: 'boolean', description: 'Does this form one self-contained logical commit on its own?' },
    loose_ends: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['file', 'issue', 'severity'],
        properties: {
          file: { type: 'string' },
          issue: { type: 'string', description: 'TODO, WIP, half-finished edit, unstaged delta that looks unfinished, etc.' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
      },
    },
    risks: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['description', 'severity', 'evidence'],
        properties: {
          description: { type: 'string' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          evidence: { type: 'string', description: 'file:line or concrete diff excerpt' },
        },
      },
    },
    notes: { type: 'string' },
  },
}

const CROSS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['check', 'verdict', 'findings', 'summary'],
  properties: {
    check: { type: 'string' },
    verdict: { type: 'string', enum: ['clean', 'issues_found', 'inconclusive'] },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['detail', 'location', 'severity'],
        properties: {
          detail: { type: 'string' },
          location: { type: 'string', description: 'file:line or concrete reference' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
      },
    },
    summary: { type: 'string' },
  },
}

const SYNTH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['overall_state', 'commit_plan', 'loose_ends', 'blocking_risks', 'unstaged_assessment', 'recommended_next'],
  properties: {
    overall_state: { type: 'string', description: '2-3 sentences: is the tree coherent and commit-ready, or are there loose ends?' },
    commit_plan: {
      type: 'array',
      description: 'Proposed split of the uncommitted tree into coherent logical commits, in recommended order',
      items: {
        type: 'object', additionalProperties: false,
        required: ['commit_message', 'rationale', 'representative_files'],
        properties: {
          commit_message: { type: 'string' },
          rationale: { type: 'string' },
          representative_files: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    loose_ends: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['item', 'where', 'recommendation', 'severity'],
        properties: {
          item: { type: 'string' },
          where: { type: 'string' },
          recommendation: { type: 'string' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
      },
    },
    blocking_risks: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['risk', 'evidence', 'fix'],
        properties: {
          risk: { type: 'string' },
          evidence: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
    unstaged_assessment: { type: 'string', description: 'Are the 9 unstaged-delta files finished work to stage, or broken WIP? Verdict per the riskiest ones.' },
    recommended_next: { type: 'string' },
  },
}

const STAGED_CMD = `git -C ${REPO} diff --cached --`
const UNSTAGED_CMD = `git -C ${REPO} diff --`

const groups = [
  {
    key: 'apply-spec-tool',
    files: 'src/tools/apply-spec.ts tests/integration/tools/apply-spec.test.ts tests/integration/tools/pages-ops.test.ts',
    focus: 'This is the grist_apply_spec tool (1847 new lines) — both the write ops (keyed upsert / update_where / add_table) AND the pages ops (create_page/set_layout/rename_page/remove_page), plus its two live integration test files. Assess whether the tool is internally coherent and complete, whether the op union and runtime guards are consistent, whether the two test files cover the ops, and whether anything looks half-wired or TODO.',
  },
  {
    key: 'apply-support-layer',
    files: 'src/services/action-builder.ts src/services/action-serializer.ts src/validators/apply-response.ts src/types.ts',
    focus: 'The builder/serializer/validator/types layer feeding grist_apply_spec. NOTE: validators/apply-response.ts is PARTIALLY STAGED (86 lines staged + 90 lines unstaged) — diff BOTH staged and unstaged for it and judge whether the unstaged delta is finished or WIP. Check that action-builder/serializer/types are consistent with how apply-spec.ts uses them (e.g. CreateViewSectionAction.tableId rename, removed RemoveView variant).',
  },
  {
    key: 'schema-read-path',
    files: 'src/tools/get-schema.ts src/services/schema-cache.ts src/services/record-grouping.ts tests/unit/services/record-grouping.test.ts',
    focus: 'The read path: get-schema (includePages addition), schema-cache (the s. to t. summarySourceTable fix), and record-grouping (used by grist_query). NOTE: record-grouping.ts is PARTIALLY STAGED (staged + 12 unstaged lines) — diff both and judge the unstaged delta. Confirm record-grouping has a corresponding test and the get-schema/schema-cache changes are complete.',
  },
  {
    key: 'cell-codecs-inflight',
    files: 'src/schemas/cell-codecs.ts src/schemas/api-responses.ts src/schemas/output-schemas.ts tests/unit/schemas/cell-codecs.test.ts',
    focus: 'THE RISKIEST GROUP. cell-codecs.ts has +195 lines UNSTAGED (nothing staged for it per index) and its test has +116 unstaged. api-responses.ts has a 1-line unstaged change. This looks like active in-flight work. Diff the unstaged changes for these and read the files. Determine: is this a finished, self-consistent change or work-in-progress? Does cell-codecs.ts still compile in shape (no obvious syntax/half-edit)? Does the test match the new code? Is there a pre-existing complexity warning on decodeFromApi and did this change touch it?',
  },
  {
    key: 'dead-code-purge',
    files: 'src/vendor/grist-core src/worker.ts wrangler.jsonc src/services/declarative-layout src/services/pages-builder.ts src/schemas/pages-widgets.ts src/tools/bulk-update-where.ts src/domain/operations/records.ts tests/builders tests/fixtures tests/factories tests/helpers tests/exploratory',
    focus: 'The large deletion set: vendored grist-core TS+py sources, the Cloudflare worker + wrangler.jsonc, declarative-layout/, pages-builder.ts, pages-widgets.ts, bulk-update-where.ts, domain/operations/records.ts, and the deleted test infrastructure (builders/fixtures/factories/helpers/exploratory) + their unit tests. Use git status and the staged --stat. Assess: is the purge coherent (do these belong together or are they separable concerns — e.g. vendor-purge vs worker-purge vs pages-deadcode vs test-infra)? Are these deletions a precondition for the new tools or independent cleanup? DO NOT hunt for dangling references — a separate agent does that; focus on grouping + completeness of the deletions.',
  },
  {
    key: 'tooling-config-docs',
    files: 'scripts/check-brand-casts.sh scripts/check-vendor-drift.sh .github/workflows/ci.yml CLAUDE.md README.md SECURITY.md manifest.json package.json server.json .gitignore .mcpbignore src/registry/tool-definitions.ts src/server.ts src/errors/ApiError.ts src/utils/response-cache.ts src/utils/runtime.ts src/services/grist-ws.ts .claude/research/wire-validation-results.md .claude/research/write-architecture.md',
    focus: 'Tooling/config/docs/misc. NOTE several PARTIALLY-STAGED files: scripts/check-brand-casts.sh (new file + 61 unstaged lines — looks like a rewrite), .claude/research/write-architecture.md (staged + 12 unstaged), package-lock.json/bun.lock (lockfile churn). Diff both staged and unstaged where relevant. Key questions: (1) is check-brand-casts.sh a finished CI gate and is it wired into ci.yml? (2) do manifest.json/README/tool-definitions reflect the CURRENT tool set (grist_apply_spec with pages + grist_query)? (3) any doc claiming a tool/feature that does not exist? (4) is the grist-ws.ts change finished? Group these into doc-vs-tooling-vs-config buckets.',
  },
]

const crosscuts = [
  {
    key: 'dangling-refs',
    prompt: `You are auditing branch v5-cleanup of the Grist MCP server at ${REPO}. A large set of modules was DELETED in the uncommitted change-set. Your job: find EVERY surviving reference in the current working tree to any deleted module — an import, a re-export, a path string, a test reference, a tsconfig/biome/package.json path, a script path.

DELETED modules/paths (search for these names):
- src/services/declarative-layout/ (executor, from-layout-spec, schema, to-layout-spec, widget-registry)
- src/services/pages-builder
- src/schemas/pages-widgets
- src/tools/bulk-update-where
- src/domain/operations/records  (and possibly the whole src/domain tree)
- src/worker  (and wrangler.jsonc / cloudflare worker)
- src/vendor/grist-core/* : ApiError, DocActions, DocApiTypes, TableOperations, TableOperationsImpl, Triggers, gristTypes, objtypes, roles, schema (the .ts), useractions (the .py)
- tests/builders, tests/fixtures, tests/factories, tests/helpers, tests/exploratory

Method: run grep across src/ tests/ scripts/ and root config files. For example:
  git -C ${REPO} grep -n "declarative-layout" -- src tests scripts
  git -C ${REPO} grep -nE "pages-builder|pages-widgets|bulk-update-where|domain/operations|TableOperations|vendor/grist-core|wrangler|cloudflare|gristTypes|objtypes" -- src tests scripts
  git -C ${REPO} grep -nE "from .\\.*/worker|tests/(builders|fixtures|factories|helpers|exploratory)" -- src tests
Also inspect tsconfig*.json, biome.json, package.json scripts, .mcpbignore, manifest.json for stale paths.

IMPORTANT: a reference inside a file that is ITSELF deleted does not count (git grep on the working tree won't show deleted files, which is correct). Report each SURVIVING reference as a finding with exact file:line. If there are genuinely none, verdict 'clean'. Be exhaustive — a single missed import means the build breaks. Do not run the test suite.`,
  },
  {
    key: 'staged-vs-working',
    prompt: `You are auditing branch v5-cleanup at ${REPO}. Several files have BOTH staged and unstaged changes (the index differs from HEAD AND the working tree differs from the index). Committing the index right now would capture an intermediate state that excludes the unstaged deltas.

The partially-staged / unstaged-delta files are:
- src/schemas/cell-codecs.ts  (unstaged +195, nothing staged)
- tests/unit/schemas/cell-codecs.test.ts (unstaged +116)
- src/schemas/api-responses.ts (unstaged 1 line)
- src/validators/apply-response.ts (staged +86, unstaged +90)
- src/services/record-grouping.ts (staged add, unstaged +12)
- scripts/check-brand-casts.sh (staged add, unstaged +61/rewrite)
- .claude/research/write-architecture.md (staged add, unstaged +12)
- bun.lock (staged + unstaged)
- package-lock.json (staged + unstaged)

For EACH file: run the unstaged diff via "${UNSTAGED_CMD} FILE" and, where useful, the staged diff via "${STAGED_CMD} FILE". Characterize the unstaged delta: is it (a) a finished continuation that should be staged before commit, (b) genuine WIP that is not yet coherent, or (c) noise (lockfile churn)? Flag any file where the STAGED-only state would be broken/incoherent if committed without the unstaged part (e.g. apply-response.ts staged half references something only the unstaged half defines). Be concrete. Do not run the test suite.`,
  },
  {
    key: 'tool-surface-coherence',
    prompt: `You are auditing branch v5-cleanup at ${REPO}. Verify the MCP tool surface is internally coherent across all the places that describe it. The intended current surface (per project notes) is: grist_get_workspaces, grist_create_document, grist_get_schema, grist_query, and grist_apply_spec (the latter now including pages ops create_page/set_layout/rename_page/remove_page). Older cuts removed grist_run, bulk-update-where, and several discovery tools.

Check for agreement / drift across:
1. src/registry/tool-definitions.ts (the ALL_TOOLS aggregator) — what is the actual registered list?
2. src/server.ts SERVER_INSTRUCTIONS / the server advertised tools — does it name any tool that is NOT registered? (The v5 plan flagged that SERVER_INSTRUCTIONS once advertised 7 phantom tools — confirm whether that is fixed.)
3. manifest.json — does its tools list match ALL_TOOLS?
4. README.md tools table — does it match?
5. Any dead tool exports still present (e.g. GET_DOCUMENTS_TOOL / GET_TABLES_TOOL).

Method: read tool-definitions.ts, server.ts, manifest.json, and grep README.md. Report each mismatch (tool advertised-but-unregistered, registered-but-undocumented, dead export) with file:line. verdict 'clean' only if all five sources agree. Do not run the test suite.`,
  },
]

const classifyPrompt = (g) => `You are auditing the UNCOMMITTED working tree on branch v5-cleanup of the Grist MCP server at ${REPO}. Audit ONLY this change-group.

Files in scope: ${g.files}

Focus: ${g.focus}

Method:
- Run the staged diff via "${STAGED_CMD} FILES" and the unstaged diff via "${UNSTAGED_CMD} FILES" (substitute the in-scope files). For deleted/added whole files, use "git -C ${REPO} status" and the staged --stat.
- Read the actual files where you need context the diff alone does not give.
- Judge: what does this group do, is it COMPLETE, does it form a COHERENT self-contained commit, what loose ends exist (TODOs, WIP, unfinished unstaged deltas, half-wired code), what risks exist (inconsistency, missing wiring, things that will not compile, contract drift).

Be concrete — cite file:line or quote the diff. Do NOT run the build or test suite (a separate process is doing that). Do NOT hunt cross-file dangling references (a separate agent owns that). Return ONLY the structured assessment for this group.`

phase('Classify')
log(`Auditing uncommitted tree: ${groups.length} change-groups + ${crosscuts.length} cross-cutting checks`)

const allThunks = [
  ...groups.map((g) => () => agent(classifyPrompt(g), { label: `classify:${g.key}`, phase: 'Classify', schema: GROUP_SCHEMA })),
  ...crosscuts.map((c) => () => agent(c.prompt, { label: `xcut:${c.key}`, phase: 'Cross-cut', schema: CROSS_SCHEMA })),
]
const results = await parallel(allThunks)
const groupResults = results.slice(0, groups.length).filter(Boolean)
const crossResults = results.slice(groups.length).filter(Boolean)

phase('Synthesize')
const synth = await agent(
  `You are the lead auditor. Below are structured assessments of the uncommitted working tree on branch v5-cleanup of the Grist MCP server (the grist_apply_spec write+pages tool, grist_query read tool, a large dead-code purge, and some in-flight schema work).

CHANGE-GROUP ASSESSMENTS:
${JSON.stringify(groupResults, null, 2)}

CROSS-CUTTING CHECKS:
${JSON.stringify(crossResults, null, 2)}

Produce a synthesis for the maintainer (who follows stage-don't-commit, so this informs how to split + sequence commits — do NOT assume anything is committed yet). Requirements:
- overall_state: is the tree coherent and ready to be carved into commits, or are there loose ends that must be resolved first?
- commit_plan: propose how to split the uncommitted tree into coherent, independently-reviewable logical commits, in dependency order (e.g. dead-code purge, then read path, then write/apply_spec+pages, then schema/cell-codecs, then docs/config). Each with a message, rationale, and representative files.
- loose_ends: concrete unfinished items (especially the cell-codecs.ts +195 unstaged and apply-response.ts partial-stage) with a recommendation and severity.
- blocking_risks: anything that would break the build/tests or commit a broken intermediate (dangling refs, partial-stage incoherence). Cite the cross-cut evidence.
- unstaged_assessment: are the 9 unstaged-delta files finished work to stage, or broken WIP? Give a verdict on the riskiest (cell-codecs, apply-response, record-grouping, check-brand-casts).
- recommended_next: the single best next action.

Prefer precision over breadth. Only assert a loose end or risk that the assessments/checks actually support with evidence.`,
  { label: 'synthesize', phase: 'Synthesize', schema: SYNTH_SCHEMA },
)

return { groups: groupResults, crosscuts: crossResults, synthesis: synth }
