// Molding check of one part, in a tab beside the Model tab: the user gives the parting line and the side slides,
// the part is coloured by tool piece, undercuts, draft or wall thickness. It is led step by step: resin and shrinkage, parting line,
// slides, lifters, then the mold as solid blocks that open (toolsteel.ts, in a worker). The calculation (mold.ts) runs here in the browser
// on the mesh already loaded, so every change shows at once. The setup is kept in this browser, never in the design file.
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { useStore } from "./store";
import { getScene } from "./App";
import { groups, hex, useToolTabs, type ToolTab } from "./tooling";
import {
  across, add, analyse, AXES, buildTopo, chainMid, chainsAt, closeLine, cross, dirName, dot, len, loopInfo, loopsThrough, meeting, nearestChain, prepare,
  flat, footRound, footSeen, fromAngles, lifterDir, toAngles, snapAxis, sub, suggestLifters, suggestSlides, unit, MARGIN, type Finding, type Lifter, type Limits, type Resin, type Result, type Setup, type Slide, type Surface, type Topo, type V3,
} from "./mold";
import { line, polyline, type P, type Path, type Saved } from "./sketch";
import { Sketcher } from "./sketcher";
import { Native } from "./native";
import { api } from "./api";
import { steelInput, type Steel } from "./toolsteel";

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

const LIFTER_COL = [0x10b981, 0x22c55e, 0x059669, 0x4ade80, 0x0d9488, 0x65a30d];
const colOf = (p: Result["pieces"], i: number) => {
  if (i < 2) return i ? COL.core : COL.cavity;
  const first = p.findIndex((x) => x.kind === "lifter");
  return p[i].kind === "lifter" ? LIFTER_COL[(i - first) % LIFTER_COL.length] : slideCol(i - 2);
};

type Show = "pieces" | "under" | "draft" | "wall";
type Step = "resin" | "parting" | "slides" | "lifters" | "mold" | "draft" | "walls";
const STEPS: { id: Step; label: string }[] = [
  { id: "resin", label: "Resin" },
  { id: "parting", label: "Parting" },
  { id: "slides", label: "Slides" },
  { id: "lifters", label: "Lifters" },
  { id: "mold", label: "Mold" },
];
const SHOWS: Record<Step, Show> = { resin: "pieces", parting: "pieces", slides: "pieces", lifters: "pieces", mold: "pieces", draft: "draft", walls: "wall" };
const steelCache = new Map<string, { k: string; steel: Steel }>();
/** what the next click in the view does; target "" = the parting line, "plane" = a flat parting surface, else a slide's or lifter's id */
type Tool = { k: "edges" | "sketch" | "face" | "along"; target: string; side?: boolean } | null;

