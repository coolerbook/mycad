# SPDX-License-Identifier: MIT
"""Standalone split-line / tool viewer page from the engine's data.json (engine.py viewer DATA.json OUT.html).
One self-contained HTML file: viewer/viewer.js bundled with three.js by esbuild, the data gzip-packed and base64-inlined.
Project files (both optional, data only): settings JSON (names, groups, explode, which slides, extra line sets, title) and
findings JSON (list of {title, text, tone, at, dir, dist, show, hide, mold, open}). See README.md."""
import base64, gzip, json, os, re, subprocess, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
VIEWER = os.path.join(HERE, "viewer")
SIDE_NAME = {0: "between", 1: "+X", 2: "-X", 3: "+Y", 4: "-Y", 5: "+Z", 6: "-Z"}

STYLE = {  # id: label, colour, width, on at start, extra
    "split_ok": ("Split line on an edge of the outside (tangent or sharp)", "#16a34a", 4.5, True, {}),
    "split_off": ("Split line across a face of the outside", "#e0119d", 6, True, {}),
    "trim": ("Outline of a trim, window, foot or screw", "#2563eb", 2.5, True, {}),
    "tool_parting": ("Tool parting line (cavity meets core)", "#0d9488", 3, True, {}),
    "tool_slide": ("Tool slide line (side action)", "#7c3aed", 4, True, {"dashed": True}),
}


def norm(x):
    return re.sub(r"[^A-Za-z0-9]+", "_", x or "").strip("_").lower()


def u64(s, dt):
    return np.frombuffer(base64.b64decode(s), dt)


def b64(a):
    return base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()


def rule_for(settings, name, path):
    for r in settings.get("parts", []):
        m = norm(r.get("match", ""))
        if m and (norm(name).startswith(m) or norm(path.split("/")[-1]).startswith(m)):
            return r
    return None


def matches(settings_names, part):
    return any(norm(part["name"]).startswith(norm(n)) or norm(part["short"]).startswith(norm(n)) for n in settings_names)


