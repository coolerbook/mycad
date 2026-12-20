"""Split lines and mould tool lines for a whole design (MyCAD "Split and tool lines" layer).
    cadpy analyze.py DESIGN.step OUT.json
Split line = an outside edge of one body that touches another body (within 0.6 mm). Each point is judged by the outside faces on
both sides: a corner (normals differ) or a tangent edge (same normal, curvature jumps) is fine; the same surface carried across is
"across a face". Tool lines per body with an outside skin: where the faces a side slide forms meet the cavity (slides meet halfway
round a curved corner between two slides), and the main parting line where the cavity meets the core on the outside."""
import json, sys
import numpy as np
from scipy.spatial import cKDTree
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
from OCP.BRepLProp import BRepLProp_SLProps
from OCP.BRep import BRep_Tool
from OCP.gp import gp_Pnt
from build123d import Vector
from tooling_lib import leaves, Body, Outside, mark_skin, classify, pieces, SIDES, log, progress

step, out_path = sys.argv[1:3]
progress("Reading the design", 0.02)
L = leaves(step)
bodies = []
for i, (path, lab, shape) in enumerate(L):
    try:
        bodies.append(Body(len(bodies), path, lab, shape, 0.08))
    except Exception as e:
        log("skip", path, e)
    if i % 10 == 0:
        progress("Meshing bodies", 0.02 + 0.2 * i / max(1, len(L)))
bodies = [b for b in bodies if b.mesh is not None]
log(len(bodies), "bodies")
progress("Finding the outside", 0.25)
OUT = Outside(bodies)
for b in bodies:
    mark_skin(b, OUT)

# all body surfaces as points with (body, face) for the "touches another body" test
pts, own, ofc = [], [], []
for b in bodies:
    pts.append(b.V); own.append(np.full(len(b.V), b.idx))
    fv = np.zeros(len(b.V), int); fv[b.T.ravel()] = np.repeat(b.FID, 3); ofc.append(fv)
P = np.vstack(pts); OWN = np.concatenate(own); OFC = np.concatenate(ofc)
KD = cKDTree(P)

def curv(face, p):
    """normal (oriented) and sorted |principal curvatures| of a face at the point nearest p"""
    srf = BRep_Tool.Surface_s(face.wrapped)
    pr = GeomAPI_ProjectPointOnSurf(gp_Pnt(*p), srf)
    if pr.NbPoints() == 0:
        return None
    u, v = pr.LowerDistanceParameters()
    ad = BRepAdaptor_Surface(face.wrapped)
    pp = BRepLProp_SLProps(ad, u, v, 2, 1e-6)
    k = sorted([abs(pp.MinCurvature()), abs(pp.MaxCurvature())]) if pp.IsCurvatureDefined() else [0, 0]
    n = face.normal_at(Vector(*p)); return np.array([n.X, n.Y, n.Z]), k

segs = {"split_ok": [], "split_off": [], "tool_parting": [], "tool_slide": []}
stats = {"split_ok": 0.0, "split_off": 0.0}
progress("Split lines", 0.35)
for bi, b in enumerate(bodies):
    if not b.skin.any():
        continue
    for e, fidx in b.edge_faces():
        sk = sorted([i for i in fidx if b.skin[i]], key=lambda i: -b.ext_frac[i])
        if not sk or e.length < 0.3:
            continue
        n = max(2, int(e.length / 0.6) + 1)
        q = np.array([tuple(e.position_at(t / (n - 1))) for t in range(n)])
        if OUT.test(q).mean() < 0.5:
            continue
        near = KD.query_ball_point(q, 0.7)
        other = []
        for j, nb in enumerate(near):
            o = [k for k in nb if OWN[k] != b.idx]
            # prefer the other body's outside faces (its joint face is no use for the tangent test)
            os_ = [k for k in o if bodies[OWN[k]].ext_frac[OFC[k]] > 0.6] or o
            other.append(min(os_, key=lambda k: np.linalg.norm(P[k] - q[j])) if o else None)
        if sum(x is not None for x in other) < 0.6 * n:
            continue
        good = []
        for j in range(n):
            k = other[j]
            if k is None:
                good.append(True); continue
            ob = bodies[OWN[k]]; of = OFC[k]
            if not ob.skin[of]:
                # the other body's face here is a joint face: look at its skin faces close by
                good.append(True); continue
            a = curv(b.faces[sk[0]], q[j]); c = curv(ob.faces[of], q[j])
            if a is None or c is None:
                good.append(True); continue
            ang = np.degrees(np.arccos(np.clip(abs(np.dot(a[0], c[0])), -1, 1)))
            dk = max(abs(a[1][0] - c[1][0]), abs(a[1][1] - c[1][1]))
            same = ang < 8 and dk < 0.02 + 0.15 * max(a[1][1], c[1][1])
            good.append(not same)
        for j in range(n - 1):
            k = "split_ok" if (good[j] and good[j + 1]) else "split_off"
            segs[k].append(np.concatenate([q[j], q[j + 1]])); stats[k] += float(np.linalg.norm(q[j + 1] - q[j]))
    if bi % 10 == 0:
        progress("Split lines", 0.35 + 0.25 * bi / len(bodies))

