# SPDX-License-Identifier: MIT
"""Tool view of one body: solid steel blocks (cavity, core, side slides, lifters) round it, and its faces by tool piece.
    cadpy blocks.py DESIGN.step BODY_PATH OUT.json
BODY_PATH = the leaf path from analyze.py (or a body name; the first leaf whose label matches).
Core = steel below the part's down-facing faces (each swept down to the box floor) and below the parting plane; cavity = the rest
of the box above the parting plane. A slide takes the quarter of the box facing its side (slides meet on the 45-degree lines) over
the height of the faces it forms, from the outside in to the wall and through the holes it forms, on its own side of the part only.
The box is split once, by the tool pieces and then by the part (the kernel's general fuse), and each fragment goes to one block by
where it lies, so the blocks share their faces and fill the box exactly. The pieces are checked to add up to the steel round the
part (unaccounted_pct). No draft, cooling, ejectors or runners."""
import json, sys
import numpy as np
from build123d import Box, Pos, Polygon, extrude, Compound, Face, GeomType
from build123d.topology.shape_core import SkipClean
from tooling_lib import rotate, leaves, Body, Outside, mark_skin, classify, pieces, parting_z, slide_envelope, listed_slides, wall_frame, log, progress, \
    choose_pull, world_pieces

def empty(x):
    try:
        return x is None or not x.solids()
    except Exception:
        return True
def _fuzzy_cut(a, c, tol):
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
    from OCP.collections import List_TopoDS_Shape
    from OCP.TopAbs import TopAbs_SOLID
    from build123d import Solid
    from build123d.topology.shape_core import downcast
    A, T = List_TopoDS_Shape(), List_TopoDS_Shape(); A.Append(a.wrapped); T.Append(c.wrapped)
    op = BRepAlgoAPI_Cut(); op.SetArguments(A); op.SetTools(T); op.SetFuzzyValue(tol); op.SetRunParallel(True); op.Build()
    if not op.IsDone() or op.Shape().IsNull():
        raise ValueError("fuzzy cut failed")
    t = downcast(op.Shape())
    return Solid(t) if t.ShapeType() == TopAbs_SOLID else Compound(t)
def sub(a, c, keep=True, bounded=False):
    """a - c. The kernel sometimes fails here, or quietly returns an invalid solid or one with more steel (caps: walls and ledges
    flush with each other): then again with build123d's face merge switched, then with a small fuzzy tolerance; else the error"""
    if empty(a) or empty(c):
        return a
    from build123d.topology.shape_core import SkipClean
    was, err, first = SkipClean.clean, None, None
    # bounded: c is a tool block, so the cut takes at most its volume away (a cut of the core by the slides once came out with
    # almost no volume and took the core away). Not for the cavity region and the part, whose volumes the kernel can get wrong
    low = a.volume - c.volume - 1e-3 if bounded else -np.inf
    tries = [lambda: a - c, "toggle", lambda: _fuzzy_cut(a, c, 1e-4), lambda: _fuzzy_cut(a, c, 1e-3)]
    for t in tries:
        try:
            if t == "toggle":
                SkipClean.clean = not was
                try:
                    r = a - c
                finally:
                    SkipClean.clean = was
            else:
                r = t()
        except Exception as e:
            err = err or e; continue
        # an invalid solid with a sane volume is kept as it is (checking and retrying those made a grille cap take hours, and the
        # add-up check catches what goes wrong); only a cut that fails, gains steel or empties the block is tried again
        if empty(r) and a.volume <= c.volume + 1e-3 or not empty(r) and low <= r.volume <= a.volume + 1e-3:
            return r
        first = first if first is not None else r
    if first is not None and keep:
        # a wrong result here once took the whole core away: keep the block as it was, and the add-up check shows the overlap
        log("WARNING a cut came out wrong every way it was tried: the two blocks overlap"); return a
    raise err or ValueError("the cut came out wrong every way it was tried")