def build(D, out, settings=None, findings=None):
    settings = settings or {}; findings = findings or []
    P = D["parts"]
    center = np.array(D["center"]); radius = D["radius"]
    parts = []
    for i, p in enumerate(P):
        r = rule_for(settings, p["name"], p["path"]) or {}
        c = (np.array(p["lo"]) + np.array(p["hi"])) / 2
        auto = ((c - center) * 0.6).round(1).tolist()
        parts.append({"name": p["name"], "short": r.get("short", p["name"].replace("_", " ").strip()), "group": r.get("group", re.sub(r"_+", " ", p["group"]).strip()), "role": r.get("role", p["role"]),
                      "color": r.get("color", p["color"]), "V": p["V"], "T": p["T"], "explode": r.get("explode", auto), "hidden": bool(r.get("hidden"))})

    # ---- line sets
    groups_join = [set(g) for g in settings.get("joined_groups", [])]
    within = settings.get("split_within_group", False)
    def pair_ok(a, b):
        if not within or b < 0:
            return True
        g = {parts[a]["group"], parts[b]["group"]}
        return len(g) == 1 or g in groups_join
    sets = {k: {"segs": [], "own": []} for k in STYLE}
    custom = settings.get("line_sets", [])
    for cs in custom:
        sets[cs["id"]] = {"segs": [], "own": []}
    slide_rule = {norm(k): set(v) for k, v in settings.get("slides", {}).items()}
    stats, slide_len = {}, {}

    def custom_target(src, a, b, s):
        for cs in custom:
            if src not in cs.get("from", [src]):
                continue
            if cs.get("parts") and not (matches(cs["parts"], parts[a]) and (b < 0 or matches(cs["parts"], parts[b]))):
                continue
            if cs.get("box"):
                lo, hi = np.array(cs["box"][0]), np.array(cs["box"][1])
                if not (np.all(s[:3] >= lo) and np.all(s[:3] <= hi) and np.all(s[3:] >= lo) and np.all(s[3:] <= hi)):
                    continue
            return cs["id"]
        return None

    for kind, L in D["lines"].items():
        if not L["n"]:
            continue
        S = u64(L["segs"], np.float32).reshape(-1, 6); A = u64(L["a"], np.int16); B = u64(L["b"], np.int16); SD = u64(L["side"], np.int8)
        for s, a, b, sd in zip(S, A, B, SD):
            a, b = int(a), int(b)
            if kind.startswith("split"):
                if b >= 0 and not pair_ok(a, b):
                    continue
                both_shell = parts[a]["role"] == "shell" and (b >= 0 and parts[b]["role"] == "shell")
                tgt = kind if both_shell else "trim"
                if both_shell and b >= 0:
                    key = (min(a, b), max(a, b), a)
                    st = stats.setdefault(key, [0.0, 0.0]); seg = float(np.linalg.norm(s[3:] - s[:3])); st[0] += seg
                    if kind == "split_ok":
                        st[1] += seg
            else:
                if parts[a]["role"] != "shell":
                    continue
                if kind == "tool_slide":
                    allowed = next((v for k, v in slide_rule.items() if norm(parts[a]["name"]).startswith(k) or norm(parts[a]["short"]).startswith(k)), None)
                    if allowed is not None and sd != 0 and SIDE_NAME[int(sd)] not in allowed:
                        continue
                    if allowed is not None and not allowed:
                        continue
                    k2 = (parts[a]["short"], SIDE_NAME[int(sd)]); slide_len[k2] = slide_len.get(k2, 0.0) + float(np.linalg.norm(s[3:] - s[:3]))
                tgt = kind
            tgt = custom_target(tgt, a, b, s) or tgt
            sets[tgt]["segs"].append(s); sets[tgt]["own"].append(a)

    for k, seg in D.get("outer_edges", {}).items():   # edges of the outer form, when the engine had one
        sets[k] = {"segs": list(u64(seg, np.float32).reshape(-1, 6)), "own": []}
        sets[k]["own"] = [-1] * len(sets[k]["segs"])
    style = dict(STYLE)
    style["tangent"] = ("Outer form: tangent edges (where a split can hide)", "#0891b2", 1.5, False, {"dashed": True})
    style["sharp"] = ("Outer form: sharp edges", "#334155", 1.5, False, {"dashed": True})
    for cs in custom:
        style[cs["id"]] = (cs.get("label", cs["id"]), cs.get("color", "#e0119d"), cs.get("width", 5), cs.get("on", True), {"dashed": True} if cs.get("dashed") else {})
    for k, v in settings.get("set_style", {}).items():
        if k in style:
            lab, col, w, on, ex = style[k]
            style[k] = (v.get("label", lab), v.get("color", col), v.get("width", w), v.get("on", on), {"dashed": v.get("dashed", ex.get("dashed", False))})
    outsets = []
    for k, (lab, col, w, on, ex) in style.items():
        s = sets.get(k)
        if not s or not s["own"]:
            continue
        outsets.append({"id": k, "label": lab, "color": int(col[1:], 16), "colorCss": col, "width": w, "on": on,
                        "segs": b64(np.array(s["segs"], np.float32)), "owner": b64(np.array(s["own"], np.int16)), **ex})

    # ---- tooling: faces each part's slides form (overlay), tool pieces and blocks per part
    slide_tris = []
    mold = []
    for t in D.get("tooling", []):
        a = t["part"]
        label = parts[a]["short"]
        for p in t["pieces"]:
            if p["kind"] == "slider":
                allowed = next((v for k, v in slide_rule.items() if norm(parts[a]["name"]).startswith(k) or norm(label).startswith(k)), None)
                side = p["name"].split()[-1]
                if allowed is None or side in allowed:
                    slide_tris.append((u64(p["tris"], np.float32), a))
        mold.append({"label": label, "part": a, "pull": t.get("pull", "Z"), "note": t.get("note") or t.get("blocks_note"),
                     "pieces": [{"kind": p["kind"], "name": p["name"], "dir": p["dir"], "n": p["n"], "area": p["area"], "V": p["tris"]} for p in t["pieces"]],
                     "blocks": [{"kind": x["kind"], "name": x["name"], "dir": x["dir"], "vol": x["vol_cm3"], "V": x["V"], "T": x["T"],
                                **{k: x[k] for k in ("axis", "pivot", "sense", "angle", "clash_pct") if k in x}} for x in t["blocks"]]})
    overlay = None
    if slide_tris:
        overlay = {"V": b64(np.concatenate([v for v, _ in slide_tris]).astype(np.float32)),
                   "owner": b64(np.concatenate([np.full(len(v) // 9, o, np.int16) for v, o in slide_tris]))}

    # ---- stats (split length per shell pair, counted from the side that found more of it)
    best = {}
    for (lo_, hi_, a), v in stats.items():
        if v[0] > best.get((lo_, hi_), [0, 0])[0]:
            best[(lo_, hi_)] = v
    stats_out = {"pairs": {}, "slides": {}, "blocks": {}}
    for (a, b), v in sorted(best.items(), key=lambda x: -x[1][0]):
        k = " | ".join(sorted((parts[a]["short"], parts[b]["short"])))
        stats_out["pairs"][k] = {"length_mm": round(v[0], 1), "on_edge_mm": round(v[1], 1), "on_edge_pct": round(100 * v[1] / v[0]) if v[0] else 0}
    for (n, sd), v in sorted(slide_len.items()):
        stats_out["slides"]["%s %s" % (n, sd)] = round(v, 1)
    for m in mold:
        if m["blocks"]:
            stats_out["blocks"][m["label"]] = {b["name"]: b["vol"] for b in m["blocks"]}
    json.dump(stats_out, open(out[:-5] + ".stats.json", "w"), indent=1)
    for k, v in stats_out["pairs"].items():
        print("%-50s %7.1f mm  %3d %% on edges" % (k, v["length_mm"], v["on_edge_pct"]))
    for k, v in stats_out["slides"].items():
        print("slide %-40s %7.1f mm" % (k, v))
    for k, v in stats_out["blocks"].items():
        print("blocks %-30s %s" % (k, ", ".join("%s %.1f cm3" % x for x in v.items())))

    title = settings.get("title") or "Split lines and tooling: " + D.get("source", "")
    data = {"title": title, "subtitle": settings.get("subtitle", "Split lines where the outside parts meet, mould tool lines and tool blocks, from " + D.get("source", "") + "."),
            "clear": settings.get("clear", "window|lens|glass|clear"), "startView": settings.get("start_view", [-0.75, 1, 0.6]),
            "cover": settings.get("cover"), "mold": mold, "slideFaces": overlay, "parts": parts, "sets": outsets, "findings": findings,
            "center": D["center"], "radius": radius}
    bundle = bundle_js()
    html = open(os.path.join(VIEWER, "viewer.html")).read().replace("<title>Split lines</title>", "<title>" + esc(title) + "</title>")
    packed = base64.b64encode(gzip.compress(json.dumps(data, separators=(",", ":")).encode(), 9)).decode()
    loader = ("(async()=>{const b=atob('" + packed + "');const u=new Uint8Array(b.length);for(let i=0;i<b.length;i++)u[i]=b.charCodeAt(i);"
              "const t=await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'))).text();window.SPLIT_DATA=JSON.parse(t);"
              "const s=document.createElement('script');s.src=URL.createObjectURL(new Blob([document.getElementById('bundle').textContent],{type:'text/javascript'}));document.body.appendChild(s);})();")
    html = html.replace("<script>/*DATA*/</script>", "<script>" + loader + "</script>").replace(
        "<script>/*BUNDLE*/</script>", '<script type="text/plain" id="bundle">' + bundle.replace("</script", "<\\/script") + "</script>")
    open(out, "w").write(html)
    mb = os.path.getsize(out) / 1e6
    print("wrote", out, round(mb, 1), "MB" + ("  (over 20 MB: raise mesh_tol or leave parts out)" if mb > 20 else ""))
    return stats_out


def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def bundle_js():
    """viewer.js + three.js as one minified script (esbuild from viewer/node_modules; `npm ci` there once)"""
    eb = os.path.join(VIEWER, "node_modules", ".bin", "esbuild")
    if not os.path.exists(eb):
        subprocess.run(["npm", "ci", "--no-audit", "--no-fund", "--silent"], cwd=VIEWER, check=True)
    return subprocess.run([eb, "viewer.js", "--bundle", "--minify", "--format=iife"], capture_output=True, text=True, check=True, cwd=VIEWER).stdout


if __name__ == "__main__":
    a = sys.argv[1:]
    load = lambda p: json.load(open(p)) if p else None
    build(json.load(open(a[0])), a[1], load(a[2] if len(a) > 2 else None), load(a[3] if len(a) > 3 else None))