# tool lines on bodies with a real outside skin
progress("Tooling", 0.6)
tool = []
# moulded shells: bodies with a large outside skin (small trims, screws and buttons are left out)
cand = [b for b in bodies if sum(b.mesh.area_faces[b.tri_of[i]].sum() for i in range(len(b.faces)) if b.skin[i]) > 1500]
for ci, b in enumerate(cand):
    try:
        C = classify(b)
    except Exception as e:
        log("classify failed", b.path, e); continue
    pcs, adj = pieces(b, C)
    sl_sides = {p["side"] for p in pcs if p["kind"] == "slider"}
    nrm = C["nrm"]; nf = len(b.faces)
    # which tool piece forms each skin face: a slide takes the faces it forms and the outside wall facing its side
    owner = {}
    for i in range(nf):
        if not b.skin[i]:
            continue
        if C["cls"][i] == "slider":
            owner[i] = C["dirs"][i]
        elif C["cls"][i] == "core":
            owner[i] = "core"
        else:
            owner[i] = "cavity"
            for k in sl_sides:
                if np.dot(nrm[i], SIDES[k]) > 0.9:
                    owner[i] = k
    # curved skin faces between two slides are split halfway (slides meet mid-round)
    mid = []
    for i in range(nf):
        if not b.skin[i] or owner.get(i) not in ("cavity",):
            continue
        ns = {owner[j] for j in adj.get(i, ()) if owner.get(j) in sl_sides}
        if len(ns) >= 2:
            s1, s2 = sorted(ns)[:2]
            d1, d2 = np.array(SIDES[s1], float), np.array(SIDES[s2], float)
            m = b.tri_of[i]; T = b.T[m]
            vn = np.zeros((len(b.V), 3)); vn[b.T[m].ravel()] = np.repeat(b.mesh.face_normals[m], 3, axis=0)
            f = vn @ d1 - vn @ d2
            for t in T:
                fv = f[t]; pv = b.V[t]; cr = []
                for a, c in ((0, 1), (1, 2), (2, 0)):
                    if (fv[a] > 0) != (fv[c] > 0):
                        s = fv[a] / (fv[a] - fv[c]); cr.append(pv[a] + s * (pv[c] - pv[a]))
                if len(cr) == 2:
                    mid.append(np.concatenate(cr))
            owner[i] = "mid"
    for e, fidx in b.edge_faces():
        if len(fidx) != 2:
            continue
        a, c = fidx
        oa, oc = owner.get(a), owner.get(c)
        if oa is None or oc is None or oa == oc:
            continue
        if "mid" in (oa, oc):
            if (oc if oa == "mid" else oa) != "cavity":
                continue          # a slide runs on into the split corner face: its line is the mid line
        # outlines of the holes a slide forms inside its own wall are not tool lines
        if (C["cls"][a] == "slider" and owner.get(c) == C["dirs"][a]) or (C["cls"][c] == "slider" and owner.get(a) == C["dirs"][c]):
            continue
        kind = "tool_parting" if {oa, oc} == {"cavity", "core"} else "tool_slide"
        n = max(2, int(e.length / 0.6) + 1)
        q = np.array([tuple(e.position_at(t / (n - 1))) for t in range(n)])
        for j in range(n - 1):
            segs[kind].append(np.concatenate([q[j], q[j + 1]]))
    segs["tool_slide"] += mid
    tool.append({"body": b.idx, "pieces": [{k: v for k, v in p.items() if k != "faces"} | {"n": len(p["faces"]), "area": round(float(C["area"][p["faces"]].sum()), 1)} for p in pcs]})
    progress("Tooling: " + b.label, 0.6 + 0.38 * (ci + 1) / max(1, len(cand)))

res = {"bodies": [{"idx": b.idx, "path": b.path, "label": b.label, "lo": b.lo.round(3).tolist(), "hi": b.hi.round(3).tolist(),
                   "skin": bool(b.skin.any())} for b in bodies],
       "lines": {k: np.round(np.array(v, float).ravel(), 3).tolist() for k, v in segs.items()},
       "stats": {k: round(v, 1) for k, v in stats.items()}, "tooling": tool}
json.dump(res, open(out_path, "w"))
progress("Done", 1.0)
log("wrote", out_path, {k: len(v) for k, v in segs.items()}, res["stats"])
