#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Keeps a tooling design (.mitcad) in step with the part it is linked to.

A tooling design links the part, copies it once (derive), scales the copy for shrinkage and builds the parting line, slides and
blocks on that copy. When the part changes, MitCad follows what it can. This tool finds what it could not follow, or followed wrongly.

  linkcheck.py check   TOOLING.mitcad [--baseline FILE] [--json OUT.json]   report only, writes no design
  linkcheck.py update  TOOLING.mitcad OUT.mitcad [--baseline FILE] [--json OUT.json]
                       the same, with every reference the tool can find again put right, saved as a NEW file in the same folder
  linkcheck.py convert TOOLING.mitcad OUT.mitcad   edges projected into sketches go through a linked curve, which follows the part
  linkcheck.py resin   TOOLING.mitcad OUT.mitcad --name RESIN [--supplier WHO] --shrinkage PERCENT
                       the molding resin and its shrinkage as parameters that drive the scale, with the part's own material beside them
  linkcheck.py accept  TOOLING.mitcad   keeps a copy (NAME.accepted.mitcad) as the state the next check compares with

The baseline is the tooling as last accepted: --baseline, else NAME.accepted.mitcad, else the file as it was saved (MitCad's desktop
application reads links again when it opens a design, so accept before opening it there). Exit code: 0 nothing to do, 1 needs a look, 2 failed.
Needs only Python 3.9 and mitcad-cli (env MITCAD_CLI). Inputs are never written.
"""
import argparse, json, math, os, re, shutil, subprocess, sys, tempfile

CLI = os.environ.get("MITCAD_CLI", "mitcad-cli")
NEAR = 0.01     # mm: the same place
REACH = 2.0     # mm: an opening counts as covered when it lies in a slide's box grown by this


# The resin's parameters in the tooling design (group "Resin"). The part's own material stays in the part; PART_MATERIAL is what it was
# when the resin was chosen, so that a change there asks for a new look at the resin.
RESIN, SUPPLIER, SHRINKAGE, PART_MATERIAL = "Resin_Name", "Resin_Supplier", "Shrinkage_pct", "Part_Material"
# Shrinkage is given on the mold's size, so the mold is the part / (1 - s)
FACTOR = f"1 / (1 - {SHRINKAGE} / 100)"


class Failed(Exception):
    pass


def cli(design, script=(), queries=(), keep=False, save=None):
    """One mitcad-cli run: the script's error (or None), the report, and the answers of the queries."""
    with tempfile.TemporaryDirectory() as d:
        def put(name, obj):
            with open(os.path.join(d, name), "w") as f:
                json.dump(obj, f)
            return os.path.join(d, name)
        args = [CLI, "run", put("script.json", list(script)), "--json", "--open", design] + (["--keep-links"] if keep else [])
        if save:
            args += ["--save", save]
        for i, q in enumerate(queries):
            args += ["--query", put(f"q{i}.json", q), os.path.join(d, f"a{i}.json")]
        r = subprocess.run(args, capture_output=True, text=True, timeout=600)
        answers = []
        for i in range(len(queries)):
            p = os.path.join(d, f"a{i}.json")
            if os.path.exists(p):
                with open(p) as f:
                    answers.append(json.load(f))
            else:
                answers.append(None)
        try:
            report = json.loads(r.stdout)
        except ValueError:
            report = None
        return (r.stderr.strip()[-600:] if r.returncode else None), report, answers


def rows(answer, key):
    return answer if isinstance(answer, list) else (answer or {}).get(key, [])


# ---------------------------------------------------------------- names

def split_edge(name):
    """E{a|b}#k -> (a, b, '#k')"""
    m = re.match(r"^E\{(.*)\}(#\d+)?$", name)
    if not m:
        return None
    depth = 0
    for i, c in enumerate(m.group(1)):
        depth += (c in "{([") - (c in "})]")
        if c == "|" and depth == 0:
            return m.group(1)[:i], m.group(1)[i + 1:], m.group(2) or ""
    return None


def face_ref(base):
    return re.compile(re.escape(base) + r":(?:replaced\(" + re.escape(base) + r":import\((\d+)\)\)|import\((\d+)\))")


def refs(text, base):
    return [int(a or b) for a, b in face_ref(base).findall(text)]


