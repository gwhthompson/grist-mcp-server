#!/usr/bin/env bash
# check-apply-chokepoint.sh — enforce the single write emitter (FM3, v6 edition).
#
# FM3 was "two divergent write paths": two modules hand-built UserAction tuples and POSTed them on
# their own, bypassing the shared gate. #27a folded every write into one funnel; v6 moved that funnel
# from REST `/apply` onto the Comm WebSocket, where it buys something REST structurally cannot — the
# whole spec rides ONE bundle, so its applies chain into a single undo unit (probe A3).
#
# Two invariants, both grep-enforced across src/:
#
#   1. NO REST `/apply` emitter survives. The WS lane is the write lane; a REST write would sit
#      outside the bundle, outside the undoToken, and outside compensating rollback.
#   2. EXACTLY ONE `.applyUserActions(` call site outside validate.ts, and it is the session recorder
#      in tools/apply-spec.ts. This is the live seam with tools/pages.ts: pages ops are handed that
#      recorder and must never call `doc.applyUserActions` themselves, or their writes silently drop
#      out of the undo token and out of mid-spec rollback.
#
# Scope notes (honest):
#   - src/ ONLY. Tests legitimately apply actions directly to build fixtures and probe the wire.
#   - src/validate.ts is exempt from (2) by design: its replay runs on a throwaway FORK, which has no
#     undo token to join and is deleted seconds later. Different lane, deliberately unbundled.
#   - `applyUserActionsById` (undo mode + compensating rollback) is a different call and out of scope,
#     as it was in the REST-era version of this check.
#   - This is a grep guard, not a proof: a call built through an indirection would evade it. Combined
#     with the ApplyRecorder type threaded through pages.ts, it raises the bar from "discipline" to
#     "you must actively obfuscate to bypass", which is the goal.
#
# Run by CI; also `npm run lint:apply`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHOKEPOINT='src/tools/apply-spec.ts'

# ── 1. No REST /apply write survives ─────────────────────────────────────────
# Matches both the v5 client shape (`.post<T>(`…/apply`)`) and the v6 transport shape
# (`rest(env, 'POST', `…/apply`)`). Prose mentions of "/apply" carry neither, so they don't match.
REST_RE="(\.post(<[^>]*>)?\(.*/apply)|(rest(<[^>]*>)?\([^)]*['\"]POST['\"].*/apply)"

rest_hits=$(grep -rEn "$REST_RE" "$ROOT/src" --include="*.ts" --exclude-dir=node_modules 2>/dev/null || true)
if [[ -n "$rest_hits" ]]; then
  echo "✗ REST /apply write found — the WS lane is the only write lane in v6:"
  echo "$rest_hits" | sed 's/^/   /'
  echo ""
  echo "  A REST write cannot join the session bundle, so it lands outside the undoToken and outside"
  echo "  compensating rollback. Route it through the recorder in ${CHOKEPOINT}."
  exit 1
fi

# ── 2. One applyUserActions emitter, in the chokepoint ───────────────────────
WS_RE='\.applyUserActions\('

ws_hits=$(grep -rEn "$WS_RE" "$ROOT/src" --include="*.ts" --exclude-dir=node_modules 2>/dev/null \
  | grep -v "/src/validate.ts:" || true)

offenders=$(echo "$ws_hits" | grep -v "/tools/apply-spec.ts:" | grep -E "$WS_RE" || true)
if [[ -n "$offenders" ]]; then
  echo "✗ applyUserActions called outside the ${CHOKEPOINT} recorder:"
  echo "$offenders" | sed 's/^/   /'
  echo ""
  echo "  Every write must go through the orchestrator's ApplyRecorder so its {actionNum, actionHash}"
  echo "  enters the spec's one undo token. Pages ops receive that recorder as their \`apply\` argument"
  echo "  (see the contract header in src/tools/pages.ts); use it instead of doc.applyUserActions."
  exit 1
fi

chokepoint_count=$(echo "$ws_hits" | grep -c "/tools/apply-spec.ts:" || true)
if [[ "$chokepoint_count" -ne 1 ]]; then
  echo "✗ Expected exactly ONE applyUserActions emitter in ${CHOKEPOINT}, found ${chokepoint_count}:"
  echo "$ws_hits" | grep "/tools/apply-spec.ts:" | sed 's/^/   /' || true
  echo ""
  if [[ "$chokepoint_count" -eq 0 ]]; then
    echo "  The recorder appears to be gone. Writes must flow through a single recording apply."
  else
    echo "  A second emitter exists inside apply-spec.ts. Collapse it into the session recorder so"
    echo "  every write is recorded for the undo token (FM3: one write path, not two)."
  fi
  exit 1
fi

echo "✓ No REST /apply writes; single applyUserActions recorder in ${CHOKEPOINT} (FM3 closed)."
