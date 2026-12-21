// Molding check of one part, in a tab beside the Model tab: the user gives the parting line and the side slides,
// the part is coloured by tool piece, undercuts, draft or wall thickness. The calculation (mold.ts) runs here in the browser
// on the mesh already loaded, so every change shows at once. The setup is kept in this browser, never in the design file.
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { useStore } from "./store";
import { getScene } from "./App";
import { groups, hex, useToolTabs, type ToolTab } from "./tooling";
import {
  across, add, analyse, AXES, buildTopo, chainMid, chainsAt, closeLine, cross, dirName, dot, len, loopInfo, loopsThrough, meeting, nearestChain, prepare,
  snapAxis, sub, unit, type Finding, type Limits, type Result, type Setup, type Slide, type Surface, type Topo, type V3,
} from "./mold";

// draft, thinnest and thickest wall: usual guide values, to be set per project in the panel
const MATERIALS: { id: string; lim: Limits }[] = [
  { id: "ABS, PC-ABS", lim: { draft: 1, wallMin: 1.2, wallMax: 3.5 } },
  { id: "PC", lim: { draft: 1, wallMin: 1, wallMax: 3.8 } },
  { id: "PP", lim: { draft: 1, wallMin: 0.7, wallMax: 3.8 } },
  { id: "PA66 (glass filled)", lim: { draft: 1, wallMin: 0.8, wallMax: 2.9 } },
  { id: "POM", lim: { draft: 0.5, wallMin: 0.8, wallMax: 3 } },
];
const COL = { cavity: 0x38bdf8, core: 0xf97316, bad: 0xdc2626, warn: 0xf59e0b, ok: 0x65a30d, plain: 0xa8b0bc, line: 0x0891b2 };
const SLIDE_COL = [0x8b5cf6, 0xec4899, 0x14b8a6, 0xeab308, 0x6366f1, 0x84cc16];
const slideCol = (i: number) => SLIDE_COL[i % SLIDE_COL.length];

type Show = "pieces" | "under" | "draft" | "wall";
const SHOW: { id: Show; label: string }[] = [
  { id: "pieces", label: "Tool side" },
  { id: "under", label: "Undercuts" },
  { id: "draft", label: "Draft" },
  { id: "wall", label: "Walls" },
];
/** what the next click in the view does; target "" = the parting line, else a slide's id */
type Tool = { k: "edges" | "sketch" | "face"; target: string } | null;

const empty = (): Setup => ({ pull: null, flip: false, parting: { kind: "none" }, slides: [], limits: { ...MATERIALS[0].lim } });
const geoCache = new Map<string, { T: Topo; S: Surface }>();
const keyOf = (tab: ToolTab) => `mycad.mold.${useStore.getState().session?.path || ""}|${tab.tool}|${tab.inst}`;
function loadSetup(key: string): Setup {
  try {
    const d = JSON.parse(localStorage.getItem(key) || "null");
    if (d?.parting && Array.isArray(d.slides) && d.limits) return { ...empty(), ...d };
  } catch {
    /* start fresh */
  }
  return empty();
}

export function MoldView() {
  const tt = useToolTabs();
  const mesh = useStore((s) => s.mesh);
  const tab = tt.tabs.find((t) => t.id === tt.active);
  if (!tab?.mold || !mesh) return null;
  return <Panel key={tab.id + "|" + mesh.revision} tab={tab} revision={mesh.revision} />;
}

