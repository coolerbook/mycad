// Split lines, mold tool lines and the tool view of one body (blocks round the part).
// The server exports the visible design as STEP and runs web/server/scripts/tooling/*.py in the background;
// results are cached per design content, so a second look is instant.
import { useEffect, useState } from "react";
import * as THREE from "three";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { create } from "zustand";
import { useStore } from "./store";
import { getScene } from "./App";

const API = "api/v1/";
async function j<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(API + path, init);
  const t = await r.text();
  let d: any = null;
  try {
    d = JSON.parse(t);
  } catch {
    throw new Error(r.ok ? "Sign-in expired, reload the page" : t.slice(0, 200));
  }
  if (!r.ok) throw new Error(d?.error || r.statusText);
  return d as T;
}

export type Job = { jobId: string; status: string; progress: number; stage: string; error?: string };

/** start a tooling job and wait for it; onProgress gets (0..1, stage) */
export async function runTooling(sessionId: string, opts: any, onProgress: (f: number, stage: string) => void): Promise<any> {
  let job = await j<Job>(`sessions/${sessionId}/tooling`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(opts),
  });
  while (job.status === "running") {
    onProgress(job.progress || 0, job.stage || "Working");
    await new Promise((r) => setTimeout(r, 1500));
    job = await j<Job>(`toolings/${job.jobId}`);
  }
  if (job.status !== "done") throw new Error(job.error || "Analysis failed");
  onProgress(1, "Done");
  return j<any>(`toolings/${job.jobId}/result`);
}

export const LINE_KINDS: { id: string; label: string; color: number; width: number; dashed?: boolean }[] = [
  { id: "split_ok", label: "Split line on a corner or tangent edge", color: 0x16a34a, width: 3.5 },
  { id: "split_off", label: "Split line across a face", color: 0xe0119d, width: 4.5 },
  { id: "tool_parting", label: "Parting line (cavity meets core)", color: 0x0891b2, width: 3 },
  { id: "tool_slide", label: "Side-slide line", color: 0x7c3aed, width: 3, dashed: true },
];
export const hex = (c: number) => "#" + c.toString(16).padStart(6, "0");

const mats: LineMaterial[] = [];
function fatLines(flat: number[], color: number, width: number, dashed = false) {
  const g = new LineSegmentsGeometry();
  g.setPositions(flat);
  const m = new LineMaterial({ color, linewidth: width, worldUnits: false, dashed, dashSize: 1.6, gapSize: 1.1, depthTest: true });
  const [w, h] = getScene()?.viewSize() || [1000, 800];
  m.resolution.set(w, h);
  mats.push(m);
  const l = new LineSegments2(g, m);
  if (dashed) l.computeLineDistances();
  l.renderOrder = 3;
  return l;
}
window.addEventListener("resize", () => {
  const [w, h] = getScene()?.viewSize() || [1000, 800];
  mats.forEach((m) => m.resolution.set(w, h));
});

// ---------------------------------------------------------------- lines layer (Display menu)
let layer: THREE.Group | null = null;
let layerData: any = null;
let layerKey = "";

type LS = { on: boolean; busy: boolean; f: number; stage: string; err: string };
const useLines = create<LS>(() => ({ on: false, busy: false, f: 0, stage: "", err: "" }));
const setState = (u: LS | ((x: LS) => LS)) => useLines.setState(typeof u === "function" ? u(useLines.getState()) : u);

