#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Make the tooling master of a part: NAME_tooling.mitcad beside NAME.mitcad, which links the part (never writes it), copies its body once
(derive, so the copy follows the part) and scales the copy by the shrinkage (parameter Shrink, set by `linkcheck.py resin`).

  make_master.py PART.mitcad [--occurrence O1/O54] [--shrink 0.0055]

--occurrence picks one part of an assembly (as the part's own occurrence path); without it the whole design is linked and its first
body copied. Refuses to overwrite an existing tooling master."""
import argparse, json, os, subprocess, sys, tempfile


def run(script, cwd, open_=None, save=None, queries=()):
    d = tempfile.mkdtemp()
    json.dump(script, open(d + "/s.json", "w"))
    a = ["mitcad-cli", "run", d + "/s.json", "--json"]
    if open_:
        a += ["--open", open_, "--keep-links"]
    if save:
        a += ["--save", save]
    for i, q in enumerate(queries):
        json.dump(q, open(f"{d}/q{i}.json", "w"))
        a += ["--query", f"{d}/q{i}.json", f"{d}/r{i}.json"]
    r = subprocess.run(a, cwd=cwd, capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f"mitcad-cli failed: {r.stderr[-800:]}")
    return [json.load(open(f"{d}/r{i}.json")) for i in range(len(queries))]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("part")
    ap.add_argument("--occurrence")
    ap.add_argument("--shrink", default="0.005", help="fraction until the resin is set (linkcheck.py resin)")
    a = ap.parse_args()
    part = os.path.abspath(a.part)
    if not part.endswith(".mitcad") or part.endswith("_tooling.mitcad"):
        raise SystemExit("give the part's .mitcad (not a tooling master)")
    cwd, name = os.path.dirname(part), os.path.basename(part)[: -len(".mitcad")]
    out = f"{name}_tooling.mitcad"
    if os.path.exists(os.path.join(cwd, out)):
        raise SystemExit(f"{out} exists already; it is never overwritten")
    ins = {"cmd": "insert_component", "path": os.path.basename(part), "base": cwd, "name": name}
    if a.occurrence:
        ins["parts"] = {"occurrences": [a.occurrence]}
    tmp = f".{name}_tooling.tmp.mitcad"
    b = run([ins], cwd, save=tmp, queries=[{"query": "bodies"}])[0]
    b = b if isinstance(b, list) else b["bodies"]
    if not b:
        raise SystemExit("the part has no body")
    src = b[0]["uid"]
    S = [{"cmd": "add_parameter", "name": "Shrink", "expression": str(a.shrink), "unit": "", "comment": "set by linkcheck.py resin"},
         {"cmd": "add_feature", "component": "C0", "name": "ToolCopy", "def": {"type": "derive", "bodies": [src], "links": {src: {"source": "O1"}}}},
         {"cmd": "add_feature", "component": "C0", "name": "ShrinkScale", "def": {"type": "scale", "bodies": [], "point": "origin", "scale": {"type": "uniform", "factor": "1 + Shrink"}}}]
    # mitcad-cli run scripts take no refs: the copy's body is read in a second step
    q = run(S[:2], cwd, open_=tmp, save=tmp, queries=[{"query": "bodies"}])[0]
    q = q if isinstance(q, list) else q["bodies"]
    cp = [x["uid"] for x in q if x["uid"] not in {y["uid"] for y in b}][0]
    S[2]["def"]["bodies"] = [cp]
    q = run([S[2]], cwd, open_=tmp, save=out, queries=[{"query": "timeline"}])[0]
    os.remove(os.path.join(cwd, tmp))
    bad = [f["name"] for f in q["features"] if f.get("status") != "ok"]
    print(json.dumps({"master": os.path.join(cwd, out), "copy": cp, "failed": bad}))


if __name__ == "__main__":
    main()