function Panel({ tab, revision }: { tab: ToolTab; revision: number }) {
  const store = useMemo(() => keyOf(tab), [tab.id]);
  const [setup, setSetup] = useState<Setup>(() => loadSetup(store));
  const [geo, setGeo] = useState<{ T: Topo; S: Surface } | null>(null);
  const [res, setRes] = useState<Result | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(true);
  const [show, setShow] = useState<Show>("pieces");
  const [tool, setTool] = useState<Tool>(null);
  const [folded, setFolded] = useState(false);
  const [whole, setWhole] = useState(true);
  const [draft, setDraft] = useState<V3[]>([]); // points of the line being drawn
  const [pin, setPin] = useState<Finding | null>(null);
  const section = useStore((s) => s.section.on);
  const explode = useStore((s) => s.explode);
  const last = useRef<{ id: number; alts: number[][]; i: number } | null>(null);
  const phone = window.innerWidth < 768;

  const change = (u: Partial<Setup> | ((s: Setup) => Partial<Setup>)) =>
    setSetup((s) => {
      const n = { ...s, ...(typeof u === "function" ? u(s) : u) };
      try {
        localStorage.setItem(store, JSON.stringify(n));
      } catch {
        /* private window: the setup lives as long as the tab */
      }
      return n;
    });
  const setSlide = (id: string, u: Partial<Slide>) => change((s) => ({ slides: s.slides.map((x) => (x.id === id ? { ...x, ...u } : x)) }));

  // --- the part's mesh, once
  useEffect(() => {
    const k = `${useStore.getState().session?.sessionId}|${revision}|${tab.inst}`;
    const hit = geoCache.get(k);
    if (hit) return setGeo(hit);
    const t = setTimeout(() => {
      try {
        const m = getScene()?.instanceMesh(tab.inst);
        if (!m || !m.body.faces.length) throw new Error("This body has no faces to check.");
        const T = buildTopo(m.body, m.matrix);
        const g = { T, S: prepare(T) };
        if (geoCache.size > 4) geoCache.delete(geoCache.keys().next().value!);
        geoCache.set(k, g);
        setGeo(g);
      } catch (e: any) {
        setErr(e.message || String(e));
        setBusy(false);
      }
    }, 40);
    return () => clearTimeout(t);
  }, []);
  // --- the check, after every change
  useEffect(() => {
    if (!geo) return;
    setBusy(true);
    const t = setTimeout(() => {
      try {
        const r = analyse(geo.T, geo.S, setup);
        (window as any).__mold = { setup, res: r, topo: geo.T };
        setRes(r);
        setErr("");
      } catch (e: any) {
        setErr(e.message || String(e));
      }
      setBusy(false);
    }, 40);
    return () => clearTimeout(t);
  }, [geo, setup]);

  // --- drawing in the view
  const G = useRef<THREE.Group | null>(null);
  useEffect(() => {
    const g = new THREE.Group();
    g.name = "mold-check";
    G.current = g;
    const sc = getScene();
    const box = sc?.instanceBox(tab.inst) ?? new THREE.Box3();
    groups.set(tab.id, { g, blocks: [], faces: new THREE.Group(), size: 1, box });
    sc?.addOverlay(g);
    return () => {
      getScene()?.removeOverlay(g);
      clear(g);
      if (groups.get(tab.id)?.g === g) groups.delete(tab.id);
    };
  }, []);
  // an exploded part is drawn away from its place: the colours go with it
  const shift = (): V3 => (getScene()?.designToWorld(tab.inst, [0, 0, 0]) as V3) ?? [0, 0, 0];
  useEffect(() => {
    const g = G.current, sc = getScene();
    if (!g || !sc || !geo) return;
    clear(g);
    g.position.set(...shift());
    if (res) draw(g, geo.T, res, setup, show, section ? sc.clipPlanes() : []);
    if (pin) g.add(dots([pin.at], 0xffffff, 16), dots([pin.at], COL.bad, 10));
    sc.invalidate();
  }, [res, show, section, pin, explode, geo]);

  // --- what a click does
  // edges where cavity and core would meet by the shape alone: a click there takes that whole line first
  const natural = useRef<{ k: string; set: Set<number> } | null>(null);
  const naturalLine = () => {
    const k = JSON.stringify(D);
    if (natural.current?.k !== k) natural.current = { k, set: meeting(geo!.T, analyse(geo!.T, geo!.S, { ...setup, pull: D, flip: false, parting: { kind: "none" }, slides: [] })) };
    return natural.current.set;
  };
  const D: V3 = res?.pull ?? [0, 0, 1];
  const pickedOf = (target: string): V3[] => {
    const r = target ? setup.slides.find((s) => s.id === target)?.region : setup.parting;
    return r?.kind === "edges" ? r.edges : [];
  };
  const setEdges = (target: string, ids: number[]) => {
    const T = geo!.T;
    const edges = ids.map((i) => chainMid(T.chains[i]));
    if (!target) return change({ parting: edges.length ? { kind: "edges", edges } : { kind: "none" }, pull: null, flip: false });
    const l = loopInfo(T, ids);
    const u: Partial<Slide> = { region: edges.length ? { kind: "edges", edges } : { kind: "auto" } };
    if (l.closed && l.normal) {
      // the slide leaves square to its line, away from the part
      const c: V3 = [(T.lo[0] + T.hi[0]) / 2, (T.lo[1] + T.hi[1]) / 2, (T.lo[2] + T.hi[2]) / 2];
      const out = dot(sub(l.loops[0][0], c), l.normal) < 0 ? ([-l.normal[0], -l.normal[1], -l.normal[2]] as V3) : l.normal;
      u.dir = snapAxis(out, 3);
    }
    setSlide(target, u);
  };
  useEffect(() => {
    const sc = getScene();
    if (!sc || !geo || !tool || tool.k === "sketch") return;
    const was = sc.mode;
    sc.mode = tool.k === "face" ? "face" : "edge";
    last.current = null;
    return () => {
      sc.mode = useStore.getState().mode ?? was;
      sc.pickOverride = null;
    };
  }, [tool, geo]);
  useEffect(() => {
    const sc = getScene();
    if (!sc || !geo || !tool || tool.k === "sketch") return;
    const T = geo.T;
    sc.pickOverride = (p) => {
      if (!p || p.instKey !== tab.inst) return;
      if (tool.k === "face") {
        const n = sc.facePlane(p)?.normal;
        if (!n) return useStore.getState().say("Pick a flat face", true);
        if (tool.target) setSlide(tool.target, { dir: snapAxis(n as V3, 0.5) });
        else change({ pull: snapAxis(n as V3, 0.5), flip: false });
        return setTool(null);
      }
      const { id } = nearestChain(T, sub(p.point as V3, shift()));
      if (id < 0) return;
      let now = chainsAt(T, pickedOf(tool.target));
      const L = last.current;
      if (now.includes(id)) {
        if (whole && L && L.id === id && L.i + 1 < L.alts.length) {
          // the same edge again: the next closed line through it
          now = now.filter((x) => !L.alts[L.i].includes(x)).concat(L.alts[L.i + 1]);
          last.current = { ...L, i: L.i + 1 };
        } else {
          const drop = whole ? loopAround(T, now, id) : [id];
          now = now.filter((x) => !drop.includes(x));
          last.current = null;
        }
      } else {
        const up = tool.target ? (setup.slides.find((s) => s.id === tool.target)?.dir ?? D) : D;
        const alts = whole ? loopsThrough(T, id, up, tool.target ? undefined : naturalLine()) : [];
        const add = alts[0] ?? [id];
        now = [...new Set([...now, ...add])];
        last.current = { id, alts, i: 0 };
      }
      setEdges(tool.target, now);
    };
  }, [tool, geo, setup, whole, res]);

  // --- drawing a line on a plane facing the viewer
  const frame = useRef<{ o: V3; x: V3; y: V3; w: V3 } | null>(null);
  const startSketch = (target: string) => {
    const sc = getScene();
    if (!sc || !geo) return;
    const T = geo.T;
    const slide = setup.slides.find((s) => s.id === target);
    let w: V3;
    if (slide) w = unit(slide.dir);
    else {
      // look square at the part from the side nearest to the present view
      const e = sc.eyeDir() as V3;
      const [u, v] = across(D);
      w = [u, v, [-u[0], -u[1], -u[2]] as V3, [-v[0], -v[1], -v[2]] as V3].reduce((a, b) => (dot(b, e) > dot(a, e) ? b : a));
    }
    const y = Math.abs(dot(w, D)) < 0.9 ? unit(add(D, w, -dot(D, w))) : across(w)[1];
    const c: V3 = [(T.lo[0] + T.hi[0]) / 2, (T.lo[1] + T.hi[1]) / 2, (T.lo[2] + T.hi[2]) / 2];
    frame.current = { o: add(c, w, T.diag * 0.6), x: cross(y, w), y, w };
    setDraft([]);
    setTool({ k: "sketch", target });
    sc.setOrtho(true);
    sc.lookFrom(w, sc.instanceBox(tab.inst) ?? undefined);
  };
  useEffect(() => {
    const sc = getScene(), f = frame.current;
    if (!sc || !geo || tool?.k !== "sketch" || !f) return;
    const o = add(f.o, shift());
    const uv = (p: V3) => [dot(sub(p, f.o), f.x), dot(sub(p, f.o), f.y)];
    const q = draft.map(uv);
    const segments = q.slice(1).map((b, i) => [...q[i], ...b]);
    if (tool.target && q.length > 2) segments.push([...q[q.length - 1], ...q[0]]);
    if (!tool.target && q.length) {
      // the line runs on level past both ends
      const s = [...q].sort((a, b) => a[0] - b[0]), r = geo.T.diag;
      segments.push([-r, s[0][1], ...s[0]], [...s[s.length - 1], r, s[s.length - 1][1]]);
    }
    sc.setSketch({ origin: o, x: f.x, y: f.y, segments, points: q });
    sc.onSketchPoint = ([u, v]) => {
      const tol = geo.T.diag * 0.012, l = q[q.length - 1];
      if (tool.target && q.length > 2 && Math.hypot(u - q[0][0], v - q[0][1]) < tol * 1.5) return finish(draft);
      if (l && Math.abs(v - l[1]) < tol) v = l[1]; // nearly level or upright: make it so
      if (l && Math.abs(u - l[0]) < tol) u = l[0];
      setDraft([...draft, add(add(f.o, f.x, u), f.y, v)]);
    };
  }, [tool, draft, geo]);
  useEffect(() => {
    if (tool?.k !== "sketch") return;
    return () => {
      const sc = getScene();
      if (!sc) return;
      sc.onSketchPoint = null;
      sc.setSketch(null);
      sc.setOrtho(useStore.getState().ortho);
    };
  }, [tool]);
  const finish = (pts: V3[]) => {
    const f = frame.current!;
    if (tool?.target) {
      if (pts.length > 2) setSlide(tool.target, { region: { kind: "outline", pts }, dir: f.w });
    } else if (pts.length) change({ parting: { kind: "sketch", view: f.w, pts }, pull: null, flip: false });
    setTool(null);
    setDraft([]);
  };

  // --- the panel
  const ids = geo ? chainsAt(geo.T, pickedOf("")) : [];
  const info = geo && setup.parting.kind === "edges" ? loopInfo(geo.T, ids) : null;
  const level = setup.parting.kind === "sketch" && setup.parting.pts.every((p) => Math.abs(dot(sub(p, (setup.parting as any).pts[0]), D)) < 1e-3) ? dot(setup.parting.pts[0], D) : null;
  const mat = MATERIALS.find((m) => JSON.stringify(m.lim) === JSON.stringify(setup.limits))?.id ?? "";
  const newSlide = (dir: V3) => {
    const s: Slide = { id: Math.random().toString(36).slice(2, 8), dir, region: { kind: "auto" } };
    change((x) => ({ slides: [...x.slides, s] }));
    return s;
  };
  const freeDir = (): V3 => {
    const f = res?.findings.find((x) => x.slide);
    if (f) return f.slide!;
    const used = setup.slides.map((s) => s.dir);
    return AXES.map((a) => a.dir).find((d) => Math.abs(dot(d, D)) < 0.5 && !used.some((u) => dot(u, d) > 0.9)) ?? across(D)[0];
  };
  const go = (f: Finding) => {
    const sc = getScene();
    if (!sc || !geo) return;
    setPin(f);
    // look from where the spot can be seen: straight on, else tilted towards one of the open sides
    const n = f.look, m: V3 = [-D[0], -D[1], -D[2]];
    const [u, v] = across(D);
    const tries = [add(n, D, 0.35), n, add(n, m, 0.35), add(n, D, 1), add(n, m, 1), add(n, D, 2.5), add(n, m, 2.5), add(D, u, 0.3), add(m, u, 0.3), add(D, v, 0.3), add(m, v, 0.3)];
    const from = tries.find((d) => len(d) > 0.1 && geo.T.bvh.cast(add(f.at, n, geo.T.diag * 1e-4), unit(d), true) === Infinity) ?? n;
    const r = Math.max(geo.T.diag * 0.3, 1.5 * Math.sqrt(f.area));
    sc.lookFrom(from, new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...add(f.at, shift())), new THREE.Vector3(r, r, r)));
  };
  const list = (res?.findings ?? []).filter((f) => show === "pieces" || (show === "under" ? f.kind === "undercut" : show === "draft" ? f.kind === "draft" : f.kind === "thin" || f.kind === "thick"));
  // the same finding many times over (a grille, a row of ribs) is one row; a click steps through its places
  const rows: Finding[][] = [];
  const byText = new Map<string, Finding[][]>();
  for (const f of list) {
    const k = f.title + "|" + f.detail, g = byText.get(k) ?? [];
    const same = g.find((r) => f.area > 0.9 * r[0].area && f.area < 1.1 * r[0].area);
    if (same) same.push(f);
    else {
      const r = [f];
      rows.push(r);
      byText.set(k, [...g, r]);
    }
  }
  const dirOptions = (d: V3) => (
    <>
      {!AXES.some((a) => dot(a.dir, d) > 0.99999) && <option value="">{dirName(d)}</option>}
      {AXES.map((a) => (
        <option key={a.id}>{a.id}</option>
      ))}
    </>
  );
  const num = (label: string, k: keyof Limits, unitName: string) => (
    <label className="tool-row">
      <span className="grow">{label}</span>
      <input type="number" min={0} step={k === "draft" ? 0.25 : 0.1} value={setup.limits[k]} onChange={(e) => +e.target.value >= 0 && change({ limits: { ...setup.limits, [k]: +e.target.value } })} />
      {unitName}
    </label>
  );

  if (tool) {
    const slideNo = setup.slides.findIndex((s) => s.id === tool.target) + 1;
    const what = slideNo ? `slide ${slideNo}` : "parting line";
    return (
      <div className="mk-hint mold-hint" style={{ borderLeftColor: hex(COL.line) }}>
        {tool.k === "edges" && (
          <>
            <span>
              {phone ? "Tap" : "Click"} edges for the {what}
              {whole ? `. Same edge again: another line` : ""}
            </span>
            <label className="mk-check">
              <input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} /> Whole line
            </label>
            {!tool.target && info && info.open.length === 2 && geo && (
              <button onClick={() => {
                const c = closeLine(geo.T, ids, D);
                if (c) setEdges("", c);
              }}>Close it</button>
            )}
            <button onClick={() => setEdges(tool.target, [])}>Clear</button>
            <button className="primary" onClick={() => setTool(null)}>Done</button>
          </>
        )}
        {tool.k === "sketch" && (
          <>
            <span>{tool.target ? `Outline of ${what}: click its corners` : "Parting line: one point for a level line, more for steps"}</span>
            <button disabled={!draft.length} onClick={() => setDraft(draft.slice(0, -1))}>Undo</button>
            <button onClick={() => (setTool(null), setDraft([]))}>Cancel</button>
            <button className="primary" disabled={draft.length < (tool.target ? 3 : 1)} onClick={() => finish(draft)}>Done</button>
          </>
        )}
        {tool.k === "face" && (
          <>
            <span>Pick a flat face: its normal becomes the direction</span>
            <button onClick={() => setTool(null)}>Cancel</button>
          </>
        )}
      </div>
    );
  }
  return (
    <div className={"tool-legend tool-view mold-view" + (folded ? " folded" : "")}>
      <button className="mold-fold" onClick={() => setFolded(!folded)}>{folded ? "Show" : "Hide"}</button>
      <b>Molding: {tab.tool}</b> {busy && <span className="tool-sub">calculating…</span>}
      {err && <div className="tool-err">{err}</div>}
      <div className="seg wide">
        {SHOW.map((x) => (
          <button key={x.id} className={show === x.id ? "on" : ""} onClick={() => setShow(x.id)}>
            {x.label}
          </button>
        ))}
      </div>
      {res && <Legend show={show} res={res} setup={setup} />}

      <h4>Parting line</h4>
      <div className="tool-sub">
        {setup.parting.kind === "none" && "Suggested from the shape. Give your own:"}
        {setup.parting.kind === "edges" && info && (info.closed ? `${ids.length} edges, closed` : `${ids.length} edges, open${info.gap ? `, gap ${info.gap.toFixed(1)} mm` : ""}`)}
        {setup.parting.kind === "sketch" && (level !== null ? "Level line" : `Sketched, ${setup.parting.pts.length} points`)}
      </div>
      <div className="mold-btns">
        <button disabled={!geo} onClick={() => setTool({ k: "edges", target: "" })}>Pick edges</button>
        <button disabled={!geo} onClick={() => startSketch("")}>Sketch</button>
        {setup.parting.kind !== "none" && <button onClick={() => change({ parting: { kind: "none" }, pull: null, flip: false })}>Clear</button>}
      </div>
      {level !== null && (
        <label className="tool-row">
          <span className="grow">Height along {dirName(D)}</span>
          <input
            type="number"
            step={0.5}
            value={+level.toFixed(3)}
            onChange={(e) => {
              const by = +e.target.value - level;
              if (isFinite(by)) change((s) => (s.parting.kind === "sketch" ? { parting: { ...s.parting, pts: s.parting.pts.map((p) => add(p, D, by)) } } : {}));
            }}
          />
          mm
        </label>
      )}
      {res && (
        <label className="tool-row" title="The way the cavity half opens">
          <span className="grow">
            Pull <span className="tool-sub">{res.from === "line" ? "from the line" : res.from === "set" ? "set by you" : "suggested"}</span>
          </span>
          <select
            value={AXES.find((a) => dot(a.dir, res.pull) > 0.99999)?.id ?? ""}
            onChange={(e) => {
              const a = AXES.find((x) => x.id === e.target.value);
              if (a) change({ pull: a.dir, flip: false });
            }}
          >
            {dirOptions(res.pull)}
          </select>
          <button title="Swap cavity and core" onClick={() => change({ flip: !setup.flip })}>Flip</button>
          <button title="Square to a flat face" onClick={() => setTool({ k: "face", target: "" })}>Face</button>
        </label>
      )}

      <h4>Slides</h4>
      {setup.slides.map((s, i) => (
        <div key={s.id} className="mold-slide">
          <div className="tool-row">
            <span className="tool-sw" style={{ background: hex(slideCol(i)) }} />
            <span className="grow">Slide {i + 1}</span>
            <select value={AXES.find((a) => dot(a.dir, s.dir) > 0.99999)?.id ?? ""} onChange={(e) => {
              const a = AXES.find((x) => x.id === e.target.value);
              if (a) setSlide(s.id, { dir: a.dir });
            }}>
              {dirOptions(s.dir)}
            </select>
            <button title="Square to a flat face" onClick={() => setTool({ k: "face", target: s.id })}>Face</button>
            <button title="Remove this slide" onClick={() => change((x) => ({ slides: x.slides.filter((y) => y.id !== s.id) }))}>×</button>
          </div>
          <div className="mold-btns">
            <button className={s.region.kind === "auto" ? "on" : ""} onClick={() => setSlide(s.id, { region: { kind: "auto" } })} title="Takes every undercut it can free">Auto</button>
            <button className={s.region.kind === "edges" ? "on" : ""} onClick={() => setTool({ k: "edges", target: s.id })}>Edges</button>
            <button className={s.region.kind === "outline" ? "on" : ""} onClick={() => startSketch(s.id)}>Sketch outline</button>
          </div>
        </div>
      ))}
      <div className="mold-btns">
        <button disabled={!res} onClick={() => newSlide(freeDir())}>Add slide</button>
      </div>

      {res && res.notes.map((n) => <div key={n} className="mold-note">{n}</div>)}

      <h4>Findings {res && <span className="tool-sub">{list.length || "none"}</span>}</h4>
      {rows.slice(0, 40).map(([f, ...more], i) => (
        <div key={i} className={"mold-find" + (pin && (pin === f || more.includes(pin)) ? " on" : "")} onClick={() => {
          const r = [f, ...more];
          go(r[(r.indexOf(pin as Finding) + 1) % r.length]);
        }}>
          <span className="tool-sw" style={{ background: hex(f.kind === "undercut" || f.title === "No draft" || f.kind === "thin" ? COL.bad : COL.warn) }} />
          <div className="grow">
            {f.title}{more.length > 0 && <b> ×{more.length + 1}</b>} <span className="tool-sub">{f.area < 10 ? f.area.toFixed(1) : Math.round(f.area)} mm²{more.length > 0 ? " each" : ""}</span>
            <div className="tool-sub">{f.detail}</div>
          </div>
          {f.slide && !setup.slides.some((s) => dot(s.dir, f.slide!) > 0.99) && (
            <button onClick={(e) => (e.stopPropagation(), newSlide(f.slide!))}>Add slide</button>
          )}
        </div>
      ))}
      {rows.length > 40 && <div className="tool-sub">and {rows.slice(40).reduce((n, r) => n + r.length, 0)} smaller ones, coloured on the part</div>}

      <details>
        <summary>Limits</summary>
        <label className="tool-row">
          <span className="grow">Material</span>
          <select value={mat} onChange={(e) => {
            const m = MATERIALS.find((x) => x.id === e.target.value);
            if (m) change({ limits: { ...m.lim } });
          }}>
            {!mat && <option value="">Own values</option>}
            {MATERIALS.map((m) => (
              <option key={m.id}>{m.id}</option>
            ))}
          </select>
        </label>
        {num("Least draft", "draft", "°")}
        {num("Thinnest wall", "wallMin", "mm")}
        {num("Thickest wall", "wallMax", "mm")}
        <div className="tool-sub">Guide values: check them with your molder.</div>
      </details>
    </div>
  );
}

