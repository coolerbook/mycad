"""Tool view of one body: solid steel blocks (cavity, core, side slides, lifters) round it, and its faces by tool piece.
    cadpy blocks.py DESIGN.step BODY_PATH OUT.json
BODY_PATH = the leaf path from analyze.py (or a body name; the first leaf whose label matches).
Core = steel below the part's down-facing faces (each swept down to the box floor) and below the parting plane; cavity = the rest
of the box above the parting plane. A slide takes the quarter of the box facing its side (slides meet on the 45-degree lines) over
the height of the faces it forms, from the outside in to the wall and through the holes it forms, on its own side of the part only.
The pieces are checked to add up to the steel round the part (unaccounted_pct). No draft, cooling, ejectors or runners."""
import json, sys
import numpy as np
from build123d import Box, Pos, Polygon, extrude, Compound, Face, GeomType
from build123d.topology.shape_core import SkipClean
from tooling_lib import leaves, Body, Outside, mark_skin, classify, pieces, parting_z, slide_envelope, listed_slides, wall_frame, log, progress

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
    """a - c. The kernel sometimes fails here, or quietly returns an invalid solid or one with more steel (V21 caps: walls and ledges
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
def add(a, c):
    """a + c; a fuse that loses steel (it once kept 4.8 of a 134 cm3 slide) is tried with the other face-merge setting, then the
    two are kept side by side"""
    if empty(a) or empty(c):
        return c if empty(a) else a
    from build123d.topology.shape_core import SkipClean
    need = max(a.volume, c.volume) - 1e-3
    was = SkipClean.clean
    try:
        for merge in (was, not was):
            SkipClean.clean = merge
            try:
                r = a + c
                if not empty(r) and r.volume >= need:
                    return r
            except Exception:
                pass
    finally:
        SkipClean.clean = was
    return Compound(children=list(a.solids()) + list(c.solids()))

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
    # the ceiling cuts run without build123d's face merging after each cut: on the V21 caps that merge left the region invalid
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
    def sound(fn):
        """fn() without, then with build123d's face merge: the first valid result (an invalid solid splits into slivers later)"""
        last = None
        for merge in (False, True):
            SkipClean.clean = merge
            try:
                r = fn()
                if empty(r) or r.is_valid:
                    return r
                last = r
            except Exception as e:
                last = last or e
            finally:
                SkipClean.clean = True
        if isinstance(last, Exception):
            raise last
        log("WARNING a block came out invalid after both tries"); return last
    core = sound(lambda: sub(sub(B, cav_region), part))   # this order: taking the part off the region first makes the kernel fail on a grille
    cav_region = sound(lambda: sub(cav_region, part))
    pieces_out = []
    taken = []   # the slide and lifter blocks made so far
    # the cavity loses its slides by their plain wedges and pin boxes: cutting the cavity by the slides themselves (curved, many
    # pieces) failed without a sign on a grille cap and left a whole slide inside the cavity
    cutters, back = [], []
    def sub_each(x, L):
        """x minus every block in L: all at once (the blocks fused), else one by one; a block that cannot be taken off at all is
        left in with a warning, and the add-up check shows the overlap"""
        if empty(x) or not L:
            return x
        u = L[0]
        for y in L[1:]:
            u = add(u, y)
        try:
            r = sub(x, u, keep=False, bounded=True)
            least = x.volume - sum(y.volume for y in L) - 1e-3   # a cut that took more than all the blocks failed quietly
            if empty(r) and least <= 0 or not empty(r) and r.volume >= least:
                return r
        except Exception:
            pass
        for y in L:
            try:
                x = sub(x, y, bounded=True)
            except Exception as e:
                log("WARNING a block could not be taken off another:", e)
        return x
    progress("Slides and lifters", p0 + 0.5 * (p1 - p0))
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
        wedge = Pos(0, 0, z0) * extrude(Polygon(*poly, align=None), amount=max(z1 - z0, 0.1), dir=(0, 0, 1))
        sl = None if empty(cav_region) else wedge & cav_region
        # keep what reaches the outside: a void inside the part (a deep opening from above) is not this slide's
        reach = float(bhi @ np.maximum(d, 0) - blo @ np.maximum(-d, 0))
        keep = []
        for x in ([] if empty(sl) else sl.solids()):
            bb = x.bounding_box(); far = float(np.array(tuple(bb.max)) @ np.maximum(d, 0) - np.array(tuple(bb.min)) @ np.maximum(-d, 0))
            if far > reach - 0.1:
                keep.append(x)
            else:
                back.append((x, -d))
        sl = None if not keep else keep[0] if len(keep) == 1 else Compound(children=keep)
        # features deeper than the wall (a side hole in an inner boss): a pin of their own, from the feature out to the wall
        depth = [float((np.vstack([pts(i) for i in g]) @ d).min()) for g in near]
        wall = float(np.median(depth)) if depth else 0.0
        # all the pins of a slide are boxed together and the part taken off them once (a grille wall has hundreds); the core loses
        # their steel when the slides are taken off it at the end
        pins = None; pinbox = None
        for g, dep in zip(near, depth):
            if dep > wall - 1.0:
                continue
            q = np.vstack([pts(i) for i in g]); a, e = q.min(0) - 0.05, q.max(0) + 0.05
            pins = add(pins, Pos(*((a + e) / 2)) * Box(*np.maximum(e - a, 0.2)))
        pinbox = pins
        if not empty(pins):
            try:
                pins = sub(pins, part)
                sl = add(sl, pins)
            except Exception as e:
                log("pins of", p["name"], "left out:", e)
        sl = sub_each(sl, taken); taken += [] if empty(sl) else [sl]
        if not empty(sl):
            # the cutter is the wedge 0.1 mm wider each side: two neighbours' wedges share a 45-degree side, and cut one after the
            # other they left a sheet of cavity steel standing between the two slides (seen on a cap with four slides)
            w = 0.1; aw = lambda t, s: (at(t, s)[0] + s * ex * w, at(t, s)[1] + s * ey * w)
            wide = Pos(0, 0, z0) * extrude(Polygon(*[aw(t, s) for t, s in [(t0, 1), (t1, 1), (t1, -1)] + ([(t0, -1)] if len(poly) == 4 else [])],
                                                   align=None), amount=max(z1 - z0, 0.1), dir=(0, 0, 1))
            cutters += [wide] + ([] if empty(pinbox) else [pinbox])
        pieces_out.append({"kind": "slider", "name": p["name"], "dir": p["dir"], "shape": sl, "optional": p.get("optional", False)})
    for p in pcs:
        if p["kind"] != "lifter" or C["area"][p["faces"]].sum() < 3:
            continue
        fz = np.concatenate([pts(i) for i in p["faces"]])
        a, e = fz.min(0) - 1.5, fz.max(0) + 1.5
        lb = None if empty(core) else (Pos(*((a + e) / 2)) * Box(*np.maximum(e - a, 0.5))) & core
        lb = sub_each(lb, taken); taken += [] if empty(lb) else [lb]
        pieces_out.append({"kind": "lifter", "name": p["name"], "dir": p["dir"], "shape": lb})
    def vol(x):
        try:
            return 0.0 if empty(x) else x.volume
        except Exception:
            return 0.0
    # a small piece of a slide's wedge that does not reach the outside is steel in a blind hole that opens to the inside of the
    # wall: neither the cavity nor the slide can pull it. It becomes a lifter moving inwards, with the bit of core next to it
    # (left in the cavity it hung there as a loose bit); a big one stays in the cavity as before
    inner = [(x, dd) for x, dd in back if vol(x) < 1000.0]
    back = [x for x, dd in back if vol(x) >= 1000.0]
    cav = sub_each(cav_region, taken + [x for x, dd in inner])
    core = sub_each(core, taken)
    if inner and not empty(core):
        cs = list(core.solids()); n0 = len(taken)
        for x, dd in inner:
            # the bit of core in the same hole = a small core piece lying within the piece's box (the kernel's distance came out 0
            # for far pieces of an invalid core, and a box overlap also caught long thin core pieces)
            bx = x.bounding_box(); lo, hi = np.array(tuple(bx.min)) - 2.0, np.array(tuple(bx.max)) + 2.0
            def touches(c):
                cb = c.bounding_box()
                return bool(np.all(np.array(tuple(cb.min)) >= lo) and np.all(np.array(tuple(cb.max)) <= hi))
            near = [c for c in cs if c.volume < 1000.0 and touches(c)]
            cs = [c for c in cs if not any(c is y for y in near)]
            lb = x
            for c in near:
                lb = add(lb, c)
            taken.append(lb)
            pieces_out.append({"kind": "lifter", "name": "Lifter %d" % (sum(q["kind"] == "lifter" for q in pieces_out) + 1),
                               "dir": [float(v) for v in dd], "shape": lb})
        core = cs[0] if len(cs) == 1 else Compound(children=cs)
        log("%d blind holes on the inside of the walls made into small lifters" % (len(taken) - n0))
    steel_mm3 = float(np.prod(sz)) - part.volume
    off = lambda c: abs(vol(c) + vol(core) + sum(vol(y) for y in taken) - steel_mm3) / steel_mm3
    if taken and off(cav) > 0.02:
        # cutting the cavity by the slides themselves (curved, many pieces) can fail without a sign: a grille cap kept a whole
        # slide inside its cavity. Then the cavity is cut by the slides' plain wedges and pin boxes instead, if that adds up better
        alt = sub_each(cav_region, cutters)
        for x in back:
            alt = add(alt, x)
        if off(alt) < off(cav):
            log("the cavity was cut by the slide wedges (%.1f %% off, against %.1f %%)" % (100 * off(alt), 100 * off(cav))); cav = alt
    pieces_out = [{"kind": "cavity", "name": "Cavity", "dir": C["cav"].tolist(), "shape": cav},
                  {"kind": "core", "name": "Core", "dir": C["core"].tolist(), "shape": core}] + pieces_out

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
    blocks = []
    for p in pieces_out:
        try:
            vol = 0 if empty(p["shape"]) else p["shape"].volume
        except Exception:
            vol = 0
        if vol < 1:
            continue
        V, T = mesh(p["shape"])
        if V is None:
            continue
        blocks.append({"kind": p["kind"], "name": p["name"], "dir": p["dir"], "vol_cm3": round(vol / 1000, 1),
                       **({"optional": True} if p.get("optional") else {}), "V": V.round(2).ravel().tolist(), "T": T.ravel().tolist()})
    faces = []
    for p in pcs:
        tri = np.concatenate([b.tri_of[i] for i in p["faces"]])
        faces.append({"kind": p["kind"], "name": p["name"], "n": len(p["faces"]), "area": round(float(C["area"][p["faces"]].sum()), 1),
                      "tris": b.V[b.T[tri]].round(2).ravel().tolist()})
    # the pieces must fill the box round the part: a boolean that failed quietly shows up here
    steel = (float(np.prod(sz)) - part.volume) / 1000
    off = 100 * (sum(x["vol_cm3"] for x in blocks) - steel) / steel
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
    C = classify(b)
    pcs, adj = pieces(b, C)
    R = tool_blocks(b, C, pcs, shape)
    json.dump({"path": path, "label": lab, **R}, open(out_path, "w"))
    progress("Done", 1.0)
    log("wrote", out_path, [(x["name"], x["vol_cm3"]) for x in R["blocks"]])
