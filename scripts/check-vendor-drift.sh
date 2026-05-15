#!/usr/bin/env bash
# check-vendor-drift.sh — verify vendored grist-core files match upstream at the
# pinned tag. Documented modifications (see src/vendor/grist-core/UPSTREAM.md)
# are normalised before diffing so they don't trigger false positives.
set -euo pipefail

GRIST_TAG="v1.7.13"
GRIST_REPO="https://raw.githubusercontent.com/gristlabs/grist-core/${GRIST_TAG}"
VENDOR_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/src/vendor/grist-core"

# Parallel arrays — bash 3.2 compatible (macOS ships bash 3.2 at /bin/bash).
FILES=(
  objtypes.ts
  GristData.ts
  useractions.py
  formula_prompt.py
  DocActions.ts
  gristTypes.ts
  schema.ts
  ApiError.ts
  roles.ts
  Triggers.ts
  DocApiTypes.ts
  TableOperations.ts
  TableOperationsImpl.ts
)
UPSTREAM_PATHS=(
  app/plugin/objtypes.ts
  app/plugin/GristData.ts
  sandbox/grist/useractions.py
  sandbox/grist/formula_prompt.py
  app/common/DocActions.ts
  app/common/gristTypes.ts
  app/common/schema.ts
  app/common/ApiError.ts
  app/common/roles.ts
  app/common/Triggers.ts
  app/plugin/DocApiTypes.ts
  app/plugin/TableOperations.ts
  app/plugin/TableOperationsImpl.ts
)

tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT

# Fetch all files in parallel; record PIDs so we can attribute failures.
pids=()
for i in "${!FILES[@]}"; do
  curl -fsSL -o "$tmpdir/${FILES[$i]}" "${GRIST_REPO}/${UPSTREAM_PATHS[$i]}" &
  pids+=("$!")
done

fetch_failed=0
for i in "${!pids[@]}"; do
  if ! wait "${pids[$i]}"; then
    echo "✗ Failed to fetch ${GRIST_REPO}/${UPSTREAM_PATHS[$i]}" >&2
    fetch_failed=1
  fi
done
[ "$fetch_failed" -eq 1 ] && exit 2

# Diff each file. Documented exemptions for objtypes.ts only (see UPSTREAM.md):
# - VENDORED header comment (single line)
# - import { CellValue, GristObjCode } from "..."  (path differs: "app/plugin/GristData" vs "./GristData.js")
# - lodash isPlainObject import removed; inline equivalent added
# All other vendored files are byte-identical to upstream (no modifications).
drift=0
for i in "${!FILES[@]}"; do
  file="${FILES[$i]}"
  if ! diff -q \
      --ignore-matching-lines='^// VENDORED' \
      --ignore-matching-lines='^import { CellValue, GristObjCode } from ' \
      --ignore-matching-lines='^import isPlainObject from ' \
      --ignore-matching-lines='^const isPlainObject = ' \
      --ignore-matching-lines='^  typeof v === "object"' \
      "$tmpdir/$file" "$VENDOR_DIR/$file" > /dev/null; then
    echo "✗ Drift detected in $file"
    echo "  Upstream:  ${GRIST_REPO}/${UPSTREAM_PATHS[$i]}"
    echo "  Run: diff -u '$tmpdir/$file' '$VENDOR_DIR/$file'"
    drift=1
  else
    echo "✓ $file matches upstream"
  fi
done

if [ $drift -eq 1 ]; then
  echo ""
  echo "Drift detected. Either:"
  echo "  - Upstream changed at tag $GRIST_TAG (someone re-tagged — investigate)"
  echo "  - The vendored copy was edited directly (don't do that — see UPSTREAM.md)"
  exit 1
fi

echo ""
echo "All vendored files match upstream at $GRIST_TAG."