export function useToolLines() {
  const s = useStore();
  const state = useLines();
  const key = s.session ? s.session.sessionId + "|" + (s.mesh as any)?.revision : "";
  useEffect(() => {
    // design changed or closed: the old lines no longer fit
    if (layer && key !== layerKey) {
      getScene()?.removeOverlay(layer);
      layer = null;
      layerData = null;
      setState((x) => ({ ...x, on: false }));
    }
  }, [key]);
  const toggle = async () => {
    const sc = getScene();
    if (!sc || !s.session) return;
    if (state.on && layer) {
      layer.visible = !layer.visible;
      sc.invalidate();
      setState((x) => ({ ...x, on: layer!.visible }));
      return;
    }
    setState({ on: false, busy: true, f: 0, stage: "Starting", err: "" });
    try {
      const d = layerData && layerKey === key ? layerData : await runTooling(s.session.sessionId, { kind: "lines" }, (f, stage) => setState((x) => ({ ...x, f, stage })));
      layerData = d;
      layerKey = key;
      if (layer) sc.removeOverlay(layer);
      layer = new THREE.Group();
      layer.name = "tool-lines";
      for (const k of LINE_KINDS) {
        const v = d.lines?.[k.id];
        if (v && v.length) {
          const l = fatLines(v, k.color, k.width, k.dashed);
          l.name = k.id;
          layer.add(l);
        }
      }
      sc.addOverlay(layer);
      setState({ on: true, busy: false, f: 1, stage: "", err: "" });
    } catch (e: any) {
      setState({ on: false, busy: false, f: 0, stage: "", err: e.message || String(e) });
    }
  };
  const setKind = (id: string, vis: boolean) => {
    const o = layer?.getObjectByName(id);
    if (o) {
      o.visible = vis;
      getScene()?.invalidate();
    }
  };
  return { ...state, toggle, setKind, stats: layerData?.stats };
}

export function ToolLinesLegend({ t }: { t: ReturnType<typeof useToolLines> }) {
  const [vis, setVis] = useState<Record<string, boolean>>({});
  if (!t.on && !t.busy && !t.err) return null;
  return (
    <div className="tool-legend">
      {t.busy && (
        <div>
          Finding split and tool lines… {Math.round(t.f * 100)} %<div className="tool-sub">{t.stage}</div>
        </div>
      )}
      {t.err && <div className="tool-err">Lines failed: {t.err}</div>}
      {t.on &&
        LINE_KINDS.map((k) => (
          <label key={k.id} className="tool-row">
            <input
              type="checkbox"
              checked={vis[k.id] !== false}
              onChange={(e) => {
                setVis({ ...vis, [k.id]: e.target.checked });
                t.setKind(k.id, e.target.checked);
              }}
            />
            <span className="tool-sw" style={{ background: hex(k.color) }} />
            {k.label}
          </label>
        ))}
      {t.on && <div className="tool-sub">Right-click a body: Open tool view</div>}
    </div>
  );
}

