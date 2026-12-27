# SPDX-License-Identifier: MIT
"""Optional outer-form input: a solid block of the design's outside surface (the ID form), as a STEP.
With it the engine judges by the form instead of by the parts alone (the method of an earlier project-specific split-line study):
- a part face is outside skin when its points lie on the block (median distance < 0.35 mm);
- a split point is "on an edge of the outside" when it is within 0.8 mm of an edge of the block (tangent or sharp),
  else "across a face"; split points more than 0.6 mm off the block are dropped (inside of a wall, floor of a recess).
The block's own edges are returned too (tangent / sharp), for the viewer."""
import numpy as np
import trimesh
from scipy.spatial import cKDTree
from build123d import import_step, Vector
from tooling_lib import face_mesh, log

SKIN_TOL, EDGE_TOL, OFF_SKIN = 0.35, 0.8, 0.6


class OuterForm:
    def __init__(self, step_path):
        root = import_step(step_path)
        sol = root.solids()
        V, T = [], []
        n = 0
        for s in sol:
            for f in s.faces():
                try:
                    v, t = face_mesh(f, 0.05, 0.25)
                except Exception:
                    continue
                if len(t):
                    V.append(v); T.append(t + n); n += len(v)
        self.mesh = trimesh.Trimesh(np.vstack(V), np.vstack(T), process=False)
        self.pq = trimesh.proximity.ProximityQuery(self.mesh)
        pts, kind, self.edges = [], [], []
        for s in sol:
            fs = s.faces()
            em = {}
            for i, f in enumerate(fs):
                for e in f.edges():
                    em.setdefault(e, (e, []))[1].append(i)
            for e, fi in em.values():
                L = e.length
                if L < 1e-3:
                    continue
                k = "seam"
                if len(fi) == 2:
                    pm = e.position_at(0.5)
                    try:
                        n1 = fs[fi[0]].normal_at(pm); n2 = fs[fi[1]].normal_at(pm)
                        a = np.degrees(np.arccos(min(1.0, abs(n1.dot(n2)))))
                        k = "tangent" if a < 8 else "sharp"
                    except Exception:
                        pass
                m = max(3, int(L / 0.2))
                p = np.array([tuple(e.position_at(i / (m - 1))) for i in range(m)])
                pts.append(p); kind += [k] * len(p)
                self.edges.append((k, p))
        self.EK = cKDTree(np.vstack(pts)); self.kind = np.array(kind)
        log("outer form: %d triangles, %d edges" % (len(self.mesh.faces), len(self.edges)))

    def dist(self, pts):
        return self.pq.on_surface(np.asarray(pts, float))[1]

    def mark_skin(self, b):
        """skin from the block: replaces the voxel judgement for this body"""
        for i, m in b.tri_of.items():
            if not len(m):
                b.skin[i] = False; b.ext_frac[i] = 0.0; continue
            v = b.V[np.unique(b.T[m].ravel())]
            if len(v) > 60:
                v = v[np.linspace(0, len(v) - 1, 60).astype(int)]
            on = float(np.median(self.dist(v))) < SKIN_TOL
            b.skin[i] = on; b.ext_frac[i] = 1.0 if on else 0.0

    def judge_splits(self, R):
        """re-sort split segments by the block's edges; drop the ones off the block"""
        segs = R["segs"]["split_ok"] + R["segs"]["split_off"]
        meta = R["meta"]["split_ok"] + R["meta"]["split_off"]
        if not segs:
            return
        S = np.array(segs).reshape(-1, 6)
        A, B = S[:, :3], S[:, 3:]
        dA, dB = self.EK.query(A)[0], self.EK.query(B)[0]
        keep = np.maximum(self.dist(A), self.dist(B)) < OFF_SKIN
        on = (dA < EDGE_TOL) & (dB < EDGE_TOL)
        R["segs"]["split_ok"], R["segs"]["split_off"], R["meta"]["split_ok"], R["meta"]["split_off"] = [], [], [], []
        R["stats"]["split_ok"] = R["stats"]["split_off"] = 0.0
        for s, m, k, o in zip(segs, meta, keep, on):
            if not k:
                continue
            kk = "split_ok" if o else "split_off"
            R["segs"][kk].append(s); R["meta"][kk].append(m); R["stats"][kk] += float(np.linalg.norm(np.asarray(s[3:]) - np.asarray(s[:3])))
