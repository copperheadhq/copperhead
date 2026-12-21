# Writes poured.kicad_pcb: placed.kicad_pcb plus a GND pour on F.Cu over the
# whole board, thermal reliefs at the zone defaults. Run with KiCad's own
# interpreter: <kicad python> -I make-poured.py placed.kicad_pcb poured.kicad_pcb
import sys
import pcbnew

board = pcbnew.LoadBoard(sys.argv[1])
box = board.GetBoardEdgesBoundingBox()
zone = pcbnew.ZONE(board)
zone.SetLayer(pcbnew.F_Cu)
zone.SetNet(board.FindNet("GND"))
zone.SetPadConnection(pcbnew.ZONE_CONNECTION_THERMAL)
for x, y in ((box.GetLeft(), box.GetTop()), (box.GetRight(), box.GetTop()), (box.GetRight(), box.GetBottom()), (box.GetLeft(), box.GetBottom())):
    zone.AppendCorner(pcbnew.VECTOR2I(x, y), -1)
board.Add(zone)
if not pcbnew.SaveBoard(sys.argv[2], board, True):
    sys.exit("SaveBoard failed")
