"""Refill every zone of a KiCad board with KiCad's own filler, and save it.

  <KiCad's python> -I refill-zones.py <board.kicad_pcb>

For a kicad-cli without `pcb drc --refill-zones --save-board` (KiCad 9 has the
filler only in its Python module). src/kicad/zones.ts runs it on a scratch copy
written beside copies of the project's .kicad_pro and .kicad_dru, so the fill
uses the project's net classes and custom rules, then splices only the fill
data back into the design file. It saves the whole file, so never point it at
a design file. Prints one JSON line; exit 0 on success.
"""
import json
import sys


def emit(code, **fields):
    sys.stdout.write(json.dumps(fields, sort_keys=True) + "\n")
    sys.stdout.flush()
    sys.exit(code)


def main(argv):
    if len(argv) != 1:
        emit(2, ok=False, error="usage: refill-zones.py <board.kicad_pcb>")
    try:
        import pcbnew  # noqa: PLC0415 (only importable inside KiCad's interpreter)
    except Exception as e:  # pragma: no cover - depends on the interpreter
        emit(3, ok=False, error="pcbnew does not import: %s" % e)
    if argv[0] == "--version":
        emit(0, ok=True, version=pcbnew.Version())
    # LoadBoard reads the .kicad_pro beside the board and starts the DRC engine
    # on the .kicad_dru beside it, which the filler takes its clearances from
    board = pcbnew.LoadBoard(argv[0])
    zones = board.Zones()
    pcbnew.ZONE_FILLER(board).Fill(zones)
    if not board.Save(argv[0]):
        emit(4, ok=False, error="the refilled board could not be saved")
    emit(0, ok=True, version=pcbnew.Version(), zones=len(zones))


if __name__ == "__main__":
    main(sys.argv[1:])
