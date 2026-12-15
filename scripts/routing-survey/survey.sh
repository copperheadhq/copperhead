#!/usr/bin/env bash
# survey.sh <work dir> [id ...]
#
# Strip and re-route the boards in boards.tsv with this checkout's
# `copperhead route`, and measure the published, stripped and routed boards
# (docs/src/content/docs/reference/routing-survey.md). Each board is cloned at
# its pinned commit under <work dir>/src; results go to <work dir>/<id>/out.
#
# Needs: git, kicad-cli on PATH, KiCad's Python (COPPERHEAD_KICAD_PYTHON, or
# the macOS app's), and a router copperhead can find (JAVA_HOME and
# COPPERHEAD_FREEROUTING_JAR, or router.* in your config). The route's time
# limit is SURVEY_TIMEOUT_SEC (default 1800).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
work=${1:?usage: survey.sh <work dir> [id ...]}
shift
mkdir -p "$work"
work=$(cd "$work" && pwd)
py=${COPPERHEAD_KICAD_PYTHON:-/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/Current/bin/python3}
timeout=${SURVEY_TIMEOUT_SEC:-1800}
tsx="$root/node_modules/.bin/tsx"
[ -x "$tsx" ] || { echo "run npm ci in $root first" >&2; exit 1; }
command -v kicad-cli >/dev/null || { echo "kicad-cli is not on PATH" >&2; exit 1; }

# KiCad's Python, isolated (-I), keeping only lines that are JSON (pcbnew prints SWIG warnings to stdout)
kpy() { "$py" -I "$@" 2>/dev/null | grep '^{' || true; }

grep -v '^#' "$here/boards.tsv" | while IFS=$'\t' read -r id repo commit dir pcb _name _maker _licence; do
  if [ $# -gt 0 ] && [[ " $* " != *" $id "* ]]; then continue; fi
  # a clone per board, not per repository: boards surveyed at once (several
  # survey.sh runs on one work dir) never clone into or check out the same tree
  src="$work/src/$id"
  if [ ! -d "$src/.git" ]; then git clone -q --filter=blob:none "$repo" "$src"; fi
  git -C "$src" checkout -q "$commit"

  w="$work/$id"
  rm -rf "${w:?}"
  mkdir -p "$w/out"
  for v in golden start; do rsync -a --exclude .git "$src/$dir/" "$w/$v/"; done
  # the published board, saved by this KiCad, and the stripped board made from it
  (cd "$w" && kpy "$here/prep.py" "golden/$pcb" "start/$pcb" > out/strip.json)
  # the root sheet: the schematic named after the board, else the first one
  sch="${pcb%.kicad_pcb}.kicad_sch"
  [ -f "$w/start/$sch" ] || sch=$(cd "$w/start" && ls -- *.kicad_sch | head -1)
  mkdir -p "$w/start/.copperhead"
  printf '{\n  "board": "%s",\n  "schematic": "%s",\n  "router": { "timeoutSec": %s }\n}\n' "$pcb" "$sch" "$timeout" > "$w/start/.copperhead/config.json"
  (cd "$w/start" && git init -q && git add -A && git -c user.name=survey -c user.email=survey@localhost commit -qm start)

  t0=$(date +%s)
  # the route is reported, never written: the routed board is read from the run's own record
  "$tsx" "$root/src/cli.ts" --repo "$w/start" --plain --json route > "$w/out/route.json" 2> "$w/out/route.err" || true
  echo $(( $(date +%s) - t0 )) > "$w/out/seconds"
  kept=$(find "$w/start/.copperhead/runs" -name routed.kicad_pcb 2>/dev/null | sort | tail -1)
  if [ -n "$kept" ]; then
    rsync -a --exclude .git --exclude .copperhead "$w/start/" "$w/routed/"
    cp "$kept" "$w/routed/$pcb"
  fi

  for v in golden start routed; do
    [ -f "$w/$v/$pcb" ] || continue
    (cd "$w" && kpy "$here/measure.py" "$v/$pcb" > "out/$v.metrics.json")
    kicad-cli pcb drc --refill-zones --format json --severity-all -o "$w/out/$v.drc.raw.json" "$w/$v/$pcb" >/dev/null 2>&1 || true
    python3 "$here/drc.py" "$w/out/$v.drc.raw.json" > "$w/out/$v.drc.json"
    # render with the pours unfilled, so the routing shows: copper layers bottom to top, front silkscreen, outline
    r="$w/render-$v"
    rm -rf "${r:?}"
    rsync -a --exclude .git --exclude .copperhead "$w/$v/" "$r/"
    (cd "$r" && kpy "$here/unfill.py" "$pcb" "$pcb" >/dev/null)
    layers=$(grep -oE '\([0-9]+ "[^"]+\.Cu"' "$r/$pcb" | grep -oE '"[^"]+"' | tr -d '"' | awk '{l[NR]=$0} END {for (i = NR; i > 0; i--) print l[i]}' | paste -sd, -)
    kicad-cli pcb export svg --layers "$layers,F.Silkscreen,Edge.Cuts" --mode-single --fit-page-to-board --exclude-drawing-sheet -o "$w/out/$v.svg" "$r/$pcb" >/dev/null 2>&1 || true
    rm -rf "${r:?}"
  done
  echo "$id: $(cat "$w/out/seconds") s"
done
