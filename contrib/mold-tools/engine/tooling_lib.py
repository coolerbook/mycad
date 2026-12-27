# SPDX-License-Identifier: MIT
"""Shared pieces for the split-line and mould-tooling analysis (any design, read from a STEP export).
The outside of the design is found by a voxel flood fill (small gaps and holes closed), so no separate outer-form file is needed.
Mould model: every part opens along +-Z; a face is formed by the cavity (outside half), the core (inside half), a side slide
(+-X, +-Y), an angled lifter, or nothing ("not mouldable as drawn"). Zero-draft walls count as mouldable. A sketch, not a tool design."""
import math, sys, time
import numpy as np
import trimesh
from scipy import ndimage
from scipy.spatial import cKDTree
from build123d import import_step, Vector, GeomType

T0 = time.time()
MIN_SLIDE_MM2 = 25.0       # a side slide that would form less than this gets no block and no slide line
LIFTER_STROKE_MM = 10.0    # how far a lifter moves sideways; a guide value of ours, not a standard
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

def premesh(shape, tol=0.08, ang=0.3):
    """mesh the whole shape with an ABSOLUTE tolerance first. build123d's tessellate() takes its tolerance relative to each edge's
    length and reuses a finer mesh that is already there: without this, a 75 mm wall bowed in plan was off by over 1 mm, and the
    chords then blocked its own pull (plain walls read as lifters)."""
    try:
        from OCP.BRepMesh import BRepMesh_IncrementalMesh
        BRepMesh_IncrementalMesh(shape.wrapped, tol, False, ang, True)
    except Exception as e:
        log("premesh failed", e)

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
        premesh(shape, tol)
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
    def free(i, d, k=10, reach=None):
        m = b.tri_of[i][:: max(1, len(b.tri_of[i]) // k)]
        if len(m) == 0:
            return True
        o = tc[m] + tn[m] * 0.05
        loc, ri, ti = RI.intersects_location(o, np.tile(d, (len(o), 1)), multiple_hits=True)
        if not len(ri):
            return True
        dist = np.linalg.norm(np.reshape(loc, (-1, 3)) - o[ri], axis=1)
        far = (dist > 0.3) & (dist < (reach or np.inf))
        # a wall along the pull that hits its own face is meeting the chords of its own mesh, not steel in the way
        own = b.FID[ti] == i
        real = far & (~own | (abs(np.dot(nrm[i], d)) > 0.05))
        hit = np.zeros(len(o), bool); hit[ri[real]] = True
        return (~hit).mean() > 0.6
    def can(i, d, reach=None):
        m = b.tri_of[i]
        if len(m) == 0:
            return True
        if (ta[m] * (tn[m] @ d < -0.05)).sum() > 0.03 * ta[m].sum() and not cad_faces_ok(i, d):
            return False
        return free(i, d, reach=reach)
    def cad_faces_ok(i, d, k=24):
        """the mesh says part of the face looks against the pull; ask the CAD face itself (a curved or offset face can mesh into
        tilted slivers: a cap's inner corner rounds read as lifters)"""
        f = b.faces[i]
        if f.geom_type == GeomType.PLANE:
            return False
        m = b.tri_of[i]; pick = m[np.linspace(0, len(m) - 1, min(k, len(m))).astype(int)]
        try:
            n = np.array([tuple(f.normal_at(Vector(*tc[j]))) for j in pick])
        except Exception:
            return False
        return (ta[pick] * (n @ d < -0.05)).sum() <= 0.03 * ta[pick].sum()
    # which way the cavity opens: the outside faces looking up against those looking down, each weighted by how near it lies to
    # the part's top (looking up) or bottom (looking down). A floor deep inside an open box counts little: on a bare open box
    # its inside is outside too, and unweighted the inside floor and rim cancel the bottom exactly.
    zc = np.array([(tc[b.tri_of[i]][:, 2] * ta[b.tri_of[i]]).sum() / max(area[i], 1e-12) if len(b.tri_of[i]) else 0.0 for i in range(nf)])
    hz = max(float(b.hi[2] - b.lo[2]), 1e-6)
    def reach(i):
        return 1.0 - ((b.hi[2] - zc[i]) if nrm[i][2] > 0 else (zc[i] - b.lo[2])) / hz
    up = sum(area[i] * np.sign(nrm[i][2]) * reach(i) for i in range(nf) if b.skin[i] and abs(nrm[i][2]) > 0.7)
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
                # the way the face looks decides; a hole wall looks no single way: then the side it is nearest to
                # (aligned holes in opposite walls are free both ways, and each belongs to the slide on its own side)
                m = b.tri_of[i]; at = (tc[m] * ta[m][:, None]).sum(0) / ta[m].sum()
                rel = (at - (b.lo + b.hi) / 2) / np.maximum((b.hi - b.lo) / 2, 1e-6)
                k = max(ok, key=lambda k: (np.dot(nrm[i], SIDES[k]) > 0.5, np.dot(rel, SIDES[k]))); cls[i] = "slider"; dirs[i] = k; continue
            lift = None
            for t in (0.2, 0.35, 0.55):
                for k, d in SIDES.items():
                    dd = core + t * np.array(d, float); dd /= np.linalg.norm(dd)
                    if can(i, dd):
                        lift = dd; break
                if lift is not None:
                    break
            if lift is None and np.dot(nrm[i], cav) > 0.7:
                # a face looking up the cavity's pull but trapped under the part (a boss top or ledge inside the walls): a lifter
                # rises with the part and moves sideways under it, so relative to the part it goes straight sideways, only as far
                # as its stroke (what lies beyond the stroke is not in its way)
                for k, d in SIDES.items():
                    if can(i, np.array(d, float), reach=LIFTER_STROKE_MM):
                        lift = np.array(d, float); break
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
    for k, a in enumerate(C.get("arcs", [])):
        f = [i for i in a["faces"] if C["cls"][i] == "arc"]
        if not f:
            continue
        P = np.concatenate([b.V[b.T[b.tri_of[i]]].reshape(-1, 3) for i in f]).mean(0)
        t = a["sense"] * np.cross(a["axis"], P - np.array(a["pivot"])); t = t / max(np.linalg.norm(t), 1e-9)
        out.append({"kind": "arc", "name": "Arc core %d" % (k + 1), "dir": t.round(3).tolist(), "axis": a["axis"], "pivot": a["pivot"],
                    "sense": a["sense"], "angle": a["angle"], "room": a["room"], "faces": f})
    nn = [i for i in range(nf) if C["cls"][i] == "none"]
    if nn:
        out.append({"kind": "none", "name": "Not mouldable as drawn", "dir": [0, 0, 0], "faces": nn})
    return [p for p in out if p["faces"]], adj


def face_groups(b, faces):
    """faces that share mesh points, as lists (one hole = one group)"""
    key = {}; parent = {i: i for i in faces}
    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]; i = parent[i]
        return i
    for i in faces:
        for q in map(tuple, np.unique(b.V[b.T[b.tri_of[i]]].reshape(-1, 3).round(2), axis=0)):
            if q in key:
                parent[root(i)] = root(key[q])
            else:
                key[q] = i
    out = {}
    for i in faces:
        out.setdefault(root(i), []).append(i)
    return list(out.values())


def parting_z(b, C, pcs):
    """height of the parting plane: where the cavity's faces end"""
    cf = pcs[0]["faces"] if pcs and pcs[0]["kind"] == "cavity" else []
    zs = np.concatenate([b.V[b.T[b.tri_of[i]]].reshape(-1, 3)[:, 2] for i in cf]) if cf else np.array([b.lo[2], b.hi[2]])
    return float(zs.min() if C["cav"][2] > 0 else zs.max())


def wall_frame(b, C):
    """(centre, half sizes [x, y, z]) of the four main walls: the largest outside face facing each side. A boss or a lens ring that
    sticks out of a wall does not move it, so 45-degree lines through its corners meet the middle of the corner rounds."""
    lo, hi = b.lo.copy(), b.hi.copy()
    for d in SIDES.values():
        d = np.array(d, float); k = int(np.argmax(np.abs(d)))
        w = [i for i in range(len(b.faces)) if b.skin[i] and C["cls"][i] == "cavity" and np.dot(C["nrm"][i], d) > 0.95]
        if w:
            i = max(w, key=lambda i: C["area"][i]); v = float(np.median(b.V[b.T[b.tri_of[i]]].reshape(-1, 3)[:, k]))
            if d[k] > 0:
                hi[k] = v
            else:
                lo[k] = v
    if np.any(hi[:2] - lo[:2] < 0.5 * (b.hi - b.lo)[:2]):     # no real walls
        lo, hi = b.lo, b.hi
    return (lo + hi) / 2, (hi - lo) / 2


def listed_slides(pcs, sides):
    """the slide pieces to make: with a list of sides (the user's, setting `slides`) exactly those, each one the geometry does not call
    for added with no faces and marked optional; without a list, the ones the geometry calls for"""
    have = {p["side"]: p for p in pcs if p["kind"] == "slider"}
    if sides is None:
        return list(have.values())
    return [have.get(k) or {"kind": "slider", "name": "Slide " + k, "side": k, "dir": list(SIDES[k]), "faces": [], "optional": True}
            for k in SIDES if k in sides]


def slide_envelope(b, C, p, zp, listed=False):
    """what one side slide covers: (face groups it forms, z0, z1), or None when it is not worth a slide. The slide is the quarter of
    the mould facing its side (45-degree lines through the corners of wall_frame) between z0 and z1; blocks and slide lines both use this.
    Only faces on the slide's own half of the part count: a slide never reaches through to the far wall. A slide the user listed is made
    whatever its size: over the wall facing it, else from the parting plane to the far end of the part."""
    d = np.array(p["dir"], float); c, h = wall_frame(b, C)
    pts = lambda i: b.V[b.T[b.tri_of[i]]].reshape(-1, 3)
    near = [g for g in face_groups(b, p["faces"]) if np.vstack([pts(i) for i in g]).mean(0) @ d > c @ d] if p["faces"] else []
    if not listed and (not near or C["area"][[i for g in near for i in g]].sum() < MIN_SLIDE_MM2):
        return None
    fz = np.vstack([pts(i) for g in near for i in g])[:, 2] if near else np.array([zp])
    z0, z1 = float(fz.min()), float(fz.max())
    # the slide takes the whole wall facing its side: widen to the skin faces facing it
    for i in range(len(b.faces)):
        if b.skin[i] and np.dot(C["nrm"][i], d) > 0.9 and (pts(i).mean(0) - c) @ d > 0.7 * (h @ np.abs(d)):
            z = pts(i)[:, 2]; z0 = min(z0, float(z.min())); z1 = max(z1, float(z.max()))
    if z1 - z0 < 0.1:                       # listed, nothing to go by: the whole height on the cavity side
        z0, z1 = (zp, float(b.hi[2])) if C["cav"][2] > 0 else (float(b.lo[2]), zp)
    return (near, min(z0, zp), z1) if C["cav"][2] > 0 else (near, z0, max(z1, zp))


def slide_lines(b, C, pcs, sides=None):
    """{side: segments (n, 6)}: where the edges of the side slides' blocks cross the part's outside. Two slides that meet share one line."""
    zp = parting_z(b, C, pcs); c, h = wall_frame(b, C)
    env = {p["side"]: e for p in listed_slides(pcs, sides) for e in [slide_envelope(b, C, p, zp, sides is not None)] if e}
    skin = [b.tri_of[i] for i in range(len(b.faces)) if b.skin[i] and C["cls"][i] == "cavity"]
    if not env or not skin:
        return {}
    m = np.concatenate(skin); tri = b.V[b.T[m]]; tn = b.mesh.face_normals[m]
    def cross(P, f):
        """segments where the function f (one value per triangle corner) is 0"""
        out = []
        for t, v in zip(P, f):
            q = [t[a] + v[a] / (v[a] - v[e]) * (t[e] - t[a]) for a, e in ((0, 1), (1, 2), (2, 0)) if (v[a] > 0) != (v[e] > 0)]
            if len(q) == 2:
                out.append(np.concatenate(q))
        return np.array(out).reshape(-1, 6)
    def clip(S, f0, f1):
        """the part of each segment where f >= 0 (f0, f1: values at its two ends)"""
        out = []
        for s, a, e in zip(S, f0, f1):
            if a < 0 and e < 0:
                continue
            p, q = s[:3].copy(), s[3:].copy()
            if a < 0:
                p = s[:3] + a / (a - e) * (s[3:] - s[:3])
            elif e < 0:
                q = s[:3] + a / (a - e) * (s[3:] - s[:3])
            out.append(np.concatenate([p, q]))
        return np.array(out).reshape(-1, 6)
    res = {}
    for k, (_, z0, z1) in env.items():
        d = np.array(SIDES[k], float); e = np.array([-d[1], d[0], 0.0])
        on = tn @ d > 0.3; P = tri[on]; segs = []
        fd = lambda X: (X - c) @ d
        fs = lambda X, s: fd(X) - h @ np.abs(d) - s * ((X - c) @ e) + h @ np.abs(e)     # >= 0 on the slide's side of a 45-degree line
        for s in (1, -1):                     # the two 45-degree sides
            nb = next(n for n, v in SIDES.items() if np.dot(v, e * s) > 0.9)
            S = cross(P, fs(P, s))
            S = clip(S, fd(S[:, :3]), fd(S[:, 3:]))
            zr = [(z0, z1)]
            if nb in env and k > nb:          # the neighbour drew the height both share
                a, g = max(z0, env[nb][1]), min(z1, env[nb][2])
                zr = [(z0, a), (g, z1)] if a < g else zr
            for a, g in zr:
                if g - a > 0.05:
                    Q = clip(S, S[:, 2] - a, S[:, 5] - a)
                    segs.append(clip(Q, g - Q[:, 2], g - Q[:, 5]))
        for z, w in ((z0, 0.01), (z1, -0.01)):  # bottom and top; at the parting plane the parting line is already there
            if abs(z - zp) < 0.1:
                continue
            S = cross(P, P[:, :, 2] - (z + w))
            S = clip(S, fd(S[:, :3]), fd(S[:, 3:]))
            for s in (1, -1):
                S = clip(S, fs(S[:, :3], s), fs(S[:, 3:], s))
            segs.append(S)
        res[k] = np.vstack(segs)
    return res


# the way a part opens: the tooling works with the mould opening along Z, so a part that opens another way (a side ear whose
# face looks along X) is turned so that its pull is Z, tooled, and its lines, pieces and blocks are turned back
PULLS = {"Z": np.eye(3),
         "X": np.array([[0, 0, -1.0], [0, 1, 0], [1, 0, 0]]),    # X -> Z (a turn about Y)
         "Y": np.array([[1.0, 0, 0], [0, 0, -1], [0, 1, 0]])}    # Y -> Z (a turn about X)


def turn(b, R):
    """a copy of body b turned by the rotation matrix R (same faces, mesh and skin marks)"""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.gp import gp_Trsf
    from build123d import Shape
    if np.allclose(R, np.eye(3)):
        return b
    t = gp_Trsf(); t.SetValues(*R[0], 0.0, *R[1], 0.0, *R[2], 0.0)
    tr = lambda s: Shape.cast(BRepBuilderAPI_Transform(s.wrapped, t, True).Shape())
    c = Body.__new__(Body)
    c.__dict__.update(b.__dict__)
    c.shape = tr(b.shape); c.faces = c.shape.faces()
    if len(c.faces) != len(b.faces):
        c.faces = [tr(f) for f in b.faces]
    c.V = b.V @ R.T
    c.mesh = trimesh.Trimesh(c.V, c.T, process=False) if len(c.T) else None
    bb = c.shape.bounding_box(); c.lo = np.array(tuple(bb.min)); c.hi = np.array(tuple(bb.max))
    c.pull_R = R
    return c


def pull_score(C):
    """how badly a pull moulds the part: faces that will not release count fully, lifters half, slides a quarter"""
    a = C["area"]; cls = np.array(C["cls"])
    cls = np.where(cls == "arc", "none", cls)
    return float(a[cls == "none"].sum() + 0.5 * a[cls == "lifter"].sum() + 0.25 * a[cls == "slider"].sum())


def _split_faces(b, cuts, tol=0.08):
    """a new body with faces cut by planes: cuts = [(face index, gp_Pln)]; skin marks from the face each new face came from.
    None if nothing was cut."""
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Section
    from OCP.BRepFeat import BRepFeat_SplitShape
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopAbs import TopAbs_EDGE
    from OCP.TopoDS import TopoDS
    from build123d import Shape
    E = getattr(TopoDS, "Edge_s", None) or TopoDS.Edge; Fc = getattr(TopoDS, "Face_s", None) or TopoDS.Face   # OCP names differ by version
    sp = BRepFeat_SplitShape(b.shape.wrapped); n = 0
    for i, pl in cuts:
        try:
            sec = BRepAlgoAPI_Section(b.faces[i].wrapped, pl, False)
            sec.ComputePCurveOn1(True); sec.Approximation(True); sec.Build()
            ex = TopExp_Explorer(sec.Shape(), TopAbs_EDGE)
            while ex.More():
                sp.Add(E(ex.Current()), Fc(b.faces[i].wrapped)); n += 1; ex.Next()
        except Exception as e:
            log("  face", i, "not split:", e)
    if not n:
        return None
    try:
        sp.Build(); nb = Body(b.idx, b.path, b.label, Shape.cast(sp.Shape()), tol)
    except Exception as e:
        log("  face split failed:", e); return None
    if nb.mesh is None or len(nb.faces) <= len(b.faces):
        return None
    import trimesh.proximity as tp
    mid = np.array([nb.mesh.triangles_center[nb.tri_of[j]].mean(0) if len(nb.tri_of[j]) else nb.lo for j in range(len(nb.faces))])
    _, _, tri = tp.closest_point(b.mesh, mid); src = b.FID[tri]
    for k, v in b.__dict__.items():
        if k not in nb.__dict__:
            setattr(nb, k, v)
    nb.skin = b.skin[src].copy(); nb.ext_frac = b.ext_frac[src].copy()
    return nb


def _round_axis(b, i):
    """(kind, axis point, axis direction) of a torus, sphere or cylinder face; None for any other face"""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Torus, GeomAbs_Sphere, GeomAbs_Cylinder
    try:
        s = BRepAdaptor_Surface(b.faces[i].wrapped); ty = s.GetType()
        ax = (s.Torus().Axis() if ty == GeomAbs_Torus else s.Sphere().Position().Axis() if ty == GeomAbs_Sphere
              else s.Cylinder().Axis() if ty == GeomAbs_Cylinder else None)
        if ax is None:
            return None
        o, d = ax.Location(), ax.Direction()
        return ({GeomAbs_Torus: "torus", GeomAbs_Sphere: "sphere", GeomAbs_Cylinder: "cylinder"}[ty],
                np.array([o.X(), o.Y(), o.Z()]), np.array([d.X(), d.Y(), d.Z()]))
    except Exception as e:
        log("  shape of face", i, "not read:", e); return None


def split_silhouettes(b, C, tol=0.08):
    """a round face that comes out in no direction whole can often come out in pieces (faces are otherwise judged whole):
    1. where it turns over along the pull (a plane square to the pull through its centre: a torus or sphere about an upright
       axis, a cylinder lying across the pull): the outside of a bent tube, a ball. The halves go to cavity and core.
    2. what is still stuck and turns round an upright axis (a groove all round a pulley) into quarters at 45 degrees to X and
       Y: each quarter comes out by its own side slide.
    Like arc cores, only on a part that can't be tooled otherwise (over ARC_MIN_SHARE of its area stuck): on one that can, the
    few stuck faces are left as they are, and its blocks stay as they were.
    Returns (body, classification), the same ones if nothing was split."""
    from OCP.gp import gp_Pln, gp_Pnt, gp_Dir
    stuck = sum(C["area"][i] for i in range(len(b.faces)) if C["cls"][i] == "none")
    if stuck < ARC_MIN_SHARE * C["area"].sum():
        return b, C
    cuts = []
    for i in range(len(b.faces)):
        if C["cls"][i] != "none" or not len(b.tri_of[i]):
            continue
        r = _round_axis(b, i)
        if r is None:
            continue
        kind, o, d = r
        if not (kind == "sphere" or (kind == "torus" and abs(d[2]) > 0.999) or (kind == "cylinder" and abs(d[2]) < 1e-3)):
            continue
        fz = b.V[b.T[b.tri_of[i]]][..., 2]
        if fz.min() + 0.05 < o[2] < fz.max() - 0.05:
            cuts.append((i, gp_Pln(gp_Pnt(0, 0, float(o[2])), gp_Dir(0, 0, 1))))
    nb = _split_faces(b, cuts, tol) if cuts else None
    if nb is not None:
        log("  %d faces that look both ways along the pull split where they turn over (%d faces now)" % (len(cuts), len(nb.faces)))
        b, C = nb, classify(nb)
    todo = []                                    # (a point on the face, its axis point): faces are cut one at a time (two faces
    for i in range(len(b.faces)):                # cut at once that share an edge can leave one of them whole)
        if C["cls"][i] != "none" or not len(b.tri_of[i]):
            continue
        r = _round_axis(b, i)
        if r is None or r[0] == "sphere" or abs(r[2][2]) < 0.999:      # a groove: a torus or cylinder round an upright axis
            continue
        # only a whole ring (a groove all round): a part of one is stuck behind something else (the groove behind a carry bar),
        # and its quarters would read as free only because most of each one is
        Q = b.V[b.T[b.tri_of[i]]].reshape(-1, 3) - r[1]
        ang = np.sort(np.arctan2(Q[:, 1], Q[:, 0])); gap = np.max(np.diff(np.r_[ang, ang[0] + 2 * np.pi]))
        if gap > np.radians(30):
            continue
        todo.append((b.mesh.triangles_center[b.tri_of[i][len(b.tri_of[i]) // 2]], r[1]))
    done = 0
    import trimesh.proximity as tp
    for q, o in todo:
        _, _, tri = tp.closest_point(b.mesh, q[None]); i = int(b.FID[tri[0]])
        cuts = [(i, gp_Pln(gp_Pnt(float(o[0]), float(o[1]), 0), gp_Dir(nx / 2 ** 0.5, ny / 2 ** 0.5, 0)))
                for nx, ny in ((1, -1), (1, 1))]          # the planes x = y and x = -y through the axis
        nb = _split_faces(b, cuts, tol)
        if nb is not None:
            b = nb; done += 1
    if done:
        log("  %d round faces still stuck split in quarters for side slides (%d faces now)" % (done, len(b.faces)))
        C = classify(b)
    return b, C


def choose_pull(b, want=None):
    """(name, turned body, classification) for the way the part opens best: Z unless X or Y moulds it clearly better (under
    three quarters of Z's score, and better by more than 5 % of the part's area). want: a pull the user named ("X", "Y" or "Z")"""
    if want:
        bt = turn(b, PULLS[want]); bt, C = split_silhouettes(bt, classify(bt)); arc_cores(bt, C); return want, bt, C
    C = classify(b); best = ("Z", b, C, pull_score(C))
    total = float(C["area"].sum())
    if best[3] < 0.02 * total:
        arc_cores(b, C); return best[:3]
    b2, C2 = split_silhouettes(b, C)
    if b2 is not b:
        best = ("Z", b2, C2, pull_score(C2)); total = float(C2["area"].sum())
    for k in ("X", "Y"):
        try:
            bt = turn(b, PULLS[k]); bt, Ck = split_silhouettes(bt, classify(bt))
        except Exception as e:
            log("pull", k, "not tried:", e); continue
        s = pull_score(Ck)
        if s < 0.75 * best[3] and best[3] - s > 0.05 * total:
            best = (k, bt, Ck, s)
    if best[0] != "Z":
        log("%s opens along %s (faces in the way: %.0f mm2 against %.0f along Z)" % (b.label or b.path, best[0], best[3], pull_score(C)))
    arc_cores(best[1], best[2])
    return best[:3]


def unturn(R, x):
    """points or directions (..., 3) turned back from a part's pull frame to the design's"""
    return np.asarray(x, float) @ R


def side_name(d):
    """+X / -X / +Y / -Y / +Z / -Z: the axis nearest to direction d"""
    d = np.asarray(d, float); k = int(np.argmax(np.abs(d)))
    return ("+" if d[k] >= 0 else "-") + "XYZ"[k]


def world_pieces(pcs, R):
    """tool pieces with their directions (and slide names) turned back from the part's pull frame to the design's"""
    if np.allclose(R, np.eye(3)):
        return pcs
    out = []
    for p in pcs:
        q = dict(p); q["dir"] = unturn(R, p["dir"]).round(3).tolist()
        if p["kind"] == "arc":
            q["axis"] = unturn(R, p["axis"]).round(3).tolist(); q["pivot"] = unturn(R, p["pivot"]).round(2).tolist()
            q["room"] = unturn(R, p["room"]).round(2).tolist()
        if p["kind"] == "slider":
            q["side"] = side_name(q["dir"]); q["name"] = "Slide " + q["side"]
        out.append(q)
    return out


def sides_in_pull(sides, R):
    """a list of slide sides named in the design (+X ...) as named in the part's pull frame; sides along the pull are dropped"""
    if sides is None or np.allclose(R, np.eye(3)):
        return sides
    out = [side_name(R @ np.array(SIDES[k] if k in SIDES else {"+Z": (0, 0, 1), "-Z": (0, 0, -1)}[k], float)) for k in sides]
    return [k for k in out if k in SIDES]


# arc cores: an undercut no straight slide or lifter reaches can often be freed by a core that swings out round a pivot axis
# (the room behind a carry bar: two cores swing out through the openings above and below it). Searched for each group of faces
# that come out in no direction: pivot axes across the pull (along it would be a twist), on a 1 mm grid round the group.
ARC_MAX_DEG = 100


def rotate(P, a, c, th):
    """points P turned by angle th (radians) about the axis through c along unit vector a"""
    Q = np.asarray(P, float) - c
    return c + Q * np.cos(th) + np.cross(a, Q) * np.sin(th) + np.outer(Q @ a, a) * (1 - np.cos(th))


def _arc_out(b, P, a, c, s, step=np.radians(3)):
    """per point: the angle (radians) after which it can move straight along the pull, swinging round (a, c) the way s; inf if the
    part is in its way first"""
    RI = b.mesh.ray
    out = np.full(len(P), np.inf); alive = np.ones(len(P), bool); cur = P.copy(); th = 0.0
    while th < np.radians(ARC_MAX_DEG) and alive.any():
        nxt = rotate(P, a, c, s * (th + step)); idx = np.where(alive & ~np.isfinite(out))[0]
        if not len(idx):
            break
        d = nxt[idx] - cur[idx]; ln = np.linalg.norm(d, axis=1)
        mv = ln > 1e-6; idx, d, ln = idx[mv], d[mv], ln[mv]        # a point on the pivot does not move
        if not len(idx):
            cur = nxt; th += step; continue
        loc, ri, _ = RI.intersects_location(cur[idx], d / ln[:, None], multiple_hits=False)
        if len(ri):
            dist = np.linalg.norm(loc - cur[idx][ri], axis=1); alive[idx[ri[dist < ln[ri]]]] = False
        cur = nxt; th += step
        idx = np.where(alive & ~np.isfinite(out))[0]
        if len(idx):
            for zd in ((0, 0, 1.0), (0, 0, -1.0)):
                _, r2, _ = RI.intersects_location(cur[idx], np.tile(zd, (len(idx), 1)), multiple_hits=False)
                fr = np.ones(len(idx), bool); fr[r2] = False; out[idx[fr]] = np.minimum(out[idx[fr]], th)
    out[~alive] = np.inf
    return out


def _room_points(b, P, N, F, n=4):
    """points of the steel in front of the faces (from each face point along its normal to the part across, or 6 mm): the arc
    core's own steel, which must swing out whole, not only its skin"""
    loc, ri, _ = b.mesh.ray.intersects_location(P + N * 0.05, N, multiple_hits=False)
    far = np.full(len(P), 6.0)
    if len(ri):
        far[ri] = np.minimum(np.linalg.norm(loc - (P + N * 0.05)[ri], axis=1), 6.0)
    fr = (np.arange(n) + 0.5) / n
    Q = (P[:, None, :] + N[:, None, :] * (0.05 + (far[:, None] - 0.1) * fr[None, :])[:, :, None]).reshape(-1, 3)
    NN = np.zeros((len(P), n, 3)); NN[:, 0] = N           # only the points next to the face are held by it
    return Q, NN.reshape(-1, 3), np.repeat(F, n)


def _arc_search(b, P, N, axes=(0, 1), seeds=()):
    """the pivot (axis index, point) that frees most of the points P (normals N; zero for points away from the faces) swinging one
    way or the other (two cores on one pivot: one each way, meeting behind what traps them). Coarse 2 mm grid on a subset of the
    points, then 0.5 mm round the best. Returns (freed count, axis index, pivot, angle per point for +1, for -1) or None"""
    def score(ax, c, Q, M):
        a = np.eye(3)[ax] if np.isscalar(ax) else np.asarray(ax, float); Rr = Q - c; Rr -= np.outer(Rr @ a, a); o = []
        for s in (1, -1):
            t = s * np.cross(a, Rr); t /= np.maximum(np.linalg.norm(t, axis=1), 1e-9)[:, None]
            bad = np.einsum('ij,ij->i', t, M) < -0.05          # a point on a face would move into it
            x = _arc_out(b, Q, a, c, s); x[bad] = np.inf; o.append(x)
        f = np.isfinite(o[0]) | np.isfinite(o[1])
        return int(f.sum()), o
    sub = np.linspace(0, len(P) - 1, min(48, len(P))).astype(int); Q, M = P[sub], N[sub]
    best = None
    # the stuck face's own bend (a torus: a bent bore or elbow) names its pivot exactly, whichever way it lies and however far
    # off: tried first, and kept when it frees nearly all the points (the grid only knows axes across the pull, near the face)
    for a, c in seeds:
        n, o = score(a, c, P, N)
        if best is None or n > best[0]:
            best = (n, np.asarray(a, float), np.asarray(c, float), o[0], o[1])
    if best is not None and best[0] >= 0.9 * len(P):
        return best
    lo, hi = P.min(0) - 12, P.max(0) + 12; cand = []
    for ax in axes:
        u, v = [k for k in range(3) if k != ax]
        for cu in np.arange(lo[u], hi[u], 2.0):
            for cv in np.arange(lo[v], hi[v], 2.0):
                c = np.zeros(3); c[u] = cu; c[v] = cv; c[ax] = P[:, ax].mean()
                cand.append((score(ax, c, Q, M)[0], ax, c))
    cand.sort(key=lambda x: -x[0])
    for n0, ax, c0 in cand[:6]:
        if n0 == 0:
            break
        u, v = [k for k in range(3) if k != ax]
        for du in np.arange(-1.5, 1.6, 0.5):
            for dv in np.arange(-1.5, 1.6, 0.5):
                c = c0.copy(); c[u] += du; c[v] += dv
                n, o = score(ax, c, P, N)
                if best is None or n > best[0]:
                    best = (n, np.eye(3)[ax], c, o[0], o[1])
    return best


def bend_seeds(b, faces):
    """(axis, centre) of every torus among the faces: the bend a bent bore's core must swing round"""
    out = []
    try:
        from OCP.BRepAdaptor import BRepAdaptor_Surface
        from OCP.GeomAbs import GeomAbs_Torus
    except Exception:
        return out
    for i in faces:
        try:
            s = BRepAdaptor_Surface(b.faces[i].wrapped)
            if s.GetType() != GeomAbs_Torus:
                continue
            ax = s.Torus().Axis(); d, o = ax.Direction(), ax.Location()
            a = np.array([d.X(), d.Y(), d.Z()]); a /= np.linalg.norm(a)
            if a[np.argmax(np.abs(a))] < 0:
                a = -a
            c = np.array([o.X(), o.Y(), o.Z()])
            if not any(np.allclose(a, x, atol=1e-3) and np.allclose(c, y, atol=1e-2) for x, y in out):
                out.append((a, c))
        except Exception as e:
            log("  bend of face", i, "not read:", e)
    return out


ARC_MIN_SHARE = 0.10   # arc cores are looked for only when this share of the part's area comes out in no direction


def arc_cores(b, C, max_groups=6, max_cores=3, force=False):
    """faces that come out in no direction and that arc cores free: their class becomes "arc" and C["arcs"] lists the cores
    ({axis, pivot, sense, angle (degrees), faces}). Changes C in place; returns the list. The search is slow (about a minute
    a face group), so it runs only when over ARC_MIN_SHARE of the part's area is stuck (the part can't be tooled otherwise),
    or with force."""
    cls = C["cls"]; arcs = C.setdefault("arcs", [])
    nn = [i for i in range(len(b.faces)) if cls[i] == "none"]
    if not nn or b.mesh is None:
        return arcs
    if not force and C["area"][nn].sum() < ARC_MIN_SHARE * C["area"].sum():
        return arcs
    tn = b.mesh.face_normals; tc = b.mesh.triangles_center
    gs = sorted(face_groups(b, nn), key=lambda g: -C["area"][g].sum())[:max_groups]
    for g in gs:
        if C["area"][g].sum() < 2:
            continue
        m = np.concatenate([b.tri_of[i] for i in g]); fid = b.FID[m]
        sel = np.linspace(0, len(m) - 1, min(40, len(m))).astype(int)
        P, N, F = _room_points(b, tc[m][sel], tn[m][sel], fid[sel])
        left = np.ones(len(P), bool); mine = []
        for _ in range(2):                   # a second pivot for what the first leaves, if it frees enough
            if left.sum() < 3:
                break
            best = _arc_search(b, P[left], N[left], seeds=bend_seeds(b, g))
            if best is None or best[0] < max(3, 0.03 * len(P)):
                break
            n, a, c, op, om = best; idx = np.where(left)[0]
            # the two cores meet on one line through the pivot: each takes the points on its side of it (the angle that splits
            # the points so that most are freed by the way their side swings), so their steel never overlaps
            Q = P[idx] - c; Q -= np.outer(Q @ a, a)
            e1 = Q.mean(0); e1 /= max(np.linalg.norm(e1), 1e-9); e2 = np.cross(a, e1)
            phi = np.arctan2(Q @ e2, Q @ e1); fp, fm = np.isfinite(op), np.isfinite(om)
            cuts = np.concatenate([[-np.pi], np.sort(phi) + 1e-6])
            # the +1 way turns towards growing phi, so its core lies on the high side of the cut
            sc = [((phi > t) & fp).sum() + ((phi <= t) & fm).sum() for t in cuts]
            t = cuts[int(np.argmax(sc))]
            for s, o, side in ((1, op, phi > t), (-1, om, phi <= t)):
                f = side & np.isfinite(o)
                if f.sum() >= 3:
                    mine.append({"axis": a, "pivot": c, "sense": s, "pts": idx[f], "ang": o[f], "room": P[idx[f]]})
                left[idx[f]] = False
        log("  stuck faces %s: %d arc cores free %.0f %% of the steel in front of them" % (g[:6], len(mine), 100 * (~left).mean()))
        if not mine or (~left).mean() < 0.85:
            continue
        for i in g:                          # each face to the core that frees most of its points; all its points must be freed
            on = np.where(F == i)[0]
            if len(on) and left[on].mean() > 0.2:
                continue
            k = max(range(len(mine)), key=lambda k: np.isin(mine[k]["pts"], on).sum())
            mine[k].setdefault("faces", []).append(i)
        for a in mine:                       # a face freed by two cores (a ring groove, half each) is listed with both
            a["faces"] = sorted(set(a.get("faces", [])) | {int(x) for x in set(F[a["pts"]]) if (F[a["pts"]] == x).sum() >= 2})
            if not a["faces"]:
                continue
            ang = float(np.degrees(a["ang"].max())) + 6
            arcs.append({"axis": a["axis"].tolist(), "pivot": a["pivot"].round(2).tolist(), "sense": a["sense"],
                         "angle": round(min(ang, ARC_MAX_DEG), 1), "faces": sorted(a["faces"]),
                         "room": a["room"].round(2).tolist()})
            for i in a["faces"]:
                cls[i] = "arc"; C["dirs"][i] = len(arcs) - 1
    if arcs:
        log("%d arc cores free %.0f mm2 that no straight slide reaches" % (len(arcs), sum(C["area"][a["faces"]].sum() for a in arcs)))
    return arcs