def renamed(value, base, mapping):
    """The value with the link's face numbers put through mapping; edge names keep their faces in order. None: a face has no successor."""
    lost = []

    def text(s):
        def one(m):
            old = int(m.group(1) or m.group(2))
            if old not in mapping:
                lost.append(old)
                return m.group(0)
            return f"{base}:import({mapping[old]})"
        out = face_ref(base).sub(one, s)
        e = split_edge(out)
        if e and out != s:
            a, b = sorted(e[:2])
            out = f"E{{{a}|{b}}}{e[2]}"
        return out

    def walk(v):
        if isinstance(v, str):
            return text(v)
        if isinstance(v, list):
            return [walk(x) for x in v]
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items()}
        return v
    out = walk(value)
    return None if lost else out


def blank(value, base):
    """A definition without its face numbers, to see whether anything else in it was edited."""
    def walk(v):
        if isinstance(v, str):
            e = split_edge(v)
            if e and face_ref(base).search(v):
                return "E{" + "|".join(sorted(face_ref(base).sub("*", x) for x in e[:2])) + "}"
            return face_ref(base).sub("*", v)
        if isinstance(v, list):
            return [walk(x) for x in v]
        if isinstance(v, dict):
            return {k: walk(x) for k, x in v.items() if k not in ("placed", "at", "radius")}
        return v
    return json.dumps(walk(value), sort_keys=True)


# ---------------------------------------------------------------- the part's faces, before and after

class Body:
    def __init__(self, uid, faces, edges, names):
        self.uid, self.faces, self.edges, self.names = uid, faces, edges, names
        base = uid.split(".")[0]
        self.num = {}
        for i, f in enumerate(faces):
            for n in f["names"]:
                r = refs(n, base)
                if r:
                    self.num[r[0]] = i
        self.near = [set() for _ in faces]      # neighbours by face index
        self.lines = {}                         # {face, face}: edges
        for e in edges:
            s = split_edge(e["name"])
            if not s:
                continue
            ab = [self.num.get(r[0]) if (r := refs(x, base)) else None for x in s[:2]]
            if None in ab:
                continue
            self.lines.setdefault(frozenset(ab), []).append(e)
            if ab[0] != ab[1]:
                self.near[ab[0]].add(ab[1])
                self.near[ab[1]].add(ab[0])
        boxes = [f["bbox"] for f in faces]
        self.lo = [min(b["min"][k] for b in boxes) for k in range(3)]
        self.hi = [max(b["max"][k] for b in boxes) for k in range(3)]


def middle(f):
    return [(a + b) / 2 for a, b in zip(f["bbox"]["min"], f["bbox"]["max"])]


def extent(f):
    return [b - a for a, b in zip(f["bbox"]["min"], f["bbox"]["max"])]


def dist(a, b):
    return math.sqrt(sum((x - y) ** 2 for x, y in zip(a, b)))


def direction(f):
    return f.get("normal") or f.get("axis")


def same_kind(f, g):
    if f["surface"] != g["surface"]:
        return False
    a, b = direction(f), direction(g)
    if a and b:
        d = sum(x * y for x, y in zip(a, b))
        if (d if f.get("normal") else abs(d)) < 0.9:
            return False
    return True


def same_place(f, g):
    return same_kind(f, g) and dist(f["bbox"]["min"], g["bbox"]["min"]) < NEAR and dist(f["bbox"]["max"], g["bbox"]["max"]) < NEAR


def follow_faces(old, new):
    """Old face index -> new face index, and how: by the part's own names, by its numbers in one imported body, or by shape."""
    count = lambda names: {n: [i for i, ns in enumerate(names) if n in ns] for ns in names for n in ns}
    a, b = count(old.names), count(new.names)
    by_name = {i[0]: b[n][0] for n, i in a.items() if len(i) == 1 and len(b.get(n, [])) == 1
               and same_type(old.faces[i[0]], new.faces[b[n][0]])}
    if by_name and not any("import(" in n for n in a):
        return by_name, "names"
    if by_name:
        # an imported body's numbers mean something only when it is the same imported body, edited afterwards
        still = [i for i, j in by_name.items() if same_place(old.faces[i], new.faces[j])]
        steady = all({by_name.get(k) for k in old.near[i]} - {None} <= new.near[j] for i, j in by_name.items())
        if steady and len(still) >= 0.5 * len(old.faces):
            return by_name, "numbers"
    return by_shape(old, new), "shape"


def same_type(f, g):
    return f["surface"] == g["surface"]


