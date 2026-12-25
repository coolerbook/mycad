"""Tooling engine: split lines, mould tool lines, tool pieces and tool blocks from one STEP, and a standalone 3D viewer page.
One copy, used by the MyCAD server (analyze.py, blocks.py) and by project scripts that publish a standalone page.

    cadpy engine.py data DESIGN.step OUT.json [--settings S.json] [--outer BLOCK.step]
        everything a standalone viewer needs: part meshes (name, path, group, colour, role), the four line kinds
        (split_ok, split_off, tool_parting, tool_slide), tool pieces of every moulded shell, solid blocks for the larger
        ones, and stats (split length per part pair, share on edges, slide line lengths, block volumes).
    python3 engine.py viewer DATA.json OUT.html [--settings S.json] [--findings F.json]
        one self-contained HTML page (three.js bundle + gzip-packed data). Also writes OUT.stats.json.
    cadpy engine.py all DESIGN.step OUTDIR [--settings S.json] [--findings F.json]
        data + viewer: OUTDIR/data.json, OUTDIR/viewer.html, OUTDIR/viewer.stats.json.
    cadpy engine.py lines DESIGN.step OUT.json            (same as analyze.py: the MyCAD layer)
    cadpy engine.py blocks DESIGN.step BODY OUT.json [x,y,z] (same as blocks.py: the MyCAD tool view)

Settings (optional JSON, data only) are described in README.md. Progress lines: "PROGRESS fraction stage" on stdout."""
import argparse, base64, json, os, re, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
VERSION = "1"


def norm(x):
    return re.sub(r"[^A-Za-z0-9]+", "_", x or "").strip("_").lower()


def load_json(path, default):
    return json.load(open(path)) if path else default


def part_rule(settings, label, path):
    """first settings["parts"] entry whose match is a prefix of the leaf label (or of the last path element), names compared loosely"""
    for r in settings.get("parts", []):
        m = norm(r.get("match", ""))
        if m and (norm(label).startswith(m) or norm(path.split("/")[-1]).startswith(m)):
            return r
    return None


def b64(a):
    import numpy as np
    return base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()


# ---------------------------------------------------------------- data
def slide_rule(settings, b):
    """the slides the settings allow for this part (setting `slides`), or None for all"""
    for k, v in settings.get("slides", {}).items():
        if norm(b.label).startswith(norm(k)):
            return list(v)
    return None


def pull_rule(settings, b):
    """the way the settings say this part opens (setting `pull`: {part: "X" | "Y" | "Z"}), or None to choose it"""
    for k, v in settings.get("pull", {}).items():
        if norm(b.label).startswith(norm(k)):
            return str(v).upper().strip("+-")
    return None


def turn_blocks_back(blocks, R):
    """tool blocks made with the part turned to open along Z, turned back to the design (meshes, directions, slide names)"""
    import numpy as np
    from tooling_lib import unturn, side_name
    if np.allclose(R, np.eye(3)):
        return blocks
    out = []
    for x in blocks:
        y = dict(x); y["V"] = unturn(R, np.array(x["V"], float).reshape(-1, 3)).round(2).ravel().tolist()
        y["dir"] = unturn(R, x["dir"]).round(3).tolist()
        if x["kind"] == "arc":
            y["axis"] = unturn(R, x["axis"]).round(3).tolist(); y["pivot"] = unturn(R, x["pivot"]).round(2).tolist()
        if x["kind"] == "slider":
            y["name"] = "Slide " + side_name(y["dir"])
        out.append(y)
    return out


def tooling_note(b, C):
    """why a part cannot be tooled as exported, or None: faces that come out of the tool in no direction, or one part made of
    separate solids (two side ears in one body: each needs its own mould)"""
    import numpy as np
    notes = []
    try:
        S = b.shape.solids()
        if len(S) > 1:
            big = [s for s in S if s.volume > 0.2 * max(x.volume for x in S)]
            if len(big) > 1:
                notes.append("it is %d separate solids in one part: export and tool each on its own" % len(big))
    except Exception:
        pass
    if C is not None:
        a = C["area"]; bad = float(a[np.array(C["cls"]) == "none"].sum()); tot = float(a.sum())
    if C is not None and tot > 0 and bad > 0.1 * tot:
        notes.append("%.0f %% of its faces come out of the tool in no direction (undercuts that need a lifter, a slide or a change to the part)" % (100 * bad / tot))
    return "can't be tooled as exported: " + "; ".join(notes) if notes else None


