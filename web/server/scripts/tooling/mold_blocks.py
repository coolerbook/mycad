"""Mold blocks as live MitCad features in a tooling master (NAME_tooling.mitcad): box round the shrunk part, the part cut out,
slides taken out where the molding check found them, the rest split at the parting plane into core and cavity, and steel the
split leaves standing alone on the cavity side (inside a hollow part, once the slides are out) given to the core.

    python3 mold_blocks.py TOOLING.mitcad CHECK.json [--body F8.b0] [--plane F11] [--scale 1.5] [--margin MM] [--dry]

CHECK.json is the output of the molding check (web/client/tools/moldcheck.ts) for the same file and body: its pull and its slides
(each with its direction, its faces' depth along it and their height along the pull). The features are grouped as "Mold blocks";
a new run deletes that group first, so the blocks follow a changed part or check. Writes only TOOLING.mitcad itself, and only a
file named *_tooling.mitcad. Needs mitcad-cli on the PATH.

A first version: pull along an axis (slides at right angles to it, along axes too), a flat parting plane, slides as the quarter of
the box facing their side (slides meet on its diagonals) from the deepest face they form out to the box, over the height of their
faces. No lifters, draft on the blocks, cooling, gate or ejectors."""
import json, os, re, subprocess, sys, tempfile

CLEAR = 2.0  # a slide reaches this much above its highest face


SLIDE_LOOKS = ["paint_yellow", "filament_purple", "filament_pink", "filament_brown", "filament_light_blue"]
LIFTER_LOOKS = ["plastic_orange", "filament_grey", "filament_beige"]


class MitCad:
    """MitCad's own headless MCP server (mitcad-cli mcp) over stdio: one open document, command arrays with references."""

    def __init__(self, folder):
        self.p = subprocess.Popen(["mitcad-cli", "mcp", "--workspace", folder], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        self.n = 0
        self.rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "mold_blocks", "version": "1"}})
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
        self.p.stdin.flush()

    def rpc(self, method, params):
        self.n += 1
        self.p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": self.n, "method": method, "params": params}) + "\n")
        self.p.stdin.flush()
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise SystemExit("mitcad-cli mcp stopped")
            m = json.loads(line)
            if m.get("id") == self.n:
                if "error" in m:
                    raise SystemExit(f"{method}: {m['error']}")
                return m["result"]

    def tool(self, name, **args):
        r = self.rpc("tools/call", {"name": name, "arguments": args})
        text = "".join(c.get("text", "") for c in r.get("content", []))
        try:
            out = json.loads(text)
        except ValueError:
            out = text
        if r.get("isError"):
            raise SystemExit(f"{name}: {text[:2000]}")
        return out

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=30)


def bodies(q):
    return q if isinstance(q, list) else q.get("bodies", q)


def axis(v):
    i = max(range(3), key=lambda k: abs(v[k]))
    if abs(abs(v[i]) - 1) > 1e-6:
        raise SystemExit(f"direction {v} is not along an axis: this first version takes only those")
    return i, 1 if v[i] > 0 else -1


