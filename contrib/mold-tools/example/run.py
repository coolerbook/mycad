#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Runs the whole way on made-up parts with MitCad's own command line: part -> tooling master -> check -> mold, and compares with the
answer a mold maker would give. Needs mitcad-cli 0.97.0 or newer and node 22.18 or newer (it runs TypeScript as it is) on the PATH.

    python3 run.py OUTDIR [PART ...]

OUTDIR gets, per part: PART.mitcad, PART_tooling.mitcad (the linked copy), check.json, PART_split_tooling.mitcad (one Boundary Fill,
blocks/one_split.py) and PART_chain_tooling.mitcad (the older chain of booleans, blocks/mold_blocks.py), all to open in MitCad.
Every part is also checked twice, to show that the same part gives the same answer."""
import json, os, shutil, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def f(name, **d):
    return {"cmd": "add_feature", "name": name, "def": d}


def shell(*between):
    """80 x 60 x 30 mm, walls 2 mm with 1.5 degree draft, open below"""
    return [f("Body", type="box", plane="xy", corner=[-40, -30], length=80, width=60, height=30, operation="new_body"),
            f("Wall draft", type="draft", body="F1.b0", faces=["F1:side0", "F1:side1", "F1:side2", "F1:side3"], plane="xy", angle="1.5 deg"),
            *between, f("Hollow", type="shell", body="F1.b0", faces=["F1:bottom"], inside=2, outside=0)]


def block(name, op, corner, size):
    return f(name, type="box", plane={"origin": [0, 0, corner[2]], "normal": [0, 0, 1]}, corner=corner[:2], length=size[0], width=size[1],
             height=size[2], operation=op, participants=["F1.b0"])


window_x = block("Side window", "cut", [35, -10, 12], [10, 20, 8])
window_y = block("Front window", "cut", [-10, -35, 12], [20, 10, 8])
ledge = block("Snap ledge", "join", [-10, -28.5, 6], [20, 2.5, 2])
ledge_back = block("Snap ledge back", "join", [-10, 26, 6], [20, 2.5, 2])
# (part, commands, slides, lifters, can it be molded)
PARTS = [
    ("plain", shell(), 0, 0, True),
    ("window", shell() + [window_x], 1, 0, True),
    ("two_windows", shell() + [window_x, window_y], 2, 0, True),
    ("ledge", shell() + [ledge], 0, 1, True),
    ("two_ledges", shell() + [ledge, ledge_back], 0, 2, True),
    ("cover", shell() + [window_x, ledge], 1, 1, True),
    ("sealed", shell() + [block("Lump", "join", [-10, -10, 15], [20, 20, 14]), block("Closed void", "cut", [-5, -5, 18], [10, 10, 6])], None, None, False),
]


def sh(*a, ok=(0,), cwd=None):
    r = subprocess.run([str(x) for x in a], capture_output=True, text=True, cwd=cwd)
    if r.returncode not in ok:
        raise RuntimeError(f"{os.path.basename(str(a[1]))}: {(r.stderr or r.stdout).strip()[-500:]}")
    return r


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    out, only = os.path.abspath(sys.argv[1]), sys.argv[2:]
    py, blocks, bad, rows = sys.executable, os.path.join(ROOT, "blocks"), 0, []
    for name, cmds, slides, lifters, ok in PARTS:
        if only and name not in only:
            continue
        d = os.path.join(out, name)
        shutil.rmtree(d, ignore_errors=True) if os.path.exists(os.path.join(d, name + ".mitcad")) else None
        os.makedirs(d, exist_ok=True)
        J = lambda n, o: json.dump(o, open(os.path.join(d, n), "w"), indent=1)
        said, row = [], {"part": name}
        try:
            J("part.json", cmds), J("none.json", []), J("setup.json", {})
            sh("mitcad-cli", "run", "part.json", "--save", name + ".mitcad", cwd=d)
            body = json.loads(sh(py, f"{blocks}/make_master.py", f"{d}/{name}.mitcad").stdout)["copy"]
            J("q1.json", {"query": "draft_analysis", "bodies": [body], "refinement": "high"}), J("q2.json", {"query": "faces", "body": body})
            sh("mitcad-cli", "run", "none.json", "--open", name + "_tooling.mitcad", "--query", "q1.json", "draft.json", "--query", "q2.json", "faces.json", cwd=d)
            for c in ("check.json", "again.json"):
                sh("node", f"{ROOT}/check/check.ts", "draft.json", "faces.json", "setup.json", c, cwd=d)
            if open(f"{d}/check.json").read() != open(f"{d}/again.json").read():
                said.append("two checks of the same part differ")
            c = json.load(open(f"{d}/check.json"))
            if c["moldable"] != ok:
                said.append(f"moldable {c['moldable']}, expected {ok}")
            if ok and c["moldable"]:
                n = [sum(p["kind"] == k and bool(p["faces"]) for p in c["pieces"]) for k in ("slide", "lifter")]
                if n != [slides, lifters]:
                    said.append(f"{n[0]} slides and {n[1]} lifters, expected {slides} and {lifters}")
                row["cm3"] = {}
                for way in ("split", "chain"):
                    t = f"{d}/{name}_{way}_tooling.mitcad"
                    if way == "split":
                        r = json.loads(sh(py, f"{blocks}/one_split.py", f"{d}/{name}_tooling.mitcad", f"{d}/check.json", t, "--body", body).stdout)
                        row["cm3"][way] = r["cm3"]
                        if abs(r["missing_mm3"]) > 1:
                            said.append(f"split: {r['missing_mm3']} mm3 of steel missing")
                    else:
                        shutil.copy(f"{d}/{name}_tooling.mitcad", t)
                        sh(py, f"{blocks}/mold_blocks.py", t, f"{d}/check.json", "--body", body)
                    r = sh(py, f"{blocks}/pull_check.py", t, f"{d}/check.json", "--body", body, ok=(0, 1))
                    said += [f"{way}: {x}" for x in r.stdout.splitlines() if '"free"' not in x]
            elif not ok:
                row["why"] = [x["why"] for x in c["blockers"]]
        except Exception as e:
            said.append(str(e))
        bad += bool(said)
        rows.append({**row, "problems": said})
        print(f"{name:12} {'ok' if not said else 'WRONG'}  {json.dumps(row.get('cm3', {}).get('split') or row.get('why') or '')}  {'; '.join(said)}", flush=True)
    json.dump(rows, open(os.path.join(out, "report.json"), "w"), indent=1)
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
