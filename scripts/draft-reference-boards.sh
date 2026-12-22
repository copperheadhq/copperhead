#!/usr/bin/env bash
# Regression-test the drafting engine against the committed reference boards:
# re-draft a copy, byte-compare to the reference, render for eyeballing.
# --update copies the fresh draft and render over reference/ (review the diff).
set -euo pipefail
cd "$(dirname "$0")/.."

UPDATE=0
for arg in "$@"; do
  [ "$arg" = "--update" ] && UPDATE=1
done

# Rendering is optional when comparing. Under --update we need a fresh
# PNG before replacing either file in the board's reference directory.
render_board() {
  local sch="$1" png="$2" svg clean
  svg="${png%.png}.svg"
  clean="${png%.png}.clean.svg"
  # This function is called in an if, so errexit does not apply inside it.
  kicad-cli sch export svg --no-background-color -o "$(dirname "$png")" "$sch" >/dev/null || return 1
  # Drop KiCad's invisible searchable-text layer: ImageMagick paints it.
  node -e '
    const fs = require("fs");
    const svg = fs.readFileSync(process.argv[1], "utf8");
    fs.writeFileSync(process.argv[2], svg.replace(/<text[^>]*>[\s\S]*?<\/text>/g, ""));
  ' "$svg" "$clean" || return 1
  convert -density 150 -background white -flatten "$clean" "$png" || return 1
  test -s "$png"
}

FAIL=0
for board_dir in manual-tests/reference-boards/*/; do
  board="$(basename "$board_dir")"
  run="manual-tests/runs/reference-boards/$board"
  rm -rf "$run"
  mkdir -p "$run"
  cp -r "$board_dir"/. "$run/"
  rm -rf "$run/reference"
  echo "[$board] drafting..."
  npx tsx src/cli.ts --repo "$run" draft schematic
  sch="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$run/.copperhead/config.json','utf8')).schematic)")"
  ref="$board_dir/reference/$(basename "$sch")"
  if [ "$UPDATE" = 0 ]; then
    if cmp -s "$run/$sch" "$ref"; then
      echo "[$board] byte-identical to reference"
    else
      echo "[$board] DIFFERS from reference:"
      diff "$ref" "$run/$sch" | head -20 || true
      FAIL=1
    fi
  fi

  png="$run/render/$(basename "$sch" .kicad_sch).png"
  if command -v kicad-cli >/dev/null && command -v convert >/dev/null && render_board "$run/$sch" "$png"; then
    echo "[$board] rendered $png (reference: $board_dir/reference/)"
    if [ "$UPDATE" = 1 ]; then
      cp "$run/$sch" "$png" "$board_dir/reference/"
      echo "[$board] reference schematic and render updated"
    fi
  elif [ "$UPDATE" = 1 ]; then
    echo "[$board] no fresh PNG, leaving both reference files unchanged" >&2
    FAIL=1
  else
    echo "[$board] PNG preview unavailable, keeping the schematic comparison" >&2
  fi
done
exit $FAIL
