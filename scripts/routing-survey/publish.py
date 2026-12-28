# publish.py <work dir> <docs dir>
#
# Copies each board's PNG renders to <docs>/public/routing/<id>/ and prints the
# survey page's generated part: the results table, then one section per board.
import csv, json, os, shutil, sys

HERE = os.path.dirname(os.path.abspath(__file__))
WORK, DOCS = sys.argv[1], sys.argv[2]
# library and footprint-file findings, which say nothing about routing
NOISE = {"lib_footprint_issues", "lib_footprint_mismatch", "footprint_type_mismatch"}


def boards():
    with open(os.path.join(HERE, "boards.tsv")) as f:
        rows = [r for r in csv.reader(f, delimiter="\t") if r and not r[0].startswith("#")]
    for bid, repo, _commit, directory, _pcb, name, maker, lic in rows:
        url = repo if directory in ("hardware", "ecad") else f"{repo}/tree/main/{directory.split('/')[0]}"
        yield bid, name, maker, lic, url


def load(p):
    try:
        return json.load(open(p))
    except Exception:
        return None


rows, sections = [], []
for bid, name, maker, lic, url in boards():
    o = os.path.join(WORK, bid, "out")
    if not os.path.isdir(o):
        continue
    r = load(os.path.join(o, "route.json")) or {}
    g, ro = load(os.path.join(o, "golden.metrics.json")), load(os.path.join(o, "routed.metrics.json"))
    sd, rd, gd = (load(os.path.join(o, f"{v}.drc.json")) for v in ("start", "routed", "golden"))
    secs = int(open(os.path.join(o, "seconds")).read().strip())
    todo = sd["unrouted"]
    if r.get("outcome") in ("routed", "partial") and rd:
        done = todo - rd["unrouted"]
        verdict = "complete, clean" if rd["unrouted"] == 0 and not r.get("introduced") else ("partial, clean" if not r.get("introduced") else "adds findings")
        rows.append(f"| [{name}](#{bid}) | {g['layers']} | {g['footprints']} | {done} / {todo} ({100 * done // todo}%) | {verdict} | {ro['lengthMm']:.0f} mm / {g['lengthMm']:.0f} mm | {ro['vias']} / {g['vias']} | {secs} s |")
    else:
        err = (r.get("error") or "no result").split(";")[0]
        rows.append(f"| [{name}](#{bid}) | {g['layers']} | {g['footprints']} | — / {todo} | {err} | — / {g['lengthMm']:.0f} mm | — / {g['vias']} | {secs} s |")
    dest = os.path.join(DOCS, "public", "routing", bid)
    os.makedirs(dest, exist_ok=True)
    imgs = []
    for v, label in (("start", "Stripped"), ("golden", "As published"), ("routed", "Routed by copperhead")):
        src = os.path.join(o, f"{v}.png")
        if os.path.exists(src):
            shutil.copyfile(src, os.path.join(dest, f"{v}.png"))
            imgs.append(f"**{label}**\n\n![{name}, {label.lower()}](/routing/{bid}/{v}.png)")
    notes = []
    if rd:
        extra = {k: v for k, v in rd["violations"].items() if k not in NOISE}
        base = {k: v for k, v in (gd or {}).get("violations", {}).items() if k not in NOISE}
        notes.append(f"Routed DRC: {', '.join(f'{k} {v}' for k, v in extra.items()) or 'clean'}; as published: {', '.join(f'{k} {v}' for k, v in base.items()) or 'clean'}.")
    if r.get("stitched"):
        notes.append(f"Stitching vias added: {r['stitched']}.")
    if r.get("tidied"):
        notes.append(f"Dangling routed copper dropped: {r['tidied']}.")
    sections.append("\n".join([f'<a id="{bid}"></a>', "", f"### {name}", "", f"By {maker}, [{lic}]({url}). " + " ".join(notes), "", *[x + "\n" for x in imgs]]))

print("| Board | Layers | Parts | Connections routed | Result | Track length (routed / published) | Vias (routed / published) | Time |")
print("|---|---|---|---|---|---|---|---|")
print("\n".join(rows))
print("\n<!-- per-board -->\n")
print("\n".join(sections))
