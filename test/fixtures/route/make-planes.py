# Writes planes.kicad_pcb: placed.kicad_pcb as a four-layer board with a GND
# pour over the whole of In1.Cu (a plane, by its cover) and In2.Cu left empty,
# and R1 pad 1 asking for 0.4 mm clearance of its own. Run with KiCad's own
# interpreter: <kicad python> -I make-planes.py placed.kicad_pcb planes.kicad_pcb
import sys
import pcbnew

board = pcbnew.LoadBoard(sys.argv[1])
board.SetCopperLayerCount(4)
enabled = board.GetEnabledLayers()
enabled.AddLayer(pcbnew.In1_Cu)
enabled.AddLayer(pcbnew.In2_Cu)
board.SetEnabledLayers(enabled)
box = board.GetBoardEdgesBoundingBox()
zone = pcbnew.ZONE(board)
zone.SetLayer(pcbnew.In1_Cu)
zone.SetNet(board.FindNet("GND"))
for x, y in ((box.GetLeft(), box.GetTop()), (box.GetRight(), box.GetTop()), (box.GetRight(), box.GetBottom()), (box.GetLeft(), box.GetBottom())):
    zone.AppendCorner(pcbnew.VECTOR2I(x, y), -1)
board.Add(zone)
pad = next(p for p in board.FindFootprintByReference("R1").Pads() if p.GetNumber() == "1")
pad.SetLocalClearance(pcbnew.FromMM(0.4))
if not pcbnew.SaveBoard(sys.argv[2], board, True):
    sys.exit("SaveBoard failed")