def by_shape(old, new):
    size = max(dist(old.lo, old.hi), 1e-6)
    found, taken = {}, set()

    def put(i, j):
        found[i] = j
        taken.add(j)
    for i, f in enumerate(old.faces):
        same = [j for j, g in enumerate(new.faces) if j not in taken and same_place(f, g)]
        if len(same) == 1:
            put(i, same[0])

    def far(i, j):
        """How different two faces are, 0 the same: place (from either end of the part, or in proportion), size and neighbours."""
        f, g = old.faces[i], new.faces[j]
        place = 0.0
        for k in range(3):
            c, d = middle(f)[k], middle(g)[k]
            span, span2 = old.hi[k] - old.lo[k] or 1, new.hi[k] - new.lo[k] or 1
            place += min(abs(c - d), abs((old.hi[k] - c) - (new.hi[k] - d)), abs((c - old.lo[k]) / span - (d - new.lo[k]) / span2) * span) ** 2
        shape = dist(extent(f), extent(g))
        sizes = abs(math.log(max(f["area"], 1e-3) / max(g["area"], 1e-3)))
        known = [k for k in old.near[i] if k in found]
        wrong = sum(found[k] not in new.near[j] for k in known) / len(known) if known else 0.5
        return math.sqrt(place) / size * 10 + shape / size * 4 + sizes * 0.4 + wrong * 3

    while True:
        left = [i for i in range(len(old.faces)) if i not in found]
        free = [j for j in range(len(new.faces)) if j not in taken]
        cost = {(i, j): far(i, j) for i in left for j in free if same_kind(old.faces[i], new.faces[j])}
        best = None
        for (i, j), c in cost.items():
            rivals = [d for (x, y), d in cost.items() if (x == i) != (y == j)]
            gap = min(rivals, default=9) - c
            if c < 1.6 and gap > 0.15 and (best is None or c - gap < best[0]):
                best = (c - gap, i, j)
        if not best:
            return found
        put(best[1], best[2])


def piece_of(g, f):
    """g is what is left of f, cut or trimmed: on the same surface, within f's place."""
    return (same_kind(f, g) and abs(f.get("radius", 0) - g.get("radius", 0)) < NEAR
            and abs(f.get("minor_radius", 0) - g.get("minor_radius", 0)) < NEAR
            and all(f["bbox"]["min"][k] - 0.05 <= g["bbox"]["min"][k] and g["bbox"]["max"][k] <= f["bbox"]["max"][k] + 0.05 for k in range(3)))


def patches(body, chosen):
    """Groups of touching faces out of `chosen`, each with how many closed borders it has to the rest of the part (two: it goes through)."""
    chosen, out = set(chosen), []
    while chosen:
        group, todo = set(), [chosen.pop()]
        while todo:
            i = todo.pop()
            group.add(i)
            for k in body.near[i] & chosen:
                chosen.discard(k)
                todo.append(k)
        border = [e for ab, es in body.lines.items() if len(ab & group) == 1 and len(ab) == 2 for e in es]
        loops, rest = 0, list(border)
        while rest:
            loops += 1
            ends = [rest.pop()]
            grown = True
            while grown:
                grown = False
                for e in list(rest):
                    if any(dist(p, q) < NEAR for x in ends for p in (x["start"], x["end"]) for q in (e["start"], e["end"])):
                        ends.append(e)
                        rest.remove(e)
                        grown = True
        lo = [min(body.faces[i]["bbox"]["min"][k] for i in group) for k in range(3)]
        hi = [max(body.faces[i]["bbox"]["max"][k] for i in group) for k in range(3)]
        out.append({"faces": len(group), "through": loops >= 2, "min": lo, "max": hi})
    return out


# ---------------------------------------------------------------- one state of the tooling design

