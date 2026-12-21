"""Shared pieces for the MyCAD split-line and mould-tooling analysis (any design, read from a STEP export).
The outside of the design is found by a voxel flood fill (small gaps and holes closed), so no separate outer-form file is needed.
Mould model: every part opens along +-Z; a face is formed by the cavity (outside half), the core (inside half), a side slide
(+-X, +-Y), an angled lifter, or nothing ("not mouldable as drawn"). Zero-draft walls count as mouldable. A sketch, not a tool design."""
import math, sys, time
import numpy as np
import trimesh
from scipy import ndimage
from scipy.spatial import cKDTree
from build123d import import_step, Vector

T0 = time.time()
SIDES = {"+X": (1, 0, 0), "-X": (-1, 0, 0), "+Y": (0, 1, 0), "-Y": (0, -1, 0)}

def log(*a):
    print("%6.1fs" % (time.time() - T0), *a, file=sys.stderr, flush=True)

def progress(stage, frac):
    print("PROGRESS %.3f %s" % (frac, stage), flush=True)

def leaves(step_path):
    """(path, label, shape) for every leaf of the STEP tree that holds a solid, in world coordinates"""
    root = import_step(step_path)
    out = []
    def walk(n, path):
        kids = list(getattr(n, "children", []) or [])
        lab = n.label or ""
        p = path + [lab] if lab else path
        if kids:
            for k in kids:
                walk(k, p)
        else:
            try:
                sol = n.solids()
            except Exception:
                sol = []
            if sol:
                out.append(("/".join(p), lab, n))
    walk(root, [])
    return out

def color_of(node):
    """[r, g, b] 0..1 of a STEP leaf, grey when it has none"""
    c = getattr(node, "color", None)
    if c is None:
        return [0.6, 0.6, 0.62]
    try:
        return [round(float(x), 3) for x in tuple(c)[:3]]
    except Exception:
        return [0.6, 0.6, 0.62]

def load_bodies(step_path, tol=0.08, skip=(), p0=0.02, p1=0.22):
    """Body for every solid leaf of a STEP (leaves whose path contains one of `skip` are left out)"""
    progress("Reading the design", p0)
    L = [x for x in leaves(step_path) if not any(k in x[0] for k in skip)]
    bodies = []
    for i, (path, lab, shape) in enumerate(L):
        try:
            bodies.append(Body(len(bodies), path, lab, shape, tol))
        except Exception as e:
            log("skip", path, e)
        if i % 10 == 0:
            progress("Meshing bodies", p0 + (p1 - p0) * i / max(1, len(L)))
    bodies = [b for b in bodies if b.mesh is not None]
    for i, b in enumerate(bodies):
        b.idx = i
    return bodies

def face_mesh(f, tol=0.08, ang=0.3):
    v, t = f.tessellate(tol, ang)
    v = np.array([[p.X, p.Y, p.Z] for p in v], float); t = np.array(t, int)
    if len(t):
        tri = v[t]; cr = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]); k = int(np.argmax(np.linalg.norm(cr, axis=1)))
        nf = f.normal_at(Vector(*tri[k].mean(0))); nf = np.array([nf.X, nf.Y, nf.Z])
        if np.dot(cr[k], nf) < 0:
            t = t[:, ::-1]
    return v, t

class Body:
    def __init__(self, idx, path, label, shape, tol):
        self.idx, self.path, self.label, self.shape = idx, path, label, shape
        self.faces = shape.faces()
        V, T, FID = [], [], []
        n = 0
        for i, f in enumerate(self.faces):
            try:
                v, t = face_mesh(f, tol)
            except Exception:
                continue
            if not len(t):
                continue
            T.append(t + n); V.append(v); FID += [i] * len(t); n += len(v)
        self.V = np.vstack(V) if V else np.zeros((0, 3)); self.T = np.vstack(T) if T else np.zeros((0, 3), int)
        self.FID = np.array(FID, int)
        self.mesh = trimesh.Trimesh(self.V, self.T, process=False) if len(self.T) else None
        self.tri_of = {i: np.where(self.FID == i)[0] for i in range(len(self.faces))}
        self.skin = np.zeros(len(self.faces), bool); self.ext_frac = np.zeros(len(self.faces))
        bb = shape.bounding_box(); self.lo = np.array(tuple(bb.min)); self.hi = np.array(tuple(bb.max))
    def edge_faces(self):
        m = {}
        for i, f in enumerate(self.faces):
            for e in f.edges():
                m.setdefault(e, (e, []))[1].append(i)
        return list(m.values())

class Outside:
    """voxel flood fill of the air round the whole design; holes/gaps narrower than ~2*close mm are closed first"""
    def __init__(self, bodies, close=1.25):
        lo = np.min([b.lo for b in bodies], 0); hi = np.max([b.hi for b in bodies], 0)
        diag = float(np.linalg.norm(hi - lo))
        self.p = p = max(0.5, diag / 320)
        k = max(1, int(math.ceil(close / p)))
        pad = k + 3
        self.o = lo - pad * p
        shape = np.ceil((hi - lo) / p).astype(int) + 2 * pad + 1
        occ = np.zeros(shape, bool)
        for b in bodies:
            if b.mesh is None:
                continue
            v, f = trimesh.remesh.subdivide_to_size(b.V, b.T, max_edge=p * 0.7, max_iter=12)
            ij = np.floor((v - self.o) / p).astype(int)
            occ[ij[:, 0], ij[:, 1], ij[:, 2]] = True
        occ = ndimage.binary_closing(occ, iterations=k, border_value=0)
        air = ~occ
        lab, n = ndimage.label(air)
        border = set(np.unique(np.concatenate([lab[0].ravel(), lab[-1].ravel(), lab[:, 0].ravel(), lab[:, -1].ravel(), lab[:, :, 0].ravel(), lab[:, :, -1].ravel()])))
        border.discard(0)
        ext = np.isin(lab, list(border))
        self.near = ndimage.binary_dilation(ext, iterations=1)
        log("outside: voxel %.2f mm, grid %s, closing %d" % (p, shape.tolist(), k))
    def test(self, pts):
        ij = np.floor((np.asarray(pts) - self.o) / self.p).astype(int)
        ij = np.clip(ij, 0, np.array(self.near.shape) - 1)
        return self.near[ij[:, 0], ij[:, 1], ij[:, 2]]

