# prep.py <golden.kicad_pcb (in place)> <start.kicad_pcb>
# Normalizes the golden board to KiCad 10's format, then writes the start state:
# the same board with every track, arc and via, teardrop, on-net board copper
# shape and pour fill removed (copperbench's strip-routing start state).
import sys, json, pcbnew
golden, start = sys.argv[1], sys.argv[2]
b = pcbnew.LoadBoard(golden)
pcbnew.SaveBoard(golden, b, True)
b = pcbnew.LoadBoard(golden)
stats = {"tracks": 0, "vias": 0, "teardrops": 0, "net_shapes": 0}
for t in list(b.GetTracks()):
    stats["vias" if t.GetClass() == "PCB_VIA" else "tracks"] += 1
    b.Delete(t)
for z in list(b.Zones()):
    if z.IsTeardropArea():
        stats["teardrops"] += 1
        b.Delete(z)
    elif not z.GetIsRuleArea():
        z.UnFill()
for g in list(b.GetDrawings()):
    if pcbnew.IsCopperLayer(g.GetLayer()) and hasattr(g, "GetNetCode") and g.GetNetCode() > 0:
        stats["net_shapes"] += 1
        b.Delete(g)
pcbnew.SaveBoard(start, b, True)
print(json.dumps(stats))