def main():
    a = sys.argv[1:]
    if len(a) < 2:
        raise SystemExit(__doc__)
    path, check = os.path.abspath(a[0]), json.load(open(a[1]))
    opt = lambda k, d: a[a.index(k) + 1] if k in a else d
    body, plane, dry = opt("--body", "F8.b0"), opt("--plane", None), "--dry" in a
    # the mold box (Raj 2026-12-21): Mold_Scale times the part across the pull, centred on it; core and cavity each Mold_Scale times
    # the part's height, below and above the parting plane (part 100 x 80 x 50: blocks 150 x 120 x 75 each). --margin MM instead gives
    # the older box: the part plus MM on every side.
    scale, margin = float(opt("--scale", 1.5)), opt("--margin", None)
    if not path.endswith("_tooling.mitcad"):
        raise SystemExit("writes only a tooling master, a file named *_tooling.mitcad")

    # --- what is there: the shrunk body, the parameters, an earlier run's group
    mc = MitCad(os.path.dirname(path))
    doc = mc.tool("document_open", path=os.path.basename(path))["document"]
    Q = lambda q: (lambda r: r.get("result", r) if isinstance(r, dict) else r)(mc.tool("model_query", document=doc, query=q))
    C = lambda c: mc.tool("model_command", document=doc, command=c, hints=False, timeline="none")
    B = {b["uid"]: b for b in bodies(Q({"query": "bodies", "properties": True}))}
    if body not in B:
        raise SystemExit(f"no body {body} in {path}")
    params = {p["name"] for p in Q({"query": "parameters"})}
    tl = Q({"query": "timeline"})
    feats = tl["features"] if isinstance(tl, dict) else tl
    groups = tl.get("groups", []) if isinstance(tl, dict) else []
    ours = re.compile(r"^(MoldBox|Steel|CoreCavitySplit|Core inside|(Slide|Lifter) \d+ (envelope|block|steel|out)|Parting plane from sketch|Core under part (outline|block)|Core under part|Cavity less core|Core with plug|Skirt \d+|Skirt \d+ steel|Cavity less skirt \d+|Core with skirt \d+)$")
    old = [f["uid"] for f in feats if ours.match(f["name"])]
    before = {f["uid"] for f in feats} - set(old)

    pi, ps = axis(check["pull"])
    if pi != 2:
        raise SystemExit("this first version takes a pull along Z only")
    bb = B[body]["bbox"]
    part_at = check.get("setup", {}).get("parting", {})
    pz = part_at["at"][2] if part_at.get("kind") == "plane" else bb["min"][2]
    size = [bb["max"][k] - bb["min"][k] for k in range(3)]
    mid = [(bb["max"][k] + bb["min"][k]) / 2 for k in range(3)]
    if margin is not None:
        lo = [bb["min"][k] - float(margin) for k in range(3)]
        hi = [bb["max"][k] + float(margin) for k in range(3)]
    else:
        lo = [mid[0] - scale * size[0] / 2, mid[1] - scale * size[1] / 2, pz - scale * size[2]]
        hi = [mid[0] + scale * size[0] / 2, mid[1] + scale * size[1] / 2, pz + scale * size[2]]
        if lo[2] > bb["min"][2] or hi[2] < bb["max"][2]:
            raise SystemExit("the part reaches past the mold box's height: give a larger --scale")
    c = [(lo[k] + hi[k]) / 2 for k in range(3)]

    def by_name(tl):
        f = tl["features"] if isinstance(tl, dict) else tl
        return {x["name"]: x["uid"] for x in f}

    # --- 1: the box and each slide's envelope (the quarter of the box on its side), as new bodies
    S = [{"cmd": "delete_feature", "uid": u} for u in reversed(old)]
    if margin is not None and "Mold_Margin" not in params:
        S.append({"cmd": "add_parameter", "name": "Mold_Margin", "expression": f"{float(margin):g} mm", "comment": "steel round the shrunk part on every side"})
    if margin is None:
        if "Mold_Scale" not in params:
            S.append({"cmd": "add_parameter", "name": "Mold_Scale", "expression": f"{scale:g}", "comment": "mold box: times the part across the pull; core and cavity each times its height"})
        else:
            S.append({"cmd": "set_parameter", "name": "Mold_Scale", "value": f"{scale:g}"})
    if plane is None:  # the parting plane: the tooling master's own PartingPlane, else one at the height of the user's flat parting line
        named = {f["name"]: f["uid"] for f in feats}
        part = check.get("setup", {}).get("parting", {})
        if "PartingPlane" in named:
            plane = named["PartingPlane"]
        elif part.get("kind") == "plane":
            S.append({"cmd": "add_feature", "name": "Parting plane from sketch",
                      "def": {"type": "construction_plane", "definition": {"type": "offset", "plane": "xy", "distance": round(part["at"][2], 4)}}})
            plane = "Parting plane from sketch"
        else:
            raise SystemExit("no flat parting plane: give --plane, name a construction plane PartingPlane, or draw a flat Parting line")
    if margin is not None:
        S.append({"cmd": "add_feature", "name": "MoldBox", "def": {"type": "bounding_solid", "bodies": [body], "margin": "Mold_Margin"}})
    else:  # sizes written with Mold_Scale, so the box follows it; a part change is taken up by running this again
        f = lambda v: f"{v:.4f}"
        S.append({"cmd": "add_feature", "name": "MoldBox", "def": {
            "type": "box", "plane": {"origin": [0, 0, round(pz, 4)], "normal": [0, 0, 1]}, "symmetric": True,
            "corner": [f"{f(mid[0])} - {f(size[0])} * Mold_Scale / 2", f"{f(mid[1])} - {f(size[1])} * Mold_Scale / 2"],
            "length": f"{f(size[0])} * Mold_Scale", "width": f"{f(size[1])} * Mold_Scale", "height": f"{f(size[2])} * Mold_Scale * 2",
            "operation": "new_body"}})
    slides = [p for p in check["pieces"] if p["kind"] == "slide" and p["faces"]]
    names = []
    user_slides = [x for x in check.get("setup", {}).get("slides", []) if x.get("own") or x.get("region", {}).get("kind") == "outline"]
    for n, p in enumerate(slides, 1):
        si, ss = axis(p["dir"])
        if si == pi:
            raise SystemExit(f"{p['name']} moves along the pull")
        wi = 3 - pi - si
        # in (s, w): s along the slide's way out, w across; from its deepest face out to the box, between the box's diagonals
        s_in, s_out = p["deepest"], ss * (hi[si] if ss > 0 else lo[si])
        s_c = ss * c[si]
        if s_in <= s_c + 1:
            raise SystemExit(f"{p['name']} reaches past the middle of the box")
        k = (hi[wi] - c[wi]) / (s_out - s_c)
        quad = [(s_out, lo[wi]), (s_out, hi[wi]), (s_in, hi[wi] - (s_out - s_in) * k), (s_in, lo[wi] + (s_out - s_in) * k)]
        pts = []
        for s_, w_ in quad:
            q = [0.0, 0.0, 0.0]
            q[si], q[wi] = ss * s_, w_
            pts.append([round(q[0], 4), round(q[1], 4)])
        inside = [round(sum(x[0] for x in pts) / 4, 4), round(sum(x[1] for x in pts) / 4, 4)]
        z0, z1 = max(p["alongPull"][0], lo[2]), min(p["alongPull"][1] + CLEAR, hi[2])
        nm = f"Slide {n}"
        names.append((nm, p["name"]))
        sk = {"ref": f"sk{n}.uid"}
        own = user_slides[n - 1] if n - 1 < len(user_slides) else None
        if own and own.get("region", {}).get("kind") == "outline" and axis(own["dir"]) == (si, ss):
            # the user's own outline (Raj 2026-12-21): the slide is that shape, from its deepest face straight out to the box,
            # never wider or higher than drawn (no box quarter, no diagonals)
            skp, uv = ("yz", lambda q: [-q[2], q[1]]) if si == 0 else ("xz", lambda q: [q[0], -q[2]])
            o = [[round(x, 4) for x in uv(q)] for q in own["region"]["pts"]]
            a_, b_ = (s_in, hi[si]) if ss > 0 else (lo[si], -s_in)
            S.append({"cmd": "sketch.create", "name": f"{nm} envelope", "plane": skp, "as": f"sk{n}"})
            for j in range(len(o)):
                st = o[0] if j == 0 else {"ref": f"o{n}_{j - 1}.end"}
                en = {"ref": f"o{n}_0.start"} if j == len(o) - 1 else o[j + 1]
                S.append({"cmd": "sketch.add_line", "sketch": sk, "start": st, "end": en, "as": f"o{n}_{j}"})
            inside = [round(sum(q[0] for q in o) / len(o), 4), round(sum(q[1] for q in o) / len(o), 4)]
            S.append({"cmd": "add_feature", "name": f"{nm} block",
                      "def": {"type": "extrude", "profiles": [{"sketch": sk, "point": inside}], "start": {"type": "offset", "offset": round(a_, 4)},
                              "extent": {"type": "distance", "distance": round(b_ - a_, 4)}, "operation": "new_body"}})
            continue
        S += [
            {"cmd": "sketch.create", "name": f"{nm} envelope", "plane": "xy", "as": f"sk{n}"},
            {"cmd": "sketch.add_line", "sketch": sk, "start": pts[0], "end": pts[1], "as": f"a{n}"},
            {"cmd": "sketch.add_line", "sketch": sk, "start": {"ref": f"a{n}.end"}, "end": pts[2], "as": f"b{n}"},
            {"cmd": "sketch.add_line", "sketch": sk, "start": {"ref": f"b{n}.end"}, "end": pts[3], "as": f"c{n}"},
            {"cmd": "sketch.add_line", "sketch": sk, "start": {"ref": f"c{n}.end"}, "end": {"ref": f"a{n}.start"}},
            {"cmd": "add_feature", "name": f"{nm} block",
             "def": {"type": "extrude", "profiles": [{"sketch": sk, "point": inside}], "start": {"type": "offset", "offset": round(z0, 4)},
                     "extent": {"type": "distance", "distance": round(z1 - z0, 4)}, "operation": "new_body"}},
        ]
    # lifters: the core's steel inside each lifter's outline (seen along the pull), through the whole core from its bottom (the
    # ejector side, where the rod is driven) up to the part (Raj 2026-12-21: drawn that way in the sample); straight, no angle yet
    info = {l["id"]: l for l in check.get("lifters", [])}
    lifts = []
    for n, l in enumerate(check["setup"].get("lifters", []), 1):
        foot = [[round(q[0], 4), round(q[1], 4)] for q in l.get("foot", [])]
        i = info.get(l["id"])
        if len(foot) < 3 or not i:
            continue
        z0 = lo[2]
        nm = f"Lifter {n}"
        lifts.append((nm, i))
        sk = {"ref": f"lk{n}.uid"}
        S.append({"cmd": "sketch.create", "name": f"{nm} envelope", "plane": "xy", "as": f"lk{n}"})
        for j in range(len(foot)):
            st = foot[0] if j == 0 else {"ref": f"l{n}_{j - 1}.end"}
            en = {"ref": f"l{n}_0.start"} if j == len(foot) - 1 else foot[j + 1]
            S.append({"cmd": "sketch.add_line", "sketch": sk, "start": st, "end": en, "as": f"l{n}_{j}"})
        inside = [round(sum(q[0] for q in foot) / len(foot), 4), round(sum(q[1] for q in foot) / len(foot), 4)]
        S.append({"cmd": "add_feature", "name": f"{nm} block",
                  "def": {"type": "extrude", "profiles": [{"sketch": sk, "point": inside}], "start": {"type": "offset", "offset": round(z0, 4)},
                          "extent": {"type": "distance", "distance": round(hi[2] - z0, 4)}, "operation": "new_body"}})
    if dry:
        print(json.dumps(S, indent=1))
        return
    C(S)
    U = by_name(Q({"query": "timeline"}))
    box = U["MoldBox"] + ".b0"
    plane = U.get(plane, plane)

    # --- 2: the part out of the box; each slide is its envelope's share of that steel, and leaves the rest
    S = [{"cmd": "add_feature", "name": "Steel", "def": {"type": "combine", "target": box, "tools": [body], "operation": "cut", "keep_tools": True}}]
    for nm, _ in names:
        e = U[f"{nm} block"] + ".b0"
        S += [
            {"cmd": "add_feature", "name": f"{nm} steel", "def": {"type": "combine", "target": e, "tools": [box], "operation": "intersect", "keep_tools": True}},
            {"cmd": "add_feature", "name": f"{nm} out", "def": {"type": "combine", "target": box, "tools": [e], "operation": "cut", "keep_tools": True}},
        ]
    S.append({"cmd": "add_feature", "name": "CoreCavitySplit", "def": {"type": "split_body", "bodies": [box], "tool": plane}})
    C(S)
    r = {"q": [Q({"query": "timeline"}), Q({"query": "bodies", "properties": True})]}
    U.update(by_name(r["q"][0]))

    # --- 3: the steel on each side of the plane; a piece on the cavity side that does not reach the box's top stands on the core
    split = [b for b in bodies(r["q"][1]) if b["uid"] == box or b["uid"].startswith(U["CoreCavitySplit"] + ".")]
    top = hi[2]
    below = [b for b in split if b["bbox"]["max"][2] < top - 1e-3 and b["bbox"]["min"][2] <= lo[2] + 1e-3]
    above = [b for b in split if b not in below]
    core = below[0]["uid"] if below else None
    cav = [b for b in above if b["bbox"]["max"][2] >= top - 1e-3]
    loose = [b for b in above if b not in cav]
    if not core or len(cav) != 1:
        raise SystemExit(f"the split gave an unexpected set of pieces: {[(b['uid'], b['bbox']) for b in split]}")
    outline = check.get("setup", {}).get("parting", {}).get("outline")
    plug = []
    if not loose and outline:
        # the steel under the part, inside its outline seen along the pull, is the core's even where it reaches the cavity side through
        # an opening in the wall (Raj's rim notch, 2026-12-21): a prism of the user's closed parting line from the plane to the part's
        # top is taken out of the cavity and joined to the core, so the parting line follows the part's outer edge up and down
        o = [[round(q[0], 4), round(q[1], 4)] for q in outline]
        C2 = [{"cmd": "sketch.create", "name": "Core under part outline", "plane": "xy", "as": "cuo"}]
        for j in range(len(o)):
            st = o[0] if j == 0 else {"ref": f"cu{j - 1}.end"}
            en = {"ref": "cu0.start"} if j == len(o) - 1 else o[j + 1]
            C2.append({"cmd": "sketch.add_line", "sketch": {"ref": "cuo.uid"}, "start": st, "end": en, "as": f"cu{j}"})
        C2.append({"cmd": "add_feature", "name": "Core under part block", "def": {
            "type": "extrude", "profiles": [{"sketch": {"ref": "cuo.uid"}, "point": [round(sum(q[0] for q in o) / len(o), 4), round(sum(q[1] for q in o) / len(o), 4)]}],
            "start": {"type": "offset", "offset": round(pz, 4)}, "extent": {"type": "distance", "distance": round(bb["max"][2] - pz, 4)}, "operation": "new_body"}})
        C(C2)
        cub = by_name(Q({"query": "timeline"}))["Core under part block"] + ".b0"
        C([{"cmd": "add_feature", "name": "Core under part", "def": {"type": "combine", "target": cub, "tools": [cav[0]["uid"]], "operation": "intersect", "keep_tools": True}},
           {"cmd": "add_feature", "name": "Cavity less core", "def": {"type": "combine", "target": cav[0]["uid"], "tools": [cub], "operation": "cut", "keep_tools": True}},
           {"cmd": "add_feature", "name": "Core with plug", "def": {"type": "combine", "target": core, "tools": [cub], "operation": "join"}}])
        U2 = by_name(Q({"query": "timeline"}))
        plug = [U2[n] for n in ("Core under part outline", "Core under part block", "Core under part", "Cavity less core", "Core with plug")]
        # the skirt (Raj 2026-12-21): where the plug shows through an opening in the wall, its face on the outline's side is the parting
        # surface there; it runs on straight out to the block's edge, taken out of the cavity and given to the core
        sides = [f["names"][0] for f in Q({"query": "faces", "body": core}) if f.get("surface") == "plane"
                 and any(nm.startswith(U2["Core under part block"] + ":side") for nm in f["names"])]
        far = round(2 * max(hi[k] - lo[k] for k in range(3)), 4)
        for k, face in enumerate(sides, 1):
            C([{"cmd": "add_feature", "name": f"Skirt {k}", "def": {"type": "extrude", "profile_face": {"body": core, "face": face},
                                                                     "extent": {"type": "distance", "distance": far}, "operation": "new_body"}}])
            sk_ = by_name(Q({"query": "timeline"}))[f"Skirt {k}"] + ".b0"
            C([{"cmd": "add_feature", "name": f"Skirt {k} steel", "def": {"type": "combine", "target": sk_, "tools": [cav[0]["uid"]], "operation": "intersect", "keep_tools": True}},
               {"cmd": "add_feature", "name": f"Cavity less skirt {k}", "def": {"type": "combine", "target": cav[0]["uid"], "tools": [sk_], "operation": "cut", "keep_tools": True}},
               {"cmd": "add_feature", "name": f"Core with skirt {k}", "def": {"type": "combine", "target": core, "tools": [sk_], "operation": "join"}}])
            U2 = by_name(Q({"query": "timeline"}))
            plug += [U2[n] for n in (f"Skirt {k}", f"Skirt {k} steel", f"Cavity less skirt {k}", f"Core with skirt {k}")]
    S = []
    if loose:
        S.append({"cmd": "add_feature", "name": "Core inside", "def": {"type": "combine", "target": core, "tools": [b["uid"] for b in loose], "operation": "join"}, "as": "ci"})
    S += [{"cmd": "rename_body", "uid": core, "name": "Core"}, {"cmd": "rename_body", "uid": cav[0]["uid"], "name": "Cavity"}]
    for nm, _ in names:
        S.append({"cmd": "rename_body", "uid": U[f"{nm} block"] + ".b0", "name": nm})
    refs = ([{"ref": "ci.uid"}] if loose else []) + plug
    for k, (nm, _) in enumerate(lifts):
        e = U[f"{nm} block"] + ".b0"
        S += [
            {"cmd": "add_feature", "name": f"{nm} steel", "def": {"type": "combine", "target": e, "tools": [core], "operation": "intersect", "keep_tools": True}, "as": f"ls{k}"},
            {"cmd": "add_feature", "name": f"{nm} out", "def": {"type": "combine", "target": core, "tools": [e], "operation": "cut", "keep_tools": True}, "as": f"lo{k}"},
            {"cmd": "rename_body", "uid": e, "name": nm},
        ]
        refs += [{"ref": f"ls{k}.uid"}, {"ref": f"lo{k}.uid"}]
    new = [x["uid"] for x in (r["q"][0]["features"] if isinstance(r["q"][0], dict) else r["q"][0]) if x["uid"] not in before]
    # colours and see-through steel, so the part and the moving pieces show inside the core and cavity (Raj 2026-12-21)
    look = lambda u, ap, see=False: [{"cmd": "set_body_appearance", "uid": u, "appearance": ap}, {"cmd": "set_body_transparent", "uid": u, "transparent": see}]
    S += look(core, "paint_blue", True) + look(cav[0]["uid"], "paint_green", True) + look(body, "plastic_red")
    for k, (nm, _) in enumerate(names):
        S += look(U[f"{nm} block"] + ".b0", SLIDE_LOOKS[k % len(SLIDE_LOOKS)])
    for k, (nm, _) in enumerate(lifts):
        S += look(U[f"{nm} block"] + ".b0", LIFTER_LOOKS[k % len(LIFTER_LOOKS)])
    S += [{"cmd": "set_body_visible", "uid": u, "visible": False} for u, b in B.items() if b.get("component") not in (None, "C0") and u != body]
    S += [{"cmd": "set_feature_visible", "uid": U[n], "visible": False} for n in ("Parting plane from sketch",) if n in U]
    S.append({"cmd": "group_features", "features": new + refs, "name": "Mold blocks"})
    C(S)
    out = [{"uid": b["uid"], "name": b["name"], "volume_cm3": round(b.get("volume", 0) / 1000, 1)} for b in bodies(Q({"query": "bodies", "properties": True}))]
    mc.tool("document_save", document=doc, path=os.path.basename(path), overwrite=True)
    mc.tool("document_close", document=doc)
    mc.close()
    print(json.dumps({"slides": names, "lifters": [(nm, i["state"], i["note"]) for nm, i in lifts], "bodies": out}, indent=1))


if __name__ == "__main__":
    main()