def blocks_with_limit(fn, args, limit_s):
    """tool_blocks(*args) in a fresh worker process (blocks.py --worker); None if it takes longer than limit_s; a failure is raised
    with the worker's error (its traceback is on stderr), so a crash is never reported as too slow.
    A fresh process, not a fork: the CAD kernel's thread pool deadlocks in a forked child, and a boolean can hang."""
    import pickle, tempfile, types
    b, C, pcs, shape, p0, p1, sides = args
    from build123d import Face, Solid
    # plain copies: shapes read from STEP carry a colour object that does not pickle
    lite = types.SimpleNamespace(V=b.V, T=b.T, tri_of=b.tri_of, faces=[Face(f.wrapped) for f in b.faces], lo=b.lo, hi=b.hi, skin=b.skin)
    d = tempfile.mkdtemp(prefix="tooling_blocks_")
    inp, out = os.path.join(d, "in.pkl"), os.path.join(d, "out.pkl")
    from build123d import Compound
    solids = [Solid(x.wrapped) for x in shape.solids()]
    pickle.dump((lite, C, pcs, solids[0] if len(solids) == 1 else Compound(children=solids), p0, p1, sides), open(inp, "wb"))
    pr = subprocess.Popen([sys.executable, os.path.join(HERE, "blocks.py"), "--worker", inp, out])
    try:
        pr.wait(timeout=limit_s)
        if pr.returncode == 0 and os.path.exists(out):
            return pickle.load(open(out, "rb"))
        err = os.path.join(d, "error.txt")
        raise RuntimeError(open(err).read().strip() if os.path.exists(err) else "the blocks worker stopped (exit %s)" % pr.returncode)
    except subprocess.TimeoutExpired:
        pr.kill(); pr.wait(); return None
    finally:
        for f in (inp, out, os.path.join(d, "error.txt")):
            if os.path.exists(f):
                os.unlink(f)
        os.rmdir(d)


