"""Specctra DSN/SES interchange through KiCad's own pcbnew module.

Part of copperhead's routing engine (add-autoroute-stage, design D1). Run it
only with KiCad's interpreter, in isolated mode (python -I), and only on a
scratch copy of a board: it never touches a design file.

  specctra-helper.py version
  specctra-helper.py export <board.kicad_pcb> <out.dsn> [--no-power-widths] [<ref>:<pad>:<layer> ...]
  specctra-helper.py import <board.kicad_pcb> <in.ses> <out.kicad_pcb>
  specctra-helper.py tidy <routed.kicad_pcb> <before.kicad_pcb> <out.kicad_pcb>
  specctra-helper.py stitch <board.kicad_pcb> <out.kicad_pcb> [<ref>:<pad>:<layer> | zone:<net> ...]
  specctra-helper.py clear-spokes <routed.kicad_pcb> <before.kicad_pcb> <out.kicad_pcb> [<ref>:<pad>:<layer> ...]
  specctra-helper.py ground <board.kicad_pcb> <out.kicad_pcb> [<pitch mm> | auto] [grid | islands | both]

`export`'s pads have all four thermal spokes kept out (the second pass round
starved pads). Prints exactly one JSON line on stdout. Exit 0 on success, 2
on bad arguments (an unknown layer name included), 3 when pcbnew cannot do it. KiCad prints a harmless wxApp assert
on stderr for every call, so callers read the JSON line, not stderr.

It takes only arguments and reads or writes only the paths it is given.
"""
import collections
import json
import re
import sys
import time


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
    # `version` is what doctor and discovery run, so a pcbnew that lacks a call
    # export or import makes fails here, not an hour into a create (0.15.0 test
    # report, bug 1: KiCad 9 was reported ready, then crashed in the export)
    missing = [
        " or ".join(names)
        for cls, names in (
            (pcbnew.ZONE, ("SetDoNotAllowZoneFills", "SetDoNotAllowCopperPour")),
            (pcbnew.PCB_SHAPE, ("GetPolyPoints", "GetPolyShape")),
            (pcbnew.BOARD, ("GetBoardPolygonOutlines",)),
            (pcbnew.CONNECTIVITY_DATA, ("GetConnectedItems",)),
        )
        if not any(hasattr(cls, n) for n in names)
    ]
    if missing:
        emit(3, ok=False, error="this pcbnew lacks %s, which the export needs" % ", ".join(missing), version=pcbnew.Version())
    return pcbnew


# KiCad 9 and 10 name a few calls differently (0.15.0 test report, bug 1). Each
# shim tries the KiCad 10 name first, then KiCad 9's.


def _allow_fills(zone):
    """Let pours fill inside a keepout: KiCad 10 SetDoNotAllowZoneFills, KiCad 9 SetDoNotAllowCopperPour."""
    if hasattr(zone, "SetDoNotAllowZoneFills"):
        zone.SetDoNotAllowZoneFills(False)
    else:
        zone.SetDoNotAllowCopperPour(False)


def _board_outline(pcbnew, board):
    """The board outline as a SHAPE_POLY_SET.

    KiCad 10's second argument asks it to infer an outline when Edge.Cuts does
    not close; KiCad 9's second argument is an error handler instead, and it
    always falls back to the board's bounding box.
    """
    outline = pcbnew.SHAPE_POLY_SET()
    try:
        board.GetBoardPolygonOutlines(outline, True)
    except TypeError:
        outline = pcbnew.SHAPE_POLY_SET()
        board.GetBoardPolygonOutlines(outline)
    return outline


def _poly_points(shape):
    """A polygon shape's first outline: KiCad 10 GetPolyPoints, KiCad 9 through GetPolyShape."""
    if hasattr(shape, "GetPolyPoints"):
        return list(shape.GetPolyPoints())
    poly = shape.GetPolyShape()
    if poly.OutlineCount() == 0:
        return []
    chain = poly.Outline(0)
    return [chain.CPoint(i) for i in range(chain.PointCount())]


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
        pts = _poly_points(shape)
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
    keepout strip that wide, which the router honours. A text or a dimension
    drawn on Edge.Cuts has no outline, and gets none. Returns how many.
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
        # only a PCB_SHAPE has an outline: a text or a dimension has no GetShape
        if not hasattr(shape, "GetShape"):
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
                _allow_fills(zone)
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
            _allow_fills(zone)
            zone.SetDoNotAllowFootprints(False)
            zone.SetLayerSet(layers)
            for j in range(outline.PointCount()):
                zone.AppendCorner(outline.CPoint(j), -1)
            board.Add(zone)
            count += 1
    return count


def add_mask_opening_keepouts(pcbnew, board):
    """Keep the router out from under openings drawn in the solder mask (design D2).

    A board can write text or draw shapes in the solder mask, an opening that
    exposes the copper beneath (a "Bat+" label in bare copper). The DSN does
    not carry mask layers, so a router runs a track under the opening, beside
    the pour it also exposes, and DRC finds the opening bridging two nets. On
    the export copy only, each drawing or text on F.Mask or B.Mask becomes a
    keepout on F.Cu or B.Cu, grown by the default clearance. Returns how many.
    """
    clearance = board.GetDesignSettings().m_MinClearance
    for name, netclass in board.GetAllNetClasses().items():
        if str(name) == "Default":
            clearance = max(clearance, netclass.GetClearance())
    max_error = board.GetDesignSettings().m_MaxError
    copper = {pcbnew.F_Mask: pcbnew.F_Cu, pcbnew.B_Mask: pcbnew.B_Cu}
    items = list(board.GetDrawings())
    for fp in board.GetFootprints():
        items.extend(fp.GraphicalItems())
    count = 0
    for item in items:
        layer = item.GetLayer()
        if layer not in copper or not hasattr(item, "TransformShapeToPolygon"):
            continue
        poly = pcbnew.SHAPE_POLY_SET()
        item.TransformShapeToPolygon(poly, layer, clearance, max_error, pcbnew.ERROR_OUTSIDE)
        poly.Simplify()
        layers = pcbnew.LSET()
        layers.AddLayer(copper[layer])
        for i in range(poly.OutlineCount()):
            outline = poly.Outline(i)
            if outline.PointCount() < 3:
                continue
            zone = pcbnew.ZONE(board)
            zone.SetIsRuleArea(True)
            zone.SetDoNotAllowTracks(True)
            zone.SetDoNotAllowVias(True)
            zone.SetDoNotAllowPads(False)
            _allow_fills(zone)
            zone.SetDoNotAllowFootprints(False)
            zone.SetLayerSet(layers)
            for j in range(outline.PointCount()):
                zone.AppendCorner(outline.CPoint(j), -1)
            board.Add(zone)
            count += 1
    return count


def planes_from_track_bans(pcbnew, board):
    """Turn inner layers a rule area keeps tracks off entirely into planes (design D2).

    A board can reserve its inner layers for pours with a rule area that bans
    tracks but allows vias over the whole board ("inner planes: no tracks").
    KiCad exports it as a wire keepout, which Freerouting 2.6 also applies to
    vias, so no through via can be placed and a four-layer board routes with
    none (an STM32 logger: 0 vias, 59 of 164 connections left). On the export
    copy only, each inner layer such an area covers is made a power layer,
    which the router does not route tracks on but vias pass through, and the
    area leaves that layer. Returns the layers changed.
    """
    edges = board.GetBoardEdgesBoundingBox()
    changed = []
    for zone in list(board.Zones()):
        if not zone.GetIsRuleArea() or not zone.GetDoNotAllowTracks() or zone.GetDoNotAllowVias():
            continue
        box = zone.GetBoundingBox()
        # an area drawn on the outline sits inside the edges' box by half its line width
        slack = pcbnew.FromMM(1)
        if not (box.GetX() <= edges.GetX() + slack and box.GetY() <= edges.GetY() + slack
                and box.GetRight() >= edges.GetRight() - slack and box.GetBottom() >= edges.GetBottom() - slack):
            continue
        layers = zone.GetLayerSet()
        inner = [l for l in layers.CuStack() if l not in (pcbnew.F_Cu, pcbnew.B_Cu)]
        for l in inner:
            board.SetLayerType(l, pcbnew.LT_POWER)
            layers.RemoveLayer(l)
            changed.append(board.GetLayerName(l))
        if inner:
            if layers.CuStack():
                zone.SetLayerSet(layers)
            else:
                board.Delete(zone)
    return changed