class State:
    def __init__(self, design, keep=False, script=(), save=None):
        self.error, report, a = cli(design, script, [{"query": "links"}, {"query": "parameters"}, {"query": "materials"}], keep=keep, save=save)
        if report is None:
            raise Failed(self.error or f"mitcad-cli could not open {design}")
        self.steps = {f["uid"]: f for f in report["timeline"]["features"]}
        self.order = list(self.steps)
        links = {c["uid"] for c in report["components"]["components"] if c.get("link")}
        self.linked = [b for b in report["bodies"] if b.get("component") in links]
        self.bodies = {b["uid"]: b for b in report["bodies"] if b.get("component") not in links}
        self.links = rows(a[0], "links")
        self.params = {p["name"]: p for p in rows(a[1], "parameters")}
        known = {m["id"]: m["name"] for m in rows(a[2], "materials")}
        self.part_material = ", ".join(sorted({known.get(b["material"], b["material"]) for b in self.linked if b.get("material")}))
        self.theirs = {u for u, f in self.steps.items() if f.get("component") in links}    # the part's own geometry, sketches too
        self.script = script
        self.design, self.keep = design, keep

    def value(self, name):
        p = self.params.get(name)
        return None if p is None else p.get("text", "") if p.get("unit") == "Text" else p["value"]

    def scales(self):
        """The uniform scales of the part's copy."""
        return [u for u, f in self.steps.items() if f["type"] == "scale" and u not in self.theirs]

    def ask(self, queries):
        """Queries on this state (its script run again, as the design itself is not saved)."""
        err, report, a = cli(self.design, self.script, queries, keep=self.keep)
        if report is None and any(x is None for x in a):
            raise Failed(err or "a query failed")
        return a

    def load(self):
        qs = [{"query": "feature", "uid": u} for u in self.order]
        for b in self.linked:
            qs += [{"query": "faces", "body": b["uid"], "geometry": True}, {"query": "edges", "body": b["uid"], "geometry": True}]
        a = self.ask(qs)
        self.defs = {u: x["def"] for u, x in zip(self.order, a)}
        self.parts, k = {}, len(self.order)
        for b in self.linked:
            faces, edges = rows(a[k], "faces"), rows(a[k + 1], "edges")
            k += 2
            uid = b["uid"]
            record = next((x.get("source") for x in self.defs.get(uid.split(".")[0], {}).get("bodies", [])
                           if str(x.get("number")) == uid.split(".b")[-1]), None) or {}
            names = record.get("faces") or [[] for _ in faces]
            self.parts[uid] = Body(uid, faces, edges, names if len(names) == len(faces) else [[] for _ in faces])
        return self

    def edge_boxes(self, names_by_body):
        """{(body, edge name): bbox} of the edges asked for."""
        out = {}
        bodies = list(names_by_body)
        if not bodies:
            return out
        for b, a in zip(bodies, self.ask([{"query": "edges", "body": b, "geometry": True} for b in bodies])):
            for e in rows(a, "edges"):
                if e["name"] in names_by_body[b]:
                    out[b, e["name"]] = e["bbox"]
        return out

    def trouble(self, uid):
        f = self.steps[uid]
        return f["status"] != "ok"

    def maker(self, body_uid):
        """A body's name for a person: the feature that made it."""
        f, _, n = body_uid.partition(".b")
        given = self.bodies.get(body_uid, {}).get("name") or "Body"
        if not re.match(r"^Body\d*$", given):
            return given
        name = self.steps[f]["name"] if f in self.steps else body_uid
        return name if n == "0" else f"{name} piece {int(n) + 1}"


def fmt(v):
    return ", ".join(f"{'XYZ'[k]} {x:+.1f}" for k, x in enumerate(v) if abs(x) >= 0.05)


def profile_side(state, uid, boxes):
    """How far an extrusion from picked edges reaches on either side of them: ((axis, below, above) or None)."""
    d = state.defs.get(uid, {}).get("profile_edges")
    body = state.bodies.get(uid + ".b0")
    if not d or not body:
        return None
    bs = [boxes.get((d["body"], e)) for e in d["edges"]]
    if not bs or None in bs:
        return None
    lo = [min(b["min"][k] for b in bs) for k in range(3)]
    hi = [max(b["max"][k] for b in bs) for k in range(3)]
    k = min(range(3), key=lambda i: hi[i] - lo[i])
    if hi[k] - lo[k] > 0.05:
        return None     # not a flat outline square to an axis
    return k, lo[k] - body["bbox"]["min"][k], body["bbox"]["max"][k] - hi[k]


def flipped(before, after, uids):
    """Extrusions from picked edges that now run the other way."""
    def boxes(s):
        want = {}
        for u in uids:
            d = s.defs.get(u, {}).get("profile_edges")
            if d:
                want.setdefault(d["body"], set()).update(d["edges"])
        return s.edge_boxes(want)
    a, b, out = boxes(before), boxes(after), []
    for u in uids:
        x, y = profile_side(before, u, a), profile_side(after, u, b)
        if x and y and x[0] == y[0] and abs(x[1] - x[2]) > 1 and abs(x[1] - y[2]) < 0.5 and abs(x[2] - y[1]) < 0.5:
            out.append(u)
    return out


