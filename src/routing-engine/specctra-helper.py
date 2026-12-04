"""Specctra DSN/SES interchange through KiCad's own pcbnew module.

Part of copperhead's routing engine (add-autoroute-stage, design D1). Run it
only with KiCad's interpreter, in isolated mode (python -I), and only on a
scratch copy of a board: it never touches a design file.

  specctra-helper.py version
  specctra-helper.py export <board.kicad_pcb> <out.dsn>
  specctra-helper.py import <board.kicad_pcb> <in.ses> <out.kicad_pcb>

Prints exactly one JSON line on stdout. Exit 0 on success, 2 on bad
arguments, 3 when pcbnew cannot do it. KiCad prints a harmless wxApp assert
on stderr for every call, so callers read the JSON line, not stderr.

It takes only arguments and reads or writes only the paths it is given.
"""
import json
import sys


def emit(code, **fields):
    sys.stdout.write(json.dumps(fields, sort_keys=True) + "\n")
    sys.stdout.flush()
    sys.exit(code)


def load():
    try:
        import pcbnew  # noqa: PLC0415 (only importable inside KiCad's interpreter)
    except Exception as e:  # pragma: no cover - depends on the interpreter
        emit(3, ok=False, error="pcbnew does not import: %s" % e)
    if not (hasattr(pcbnew, "ExportSpecctraDSN") and hasattr(pcbnew, "ImportSpecctraSES")):
        emit(3, ok=False, error="this pcbnew has no Specctra export/import", version=pcbnew.Version())
    return pcbnew


def outline_paths(pcbnew, shape):
    """The Edge.Cuts shape as point lists in board units, each a path whose consecutive points form edges."""
    import math
    t = shape.GetShape()
    if t == pcbnew.SHAPE_T_SEGMENT:
        return [[shape.GetStart(), shape.GetEnd()]]
    if t in (pcbnew.SHAPE_T_RECTANGLE, pcbnew.SHAPE_T_RECT):
        c = list(shape.GetCorners())
        return [c + c[:1]]
    if t == pcbnew.SHAPE_T_POLY:
        pts = list(shape.GetPolyPoints())
        return [pts + pts[:1]] if pts else []
    if t in (pcbnew.SHAPE_T_CIRCLE, pcbnew.SHAPE_T_ARC):
        c, r = shape.GetCenter(), shape.GetRadius()
        if t == pcbnew.SHAPE_T_CIRCLE:
            a0, sweep = 0.0, 2 * math.pi
        else:
            a0 = math.atan2(shape.GetStart().y - c.y, shape.GetStart().x - c.x)
            sweep = math.radians(shape.GetArcAngle().AsDegrees())
        n = max(8, int(abs(sweep) / (math.pi / 32)))
        return [[pcbnew.VECTOR2I(int(c.x + r * math.cos(a0 + sweep * i / n)), int(c.y + r * math.sin(a0 + sweep * i / n))) for i in range(n + 1)]]
    return [[shape.GetStart(), shape.GetEnd()]]


def add_edge_keepouts(pcbnew, board):
    """Keep the router off the board edge (design D2).

    The DSN carries net-class clearances but not the board's copper-to-edge
    clearance, so on the export copy only, every Edge.Cuts edge gets a thin
    keepout strip that wide, which the router honours. Returns how many.
    """
    import math
    w = board.GetDesignSettings().m_CopperEdgeClearance
    if w <= 0:
        return 0
    layers = pcbnew.LSET.AllCuMask()
    count = 0
    for shape in board.GetDrawings():
        if shape.GetLayer() != pcbnew.Edge_Cuts:
            continue
        for path in outline_paths(pcbnew, shape):
            for a, b in zip(path, path[1:]):
                dx, dy = b.x - a.x, b.y - a.y
                length = math.hypot(dx, dy)
                if length == 0:
                    continue
                ux, uy = dx / length, dy / length  # along the edge
                nx, ny = -uy, ux  # across it
                quad = [
                    (a.x - ux * w + nx * w, a.y - uy * w + ny * w),
                    (b.x + ux * w + nx * w, b.y + uy * w + ny * w),
                    (b.x + ux * w - nx * w, b.y + uy * w - ny * w),
                    (a.x - ux * w - nx * w, a.y - uy * w - ny * w),
                ]
                zone = pcbnew.ZONE(board)
                zone.SetIsRuleArea(True)
                zone.SetDoNotAllowTracks(True)
                zone.SetDoNotAllowVias(True)
                zone.SetDoNotAllowPads(False)
                zone.SetDoNotAllowZoneFills(False)
                zone.SetDoNotAllowFootprints(False)
                zone.SetLayerSet(layers)
                for x, y in quad:
                    zone.AppendCorner(pcbnew.VECTOR2I(int(round(x)), int(round(y))), -1)
                board.Add(zone)
                count += 1
    return count


