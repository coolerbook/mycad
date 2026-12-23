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
from tooling_lib import leaves, Body, Outside, mark_skin, classify, pieces, parting_z, slide_envelope, listed_slides, wall_frame, log, progress

def empty(x):
    try:
        return x is None or not x.solids()
    except Exception:
        return True
def sub(a, c):
    return a if empty(a) or empty(c) else a - c
def add(a, c):
    return c if empty(a) else a if empty(c) else a + c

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
    for i, f in enumerate(b.faces):
        if C["nrm"][i][2] * dz > 0.3 and C["area"][i] > 0.5 and C["cls"][i] != "slider":
            try:
                z_end = blo[2] if cav_up else bhi[2]
                far = float(np.abs(pts(i)[:, 2] - z_end).max())
                g = ceiling(f)
                if g is not f:
                    g = Pos(0, 0, -0.02 * dz) * g   # start just inside the wall: flush faces left a zero-thickness sheet in the cavity
                cav_region = sub(cav_region, extrude(g, amount=far + 1.02, dir=(0, 0, dz)))
            except Exception as e:
                log("prism skipped", i, e)
    core = sub(sub(B, cav_region), part)       # this order: taking the part off the region first makes the kernel fail on a grille
    cav_region = sub(cav_region, part)
    pieces_out = []
    taken = None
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
        sl = None if not keep else keep[0] if len(keep) == 1 else Compound(children=keep)
        # features deeper than the wall (a side hole in an inner boss): a pin of their own, from the feature out to the wall
        depth = [float((np.vstack([pts(i) for i in g]) @ d).min()) for g in near]
        wall = float(np.median(depth)) if depth else 0.0
        for g, dep in zip(near, depth):
            if dep > wall - 1.0:
                continue
            q = np.vstack([pts(i) for i in g]); a, e = q.min(0) - 0.05, q.max(0) + 0.05
            pin = sub(Pos(*((a + e) / 2)) * Box(*np.maximum(e - a, 0.2)), part)
            sl = add(sl, pin); core = sub(core, pin)
        sl = sub(sl, taken); taken = add(taken, sl)
        pieces_out.append({"kind": "slider", "name": p["name"], "dir": p["dir"], "shape": sl, "optional": p.get("optional", False)})
    for p in pcs:
        if p["kind"] != "lifter" or C["area"][p["faces"]].sum() < 3:
            continue
        fz = np.concatenate([pts(i) for i in p["faces"]])
        a, e = fz.min(0) - 1.5, fz.max(0) + 1.5
        lb = None if empty(core) else (Pos(*((a + e) / 2)) * Box(*np.maximum(e - a, 0.5))) & core
        lb = sub(lb, taken); taken = add(taken, lb)
        pieces_out.append({"kind": "lifter", "name": p["name"], "dir": p["dir"], "shape": lb})
    cav = sub(cav_region, taken)
    core = sub(core, taken)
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
    lite, C, pcs, shape, p0, p1, sides = pickle.load(open(sys.argv[2], "rb"))
    pickle.dump(tool_blocks(lite, C, pcs, shape, p0, p1, sides=sides), open(sys.argv[3], "wb"))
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