/** the picked edges that hang together with this one */
function loopAround(T: Topo, ids: number[], id: number): number[] {
  const out = [id], left = new Set(ids.filter((x) => x !== id));
  for (let i = 0; i < out.length; i++)
    for (const x of [...left]) if (T.chains[x].ends.some((e) => T.chains[out[i]].ends.includes(e))) out.push(x), left.delete(x);
  return out;
}

function Legend({ show, res, setup }: { show: Show; res: Result; setup: Setup }) {
  const row = (c: number, t: string) => (
    <div className="tool-row" key={t}>
      <span className="tool-sw" style={{ background: hex(c) }} /> {t}
    </div>
  );
  const L = setup.limits, cm = (a: number) => `${(a / 100).toFixed(a < 1000 ? 1 : 0)} cm²`;
  if (show === "pieces")
    return (
      <>
        {res.pieces.map((p, i) => row(pieceCol(i), `${p.name}, ${cm(p.area)}`))}
        {res.totals.undercut > 0 && row(COL.bad, `Undercut, ${cm(res.totals.undercut)}`)}
      </>
    );
  if (show === "under") return row(COL.bad, res.totals.undercut > 0 ? `Undercut, ${cm(res.totals.undercut)}` : "No undercuts");
  if (show === "draft")
    return (
      <>
        {row(COL.bad, "No draft, or leaning back")}
        {row(COL.warn, `Less than ${L.draft}°`)}
        {row(COL.ok, `${L.draft}° or more`)}
      </>
    );
  return (
    <>
      {row(COL.bad, `Under ${L.wallMin} mm`)}
      <div className="tool-row">
        <span className="mold-ramp" /> {L.wallMin} to {L.wallMax} mm
      </div>
      {row(COL.warn, `Over ${L.wallMax} mm`)}
      <div className="tool-sub">Typical wall {res.nominal.toFixed(2)} mm</div>
    </>
  );
}

