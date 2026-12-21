"""Split lines and mould tool lines for a whole design (MyCAD "Split and tool lines" layer).
    cadpy analyze.py DESIGN.step OUT.json
The work is in lines.py (shared with engine.py). Output: bodies, lines (flat xyz pairs per kind), owners (body per segment),
stats (split lengths), tooling (tool pieces of the moulded shells)."""
import json, sys
import numpy as np
from tooling_lib import load_bodies, Outside, mark_skin, log, progress
from lines import find_lines

step, out_path = sys.argv[1:3]
bodies = load_bodies(step, tol=0.08, p0=0.02, p1=0.22)
log(len(bodies), "bodies")
progress("Finding the outside", 0.25)
OUT = Outside(bodies)
for b in bodies:
    mark_skin(b, OUT)
R = find_lines(bodies, OUT, p0=0.35, p1=0.98)
res = {"bodies": [{"idx": b.idx, "path": b.path, "label": b.label, "lo": b.lo.round(3).tolist(), "hi": b.hi.round(3).tolist(),
                   "skin": bool(b.skin.any())} for b in bodies],
       "lines": {k: np.round(np.array(v, float).ravel(), 3).tolist() for k, v in R["segs"].items()},
       "owners": {k: [m[0] for m in v] for k, v in R["meta"].items()},
       "stats": {k: round(v, 1) for k, v in R["stats"].items()}, "tooling": R["tool"]}
json.dump(res, open(out_path, "w"))
progress("Done", 1.0)
log("wrote", out_path, {k: len(v) for k, v in R["segs"].items()}, res["stats"])