def compare(before, after, maps):
    """What a person must know about `after`: {broken, left_behind, flipped, new_openings, ...}."""
    r = {"broken": [], "left_behind": [], "flipped": [], "gone_pieces": [], "new_openings": [], "gone_openings": [], "new_shapes": 0,
         "moved": [], "unchanged": [], "resized": []}
    for u in after.order:
        f = after.steps[u]
        if not after.trouble(u) or (u in before.steps and before.trouble(u)):
            continue
        notes = [n["message"] for n in f.get("notices") or []]
        why = f.get("error") or "; ".join(notes)
        entry = {"feature": f["name"], "uid": u, "why": plain(why)}
        r["left_behind" if f["status"] == "warning" and "does not follow" in why else "broken"].append(entry)
    behind = {x["uid"] for x in r["left_behind"]}
    r["also_affected"] = [after.steps[u]["name"] for u in after.order if behind & set(after.steps[u].get("sketches") or [])]
    r["flipped"] = [after.steps[u]["name"] for u in flipped(before, after, [u for u in after.order if u in before.steps and "profile_edges" in after.defs[u]])]
    for uid, b in after.bodies.items():
        a, name = before.bodies.get(uid), after.maker(uid)
        if not a:
            continue
        lo = [q - p for p, q in zip(a["bbox"]["min"], b["bbox"]["min"])]
        hi = [q - p for p, q in zip(a["bbox"]["max"], b["bbox"]["max"])]
        if max(map(abs, lo + hi)) < 0.05 and abs(a["volume"] - b["volume"]) < 1e-4 * abs(a["volume"]):
            r["unchanged"].append(name)
        elif dist(lo, hi) < 0.05 and max(map(abs, lo)) >= 0.05 and abs(a["volume"] - b["volume"]) < 1e-3 * abs(a["volume"]):
            r["moved"].append({"name": name, "by": lo, "text": fmt(lo)})
        else:
            r["resized"].append({"name": name, "volume_pct": round(100 * (b["volume"] / a["volume"] - 1), 1) if a["volume"] else None})
    failed = {x["uid"] for x in r["broken"]}
    r["gone_pieces"] = [before.maker(u) for u in before.bodies if u not in after.bodies and u.split(".")[0] not in failed]
    slides = [b["bbox"] for u, b in after.bodies.items() if after.steps[u.split(".")[0]]["type"] == "extrude"]
    for uid, (mapping, how) in maps.items():
        old, new = before.parts[uid], after.parts[uid]
        lost = set(range(len(old.faces))) - set(mapping)
        extra = {j for j in set(range(len(new.faces))) - set(mapping.values()) if not any(piece_of(new.faces[j], old.faces[i]) for i in lost)}
        gone = {i for i in lost if not any(piece_of(new.faces[j], old.faces[i]) for j in range(len(new.faces)))}
        fresh, closed = [p for p in patches(new, extra)], [p for p in patches(old, gone) if p["through"]]
        for q in list(closed):      # one that only changed is neither new nor gone
            same = next((p for p in fresh if p["through"] and all(
                abs(p[e][k] - q[e][k]) < max(2.0, 0.35 * (q["max"][k] - q["min"][k])) for e in ("min", "max") for k in range(3))), None)
            if same:
                fresh.remove(same)
                closed.remove(q)
        for p in fresh:
            if not p["through"]:
                r["new_shapes"] += 1
                continue
            covered = any(all(b["min"][k] - REACH <= p["min"][k] and p["max"][k] <= b["max"][k] + REACH for k in range(3) if p["max"][k] - p["min"][k] < 0.5 * (new.hi[k] - new.lo[k]))
                          for b in slides)
            r["new_openings"].append({"at": [round((a + b) / 2, 1) for a, b in zip(p["min"], p["max"])],
                                      "size": [round(b - a, 1) for a, b in zip(p["min"], p["max"])], "covered": covered})
        r["gone_openings"] += [{"at": [round((a + b) / 2, 1) for a, b in zip(p["min"], p["max"])]}
                               for p in closed]
        r["faces"] = {"followed_by": how, "before": len(old.faces), "after": len(new.faces), "found": len(mapping)}
    r["resin"] = resin_report(before, after)
    r["ok"] = not (r["resin"]["look"] or r["broken"] or r["left_behind"] or r["flipped"] or r["gone_pieces"] or [o for o in r["new_openings"] if not o["covered"]])
    return r


def resin_of(s):
    return {"resin": s.value(RESIN), "supplier": s.value(SUPPLIER), "shrinkage_pct": s.value(SHRINKAGE), "part_material": s.part_material or None}


