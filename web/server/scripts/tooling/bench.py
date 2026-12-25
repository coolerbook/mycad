"""Tooling bench: runs the engine on parts whose moulding answer is known and says where it differs.

    cadpy bench.py OUTDIR [--only NAME,NAME] [--no-blocks] [--local DIR] [--folder DIR [--sample N] [--only-folder]]

Made-up cases are in bench/parts.py. Real parts can be added from a local folder that is never committed: DIR (or the
MYCAD_BENCH_LOCAL environment variable) holding cases.json, a list of {"name", "step" (path relative to DIR), "expect",
optional "settings"}. Writes OUTDIR/report.json and OUTDIR/report.md and prints one line per case; exit 1 if the engine
crashes on a case (or, with --strict, if any case is wrong).
Each case also checks that the blocks add up (under 1 % of the steel unaccounted) and that nothing crashed.
"""
import argparse, json, os, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(HERE, "engine.py")
sys.path.insert(0, os.path.join(HERE, "bench"))

RUN = [shutil.which("cadpy")] if shutil.which("cadpy") else [sys.executable]   # cadpy picks the engine's own imports
BASE_SETTINGS = {"shell_skin_mm2": 0, "all_parts": True, "max_blocks": 1}


def side(p):
    n = p.get("name", "")
    return n.split()[-1] if n.startswith("Slide ") else None


def summary(entry):
    pcs = entry.get("pieces", [])
    area = sum(p.get("area", 0) for p in pcs) or 1.0
    return {"pull": entry.get("pull", "Z"),
            "slides": sorted({side(p) for p in pcs if p.get("kind") == "slider" and side(p)}),
            "lifters": sum(p.get("kind") == "lifter" for p in pcs),
            "arcs": sum(p.get("kind") == "arc" for p in pcs),
            "note": bool(entry.get("note")),
            "stuck": round(sum(p.get("area", 0) for p in pcs if p.get("kind") == "none") / area, 4),
            "unaccounted_pct": entry.get("unaccounted_pct"),
            "blocks_note": entry.get("blocks_note")}


def check(got, exp, want_blocks):
    bad = []
    for k in ("pull", "note"):
        if k in exp and got[k] != exp[k]:
            bad.append("%s %s, expected %s" % (k, got[k], exp[k]))
    if "slides" in exp:
        alts = exp["slides"] if exp["slides"] and isinstance(exp["slides"][0], list) else [exp["slides"]]   # [[...], [...]]: any of these
        if got["slides"] not in [sorted(x) for x in alts]:
            bad.append("slides %s, expected %s" % (got["slides"] or "none", " or ".join(str(sorted(x) or "none") for x in alts)))
    for k in ("lifters", "arcs"):
        if k in exp and not exp[k][0] <= got[k] <= exp[k][1]:
            bad.append("%s %d, expected %d-%d" % (k, got[k], *exp[k]))
    if "stuck_max" in exp and got["stuck"] > exp["stuck_max"] + 1e-9:
        bad.append("stuck %.1f %% of its area, expected at most %.1f %%" % (100 * got["stuck"], 100 * exp["stuck_max"]))
    if want_blocks and not exp.get("note"):
        if got["blocks_note"]:
            bad.append("blocks: " + got["blocks_note"])
        elif got["unaccounted_pct"] is None:
            bad.append("no blocks")
        elif got["unaccounted_pct"] > 1:
            bad.append("blocks lose %.1f %% of the steel" % got["unaccounted_pct"])
    return bad