const empty = (): Setup => ({ pull: null, flip: false, parting: { kind: "none" }, slides: [], lifters: [], stroke: null, resin: { name: "", supplier: "", shrink: null }, limits: { ...MATERIALS[0].lim } });
const geoCache = new Map<string, { T: Topo; S: Surface }>();
const keyOf = (tab: ToolTab) => `mycad.mold.${useStore.getState().session?.path || ""}|${tab.tool}|${tab.inst}`;
function loadSetup(key: string): Setup {
  try {
    const d = JSON.parse(localStorage.getItem(key) || "null");
    if (d?.parting && Array.isArray(d.slides) && d.limits) return { ...empty(), ...d, lifters: (d.lifters ?? []).filter((l: Lifter) => l.foot?.length) };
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
  // a tooling file (NAME_tooling.mitcad with a derive of its part): sketches are MitCad's own and are saved in it
  const tooling = useStore((s) => !!s.session?.path?.endsWith("_tooling.mitcad") && (s.state?.timeline as any)?.features?.some((f: any) => f.type === "derive"));
  const store = useMemo(() => keyOf(tab), [tab.id]);
  const [setup, setSetup] = useState<Setup>(() => loadSetup(store));
  const [geo, setGeo] = useState<{ T: Topo; S: Surface } | null>(null);
  const [res, setRes] = useState<Result | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(true);
  const [step, setStepRaw] = useState<Step>(() => (localStorage.getItem(store + "|step") as Step) || "resin");
  const setStep = (x: Step) => {
    setStepRaw(x);
    setPin(null);
    try {
      localStorage.setItem(store + "|step", x);
    } catch {
      /* private window */
    }
  };
  const [only, setOnly] = useState(false); // undercuts alone, the rest grey
  const show: Show = SHOWS[step] === "pieces" && only ? "under" : SHOWS[step];
  const [steel, setSteel] = useState<Steel | null>(null);
  const [cutting, setCutting] = useState(false);
  const [open, setOpen] = useState(0);
  const [play, setPlay] = useState(false);
  const [glass, setGlass] = useState(true);
  const [off, setOff] = useState<Set<number>>(new Set()); // blocks not shown
  const [tool, setTool] = useState<Tool>(null);
  const [folded, setFolded] = useState(false);
  const [whole, setWhole] = useState(true);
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
  const setLifter = (id: string, u: Partial<Lifter>) => change((s) => ({ lifters: s.lifters.map((x) => (x.id === id ? { ...x, ...u } : x)) }));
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
        const box = getScene()?.instanceBox(tab.inst);
        if (box && step !== "mold") fitFree(box.expandByScalar(box.getSize(new THREE.Vector3()).length() * 0.2));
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
  // --- the box and the parting surface, before anything is cut
  const [skirt, setSkirt] = useState<Steel | null>(null), [seeBox, setSeeBox] = useState(true);
  const early = step === "parting" || step === "slides" || step === "lifters";
  useEffect(() => {
    setSkirt(null);
    if (!early || !geo || !res || busy) return;
    const w = new Worker(new URL("./steel.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e) => (e.data.ok && setSkirt(e.data.ok), w.terminate());
    w.postMessage(steelInput(geo.T, res, tooling ? { ...setup, resin: { ...setup.resin, shrink: 0 } } : setup, "skirt"));
    return () => w.terminate();
  }, [early, geo, res, busy, setup.margin, setup.notches]);
  const [seeSkirt, setSeeSkirt] = useState(false);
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
    if (step === "mold") {
      if (steel && res) drawSteel(g, steel, res, setup, section ? sc.clipPlanes() : []);
      place(g, steel, open, glass, off);
    } else if (res) draw(g, geo.T, res, setup, show, section ? sc.clipPlanes() : [], step === "lifters" || step === "slides", !(early && seeBox && skirt));
    const st = step === "mold" ? steel : early && seeBox ? skirt : null;
    if (st?.skirt) {
      const f = skirtView(st, D, section ? sc.clipPlanes() : []);
      f.visible = step !== "mold" || seeSkirt;
      g.add(f);
    }
    if (pin) g.add(dots([pin.at], 0xffffff, 16), dots([pin.at], COL.bad, 10));
    sc.invalidate();
  }, [res, show, section, pin, explode, geo, step, steel, skirt, seeBox, seeSkirt]);
  useEffect(() => {
    if (step !== "mold" || !G.current) return;
    place(G.current, steel, open, glass, off);
    getScene()?.invalidate();
  }, [open, glass, off]);
  // --- the blocks: cut again whenever something they depend on changed
  useEffect(() => {
    if (step !== "mold" || !geo || !res || setup.resin.shrink === null) return;
    const k = JSON.stringify([revision, setup.pull, setup.flip, setup.parting, setup.slides, setup.lifters, setup.stroke, setup.margin, setup.notches, setup.resin.shrink]);
    const hit = steelCache.get(store);
    if (hit?.k === k) return setSteel(hit.steel);
    setSteel(null);
    if (busy) return;
    setCutting(true);
    const w = new Worker(new URL("./steel.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e) => {
      setCutting(false);
      if (e.data.ok) {
        if (steelCache.size > 3) steelCache.delete(steelCache.keys().next().value!);
        steelCache.set(store, { k, steel: e.data.ok });
        setSteel(e.data.ok);
        setErr("");
      } else setErr(e.data.err);
      w.terminate();
    };
    w.onerror = () => (setCutting(false), setErr("The mold blocks could not be cut."), w.terminate());
    w.postMessage(steelInput(geo.T, res, tooling ? { ...setup, resin: { ...setup.resin, shrink: 0 } } : setup)); // a tooling file's part is scaled already
    return () => (w.terminate(), setCutting(false));
  }, [step, geo, res, busy]);
  const fitBox = (s: Steel) => {
    const c = new THREE.Vector3(...add(s.center, shift())), [U, V] = across(D), b = new THREE.Box3();
    for (let i = 0; i < 8; i++) b.expandByPoint(c.clone().add(new THREE.Vector3(...add(add([0, 0, 0], U, (i & 1 ? 0.5 : -0.5) * s.box[0]), add(add([0, 0, 0], V, (i & 2 ? 0.5 : -0.5) * s.box[1]), D, (i & 4 ? 0.5 : -0.5) * s.box[2])))));
    fitFree(b, D);
  };
  // the blocks bring their own copy of the part, which rises with the lifters
  useEffect(() => {
    if (step !== "mold" || !steel) return;
    useStore.setState((s) => ({ hidden: new Set([...s.hidden, tab.inst]) }));
    const sc = getScene(), b = new THREE.Box3();
    for (let i = 0; i < steel.blocks.length; i++) for (const t of [0, 1]) b.union(new THREE.Box3().setFromArray(steel.blocks[i].pos).translate(new THREE.Vector3(...way(steel, i, t))));
    b.translate(new THREE.Vector3(...shift()));
    fitFree(b, D);
    return () => {
      if (useToolTabs.getState().active !== tab.id) return; // the Model tab puts its own back
      useStore.setState((s) => ({ hidden: new Set([...s.hidden].filter((k) => k !== tab.inst)) }));
      const box = getScene()?.instanceBox(tab.inst);
      if (box) fitFree(box.clone().expandByScalar(box.getSize(new THREE.Vector3()).length() * 0.2));
    };
  }, [step, steel]);
  useEffect(() => {
    if (!play) return;
    let t = open >= 1 ? 0 : open, last = performance.now(), h = 0;
    const tick = (n: number) => {
      t = Math.min(1, t + (n - last) / 7000);
      last = n;
      setOpen(t);
      if (t < 1) h = requestAnimationFrame(tick);
      else setPlay(false);
    };
    h = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(h);
  }, [play]);
  // --- suggestions, once by themselves when a step is first opened, later on request
  const askSlides = () => geo && change((s) => ({ slides: suggestSlides(geo.T, geo.S, s).map((x) => x.slide), lifters: [], asked: { slides: true } }));
  const askLifters = () =>
    geo &&
    change((s) => {
      const r = analyse(geo.T, geo.S, { ...s, lifters: [] });
      return { lifters: suggestLifters(geo.T, r).lifters, asked: { ...s.asked, lifters: true } };
    });
  useEffect(() => {
    if (!geo) return;
    const late = step === "lifters" || step === "mold" || step === "draft";
    if ((step === "slides" || late) && !setup.asked?.slides && !setup.slides.length) askSlides();
    else if (late && !setup.asked?.lifters && !setup.lifters.length) askLifters();
  }, [step, geo, setup.asked?.slides, setup.asked?.lifters]);

  // --- what a click does
  // edges where cavity and core would meet by the shape alone: a click there takes that whole line first
  const natural = useRef<{ k: string; set: Set<number> } | null>(null);
  const naturalLine = () => {
    const k = JSON.stringify(D);
    if (natural.current?.k !== k) natural.current = { k, set: meeting(geo!.T, analyse(geo!.T, geo!.S, { ...setup, pull: D, flip: false, parting: { kind: "none" }, slides: [], lifters: [] })) };
    return natural.current.set;
  };
  const D: V3 = res?.pull ?? [0, 0, 1];
  const pickedOf = (target: string): V3[] => {
    const l = setup.lifters.find((x) => x.id === target);
    if (l) return l.edges ?? [];
    const r = target ? setup.slides.find((s) => s.id === target)?.region : setup.parting;
    return r?.kind === "edges" ? r.edges : [];
  };
  const setEdges = (target: string, ids: number[]) => {
    const T = geo!.T;
    const edges = ids.map((i) => chainMid(T.chains[i]));
    if (!target) return change({ parting: edges.length ? { kind: "edges", edges } : { kind: "none" }, pull: null, flip: false });
    const lifter = setup.lifters.find((x) => x.id === target);
    if (lifter) {
      const pts = ids.flatMap((i) => T.chains[i].pts);
      if (!pts.length) return setLifter(target, { edges: [], foot: [] });
      const [a] = across(D), rough = footRound(D, a, pts, 3); // the way out is found from what lies inside the edges
      const dir = lifter.own ? lifter.dir : lifterDir(T, geo!.S, { ...setup, lifters: setup.lifters.filter((x) => x.id !== target) }, rough, D);
      return setLifter(target, { edges, dir, foot: footRound(D, dir, pts), by: "edges" });
    }
    const l = loopInfo(T, ids);
    const u: Partial<Slide> = { region: edges.length ? { kind: "edges", edges } : { kind: "auto" } };
    if (l.closed && l.normal && !setup.slides.find((x) => x.id === target)?.own) {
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
        if (tool.target === "plane") {
          const d = snapAxis(n as V3, 0.5);
          change({ parting: { kind: "plane", at: sub(p.point as V3, shift()), n: d }, pull: null, flip: false });
        } else setDir(tool.target, snapAxis(n as V3, 0.5));
        return setTool(null);
      }
      const { id } = nearestChain(T, sub(p.point as V3, shift()));
      if (id < 0) return;
      if (tool.k === "along") {
        const c = T.chains[id], a = c.pts[0], b = c.pts[c.pts.length - 1], w = sub(b, a);
        if (len(w) < 0.05 || len(w) < 0.999 * c.len) return useStore.getState().say("Pick a straight edge", true);
        const now = tool.target ? (setup.slides.find((x) => x.id === tool.target)?.dir ?? setup.lifters.find((x) => x.id === tool.target)?.dir ?? D) : D;
        const d = snapAxis(w, 0.2);
        setDir(tool.target, dot(d, now) < -1e-6 ? [-d[0], -d[1], -d[2]] : d);
        return setTool(null);
      }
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

  /** a direction the user gave: it stays, whatever is drawn or picked later */
  const setDir = (target: string, d: V3) => {
    if (!target) return change({ pull: d, flip: false });
    const l = setup.lifters.find((x) => x.id === target);
    if (!l) return setSlide(target, { dir: d, own: true });
    if (Math.abs(dot(d, D)) > 0.97) return useStore.getState().say("That is the mold's own way: this one needs a way more to the side", true);
    let foot = l.foot;
    if (l.by !== "sketch" && res) {
      // the outline follows, with its body behind the undercut as seen this way
      const k = res.pieces.findIndex((x) => x.kind === "lifter") + setup.lifters.indexOf(l), pts: V3[] = [];
      if (l.edges?.length) pts.push(...chainsAt(geo!.T, l.edges).flatMap((i) => geo!.T.chains[i].pts));
      else for (let i = 0; i < res.piece.length; i++) if (res.piece[i] === k) for (let j = 0; j < 9; j += 3) pts.push([res.pos[i * 9 + j], res.pos[i * 9 + j + 1], res.pos[i * 9 + j + 2]]);
      if (pts.length && dot(flat(d, D), flat(l.dir, D)) < 0.999) foot = footRound(D, d, pts);
    }
    setLifter(target, { dir: d, own: true, foot });
  };

  // --- drawing on a plane facing the viewer (sketcher.tsx)
  const resinSave = useRef<any>(0);
  // a tooling file holds the resin: read once
  useEffect(() => {
    const sid = useStore.getState().session?.sessionId;
    if (!tooling || !sid) return;
    api.query(sid, { query: "parameters" }).then((l: any[]) => {
      const v = (n: string) => l.find((p) => p.name === n);
      const txt = (n: string) => (v(n)?.expression ?? "").replace(/^'|'$/g, "");
      const s = v("Shrinkage_pct");
      if (s) change({ resin: { name: txt("Resin_Name"), supplier: txt("Resin_Supplier") === "not given" ? "" : txt("Resin_Supplier"), shrink: s.value } });
    }, () => {});
  }, [tooling]);
  const [frame, setFrame] = useState<{ o: V3; x: V3; y: V3; w: V3; start: Path[]; n: number; native?: Native } | null>(null);
  /** MitCad's edges of this body along one of the part's edges, for a linked projection */
  const edgeNames = useMemo(() => {
    const m = geo && tooling ? getScene()?.instanceMesh(tab.inst) : null;
    if (!m) return undefined;
    const M = m.matrix, E = m.body.edges.map((e) => {
      const q: V3[] = [];
      for (let i = 0; i < e.vertCount; i++) {
        const j = 3 * (e.vertStart + i), x = m.body.edgePositions[j], y = m.body.edgePositions[j + 1], z = m.body.edgePositions[j + 2];
        q.push([M[0] * x + M[4] * y + M[8] * z + M[12], M[1] * x + M[5] * y + M[9] * z + M[13], M[2] * x + M[6] * y + M[10] * z + M[14]]);
      }
      return { name: e.topoName, q };
    });
    const off = (p: V3, c: V3[]) => {
      let d = Infinity;
      for (let i = 1; i < c.length; i++) {
        const a = c[i - 1], ab = add(c[i], a, -1), t = Math.max(0, Math.min(1, dot(add(p, a, -1), ab) / (dot(ab, ab) || 1)));
        d = Math.min(d, Math.hypot(...add(add(a, ab, t), p, -1)));
      }
      return d;
    };
    const tol = 0.02 + geo!.T.diag * 2e-4, body = tab.inst.split("|")[1];
    return (i: number) => {
      const c = geo!.T.chains[i].pts;
      const edges = E.filter((e) => e.q.length > 1 && e.q.every((p) => off(p, c) < tol)).map((e) => e.name);
      return edges.length ? { body, edges } : null;
    };
  }, [geo, tooling, tab.inst]);
  const sides = () => {
    const [u, v] = across(D);
    return [u, v, [-u[0], -u[1], -u[2]] as V3, [-v[0], -v[1], -v[2]] as V3];
  };
  const startSketch = async (target: string, side = false, from?: V3) => {
    const sc = getScene();
    if (!sc || !geo) return;
    if (frame?.native && tool?.k === "sketch") await frame.native.revert().catch(() => {}); // a view changed before anything was drawn
    const slide = setup.slides.find((s) => s.id === target), lifter = setup.lifters.find((l) => l.id === target);
    const old = from ? undefined : slide ? (slide.region.kind === "outline" ? slide.region : undefined) : lifter ? (!!lifter.sk?.side === side && lifter.by === "sketch" ? { sk: lifter.sk, pts: lifter.foot } : undefined) : setup.parting.kind === "sketch" ? setup.parting : undefined;
    let w: V3;
    if (from) w = from;
    else if (side && lifter?.foot.length) w = flat([-lifter.dir[0], -lifter.dir[1], -lifter.dir[2]], D); // from the side it faces
    else if (target && !slide && !side) w = [-D[0], -D[1], -D[2]]; // into the part from the core side
    else if (slide) w = unit(slide.dir);
    else if (!target && old && "view" in old) w = unit(old.view as V3);
    else {
      // look square at the part from the side nearest to the present view
      const e = sc.eyeDir() as V3;
      w = sides().reduce((a, b) => (dot(b, e) > dot(a, e) ? b : a));
    }
    const y = Math.abs(dot(w, D)) < 0.9 ? unit(add(D, w, -dot(D, w))) : across(w)[1], x = cross(y, w);
    const far = Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => dot([i & 1 ? geo.T.lo[0] : geo.T.hi[0], i & 2 ? geo.T.lo[1] : geo.T.hi[1], i & 4 ? geo.T.lo[2] : geo.T.hi[2]], w)));
    const f = { o: [w[0] * (far + 1), w[1] * (far + 1), w[2] * (far + 1)] as V3, x, y, w };
    // what was drawn before is opened again; an outline made another way is there to start from
    const uv = (p: V3): P => [dot(p, x), dot(p, y)];
    let start: Path[] = [];
    const k = old?.sk;
    if (k && dot(k.w, w) > 0.99999 && dot(k.x, x) > 0.99999) start = k.paths;
    else if (old?.pts.length) start = [polyline(old.pts.map(uv), !!target)];
    else if (lifter?.foot.length && !side && !from) start = [polyline(lifter.foot.map(uv), true)];
    if (start.length === 1 && start[0].pts.length === 1) start = [line([start[0].pts[0][0] - geo.T.diag / 2, start[0].pts[0][1]], [start[0].pts[0][0] + geo.T.diag / 2, start[0].pts[0][1]])];
    if (start.length === 1 && start[0].closed && start[0].pts.length === 4 && !start[0].kind) {
      const q = start[0].pts, level = (a: P, b: P) => Math.abs(a[0] - b[0]) < 1e-3 || Math.abs(a[1] - b[1]) < 1e-3;
      if (q.every((a, i) => level(a, q[(i + 1) % 4]) && !start[0].k[i])) start = [{ ...start[0], kind: "rect" }];
    }
    let native: Native | undefined;
    const sid = useStore.getState().session?.sessionId;
    if (tooling && sid) {
      const slideNo = setup.slides.findIndex((s) => s.id === target) + 1, liftNo = setup.lifters.findIndex((s) => s.id === target) + 1;
      const name = slideNo ? `Slide ${slideNo} outline` : liftNo ? `Lifter ${liftNo} ${side ? "side" : "outline"}` : "Parting line sketch";
      try {
        native = await Native.open(sid, k?.mc, f, name);
      } catch (e: any) {
        useStore.getState().say(e.message || "MitCad could not start the sketch", true);
        return;
      }
    }
    setFrame({ ...f, start, n: Date.now(), native });
    setTool({ k: "sketch", target, side });
    sc.setOrtho(true);
    look0(w);
  };
  const look0 = (w: V3) => getScene()?.lookFrom(w, getScene()!.instanceBox(tab.inst) ?? undefined);
  useEffect(() => {
    if (tool?.k !== "sketch") return;
    return () => getScene()?.setOrtho(useStore.getState().ortho);
  }, [tool]);
  const chains = useMemo(() => (geo ? geo.T.chains.map((c) => c.pts) : []), [geo]);
  const finish = (q: P[], paths: Path[]): string | void => {
    const f = frame!, pts = q.map((p) => add(add(add([0, 0, 0], f.w, dot(f.o, f.w)), f.x, p[0]), f.y, p[1]));
    const sk: Saved = { o: f.o, x: f.x, y: f.y, w: f.w, paths, side: !!tool?.side, mc: f.native?.uid };
    // the tooling file keeps the sketch: saved over itself (the server refuses any other file)
    const sid = useStore.getState().session?.sessionId;
    if (f.native && sid)
      api.save(sid).then(
        () => useStore.getState().say("Saved in the tooling file"),
        (e) => useStore.getState().say(`Not saved: ${e.message}`, true),
      );
    if (tool?.target) {
      const l = setup.lifters.find((x) => x.id === tool.target);
      if (l && tool.side) {
        const back: V3 = [-f.w[0], -f.w[1], -f.w[2]], dir = l.foot.length ? l.dir : snapAxis(back, 0.01);
        const seen = res && footSeen(geo!.T, res, dir, pts);
        if (!seen) return "Nothing of the core's side lies inside this outline.";
        setLifter(l.id, { ...seen, dir, by: "sketch", edges: undefined, own: true, sk });
      } else if (l) {
        // an outline adjusted where it is keeps its direction
        const mid = (q: V3[]) => q.reduce((m, p) => add(m, p, 1 / q.length), [0, 0, 0] as V3), size = Math.max(0, ...l.foot.map((p) => Math.hypot(...add(p, mid(l.foot), -1))));
        const same = l.foot.length > 0 && Math.hypot(...across(D).map((u) => dot(add(mid(pts), mid(l.foot), -1), u))) < size;
        const dir = l.own || same ? l.dir : lifterDir(geo!.T, geo!.S, { ...setup, lifters: setup.lifters.filter((x) => x.id !== tool.target) }, pts, D);
        setLifter(tool.target, { foot: pts, dir, by: "sketch", edges: undefined, bottom: undefined, sk });
      } else setSlide(tool.target, { region: { kind: "outline", pts, sk } });
    } else change({ parting: { kind: "sketch", view: f.w, pts, sk }, pull: null, flip: false });
    endTool();
  };
  /** leaves a drawing or picking tool; a lifter that got no outline goes again */
  const endTool = () => {
    if (tool?.target) change((s) => (s.lifters.some((l) => !l.foot.length) ? { lifters: s.lifters.filter((l) => l.foot.length) } : {}));
    setTool(null);
  };

  // --- the panel
  const ids = geo ? chainsAt(geo.T, pickedOf("")) : [];
  const info = geo && setup.parting.kind === "edges" ? loopInfo(geo.T, ids) : null;
  const level = setup.parting.kind === "plane" ? dot(setup.parting.at, D) : setup.parting.kind === "sketch" && setup.parting.pts.every((p) => Math.abs(dot(sub(p, (setup.parting as any).pts[0]), D)) < 1e-3) ? dot(setup.parting.pts[0], D) : null;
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
  const kinds: Finding["kind"][] = step === "draft" ? ["draft"] : step === "walls" ? ["thin", "thick"] : step === "mold" ? [] : ["undercut"];
  const list = (res?.findings ?? []).filter((f) => kinds.includes(f.kind));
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
  const num = (label: string, k: keyof Limits, unitName: string) => (
    <label className="tool-row">
      <span className="grow">{label}</span>
      <input type="number" min={0} step={k === "draft" ? 0.25 : 0.1} value={setup.limits[k]} onChange={(e) => +e.target.value >= 0 && change({ limits: { ...setup.limits, [k]: +e.target.value } })} />
      {unitName}
    </label>
  );

  if (tool) {
    const slideNo = setup.slides.findIndex((s) => s.id === tool.target) + 1, liftNo = setup.lifters.findIndex((s) => s.id === tool.target) + 1;
    const what = slideNo ? `slide ${slideNo}` : liftNo ? `${setup.lifters[liftNo - 1].inside ? "inside slide" : "lifter"} ${liftNo}` : "parting line";
    if (tool.k === "sketch" && frame && geo) {
      const free = !tool.target || (tool.side && !setup.lifters.find((l) => l.id === tool.target)?.foot.length);
      return (
        <Sketcher key={frame.n} frame={frame} shift={shift()} chains={chains} loop={(i) => loopsThrough(geo.T, i, frame.w)[0] ?? [i]} outline={!!tool.target} what={what} names={[dirName(frame.x).replace("+", ""), dirName(frame.y).replace("+", "")]}
          start={frame.start} reach={geo.T.diag} touch={phone} onLook={() => look0(frame.w)} onDone={finish} onCancel={endTool} native={frame.native} edgeNames={edgeNames}
          views={free ? sides().map((w) => ({ name: dirName(w), on: dot(w, frame.w) > 0.99, go: () => startSketch(tool.target, !!tool.side, w) })) : undefined} />
      );
    }
    return (
      <div className="mk-hint mold-hint" style={{ borderLeftColor: hex(COL.line) }}>
        {tool.k === "edges" && (
          <>
            <span>
              {phone ? "Tap" : "Click"} edges for {what === "parting line" ? "the parting line" : what}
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
            <button className="primary" onClick={endTool}>Done</button>
          </>
        )}
        {tool.k === "along" && (
          <>
            <span>Pick a straight edge: {tool.target ? what : "the mold"} moves along it</span>
            <button onClick={() => setTool(null)}>Cancel</button>
          </>
        )}
        {tool.k === "face" && (
          <>
            <span>{tool.target === "plane" ? "Pick a flat face: the mold parts in its plane" : "Pick a flat face: its normal becomes the direction"}</span>
            <button onClick={() => setTool(null)}>Cancel</button>
          </>
        )}
      </div>
    );
  }
  const resin = (u: Partial<Resin>) => {
    change((s) => ({ resin: { ...s.resin, ...u } }));
    // in a tooling file they are its parameters: Shrinkage_pct drives its scale
    const sid = useStore.getState().session?.sessionId;
    if (!tooling || !sid) return;
    clearTimeout(resinSave.current);
    resinSave.current = setTimeout(async () => {
      const q = (t: string) => `'${t.replace(/'/g, "")}'`, c: any[] = [];
      if (u.name !== undefined) c.push({ cmd: "set_parameter", name: "Resin_Name", value: q(u.name) });
      if (u.supplier !== undefined) c.push({ cmd: "set_parameter", name: "Resin_Supplier", value: q(u.supplier || "not given") });
      if (u.shrink != null) c.push({ cmd: "set_parameter", name: "Shrinkage_pct", value: u.shrink });
      try {
        for (const x of c) {
          const r = await api.command(sid, x);
          if (r.result?.error) throw new Error(r.result.error);
        }
        await api.save(sid);
        if (u.shrink != null) useStore.getState().reloadMesh(true);
      } catch (e: any) {
        useStore.getState().say(`The tooling file was not changed: ${e.message}`, true);
      }
    }, 900);
  };
  const at = STEPS.findIndex((x) => x.id === step);
  const noShrink = setup.resin.shrink === null;
  const look = (p: V3, d: V3, r: number) => getScene()?.lookFrom(d, new THREE.Box3().setFromCenterAndSize(new THREE.Vector3(...add(p, shift())), new THREE.Vector3(r, r, r)));
  const newLifter = (): string => {
    const l: Lifter = { id: Math.random().toString(36).slice(2, 8), dir: across(D)[0], foot: [], by: "sketch" };
    change((s) => ({ lifters: [...s.lifters, l], asked: { ...s.asked, lifters: true } }));
    return l.id;
  };
  const findings = (
    <>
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
          {step === "slides" && f.slide && !setup.slides.some((s) => dot(s.dir, f.slide!) > 0.99) && (
            <button onClick={(e) => (e.stopPropagation(), newSlide(f.slide!))}>Add slide</button>
          )}
        </div>
      ))}
      {rows.length > 40 && <div className="tool-sub">and {rows.slice(40).reduce((n, r) => n + r.length, 0)} smaller ones, coloured on the part</div>}
    </>
  );
  const steep = (res?.lifters ?? []).flatMap((l, i) => (l.state === "bad" ? [`${l.inside ? "inside slide" : "lifter"} ${i + 1}`] : []));
  const stage = steel ? [...steel.stages].reverse().find((x) => open >= x.t - 1e-6) : null;
  return (
    <div className={"tool-legend tool-view mold-view" + (folded ? " folded" : "")}>
      <button className="mold-fold" onClick={() => setFolded(!folded)}>{folded ? "Show" : "Hide"}</button>
      <b>Molding: {tab.tool}</b> {(busy || cutting) && <span className="tool-sub">{cutting ? "cutting the blocks…" : "calculating…"}</span>}
      {err && <div className="tool-err">{err}</div>}
      <div className="mold-steps" role="tablist">
        {STEPS.map((x, i) => (
          <button key={x.id} role="tab" aria-selected={step === x.id} className={step === x.id ? "on" : i < at ? "done" : ""} onClick={() => setStep(x.id)}>
            <i>{i + 1}</i>
            {x.label}
          </button>
        ))}
      </div>
      <div className="seg wide">
        <button className={at >= 0 ? "on" : ""} onClick={() => at < 0 && setStep("mold")}>Tooling steps</button>
        <button className={step === "draft" ? "on" : ""} onClick={() => setStep("draft")}>Draft</button>
        <button className={step === "walls" ? "on" : ""} onClick={() => setStep("walls")}>Wall thickness</button>
      </div>

      {step === "resin" && (
        <>
          <h4>Molding resin</h4>
          <label className="tool-row">
            <span className="grow">Resin and grade</span>
            <input type="text" value={setup.resin.name} placeholder="PC/ABS" onChange={(e) => resin({ name: e.target.value })} />
          </label>
          <label className="tool-row">
            <span className="grow">Supplier</span>
            <input type="text" value={setup.resin.supplier} onChange={(e) => resin({ supplier: e.target.value })} />
          </label>
          <label className="tool-row">
            <span className="grow">Shrinkage</span>
            <input type="number" min={0} max={10} step={0.05} value={setup.resin.shrink ?? ""} onChange={(e) => {
              const v = parseFloat(e.target.value);
              resin({ shrink: v >= 0 && v < 10 ? v : null });
            }} />
            %
          </label>
          <div className="tool-sub">
            {noShrink ? "Take it from the supplier's data sheet. The mold is cut larger by it." : tooling ? `Saved in the tooling file; its shrunk part is ${(1 / (1 - setup.resin.shrink! / 100)).toFixed(5)} times the part's size.` : `The mold is cut ${(1 / (1 - setup.resin.shrink! / 100)).toFixed(5)} times the part's size.`}
          </div>
          <h4>Limits for draft and walls</h4>
          <label className="tool-row">
            <span className="grow">Usual values for</span>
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
        </>
      )}

      {step === "parting" && (
        <>
          <h4>Main parting line</h4>
          <div className="tool-sub">
            {setup.parting.kind === "none" && "Recommended from the shape (teal line). Keep it, or give your own:"}
            {setup.parting.kind === "edges" && info && (info.closed ? `${ids.length} edges, closed` : `${ids.length} edges, open${info.gap ? `, gap ${info.gap.toFixed(1)} mm` : ""}`)}
            {setup.parting.kind === "plane" && "Flat, in the plane you gave"}
            {setup.parting.kind === "sketch" && (level !== null ? "Level line" : `Sketched, ${setup.parting.pts.length} points`)}
          </div>
          <div className="mold-btns">
            <button disabled={!geo} className={setup.parting.kind === "none" ? "on" : ""} onClick={() => change({ parting: { kind: "none" }, pull: null, flip: false })}>Recommended</button>
            <button disabled={!geo} className={setup.parting.kind === "edges" ? "on" : ""} onClick={() => setTool({ k: "edges", target: "" })}>Edges</button>
            <button disabled={!geo} className={setup.parting.kind === "plane" ? "on" : ""} onClick={() => setTool({ k: "face", target: "plane" })}>Face</button>
            <button disabled={!geo} title="A flat parting surface across the pull, at a height you set" onClick={() => {
              const c = geo!.T, mid: V3 = [(c.lo[0] + c.hi[0]) / 2, (c.lo[1] + c.hi[1]) / 2, (c.lo[2] + c.hi[2]) / 2];
              change({ parting: { kind: "plane", at: mid, n: D }, pull: null, flip: false });
            }}>Plane</button>
            <button disabled={!geo} className={setup.parting.kind === "sketch" ? "on" : ""} onClick={() => startSketch("")}>Sketch</button>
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
                  if (isFinite(by))
                    change((s) =>
                      s.parting.kind === "sketch" ? { parting: { ...s.parting, pts: s.parting.pts.map((p) => add(p, D, by)), sk: undefined } } : s.parting.kind === "plane" ? { parting: { ...s.parting, at: add(s.parting.at, D, by) } } : {},
                    );
                }}
              />
              mm
            </label>
          )}
          {res && (
            <>
              <div className="tool-row" title="The way the cavity half opens">
                <span className="grow">
                  Pull <span className="tool-sub">{res.from === "line" ? "from the line" : res.from === "set" ? "set by you" : "recommended"}</span>
                </span>
                <button title="Swap cavity and core" onClick={() => change({ flip: !setup.flip })}>Flip</button>
              </div>
              <DirPick d={res.pull} up={[0, 0, 1]} onSet={(d) => setDir("", d)} onTool={(k) => setTool({ k, target: "" })} />
            </>
          )}
        </>
      )}

      {step === "parting" && (
        <>
          <h4>Mold box and parting surface</h4>
          <label className="tool-row" title="The part's bounding box and this much on every side. All pieces are cut from it.">
            <span className="grow">Added on every side</span>
            <input type="number" min={1} step={10} placeholder={String(MARGIN)} value={setup.margin ?? ""} onChange={(e) => change({ margin: +e.target.value > 0 ? +e.target.value : undefined })} />
            mm
          </label>
          <div className="tool-sub">
            {skirt ? `${skirt.box.map((x) => x.toFixed(1)).join(" × ")} mm. ` : ""}
            {skirt?.skirt ? (skirt.skirt.flat ? "The parting surface is flat out to the box." : "The parting surface follows the line out to the box.") : ""} It splits the box into cavity and core.
          </div>
          {skirt?.notes.map((n) => <div key={n} className="mold-note">{n}</div>)}
          <label className="tool-row" title="Off: at a notch in the part's edge the surface goes straight past and the core shuts off against the cavity">
            <input type="checkbox" checked={!!setup.notches} onChange={(e) => change({ notches: e.target.checked })} /> Surface follows notches in the line too
          </label>
          <div className="tool-row">
            <label className="grow"><input type="checkbox" checked={seeBox} onChange={(e) => setSeeBox(e.target.checked)} /> Show box and surface</label>
            <button disabled={!skirt} onClick={() => skirt && fitBox(skirt)}>Fit box</button>
          </div>
        </>
      )}

      {step === "slides" && (
        <>
          <h4>Slides <span className="tool-sub">for undercuts seen from outside</span></h4>
          {setup.slides.map((s, i) => (
            <div key={s.id} className="mold-slide">
              <div className="tool-row">
                <span className="tool-sw" style={{ background: hex(slideCol(i)) }} />
                <span className="grow">Slide {i + 1}</span>
                <button title="Remove this slide" onClick={() => change((x) => ({ slides: x.slides.filter((y) => y.id !== s.id), asked: { ...x.asked, slides: true } }))}>×</button>
              </div>
              {res && res.pieces[2 + i]?.kind === "slide" && (
                <div className="tool-sub">{res.pieces[2 + i].area > 0.5 ? `Forms ${(res.pieces[2 + i].area / 100).toFixed(1)} cm² of the surface.` : "Reaches nothing this way: try another direction or outline. For an undercut inside, use an inside slide in the next step."}</div>
              )}
              <DirPick d={s.dir} up={D} onSet={(d) => setDir(s.id, d)} onTool={(k) => setTool({ k, target: s.id })} />
              <div className="mold-btns">
                <button className={s.region.kind === "auto" ? "on" : ""} onClick={() => setSlide(s.id, { region: { kind: "auto" } })} title="Takes every undercut it can free">Auto</button>
                <button className={s.region.kind === "edges" ? "on" : ""} onClick={() => setTool({ k: "edges", target: s.id })}>Edges</button>
                <button className={s.region.kind === "outline" ? "on" : ""} onClick={() => startSketch(s.id)}>Sketch outline</button>
              </div>
            </div>
          ))}
          {!setup.slides.length && res && <div className="tool-sub">None needed, or none added yet.</div>}
          <div className="mold-btns">
            <button disabled={!res} onClick={() => newSlide(freeDir())}>Add slide</button>
            <button disabled={!geo} title="Starts over with the suggested slides" onClick={askSlides}>Suggest again</button>
          </div>
        </>
      )}

      {step === "lifters" && (
        <>
          <h4>Lifters and inside slides <span className="tool-sub">for undercuts left inside</span></h4>
          {res && res.lifters.length === setup.lifters.length && setup.lifters.map((l, i) => {
            const f = res.lifters[i], k = res.pieces.findIndex((p) => p.kind === "lifter") + i;
            return (
              <div key={l.id} className="mold-slide">
                <div className="tool-row">
                  <span className="tool-sw" style={{ background: hex(colOf(res.pieces, k)) }} />
                  <span className="grow mold-go" title="Show it" onClick={() => l.foot.length && look(add(l.foot.reduce((a, p) => add(a, p, 1 / l.foot.length), [0, 0, 0] as V3), D, f.low + f.size[2] / 3 - dot(l.foot[0], D)), add(l.dir, D, -0.9), geo!.T.diag * 0.35)}>
                    {l.inside ? "Inside slide" : "Lifter"} {i + 1} <b className={"mold-" + f.state}>{f.state === "ok" ? "fits" : f.state === "check" ? "check" : "does not fit"}</b>
                  </span>
                  <button title="Remove this lifter" onClick={() => change((x) => ({ lifters: x.lifters.filter((y) => y.id !== l.id), asked: { ...x.asked, lifters: true } }))}>×</button>
                </div>
                <div className="tool-sub">
                  {f.area > 0 ? `${f.size[0].toFixed(0)} × ${f.size[1].toFixed(0)} mm, undercut ${f.depth.toFixed(1)}, travel ${f.travel.toFixed(1)} mm${l.inside ? "" : `, ${f.angle.toFixed(1)}°`}. ` : ""}
                  {f.note}
                </div>
                <div className="seg wide">
                  <button className={l.inside ? "" : "on"} title="Leans: it slips sideways while the part rises" onClick={() => setLifter(l.id, { inside: false })}>Lifter</button>
                  <button className={l.inside ? "on" : ""} title="Rises straight with the part and is pulled sideways once both are off the core" onClick={() => setLifter(l.id, { inside: true })}>Inside slide</button>
                </div>
                <DirPick d={l.dir} up={D} side onSet={(d) => setDir(l.id, d)} onTool={(k) => setTool({ k, target: l.id })} />
                <div className="mold-btns">
                  <button className={l.by === "edges" ? "on" : ""} onClick={() => setTool({ k: "edges", target: l.id })}>Edges</button>
                  <button className={l.by === "sketch" && l.bottom === undefined ? "on" : ""} title="Its outline seen from the core side" onClick={() => startSketch(l.id)}>Sketch from below</button>
                  <button className={l.by === "sketch" && l.bottom !== undefined ? "on" : ""} title="Its width and lower end, seen from the side it faces" onClick={() => startSketch(l.id, true)}>Sketch from its side</button>
                </div>
                <div className="tool-row">
                  <label className="grow">Travel <input type="number" min={0} step={0.5} placeholder={f.travel.toFixed(1)} value={l.travel ?? ""} onChange={(e) => setLifter(l.id, { travel: +e.target.value > 0 ? +e.target.value : undefined })} /></label>
                  <label title={`Its lower end, height along ${dirName(D)}`}>From <input type="number" step={0.5} placeholder={f.low.toFixed(1)} value={l.bottom === undefined ? "" : +l.bottom.toFixed(2)} onChange={(e) => setLifter(l.id, { bottom: e.target.value === "" ? undefined : +e.target.value })} /> mm</label>
                </div>
              </div>
            );
          })}
          {!setup.lifters.length && res && <div className="tool-sub">None needed, or none added yet.</div>}
          <div className="mold-btns">
            <button disabled={!res} title="Draw its outline looking into the part from the core side" onClick={() => startSketch(newLifter())}>Add: from below</button>
            <button disabled={!res} title="Draw its outline from the side you look from: turn the view first" onClick={() => startSketch(newLifter(), true)}>Add: from the side</button>
            <button disabled={!res} title="Pick edges round the undercut" onClick={() => setTool({ k: "edges", target: newLifter() })}>Add: edges</button>
            <button disabled={!geo} title="Starts over with the suggested lifters" onClick={askLifters}>Suggest again</button>
          </div>
          <label className="tool-row" title="How far the part is pushed off the core. A longer stroke makes the lifters steeper upright.">
            <span className="grow">Ejection stroke</span>
            <input type="number" min={1} step={5} placeholder={String(res?.lifters[0]?.stroke ?? "")} value={setup.stroke ?? ""} onChange={(e) => change({ stroke: +e.target.value > 0 ? +e.target.value : null })} />
            mm
          </label>
        </>
      )}

      {step === "mold" && (
        <>
          {noShrink && (
            <div className="mold-note">
              The shrinkage is missing. <button onClick={() => setStep("resin")}>Enter it</button>
            </div>
          )}
          {steel && (
            <>
              <div className="tool-row mold-play">
                <button title={play ? "Stop" : "Play"} onClick={() => setPlay(!play)}>{play ? "❚❚" : "▶"}</button>
                <input className="grow" type="range" aria-label="Open the mold" min={0} max={1} step={0.005} value={open} onChange={(e) => (setPlay(false), setOpen(+e.target.value))} />
              </div>
              <div className="tool-sub">{open === 0 ? "Closed. Move the slider to open the mold." : stage?.text}</div>
              {steep.length > 0 && (
                <div className="mold-note">
                  Does not fit yet: {steep.join(", ")}. Change its direction, outline or type. <button onClick={() => setStep("lifters")}>Change it</button>
                </div>
              )}
              {steel.hits.length === 0 ? (
                <div className="mold-okay">No piece catches on the part or on another piece.</div>
              ) : (
                steel.hits.map((h, i) => (
                  <div key={i} className="mold-find" onClick={() => look(h.at, add(D, across(D)[0], 1.5), geo!.T.diag * 0.5)}>
                    <span className="tool-sw" style={{ background: hex(COL.bad) }} />
                    <div className="grow">
                      {h.name} <span className="tool-sub">{h.text} ({h.mm3 < 10 ? h.mm3.toFixed(1) : Math.round(h.mm3)} mm³)</span>
                    </div>
                  </div>
                ))
              )}
              {steel.notes.map((n) => <div key={n} className="mold-note">{n}</div>)}
              <h4>Pieces</h4>
              {steel.blocks.map((b, i) => (
                <label key={i} className="tool-row">
                  <input type="checkbox" checked={!off.has(i)} onChange={() => setOff((o) => {
                    const n = new Set(o);
                    if (!n.delete(i)) n.add(i);
                    return n;
                  })} />
                  <span className="tool-sw" style={{ background: hex(b.index < 0 || !res ? COL.plain : colOf(res.pieces, b.index)) }} />
                  <span className="grow">{b.name}</span>
                  <span className="tool-sub">{b.vol.toFixed(b.vol < 100 ? 1 : 0)} cm³</span>
                </label>
              ))}
              <label className="tool-row">
                <input type="checkbox" checked={seeSkirt} onChange={(e) => setSeeSkirt(e.target.checked)} /> Parting surface
              </label>
              <label className="tool-row">
                <input type="checkbox" checked={glass} onChange={(e) => setGlass(e.target.checked)} /> See-through blocks
              </label>
              <div className="tool-sub">
                Box {steel.box.map((x) => x.toFixed(1)).join(" × ")} mm (the part and {setup.margin ?? MARGIN} on every side), {tooling ? <>the part as the tooling file scales it for {setup.resin.shrink} % shrinkage</> : <>cut at {steel.scale.toFixed(5)} for {setup.resin.shrink} % shrinkage</>}{setup.resin.name ? ` (${setup.resin.name})` : ""}. A simple layout: no cooling, gate or ejector pins, no shut-off angles.
              </div>
            </>
          )}
        </>
      )}

      {res && step !== "mold" && step !== "resin" && <Legend show={show} res={res} setup={setup} />}
      {step === "draft" && res && <DraftTable res={res} least={setup.limits.draft} />}
      {res && at > 0 && step !== "mold" && res.notes.map((n) => <div key={n} className="mold-note">{n}</div>)}
      {step !== "mold" && step !== "resin" && step !== "parting" && (
        <h4>
          {at >= 0 ? "Undercuts left" : "Findings"} {res && <span className="tool-sub">{list.length || "none"}</span>}
        </h4>
      )}
      {step !== "parting" && step !== "resin" && findings}
      {at > 0 && step !== "mold" && (
        <label className="tool-row">
          <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> Color undercuts only
        </label>
      )}
      {at >= 0 && (
        <div className="mold-nav">
          <button disabled={at === 0} onClick={() => setStep(STEPS[at - 1].id)}>Back</button>
          <span className="grow" />
          {at < STEPS.length - 1 ? (
            <button className="primary" disabled={step === "resin" && noShrink} onClick={() => setStep(STEPS[at + 1].id)}>Next: {STEPS[at + 1].label}</button>
          ) : (
            <button className="primary" onClick={() => setStep("draft")}>Check draft</button>
          )}
        </div>
      )}
    </div>
  );
}