// ------------------------------------------------------------------ three.js
const pieceCol = (i: number) => (i === 0 ? COL.cavity : i === 1 ? COL.core : slideCol(i - 2));

function clear(g: THREE.Group) {
  for (const c of [...g.children]) {
    g.remove(c);
    c.traverse((o: any) => {
      o.geometry?.dispose?.();
      o.material?.dispose?.();
    });
  }
}
function dots(p: V3[], color: number, size: number) {
  const o = new THREE.Points(
    new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(p.flat(), 3)),
    new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false }),
  );
  o.renderOrder = 41;
  return o;
}
/** a line as thin tubes, so it has a width on every device */
function tubes(seg: number[], r: number, color: number, clip: THREE.Plane[]) {
  const n = seg.length / 6;
  const m = new THREE.InstancedMesh(new THREE.CylinderGeometry(r, r, 1, 6, 1), new THREE.MeshBasicMaterial({ color, clippingPlanes: clip }), n);
  const M = new THREE.Matrix4(), q = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < n; i++) {
    const a = new THREE.Vector3().fromArray(seg, i * 6), b = new THREE.Vector3().fromArray(seg, i * 6 + 3), d = b.clone().sub(a), l = d.length();
    q.setFromUnitVectors(Y, l > 1e-9 ? d.divideScalar(l) : Y);
    m.setMatrixAt(i, M.compose(a.add(b).multiplyScalar(0.5), q, new THREE.Vector3(1, l + r, 1)));
  }
  m.renderOrder = 9;
  return m;
}
function sheet(tris: number[], color: number, clip: THREE.Plane[]) {
  const g = new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(tris, 3));
  const o = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.22, side: THREE.DoubleSide, depthWrite: false, clippingPlanes: clip }));
  o.renderOrder = 14;
  return o;
}

