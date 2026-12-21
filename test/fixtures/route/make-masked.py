# Writes masked.kicad_pcb: placed.kicad_pcb plus the text "Bat+" drawn in the
# bottom solder mask, an opening that exposes the copper beneath. Run with
# KiCad's own interpreter: <kicad python> -I make-masked.py placed.kicad_pcb masked.kicad_pcb
import sys
import pcbnew

board = pcbnew.LoadBoard(sys.argv[1])
box = board.GetBoardEdgesBoundingBox()
text = pcbnew.PCB_TEXT(board)
text.SetText("Bat+")
text.SetLayer(pcbnew.B_Mask)
text.SetMirrored(True)
text.SetTextSize(pcbnew.VECTOR2I(pcbnew.FromMM(1.5), pcbnew.FromMM(1.5)))
text.SetTextThickness(pcbnew.FromMM(0.3))
text.SetPosition(pcbnew.VECTOR2I(box.GetCenter().x, box.GetCenter().y))
board.Add(text)
if not pcbnew.SaveBoard(sys.argv[2], board, True):
    sys.exit("SaveBoard failed")
