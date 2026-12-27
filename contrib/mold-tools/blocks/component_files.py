#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""The last link of the chain: one design per mold component. Each new design links the tooling design and derives one of its bodies, so
draft on the block's sides, cooling, a lifter's rod or screw holes can be modeled there while the shape that touches the part keeps coming
from the tooling design.

    python3 component_files.py NAME_tooling.mitcad      # NAME_core.mitcad, NAME_cavity.mitcad, NAME_slide_1.mitcad, ... beside it

Never overwrites a file. A changed part reaches these designs through the tooling design: open and save that one first."""
import json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_master import run  # noqa: E402


def main():
    if len(sys.argv) != 2 or not sys.argv[1].endswith("_tooling.mitcad"):
        raise SystemExit(__doc__)
    path = os.path.abspath(sys.argv[1])
    cwd, tooling = os.path.dirname(path), os.path.basename(path)
    stem = tooling[: -len("_tooling.mitcad")]
    lst = lambda q: q if isinstance(q, list) else q["bodies"]
    tmp = f".{stem}_component.tmp.mitcad"
    made = {}
    try:
        b = lst(run([{"cmd": "insert_component", "path": tooling, "base": cwd, "name": "Tooling"}], cwd, save=tmp, queries=[{"query": "bodies"}])[0])
        parts = {x["name"]: x["uid"] for x in b if x["name"] in ("Cavity", "Core") or x["name"].split()[0] in ("Slide", "Lifter")}
        if not parts:
            raise SystemExit(f"no mold components in {tooling}; found {[x['name'] for x in b]}")
        for name, uid in parts.items():
            out = f"{stem}_{name.lower().replace(' ', '_')}.mitcad"
            if os.path.exists(os.path.join(cwd, out)):
                raise SystemExit(f"{out} exists already; it is never overwritten")
            q = run([{"cmd": "add_feature", "component": "C0", "name": name, "def": {"type": "derive", "bodies": [uid], "links": {uid: {"source": "O1"}}}}],
                    cwd, open_=tmp, save=out, queries=[{"query": "timeline"}])[0]
            made[out] = [f["name"] for f in q["features"] if f.get("status") != "ok"]
    finally:
        if os.path.exists(os.path.join(cwd, tmp)):
            os.remove(os.path.join(cwd, tmp))
    print(json.dumps({"made": list(made), "failed": {k: v for k, v in made.items() if v}}))


if __name__ == "__main__":
    main()