# An inner signal layer this much of the board is poured over is a plane
# (HackRF One's GND layer, moteus x1's split supplies), and a track there
# costs this many times one on another layer.
PLANE_COVER = 0.8
PLANE_TRACE_COST = 3


def poured_inner_layers(pcbnew, board):
    """Inner signal layers that are mostly pour: their names and pour cover (design D2).

    KiCad marks such a layer a signal layer, so the router routes on it as
    readily as on the outer layers and cuts the plane (on HackRF One, 64% of
    the route's length on inner layers against the maker's 2%). Pour cover
    alone cannot tell a plane from a signal layer flooded around its tracks
    (HealthyPi Move routes half its length inside such pours), so these
    layers are made expensive for tracks, not closed to them.
    """
    outline = _board_outline(pcbnew, board)
    area = outline.Area()
    if area <= 0:
        return []
    found = []
    for layer in board.GetEnabledLayers().CuStack():
        if layer in (pcbnew.F_Cu, pcbnew.B_Cu) or board.GetLayerType(layer) != pcbnew.LT_SIGNAL:
            continue
        poured = pcbnew.SHAPE_POLY_SET()
        for zone in board.Zones():
            if not zone.GetIsRuleArea() and zone.IsOnLayer(layer):
                poured.BooleanAdd(zone.Outline().CloneDropTriangulation())
        poured.BooleanIntersection(outline)
        cover = poured.Area() / area
        if cover >= PLANE_COVER:
            found.append((board.GetLayerName(layer), round(cover, 2)))
    return found


def add_layer_costs(dsn_path, layers, cost):
    """Make tracks on `layers` cost `cost` times as much, in the DSN's structure (design D2).

    Freerouting reads per-layer trace costs from an `autoroute_settings`
    scope at the end of the structure, after the layers it names. The layer
    keeps its preferred direction; only its costs change.
    """
    if not layers:
        return
    # KiCad writes the DSN as UTF-8; -I drops PYTHONUTF8, so without this a
    # Windows code page would mangle non-ASCII net and layer names
    with open(dsn_path, encoding="utf-8", newline="") as f:
        text = f.read()
    q = lambda name: name if re.fullmatch(r"[A-Za-z0-9_.+-]+", name) else '"' + name.replace('"', '') + '"'  # noqa: E731
    rules = "".join(
        f"      (layer_rule {q(name)}\n"
        f"        (active on)\n"
        f"        (preferred_direction_trace_costs {cost})\n"
        f"        (against_preferred_direction_trace_costs {2 * cost})\n"
        f"      )\n"
        for name in layers
    )
    eol = "\r\n" if "\r\n" in text else "\n"
    block = f"    (autoroute_settings\n{rules}    )\n".replace("\n", eol)
    placement = text.index("\n  (placement")
    # the structure's own closing line, "  )", ending in \n or \r\n
    closes = [m.start() + 1 for m in re.finditer(r"\n  \)\r?\n", text[: placement + 1])]
    close = closes[-1]
    with open(dsn_path, "w", encoding="utf-8", newline="") as f:
        f.write(text[:close] + block + text[close:])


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
            _allow_fills(zone)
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


def _optional(value):
    """A pcbnew std::optional<int> (or a plain int) as an int, or None."""
    if value is None:
        return None
    if isinstance(value, int):
        return value
    if hasattr(value, "has_value"):
        return value.value() if value.has_value() else None
    return None


def _thermal(pcbnew, pad, zone):
    """Whether `pad` joins `zone` through a thermal relief (not solid, not none)."""
    conn = pad.GetLocalZoneConnection()
    if conn == pcbnew.ZONE_CONNECTION_INHERITED:
        conn = zone.GetPadConnection()
    if conn == pcbnew.ZONE_CONNECTION_THERMAL:
        return True
    if conn == pcbnew.ZONE_CONNECTION_THT_THERMAL:
        return pad.GetAttribute() == pcbnew.PAD_ATTRIB_PTH
    return False


def _pour_zones(board):
    """The board's copper pours: zones on a net, not rule areas."""
    return [z for z in board.Zones() if not z.GetIsRuleArea() and z.GetNetCode() > 0]


def _layer_id(board, name):
    """The id of the layer `name`; an unknown name fails the command, rather than matching no pad."""
    layer = board.GetLayerID(name)
    if layer < 0:
        emit(2, ok=False, error="unknown layer %r" % name)
    return layer


def _net_of(item):
    """An item's net code, 0 for copper with no net (text has no GetNetCode)."""
    return item.GetNetCode() if hasattr(item, "GetNetCode") else 0


GROUND_NAME = re.compile(r"^(?:.*/)?[ADP]?GND\w*$", re.I)