def run_case(name, step, exp, out, settings, want_blocks):
    s = dict(BASE_SETTINGS, **(settings or {}))
    if not want_blocks:
        s["blocks"] = []
    sp = os.path.join(out, name + ".settings.json"); json.dump(s, open(sp, "w"))
    dj = os.path.join(out, name + ".json"); lg = os.path.join(out, name + ".log")
    t0 = time.time(); crash = None
    for attempt in (1, 2):                       # a crash is run once more, to tell a flaky crash from one that always happens
        with open(lg, "w") as f:
            rc = subprocess.run(RUN + [ENGINE, "data", step, dj, "--settings", sp], stdout=f, stderr=subprocess.STDOUT).returncode
        if not rc and os.path.exists(dj):
            break
        last = [l.strip() for l in open(lg, errors="replace") if l.strip()][-3:]
        os.replace(lg, os.path.join(out, "%s.crash%d.log" % (name, attempt)))
        crash = "engine crashed (exit %s) after: %s" % (rc, " | ".join(last))
    dt = round(time.time() - t0, 1)
    if rc or not os.path.exists(dj):
        return {"name": name, "ok": False, "seconds": dt, "problems": [crash + "; crashed again on a second run"]}
    flaky = [crash + "; the second run passed"] if crash else []
    tl = json.load(open(dj)).get("tooling", [])
    if not tl:
        return {"name": name, "ok": exp.get("note") is True, "seconds": dt, "problems": [] if exp.get("note") else ["no tooling entry"]}
    got = summary(tl[0])
    bad = flaky + check(got, exp, want_blocks)
    return {"name": name, "ok": not bad, "seconds": dt, "got": got, "expect": {k: list(v) if isinstance(v, tuple) else v for k, v in exp.items()}, "problems": bad}


def made_up_cases(out, only):
    from build123d import export_step
    from parts import CASES
    sd = os.path.join(out, "steps"); os.makedirs(sd, exist_ok=True)
    for name, build, exp in CASES:
        if only and name not in only:
            continue
        p = os.path.join(sd, name + ".step")
        shape = build(); shape.label = name
        export_step(shape, p)
        yield name, p, exp, None


def local_cases(d, only):
    if not d or not os.path.exists(os.path.join(d, "cases.json")):
        return
    for c in json.load(open(os.path.join(d, "cases.json"))):
        if only and c["name"] not in only:
            continue
        yield "local_" + c["name"], os.path.join(d, c["step"]), c.get("expect", {}), c.get("settings")


def folder_cases(d, n):
    """every STEP in a folder (a public dataset kept outside the fork), or n of them evenly spread: no expected answer, only
    that the engine does not crash and the blocks add up"""
    if not d:
        return
    fs = sorted(os.path.join(r, f) for r, _, ff in os.walk(d) for f in ff if f.lower().endswith((".step", ".stp")))
    if n and n < len(fs):
        fs = [fs[int(i * len(fs) / n)] for i in range(n)]
    for f in fs:
        yield "set_" + os.path.splitext(os.path.basename(f))[0], f, {}, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out"); ap.add_argument("--only", default=""); ap.add_argument("--no-blocks", action="store_true")
    ap.add_argument("--strict", action="store_true", help="exit 1 when a case is wrong (default: only when the engine crashes)")
    ap.add_argument("--exit-zero", action="store_true", help="always exit 0 (a job runner that drops the results of a failed job)")
    ap.add_argument("--local", default=os.environ.get("MYCAD_BENCH_LOCAL", ""))
    ap.add_argument("--folder", default="", help="also every STEP in this folder: crash and blocks check only")
    ap.add_argument("--sample", type=int, default=0, help="with --folder: only this many, evenly spread")
    ap.add_argument("--only-folder", action="store_true", help="with --folder: skip the made-up and local cases")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    only = set(x for x in a.only.split(",") if x)
    res = []
    cases = [] if a.only_folder else list(made_up_cases(a.out, only)) + list(local_cases(a.local, only))
    for name, step, exp, st in cases + list(folder_cases(a.folder, a.sample)):
        r = run_case(name, step, exp, a.out, st, not a.no_blocks)
        res.append(r)
        print("%-24s %-4s %6.1fs  %s" % (name, "ok" if r["ok"] else "FAIL", r["seconds"], "; ".join(r["problems"])), flush=True)
    n = sum(r["ok"] for r in res)
    json.dump(res, open(os.path.join(a.out, "report.json"), "w"), indent=1)
    with open(os.path.join(a.out, "report.md"), "w") as f:
        f.write("# Tooling bench: %d of %d right\n\n| case | result | time | what differs |\n|---|---|---|---|\n" % (n, len(res)))
        for r in res:
            f.write("| %s | %s | %.0f s | %s |\n" % (r["name"], "ok" if r["ok"] else "**wrong**", r["seconds"], "; ".join(r["problems"]) or ""))
    print("%d of %d right" % (n, len(res)))
    crashed = any("crashed" in " ".join(r["problems"]) for r in res)   # flaky ones too
    sys.exit(0 if a.exit_zero else 1 if crashed or (a.strict and n < len(res)) else 0)


if __name__ == "__main__":
    main()
