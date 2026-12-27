#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Read the user's tooling sketches from a tooling master and write the molding check's setup (SETUP.json for check/check.ts).
The user decides: what they drew is used as drawn, and the drafts as they are; the check infers the slides, lifters, core and
cavity those drafts call for wherever the user drew nothing.

  sketch_setup.py NAME_tooling.mitcad SETUP.json [--body F2.b0] [--part-changed]

Sketch names (any plane, any case; words are enough: "main parting line", "Slider", "Slide 2 -Y", "Lifter 1 +Y"; the part's
own edges MitCad shows in a sketch are left out; sketches of one slide name and direction are one slide, its largest outline used):
  Parting line   the line(s) where core and cavity meet, drawn where the part shows it (e.g. a side view at the rim's height).
                 Flat and square to the pull: a parting plane at that height; otherwise the line is used as drawn.
  Pull           optional: one line from the core side to the cavity side; else the check takes the pull it finds.
  Slide N        closed outline round what slide N forms, drawn on a plane facing the slide's way out (yz for X, xz for Y);
                 without a direction it moves out of the part on the side the outline lies.
  Lifter N       closed outline round the undercut, seen along the pull (xy for a Z pull); without a direction it slips toward
                 the middle of the part, away from its nearest side.
Sketches come first; the check tries each on the part as it is now and takes the geometry's answer where one no longer fits or none
is drawn. For that each sketch carries the part features made after it (older): it was drawn on an older shape.
--part-changed: the linked part was just updated (linkcheck.py update), so every sketch is older than the part."""
import json, math, os, re, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from mold_blocks import MitCad  # noqa: E402

AX = {"+X": [1, 0, 0], "-X": [-1, 0, 0], "+Y": [0, 1, 0], "-Y": [0, -1, 0], "+Z": [0, 0, 1], "-Z": [0, 0, -1]}


def to3(fr, uv):
    return [fr["origin"][k] + uv[0] * fr["x_axis"][k] + uv[1] * fr["y_axis"][k] for k in range(3)]


def curve_pts(e):
    g = e.get("geometry", {})
    if e["type"] == "line":
        return [g["start"], g["end"]]
    if "center" in g and "radius" in g:
        c, r = g["center"], g["radius"]
        a0, a1 = g.get("start_angle", 0.0), g.get("end_angle", 2 * math.pi)
        if a1 <= a0:
            a1 += 2 * math.pi
        n = max(8, int(24 * (a1 - a0) / (2 * math.pi)))
        return [[c[0] + r * math.cos(a0 + (a1 - a0) * i / n), c[1] + r * math.sin(a0 + (a1 - a0) * i / n)] for i in range(n + 1)]
    if "start" in g and "end" in g:
        return [g["start"], g["end"]]
    return []


def chain(segs):
    """join curves end to end into one path (outline), in 2D sketch coordinates"""
    segs = [s for s in segs if len(s) >= 2]
    if not segs:
        return []
    near = lambda a, b: abs(a[0] - b[0]) + abs(a[1] - b[1]) < 1e-4
    path, rest = list(segs[0]), segs[1:]
    while rest:
        for i, s in enumerate(rest):
            if near(s[0], path[-1]):
                path += s[1:]; break
            if near(s[-1], path[-1]):
                path += s[::-1][1:]; break
        else:
            break
        rest.pop(i)
    if len(path) > 2 and near(path[0], path[-1]):
        path.pop()
    return path


def main():
    a = sys.argv[1:]
    if len(a) < 2 or not a[0].endswith("_tooling.mitcad"):
        raise SystemExit(__doc__)
    opt = lambda k, d=None: a[a.index(k) + 1] if k in a else d
    path, out, body, changed = a[0], a[1], opt("--body"), "--part-changed" in a
    mc = MitCad(os.path.dirname(os.path.abspath(path)))
    doc = mc.tool("document_open", path=os.path.basename(path))["document"]
    Q = lambda q: mc.tool("model_query", document=doc, query=q)["result"]
    tlq = Q({"query": "timeline"})
    tl = tlq["features"]
    ours = {u for g in tlq.get("groups", []) if g.get("name") == "Mold blocks" for u in g.get("features", [])}  # mold_blocks.py's own sketches
    bodies = Q({"query": "bodies", "properties": True})
    bodies = bodies if isinstance(bodies, list) else bodies["bodies"]
    if body is None:  # the tooling master's own copy: the first body of its own (top) component
        own = [b for b in bodies if not b.get("component") or b.get("component") == "C0"]
        body = (own or bodies)[0]["uid"]
    bb = next(b for b in bodies if b["uid"] == body)["bbox"]
    mid = [(bb["min"][k] + bb["max"][k]) / 2 for k in range(3)]
    setup = {"slides": [], "lifters": []}
    got = []
    marker = tlq.get("marker", len(tl))

    def older(i):
        """the part features made after sketch number i: it was drawn on an older shape"""
        out = ["the linked part"] if changed or tl[i].get("notices") else []
        return out + [f["name"] for f in tl[i + 1:marker] if f["uid"] not in ours and not f.get("suppressed") and f.get("status") != "rolled_back"
                      and f.get("type") != "sketch" and not f.get("type", "").startswith("construction")]

    for at, f in enumerate(tl):
        if f.get("type") != "sketch" or f.get("suppressed") or f["uid"] in ours or re.search(r" (envelope|outline)$", f["name"]):
            continue
        nm = f["name"].strip()
        way = (re.search(r"([+-][xyz])\s*$", nm, re.I) or [None, ""])[1].upper()
        low = nm.lower()
        kind = "parting line" if "parting" in low else "pull" if re.match(r"^pull\b", low) else \
            "slide" if re.search(r"\bslider?s?\b", low) else "lifter" if re.search(r"\blifters?\b", low) else None
        if not kind:
            continue
        sk = Q({"query": "sketch", "uid": f["uid"]})
        fr = sk["frame"]
        # the user's own curves: not construction, not the part's edges MitCad shows in the sketch (reference)
        segs = [curve_pts(e) for e in sk["entities"] if e["type"] != "point" and not e.get("construction") and not e.get("reference")]
        if not segs:
            continue
        got.append(f["name"])
        if kind == "parting line":
            pts = [to3(fr, p) for s in segs for p in s]
            setup["_parting_pts"] = setup.get("_parting_pts", []) + pts
            setup["_parting_view"] = fr["normal"]
            setup["_parting_who"] = {"name": nm, "older": older(at)}
            ring = chain(segs)
            if len(ring) >= 3:  # a closed parting line: the part's outline seen along the pull
                setup["_parting_outline"] = [to3(fr, p) for p in ring]
        elif kind == "pull":
            s = segs[0]
            p0, p1 = to3(fr, s[0]), to3(fr, s[-1])
            d = [p1[k] - p0[k] for k in range(3)]
            n = math.sqrt(sum(x * x for x in d))
            setup["pull"] = [x / n for x in d]
        elif kind.startswith("slide"):
            pts = [to3(fr, p) for p in chain(segs)]
            if way:
                d = AX[way]
            else:
                c = [sum(p[k] for p in pts) / len(pts) for k in range(3)]
                n = fr["normal"]
                d = n if sum((c[k] - mid[k]) * n[k] for k in range(3)) >= 0 else [-x for x in n]
            d = [round(x, 6) for x in d]
            area = abs(sum(p[0] * q[1] - q[0] * p[1] for p, q in zip(chain(segs), chain(segs)[1:] + chain(segs)[:1]))) / 2
            same = next((x for x in setup["slides"] if x["_name"] == nm.lower() and x["dir"] == d), None)
            if same:
                same["_from"].append(f["uid"])
                if area > same["_area"]:
                    same.update(region={"kind": "outline", "pts": pts}, _area=area, older=older(at))
            else:
                setup["slides"].append({"id": f"sk{f['uid']}", "dir": d, "region": {"kind": "outline", "pts": pts}, "own": True, "name": nm, "older": older(at),
                                        "_name": nm.lower(), "_area": area, "_from": [f["uid"]]})
        else:
            pts = [to3(fr, p) for p in chain(segs)]
            if way:
                d = AX[way]
            else:  # away from the part's nearest side, across the pull (Z for now)
                c = [sum(p[k] for p in pts) / len(pts) for k in range(3)]
                gaps = [(c[k] - bb["min"][k], [1 if j == k else 0 for j in range(3)]) for k in range(2)] + \
                       [(bb["max"][k] - c[k], [-1 if j == k else 0 for j in range(3)]) for k in range(2)]
                d = min(gaps)[1]
            setup["lifters"].append({"id": f"sk{f['uid']}", "dir": d, "foot": pts, "by": "sketch", "own": True, "name": nm, "older": older(at)})
    used = [{"slide": n, "dir": x["dir"], "sketches": x.pop("_from")} for n, x in enumerate(setup["slides"], 1)]
    for x in setup["slides"]:
        x.pop("_name"), x.pop("_area")
    mc.tool("document_close", document=doc, discard=True)
    mc.close()
    pp = setup.pop("_parting_pts", None)
    view = setup.pop("_parting_view", None)
    who = setup.pop("_parting_who", {})
    setup.pop("_parting_outline", None) if not pp else None
    if pp:
        pull = setup.get("pull", [0, 0, 1])
        h = [sum(p[k] * pull[k] for k in range(3)) for p in pp]
        if max(h) - min(h) < 1e-3:
            setup["parting"] = {"kind": "plane", "at": [pull[k] * h[0] for k in range(3)], "n": pull}
            if setup.get("_parting_outline"):
                setup["parting"]["outline"] = setup["_parting_outline"]
        else:
            setup["parting"] = {"kind": "sketch", "view": view, "pts": pp}
        setup["parting"].update(who)
    # always: what the user drew is kept, and what their drafts still leave locked is inferred
    setup["suggest"] = True
    setup.pop("_parting_outline", None)
    json.dump(setup, open(out, "w"), indent=1)
    print(json.dumps({"body": body, "sketches": got, "parting": setup.get("parting", {}).get("kind", "from the geometry"),
                      "slides": used, "lifters": len(setup["lifters"]), "suggests_the_rest": setup["suggest"]}))


if __name__ == "__main__":
    main()
