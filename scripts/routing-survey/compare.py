# compare.py <work dir>
#
# The survey scored by copperbench's router-track rules (strict pass and
# completion) for copperhead's route and for the published board, beside the
# width, layer and via figures that DRC does not judge.
import csv, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
WORK = sys.argv[1]
NOISE = {"lib_footprint_issues", "lib_footprint_mismatch", "footprint_type_mismatch"}


def load(p):
    try:
        return json.load(open(p))
    except Exception:
        return None


def added(d, base):
    """Finding types (and counts) in d beyond the stripped board's, library noise aside."""
    if not d:
        return {}
    return {k: v - base["violations"].get(k, 0) for k, v in d["violations"].items() if k not in NOISE and v > base["violations"].get(k, 0)}


with open(os.path.join(HERE, "boards.tsv")) as f:
    ids = [r[0] for r in csv.reader(f, delimiter="\t") if r and not r[0].startswith("#")]
print("| Board | Strict, published / copperhead | Completion, published / copperhead | Width, published (min/median/max) | Width, copperhead | Length >= 0.4 mm, published / copperhead | Nets narrower | Inner-layer share, published / copperhead | Vias, copperhead / published |")
print("|---|---|---|---|---|---|---|---|---|")
for bid in ids:
    o = os.path.join(WORK, bid, "out")
    sd, gd, rd = (load(os.path.join(o, f"{v}.drc.json")) for v in ("start", "golden", "routed"))
    g, r = load(os.path.join(o, "golden.metrics.json")), load(os.path.join(o, "routed.metrics.json"))
    if not (sd and gd and rd and g and r):
        continue
    todo = sd["unrouted"]
    strict = lambda d: "pass" if d["unrouted"] == 0 and not added(d, sd) else "fail"  # noqa: E731
    pct = lambda d: f"{100 * (todo - d['unrouted']) / todo:.1f}%"  # noqa: E731
    both = [n for n in g["netWidth"] if n and n in r["netWidth"]]
    narrower = sum(1 for n in both if r["netWidth"][n] < g["netWidth"][n] - 1e-9)
    span = lambda m: f"{m['minW']} / {m['medW']} / {m['maxW']}"  # noqa: E731
    share = "2-layer" if g["layers"] == 2 else f"{g['innerShare']:.0%} / {r['innerShare']:.0%}"
    print(f"| {bid} | {strict(gd)} / {strict(rd)} | {pct(gd)} / {pct(rd)} | {span(g)} | {span(r)} | {g['wide04']:.0%} / {r['wide04']:.0%} | {narrower} of {len(both)} | {share} | {r['vias']} / {g['vias']} |")