def cmd_data(step, out, settings):
    import numpy as np
    from tooling_lib import load_bodies, Outside, mark_skin, classify, pieces, color_of, log, progress, choose_pull, unturn, world_pieces, sides_in_pull
    from lines import find_lines, skin_area, KINDS, SHELL_SKIN_MM2
    from blocks import tool_blocks

    bodies = load_bodies(step, tol=settings.get("mesh_tol", 0.08), skip=tuple(settings.get("skip", [])), p0=0.02, p1=0.15)
    log(len(bodies), "bodies")
    progress("Finding the outside", 0.17)
    OUT = Outside(bodies)
    for b in bodies:
        mark_skin(b, OUT)
    OF = None
    if settings.get("outer_form"):
        from outer import OuterForm
        progress("Reading the outer form", 0.19)
        OF = OuterForm(settings["outer_form"])
        for b in bodies:
            OF.mark_skin(b)
    rules = {b.idx: part_rule(settings, b.label, b.path) for b in bodies}
    sa = {b.idx: skin_area(b) for b in bodies}
    has_roles = any("role" in r for r in settings.get("parts", []))
    def role(b):
        r = rules[b.idx]
        if r and r.get("role"):
            return r["role"]
        if has_roles and settings.get("only_listed"):
            return None
        return "shell" if sa[b.idx] > settings.get("shell_skin_mm2", SHELL_SKIN_MM2) else "trim" if b.skin.any() else "inside"
    roles = {b.idx: role(b) for b in bodies}
    shells = [b.idx for b in bodies if roles[b.idx] == "shell"]
    R = find_lines(bodies, OUT, shells=shells, p0=0.22, p1=0.6, outside_test=OF is None, slides={b.idx: slide_rule(settings, b) for b in bodies},
                   pulls={b.idx: pull_rule(settings, b) for b in bodies})
    if OF is not None:
        OF.judge_splits(R)

    # which parts go into the page: listed ones, or every part with an outside skin (all parts with --all-parts / "all_parts")
    def shown(b):
        if settings.get("only_listed"):
            return rules[b.idx] is not None
        return settings.get("all_parts") or b.skin.any()
    keep = [b for b in bodies if shown(b)]
    new = {b.idx: k for k, b in enumerate(keep)}
    by_idx = {b.idx: b for b in bodies}

    def group(b):
        r = rules[b.idx]
        if r and r.get("group"):
            return r["group"]
        segs = [s for s in b.path.split("/") if s]
        return segs[1] if len(segs) > 2 else "Parts"

    parts = []
    for b in keep:
        parts.append({"name": b.label or b.path.split("/")[-1], "path": b.path, "group": group(b), "role": roles[b.idx] or "trim",
                      "color": color_of(b.shape), "skin_mm2": round(sa[b.idx], 1),
                      "lo": b.lo.round(3).tolist(), "hi": b.hi.round(3).tolist(),
                      "V": b64(b.V.astype(np.float32)), "T": b64(b.T.astype(np.uint32))})

    lines = {}
    for k in KINDS:
        rows = [(s, m) for s, m in zip(R["segs"][k], R["meta"][k]) if m[0] in new]
        segs = np.array([s for s, _ in rows], np.float32).reshape(-1, 6)
        a = np.array([new[m[0]] for _, m in rows], np.int16)
        bb = np.array([new.get(m[1], -1) for _, m in rows], np.int16)
        sd = np.array([m[2] for _, m in rows], np.int8)
        lines[k] = {"n": len(rows), "segs": b64(segs), "a": b64(a), "b": b64(bb), "side": b64(sd)}

    # tool pieces for every shell shown, blocks for the chosen ones
    want_blocks = settings.get("blocks")
    if want_blocks is None:
        ranked = sorted([i for i in shells if i in new], key=lambda i: -sa[i])
        want_blocks = [by_idx[i].path for i in ranked[: settings.get("max_blocks", 6)]]
    want_ids = set()
    for w in want_blocks:
        hit = [b for b in keep if b.path == w] or [b for b in keep if norm(b.label).startswith(norm(w))]
        want_ids |= {b.idx for b in hit[:1]}
    tooling = []
    todo = [i for i in shells if i in new] + [i for i in want_ids if i not in shells]
    for n, i in enumerate(todo):
        b = by_idx[i]
        progress("Tool blocks: " + b.label, 0.6 + 0.38 * n / max(1, len(todo)))
        if i in R["cls"]:
            C, pcs, _, bt, pull = R["cls"][i]
        else:
            try:
                pull, bt, C = choose_pull(b, pull_rule(settings, b)); pcs, _ = pieces(bt, C)
            except Exception as e:
                log("classify failed", b.path, e); continue
        # the part is tooled turned so that it opens along Z (bt); everything that goes into the page is turned back
        Rm = getattr(bt, "pull_R", np.eye(3))
        entry = {"part": new[i], "label": parts[new[i]]["name"], "pull": pull, "blocks": [], "partingZ": None,
                 "pieces": [{"kind": w["kind"], "name": w["name"], "dir": w["dir"], "n": len(p["faces"]),
                             **{k: w[k] for k in ("axis", "pivot", "sense", "angle") if k in w},
                             "area": round(float(C["area"][p["faces"]].sum()), 1),
                             "tris": b64((bt.V[bt.T[np.concatenate([bt.tri_of[f] for f in p["faces"]])]] @ Rm).astype(np.float32))}
                            for p, w in zip(pcs, world_pieces(pcs, Rm))]}
        why = tooling_note(b, C)
        if why:
            entry["note"] = why; log(b.label, why)
        if i in want_ids and why and "separate solids" in why:
            entry["blocks_note"] = "left out: " + why
        elif i in want_ids:
            try:
                TB = blocks_with_limit(tool_blocks, (bt, C, pcs, bt.shape, 0.6 + 0.38 * n / len(todo), 0.6 + 0.38 * (n + 1) / len(todo), sides_in_pull(slide_rule(settings, b), Rm)),
                                       settings.get("blocks_timeout_s", 600))
                if TB is None:
                    log("blocks took longer than %ss, left out:" % settings.get("blocks_timeout_s", 600), b.path)
                    entry["blocks_note"] = "left out: took too long"
                    tooling.append(entry); continue
                entry["partingZ"] = TB["partingZ"]; entry["steel_cm3"] = TB["steel_cm3"]; entry["unaccounted_pct"] = TB["unaccounted_pct"]
                TB["blocks"] = turn_blocks_back(TB["blocks"], Rm)
                clash = [x for x in TB["blocks"] if x["kind"] == "arc" and x.get("clash_pct", 0) > 10]
                if clash:
                    w = "%s meet%s the part as %s swing%s out: the part needs a change there (e.g. round the trapped face about the pivot)" % (
                        ", ".join(x["name"] for x in clash), "s" if len(clash) == 1 else "", "it" if len(clash) == 1 else "they", "s" if len(clash) == 1 else "")
                    entry["note"] = (entry.get("note") + "; " + w) if entry.get("note") else "can't be tooled as exported: " + w
                entry["blocks"] = [{"kind": x["kind"], "name": x["name"], "dir": x["dir"], "vol_cm3": x["vol_cm3"], **({"optional": True} if x.get("optional") else {}),
                                    **{k: x[k] for k in ("axis", "pivot", "sense", "angle", "clash_pct") if k in x}, "V": b64(np.array(x["V"], np.float32)), "T": b64(np.array(x["T"], np.uint32))} for x in TB["blocks"]]
            except Exception as e:
                log("blocks failed", b.path, e)
                entry["blocks_note"] = "left out: failed (%s)" % str(e)[:200]
        tooling.append(entry)
        log("tooling", b.label, [(x["name"], x["vol_cm3"]) for x in entry["blocks"]])

    # stats
    # each split is found from both bodies' edges: per pair keep the side that found more of it
    seen = {}
    for k in ("split_ok", "split_off"):
        for sg, m in zip(R["segs"][k], R["meta"][k]):
            if m[0] not in new or m[1] not in new:
                continue
            L = float(np.linalg.norm(sg[3:] - sg[:3]))
            p = seen.setdefault((new[m[0]], new[m[1]]), [0.0, 0.0]); p[0] += L
            if k == "split_ok":
                p[1] += L
    pairs = {}
    for (a, c), v in seen.items():
        key = (min(a, c), max(a, c))
        if v[0] > pairs.get(key, [0, 0])[0]:
            pairs[key] = v
    slides = {}
    names = {1: "+X", 2: "-X", 3: "+Y", 4: "-Y", 5: "+Z", 6: "-Z", 0: "between slides"}
    for s, m in zip(R["segs"]["tool_slide"], R["meta"]["tool_slide"]):
        if m[0] in new:
            key = (new[m[0]], names[m[2]]); slides[key] = slides.get(key, 0.0) + float(np.linalg.norm(s[3:] - s[:3]))
    tot = sum(v[0] for v in pairs.values()); on = sum(v[1] for v in pairs.values())
    stats = {"split_mm": round(tot, 1), "split_on_edge_mm": round(on, 1), "split_on_edge_pct": round(100 * on / tot) if tot else 0,
             "pairs": [{"a": a, "b": c, "names": [parts[a]["name"], parts[c]["name"]], "length_mm": round(v[0], 1),
                        "on_edge_mm": round(v[1], 1), "on_edge_pct": round(100 * v[1] / v[0]) if v[0] else 0}
                       for (a, c), v in sorted(pairs.items(), key=lambda x: -x[1][0])],
             "slides": [{"part": a, "name": parts[a]["name"], "side": sd, "length_mm": round(v, 1)} for (a, sd), v in sorted(slides.items())],
             "blocks": [{"part": t["part"], "name": t["label"], "blocks": {x["name"]: x["vol_cm3"] for x in t["blocks"]},
                         "steel_cm3": t["steel_cm3"], "unaccounted_pct": t["unaccounted_pct"]} for t in tooling if t["blocks"]]}
    allV = np.vstack([by_idx[i].V for i in new]) if new else np.zeros((1, 3))
    lo, hi = allV.min(0), allV.max(0)
    if OF is not None:
        data_outer = {k: b64(np.concatenate([np.stack([p[:-1], p[1:]], 1).reshape(-1, 6) for kk, p in OF.edges if kk == k]).astype(np.float32))
                      for k in ("tangent", "sharp") if any(kk == k for kk, _ in OF.edges)}
    else:
        data_outer = {}
    data = {"engine": VERSION, "source": os.path.basename(step), "outer_form": os.path.basename(settings.get("outer_form", "")), "outer_edges": data_outer, "parts": parts, "lines": lines, "tooling": tooling, "stats": stats,
            "center": ((lo + hi) / 2).round(3).tolist(), "radius": round(float(np.linalg.norm(hi - lo) / 2), 3)}
    json.dump(data, open(out, "w"), separators=(",", ":"))
    progress("Done", 1.0)
    log("wrote", out, round(os.path.getsize(out) / 1e6, 1), "MB;", len(parts), "parts,", {k: v["n"] for k, v in lines.items()})
    return data