/** any direction: a main axis, square to a face, along an edge, or typed as two angles */
function DirPick({ d, up, side, onSet, onTool }: { d: V3; up: V3; side?: boolean; onSet: (d: V3) => void; onTool: (k: "face" | "along") => void }) {
  const axis = AXES.find((a) => dot(a.dir, d) > 0.999999)?.id ?? "";
  const [typed, setTyped] = useState(!axis);
  const [turn, tilt] = toAngles(d, up);
  // what is being typed is kept as it is: the direction has no turn of its own when it points straight up
  const [own, setOwn] = useState<{ turn: string; tilt: string; d: V3 } | null>(null);
  const live = own && dot(own.d, d) > 1 - 1e-9 ? own : { turn: String(+turn.toFixed(2)), tilt: String(+tilt.toFixed(2)), d };
  const type = (u: { turn?: string; tilt?: string }) => {
    const n = { ...live, ...u }, x = fromAngles(+n.turn || 0, Math.max(-90, Math.min(90, +n.tilt || 0)), up);
    setOwn({ ...n, d: x });
    onSet(x);
  };
  return (
    <>
      <div className="tool-row">
        <span className="grow">Moves</span>
        <select aria-label="Direction" value={typed ? "angles" : axis} onChange={(e) => {
          if (e.target.value === "angles") return setTyped(true);
          const a = AXES.find((x) => x.id === e.target.value);
          if (a) (setTyped(false), setOwn(null), onSet([...a.dir]));
        }}>
          {!axis && !typed && <option value="">{dirName(d)}</option>}
          {AXES.filter((a) => !side || Math.abs(dot(a.dir, up)) < 0.9).map((a) => (
            <option key={a.id}>{a.id}</option>
          ))}
          <option value="angles">Angles</option>
        </select>
        <button title="Square to a flat face" onClick={() => onTool("face")}>Face</button>
        <button title="Along a straight edge" onClick={() => onTool("along")}>Edge</button>
        <button title="The opposite way" onClick={() => (setOwn(null), onSet([-d[0], -d[1], -d[2]]))}>⇄</button>
      </div>
      {typed && (
        <div className="tool-row">
          <label className="grow">Turn <input type="number" step={5} value={live.turn} onChange={(e) => type({ turn: e.target.value })} />°</label>
          <label title={`0 is square to ${dirName(up)}, 90 is along it`}>Tilt <input type="number" step={5} min={-90} max={90} value={live.tilt} onChange={(e) => type({ tilt: e.target.value })} />°</label>
        </div>
      )}
    </>
  );
}

