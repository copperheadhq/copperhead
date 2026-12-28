# Routing survey

Strips the routing from the boards in [`boards.tsv`](boards.tsv), re-routes each with this checkout's `copperhead route`, and compares the result with the board as its maker published it. The results are on the docs page [Routing survey](../../docs/src/content/docs/reference/routing-survey.md).

## Needs

- **Node:** `npm ci` in the repository root.
- **KiCad 10:** `kicad-cli` on `PATH`, and KiCad's Python. Set its path in `COPPERHEAD_KICAD_PYTHON`; on macOS the app's own Python is the default.
- **A router copperhead can find:** set `JAVA_HOME` and `COPPERHEAD_FREEROUTING_JAR`, or `router.*` in your config. See [Configuration](../../docs/src/content/docs/reference/configuration.md).
- **For the PNG renders only:** Playwright and a system Chrome.

## Run

```bash
scripts/routing-survey/survey.sh /tmp/survey                 # every board; the big ones take up to 30 minutes each
scripts/routing-survey/survey.sh /tmp/survey 555 tps5430     # some boards
SURVEY_TIMEOUT_SEC=600 scripts/routing-survey/survey.sh /tmp/survey hackrf-one
node scripts/routing-survey/raster.mjs /tmp/survey           # SVG renders to PNG (Playwright, run where it is installed)
python3 scripts/routing-survey/publish.py /tmp/survey docs   # copy renders to docs/public/routing; print the page's table and sections
python3 scripts/routing-survey/compare.py /tmp/survey        # scoring and width/layer/via comparison with the published boards
```

## What each run does

For each board:
1. Clones the repository at its pinned commit.
2. Saves the maker's board with this KiCad. That is the **published** board.
3. Writes the **stripped** board (`prep.py`). It removes every track, arc and via, every teardrop, every copper shape on a net, and every pour fill.
4. Runs `copperhead route --json` on the stripped board, without `--write`. The **routed** board is the one the run keeps in `.copperhead/runs/<ts>/routed.kicad_pcb`.

Each of the three boards is then measured (`measure.py`) and DRC-checked with its pours refilled (`drc.py`). It is also rendered with its pours unfilled, so the tracks show.

Results go under `<work dir>/<id>/out/`.

Running two or three boards at once is fine. Times on the docs page were measured that way.