# ---------------------------------------------------------------- viewer
def cmd_viewer(data_path, out, settings, findings):
    from build_viewer import build
    build(json.load(open(data_path)), out, settings, findings)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["data", "viewer", "all", "lines", "blocks"])
    ap.add_argument("args", nargs="*")
    ap.add_argument("--settings")
    ap.add_argument("--findings")
    ap.add_argument("--outer", help="STEP of the outer form (solid block): judge skin and edges by it")
    ap.add_argument("--all-parts", action="store_true", help="also put parts with no outside skin into the page")
    a = ap.parse_args()
    settings = load_json(a.settings, {})
    if a.outer:
        settings["outer_form"] = a.outer
    if a.all_parts:
        settings["all_parts"] = True
    findings = load_json(a.findings, [])
    if a.cmd in ("lines", "blocks"):
        script = os.path.join(HERE, "analyze.py" if a.cmd == "lines" else "blocks.py")
        sys.argv = [script] + a.args
        exec(compile(open(script).read(), script, "exec"), {"__name__": "__main__", "__file__": script})
    elif a.cmd == "data":
        cmd_data(a.args[0], a.args[1], settings)
    elif a.cmd == "viewer":
        cmd_viewer(a.args[0], a.args[1], settings, findings)
    else:
        os.makedirs(a.args[1], exist_ok=True)
        dp = os.path.join(a.args[1], "data.json")
        cmd_data(a.args[0], dp, settings)
        cmd_viewer(dp, os.path.join(a.args[1], "viewer.html"), settings, findings)


if __name__ == "__main__":
    main()
