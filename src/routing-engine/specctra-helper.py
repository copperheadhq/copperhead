"""Specctra DSN/SES interchange through KiCad's own pcbnew module.

Part of copperhead's routing engine (add-autoroute-stage, design D1). Run it
only with KiCad's interpreter, in isolated mode (python -I), and only on a
scratch copy of a board: it never touches a design file.

  specctra-helper.py version
  specctra-helper.py export <board.kicad_pcb> <out.dsn>
  specctra-helper.py import <board.kicad_pcb> <in.ses> <out.kicad_pcb>
  specctra-helper.py tidy <routed.kicad_pcb> <before.kicad_pcb> <out.kicad_pcb>
  specctra-helper.py stitch <board.kicad_pcb> <out.kicad_pcb> [<ref>:<pad>:<layer> | zone:<net> ...]

Prints exactly one JSON line on stdout. Exit 0 on success, 2 on bad
arguments, 3 when pcbnew cannot do it. KiCad prints a harmless wxApp assert
on stderr for every call, so callers read the JSON line, not stderr.

It takes only arguments and reads or writes only the paths it is given.
"""
import collections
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
            zone.SetDoNotAllowZoneFills(False)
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


def add_thermal_spoke_keepouts(pcbnew, board):
    """Keep the router off the thermal spokes the board already has (design D2).

    The DSN carries a pour as a plane, so the router never routes the pour's
    own pads and is free to run other nets right beside them, through the
    room KiCad needs for the thermal spokes that join them to the pour. The
    route then starves them (the TPS5430 buck lost one spoke this way). On the
    export copy only, the pours are filled, and of each pad's spokes that
    reach the fill, the board's minimum count (deepest into open pour first)
    becomes a keepout strip on its layer: the spoke's width, from the pad's
    edge across the gap and a fill's minimum width beyond. Keeping out every
    spoke cost completion on denser boards. Returns how many strips.
    """
    zones = _pour_zones(board)
    if not zones:
        return 0
    pcbnew.ZONE_FILLER(board).Fill(board.Zones())
    need = max(1, board.GetDesignSettings().m_MinResolvedSpokes)
    strips = []
    for _pad, _zone, layer, _fill, spokes in thermal_spokes(pcbnew, board, zones):
        for sp in sorted((sp for sp in spokes if sp["reaches"]), key=lambda sp: (-sp["depth"], sp["k"]))[:need]:
            strips.append((layer, sp["c"], sp["ux"], sp["uy"], sp["edge"], sp["edge"] + sp["reach"], sp["width"]))
    for layer, c, ux, uy, near, far, width in strips:
        nx, ny, h = -uy, ux, width / 2
        quad = [
            (c.x + ux * near + nx * h, c.y + uy * near + ny * h),
            (c.x + ux * far + nx * h, c.y + uy * far + ny * h),
            (c.x + ux * far - nx * h, c.y + uy * far - ny * h),
            (c.x + ux * near - nx * h, c.y + uy * near - ny * h),
        ]
        layers = pcbnew.LSET()
        layers.AddLayer(layer)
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
    return len(strips)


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
            if it.GetNetCode() == net.GetNetCode() and (kind != "pad" or accuracy is not None):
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

    def stitch_island(net, layer, outline):
        """One via joining `outline` (a piece of `net`'s pour on `layer`) to the pour on another layer."""
        nonlocal added
        bb = outline.BBox()
        ident = (net.GetNetCode(), layer, bb.GetX(), bb.GetY(), bb.GetWidth(), bb.GetHeight())
        if ident in done_islands:
            return True
        via_d, drill = via_size(net)
        r = via_d // 2 + pcbnew.FromMM(0.02)
        into = [c for (code, l), chains in pours.items() if code == net.GetNetCode() and l != layer for c in chains]
        near = nearby(bb.GetX(), bb.GetY(), bb.GetRight(), bb.GetBottom(), r + clearance + pcbnew.FromMM(1))
        y = bb.GetY()
        while y <= bb.GetBottom():
            x = bb.GetX()
            while x <= bb.GetRight():
                p = pcbnew.VECTOR2I(x, y)
                if roomy(outline, p, r) and any(roomy(t, p, r) for t in into) and clear(p, net, via_d, drill, near):
                    add_via(p, net, via_d, drill)
                    done_islands.add(ident)
                    added += 1
                    return True
                x += step
            y += step
        return False

    # pour pieces the read-back finds cut off from the rest of their net: on
    # a net it names, each piece of its pour but its layer's largest is tried
    # with a via, largest first, and the via is kept only when KiCad's own
    # connectivity then counts fewer unconnected items
    pads = [t for t in targets if t[0] != "zone"]
    nets = sorted({t[1] for t in targets if t[0] == "zone"})

    def unconnected():
        board.BuildConnectivity()
        conn = board.GetConnectivity()
        conn.RecalculateRatsnest()
        return conn.GetUnconnectedCount(False)

    if nets:
        best = unconnected()
        for netname in nets:
            pieces = []
            for z in zones:
                if z.GetNetname() != netname:
                    continue
                for layer in z.GetLayerSet().CuStack():
                    if not z.HasFilledPolysForLayer(layer):
                        continue
                    fill = z.GetFilledPolysList(layer)
                    largest = _largest(fill)
                    pieces.extend((abs(fill.Outline(i).Area()), layer, i, z, fill) for i in range(fill.OutlineCount()) if i != largest)
            for _area, layer, i, z, fill in sorted(pieces, key=lambda q: (-q[0], q[1], q[2])):
                if best == 0:
                    break
                before = len(placed)
                if not stitch_island(z.GetNet(), layer, fill.Outline(i)):
                    continue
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
                    assert len(placed) == before

    wanted = {(ref, num, board.GetLayerID(layer)) for ref, num, layer in pads}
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
                if len(conn.GetConnectedItems(t)) == 0 or len(_via_layers(pcbnew, board, t)) < 2:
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
        mask_keepouts = add_mask_opening_keepouts(pcbnew, board)
        planes = planes_from_track_bans(pcbnew, board)
        spoke_keepouts = add_thermal_spoke_keepouts(pcbnew, board)
        widened = clamp_netclass_widths(pcbnew, board)
        hole_clearances = clearance_for_holes(pcbnew, board)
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
            mask_keepouts=mask_keepouts,
            planes=planes,
            spoke_keepouts=spoke_keepouts,
            widened_classes=widened,
            hole_clearance_classes=hole_clearances,
        )
    if cmd == "import" and len(argv) == 4:
        pcbnew = load()
        board = pcbnew.LoadBoard(argv[1])
        fixed = [copper_record(pcbnew, t) for t in board.GetTracks()]
        if not pcbnew.ImportSpecctraSES(board, argv[2]):
            emit(3, ok=False, error="ImportSpecctraSES failed (a session needs routes with a library_out section)")
        restored = restore_fixed(pcbnew, board, fixed)
        # aSkipSettings: the scratch project's .kicad_pro is not rewritten
        if not pcbnew.SaveBoard(argv[3], board, True):
            emit(3, ok=False, error="SaveBoard failed")
        emit(0, ok=True, version=pcbnew.Version(), tracks=len(board.GetTracks()), restored=restored)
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
    emit(2, ok=False, error="bad arguments: %s" % " ".join(argv))


if __name__ == "__main__":
    main(sys.argv[1:])
