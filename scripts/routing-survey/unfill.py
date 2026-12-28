# unfill.py <in.kicad_pcb> <out.kicad_pcb>: the board with its pours unfilled, so a render shows the routing
import sys, pcbnew
b = pcbnew.LoadBoard(sys.argv[1])
for z in b.Zones():
    z.UnFill()
pcbnew.SaveBoard(sys.argv[2], b, True)
