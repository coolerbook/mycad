"""Tool view of one body: solid steel blocks (cavity, core, side slides, lifters) round it, and its faces by tool piece.
    cadpy blocks.py DESIGN.step BODY_PATH OUT.json
BODY_PATH = the leaf path from analyze.py (or a body name; the first leaf whose label matches).
Core = steel below the part's down-facing faces (each swept down to the box floor) and below the parting plane; cavity = the rest
of the box above the parting plane. A slide takes the quarter of the box facing its side (slides meet on the 45-degree lines) over
the height of the faces it forms, plus the pins that fill the holes it forms. No draft, cooling, ejectors or runners."""
import json, sys
import numpy as np
from build123d import Box, Pos, Polygon, extrude, Compound, Vector
from tooling_lib import leaves, Body, Outside, mark_skin, classify, pieces, SIDES, log, progress

def empty(x):
    try:
        return x is None or not x.solids()
    except Exception:
        return True
def sub(a, c):
    return a if empty(a) or empty(c) else a - c
def add(a, c):
    return c if empty(a) else a if empty(c) else a + c

def tool_blocks(b, C, pcs, shape, p0=0.55, p1=0.95):
    """solid tool blocks and faces by tool piece for one classified body. Returns {partingZ, blocks, faces}."""
    part = shape.solids()[0] if len(shape.solids()) == 1 else Compound(children=list(shape.solids()))
    cav_up = C["cav"][2] > 0
    cf = pcs[0]["faces"] if pcs[0]["kind"] == "cavity" else []
    zs = np.concatenate([b.V[b.T[b.tri_of[i]]].reshape(-1, 3)[:, 2] for i in cf]) if cf else np.array([b.lo[2], b.hi[2]])
    zp = float(zs.min() if cav_up else zs.max())
    M = max(6.0, 0.12 * float(np.max(b.hi - b.lo)))
    blo, bhi = b.lo - M, b.hi + M; c = (blo + bhi) / 2; sz = bhi - blo
    B = Pos(*c) * Box(*sz)
    def zbox(z0, z1):
        return Pos(c[0], c[1], (z0 + z1) / 2) * Box(sz[0] + 1, sz[1] + 1, max(z1 - z0, 0.01))
    progress("Cavity and core blocks", p0)
    cav_region = zbox(zp, bhi[2]) if cav_up else zbox(blo[2], zp)
    dz = -1 if cav_up else 1
    for i, f in enumerate(b.faces):
        if C["nrm"][i][2] * dz > 0.3 and C["area"][i] > 0.5:
            try:
                z_end = blo[2] if cav_up else bhi[2]
                pr = extrude(f, amount=abs(f.center().Z - z_end) + 1, dir=(0, 0, dz))
                cav_region = sub(cav_region, pr)
            except Exception as e:
                log("prism skipped", i, e)
    cav_region = sub(cav_region, part)
    core = sub(sub(B, cav_region), part)
    pieces_out = []
    taken = None
    progress("Slides and lifters", p0 + 0.5 * (p1 - p0))
    for p in pcs:
        if p["kind"] != "slider":
            continue
        d = np.array(p["dir"], float); dx, dy = d[0], d[1]
        fz = np.concatenate([b.V[b.T[b.tri_of[i]]].reshape(-1, 3) for i in p["faces"]])
        z0, z1 = fz[:, 2].min(), fz[:, 2].max()
        # the slide takes the whole wall facing its side: widen to the skin faces facing it
        for i in range(len(b.faces)):
            if b.skin[i] and np.dot(C["nrm"][i], d) > 0.9:
                fv = b.V[b.T[b.tri_of[i]]].reshape(-1, 3); z0 = min(z0, fv[:, 2].min()); z1 = max(z1, fv[:, 2].max())
        if cav_up:
            z0 = min(z0, zp)
        else:
            z1 = max(z1, zp)
        R = float(max(sz[0], sz[1])); ex, ey = -dy, dx
        poly = [(c[0], c[1]), (c[0] + dx * R + ex * R, c[1] + dy * R + ey * R), (c[0] + dx * R - ex * R, c[1] + dy * R - ey * R)]
        wedge = Pos(0, 0, z0) * extrude(Polygon(*poly, align=None), amount=max(z1 - z0, 0.1), dir=(0, 0, 1))
        sl = None if empty(cav_region) else wedge & cav_region
        a, e = fz.min(0) - 0.05, fz.max(0) + 0.05
        pins = None if empty(core) else (Pos(*((a + e) / 2)) * Box(*np.maximum(e - a, 0.2))) & core
        sl = add(sl, pins); core = sub(core, pins)
        sl = sub(sl, taken); taken = add(taken, sl)
        pieces_out.append({"kind": "slider", "name": p["name"], "dir": p["dir"], "shape": sl})
    for p in pcs:
        if p["kind"] != "lifter" or C["area"][p["faces"]].sum() < 3:
            continue
        fz = np.concatenate([b.V[b.T[b.tri_of[i]]].reshape(-1, 3) for i in p["faces"]])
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
                       "V": V.round(2).ravel().tolist(), "T": T.ravel().tolist()})
    faces = []
    for p in pcs:
        tri = np.concatenate([b.tri_of[i] for i in p["faces"]])
        faces.append({"kind": p["kind"], "name": p["name"], "n": len(p["faces"]), "area": round(float(C["area"][p["faces"]].sum()), 1),
                      "tris": b.V[b.T[tri]].round(2).ravel().tolist()})
    return {"partingZ": zp, "blocks": blocks, "faces": faces}


if __name__ == "__main__" and len(sys.argv) == 4 and sys.argv[1] == "--worker":
    # engine.py runs each part's blocks here, in a fresh process it can stop after a time limit
    import pickle
    lite, C, pcs, shape, p0, p1 = pickle.load(open(sys.argv[2], "rb"))
    pickle.dump(tool_blocks(lite, C, pcs, shape, p0, p1), open(sys.argv[3], "wb"))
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
