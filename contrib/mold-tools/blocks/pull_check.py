#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Does every piece of the mold come off the part? Moves each block a little along its own way and asks MitCad what it runs into.

    python3 pull_check.py NAME_tooling.mitcad CHECK.json [--body F2.b0]

CHECK.json is the check the blocks were built from (check/check.ts). Cavity: along the pull. Core: against it. Slides: their own way.
Lifters: sideways only, since they rise with the part. A pair that shares more than 1 mm3 at any step is stuck. Also names any body MitCad cannot draw. The design is opened,
moved in memory and closed: never saved. Exit code 1 when something is stuck."""
import json, os, sys
from mold_blocks import MitCad, bodies

STEPS = (0.2, 1, 3)  # mm; small steps show a face that leans back a little, larger ones a hook


def main():
    a = sys.argv[1:]
    if len(a) < 2:
        raise SystemExit(__doc__)
    path, check = os.path.abspath(a[0]), json.load(open(a[1]))
    part = a[a.index("--body") + 1] if "--body" in a else "F2.b0"
    mc = MitCad(os.path.dirname(path))
    doc = mc.tool("document_open", path=os.path.basename(path))["document"]
    Q = lambda q: (lambda r: r.get("result", r) if isinstance(r, dict) else r)(mc.tool("model_query", document=doc, query=q))
    by = {b["name"]: b["uid"] for b in bodies(Q({"query": "bodies"}))}
    D = check["pull"]
    ways = [("Cavity", D), ("Core", [-x for x in D])]
    pieces = check["pieces"]
    for kind, names in (("slide", "Slide"), ("lifter", "Lifter")):
        for n, p in enumerate([p for p in pieces if p["kind"] == kind], 1):
            ways.append((f"{names} {n}", p["dir"]))
    out, bad = [], 0
    for name, d in ways:
        if name not in by:
            out.append({"piece": name, "state": "no body of that name"})
            bad += 1
            continue
        # a slide is pulled before the halves open, so it has to clear them too
        against = [part] + ([by["Core"], by["Cavity"]] if name.startswith("Slide") else [by["Core"]] if name == "Cavity" else [])
        hits = {}
        for s in STEPS:
            mc.tool("model_command", document=doc, hints=False, timeline="none", command={"cmd": "add_feature", "name": "pull check", "def": {
                "type": "move", "bodies": [by[name]], "transform": {"type": "translate_xyz", "x": d[0] * s, "y": d[1] * s, "z": d[2] * s}}})
            for o in against:
                for p in Q({"query": "interference", "bodies": [by[name], o], "min_volume": 1})["pairs"]:
                    hits.setdefault("part" if o == part else next(k for k, v in by.items() if v == o), {})[f"{s} mm"] = round(p["volume"], 1)
            mc.tool("model_command", document=doc, hints=False, timeline="none", command={"cmd": "undo"})
        bad += bool(hits)
        out.append({"piece": name, "way": [round(x, 3) for x in d], "state": "stuck" if hits else "free", **({"runs_into_mm3": hits} if hits else {})})
    # a body with a face MitCad cannot draw shows as missing on the user's screen: sound to the numbers, broken to the eye
    r = mc.tool("model_render", document=doc, bodies=[by[n] for n, _ in ways if n in by] + [part], size=[200, 150])
    for w in r.get("warnings", []) if isinstance(r, dict) else [f"no answer from the render: {str(r)[:200]}"]:
        bad += 1
        out.append({"cannot_draw": str(w)[:300]})
    mc.tool("document_close", document=doc, discard=True)
    mc.close()
    print("\n".join(json.dumps(x) for x in out))
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