/** what each tool piece still needs, judged towards its own pull */
function DraftTable({ res, least }: { res: Result; least: number }) {
  const need = res.pieces.map(() => ({ n: 0, area: 0 }));
  for (const f of res.findings) if (f.kind === "draft") need[f.piece].n++, (need[f.piece].area += f.area);
  return (
    <>
      <h4>By tool piece</h4>
      {res.pieces.map((p, i) => (
        <div key={i} className="tool-row">
          <span className="tool-sw" style={{ background: hex(colOf(res.pieces, i)) }} />
          <span className="grow">{p.name}{p.kind === "cavity" || p.kind === "core" ? ` (${dirName(p.dir)})` : ""}</span>
          <span className="tool-sub">{need[i].n ? `${need[i].n} ${need[i].n > 1 ? "areas need" : "area needs"} ${least}°, ${(need[i].area / 100).toFixed(1)} cm²` : "good"}</span>
        </div>
      ))}
    </>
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
        {res.pieces.map((p, i) => row(colOf(res.pieces, i), `${p.name}, ${cm(p.area)}`))}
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
/** fits a box into what the panel leaves free: beside it, or above it on a phone. pull: turn away from looking straight along it */
function fitFree(box: THREE.Box3, pull?: V3) {
  const sc = getScene(), el = document.querySelector<HTMLElement>(".mold-view"), host = el?.offsetParent as HTMLElement | null;
  if (!sc) return;
  let eye = new THREE.Vector3(...(sc.eyeDir() as V3));
  const turn = !!pull && Math.abs(eye.dot(new THREE.Vector3(...pull))) > 0.93; // straight from above or below hides the movement
  if (turn) eye = new THREE.Vector3(0.55, -0.75, 0.5 * Math.sign(eye.z || 1)).normalize();
  const b = box.clone(), right = new THREE.Vector3(0, 0, 1).cross(eye).normalize(), up = eye.clone().cross(right);
  if (el && host) {
    const W = host.clientWidth, H = host.clientHeight, phone = W < 700;
    const mm = (1.05 * b.getSize(new THREE.Vector3()).length()) / Math.min(W, H); // per pixel once it is fitted
    if (phone) b.translate(up.multiplyScalar(-(el.offsetHeight / 2 - 30) * mm));
    else b.translate(right.multiplyScalar((el.offsetWidth / 2 + 12) * mm));
  }
  if (turn) sc.lookFrom(eye.toArray(), b);
  else sc.fitWorldBox(b);
}
/** how far block i has moved when the mold is open by t */
function way(s: Steel, i: number, t: number): V3 {
  let v: V3 = [0, 0, 0];
  for (const m of s.moves[i]) v = add(v, m.by, Math.max(0, Math.min(1, (t - m.from) / (m.to - m.from))));
  return v;
}
function drawSteel(g: THREE.Group, s: Steel, r: Result, setup: Setup, clip: THREE.Plane[]) {
  s.blocks.forEach((b, i) => {
    let o: THREE.Object3D;
    if (b.kind === "part") {
      // the part in the colours of the pieces that form it, at the mold's size
      const m = colored(r, setup, "pieces", clip), p = Float32Array.from(r.pos);
      for (let k = 0; k < p.length; k++) p[k] = s.center[k % 3] + (p[k] - s.center[k % 3]) * s.scale;
      m.geometry.setAttribute("position", new THREE.BufferAttribute(p, 3));
      o = m;
    } else {
      const c = colOf(r.pieces, b.index);
      const geo = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(b.pos, 3)).setIndex(new THREE.BufferAttribute(b.idx, 1));
      const flat = geo.toNonIndexed();
      flat.computeVertexNormals();
      o = new THREE.Mesh(flat, new THREE.MeshStandardMaterial({ color: c, roughness: 0.45, metalness: 0.25, side: THREE.DoubleSide, clippingPlanes: clip }));
      o.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 25), new THREE.LineBasicMaterial({ color: c, clippingPlanes: clip })));
      o.renderOrder = b.kind === "cavity" || b.kind === "core" ? 8 : 7;
    }
    o.userData.block = i;
    g.add(o);
  });
}
/** the parting surface out to the box, with the box's edges */
function skirtView(s: Steel, D: V3, clip: THREE.Plane[]) {
  const g = new THREE.Group(), k = s.skirt!;
  g.add(sheet([...k.tris], COL.line, clip));
  const m = new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(k.tris.slice(), 3));
  if (!k.flat) g.add(new THREE.LineSegments(new THREE.EdgesGeometry(m, 20), new THREE.LineBasicMaterial({ color: COL.line, clippingPlanes: clip })));
  const [U, V] = across(D), at = (i: number) => add(add(add(s.center, U, (i & 1 ? 0.5 : -0.5) * s.box[0]), V, (i & 2 ? 0.5 : -0.5) * s.box[1]), D, (i & 4 ? 0.5 : -0.5) * s.box[2]);
  const e: number[] = [];
  for (let i = 0; i < 8; i++) for (const b of [1, 2, 4]) if (!(i & b)) e.push(...at(i), ...at(i | b));
  g.add(new THREE.LineSegments(new THREE.BufferGeometry().setAttribute("position", new THREE.Float32BufferAttribute(e, 3)), new THREE.LineBasicMaterial({ color: COL.line, transparent: true, opacity: 0.7, clippingPlanes: clip })));
  return g;
}
/** moves the blocks to where they are at this opening */
function place(g: THREE.Group, s: Steel | null, t: number, glass: boolean, off: Set<number>) {
  if (!s) return;
  for (const o of g.children) {
    const i = o.userData.block;
    if (i === undefined) continue;
    o.position.set(...way(s, i, t));
    o.visible = !off.has(i);
    const k = s.blocks[i].kind;
    if (k === "part") continue;
    const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial;
    const clear = glass ? (k === "cavity" || k === "core" ? 0.22 : 0.75) : 1;
    m.transparent = clear < 1;
    m.opacity = clear;
    m.depthWrite = clear > 0.5;
    m.needsUpdate = true;
  }
}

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