def mark_skin(b, out):
    if b.mesh is None:
        return
    tc = b.mesh.triangles_center; ta = b.mesh.area_faces
    ok = out.test(tc)
    for i, m in b.tri_of.items():
        if len(m):
            b.ext_frac[i] = float((ta[m] * ok[m]).sum() / max(ta[m].sum(), 1e-12))
            b.skin[i] = b.ext_frac[i] > 0.4

def classify(b, axis=2):
    """tool piece for every face of one body: cavity / core / slider (dir) / lifter (dir) / none"""
    M = b.mesh
    tn, tc, ta = M.face_normals, M.triangles_center, M.area_faces
    RI = trimesh.ray.ray_triangle.RayMeshIntersector(M)
    nf = len(b.faces)
    area = np.array([ta[b.tri_of[i]].sum() for i in range(nf)])
    nrm = np.array([(tn[b.tri_of[i]] * ta[b.tri_of[i]][:, None]).sum(0) if len(b.tri_of[i]) else np.zeros(3) for i in range(nf)])
    nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-12
    def free(i, d, k=10):
        m = b.tri_of[i][:: max(1, len(b.tri_of[i]) // k)]
        if len(m) == 0:
            return True
        o = tc[m] + tn[m] * 0.05
        return (~RI.intersects_any(o, np.tile(d, (len(o), 1)))).mean() > 0.6
    def can(i, d):
        m = b.tri_of[i]
        if len(m) == 0:
            return True
        if (ta[m] * (tn[m] @ d < -0.05)).sum() > 0.03 * ta[m].sum():
            return False
        return free(i, d)
    up = sum(area[i] * np.sign(nrm[i][2]) for i in range(nf) if b.skin[i] and abs(nrm[i][2]) > 0.7)
    cav = np.array([0, 0, 1.0 if up >= 0 else -1.0]); core = -cav
    cls = ["cavity"] * nf; dirs = [None] * nf
    for i in range(nf):
        if area[i] < 1e-9:
            continue
        c_ok, k_ok = can(i, cav), can(i, core)
        if c_ok and k_ok:
            cls[i] = "cavity" if b.skin[i] or free(i, nrm[i]) else "core"
        elif c_ok:
            cls[i] = "cavity"
        elif k_ok:
            cls[i] = "core"
        else:
            ok = [k for k, d in SIDES.items() if can(i, np.array(d, float))]
            if ok:
                k = max(ok, key=lambda k: np.dot(nrm[i], SIDES[k])); cls[i] = "slider"; dirs[i] = k; continue
            lift = None
            for t in (0.2, 0.35, 0.55):
                for k, d in SIDES.items():
                    dd = core + t * np.array(d, float); dd /= np.linalg.norm(dd)
                    if can(i, dd):
                        lift = dd; break
                if lift is not None:
                    break
            if lift is not None:
                cls[i] = "lifter"; dirs[i] = lift.round(3).tolist()
            else:
                cls[i] = "none"
    return {"cav": cav, "core": core, "cls": cls, "dirs": dirs, "nrm": nrm, "area": area}

def pieces(b, C):
    """group faces into tool pieces"""
    nf = len(b.faces)
    out = [{"kind": "cavity", "name": "Cavity", "dir": C["cav"].tolist(), "faces": [i for i in range(nf) if C["cls"][i] == "cavity"]},
           {"kind": "core", "name": "Core", "dir": C["core"].tolist(), "faces": [i for i in range(nf) if C["cls"][i] == "core"]}]
    for k, d in SIDES.items():
        f = [i for i in range(nf) if C["cls"][i] == "slider" and C["dirs"][i] == k]
        if f:
            out.append({"kind": "slider", "name": "Slide " + k, "side": k, "dir": list(d), "faces": f})
    adj = {}
    for e, idx in b.edge_faces():
        for a in idx:
            for c in idx:
                if a != c:
                    adj.setdefault(a, set()).add(c)
    seen = set(); nl = 0
    for i in range(nf):
        if C["cls"][i] != "lifter" or i in seen:
            continue
        g = {i}; todo = [i]
        while todo:
            a = todo.pop()
            for c in adj.get(a, ()):
                if c not in g and C["cls"][c] == "lifter":
                    g.add(c); todo.append(c)
        seen |= g; nl += 1
        dv = np.mean([C["dirs"][j] for j in g], axis=0); dv /= np.linalg.norm(dv)
        out.append({"kind": "lifter", "name": "Lifter %d" % nl, "dir": dv.round(3).tolist(), "faces": sorted(g)})
    nn = [i for i in range(nf) if C["cls"][i] == "none"]
    if nn:
        out.append({"kind": "none", "name": "Not mouldable as drawn", "dir": [0, 0, 0], "faces": nn})
    return [p for p in out if p["faces"]], adj