// ---------------------------------------------------------------- right-click menu
export function ContextMenu() {
  const s = useStore();
  const [m, setM] = useState<{ x: number; y: number; name: string; body: string; key: string; point: number[] } | null>(null);
  useEffect(() => {
    const sc = getScene();
    if (!sc) return;
    // the STEP export names a body by its component (occurrence), so that is the name the tool view asks for
    sc.onContext = (p, x, y) => {
      if (!p) return setM(null);
      const mi = useStore.getState().mesh?.instances.find((i) => `${i.occurrence}|${i.bodyUid}` === p.instKey);
      const occ = String(mi?.occurrenceName || "").split("/").pop()!.replace(/:\d+$/, "");
      setM({ x, y, name: occ || p.bodyName, body: p.bodyName, key: p.instKey, point: p.point as any });
    };
    const close = () => setM(null);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [s.mesh]);
  if (!m || !s.session) return null;
  const open = (mold: boolean) => {
    const inst = getScene()?.instanceOf(m.body, m.point);
    const c = inst ? inst.box.getCenter(new THREE.Vector3()).toArray().map((v) => +v.toFixed(2)) : undefined;
    openToolTab({ tool: m.name, at: c, inst: m.key, mold });
    setM(null);
  };
  return (
    <div className="menu ctx" style={{ left: m.x, top: m.y }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="ctx-title">{m.name}</div>
      <button onClick={() => open(true)}>Tooling wizard (parting line, slides, lifters, draft, walls)</button>
      <button onClick={() => open(false)}>Open tool view (core, cavity, slides)</button>
    </div>
  );
}

// ---------------------------------------------------------------- tool view tabs
// Each tool view is a tab inside the app, beside the Model tab. All tabs share the one open design (no second session):
// switching to a tool tab hides every other body and shows that tab's blocks; switching back to Model puts the
// model's hidden bodies and camera back as they were.
const BLOCK_COL: Record<string, number> = { cavity: 0x38bdf8, core: 0xf97316, slider: 0x8b5cf6, lifter: 0x10b981, none: 0xef4444 };

export type ToolTab = {
  id: string;
  /** a molding check (molding.tsx) instead of the tool blocks */
  mold?: boolean;
  tool: string;
  at?: number[];
  inst: string;
  busy: boolean;
  f: number;
  stage: string;
  err: string;
  data: any;
  open: number;
  glass: boolean;
  faces: boolean;
};
type TT = { session: string; path?: string; tabs: ToolTab[]; active: string };
/** active "" = the Model tab */
export const useToolTabs = create<TT>(() => ({ session: "", tabs: [], active: "" }));
(window as any).__toolTabs = useToolTabs;
type Grp = { g: THREE.Group; blocks: THREE.Mesh[]; faces: THREE.Group; size: number; box: THREE.Box3 };
export const groups = new Map<string, Grp>();
const views = new Map<string, any>(); // camera per tab ("" = model)
let modelHidden: Set<string> | null = null;
let modelTitle = "";
let seq = 0;

const patch = (id: string, u: Partial<ToolTab>) =>
  useToolTabs.setState((st) => ({ tabs: st.tabs.map((t) => (t.id === id ? { ...t, ...u } : t)) }));

export function openToolTab(p: { tool: string; at?: number[]; inst: string; mold?: boolean }) {
  const s = useStore.getState();
  if (!s.session) return;
  const st = useToolTabs.getState();
  const same = st.tabs.find((t) => t.inst === p.inst && t.tool === p.tool && !t.mold === !p.mold);
  if (same) return switchTab(same.id);
  const id = "tool" + ++seq;
  const tab: ToolTab = { id, ...p, busy: !p.mold, f: 0, stage: "Starting", err: "", data: null, open: 0.35, glass: true, faces: false };
  useToolTabs.setState({ session: s.session.sessionId, path: s.session.path, tabs: [...st.tabs, tab] });
  switchTab(id);
  if (!p.mold) buildBlocks(tab, s.session.sessionId);
}

function buildBlocks(tab: ToolTab, sessionId: string) {
  runTooling(sessionId, { kind: "blocks", body: tab.tool, center: tab.at }, (f, stage) => patch(tab.id, { f, stage }))
    .then((d) => {
      if (!useToolTabs.getState().tabs.some((t) => t.id === tab.id)) return; // closed meanwhile
      const g = new THREE.Group();
      g.name = "tool-blocks";
      const box = new THREE.Box3();
      const blocks = (d.blocks || []).map((b: any) => {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(b.V, 3));
        geo.setIndex(b.T);
        geo.computeVertexNormals();
        geo.computeBoundingBox();
        box.union(geo.boundingBox!);
        const mat = new THREE.MeshStandardMaterial({ color: BLOCK_COL[b.kind] ?? 0x999999, roughness: 0.45, metalness: 0.25, side: THREE.DoubleSide, transparent: true, opacity: 0.45, depthWrite: false });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 30), new THREE.LineBasicMaterial({ color: BLOCK_COL[b.kind] ?? 0x999999 })));
        mesh.userData = { dir: new THREE.Vector3(...b.dir), kind: b.kind };
        g.add(mesh);
        return mesh;
      });
      const fg = new THREE.Group();
      for (const f of d.faces || []) {
        if (!f.tris?.length) continue;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(f.tris, 3));
        geo.computeVertexNormals();
        const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: BLOCK_COL[f.kind] ?? 0x999999, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
        mesh.userData = { kind: f.kind };
        fg.add(mesh);
      }
      g.add(fg);
      groups.set(tab.id, { g, blocks, faces: fg, size: box.getSize(new THREE.Vector3()).length(), box });
      patch(tab.id, { busy: false, f: 1, stage: "", err: "", data: d });
      if (useToolTabs.getState().active !== tab.id) views.delete(tab.id); // frame the whole tool on the next visit
      else {
        const sc = getScene();
        sc?.addOverlay(g);
        // frame the whole tool, opened a little
        sc?.fitWorldBox(box.clone().expandByScalar(box.getSize(new THREE.Vector3()).length() * 0.3));
      }
    })
    .catch((e) => patch(tab.id, { busy: false, f: 0, stage: "", err: e.message || String(e) }));
}

