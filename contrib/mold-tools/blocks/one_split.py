#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""The whole mold split in one MitCad Boundary Fill: the steel box, the part, the slides' and lifters' envelopes and the parting plane
divide space once, every closed region goes to one tool piece by simple rules, and the regions become bodies.

    python3 one_split.py NAME_tooling.mitcad CHECK.json OUT_tooling.mitcad [--body F2.b0]

This is the way we suggest MitCad does it natively: one division, no chain of booleans, blocks that share their faces and add up
to the box by construction. mold_blocks.py is the older chain; it also has the clearances, stepped lifters and skirts this one lacks.
Reads NAME_tooling.mitcad, writes OUT_tooling.mitcad. The rules, in this order (a region is a point that MitCad gives inside it):
  inside the part                      the part, no steel
  inside slide N's envelope            slide N, as far as the slide's shut-off (below); behind it the later rules decide
  inside lifter N's envelope           lifter N
  below the parting plane              core
  above it, reaching the box's sides   cavity
  above it, closed in by the part      core (the steel inside a hollow part)
The shut-off of a slide that reaches through a wall is the plane of that wall's inner face: where the slide ends and the core begins.
Only flat walls so far. A curved wall needs the face's own surface carried over the opening (Boundary Fill takes surfaces too).
"""
import json, os, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mold_blocks import LIFTER_LOOKS, SLIDE_LOOKS, MitCad, bodies  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


mid = lambda f: [(f["bbox"]["min"][k] + f["bbox"]["max"][k]) / 2 for k in range(3)]


def shut_offs(check, faces):
    """for each slide that goes through a flat wall: the wall's inner face, which looks away from the slide's way out and has the
    slide's own faces ending on it"""
    faces = faces if isinstance(faces, list) else faces["faces"]
    by = {n: f for f in faces for n in f["names"]}
    out = {}
    for n, p in enumerate([p for p in check["pieces"] if p["kind"] == "slide" and p["faces"]], 1):
        d = p["dir"]
        k = max(range(3), key=lambda i: abs(d[i]))
        own = [by[x]["bbox"] for x in p["faces"] if x in by]
        end = min(min(b["min"][k] * d[k], b["max"][k] * d[k]) for b in own)
        lo, hi = [min(b["min"][i] for b in own) for i in range(3)], [max(b["max"][i] for b in own) for i in range(3)]
        for f in faces:
            if f.get("surface") != "plane" or sum(a * b for a, b in zip(f["normal"], d)) > -0.7:
                continue
            b = f["bbox"]
            near = min(abs(b["min"][k] * d[k] - end), abs(b["max"][k] * d[k] - end)) < 1.0
            if near and all(b["min"][i] <= lo[i] + 1e-6 and b["max"][i] >= hi[i] - 1e-6 for i in range(3) if i != k):
                out[f"Slide {n}"] = f
    return out


