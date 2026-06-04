#!/usr/bin/env bash
# check-brand-casts.sh — enforce each wire brand's "sole constructor" invariant.
#
# Two phantom brands guard the two verified silent-data-corruption sites; each must be minted in ONE
# file or its structural guarantee degrades to discipline (the #26 lesson — a stray `as <Brand>` cast,
# or `as any` laundered into the type, re-opens the hole):
#
#   HomogeneousCols  (services/record-grouping.ts)  — rectangular column map; blocks FM1 column-blanking.
#   EncodedFields    (schemas/cell-codecs.ts)        — type-validated+encoded record; blocks FM4 AltText.
#
# This check fails if it finds an `as <Brand>` cast outside the brand's sole minter. Run by CI; also
# `npm run lint:brands`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Scan src + tests. Match `as <Brand>` tolerant of extra whitespace. Exclude the minter by FILE
# (grep --exclude matches the basename), NOT by a substring of the matched line — otherwise any line
# whose TEXT merely mentions the minter path would be whitelisted in any file.
check_brand() {
  local brand="$1" minter_file="$2" minter_fn="$3"
  local violations
  violations=$(grep -rEn "as[[:space:]]+${brand}\b" \
    "$ROOT/src" "$ROOT/tests" \
    --include="*.ts" \
    --exclude="$minter_file" \
    --exclude-dir=node_modules \
    2>/dev/null || true)

  if [[ -n "$violations" ]]; then
    echo "✗ Illegal ${brand} brand cast outside ${minter_file}:"
    echo "$violations" | sed 's/^/   /'
    echo ""
    echo "  Mint ${brand} only via ${minter_fn} in ${minter_file} — that is the single gate."
    echo "  Do not cast a bare map into the brand elsewhere."
    return 1
  fi
  echo "✓ ${brand} brand cast confined to ${minter_file} (sole constructor intact)."
}

check_brand "HomogeneousCols" "record-grouping.ts" "homogeneous()"
check_brand "EncodedFields" "cell-codecs.ts" "encodeChecked()"