function draw(g: THREE.Group, T: Topo, r: Result, setup: Setup, show: Show, clip: THREE.Plane[]) {
  const n = r.piece.length, L = setup.limits;
  const col = new Float32Array(n * 9), c = new THREE.Color(), bad = new THREE.Color(COL.bad), warn = new THREE.Color(COL.warn), ok = new THREE.Color(COL.ok), plain = new THREE.Color(COL.plain);
  const lo = new THREE.Color(0x1d4ed8), hi = new THREE.Color(0xa7f3d0);
  const pc = r.pieces.map((_, i) => new THREE.Color(pieceCol(i)));
  for (let i = 0; i < n; i++) {
    if (show === "pieces") c.copy(r.under[i] ? bad : pc[r.piece[i]]);
    else if (show === "under") c.copy(r.under[i] ? bad : plain);
    else if (show === "draft") c.copy(r.under[i] || r.draft[i] < 0.05 ? bad : r.draft[i] < L.draft ? warn : ok);
    else if (!r.wall[i]) c.copy(plain);
    else if (r.wall[i] < L.wallMin) c.copy(bad);
    else if (r.wall[i] > L.wallMax) c.copy(warn);
    else c.lerpColors(lo, hi, (r.wall[i] - L.wallMin) / Math.max(1e-6, L.wallMax - L.wallMin));
    for (let k = 0; k < 3; k++) c.toArray(col, i * 9 + k * 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(r.pos, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(r.nrm, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
  const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.05, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, clippingPlanes: clip }));
  m.renderOrder = 6;
  g.add(m);
  const w = T.diag * 0.0028;
  if (r.line.length) g.add(tubes(r.line, w, COL.line, clip));
  if (r.sheet.length) g.add(sheet(r.sheet, COL.line, clip));
  setup.slides.forEach((s, i) => {
    if (s.region.kind === "edges") {
      const seg: number[] = [];
      for (const k of chainsAt(T, s.region.edges)) for (let j = 1; j < T.chains[k].pts.length; j++) seg.push(...T.chains[k].pts[j - 1], ...T.chains[k].pts[j]);
      if (seg.length) g.add(tubes(seg, w, slideCol(i), clip));
    }
    const wl = r.slideWalls.find((x) => x.id === s.id);
    if (wl) g.add(sheet(wl.tris, slideCol(i), clip));
  });
  // an arrow per piece, the way it leaves the part
  const cen: V3 = [(T.lo[0] + T.hi[0]) / 2, (T.lo[1] + T.hi[1]) / 2, (T.lo[2] + T.hi[2]) / 2];
  const half = (d: V3) => (Math.abs(d[0]) * (T.hi[0] - T.lo[0]) + Math.abs(d[1]) * (T.hi[1] - T.lo[1]) + Math.abs(d[2]) * (T.hi[2] - T.lo[2])) / 2;
  r.pieces.forEach((p, i) => {
    const o = add(cen, p.dir, half(p.dir) + T.diag * 0.03);
    g.add(new THREE.ArrowHelper(new THREE.Vector3(...p.dir), new THREE.Vector3(...o), T.diag * 0.14, pieceCol(i), T.diag * 0.045, T.diag * 0.025));
  });
}
