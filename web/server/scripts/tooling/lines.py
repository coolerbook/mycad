"""Split lines and mould tool lines of a whole design (used by analyze.py and engine.py).
Split line = an outside edge of one body that touches another body (within 0.6 mm). Each point is judged by the outside faces on
both sides: a corner (normals differ) or a tangent edge (same normal, curvature jumps) is fine; the same surface carried across is
"across a face". Tool lines per body with a large outside skin: where the faces a side slide forms meet the cavity (slides meet
halfway round a curved corner between two slides), and the main parting line where the cavity meets the core on the outside."""
import numpy as np
import trimesh
from scipy.spatial import cKDTree
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAPI import GeomAPI_ProjectPointOnSurf
from OCP.BRepLProp import BRepLProp_SLProps
from OCP.BRep import BRep_Tool
from OCP.gp import gp_Pnt
from build123d import Vector
from tooling_lib import classify, pieces, SIDES, log, progress

KINDS = ("split_ok", "split_off", "tool_parting", "tool_slide")
SIDE_CODE = {None: 0, "+X": 1, "-X": 2, "+Y": 3, "-Y": 4}
SHELL_SKIN_MM2 = 1500.0     # a body with more outside skin than this is treated as a moulded shell (gets tool lines)


def skin_area(b):
    return float(sum(b.mesh.area_faces[b.tri_of[i]].sum() for i in range(len(b.faces)) if b.skin[i])) if b.mesh is not None else 0.0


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


def find_lines(bodies, OUT, shells=None, p0=0.35, p1=0.98, outside_test=True):
    """bodies: tooling_lib.Body list with skin marked. shells: indices of bodies that get tool lines (default: skin > SHELL_SKIN_MM2).
    Returns dict: segs[kind] = list of 6-float segments; meta[kind] = list of (a, b, side) per segment (a = body the segment
    belongs to, b = the other body of a split, -1 for tool lines; side = SIDE_CODE of the slide for tool_slide);
    stats = lengths; tool = per-shell tool pieces; C = per-shell face classification (body idx -> (C, pieces, adj))."""
    # surface points of every body with an outside skin, at most ~0.4 mm apart (mesh vertices alone are too sparse on flat
    # faces and straight edges: a long straight split would not find the part across it)
    pts, own, ofc = [], [], []
    for b in bodies:
        if not b.skin.any():
            continue
        try:
            v, f, idx = trimesh.remesh.subdivide_to_size(b.V, b.T, max_edge=0.4, max_iter=14, return_index=True)
            fid = b.FID[idx]
        except Exception:
            v, f, fid = b.V, b.T, b.FID
        pts.append(v); own.append(np.full(len(v), b.idx))
        fv = np.zeros(len(v), int); fv[f.ravel()] = np.repeat(fid, 3); ofc.append(fv)
    P = np.vstack(pts); OWN = np.concatenate(own); OFC = np.concatenate(ofc)
    KD = cKDTree(P)
    by_idx = {b.idx: b for b in bodies}

    segs = {k: [] for k in KINDS}
    meta = {k: [] for k in KINDS}
    stats = {"split_ok": 0.0, "split_off": 0.0}
    pm = p0 + 0.45 * (p1 - p0)
    progress("Split lines", p0)
    for bi, b in enumerate(bodies):
        if not b.skin.any():
            continue
        for e, fidx in b.edge_faces():
            sk = sorted([i for i in fidx if b.skin[i]], key=lambda i: -b.ext_frac[i])
            if not sk or e.length < 0.3:
                continue
            n = max(2, int(e.length / 0.6) + 1)
            q = np.array([tuple(e.position_at(t / (n - 1))) for t in range(n)])
            if outside_test and OUT.test(q).mean() < 0.5:
                continue
            near = KD.query_ball_point(q, 0.7)
            other = []
            for j, nb in enumerate(near):
                o = [k for k in nb if OWN[k] != b.idx]
                # prefer the other body's outside faces (its joint face is no use for the tangent test)
                os_ = [k for k in o if by_idx[OWN[k]].ext_frac[OFC[k]] > 0.6] or o
                other.append(min(os_, key=lambda k: np.linalg.norm(P[k] - q[j])) if o else None)
            if sum(x is not None for x in other) < 0.6 * n:
                continue
            good = []
            for j in range(n):
                k = other[j]
                if k is None:
                    good.append(True); continue
                ob = by_idx[OWN[k]]; of = OFC[k]
                if not ob.skin[of]:
                    good.append(True); continue      # the other body's face here is a joint face
                a = curv(b.faces[sk[0]], q[j]); c = curv(ob.faces[of], q[j])
                if a is None or c is None:
                    good.append(True); continue
                ang = np.degrees(np.arccos(np.clip(abs(np.dot(a[0], c[0])), -1, 1)))
                dk = max(abs(a[1][0] - c[1][0]), abs(a[1][1] - c[1][1]))
                same = ang < 8 and dk < 0.02 + 0.15 * max(a[1][1], c[1][1])
                good.append(not same)
            ob_ids = [int(OWN[k]) if k is not None else -1 for k in other]
            for j in range(n - 1):
                k = "split_ok" if (good[j] and good[j + 1]) else "split_off"
                segs[k].append(np.concatenate([q[j], q[j + 1]])); stats[k] += float(np.linalg.norm(q[j + 1] - q[j]))
                meta[k].append((b.idx, ob_ids[j] if ob_ids[j] >= 0 else ob_ids[j + 1], 0))
        if bi % 10 == 0:
            progress("Split lines", p0 + (pm - p0) * bi / len(bodies))

    progress("Tooling", pm)
    tool, cls = [], {}
    if shells is None:
        cand = [b for b in bodies if skin_area(b) > SHELL_SKIN_MM2]
    else:
        cand = [by_idx[i] for i in shells if i in by_idx]
    for ci, b in enumerate(cand):
        try:
            C = classify(b)
        except Exception as e:
            log("classify failed", b.path, e); continue
        pcs, adj = pieces(b, C)
        cls[b.idx] = (C, pcs, adj)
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
        mid, mid_side = [], []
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
                        mid.append(np.concatenate(cr)); mid_side.append(SIDE_CODE[s1])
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
            side = next((o for o in (oa, oc) if o in SIDES), None)
            n = max(2, int(e.length / 0.6) + 1)
            q = np.array([tuple(e.position_at(t / (n - 1))) for t in range(n)])
            for j in range(n - 1):
                segs[kind].append(np.concatenate([q[j], q[j + 1]])); meta[kind].append((b.idx, -1, SIDE_CODE[side]))
        segs["tool_slide"] += mid
        meta["tool_slide"] += [(b.idx, -1, sc) for sc in mid_side]
        tool.append({"body": b.idx, "pieces": [{k: v for k, v in p.items() if k != "faces"} | {"n": len(p["faces"]), "area": round(float(C["area"][p["faces"]].sum()), 1)} for p in pcs]})
        progress("Tooling: " + b.label, pm + (p1 - pm) * (ci + 1) / max(1, len(cand)))
    return {"segs": segs, "meta": meta, "stats": stats, "tool": tool, "cls": cls}