def ground_vias(pcbnew, board, pitch_mm=None, part="both"):
    """Stitch ground pours across layers, and join pour pieces left on their own (design D2).

    Designers stitch their ground pours with a grid of vias (TPS5430: 164 of
    its 178 vias are on no track); a route alone leaves the layers joined only
    where a track happens to change side, and cuts pieces of pour off
    entirely (moteus x1). On the routed copy only:

    - grid: a through via of each ground net whose pour fills two or more
      layers, at every grid point where that pour fully covers the via and its
      clearance on two or more layers and every other layer is that pour too
      or free of any other net's pour; clear of other nets' items, of holes,
      and of the board edge. The pitch is the board's area over 150, square
      rooted, held to 2 to 5 mm, unless `pitch_mm` is given.
    - islands: a piece of any net's pour that touches nothing of its net
      (no pad, via or track end) gets a via into a piece of the same net on
      another layer that does, under the same rules, except that it may pass
      through another net's pour.

    The grid never punches another net's plane: a via there could cut pieces
    of it off, and the grid places many. An island via may, since boards
    whose inner layers are all split pours leave it nowhere else; the caller
    checks each part with DRC and undoes it if it adds a finding. `part` is "grid", "islands" or "both", so a caller can check each on
    its own. Returns (grid vias, island vias, islands left).
    """
    import math
    zones = _pour_zones(board)
    if not zones:
        return 0, 0, 0
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    ds = board.GetDesignSettings()
    clearance = ds.m_MinClearance
    for _name, nc in board.GetAllNetClasses().items():
        clearance = max(clearance, nc.GetClearance())
    hole_gap = max(ds.m_HoleToHoleMin, ds.m_HoleClearance)
    edge_gap = max(ds.m_CopperEdgeClearance, 0)
    copper = list(board.GetEnabledLayers().CuStack())
    outline = _board_outline(pcbnew, board)
    area = abs(outline.Area())
    if area <= 0:
        return 0, 0, 0
    pitch = pcbnew.FromMM(pitch_mm) if pitch_mm else int(min(max(math.sqrt(area / 150), pcbnew.FromMM(2)), pcbnew.FromMM(5)))

    # every fill piece, by net and layer
    fills = {}
    for z in zones:
        for layer in z.GetLayerSet().CuStack():
            if z.HasFilledPolysForLayer(layer):
                f = z.GetFilledPolysList(layer)
                fills.setdefault((z.GetNetCode(), layer), []).extend(f.Outline(i) for i in range(f.OutlineCount()))
    items = []
    for fp in board.GetFootprints():
        items.extend(("pad", p) for p in fp.Pads())
        items.extend(("shape", g) for g in fp.GraphicalItems() if pcbnew.IsCopperLayer(g.GetLayer()))
    items.extend(("track", t) for t in board.GetTracks())
    items.extend(("shape", g) for g in board.GetDrawings() if pcbnew.IsCopperLayer(g.GetLayer()))
    holes = [t.GetPosition() for t in board.GetTracks() if t.GetClass() == "PCB_VIA"]
    holes += [p.GetPosition() for fp in board.GetFootprints() for p in fp.Pads() if p.GetDrillSizeX() > 0]
    drill_of = {}
    for t in board.GetTracks():
        if t.GetClass() == "PCB_VIA":
            drill_of[(t.GetPosition().x, t.GetPosition().y)] = t.GetDrillValue()
    for fp in board.GetFootprints():
        for p in fp.Pads():
            if p.GetDrillSizeX() > 0:
                drill_of[(p.GetPosition().x, p.GetPosition().y)] = max(p.GetDrillSizeX(), p.GetDrillSizeY())
    classes = {str(k): v for k, v in board.GetAllNetClasses().items()}

    def via_size(net):
        nc = classes.get(str(net.GetNetClassName()).split(",")[0], classes.get("Default"))
        d = max(nc.GetViaDiameter(), ds.m_ViasMinSize) if nc is not None and nc.HasViaDiameter() else ds.GetCurrentViaSize()
        h = max(nc.GetViaDrill(), ds.m_MinThroughDrill) if nc is not None and nc.HasViaDrill() else ds.GetCurrentViaDrill()
        return d, h

    def disc_inside(chain, p, r):
        return chain.PointInside(p) and all(
            chain.PointInside(pcbnew.VECTOR2I(int(p.x + r * math.cos(a * math.pi / 4)), int(p.y + r * math.sin(a * math.pi / 4)))) for a in range(8))

    def near_fill(code, layer, p, r):
        """Any fill of another net on `layer` within r of p."""
        for (c, l), chains in fills.items():
            if l != layer or c == code:
                continue
            for chain in chains:
                bb = chain.BBox()
                if bb.GetX() - r <= p.x <= bb.GetRight() + r and bb.GetY() - r <= p.y <= bb.GetBottom() + r:
                    # inside, or within r of its edge
                    if chain.PointInside(p, r):
                        return True
        return False

    def spot(code, p, via_d, drill, need_layers=2, into=None, punch=False):
        """Can a via of net `code` go at p? Returns the layers its own pour covers, or None.

        With `punch`, it may pass through another net's pour (the refill clears
        around it); the caller then checks the result with DRC.
        """
        r = via_d // 2
        if not any(disc_inside(outline.Outline(i), p, r + edge_gap) for i in range(outline.OutlineCount())):
            return None
        covered = []
        for layer in copper:
            own = any(disc_inside(c, p, r + clearance) for c in fills.get((code, layer), []))
            if own:
                covered.append(layer)
            elif not punch and near_fill(code, layer, p, r + clearance):
                return None
        if len(covered) < need_layers:
            return None
        if into is not None and not any(disc_inside(c, p, r + clearance) for c in into):
            return None
        for q in holes:
            other = drill_of.get((q.x, q.y), drill)
            if math.hypot(p.x - q.x, p.y - q.y) < drill / 2 + other / 2 + hole_gap:
                return None
        for kind, it in items:
            # copper text and shapes on no net have no GetNetCode
            if _net_of(it) == code and kind != "pad":
                continue
            bb = it.GetBoundingBox()
            m = r + clearance
            if bb.GetRight() + m < p.x or bb.GetX() - m > p.x or bb.GetBottom() + m < p.y or bb.GetY() - m > p.y:
                continue
            if it.HitTest(p, r + clearance):
                return None
        return covered

    def add_via(p, net, via_d, drill):
        via = pcbnew.PCB_VIA(board)
        via.SetPosition(p)
        via.SetWidth(via_d)
        via.SetDrill(drill)
        via.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu)
        via.SetNet(net)
        board.Add(via)
        items.append(("track", via))
        holes.append(p)
        drill_of[(p.x, p.y)] = drill

    # thermal spokes stay clear of ground vias: a via in a spoke's path changes
    # how the pour fills around the pad and can starve it (DMX baseboard)
    spoke_strips = []
    for pad, _zone, layer, _fill, spokes in thermal_spokes(pcbnew, board, zones):
        for sp in spokes:
            spoke_strips.append(_strip_poly(pcbnew, sp, pcbnew.FromMM(RESERVE_EXTRA_MM)))

    def in_spoke(p, r):
        return any(strip.Contains(p, -1, r) for strip in spoke_strips)

    grid = 0
    box = outline.BBox()
    grounds = {}
    for z in zones:
        if GROUND_NAME.match(z.GetNetname()):
            layers = {l for (c, l) in fills if c == z.GetNetCode()}
            if len(layers) >= 2:
                grounds[z.GetNetCode()] = z.GetNet()
    for code, net in sorted(grounds.items() if part in ("grid", "both") else []):
        via_d, drill = via_size(net)
        y = box.GetY() + pitch // 2
        while y < box.GetBottom():
            x = box.GetX() + pitch // 2
            while x < box.GetRight():
                p = pcbnew.VECTOR2I(x, y)
                if not in_spoke(p, via_d // 2 + clearance) and spot(code, p, via_d, drill) is not None:
                    add_via(p, net, via_d, drill)
                    grid += 1
                x += pitch
            y += pitch

    # pieces of pour that touch nothing of their net
    def anchors(code, layer):
        pts = []
        for kind, it in items:
            if _net_of(it) != code:
                continue
            if kind == "pad" and it.IsOnLayer(layer):
                pts.append(it.GetPosition())
            elif kind == "track" and it.GetClass() == "PCB_VIA":
                pts.append(it.GetPosition())
            elif kind == "track" and it.GetLayer() == layer:
                pts.extend((it.GetStart(), it.GetEnd()))
        return pts

    def lone(code, layer):
        """Indices of the pieces of `code`'s pour on `layer` that touch nothing of their net."""
        pts = anchors(code, layer)
        return {i for i, c in enumerate(fills.get((code, layer), [])) if not any(c.PointInside(q) for q in pts)}

    joined, left = 0, 0
    step = pcbnew.FromMM(0.2)
    # a fixed amount of work, not a time budget, so a busy machine joins the same pieces
    pieces_left = 300
    alone = {key: (lone(*key) if part in ("islands", "both") else set()) for key in fills}
    for (code, layer) in sorted(fills):
        for index in sorted(alone[(code, layer)]):
            piece = fills[(code, layer)][index]
            if pieces_left <= 0:
                left += 1
                continue
            pieces_left -= 1
            net = board.FindNet(code)
            via_d, drill = via_size(net)
            landing = [c for l in copper if l != layer for i, c in enumerate(fills.get((code, l), [])) if i not in alone.get((code, l), set())]
            bb = piece.BBox()
            done = False
            grid_step = max(step, int(math.sqrt(max(1, bb.GetWidth() * bb.GetHeight()) / 20000)))
            y = bb.GetY()
            while y <= bb.GetBottom() and not done:
                x = bb.GetX()
                while x <= bb.GetRight():
                    p = pcbnew.VECTOR2I(x, y)
                    # an island via may pass another net's plane (moteus x1's inner layers
                    # are all split pours); the read-back undoes it if that cuts anything off
                    if disc_inside(piece, p, via_d // 2 + clearance) and spot(code, p, via_d, drill, need_layers=2, into=landing, punch=True):
                        add_via(p, net, via_d, drill)
                        joined += 1
                        done = True
                        break
                    x += grid_step
                y += grid_step
            if not done:
                left += 1
    return grid, joined, left


def thermal_spokes(pcbnew, board, zones):
    """Every thermal spoke the current fill makes, grouped per pad, zone and layer.

    Yields (pad, zone, layer, fill, spokes), with all four spoke directions,
    `reaches` saying whether the fill makes that spoke. Each is a dict with the
    pad centre `c`, the unit direction `ux, uy`, the pad's `edge` distance along
    it, the spoke `width`, its `reach` (across the thermal gap and a fill's
    minimum width beyond), the `probe` point inside the gap, and `depth`: how
    many 0.1 mm steps solid pour runs on past the spoke's reach. The zones
    must be filled. KiCad makes a spoke in each of four directions at the
    pad's spoke angle; one exists where the fill crosses the thermal gap.
    """
    import math
    max_error = board.GetDesignSettings().m_MaxError
    step = pcbnew.FromMM(0.1)
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            if pad.GetNetCode() <= 0:
                continue
            for zone in zones:
                if zone.GetNetCode() != pad.GetNetCode() or not _thermal(pcbnew, pad, zone):
                    continue
                # an unset override reads as None or, through some SWIG builds, as 0
                gap = _optional(pad.GetLocalThermalGapOverride()) or zone.GetThermalReliefGap()
                width = _optional(pad.GetLocalSpokeWidthOverride()) or zone.GetThermalReliefSpokeWidth()
                reach = gap + max(zone.GetMinThickness(), width)
                for layer in zone.GetLayerSet().CuStack():
                    if not pad.IsOnLayer(layer) or not zone.HasFilledPolysForLayer(layer):
                        continue
                    fill = zone.GetFilledPolysList(layer)
                    shape = pcbnew.SHAPE_POLY_SET()
                    pad.TransformShapeToPolygon(shape, layer, 0, max_error, pcbnew.ERROR_INSIDE)
                    c = pad.GetPosition()
                    if not shape.Contains(c):
                        continue
                    base = pad.GetThermalSpokeAngle().AsRadians() + pad.GetOrientation().AsRadians()
                    spokes = []
                    for k in range(4):
                        # KiCad's angles run counter-clockwise on screen, with y down
                        a = base + k * math.pi / 2
                        ux, uy = math.cos(a), -math.sin(a)
                        lo, hi = 0.0, float(max(pad.GetBoundingBox().GetWidth(), pad.GetBoundingBox().GetHeight()))
                        for _ in range(24):
                            mid = (lo + hi) / 2
                            if shape.Contains(pcbnew.VECTOR2I(int(c.x + ux * mid), int(c.y + uy * mid))):
                                lo = mid
                            else:
                                hi = mid
                        edge = hi
                        probe = pcbnew.VECTOR2I(int(c.x + ux * (edge + gap / 2)), int(c.y + uy * (edge + gap / 2)))
                        if not fill.Contains(probe):
                            spokes.append({"k": k, "c": c, "ux": ux, "uy": uy, "edge": edge, "width": width, "reach": reach, "gap": gap, "probe": probe, "depth": -1, "reaches": False})
                            continue
                        depth = 0
                        while depth < 30:
                            at = edge + reach + (depth + 1) * step
                            if not fill.Contains(pcbnew.VECTOR2I(int(c.x + ux * at), int(c.y + uy * at))):
                                break
                            depth += 1
                        spokes.append({"k": k, "c": c, "ux": ux, "uy": uy, "edge": edge, "width": width, "reach": reach, "gap": gap, "probe": probe, "depth": depth, "reaches": True})
                    yield pad, zone, layer, fill, spokes


def add_thermal_spoke_keepouts(pcbnew, board, reserve=frozenset()):
    """Keep the router off the thermal spokes the board already has (design D2).

    The DSN carries a pour as a plane, so the router never routes the pour's
    own pads and is free to run other nets right beside them, through the
    room KiCad needs for the thermal spokes that join them to the pour. The
    route then starves them (the TPS5430 buck lost one spoke this way). On the
    export copy only, the pours are filled, and of each pad's spokes that
    reach the fill, the board's minimum count (deepest into open pour first)
    becomes a keepout strip on its layer: the spoke's width, from the pad's
    edge across the gap and a fill's minimum width beyond. Keeping out every
    spoke cost completion on denser boards. A pad in `reserve` ((reference,
    pad number, layer id), a pad the route left starved) gets all four of its
    spokes kept out, for the pass that routes around it again. Returns how
    many strips.
    """
    zones = _pour_zones(board)
    if not zones:
        return 0
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    need = max(1, board.GetDesignSettings().m_MinResolvedSpokes)
    clearance = board.GetDesignSettings().m_MinClearance
    for _name, nc in board.GetAllNetClasses().items():
        clearance = max(clearance, nc.GetClearance())
    extra = pcbnew.FromMM(RESERVE_EXTRA_MM)
    strips = []
    for pad, _zone, layer, _fill, spokes in thermal_spokes(pcbnew, board, zones):
        if (pad.GetParentFootprint().GetReference(), pad.GetNumber(), layer) in reserve:
            # every direction no other net's pad blocks, reaching further
            for sp in _free_spokes(pcbnew, board, pad, layer, spokes, clearance):
                strips.append((layer, sp["c"], sp["ux"], sp["uy"], sp["edge"], sp["edge"] + sp["reach"] + extra, sp["width"]))
            continue
        for sp in sorted((sp for sp in spokes if sp["reaches"]), key=lambda sp: (-sp["depth"], sp["k"]))[:need]:
            strips.append((layer, sp["c"], sp["ux"], sp["uy"], sp["edge"], sp["edge"] + sp["reach"], sp["width"]))
    for layer, c, ux, uy, near, far, width in strips:
        quad = _spoke_quad(c, ux, uy, near, far, width)
        layers = pcbnew.LSET()
        layers.AddLayer(layer)
        zone = pcbnew.ZONE(board)
        zone.SetIsRuleArea(True)
        zone.SetDoNotAllowTracks(True)
        zone.SetDoNotAllowVias(True)
        zone.SetDoNotAllowPads(False)
        _allow_fills(zone)
        zone.SetDoNotAllowFootprints(False)
        zone.SetLayerSet(layers)
        for x, y in quad:
            zone.AppendCorner(pcbnew.VECTOR2I(int(round(x)), int(round(y))), -1)
        board.Add(zone)
    return len(strips)


def _spoke_quad(c, ux, uy, near, far, width):
    """The corners of a spoke strip: `width` wide, from `near` to `far` along (ux, uy) from c."""
    nx, ny, h = -uy, ux, width / 2
    return [
        (c.x + ux * near + nx * h, c.y + uy * near + ny * h),
        (c.x + ux * far + nx * h, c.y + uy * far + ny * h),
        (c.x + ux * far - nx * h, c.y + uy * far - ny * h),
        (c.x + ux * near - nx * h, c.y + uy * near - ny * h),
    ]


# How much further than a spoke strip the second pass clears and keeps out,
# so the pocket of pour the spoke lands in stays open.
RESERVE_EXTRA_MM = 1.5


def _strip_poly(pcbnew, sp, extra=0):
    poly = pcbnew.SHAPE_POLY_SET()
    poly.NewOutline()
    for x, y in _spoke_quad(sp["c"], sp["ux"], sp["uy"], sp["edge"], sp["edge"] + sp["reach"] + extra, sp["width"]):
        poly.Append(int(round(x)), int(round(y)))
    return poly


def _free_spokes(pcbnew, board, pad, layer, spokes, clearance):
    """The spoke directions of `pad` that no other net's pad blocks on `layer`.

    A connector or DIP pin has its neighbours a pitch away: a spoke towards
    them can never be made, whatever the route, and a keepout there would
    only block the neighbour's own connection.
    """
    free = []
    for sp in spokes:
        strip = _strip_poly(pcbnew, sp)
        blocked = False
        for fp in board.GetFootprints():
            for other in fp.Pads():
                if other is pad or other.GetNetCode() == pad.GetNetCode() or not other.IsOnLayer(layer):
                    continue
                shape = pcbnew.SHAPE_POLY_SET()
                other.TransformShapeToPolygon(shape, layer, clearance, board.GetDesignSettings().m_MaxError, pcbnew.ERROR_OUTSIDE)
                shape.BooleanIntersection(strip)
                if shape.OutlineCount():
                    blocked = True
                    break
            if blocked:
                break
        if not blocked:
            free.append(sp)
    return free


def clear_spokes(pcbnew, board, original, pads):
    """Delete the routed copper crossing starved pads' spokes (design D2).

    For the pass that routes around a pad the first route boxed in: on the
    imported copy, every routed track (on the pad's layer) or via of another
    net that comes within clearance of any of the pad's four spoke strips is
    deleted, so those connections are routed again with the spokes kept out.
    Only the directions no other net's pad blocks are cleared, and each strip
    reaches RESERVE_EXTRA_MM further, to keep the pocket beyond it open.
    Copper `original` (the board before routing) had is never touched.
    `pads` are (reference, pad number, layer id). Returns how many items.
    """
    zones = _pour_zones(board)
    if not zones or not pads:
        return 0
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    clearance = board.GetDesignSettings().m_MinClearance
    for _name, nc in board.GetAllNetClasses().items():
        clearance = max(clearance, nc.GetClearance())
    keep = collections.Counter(_track_key(pcbnew, t) for t in original.GetTracks())
    zones_by_pad = []
    extra = pcbnew.FromMM(RESERVE_EXTRA_MM)
    for pad, _zone, layer, _fill, spokes in thermal_spokes(pcbnew, board, zones):
        if (pad.GetParentFootprint().GetReference(), pad.GetNumber(), layer) not in pads:
            continue
        for sp in _free_spokes(pcbnew, board, pad, layer, spokes, clearance):
            zones_by_pad.append((pad.GetNetCode(), layer, _strip_poly(pcbnew, sp, extra)))
    removed = 0
    for t in list(board.GetTracks()):
        key = _track_key(pcbnew, t)
        if keep[key] > 0:
            continue
        is_via = t.GetClass() == "PCB_VIA"
        for net, layer, poly in zones_by_pad:
            if t.GetNetCode() == net or (not is_via and t.GetLayer() != layer):
                continue
            shape = pcbnew.SHAPE_POLY_SET()
            t.TransformShapeToPolygon(shape, layer, clearance, board.GetDesignSettings().m_MaxError, pcbnew.ERROR_OUTSIDE)
            shape.BooleanIntersection(poly)
            if shape.OutlineCount():
                board.Delete(t)
                removed += 1
                break
    return removed


def _largest(poly):
    """Index of the largest outline of a SHAPE_POLY_SET, or -1 when it has none."""
    best, area = -1, -1.0
    for i in range(poly.OutlineCount()):
        a = abs(poly.Outline(i).Area())
        if a > area:
            best, area = i, a
    return best


def stitch_starved_islands(pcbnew, board, targets):
    """Give the thermal pads KiCad says the route starved their spokes back (design D2).

    `targets` names those pads as (reference, pad number, layer name), straight
    from the read-back DRC's `starved_thermal` findings. A route starves a pad
    two ways, and on the routed copy only, each gets a through via of the
    pour's net, joined to a substantial piece of the same net's pour on another
    layer (at least a quarter of that layer's largest) and clear of every other
    item; the splice then carries the vias in as new copper:

    - island: tracks wall off the pour beside the pad, so a spoke reaches only
      an island KiCad does not count. The island gets a via.
    - pocket: the pour beyond a spoke's reach is cut off and removed, so the
      spoke has nothing to land on. A via goes just past the thermal gap in
      that spoke's direction, where it keeps the pocket filled.

    A pad gets pocket vias only while it is short of the board's minimum
    spokes. `targets` can also name a piece of pour the read-back finds cut
    off from the rest of its net, as ("zone", net name), from the DRC's
    unconnected items: every piece of that net's pour holding nothing of its
    own net gets a via the same way an island does. Returns (vias
    added, pads or pieces still short).
    """
    import math
    zones = _pour_zones(board)
    if not zones or not targets:
        return 0, 0
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    ds = board.GetDesignSettings()
    need = max(1, ds.m_MinResolvedSpokes)
    clearance = ds.m_MinClearance
    for _name, nc in board.GetAllNetClasses().items():
        clearance = max(clearance, nc.GetClearance())
    hole_gap = max(ds.m_HoleToHoleMin, ds.m_HoleClearance)
    classes = {str(k): v for k, v in board.GetAllNetClasses().items()}
    step = pcbnew.FromMM(0.1)

    # substantial pieces of each net's pour on each layer
    pours = {}
    for z in zones:
        for layer in z.GetLayerSet().CuStack():
            if z.HasFilledPolysForLayer(layer):
                fill = z.GetFilledPolysList(layer)
                pours.setdefault((z.GetNetCode(), layer), []).extend(fill.Outline(i) for i in range(fill.OutlineCount()))
    for key, chains in pours.items():
        biggest = max(abs(c.Area()) for c in chains) if chains else 0
        pours[key] = [c for c in chains if abs(c.Area()) >= biggest / 4]

    items = []  # everything a new via must clear: (kind, item)
    for fp in board.GetFootprints():
        items.extend(("pad", p) for p in fp.Pads())
        items.extend(("shape", g) for g in fp.GraphicalItems() if pcbnew.IsCopperLayer(g.GetLayer()))
    items.extend(("track", t) for t in board.GetTracks())
    items.extend(("shape", g) for g in board.GetDrawings() if pcbnew.IsCopperLayer(g.GetLayer()))
    placed = []

    def via_size(net):
        nc = classes.get(str(net.GetNetClassName()).split(",")[0], classes.get("Default"))
        via_d = max(nc.GetViaDiameter(), ds.m_ViasMinSize) if nc is not None and nc.HasViaDiameter() else ds.GetCurrentViaSize()
        drill = max(nc.GetViaDrill(), ds.m_MinThroughDrill) if nc is not None and nc.HasViaDrill() else ds.GetCurrentViaDrill()
        return via_d, drill

    def nearby(x0, y0, x1, y1, margin):
        return [(kind, it) for kind, it in items
                if not (it.GetBoundingBox().GetRight() + margin < x0 or it.GetBoundingBox().GetX() - margin > x1
                        or it.GetBoundingBox().GetBottom() + margin < y0 or it.GetBoundingBox().GetY() - margin > y1)]

    def roomy(chain, p, r):
        return chain.PointInside(p) and all(
            chain.PointInside(pcbnew.VECTOR2I(int(p.x + r * math.cos(a * math.pi / 4)), int(p.y + r * math.sin(a * math.pi / 4)))) for a in range(8))

    def clear(p, net, via_d, drill, near, accuracy=None):
        """No item of another net within a via's reach of p, and no hole too close."""
        for kind, it in near:
            if accuracy is None and (kind == "track" and it.GetClass() == "PCB_VIA" or kind == "pad" and it.GetDrillSizeX() > 0):
                other = it.GetDrill() if kind == "track" else max(it.GetDrillSizeX(), it.GetDrillSizeY())
                if math.hypot(p.x - it.GetPosition().x, p.y - it.GetPosition().y) < drill / 2 + other / 2 + hole_gap:
                    return False
            if _net_of(it) == net.GetNetCode() and (kind != "pad" or accuracy is not None):
                continue
            if it.HitTest(p, (via_d // 2 if accuracy is None else accuracy) + clearance):
                return False
        if accuracy is None:
            for q in placed:
                if math.hypot(p.x - q.x, p.y - q.y) < drill + hole_gap:
                    return False
        return True

    def add_via(p, net, via_d, drill):
        via = pcbnew.PCB_VIA(board)
        via.SetPosition(p)
        via.SetWidth(via_d)
        via.SetDrill(drill)
        via.SetLayerPair(pcbnew.F_Cu, pcbnew.B_Cu)
        via.SetNet(net)
        board.Add(via)
        placed.append(p)

    done_islands = set()
    added, short = 0, 0

    def stitch_island(net, layer, outline, into=None):
        """One via joining `outline` (a piece of `net`'s pour on `layer`) to the pour on another layer.

        `into`, when given, is the pieces of pour the via must land in on the
        other layers; by default any substantial piece of the net's pour.
        """
        nonlocal added
        bb = outline.BBox()
        ident = (net.GetNetCode(), layer, bb.GetX(), bb.GetY(), bb.GetWidth(), bb.GetHeight())
        if into is not None:
            ident += tuple((c.BBox().GetX(), c.BBox().GetY()) for c in into)
        if ident in done_islands:
            return True
        via_d, drill = via_size(net)
        r = via_d // 2 + pcbnew.FromMM(0.02)
        if into is None:
            into = [c for (code, l), chains in pours.items() if code == net.GetNetCode() and l != layer for c in chains]
            x0, y0, x1, y1 = bb.GetX(), bb.GetY(), bb.GetRight(), bb.GetBottom()
        else:
            # only where the piece overlaps the pour it must land in: scanning a
            # whole board-sized piece for each pair is what made it slow
            boxes = [c.BBox() for c in into]
            x0 = max(bb.GetX(), min(b.GetX() for b in boxes))
            y0 = max(bb.GetY(), min(b.GetY() for b in boxes))
            x1 = min(bb.GetRight(), max(b.GetRight() for b in boxes))
            y1 = min(bb.GetBottom(), max(b.GetBottom() for b in boxes))
            if x0 > x1 or y0 > y1:
                return False
        near = nearby(x0, y0, x1, y1, r + clearance + pcbnew.FromMM(1))
        # at most about 40,000 points a scan: 0.1 mm on a small piece, coarser on a plane
        grid = max(step, int(math.sqrt(max(1, (x1 - x0) * (y1 - y0)) / 40000)))
        y = y0
        while y <= y1:
            x = x0
            while x <= x1:
                p = pcbnew.VECTOR2I(x, y)
                if roomy(outline, p, r) and any(roomy(t, p, r) for t in into) and clear(p, net, via_d, drill, near):
                    add_via(p, net, via_d, drill)
                    done_islands.add(ident)
                    added += 1
                    return True
                x += grid
            y += grid
        return False

    # pour pieces the read-back finds cut off from the rest of their net: on a
    # net it names, each piece of its pour is tried with one via into each
    # piece of the same net's pour it overlaps on another layer, largest
    # first, and a via is kept only when KiCad's own connectivity then counts
    # fewer unconnected items. A fragmented pour (ESP32-C3's GND: 17 pieces on
    # one side, 22 on the other) often joins only through a particular pair.
    pads = [t for t in targets if t[0] != "zone"]
    nets = sorted({t[1] for t in targets if t[0] == "zone"})
    tries_per_net = 40
    # a fixed amount of work, not a time budget: the same board must stitch the
    # same way on a busy machine as on an idle one (each try rebuilds connectivity)
    tries_left = 120

    def unconnected():
        board.BuildConnectivity()
        conn = board.GetConnectivity()
        conn.RecalculateRatsnest()
        return conn.GetUnconnectedCount(False)

    def overlaps(a, b):
        ba, bb_ = a.BBox(), b.BBox()
        return not (ba.GetRight() < bb_.GetX() or bb_.GetRight() < ba.GetX() or ba.GetBottom() < bb_.GetY() or bb_.GetBottom() < ba.GetY())

    if nets:
        best = unconnected()
        for netname in nets:
            pieces = []
            for z in zones:
                if z.GetNetname() != netname:
                    continue
                for layer in z.GetLayerSet().CuStack():
                    if z.HasFilledPolysForLayer(layer):
                        fill = z.GetFilledPolysList(layer)
                        pieces.extend((abs(fill.Outline(i).Area()), layer, fill.Outline(i), z.GetNet()) for i in range(fill.OutlineCount()))
            pieces.sort(key=lambda q: (-q[0], q[1]))
            tries = 0
            for _area, layer, piece, net in pieces:
                if best == 0 or tries >= tries_per_net or tries_left <= 0:
                    break
                for _a2, other_layer, other, _n in pieces:
                    if best == 0 or tries >= tries_per_net or tries_left <= 0:
                        break
                    if other_layer == layer or not overlaps(piece, other):
                        continue
                    before = len(placed)
                    if not stitch_island(net, layer, piece, into=[other]) or len(placed) == before:
                        continue
                    tries += 1
                    tries_left -= 1
                    now = unconnected()
                    if now < best:
                        best = now
                    else:
                        # the via joined nothing new: take it back
                        spot = placed.pop()
                        for t in list(board.GetTracks()):
                            if t.GetClass() == "PCB_VIA" and t.GetPosition() == spot:
                                board.Delete(t)
                                break
                        added -= 1

    wanted = {(ref, num, _layer_id(board, layer)) for ref, num, layer in pads}
    for pad, zone, layer, fill, spokes in thermal_spokes(pcbnew, board, zones):
        if (pad.GetParentFootprint().GetReference(), pad.GetNumber(), layer) not in wanted:
            continue
        net = pad.GetNet()
        via_d, drill = via_size(net)
        r = via_d // 2 + pcbnew.FromMM(0.02)
        into = [c for (code, l), chains in pours.items() if code == net.GetNetCode() and l != layer for c in chains]
        here = pours.get((net.GetNetCode(), layer), [])
        good = 0
        for sp in spokes:
            if not sp["reaches"]:
                continue
            if any(c.PointInside(sp["probe"]) for c in here):
                good += 1
                continue
            # island: the piece of pour this spoke reaches
            for i in range(fill.OutlineCount()):
                outline = fill.Outline(i)
                if outline.PointInside(sp["probe"]):
                    if stitch_island(net, layer, outline):
                        good += 1
                    break
        # pockets: spokes with nothing to land on, while the pad is still short
        for sp in spokes:
            if good >= need:
                break
            if sp["reaches"]:
                continue
            c, ux, uy = sp["c"], sp["ux"], sp["uy"]
            start = sp["edge"] + sp["gap"] + r
            far = start + pcbnew.FromMM(2)
            near = nearby(int(min(c.x, c.x + ux * far)), int(min(c.y, c.y + uy * far)), int(max(c.x, c.x + ux * far)), int(max(c.y, c.y + uy * far)), r + clearance + pcbnew.FromMM(1))
            d = start
            while d <= far:
                p = pcbnew.VECTOR2I(int(c.x + ux * d), int(c.y + uy * d))
                # the spoke from the pad's edge to the via must be clear too
                path = [pcbnew.VECTOR2I(int(c.x + ux * t), int(c.y + uy * t)) for t in (sp["edge"] + (d - sp["edge"]) * f / 4 for f in range(5))]
                if (zone.Outline().Contains(p) and any(roomy(t, p, r) for t in into) and clear(p, net, via_d, drill, near)
                        and all(clear(q, net, via_d, drill, near, accuracy=sp["width"] // 2) for q in path)):
                    add_via(p, net, via_d, drill)
                    added += 1
                    good += 1
                    break
                d += step
        if good < need:
            short += 1
    return added, short


def _track_key(pcbnew, t):
    """A track, arc or via by its geometry, size, layer(s) and net name.

    Width (and a via's drill and layer pair, an arc's midpoint) are part of
    it: a wide track laid over a narrow one between the same two points is a
    second item, not the same one twice.
    """
    if t.GetClass() == "PCB_VIA":
        # the effective drill: KiCad's SES import leaves an imported via's own
        # drill unset (-1, the default), which is the same hole as the board's 0.3 mm
        return ("via", t.GetPosition().x, t.GetPosition().y, t.GetWidth(pcbnew.F_Cu), t.GetDrillValue(), t.TopLayer(), t.BottomLayer(), t.GetNetname())
    a, b = (t.GetStart().x, t.GetStart().y), (t.GetEnd().x, t.GetEnd().y)
    mid = (t.GetMid().x, t.GetMid().y) if t.GetClass() == "PCB_ARC" else None
    return ("track", min(a, b), max(a, b), mid, t.GetWidth(), t.GetLayer(), t.GetNetname())


def copper_record(pcbnew, t):
    """Everything needed to re-create a track, arc or via, as plain values."""
    # copied out as ints: the points pcbnew hands back are references into the
    # item, which the SES import frees
    xy = lambda p: (int(p.x), int(p.y))  # noqa: E731
    rec = {"cls": t.GetClass(), "net": t.GetNetCode(), "width": t.GetWidth(), "locked": t.IsLocked(), "key": _track_key(pcbnew, t)}
    if rec["cls"] == "PCB_VIA":
        rec.update(at=xy(t.GetPosition()), drill=t.GetDrill(), type=t.GetViaType(), top=t.TopLayer(), bottom=t.BottomLayer())
    else:
        rec.update(start=xy(t.GetStart()), end=xy(t.GetEnd()), layer=t.GetLayer())
        if rec["cls"] == "PCB_ARC":
            rec.update(mid=xy(t.GetMid()))
    return rec


def restore_fixed(pcbnew, board, fixed):
    """Put back the copper a session left out (design D2).

    KiCad's SES import deletes every track before adding the session's, and
    Freerouting writes only the wiring it routed, not the wiring the DSN gave
    it as fixed. So on the imported copy, each track, arc or via the board had
    before the import and the session does not carry is re-created as it was.
    The splice then sees all the original copper and only the new beside it.
    Counted as a multiset, so exact duplicates come back as many times as
    the board had them. Returns how many items.
    """
    have = collections.Counter(_track_key(pcbnew, t) for t in board.GetTracks())
    restored = 0
    for rec in fixed:
        if have[rec["key"]] > 0:
            have[rec["key"]] -= 1
            continue
        if rec["cls"] == "PCB_VIA":
            t = pcbnew.PCB_VIA(board)
            t.SetPosition(pcbnew.VECTOR2I(*rec["at"]))
            t.SetDrill(rec["drill"])
            t.SetViaType(rec["type"])
            t.SetLayerPair(rec["top"], rec["bottom"])
        elif rec["cls"] == "PCB_ARC":
            t = pcbnew.PCB_ARC(board)
            t.SetStart(pcbnew.VECTOR2I(*rec["start"]))
            t.SetMid(pcbnew.VECTOR2I(*rec["mid"]))
            t.SetEnd(pcbnew.VECTOR2I(*rec["end"]))
            t.SetLayer(rec["layer"])
        else:
            t = pcbnew.PCB_TRACK(board)
            t.SetStart(pcbnew.VECTOR2I(*rec["start"]))
            t.SetEnd(pcbnew.VECTOR2I(*rec["end"]))
            t.SetLayer(rec["layer"])
        t.SetWidth(rec["width"])
        t.SetNetCode(rec["net"])
        t.SetLocked(rec["locked"])
        board.Add(t)
        restored += 1
    return restored


def drop_points(pcbnew, board, fixed):
    """Delete routed zero-length segments: points that join nothing (design D2).

    Freerouting can leave a wire with a zero-length piece; imported, it is a
    segment whose start is its end. It connects nothing its neighbours do not,
    and where it sits on another net's track (HackRF One: an EN1V8 point on
    an I2C track) DRC reports two tracks crossing. Copper the board had before
    routing is never touched. Returns how many were deleted.
    """
    keep = collections.Counter(rec["key"] for rec in fixed)
    dropped = 0
    for t in list(board.GetTracks()):
        if t.GetClass() != "PCB_TRACK" or t.GetStart() != t.GetEnd():
            continue
        key = _track_key(pcbnew, t)
        if keep[key] > 0:
            keep[key] -= 1
            continue
        board.Delete(t)
        dropped += 1
    return dropped


def _via_layers(pcbnew, board, via):
    """The copper layers on which something of the via's own net touches it.

    A track end, a pad or the pour's fill. A via joined on fewer than two
    layers connects nothing through the board; KiCad calls it dangling.
    """
    net, at = via.GetNetCode(), via.GetPosition()
    r = via.GetWidth() // 2
    layers = set()
    for t in board.GetTracks():
        if t is via or t.GetNetCode() != net or t.GetClass() == "PCB_VIA":
            continue
        for end in (t.GetStart(), t.GetEnd()):
            if (end.x - at.x) ** 2 + (end.y - at.y) ** 2 <= r * r:
                layers.add(t.GetLayer())
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            if pad.GetNetCode() == net and pad.HitTest(at, r):
                layers.update(l for l in pad.GetLayerSet().CuStack())
    for z in _pour_zones(board):
        if z.GetNetCode() != net:
            continue
        for l in z.GetLayerSet().CuStack():
            if via.IsOnLayer(l) and z.HasFilledPolysForLayer(l) and z.GetFilledPolysList(l).Contains(at):
                layers.add(l)
    return {l for l in layers if via.IsOnLayer(l)}


def _connected_to_anything(conn, item):
    """Whether KiCad's connectivity joins `item` to any other item.

    KiCad 10 answers for every item type with GetConnectedItems(item). KiCad 9
    needs a std::vector of item types that its Python bindings cannot build, so
    there the answer is left to the caller's _via_layers, which finds track
    ends, pads and pour fill touching the via by geometry.
    """
    try:
        return len(conn.GetConnectedItems(item)) > 0
    except TypeError:
        return True


def drop_dangling(pcbnew, board, original):
    """Remove routed copper that connects nothing (design D2).

    A router can leave a stub of a pour's net that ended in pour the refill
    then cut away, or a via joined to nothing. On the routed copy only, every
    track, arc or via the route added (not in `original`, the board before
    routing) whose end dangles is removed, repeatedly, since removing one can
    leave another dangling. Returns how many items.
    """
    kept = {_track_key(pcbnew, t) for t in original.GetTracks()}
    if _pour_zones(board):
        pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    removed = 0
    for _ in range(50):
        board.BuildConnectivity()
        conn = board.GetConnectivity()
        gone = []
        for t in board.GetTracks():
            if _track_key(pcbnew, t) in kept:
                continue
            if t.GetClass() == "PCB_VIA":
                if not _connected_to_anything(conn, t) or len(_via_layers(pcbnew, board, t)) < 2:
                    gone.append(t)
            elif conn.TestTrackEndpointDangling(t, False):
                gone.append(t)
        if not gone:
            break
        for t in gone:
            board.Delete(t)
        removed += len(gone)
    return removed


def clearance_for_holes(pcbnew, board):
    """Raise net-class clearances so a track clears every via's hole (design D8).

    The DSN carries copper-to-copper clearance only. A board whose hole
    clearance is larger than its via rings allow for (HackRF One: 0.254 mm to
    any hole, 0.127 mm between copper, 0.1 mm rings) gets tracks that pass a
    via legally by copper and too close to its drill: 177 hole_clearance
    findings. On the export copy only, each class's clearance is raised to the
    hole clearance less the narrowest ring of any via the classes use.
    Returns how many classes changed.
    """
    ds = board.GetDesignSettings()
    hole = ds.m_HoleClearance
    if hole <= 0:
        return 0
    classes = list(board.GetAllNetClasses().items())
    rings = []
    for _name, nc in classes:
        if nc.HasViaDiameter() and nc.HasViaDrill():
            rings.append((nc.GetViaDiameter() - nc.GetViaDrill()) // 2)
    if not rings:
        rings.append((ds.GetCurrentViaSize() - ds.GetCurrentViaDrill()) // 2)
    need = hole - min(rings)
    changed = 0
    for _name, nc in classes:
        if nc.HasClearance() and nc.GetClearance() < need:
            nc.SetClearance(need)
            changed += 1
    return changed


def _pad_clearance(pad):
    """A pad's own clearance override, else its footprint's; 0 when neither is set."""
    return pad.GetLocalClearance() or pad.GetParentFootprint().GetLocalClearance() or 0


def clearance_for_pads(pcbnew, board):
    """Carry pads' own clearance overrides to the router (design D2).

    The DSN carries clearance by net class only, so a pad that asks for more
    than its class (HackRF One: 0.178 mm pads under a 0.127 mm class) got a
    track 0.164 mm away, and DRC refused the route. On the export copy only:
    - each net with such a pad moves into a copy of its class whose clearance
      covers the largest override on it (stricter than DRC, which applies the
      pad's clearance only near the pad: the DSN has nothing finer);
    - a pad on no net gets a keepout grown by the part of its override that
      the default clearance does not already give.
    Returns (classes added, nets moved, keepouts added).
    """
    ns = board.GetDesignSettings().m_NetSettings
    classes = dict(board.GetAllNetClasses().items())
    default = ns.GetDefaultNetclass().GetClearance()
    need, keepouts = {}, 0
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            want = _pad_clearance(pad)
            if want <= 0:
                continue
            if pad.GetNetCode() <= 0:
                grow = want - default
                copper = pad.GetLayerSet().CuStack()
                if grow <= 0 or not copper:
                    continue
                layers = pcbnew.LSET()
                for layer in copper:
                    layers.AddLayer(layer)
                poly = pcbnew.SHAPE_POLY_SET()
                pad.TransformShapeToPolygon(poly, copper[0], grow, board.GetDesignSettings().m_MaxError, pcbnew.ERROR_OUTSIDE)
                zone = pcbnew.ZONE(board)
                zone.SetIsRuleArea(True)
                zone.SetDoNotAllowTracks(True)
                zone.SetDoNotAllowVias(True)
                zone.SetDoNotAllowPads(False)
                _allow_fills(zone)
                zone.SetDoNotAllowFootprints(False)
                zone.SetLayerSet(layers)
                zone.Outline().Append(poly)
                board.Add(zone)
                keepouts += 1
                continue
            net = pad.GetNetname()
            if want > ns.GetEffectiveNetClass(net).GetClearance():
                need[net] = max(need.get(net, 0), want)
    made = {}
    for net, want in sorted(need.items()):
        base_name = ns.GetEffectiveNetClass(net).GetName()
        base = classes.get(base_name)
        if base is None:
            continue
        if (base_name, want) not in made:
            nc = pcbnew.NETCLASS(f"{base_name} (pad clearance {pcbnew.ToMM(want):g} mm)")
            for field in ("TrackWidth", "ViaDiameter", "ViaDrill", "uViaDiameter", "uViaDrill", "DiffPairWidth", "DiffPairGap"):
                if getattr(base, "Has" + field)():
                    getattr(nc, "Set" + field)(getattr(base, "Get" + field)())
            nc.SetClearance(want)
            ns.SetNetclass(nc.GetName(), nc)
            made[(base_name, want)] = nc.GetName()
        # a pattern assignment matches by wildcard: escape the net's own * and ?
        ns.SetNetclassPatternAssignment(re.sub(r"([*?])", r"\\\1", net), made[(base_name, want)])
    if made:
        ns.RecomputeEffectiveNetclasses()
        board.SynchronizeNetsAndNetClasses(False)
    return len(made), len(need), keepouts


# A power net: one with a power pin, or named like a supply or ground
# (GND, VCC, VDD, VAA, VBUS, VIN, VBAT, +5V, 3V3, V+, SW ...), path prefix
# aside. Not any name starting with V: VBUSCTRL and VREGMODE are signals.
POWER_NAME = re.compile(
    r"^(?:.*/)?(?:[+-]?\d+V\d*|\d+V\d+|V\d\w*|[ADP]?GND\w*|VCC\w*|VDD\w*|VEE|VSS\w*|VAA|VBUS(?:_\w+)?|VIN\w*|VBAT\w*|VSYS|PWR\w*|\w+_PWR|V\+|V-|SW\d*)$",
    re.I,
)
# ... but not a sense, control or monitor line on a supply (VBAT_SENSE, VBUS_DET)
NOT_POWER = re.compile(r"SENSE|SNS|CTRL|ADC|DET|MON", re.I)
POWER_MAX_WIDTH_MM = 1.0


def widen_power_nets(pcbnew, board):
    """Route power nets wider than their class's minimum (design D8).

    A design whose net classes give everything one minimum width, with power
    tracks widened by hand (most of the surveyed boards: TPS5430's switch node
    at 2.0 to 2.5 mm under a 0.25 mm class), would otherwise get every supply
    routed at the minimum: clean by DRC, wrong for its current. On the export
    copy only, each power net with two or more pads that is still in the
    Default class (a net in a class of its own keeps the width the designer
    gave it) moves into a copy of its class whose width is the widest of the board's own predefined track
    widths (twice the class's width when it has none) that is no wider than
    the smallest pad on the net, nor than 1 mm. A net is never made narrower.
    Returns ({net: width in mm} widened, [power nets left at their class width]).
    """
    ds = board.GetDesignSettings()
    ns = ds.m_NetSettings
    classes = dict(board.GetAllNetClasses().items())
    offered = sorted(w for w in ds.m_TrackWidthList if w > 0)
    pins, smallest, pads = {}, {}, {}
    for fp in board.GetFootprints():
        for pad in fp.Pads():
            if pad.GetNetCode() <= 0:
                continue
            net = pad.GetNetname()
            pins.setdefault(net, set()).add(pad.GetPinType())
            pads[net] = pads.get(net, 0) + 1
            copper = pad.GetLayerSet().CuStack()
            if copper:
                size = pad.GetSize(copper[0])
                smallest[net] = min(smallest.get(net, size.x), size.x, size.y)
    widened, left, made = {}, [], {}
    for net in sorted(pins):
        if net.startswith("unconnected-") or pads[net] < 2:
            continue
        if NOT_POWER.search(net) or not (pins[net] & {"power_in", "power_out"} or POWER_NAME.match(net)):
            continue
        base_name = ns.GetEffectiveNetClass(net).GetName()
        # a net the designer put in a class of its own has the width they chose
        # (the STM32 logger's Power and Rail classes): only Default nets, or the
        # pad clearance copies of Default, are widened
        if base_name.split(" (pad clearance")[0] != "Default":
            continue
        # a class an earlier step added (a pad clearance class) is only in the net settings
        base = classes.get(base_name) or (ns.GetNetClassByName(base_name) if ns.HasNetclass(base_name) else None)
        if base is None or not base.HasTrackWidth():
            continue
        limit = min(smallest.get(net, 0), pcbnew.FromMM(POWER_MAX_WIDTH_MM))
        fits = [w for w in offered if w <= limit] if offered else [min(2 * base.GetTrackWidth(), limit)]
        width = max(fits, default=0)
        if width <= base.GetTrackWidth():
            left.append(net)
            continue
        if (base_name, width) not in made:
            nc = pcbnew.NETCLASS(f"{base_name} (power width {pcbnew.ToMM(width):g} mm)")
            for field in ("Clearance", "ViaDiameter", "ViaDrill", "uViaDiameter", "uViaDrill", "DiffPairWidth", "DiffPairGap"):
                if getattr(base, "Has" + field)():
                    getattr(nc, "Set" + field)(getattr(base, "Get" + field)())
            nc.SetTrackWidth(width)
            ns.SetNetclass(nc.GetName(), nc)
            made[(base_name, width)] = nc.GetName()
        ns.SetNetclassPatternAssignment(re.sub(r"([*?])", r"\\\1", net), made[(base_name, width)])
        widened[net] = round(pcbnew.ToMM(width), 4)
    if made:
        ns.RecomputeEffectiveNetclasses()
        board.SynchronizeNetsAndNetClasses(False)
    return widened, left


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
    if cmd == "export" and len(argv) >= 3:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        reserve, widen = set(), True
        for arg in argv[3:]:
            if arg == "--no-power-widths":
                widen = False
                continue
            ref, num, layer = arg.rsplit(":", 2)
            reserve.add((ref, num, _layer_id(board, layer)))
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
        mask_keepouts = add_mask_opening_keepouts(pcbnew, board)
        planes = planes_from_track_bans(pcbnew, board)
        spoke_keepouts = add_thermal_spoke_keepouts(pcbnew, board, frozenset(reserve))
        widened = clamp_netclass_widths(pcbnew, board)
        hole_clearances = clearance_for_holes(pcbnew, board)
        pad_classes, pad_nets, pad_keepouts = clearance_for_pads(pcbnew, board)
        power_widened, power_left = widen_power_nets(pcbnew, board) if widen else ({}, [])
        plane_layers = poured_inner_layers(pcbnew, board)
        if not pcbnew.ExportSpecctraDSN(board, argv[2]):
            emit(3, ok=False, error="ExportSpecctraDSN failed")
        add_layer_costs(argv[2], [name for name, _ in plane_layers], PLANE_TRACE_COST)
        emit(
            0,
            ok=True,
            version=pcbnew.Version(),
            tracks=len(board.GetTracks()),
            locked=locked,
            edge_keepouts=keepouts,
            graphic_keepouts=graphic_keepouts,
            hole_keepouts=hole_keepouts,
            mask_keepouts=mask_keepouts,
            planes=planes,
            plane_costs=[name for name, _ in plane_layers],
            spoke_keepouts=spoke_keepouts,
            widened_classes=widened,
            hole_clearance_classes=hole_clearances,
            pad_clearance_classes=pad_classes,
            pad_clearance_nets=pad_nets,
            pad_keepouts=pad_keepouts,
            power_widened=power_widened,
            power_at_minimum=power_left,
        )
    if cmd == "import" and len(argv) == 4:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        fixed = [copper_record(pcbnew, t) for t in board.GetTracks()]
        if not pcbnew.ImportSpecctraSES(board, argv[2]):
            emit(3, ok=False, error="ImportSpecctraSES failed (a session needs routes with a library_out section)")
        restored = restore_fixed(pcbnew, board, fixed)
        points = drop_points(pcbnew, board, fixed)
        # aSkipSettings: the scratch project's .kicad_pro is not rewritten
        if not pcbnew.SaveBoard(argv[3], board, True):
            emit(3, ok=False, error="SaveBoard failed")
        emit(0, ok=True, version=pcbnew.Version(), tracks=len(board.GetTracks()), restored=restored, points=points)
    if cmd == "tidy" and len(argv) == 4:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        removed = drop_dangling(pcbnew, board, pcbnew.LoadBoard(argv[2]))
        if removed and not pcbnew.SaveBoard(argv[3], board, True):
            emit(3, ok=False, error="SaveBoard failed")
        emit(0, ok=True, version=pcbnew.Version(), removed=removed)
    if cmd == "stitch" and len(argv) >= 3:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        targets = [tuple(t.split(":", 1)) if t.startswith("zone:") else tuple(t.rsplit(":", 2)) for t in argv[3:]]
        stitched, stuck = stitch_starved_islands(pcbnew, board, targets)
        if stitched and not pcbnew.SaveBoard(argv[2], board, True):
            emit(3, ok=False, error="SaveBoard failed")
        emit(0, ok=True, version=pcbnew.Version(), stitched=stitched, unstitched=stuck)
    if cmd == "clear-spokes" and len(argv) >= 4:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        original = pcbnew.LoadBoard(argv[2])
        pads = set()
        for arg in argv[4:]:
            ref, num, layer = arg.rsplit(":", 2)
            pads.add((ref, num, _layer_id(board, layer)))
        removed = clear_spokes(pcbnew, board, original, pads)
        if removed and not pcbnew.SaveBoard(argv[3], board, True):
            emit(3, ok=False, error="SaveBoard failed")
        emit(0, ok=True, version=pcbnew.Version(), removed=removed)
    if cmd == "ground" and len(argv) in (3, 4, 5):
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        pitch = float(argv[3]) if len(argv) >= 4 and argv[3] != "auto" else None
        part = argv[4] if len(argv) == 5 else "both"
        grid, joined, left = ground_vias(pcbnew, board, pitch, part)
        if (grid or joined) and not pcbnew.SaveBoard(argv[2], board, True):
            emit(3, ok=False, error="SaveBoard failed")
        emit(0, ok=True, version=pcbnew.Version(), ground_vias=grid, island_vias=joined, islands_left=left)
    emit(2, ok=False, error="bad arguments: %s" % " ".join(argv))


if __name__ == "__main__":
    main(sys.argv[1:])