def ceiling(f):
    """a flat ceiling face with its smaller openings closed: under an opening in the top the core comes up to it and shuts off there
    (without this the cavity, or a slide, would reach down through the opening into the part)"""
    try:
        if f.geom_type != GeomType.PLANE or not f.inner_wires():
            return f
        outer = Face(f.outer_wire())
        small = all(Face(w).area < 0.5 * outer.area for w in f.inner_wires())
        return outer if small and outer.normal_at().dot(f.normal_at()) > 0 else -outer if small else f
    except Exception:
        return f

def arc_sector(b, p, pad=0.3, pad_deg=3, C=None, box=None):
    """the ring sector round an arc core's pivot that holds the steel next to its faces: radii, length along the axis and angles of
    the faces' points, padded"""
    from build123d import Plane, Polygon, revolve, Axis
    pts = lambda i: b.V[b.T[b.tri_of[i]]].reshape(-1, 3)
    a = np.array(p["axis"], float); c = np.array(p["pivot"], float)
    P = np.array(p["room"], float) if p.get("room") else np.concatenate([b.V[b.T[b.tri_of[i]]].reshape(-1, 3) for i in p["faces"]])
    Q = P - c
    h = Q @ a; Rr = Q - np.outer(h, a); r = np.linalg.norm(Rr, axis=1)
    e1 = Rr.mean(0); e1 /= np.linalg.norm(e1); e2 = np.cross(a, e1)
    phi = np.degrees(np.arctan2(Rr @ e2, Rr @ e1))
    r0, r1 = max(0.2, r.min() - pad), r.max() + pad; h0, h1 = h.min() - pad, h.max() + pad
    f0, f1 = phi.min() - pad_deg, phi.max() + pad_deg
    pl = Plane(origin=tuple(c), x_dir=tuple(e1), z_dir=tuple(e2))          # its y is -a
    prof = pl * Polygon((r0, -h0), (r1, -h0), (r1, -h1), (r0, -h1), align=None)
    S = revolve(prof, Axis(tuple(c), tuple(a)), f1 - f0)
    S = S.rotate(Axis(tuple(c), tuple(a)), f0).solids()[0]
    # only the steel in the faces' shadow along the pull (what the straight cavity and core cannot take): each face swept the way
    # it looks, to the end of the box; without this the sector takes core steel round the trapped room with it, which cannot swing
    if box is not None:
        lo, hi = box; sh = None
        for i in p["faces"]:
            nz = float(C["nrm"][i][2]) if C is not None else 0.0
            if abs(nz) < 0.2:
                continue
            d = 1.0 if nz > 0 else -1.0; z = pts(i)[:, 2]; far = (hi[2] - z.min()) if d > 0 else (z.max() - lo[2])
            try:
                pr = extrude(b.faces[i], amount=far + 1, dir=(0, 0, d)); sh = pr if sh is None else sh + pr
            except Exception as e:
                log("  arc shadow of face", i, "skipped:", e)
        if sh is not None:
            try:
                T = S & sh
                if not empty(T) and T.volume > 1e-3:
                    return max(T.solids(), key=lambda x: x.volume) if len(T.solids()) > 1 else T.solids()[0]
            except Exception as e:
                log("  arc shadow failed:", e)
    return S