def main():
    a = sys.argv[1:]
    if len(a) < 3:
        raise SystemExit(__doc__)
    src, check, out = os.path.abspath(a[0]), a[1], os.path.abspath(a[2])
    part = a[a.index("--body") + 1] if "--body" in a else "F2.b0"
    if not out.endswith("_tooling.mitcad") or out == src or os.path.dirname(out) != os.path.dirname(src):
        raise SystemExit("OUT is another file named *_tooling.mitcad in the same folder")
    # the box, the parting plane and the envelopes: the commands mold_blocks.py starts with
    r = subprocess.run([sys.executable, os.path.join(HERE, "mold_blocks.py"), src, check, "--body", part, "--dry"], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(r.stderr.strip() or r.stdout)
    start = json.loads(r.stdout)

    mc = MitCad(os.path.dirname(src))
    doc = mc.tool("document_open", path=os.path.basename(src))["document"]
    Q = lambda q: (lambda x: x.get("result", x) if isinstance(x, dict) else x)(mc.tool("model_query", document=doc, query=q))
    C = lambda c: mc.tool("model_command", document=doc, command=c, hints=False, timeline="none")
    uids = lambda: {f["name"]: f["uid"] for f in Q({"query": "timeline"})["features"]}
    C(start)
    U = uids()
    plane = U.get("PartingPlane") or U["Parting plane from sketch"]
    box = U["MoldBox"] + ".b0"
    env = {n[: -len(" block")]: u + ".b0" for n, u in U.items() if n.endswith(" block")}  # "Slide 1", "Lifter 1", ...
    order = sorted(env, key=lambda n: (n.startswith("Lifter"), int(n.split()[-1])))        # slides first, as they leave first
    shut = shut_offs(json.load(open(check)), Q({"query": "faces", "body": part, "geometry": True}))
    planes = [plane] + [{"body": part, "face": f["names"][0]} for f in shut.values()]
    regions = Q({"query": "boundary_regions", "tools": [box, part, *env.values()], "planes": planes, "points": []})["regions"]
    points = [x["point"] for x in regions]
    inside = lambda tool: ["region" in p for p in Q({"query": "boundary_regions", "tools": [tool], "planes": [], "points": points})["places"]]
    in_box, in_part, held = inside(box), inside(part), {n: inside(env[n]) for n in order}
    bb = {b["uid"]: b["bbox"] for b in bodies(Q({"query": "bodies", "properties": True}))}
    height = next(float(c["def"]["plane"]["origin"][2]) for c in start if c.get("name") == "MoldBox")
    reaches = lambda x: any(abs(x[s][k] - bb[box][s][k]) < 1e-3 for s in ("min", "max") for k in (0, 1))
    pieces = {}
    for i, x in enumerate(regions):
        if not in_box[i] or in_part[i]:
            continue
        behind = lambda n: n in shut and sum((points[i][k] - mid(shut[n])[k]) * shut[n]["normal"][k] for k in range(3)) > 0
        who = next((n for n in order if held[n][i] and not behind(n)), None) or ("Core" if points[i][2] < height or not reaches(x) else "Cavity")
        pieces.setdefault(who, []).append(points[i])
    names = [n for n in ["Cavity", "Core", *order] if n in pieces]
    cells = [(n, p) for n in names for p in pieces[n]]
    C([{"cmd": "add_feature", "name": "Mold split", "def": {"type": "boundary_fill", "tools": [box, part, *env.values()], "planes": planes,
                                                            "cells": [p for _, p in cells], "operation": "new_body"}}])
    fill = uids()["Mold split"]
    first = {}
    for n in names:
        ids = [f"{fill}.b{i}" for i, (m, _) in enumerate(cells) if m == n]
        first[n] = ids[0]
        if ids[1:]:
            C([{"cmd": "add_feature", "name": f"{n} joined", "def": {"type": "combine", "target": ids[0], "tools": ids[1:], "operation": "join"}}])
    B = {b["uid"]: b for b in bodies(Q({"query": "bodies", "properties": True}))}
    steel = B[box]["volume"] - B[part]["volume"]
    total = sum(B[first[n]]["volume"] for n in names)
    C([{"cmd": "rename_body", "uid": first[n], "name": n} for n in names])
    look = {"Cavity": ("filament_green", True), "Core": ("filament_blue", True)}
    S = [{"cmd": "set_body_visible", "uid": u, "visible": False} for u in B if u != part and u not in first.values()]
    for i, n in enumerate(names):
        ap, see = look.get(n) or ((LIFTER_LOOKS if n.startswith("Lifter") else SLIDE_LOOKS)[int(n.split()[-1]) % 3], False)
        S += [{"cmd": "set_body_appearance", "uid": first[n], "appearance": ap}, {"cmd": "set_body_transparent", "uid": first[n], "transparent": see}]
    C(S)
    if os.path.exists(out):
        os.remove(out)
    mc.tool("document_save", document=doc, path=os.path.basename(out))
    mc.close()
    print(json.dumps({"regions": len(regions), "cm3": {n: round(B[first[n]]["volume"] / 1000, 3) for n in names},
                      "box_minus_part_cm3": round(steel / 1000, 3), "missing_mm3": round(steel - total, 3)}, indent=1))


if __name__ == "__main__":
    main()
