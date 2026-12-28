# Writes grounded.kicad_pcb: placed.kicad_pcb with a GND pour over the whole
# board on both F.Cu and B.Cu, for the ground-via grid. Run with KiCad's own
# interpreter: <kicad python> -I make-grounded.py placed.kicad_pcb grounded.kicad_pcb
import sys
import pcbnew

board = pcbnew.LoadBoard(sys.argv[1])
box = board.GetBoardEdgesBoundingBox()
for layer in (pcbnew.F_Cu, pcbnew.B_Cu):
    zone = pcbnew.ZONE(board)
    zone.SetLayer(layer)
    zone.SetNet(board.FindNet("GND"))
    zone.SetPadConnection(pcbnew.ZONE_CONNECTION_THERMAL)
    for x, y in ((box.GetLeft(), box.GetTop()), (box.GetRight(), box.GetTop()), (box.GetRight(), box.GetBottom()), (box.GetLeft(), box.GetBottom())):
        zone.AppendCorner(pcbnew.VECTOR2I(x, y), -1)
    board.Add(zone)
if not pcbnew.SaveBoard(sys.argv[2], board, True):
    sys.exit("SaveBoard failed")
