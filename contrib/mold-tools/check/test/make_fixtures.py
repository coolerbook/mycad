# SPDX-License-Identifier: MIT
"""Test parts for mold.test.ts, meshed face by face like the viewer's own mesh. Run: cadpy make_fixtures.py  (writes mold_fixtures.json)"""
import json, os
from build123d import *

def mesh(part, tol=0.05, ang=0.2):
    P, N, I, F = [], [], [], []
    for f in part.faces():
        v, t = f.tessellate(tol, ang)
        n0 = len(P) // 3
        start = len(I) // 3
        for p in v:
            P += [round(x, 5) for x in p]
            try:
                n = f.normal_at(p)
            except Exception:
                n = f.normal_at()
            N += [round(x, 4) for x in n]
        for a, b, c in t:
            u, w = v[b] - v[a], v[c] - v[a]
            m = (v[a] + v[b] + v[c]) / 3
            if u.cross(w).dot(f.normal_at(m)) < 0:
                b, c = c, b
            I += [a + n0, b + n0, c + n0]
        F.append({"triStart": start, "triCount": len(I) // 3 - start})
    return {"positions": P, "normals": N, "indices": I, "faces": F}

def cap(draft=0):
    """60 x 40 x 20 cap, open below, 2 mm wall"""
    o = extrude(Rectangle(60, 40), 20, taper=draft)
    i = extrude(Rectangle(56, 36), 18, taper=draft)
    return o - i

box = cap()
win = box - Pos(0, -20, 10) * Box(10, 10, 6)                      # window in the front wall: 10 wide, z 7..13
both = win - Pos(0, 20, 10) * Box(10, 10, 6)                      # and one in the back wall
boss = win + Pos(15, 0, 9) * Cylinder(5, 18)                      # solid 10 mm boss up to the ceiling
slot = box - Pos(0, -20, 5) * Box(12, 10, 10)                       # slot in the front wall, open at the bottom
rod = Rot(0, 90, 0) * Cylinder(10, 50)                            # round bar along X
clip = box + Pos(27, 0, 6) * Box(4, 8, 2)                          # catch on the inside of the +X wall, 3 mm deep, z 5..7
arch = box - Pos(0, 0, -36) * Rot(90, 0, 0) * Cylinder(42, 60)        # its lower edge rises to 6 mm in an arch, front and back
step = box - Pos(15, 0, 3) * Box(30, 60, 6)                         # its lower edge is 6 mm higher for x > 0
half = Pos(0, 0, 10) * extrude(Rectangle(60, 40), 10, taper=4)
waist = half + mirror(half, Plane.XY.offset(10)) - Box(52, 32, 32)       # leans in both ways from z 10, open below
sealed = box + Pos(0, 0, 13) * Box(16, 16, 10) - Pos(0, 0, 13) * Box(8, 8, 5)  # a closed void in a block under the ceiling
fix = {"waist": waist, "sealed": sealed, "arch": arch, "step": step, "cap": box, "clip": clip,  "window": win, "both": both, "boss": boss, "slot": slot, "drafted": cap(2), "rod": rod}
json.dump({k: mesh(v) for k, v in fix.items()}, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "mold_fixtures.json"), "w"), separators=(",", ":"))