def add_copper_graphic_keepouts(pcbnew, board):
    """Keep the router clear of copper the DSN does not carry (design D2).

    The DSN export carries pads, tracks and zones, but not copper graphics:
    polygons and lines drawn in a footprint (a solder jumper's bridge, an
    antenna) or on the board, or copper text. A router that cannot see them
    runs tracks into them (an RS-485 breakout's JP1 bridge, 0.1 mm away). On
    the export copy only, each one becomes a keepout of its own shape grown by
    the default clearance, on its own layer. Returns how many.
    """
    clearance = board.GetDesignSettings().m_MinClearance
    for name, netclass in board.GetAllNetClasses().items():
        if str(name) == "Default":
            clearance = max(clearance, netclass.GetClearance())
    max_error = board.GetDesignSettings().m_MaxError
    items = list(board.GetDrawings())
    for fp in board.GetFootprints():
        items.extend(fp.GraphicalItems())
    count = 0
    for item in items:
        if not hasattr(item, "TransformShapeToPolygon"):
            continue
        layer = item.GetLayer()
        if not pcbnew.IsCopperLayer(layer):
            continue
        # copper on a net is connectable, not an obstacle: a board may draw its
        # power copper as polygons on the net (the TPS5430 buck has 23)
        if hasattr(item, "GetNetCode") and item.GetNetCode() > 0:
            continue
        poly = pcbnew.SHAPE_POLY_SET()
        item.TransformShapeToPolygon(poly, layer, clearance, max_error, pcbnew.ERROR_OUTSIDE)
        layers = pcbnew.LSET()
        layers.AddLayer(layer)
        for i in range(poly.OutlineCount()):
            outline = poly.Outline(i)
            if outline.PointCount() < 3:
                continue
            zone = pcbnew.ZONE(board)
            zone.SetIsRuleArea(True)
            zone.SetDoNotAllowTracks(True)
            zone.SetDoNotAllowVias(True)
            zone.SetDoNotAllowPads(False)
            zone.SetDoNotAllowZoneFills(False)
            zone.SetDoNotAllowFootprints(False)
            zone.SetLayerSet(layers)
            for j in range(outline.PointCount()):
                zone.AppendCorner(outline.CPoint(j), -1)
            board.Add(zone)
            count += 1
    return count


def add_npth_keepouts(pcbnew, board):
    """Keep the router clear of unplated holes (design D2).

    The DSN does not carry a hole's clearance: a router ran a track 0.38 mm
    from a USB-C peg hole whose pad asks for 0.5 mm. On the export copy, each
    NPTH pad gets a keepout disc of its drill radius plus the larger of its
    own clearance and the board's hole clearance, on every copper layer.
    """
    import math
    hole_clearance = board.GetDesignSettings().m_HoleClearance
    layers = pcbnew.LSET.AllCuMask()
    count = 0
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            if pad.GetAttribute() != pcbnew.PAD_ATTRIB_NPTH:
                continue
            drill = pad.GetDrillSize()
            own = pad.GetLocalClearance()
            own = own if isinstance(own, int) else (own.value() if own is not None and hasattr(own, "value") and own.has_value() else 0)
            r = max(drill.x, drill.y) / 2 + max(hole_clearance, own or 0)
            c = pad.GetPosition()
            zone = pcbnew.ZONE(board)
            zone.SetIsRuleArea(True)
            zone.SetDoNotAllowTracks(True)
            zone.SetDoNotAllowVias(True)
            zone.SetDoNotAllowPads(False)
            zone.SetDoNotAllowZoneFills(False)
            zone.SetDoNotAllowFootprints(False)
            zone.SetLayerSet(layers)
            for i in range(24):
                a = 2 * math.pi * i / 24
                # circumscribe the circle, so the polygon is never inside it
                k = r / math.cos(math.pi / 24)
                zone.AppendCorner(pcbnew.VECTOR2I(int(c.x + k * math.cos(a)), int(c.y + k * math.sin(a))), -1)
            board.Add(zone)
            count += 1
    return count


def clamp_netclass_widths(pcbnew, board):
    """Raise net-class track widths to the board's minimum (design D8).

    A design's own net classes can ask for narrower tracks than its board
    setup allows (a class at 0.15 mm under a 0.2 mm minimum); the router
    obeys the class, and DRC then fails every such track. On the export copy
    only, each class's width is raised to the minimum. Returns how many.
    """
    minimum = board.GetDesignSettings().m_TrackMinWidth
    count = 0
    for name, netclass in board.GetAllNetClasses().items():
        if netclass.HasTrackWidth() and netclass.GetTrackWidth() < minimum:
            netclass.SetTrackWidth(minimum)
            count += 1
    return count


def main(argv):
    if not argv:
        emit(2, ok=False, error="usage: version | export <board> <dsn> | import <board> <ses> <out>")
    cmd = argv[0]
    if cmd == "version" and len(argv) == 1:
        pcbnew = load()
        emit(0, ok=True, version=pcbnew.Version())
    if cmd == "export" and len(argv) == 3:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        # Existing copper is fixed: locked items are written as protected wiring,
        # so the router routes around them instead of ripping them up (design D2).
        locked = 0
        for track in board.GetTracks():
            if not track.IsLocked():
                track.SetLocked(True)
                locked += 1
        keepouts = add_edge_keepouts(pcbnew, board)
        graphic_keepouts = add_copper_graphic_keepouts(pcbnew, board)
        hole_keepouts = add_npth_keepouts(pcbnew, board)
        widened = clamp_netclass_widths(pcbnew, board)
        if not pcbnew.ExportSpecctraDSN(board, argv[2]):
            emit(3, ok=False, error="ExportSpecctraDSN failed")
        emit(
            0,
            ok=True,
            version=pcbnew.Version(),
            tracks=len(board.GetTracks()),
            locked=locked,
            edge_keepouts=keepouts,
            graphic_keepouts=graphic_keepouts,
            hole_keepouts=hole_keepouts,
            widened_classes=widened,
        )
    if cmd == "import" and len(argv) == 4:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        if not pcbnew.ImportSpecctraSES(board, argv[2]):
            emit(3, ok=False, error="ImportSpecctraSES failed (a session needs routes with a library_out section)")
        # aSkipSettings: the scratch project's .kicad_pro is not rewritten
        if not pcbnew.SaveBoard(argv[3], board, True):
            emit(3, ok=False, error="SaveBoard failed")
        emit(0, ok=True, version=pcbnew.Version(), tracks=len(board.GetTracks()))
    emit(2, ok=False, error="bad arguments: %s" % " ".join(argv))


if __name__ == "__main__":
    main(sys.argv[1:])