export function switchTab(id: string) {
  const sc = getScene();
  const st = useToolTabs.getState();
  if (!sc || st.active === id) return;
  // leave the current tab
  views.set(st.active, sc.viewSnapshot());
  if (st.active) {
    const G = groups.get(st.active);
    if (G) sc.removeOverlay(G.g);
  } else {
    modelHidden = new Set(useStore.getState().hidden);
    modelTitle = document.title;
  }
  useToolTabs.setState({ active: id });
  if (!id) {
    if (modelHidden) useStore.setState({ hidden: modelHidden });
    modelHidden = null;
    if (modelTitle) document.title = modelTitle;
    const v = views.get("");
    if (v) sc.restoreView(v);
    return;
  }
  const tab = st.tabs.find((t) => t.id === id) ?? useToolTabs.getState().tabs.find((t) => t.id === id)!;
  // show only this body
  const all = (useStore.getState().mesh?.instances || []).map((i: any) => `${i.occurrence}|${i.bodyUid}`);
  useStore.setState({ hidden: new Set(all.filter((k: string) => k !== tab.inst)) });
  document.title = (tab.mold ? "Molding: " : "Tool view: ") + tab.tool;
  const G = groups.get(id);
  if (G) sc.addOverlay(G.g);
  const v = views.get(id);
  if (v) return sc.restoreView(v);
  const box = G?.box ?? sc.instanceBox(tab.inst);
  if (box) sc.fitWorldBox(box.clone().expandByScalar(box.getSize(new THREE.Vector3()).length() * (G ? 0.3 : 0.35)));
}

export function closeToolTab(id: string) {
  if (useToolTabs.getState().active === id) switchTab("");
  const G = groups.get(id);
  if (G) {
    getScene()?.removeOverlay(G.g);
    G.g.traverse((o: any) => {
      o.geometry?.dispose?.();
      o.material?.dispose?.();
    });
  }
  groups.delete(id);
  views.delete(id);
  useToolTabs.setState((st) => ({ tabs: st.tabs.filter((t) => t.id !== id) }));
}

function clearToolTabs() {
  const sc = getScene();
  for (const G of groups.values()) sc?.removeOverlay(G.g);
  groups.clear();
  views.clear();
  modelHidden = null;
  if (modelTitle) document.title = modelTitle;
  useToolTabs.setState({ session: "", tabs: [], active: "" });
}

/** old links (?file=..&tool=<part>&at=x,y,z&inst=<key>) still work: they open the tool view as a tab */
function toolParams() {
  const u = new URL(location.href);
  const tool = u.searchParams.get("tool");
  const at = u.searchParams.get("at");
  return tool ? { tool, at: at ? at.split(",").map(Number) : undefined, inst: u.searchParams.get("inst") || "", mold: u.searchParams.has("mold") } : null;
}