def resin_report(before, after):
    """The resin and the part's material, what changed, and what needs a person."""
    r, was, look, changed = resin_of(after), resin_of(before), [], []
    if not r["resin"] or r["shrinkage_pct"] is None:
        look.append("no resin and shrinkage given yet")
    elif not any(p.get("owner") in after.scales() and SHRINKAGE in p.get("dependencies", []) for p in after.params.values()):
        look.append(f"the scale does not use {SHRINKAGE}")
    chosen_for = after.value(PART_MATERIAL)
    if chosen_for is not None and chosen_for != (after.part_material or "not set"):
        look.append(f"the part's material is now {after.part_material or 'not set'}; the resin was chosen for {chosen_for}")
    elif r["resin"] and not r["part_material"]:
        look.append("the part has no material in MitCad")
    for k, label in (("resin", "resin"), ("supplier", "supplier"), ("shrinkage_pct", "shrinkage %")):
        if was[k] is not None and was[k] != r[k]:
            changed.append(f"{label} {was[k]} to {r[k]}")
    return {**r, "look": look, "changed": changed}


def set_resin(design, out, name, supplier, shrinkage):
    """The resin's parameters written (or changed) in a new file, driving the scale of the part's copy."""
    if not name or not name.strip():
        raise Failed("give the resin's name")
    if shrinkage is None or not 0 <= shrinkage < 10:
        raise Failed("give the shrinkage in percent, from 0 up to 10 (0.5 for 0.5 %)")
    s = State(design, keep=True).load()
    scales = s.scales()
    if len(scales) != 1 or s.defs[scales[0]]["scale"]["type"] != "uniform":
        raise Failed("the tooling needs one uniform scale of the part's copy")
    quote = lambda t: "'" + t.strip().replace("'", "''") + "'"
    if supplier is None and s.value(RESIN) == name.strip():
        supplier = s.value(SUPPLIER)
    script = []
    for p, label, text in ((RESIN, "Resin", quote(name)), (SUPPLIER, "Resin supplier", quote(supplier or "not given")),
                           (PART_MATERIAL, "Part material when the resin was chosen", quote(s.part_material or "not set"))):
        script.append({"cmd": "set_parameter", "name": p, "expression": text} if p in s.params else
                      {"cmd": "add_parameter", "name": p, "expression": text, "unit": "Text", "group": "Resin", "label": label, "published": True})
    script.append({"cmd": "set_parameter", "name": SHRINKAGE, "expression": f"{shrinkage:g}"} if SHRINKAGE in s.params else
                  {"cmd": "add_parameter", "name": SHRINKAGE, "expression": f"{shrinkage:g}", "unit": "", "group": "Resin", "label": "Shrinkage (%)", "published": True,
                   "min": 0, "max": 10, "help": "From the resin supplier's data sheet, in percent of the mold's size"})
    d = json.loads(json.dumps(s.defs[scales[0]]))
    d["scale"]["factor"] = FACTOR
    script.append({"cmd": "edit_feature", "uid": scales[0], "def": d})
    err = cli(design, script, keep=True, save=out)[0]
    if err or not os.path.exists(out):
        raise Failed(err or "the new file was not written")
    after = State(out, keep=True)
    r = resin_report(after, after)
    r["scale"] = round(1 / (1 - shrinkage / 100), 6)
    r["broken"] = [f["name"] for u, f in after.steps.items() if f["status"] == "error"]
    r["ok"] = not r["look"] and not r["broken"]
    return {"resin_set": r, "ok": r["ok"]}


def plain(why):
    if "does not follow" in why:
        return "it still has the edge's old place"
    if "has no edge" in why or "no such edge" in why:
        return "an edge it was built on is gone or was not found again"
    if "names several edges" in why:
        return "an edge it was built on is now cut into pieces"
    if "apart" in why and "tolerance" in why:
        return "its edges no longer join end to end: something now cuts across the line"
    if "does not exist at this point" in why or "has no result" in why:
        return "something it needs failed before it"
    return why[:200]


# ---------------------------------------------------------------- repair

def base_of(uid):
    return uid.split(".")[0]


def repairs(before, now, maps):
    """edit_feature commands that point the tooling at the same faces of the changed part, in timeline order."""
    out = []
    for u in now.order:
        if u not in before.defs or u in now.theirs:
            continue
        old, cur = before.defs[u], now.defs[u]
        new, touched = old, False
        for uid, (mapping, _) in maps.items():
            base = base_of(uid)
            if not refs(json.dumps(old), base):
                continue
            if blank(old, base) != blank(cur, base):
                new = None      # edited since the baseline: the person's edit stands
                break
            numbers = {n: k for i, j in mapping.items() for n, x in before.parts[uid].num.items() if x == i
                       for k, y in now.parts[uid].num.items() if y == j}
            new = renamed(new, base, numbers)
            touched = True
            if new is None:
                break
        if touched and new is not None and json.dumps(new, sort_keys=True) != json.dumps(cur, sort_keys=True):
            out.append({"cmd": "edit_feature", "uid": u, "def": new})
    return out