def tool_blocks(b, C, pcs, shape, p0=0.55, p1=0.95, sides=None, margin=None):
    """solid tool blocks and faces by tool piece for one classified body. sides: slides to make (default all); margin: steel round the part, mm.
    Returns {partingZ, blocks, faces, steel_cm3, unaccounted_pct}; the pieces should add up to the steel (box minus part)."""
    part = shape.solids()[0] if len(shape.solids()) == 1 else Compound(children=list(shape.solids()))
    cav_up = C["cav"][2] > 0
    pts = lambda i: b.V[b.T[b.tri_of[i]]].reshape(-1, 3)
    zp = parting_z(b, C, pcs)
    M = margin or max(6.0, 0.12 * float(np.max(b.hi - b.lo)))
    blo, bhi = b.lo - M, b.hi + M; c = (blo + bhi) / 2; sz = bhi - blo
    B = Pos(*c) * Box(*sz)
    def zbox(z0, z1):
        return Pos(c[0], c[1], (z0 + z1) / 2) * Box(sz[0] + 1, sz[1] + 1, max(z1 - z0, 0.01))
    progress("Cavity and core blocks", p0)
    # cavity side = above the parting plane, minus what lies under the part's ceilings (each swept down to the box floor). The top of a
    # hole that a slide forms is no ceiling: the hole stays on the outside, so the slide gets its pins with the wall it takes
    cav_region = (zbox(zp, bhi[2]) if cav_up else zbox(blo[2], zp)) & B
    dz = -1 if cav_up else 1
    # the ceiling cuts run without build123d's face merging after each cut: on some caps that merge left the region invalid
    # (a ledge flush with a wall), and every later cut on it failed ("Null TopoDS_Shape")
    noclean = SkipClean(); noclean.__enter__()
    for i, f in enumerate(b.faces):
        if C["nrm"][i][2] * dz > 0.3 and C["area"][i] > 0.5 and C["cls"][i] != "slider":
            try:
                z_end = blo[2] if cav_up else bhi[2]
                far = float(np.abs(pts(i)[:, 2] - z_end).max())
                g = ceiling(f)
                if g is not f:
                    g = Pos(0, 0, -0.02 * dz) * g   # start just inside the wall: flush faces left a zero-thickness sheet in the cavity
                pr = extrude(g, amount=far + 1.02, dir=(0, 0, dz))
            except Exception as e:
                log("prism skipped", i, e); continue
            # a cut that fails, comes out invalid or gains steel is tried once more with the merge (a prism from a curved face can need it)
            why = "the cut came out invalid"
            for merge in (False, True):
                SkipClean.clean = merge
                try:
                    r = sub(cav_region, pr, keep=False)
                except Exception as e:
                    why = e; continue
                finally:
                    SkipClean.clean = False
                if not empty(r) and r.is_valid and r.volume <= cav_region.volume + 1e-6:
                    cav_region = r; break
            else:
                # a prism swept from a curved face can come out bad: sweep the flat outline of the face (its hull seen from above, at
                # its far height), which only adds part material, and the part is taken off both blocks
                try:
                    from scipy.spatial import ConvexHull
                    q = pts(i); h = ConvexHull(q[:, :2]); zf = float(q[:, 2].max() if cav_up else q[:, 2].min())
                    flat = Polygon(*[(float(x), float(y)) for x, y in q[h.vertices, :2]], align=None)
                    r = sub(cav_region, keep=False, c=Pos(0, 0, zf) * extrude(flat, amount=abs(zf - z_end) + 1.0, dir=(0, 0, dz)))
                    if not empty(r) and r.is_valid and r.volume <= cav_region.volume + 1e-6:
                        cav_region = r; log("prism", i, "swept from its flat outline"); continue
                except Exception as e:
                    why = e
                log("prism skipped", i, why)
    noclean.__exit__(None, None, None)
    if empty(cav_region) or cav_region.volume < 1e-3 * B.volume:
        raise RuntimeError("can't be tooled as exported: the cavity side came out empty (the part's upper faces could not be swept)")
    # One split, as mould software does it: the box is split once by the part, the cavity region, every slide's wedge and pin boxes
    # and every lifter's box, all at the same time (the kernel's general fuse). Every fragment then goes to one block by where it lies.
    # The blocks share their faces, so they fill the box with no gap, overlap or sheet between neighbours, and nothing is cut twice:
    # cutting the part out of the box and then each slide out of the cavity and core (hundreds of grille pins) took 20 minutes on a
    # grille cap and failed on several cuts
    progress("Slides and lifters", p0 + 0.3 * (p1 - p0))
    slides = []   # (piece, wedge, pin boxes)
    for p in listed_slides(pcs, sides):
        env = slide_envelope(b, C, p, zp, sides is not None)
        if env is None:
            continue
        near, z0, z1 = env
        d = np.array(p["dir"], float); dx, dy = d[0], d[1]
        # 45-degree sides through the corners of the walls, from the middle of the part outwards
        wc, wh = wall_frame(b, C); hd, he = wh @ np.abs(d), wh @ np.abs(np.array([-dy, dx, 0.0]))
        t0, t1 = max(0.0, hd - he), float(max(sz[0], sz[1])); ex, ey = -dy, dx
        at = lambda t, s: (wc[0] + dx * t + s * ex * (t - hd + he), wc[1] + dy * t + s * ey * (t - hd + he))
        poly = [at(t0, 1), at(t1, 1), at(t1, -1)] + ([at(t0, -1)] if t0 - hd + he > 0.01 else [])
        # 0.1 mm wider each side: two neighbours' 45-degree sides do not quite coincide in the kernel, and the thin gap between them
        # was a sheet of cavity steel standing between the two slides. The overlap goes to the first of the two
        w = 0.1; aw = lambda t, s: (at(t, s)[0] + s * ex * w, at(t, s)[1] + s * ey * w)
        poly = [aw(t0, 1), aw(t1, 1), aw(t1, -1)] + ([aw(t0, -1)] if len(poly) == 4 else [])
        wedge = Pos(0, 0, z0) * extrude(Polygon(*poly, align=None), amount=max(z1 - z0, 0.1), dir=(0, 0, 1))
        # features deeper than the wall (a side hole in an inner boss): a pin of their own, from the feature out to the wall
        depth = [float((np.vstack([pts(i) for i in g]) @ d).min()) for g in near]
        wall = float(np.median(depth)) if depth else 0.0
        boxes = []
        for g, dep in zip(near, depth):
            if dep > wall - 1.0:
                continue
            q = np.vstack([pts(i) for i in g]); a, e = q.min(0) - 0.05, q.max(0) + 0.05
            boxes.append(Pos(*((a + e) / 2)) * Box(*np.maximum(e - a, 0.2)))
        slides.append((p, wedge, boxes))
    lifters = []
    for p in pcs:
        if p["kind"] != "lifter" or C["area"][p["faces"]].sum() < 3:
            continue
        fz = np.concatenate([pts(i) for i in p["faces"]])
        a, e = fz.min(0) - 1.5, fz.max(0) + 1.5
        lifters.append((p, Pos(*((a + e) / 2)) * Box(*np.maximum(e - a, 0.5))))
    arcs = []     # (piece, sector solid): the ring sector round the pivot that the arc core's steel lies in
    for p in pcs:
        if p["kind"] != "arc":
            continue
        try:
            arcs.append((p, arc_sector(b, p, C=C, box=(blo, bhi))))
        except Exception as e:
            log("arc core", p["name"], "sector failed:", e)
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Splitter
    from OCP.collections import List_TopoDS_Shape as TopTools_ListOfShape
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.TopAbs import TopAbs_IN, TopAbs_ON
    from OCP.gp import gp_Pnt
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from build123d import Solid
    tools = list(part.solids()) + ([] if empty(cav_region) else list(cav_region.solids())) + [w for _, w, _ in slides] \
        + [x for _, _, bx in slides for x in bx] + [x for _, x in lifters]
    def split(objs, tl, what):
        """objs split by the tools tl (general fuse), with a small fuzzy tolerance if it fails or loses steel"""
        want = sum(o.volume for o in objs)
        for fuzzy in (0.0, 1e-4, 1e-3):
            A, T = TopTools_ListOfShape(), TopTools_ListOfShape()
            for o in objs:
                A.Append(o.wrapped)
            for t in tl:
                T.Append(t.wrapped)
            sp = BRepAlgoAPI_Splitter(); sp.SetArguments(A); sp.SetTools(T); sp.SetRunParallel(True)
            if fuzzy:
                sp.SetFuzzyValue(fuzzy)
            sp.Build()
            if not sp.IsDone() or sp.Shape().IsNull():
                log("the split by %s failed%s" % (what, " (fuzzy %g)" % fuzzy if fuzzy else "")); continue
            fr = [Solid(x.wrapped) for x in Compound(sp.Shape()).solids()]
            tot = sum(f.volume for f in fr)
            if abs(tot - want) < 1e-4 * want:
                return fr
            log("the split by %s lost steel (%.2f %%)%s" % (what, 100 * (1 - tot / want), " with fuzzy %g" % fuzzy if fuzzy else ""))
        raise RuntimeError("can't be tooled as exported: the tool box could not be split by " + what)
    # in two steps: the kernel fails to split by the part and the cavity region together (they share faces), but does each
    frags = split([B], tools[len(part.solids()):], "the tool pieces")
    frags = split(frags, list(part.solids()), "the part")
    # arc cores' ring sectors last, one at a time: the kernel fails on several overlapping ones at once; one that fails is left out
    ok = []
    for p, x in arcs:
        try:
            frags = split(frags, [x], p["name"]); ok.append((p, x))
        except RuntimeError:
            log("  %s left out: the steel could not be split by its sector" % p["name"])
    arcs[:] = ok
    log("  split into %d fragments" % len(frags))
    progress("Sorting the steel", p0 + 0.6 * (p1 - p0))

    def inner_point(f):
        """a point inside fragment f: just inside its largest faces, checked against f itself"""
        cl = BRepClass3d_SolidClassifier(f.wrapped)
        for fc in sorted(f.faces(), key=lambda x: -x.area)[:6]:
            try:
                c = fc.center(); n = fc.normal_at(c)
            except Exception:
                continue
            for eps in (0.05, 0.01, 2e-3, 4e-4):
                for sgn in (-1, 1):
                    q = gp_Pnt(c.X + sgn * eps * n.X, c.Y + sgn * eps * n.Y, c.Z + sgn * eps * n.Z)
                    cl.Perform(q, 1e-6)
                    if cl.State() == TopAbs_IN:
                        return q
        bb = f.bounding_box(); c = bb.center(); return gp_Pnt(c.X, c.Y, c.Z)
    class Inside:
        """is a point inside one tool solid (a box test first)"""
        def __init__(self, x):
            self.cl = BRepClass3d_SolidClassifier(x.wrapped); bb = x.bounding_box()
            self.lo, self.hi = np.array(tuple(bb.min)) - 1e-3, np.array(tuple(bb.max)) + 1e-3
        def __call__(self, q, qa):
            if np.any(qa < self.lo) or np.any(qa > self.hi):
                return False
            self.cl.Perform(q, 1e-6); return self.cl.State() == TopAbs_IN
    in_part = [Inside(x) for x in part.solids()]
    in_cav = [Inside(x) for x in ([] if empty(cav_region) else cav_region.solids())]
    in_wedge = [Inside(w) for _, w, _ in slides]
    in_pins = [[Inside(x) for x in bx] for _, _, bx in slides]
    in_lift = [Inside(x) for _, x in lifters]
    in_arc = [Inside(x) for _, x in arcs]
    arc_hits = [[0.0, 0.0] for _ in arcs]   # per arc core: steel (weighted by its corner points) that meets the part as it swings, all
    def swings_free(f, q, k):
        """fragment f's steel can swing round arc core k's pivot by its angle without passing through the part"""
        p = arcs[k][0]; a = np.array(p["axis"], float); c = np.array(p["pivot"], float); qa = np.array([q.X(), q.Y(), q.Z()])
        # its corners, pulled 15 % in towards a point inside it round the pivot (radius, height and angle), not along a straight
        # line: on a curved pin (a bent bore's) a straight line from its end to its middle leaves the bore
        V = np.array([tuple(v) for v in f.vertices()[:40]]).reshape(-1, 3)
        e1 = qa - c; e1 -= (e1 @ a) * a; e1 /= max(np.linalg.norm(e1), 1e-9); e2 = np.cross(a, e1)
        cyl = lambda X: (np.linalg.norm((X - c) - np.outer((X - c) @ a, a), axis=1), (X - c) @ a, np.arctan2((X - c) @ e2, (X - c) @ e1))
        rq, hq, _ = cyl(qa[None]); rv, hv, fv = cyl(V)
        r, h, ph = rq + 0.85 * (rv - rq), hq + 0.85 * (hv - hq), 0.85 * fv
        V = c + np.outer(h, a) + (r * np.cos(ph))[:, None] * e1 + (r * np.sin(ph))[:, None] * e2
        P = np.vstack([qa[None], V]); bad = np.zeros(len(P), bool)
        for th in np.radians(np.arange(3, p["angle"] + 3, 3)):
            for j, x in enumerate(rotate(P, a, c, p["sense"] * th)):
                if not bad[j] and any(t(gp_Pnt(*x), x) for t in in_part):
                    bad[j] = True
        if bad[0]:
            return False
        arc_hits[k][0] += f.volume * bad.mean(); arc_hits[k][1] += f.volume
        return True
    NS, NL = len(slides), len(lifters)
    owner = []   # per fragment: None (part), "cav", "core", ("s", i), ("l", j)
    for f in frags:
        q = inner_point(f); qa = np.array([q.X(), q.Y(), q.Z()])
        if any(t(q, qa) for t in in_part):
            owner.append(None); continue
        cv = any(t(q, qa) for t in in_cav)
        o = None if cv else next((("a", k) for k in range(len(arcs)) if in_arc[k](q, qa) and swings_free(f, q, k)), None)
        o = o or next((("s", i) for i in range(NS) if any(t(q, qa) for t in in_pins[i]) or cv and in_wedge[i](q, qa)), None)
        if o is None and not cv:
            o = next((("l", j) for j in range(NL) if in_lift[j](q, qa)), None)
        owner.append(o or ("cav" if cv else "core"))
    # a slide's fragments that do not reach the outside (a void inside the part, a blind hole) are not the slide's: a big one is
    # cavity steel as before; a small one is steel in a blind hole opening to the inside of a wall, which neither the cavity nor the
    # slide can pull: it becomes a lifter moving inwards, with the core steel in the same hole
    def groups(ix):
        """connected groups of fragments (sharing a face)"""
        by = {}
        for k in ix:
            for fc in frags[k].faces():
                by.setdefault(fc, []).append(k)
        par = {k: k for k in ix}
        def root(k):
            while par[k] != k:
                par[k] = par[par[k]]; k = par[k]
            return k
        for ks in by.values():
            for k in ks[1:]:
                par[root(k)] = root(ks[0])
        out = {}
        for k in ix:
            out.setdefault(root(k), []).append(k)
        return list(out.values())
    def bbox(ks):
        lo = np.min([np.array(tuple(frags[k].bounding_box().min)) for k in ks], 0)
        hi = np.max([np.array(tuple(frags[k].bounding_box().max)) for k in ks], 0)
        return lo, hi
    extra = []   # (fragment indices, dir) of the small inward lifters
    for i, (p, w, bx) in enumerate(slides):
        d = np.array(p["dir"], float)
        reach = float(bhi @ np.maximum(d, 0) - blo @ np.maximum(-d, 0))
        mine = [k for k, o in enumerate(owner) if o == ("s", i)]
        for g in groups(mine):
            lo, hi = bbox(g)
            if float(hi @ np.maximum(d, 0) - lo @ np.maximum(-d, 0)) > reach - 0.1:
                continue
            q = [inner_point(frags[k]) for k in g]
            if any(any(t(x, np.array([x.X(), x.Y(), x.Z()])) for t in in_pins[i]) for x in q):
                continue   # a slide's own pin
            v = sum(frags[k].volume for k in g)
            if v >= 1000.0:
                for k in g:
                    owner[k] = "cav"
                continue
            lo2, hi2 = lo - 2.0, hi + 2.0
            core_near = [k for k, o in enumerate(owner) if o == "core" and np.all(bbox([k])[0] >= lo2) and np.all(bbox([k])[1] <= hi2)]
            for k in g + core_near:
                owner[k] = ("x", len(extra))
            extra.append((g + core_near, (-d).tolist()))
    if extra:
        log("%d blind holes on the inside of the walls made into small lifters" % len(extra))
    def pick(o):
        return [frags[k] for k, x in enumerate(owner) if x == o]
    pieces_out = [{"kind": "cavity", "name": "Cavity", "dir": C["cav"].tolist(), "frags": pick("cav")},
                  {"kind": "core", "name": "Core", "dir": C["core"].tolist(), "frags": pick("core")}]
    for i, (p, w, bx) in enumerate(slides):
        pieces_out.append({"kind": "slider", "name": p["name"], "dir": p["dir"], "frags": pick(("s", i)), "optional": p.get("optional", False)})
    for j, (p, x) in enumerate(lifters):
        pieces_out.append({"kind": "lifter", "name": p["name"], "dir": p["dir"], "frags": pick(("l", j))})
    for k, (p, x) in enumerate(arcs):
        hit = 100 * arc_hits[k][0] / arc_hits[k][1] if arc_hits[k][1] else 0.0
        if hit > 2:
            log("  %s: about %.0f %% of its steel meets the part as it swings (corners where it is trapped): the part needs a change there"
                % (p["name"], hit))
        pieces_out.append({"kind": "arc", "name": p["name"], "dir": p["dir"], "frags": pick(("a", k)), "clash_pct": round(hit),
                           "axis": p["axis"], "pivot": p["pivot"], "sense": p["sense"], "angle": p["angle"]})
    for n, (ks, dd) in enumerate(extra):
        pieces_out.append({"kind": "lifter", "name": "Lifter %d" % (NL + n + 1), "dir": dd, "frags": pick(("x", n))})

    def mesh(shape, tol=0.12):
        V, T = [], []
        for f in shape.faces():
            try:
                v, t = f.tessellate(tol, 0.4)
            except Exception:
                continue
            T.append(np.array(t, int) + sum(len(x) for x in V)); V.append(np.array([[p.X, p.Y, p.Z] for p in v]))
        return (np.vstack(V), np.vstack(T)) if V else (None, None)

    progress("Meshing blocks", p0 + 0.85 * (p1 - p0))
    blocks = []; raw_vol = []
    for p in pieces_out:
        vol = sum(f.volume for f in p["frags"])
        if vol < 1:
            continue
        seen = {}
        for f in p["frags"]:
            for fc in f.faces():
                seen[fc] = seen.get(fc, 0) + 1
        V, T = mesh(Compound(children=[fc for fc, k in seen.items() if k == 1]))
        if V is None:
            continue
        raw_vol.append(vol)
        blocks.append({"kind": p["kind"], "name": p["name"], "dir": p["dir"], "vol_cm3": round(vol / 1000, 1),
                       **({k: p[k] for k in ("axis", "pivot", "sense", "angle", "clash_pct")} if p["kind"] == "arc" else {}),
                       **({"optional": True} if p.get("optional") else {}), "V": V.round(2).ravel().tolist(), "T": T.ravel().tolist()})
    faces = []
    for p in pcs:
        tri = np.concatenate([b.tri_of[i] for i in p["faces"]])
        faces.append({"kind": p["kind"], "name": p["name"], "n": len(p["faces"]), "area": round(float(C["area"][p["faces"]].sum()), 1),
                      "tris": b.V[b.T[tri]].round(2).ravel().tolist()})
    # the pieces must fill the box round the part: a boolean that failed quietly shows up here
    steel = (float(np.prod(sz)) - part.volume) / 1000
    off = 100 * (sum(raw_vol) / 1000 - steel) / steel        # unrounded: on a small part the 0.1 cm3 rounding alone was over 1 %
    if abs(off) > 2:
        log("WARNING tool blocks do not add up: %.1f %% off the steel round the part (%.1f cm3)" % (off, steel))
    return {"partingZ": zp, "blocks": blocks, "faces": faces, "steel_cm3": round(steel, 1), "unaccounted_pct": round(off, 1)}


