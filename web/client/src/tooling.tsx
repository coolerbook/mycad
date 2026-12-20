// Split lines, mould tool lines and the tool view of one body (blocks round the part).
// The server exports the visible design as STEP and runs web/server/scripts/tooling/*.py in the background;
// results are cached per design content, so a second look is instant.
import { useEffect, useRef, useState } from "react";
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
  const open = () => {
    const inst = getScene()?.instanceOf(m.body, m.point);
    const c = inst ? inst.box.getCenter(new THREE.Vector3()).toArray().map((v) => v.toFixed(2)).join(",") : "";
    const u = new URL(location.href);
    u.search = "";
    u.hash = "";
    u.searchParams.set("file", s.session!.path);
    u.searchParams.set("tool", m.name);
    if (c) u.searchParams.set("at", c);
    u.searchParams.set("inst", m.key);
    window.open(u.toString(), "_blank");
    setM(null);
  };
  return (
    <div className="menu ctx" style={{ left: m.x, top: m.y }} onPointerDown={(e) => e.stopPropagation()}>
      <div className="ctx-title">{m.name}</div>
      <button onClick={open}>Open tool view (core, cavity, slides) in a new tab</button>
    </div>
  );
}

// ---------------------------------------------------------------- tool view (?tool=BODY&at=x,y,z)
const BLOCK_COL: Record<string, number> = { cavity: 0x38bdf8, core: 0xf97316, slider: 0x8b5cf6, lifter: 0x10b981, none: 0xef4444 };

export function toolParams() {
  const u = new URL(location.href);
  const tool = u.searchParams.get("tool");
  const at = u.searchParams.get("at");
  return tool ? { tool, at: at ? at.split(",").map(Number) : undefined, inst: u.searchParams.get("inst") || "" } : null;
}

export function ToolView() {
  const s = useStore();
  const tp = toolParams();
  const [st, setSt] = useState<{ busy: boolean; f: number; stage: string; err: string; data: any }>({ busy: false, f: 0, stage: "", err: "", data: null });
  const [open, setOpen] = useState(0.35);
  const [glass, setGlass] = useState(true);
  const [faces, setFaces] = useState(false);
  const grp = useRef<{ g: THREE.Group; blocks: THREE.Mesh[]; faces: THREE.Group; size: number } | null>(null);
  const started = useRef("");
  useEffect(() => {
    if (!tp || !s.session || !s.mesh) return;
    const sc = getScene();
    if (!sc) return;
    const key = s.session.sessionId;
    if (started.current === key) return;
    started.current = key;
    // show only this body
    const keys = sc.instanceKeys().filter((k: string) => k !== tp.inst);
    if (tp.inst && keys.length) useStore.getState().setHiddenAll(keys, true);
    const box = sc.instanceBox(tp.inst);
    if (box) sc.fitWorldBox(box.clone().expandByScalar(box.getSize(new THREE.Vector3()).length() * 0.35));
    document.title = "Tool view: " + tp.tool;
    setSt((x) => ({ ...x, busy: true, stage: "Starting" }));
    runTooling(s.session.sessionId, { kind: "blocks", body: tp.tool, center: tp.at }, (f, stage) => setSt((x) => ({ ...x, f, stage })))
      .then((d) => {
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
        fg.children.forEach((c) => (c.visible = (c.userData.kind === "none")));
        g.add(fg);
        sc.addOverlay(g);
        grp.current = { g, blocks, faces: fg, size: box.getSize(new THREE.Vector3()).length() };
        // frame the whole tool, opened a little
        sc.fitWorldBox(box.clone().expandByScalar(box.getSize(new THREE.Vector3()).length() * 0.3));
        setSt({ busy: false, f: 1, stage: "", err: "", data: d });
      })
      .catch((e) => setSt({ busy: false, f: 0, stage: "", err: e.message || String(e), data: null }));
  }, [s.session?.sessionId, s.mesh]);
  useEffect(() => {
    const G = grp.current;
    if (!G) return;
    for (const m of G.blocks) m.position.copy(m.userData.dir).multiplyScalar(G.size * 0.45 * open);
    getScene()?.invalidate();
  }, [open, st.data]);
  useEffect(() => {
    const G = grp.current;
    if (!G) return;
    for (const m of G.blocks) {
      const mt = m.material as THREE.MeshStandardMaterial;
      mt.transparent = glass;
      mt.opacity = glass ? 0.45 : 1;
      mt.depthWrite = !glass;
      mt.needsUpdate = true;
    }
    G.faces.children.forEach((c) => (c.visible = faces || c.userData.kind === "none"));
    getScene()?.invalidate();
  }, [glass, faces, st.data]);
  if (!tp) return null;
  const d = st.data;
  return (
    <div className="tool-legend tool-view">
      <b>Tool view: {tp.tool}</b>
      {st.busy && (
        <div>
          Building the tool blocks… {Math.round(st.f * 100)} %<div className="tool-sub">{st.stage} (about 2 minutes the first time)</div>
        </div>
      )}
      {st.err && <div className="tool-err">{st.err}</div>}
      {d && (
        <>
          <div className="tool-sub">Open the tool</div>
          <input type="range" min={0} max={1} step={0.01} value={open} onChange={(e) => setOpen(+e.target.value)} />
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
              Faces not mouldable as drawn (on the part)
            </div>
          )}
          </details>
          <label className="tool-row">
            <input type="checkbox" checked={glass} onChange={(e) => setGlass(e.target.checked)} /> See-through blocks
          </label>
          <label className="tool-row">
            <input type="checkbox" checked={faces} onChange={(e) => setFaces(e.target.checked)} /> Colour the part's faces by tool piece
          </label>
          <div className="tool-sub">Pull along Z. A sketch from the geometry: no draft, cooling or ejectors.</div>
        </>
      )}
    </div>
  );
}