def usable(design, script):
    """The commands of the script that work, tried together first, then one after another."""
    if not script:
        return []
    if cli(design, script)[0] is None:
        return script
    good = []
    for c in script:
        if cli(design, good + [c])[0] is None:
            good.append(c)
    return good


# ---------------------------------------------------------------- commands

def baseline_of(design, given):
    accepted = re.sub(r"\.mitcad$", "", design) + ".accepted.mitcad"
    return given or (accepted if os.path.exists(accepted) else design)


def examine(design, baseline, repair=False, save=None):
    before, now = State(baseline, keep=True).load(), State(design).load()
    if not before.linked:
        raise Failed("this design has no linked part")
    problems = [l["problem"] for l in now.links if l.get("problem")]
    maps = {u: follow_faces(before.parts[u], now.parts[u]) for u in before.parts if u in now.parts}
    report = compare(before, now, maps)
    report["link_problems"] = problems
    report["repaired"] = []
    if repair:
        script = usable(design, repairs(before, now, maps))
        after = State(design, script=script).load() if script else now
        turned = flipped(before, after, [u for u in after.order if u in before.steps and "profile_edges" in after.defs[u]])
        for u in turned:
            d = dict(after.defs[u])
            d["flip"] = not d.get("flip", False)
            script = script + usable_after(design, script, {"cmd": "edit_feature", "uid": u, "def": d})
        if script:
            after = State(design, script=script).load()
        names = list(dict.fromkeys(after.steps[c["uid"]]["name"] for c in script))
        found = report
        report = compare(before, after, maps)
        report["link_problems"], report["repaired"], report["before_repair"] = problems, names, {
            k: found[k] for k in ("broken", "left_behind", "flipped")}
        if save:
            err = cli(design, script, save=save)[0]
            if not os.path.exists(save):
                raise Failed(err or "the new file was not written")
    return report


def usable_after(design, script, command):
    return [command] if cli(design, script + [command])[0] is None else []


def convert(design, out):
    """Edges projected into sketches: each through a linked curve of its own, placed just before the sketch."""
    s = State(design, keep=True).load()
    top = max(int(u[1:]) for u in s.order)
    script, done, left, added = [], [], [], 0
    for i, u in enumerate(s.order):
        d = s.defs[u]
        if u in s.theirs or d["type"] != "sketch" or not d.get("projections"):
            continue
        d = json.loads(json.dumps(d))
        before_sketch, changed = [], False
        for p in d["projections"]:
            src = p.get("source")
            if not isinstance(src, str) or not any(refs(src, base_of(b)) for b in s.parts):
                continue
            if not split_edge(src) or p.get("link") or p.get("section"):
                left.append(s.steps[u]["name"])
                continue
            top += 1
            uid = f"F{top}"
            before_sketch += [{"cmd": "add_feature", "uid": uid, "name": f"{s.steps[u]['name']} edge {len(before_sketch) // 2 + 1}",
                               "component": s.steps[u].get("component") or "C0",
                               "def": {"type": "composite_curve", "curves": [{"body": p.pop("body"), "edge": src}], "chain": False}},
                              {"cmd": "reorder_feature", "uid": uid, "index": i + added}]
            p["source"], p["by_geometry"] = {"feature": uid}, True
            added += 1
            changed = True
        if changed:
            script += before_sketch + [{"cmd": "edit_feature", "uid": u, "def": d}]
            done.append(s.steps[u]["name"])
    if script:
        err, _, _ = cli(design, script, keep=True, save=out)
        if err or not os.path.exists(out):
            raise Failed(err or "the new file was not written")
        a, b = State(design, keep=True), State(out, keep=True)
        for uid, x in a.bodies.items():
            y = b.bodies.get(uid)
            if not y or abs(x["volume"] - y["volume"]) > 1e-6 * abs(x["volume"]) or dist(x["bbox"]["min"], y["bbox"]["min"]) > 1e-4:
                os.remove(out)
                raise Failed(f"the conversion would have changed {a.maker(uid)}; nothing was written")
    return {"converted": done, "left": sorted(set(left)), "ok": not left}