if __name__ == "__main__" and len(sys.argv) == 4 and sys.argv[1] == "--worker":
    # engine.py runs each part's blocks here, in a fresh process it can stop after a time limit
    import pickle
    import os
    lite, C, pcs, shape, p0, p1, sides = pickle.load(open(sys.argv[2], "rb"))
    try:
        R = tool_blocks(lite, C, pcs, shape, p0, p1, sides=sides)
    except Exception as e:
        open(os.path.join(os.path.dirname(sys.argv[3]), "error.txt"), "w").write("%s: %s" % (type(e).__name__, e)); raise
    pickle.dump(R, open(sys.argv[3], "wb"))
elif __name__ == "__main__":
    step, want, out_path = sys.argv[1:4]   # optional 4th: x,y,z near the wanted instance
    progress("Reading the design", 0.05)
    L = leaves(step)
    import re
    norm = lambda x: re.sub(r"[^A-Za-z0-9]+", "_", x or "").strip("_").lower()
    at = np.array([float(v) for v in sys.argv[4].split(",")]) if len(sys.argv) > 4 and sys.argv[4] else None
    hit = [x for x in L if x[0] == want] or [x for x in L if norm(x[1]) == norm(want)] or [x for x in L if norm(x[0]).endswith(norm(want))]
    if not hit:
        raise SystemExit("body not found in the export: " + want)
    if at is not None and len(hit) > 1:
        def cen(x):
            bb = x[2].bounding_box(); return (np.array(tuple(bb.min)) + np.array(tuple(bb.max))) / 2
        hit.sort(key=lambda x: np.linalg.norm(cen(x) - at))
    path, lab, shape = hit[0]
    progress("Meshing", 0.15)
    allb = [Body(i, p, l, s, 0.15) for i, (p, l, s) in enumerate(L)]
    b = next(x for x in allb if x.path == path)
    b2 = Body(b.idx, path, lab, shape, 0.08)
    progress("Finding the outside", 0.3)
    OUT = Outside([x for x in allb if x.mesh is not None])
    mark_skin(b2, OUT); b = b2
    progress("Sorting faces by tool piece", 0.45)
    from engine import tooling_note
    why = tooling_note(b, None)
    if why and "separate solids" in why:
        raise SystemExit(lab + " " + why)
    pull, bt, C = choose_pull(b)
    pcs, adj = pieces(bt, C)
    R = tool_blocks(bt, C, pcs, bt.shape)
    Rm = getattr(bt, "pull_R", np.eye(3))
    if pull != "Z":
        # tooled turned to open along Z: blocks and faces turned back to the design
        from engine import turn_blocks_back
        from tooling_lib import unturn
        R["blocks"] = turn_blocks_back(R["blocks"], Rm)
        for f, w in zip(R["faces"], world_pieces(pcs, Rm)):
            f["name"] = w["name"]; f["tris"] = unturn(Rm, np.array(f["tris"], float).reshape(-1, 3)).round(2).ravel().tolist()
    json.dump({"path": path, "label": lab, "pull": pull, **R}, open(out_path, "w"))
    progress("Done", 1.0)
    log("wrote", out_path, [(x["name"], x["vol_cm3"]) for x in R["blocks"]])