function colored(r: Result, setup: Setup, show: Show, clip: THREE.Plane[]) {
  const n = r.piece.length, L = setup.limits;
  const col = new Float32Array(n * 9), c = new THREE.Color(), bad = new THREE.Color(COL.bad), warn = new THREE.Color(COL.warn), ok = new THREE.Color(COL.ok), plain = new THREE.Color(COL.plain);
  const lo = new THREE.Color(0x1d4ed8), hi = new THREE.Color(0xa7f3d0);
  const pc = r.pieces.map((_, i) => new THREE.Color(colOf(r.pieces, i)));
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
  return m;
}
function draw(g: THREE.Group, T: Topo, r: Result, setup: Setup, show: Show, clip: THREE.Plane[], shapes: boolean, ownSheet = true) {
  g.add(colored(r, setup, show, clip));
  const w = T.diag * 0.0028;
  if (r.line.length) g.add(tubes(r.line, w, COL.line, clip));
  if (r.sheet.length && ownSheet) g.add(sheet(r.sheet, COL.line, clip));
  setup.slides.forEach((s, i) => {
    if (s.region.kind === "edges") {
      const seg: number[] = [];
      for (const k of chainsAt(T, s.region.edges)) for (let j = 1; j < T.chains[k].pts.length; j++) seg.push(...T.chains[k].pts[j - 1], ...T.chains[k].pts[j]);
      if (seg.length) g.add(tubes(seg, w, slideCol(i), clip));
    }
    const wl = r.slideWalls.find((x) => x.id === s.id);
    if (wl) g.add(sheet(wl.tris, slideCol(i), clip));
  });
  if (shapes)
    setup.lifters.forEach((l, i) => {
      // the lifter's outline from its lower end up to the part's inside
      const f = r.lifters[i];
      if (!f || !(f.travel > 0)) return;
      const c = colOf(r.pieces, 2 + setup.slides.length + i), at = (p: V3, h: number) => add(p, r.pull, h - dot(p, r.pull));
      const tris: number[] = [], seg: number[] = [];
      l.foot.forEach((p, k) => {
        const q = l.foot[(k + 1) % l.foot.length], [a, b, d, e] = [at(p, f.low), at(q, f.low), at(q, f.low + f.size[2]), at(p, f.low + f.size[2])];
        tris.push(...a, ...b, ...d, ...a, ...d, ...e);
        seg.push(...a, ...b, ...a, ...e, ...e, ...d);
      });
      g.add(sheet(tris, c, clip), tubes(seg, w * 0.6, c, clip));
    });
  // an arrow per piece, the way it leaves the part
  const cen: V3 = [(T.lo[0] + T.hi[0]) / 2, (T.lo[1] + T.hi[1]) / 2, (T.lo[2] + T.hi[2]) / 2];
  const half = (d: V3) => (Math.abs(d[0]) * (T.hi[0] - T.lo[0]) + Math.abs(d[1]) * (T.hi[1] - T.lo[1]) + Math.abs(d[2]) * (T.hi[2] - T.lo[2])) / 2;
  r.pieces.forEach((p, i) => {
    if (p.kind === "lifter") return;
    const o = add(cen, p.dir, half(p.dir) + T.diag * 0.03);
    g.add(new THREE.ArrowHelper(new THREE.Vector3(...p.dir), new THREE.Vector3(...o), T.diag * 0.14, colOf(r.pieces, i), T.diag * 0.045, T.diag * 0.025));
  });
}