def say_resin(x):
    print(f"  Resin: {x['resin'] or 'not given'}, supplier {x['supplier'] or 'not given'}, shrinkage "
          + (f"{x['shrinkage_pct']:g} %" if x["shrinkage_pct"] is not None else "not given") + f"; part material in MitCad: {x['part_material'] or 'not set'}")
    for t in x["changed"]:
        print(f"  Changed: {t}")
    for t in x["look"]:
        print(f"  RESIN NEEDS A LOOK: {t}")


def say(r):
    p = print
    if "resin_set" in r:
        x = r["resin_set"]
        p(f"Scale {x['scale']} set from the shrinkage")
        say_resin(x)
        for f in x["broken"]:
            p(f"  BROKEN {f}")
        return
    if "converted" in r:
        p("Converted: " + (", ".join(r["converted"]) or "nothing to convert"))
        if r["left"]:
            p("Not converted (a face outline or a section, not an edge): " + ", ".join(r["left"]))
        return
    p("RESULT: " + ("everything followed the part" if r["ok"] else "needs a look"))
    for x in r["link_problems"]:
        p(f"  link: {x}")
    say_resin(r["resin"])
    if r["repaired"]:
        p("  Put right by the tool: " + ", ".join(r["repaired"]))
    for x in r["broken"]:
        p(f"  BROKEN {x['feature']}: {x['why']}")
    for x in r["left_behind"]:
        p(f"  LEFT BEHIND {x['feature']}: {x['why']}" + (f" (used by {', '.join(r['also_affected'])})" if r["also_affected"] else ""))
    for x in r["flipped"]:
        p(f"  FLIPPED {x}: it now runs the other way")
    for x in r["new_openings"]:
        p(f"  {'New opening, covered by a slide' if x['covered'] else 'NEW OPENING, nothing closes it'}: at {x['at']}, size {x['size']} mm")
    for x in r["gone_openings"]:
        p(f"  Opening gone from the part: it was at {x['at']}")
    if r["gone_pieces"]:
        p("  PIECES RUN TOGETHER OR GONE: " + ", ".join(r["gone_pieces"]))
    if r["moved"]:
        p("  Moved: " + "; ".join(f"{x['name']} ({x['text']} mm)" for x in r["moved"]))
    if r["resized"]:
        p("  Changed shape: " + ", ".join(f"{x['name']} ({x['volume_pct']:+} % volume)" for x in r["resized"]))
    if r["unchanged"]:
        p("  Unchanged: " + ", ".join(r["unchanged"]))
    if r.get("faces"):
        f = r["faces"]
        p(f"  Part faces: {f['before']} before, {f['after']} now, {f['found']} found again by {f['followed_by']}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["check", "update", "convert", "resin", "accept"])
    ap.add_argument("design")
    ap.add_argument("out", nargs="?")
    ap.add_argument("--baseline")
    ap.add_argument("--json")
    ap.add_argument("--name", help="resin: its trade name and grade")
    ap.add_argument("--supplier")
    ap.add_argument("--shrinkage", type=float, help="percent, 0.5 for 0.5 %%")
    a = ap.parse_args()
    try:
        if not os.path.exists(a.design):
            raise Failed(f"{a.design} is not there")
        if a.command in ("update", "convert", "resin"):
            if not a.out:
                raise Failed("name the new file to write")
            if os.path.exists(a.out):
                raise Failed(f"{a.out} is there already; name a new file")
            if os.path.dirname(os.path.abspath(a.out)) != os.path.dirname(os.path.abspath(a.design)):
                raise Failed("the new file must be in the design's folder, or its link to the part is lost")
        if a.command == "accept":
            to = re.sub(r"\.mitcad$", "", a.design) + ".accepted.mitcad"
            shutil.copy2(a.design, to)
            print(f"Accepted: {os.path.basename(to)} is what the next check compares with")
            return 0
        if a.command == "convert":
            r = convert(a.design, a.out)
        elif a.command == "resin":
            r = set_resin(a.design, a.out, a.name, a.supplier, a.shrinkage)
        else:
            r = examine(a.design, baseline_of(a.design, a.baseline), repair=a.command == "update", save=a.out)
    except (Failed, subprocess.TimeoutExpired) as e:
        print(f"linkcheck: {e}", file=sys.stderr)
        return 2
    if a.json:
        with open(a.json, "w") as f:
            json.dump(r, f, indent=1)
    say(r)
    return 0 if r["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
