#!/usr/bin/env bash
# check-apply-chokepoint.sh — enforce the single REST `/apply` write emitter (FM3).
#
# FM3 was "two divergent write paths": `domain/operations/records.ts:updateRecords` and
# `tools/bulk-update-where.ts` each hand-built UserAction tuples and POSTed `/apply` on their own,
# bypassing the structural envelope gate (apply-response.ts). #27a deleted both and folded every write
# into `applyTuples` (tools/apply-spec.ts) — the ONE funnel that serializes typed UserActionObjects and
# runs `assertRetValueEnvelope` on the result. That convergence is currently true by construction; this
# check makes it true by ENFORCEMENT, so a second emitter can't quietly reappear and re-open the class.
#
# Invariant: across src/, there is exactly ONE `.post(... /apply ...)` call, and it lives in
# tools/apply-spec.ts (the `applyTuples` chokepoint). Any second emitter — in another file, or a second
# one inside apply-spec.ts away from the funnel — fails this check.
#
# Scope notes (honest):
#   - src/ ONLY. Integration tests legitimately POST `/apply` to build fixtures/probe the wire; that is
#     test scaffolding, not a production write path, so policing tests would false-positive.
#   - This is a grep guard, not a proof: a `/apply` path built into a variable and posted indirectly
#     would evade it (same inherent limit as check-brand-casts.sh). Combined with the type system —
#     every write flows through `UserActionObject → serializeUserActions → applyTuples` — it raises the
#     bar from "discipline" to "you must actively obfuscate to bypass," which is the goal.
#   - The WS undo path (grist-ws.ts `applyUserActionsById`) is a DIFFERENT transport and the single undo
#     emitter; it is intentionally out of scope here (not a divergent REST record-write).
#
# Run by CI; also `npm run lint:apply`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# A `.post(` call whose URL contains `/apply`: `.post`, an optional `<Generic>`, then `(` … `/apply`.
# Anchoring on the opening paren matches the real call `.post<ApplyResponse>(\`/docs/${docId}/apply\``
# while ignoring prose ("POST /apply", no dot) and grist-client's `path.includes('/apply')` error
# translation (no `.post(`). `.*` (not `[^)]*`) spans the path deliberately: a future
# `${encodeURIComponent(docId)}/apply` has a `)` before `/apply`, and a guard that errs toward flagging
# a recoverable false-positive is correct — a false-negative would silently let a divergent path through.
EMIT_RE='\.post(<[^>]*>)?\(.*/apply'
CHOKEPOINT='src/tools/apply-spec.ts'

hits=$(grep -rEn "$EMIT_RE" "$ROOT/src" --include="*.ts" --exclude-dir=node_modules 2>/dev/null || true)

# Hits outside the chokepoint file = a second, divergent emitter.
offenders=$(echo "$hits" | grep -v "/tools/apply-spec.ts:" | grep -E "$EMIT_RE" || true)
if [[ -n "$offenders" ]]; then
  echo "✗ Raw POST /apply found outside the ${CHOKEPOINT} chokepoint:"
  echo "$offenders" | sed 's/^/   /'
  echo ""
  echo "  Every write must funnel through applyTuples() in ${CHOKEPOINT} so the envelope gate"
  echo "  (assertRetValueEnvelope) runs on it. Route this op through apply-spec.ts; do not POST /apply"
  echo "  directly — that re-opens FM3 (two divergent write paths)."
  exit 1
fi

# Exactly one emitter must exist in the chokepoint — guards against a second `.post(/apply)` sneaking
# into apply-spec.ts itself (away from the funnel), and against the funnel being deleted entirely.
chokepoint_count=$(echo "$hits" | grep -c "/tools/apply-spec.ts:" || true)
if [[ "$chokepoint_count" -ne 1 ]]; then
  echo "✗ Expected exactly ONE POST /apply emitter in ${CHOKEPOINT}, found ${chokepoint_count}:"
  echo "$hits" | grep "/tools/apply-spec.ts:" | sed 's/^/   /' || true
  echo ""
  if [[ "$chokepoint_count" -eq 0 ]]; then
    echo "  The applyTuples() funnel appears to be gone. Writes must flow through a single gated /apply."
  else
    echo "  A second /apply emitter exists inside apply-spec.ts. Collapse it into applyTuples() so the"
    echo "  envelope gate covers every write (FM3: one write path, not two)."
  fi
  exit 1
fi

echo "✓ Single POST /apply emitter, confined to applyTuples() in ${CHOKEPOINT} (FM3 closed)."