/** the tab strip above the 3D view: Model, then one tab per tool view */
export function ViewTabs() {
  const sid = useStore((x) => x.session?.sessionId);
  const mesh = useStore((x) => x.mesh);
  const tt = useToolTabs();
  // a different design (or none): the tool tabs belonged to the old one
  useEffect(() => {
    if (!tt.tabs.length || tt.session === sid) return;
    // the server let go of the design and it was opened again: same file, so the tabs stay
    if (sid && tt.path && tt.path === useStore.getState().session?.path) useToolTabs.setState({ session: sid });
    else clearToolTabs();
  }, [sid]);
  useEffect(() => {
    const tp = toolParams();
    if (!tp || !sid || !mesh) return;
    // after the scene has drawn the new mesh, so the part's box is known
    const t = setTimeout(() => {
      const u = new URL(location.href);
      ["tool", "at", "inst", "mold"].forEach((k) => u.searchParams.delete(k));
      history.replaceState(null, "", u.pathname + u.search + u.hash);
      openToolTab(tp);
    }, 300);
    return () => clearTimeout(t);
  }, [sid, mesh]);
  if (!tt.tabs.length) return null;
  return (
    <div className="view-tabs" role="tablist">
      <button role="tab" className={tt.active === "" ? "on" : ""} onClick={() => switchTab("")}>
        Model
      </button>
      {tt.tabs.map((t) => (
        <div key={t.id} role="tab" className={"vtab" + (tt.active === t.id ? " on" : "")} onClick={() => switchTab(t.id)} title={(t.mold ? "Molding check: " : "Tool view: ") + t.tool}>
          <span className="vtab-name">
            {t.mold ? "Molding" : "Tool"}: {t.tool}
            {t.busy && <span className="tool-sub"> {Math.round(t.f * 100)} %</span>}
          </span>
          <span
            className="vtab-x"
            title="Close this tab"
            onClick={(e) => {
              e.stopPropagation();
              closeToolTab(t.id);
            }}
          >
            ×
          </span>
        </div>
      ))}
    </div>
  );
}

/** the panel of the active tool tab: progress, open slider, pieces, options */
export function ToolView() {
  const tt = useToolTabs();
  const tab = tt.tabs.find((t) => t.id === tt.active);
  useEffect(() => {
    const G = tab && groups.get(tab.id);
    if (!G) return;
    for (const m of G.blocks) m.position.copy(m.userData.dir).multiplyScalar(G.size * 0.45 * tab!.open);
    for (const m of G.blocks) {
      const mt = m.material as THREE.MeshStandardMaterial;
      mt.transparent = tab!.glass;
      mt.opacity = tab!.glass ? 0.45 : 1;
      mt.depthWrite = !tab!.glass;
      mt.needsUpdate = true;
    }
    G.faces.children.forEach((c) => (c.visible = tab!.faces || c.userData.kind === "none"));
    getScene()?.invalidate();
  }, [tab?.id, tab?.open, tab?.glass, tab?.faces, tab?.data]);
  if (!tab || tab.mold) return null;
  const d = tab.data;
  return (
    <div className="tool-legend tool-view">
      <b>Tool view: {tab.tool}</b>
      {tab.busy && (
        <div>
          Building the tool blocks… {Math.round(tab.f * 100)} %<div className="tool-sub">{tab.stage} (about 2 minutes the first time)</div>
        </div>
      )}
      {tab.err && <div className="tool-err">{tab.err}</div>}
      {d && (
        <>
          <div className="tool-sub">Open the tool</div>
          <input type="range" min={0} max={1} step={0.01} value={tab.open} onChange={(e) => patch(tab.id, { open: +e.target.value })} />
          <details open={(getScene()?.viewSize()[0] || 0) > 700}>
            <summary className="tool-sub">Tool pieces</summary>
            {d.blocks.map((b: any) => (
              <div key={b.name} className="tool-row">
                <span className="tool-sw" style={{ background: hex(BLOCK_COL[b.kind] ?? 0x999999) }} />
                {b.name} <span className="tool-sub">{b.vol_cm3} cm³</span>
              </div>
            ))}
            {d.faces.some((f: any) => f.kind === "none") && (
              <div className="tool-row">
                <span className="tool-sw" style={{ background: hex(BLOCK_COL.none) }} />
                Faces not moldable as drawn (on the part)
              </div>
            )}
          </details>
          <label className="tool-row">
            <input type="checkbox" checked={tab.glass} onChange={(e) => patch(tab.id, { glass: e.target.checked })} /> See-through blocks
          </label>
          <label className="tool-row">
            <input type="checkbox" checked={tab.faces} onChange={(e) => patch(tab.id, { faces: e.target.checked })} /> Colour the part's faces by tool piece
          </label>
          <div className="tool-sub">Pull along Z. A sketch from the geometry: no draft, cooling or ejectors.</div>
        </>
      )}
    </div>
  );
}
