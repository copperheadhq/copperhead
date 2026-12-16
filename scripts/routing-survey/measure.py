# measure.py <board.kicad_pcb> -> JSON: layers, parts, tracks, length, vias, and the
# width, layer and via-size figures the survey compares (widths weighted by length)
import collections, json, sys
import pcbnew

b = pcbnew.LoadBoard(sys.argv[1])
mm = lambda v: v / 1e6  # noqa: E731
tracks = [t for t in b.GetTracks() if t.GetClass() != "PCB_VIA"]
vias = [t for t in b.GetTracks() if t.GetClass() == "PCB_VIA"]
total = sum(t.GetLength() for t in tracks)
by_width, by_layer, net_width = collections.Counter(), collections.Counter(), {}
inner = 0  # by layer id: boards name their outer layers freely (HackRF One's are C1F and C4B)
for t in tracks:
    if t.GetLayer() not in (pcbnew.F_Cu, pcbnew.B_Cu):
        inner += t.GetLength()
    w = round(mm(t.GetWidth()), 3)
    by_width[w] += t.GetLength()
    by_layer[b.GetLayerName(t.GetLayer())] += t.GetLength()
    net_width[t.GetNetname()] = max(net_width.get(t.GetNetname(), 0), w)
widths = sorted(by_width)


def quantile(q):
    acc = 0
    for w in widths:
        acc += by_width[w]
        if acc >= q * total:
            return w
    return None


share = lambda n: round(n / total, 3) if total else 0  # noqa: E731
sizes = collections.Counter((round(mm(v.GetWidth(pcbnew.F_Cu)), 3), round(mm(v.GetDrillValue()), 3)) for v in vias)
print(json.dumps({
    "layers": b.GetCopperLayerCount(),
    "footprints": len(b.GetFootprints()),
    "tracks": len(tracks),
    "lengthMm": round(mm(total), 1),
    "vias": len(vias),
    "minW": widths[0] if widths else None,
    "medW": quantile(0.5),
    "maxW": widths[-1] if widths else None,
    "wide04": share(sum(l for w, l in by_width.items() if w >= 0.4)),
    "layerShare": {k: share(v) for k, v in sorted(by_layer.items())},
    "innerShare": share(inner),
    "viaSizes": [f"{s}/{d}" for (s, d), _ in sizes.most_common(3)],
    "netWidth": net_width,
}))
