import { create } from "zustand";
import { api, onAuthExpired, onSessionLost, type DocState, type ExplodePlacementsData, type ExplodeViewSummary, type MeshPacket, type SessionInfo } from "./api";
import { colorsUndefined, instKey, type DisplayMode, type ExplodeMode, type Pick, type PickKind, type SectionState, type SketchOverlay } from "./scene";

export const list = (x: any, key?: string): any[] =>
  Array.isArray(x) ? x : x && key && Array.isArray(x[key]) ? x[key] : [];

export type UnitMode = "mm" | "in";

export interface SketchSession {
  uid: string;
  tool: "line" | "rect" | "circle" | null;
  pending: [number, number] | null;
  overlay: SketchOverlay | null;
  status: any;
}

interface S {
  session: SessionInfo | null;
  state: DocState | null;
  mesh: MeshPacket | null;
  meshKeepView: boolean;
  busy: string | null;
  toast: { text: string; bad: boolean } | null;
  sel: Pick[];
  mode: PickKind;
  multi: boolean;
  measure: any | null;
  measuring: boolean;
  section: SectionState;
  sectionExact: any | null;
  explode: number;
  explodeAxis: ExplodeMode;
  explodeView: string | null;
  explodeViews: ExplodeViewSummary[];
  explodeData: ExplodePlacementsData | null;
  explodeFitSeq: number;
  hidden: Set<string>;
  transparent: Set<string>;
  ortho: boolean;
  unit: UnitMode;
  dark: boolean;
  readOnly: boolean;
  authExpired: boolean;
  buildInfo: {
    mitcadVersion: string;
    upstreamTag: string;
    gitDescribe: string;
    gitCommit: string;
    builtAt: string;
    kernelBuildId: string;
  } | null;
  shot: { status: "running" | "done" | "error"; url?: string; error?: string } | null;
  renderView: (cam: { eye: number[]; target: number[]; up: number[]; height: number; aspect: number }) => Promise<void>;
  closeShot: () => void;
  sheet: { drawing: string; index: number; name: string } | null;
  setSheet: (s: { drawing: string; index: number; name: string } | null) => void;
  display: DisplayMode;
  autoColor: boolean;
  setDisplay: (d: DisplayMode) => void;
  setAutoColor: (on: boolean) => void;
  sketch: SketchSession | null;
  recent: { path: string; name: string }[];

  say: (text: string, bad?: boolean) => void;
  openFile: (path: string, opts?: { restore?: boolean }) => Promise<void>;
  newDesign: () => Promise<void>;
  closeDoc: () => Promise<void>;
  run: (cmd: unknown, label?: string) => Promise<any | null>;
  reloadMesh: (keepView?: boolean) => Promise<void>;
  pick: (p: Pick | null, additive: boolean) => void;
  setInstSel: (keys: string[], selected: boolean) => void;
  clearSel: () => void;
  setMode: (m: PickKind) => void;
  setMulti: (m: boolean) => void;
  setSection: (p: Partial<SectionState>) => void;
  setSectionExact: (r: any | null) => void;
  setExplode: (f: number, fit?: boolean) => void;
  setExplodeAxis: (axis: ExplodeMode, activate?: boolean) => void;
  selectExplodeView: (name: string | null) => Promise<void>;
  toggleHidden: (key: string) => void;
  setHiddenAll: (keys: string[], hide: boolean) => void;
  toggleTransparent: (key: string) => void;
  setTransparentAll: (keys: string[], on: boolean) => void;
  isolate: (keys: string[]) => void;
  setOrtho: (on: boolean) => void;
  setUnit: (u: UnitMode) => void;
  resetView: () => void;
  setDark: (d: boolean) => void;
  setSketch: (s: SketchSession | null) => void;
}

const selRef = (p: Pick) => {
  const r: any = { body: p.bodyUid };
  if (p.kind !== "body") r[p.kind] = p.name;
  if (p.occurrence) r.occurrence = p.occurrence;
  return r;
};
export { selRef };

function loadRecent(): { path: string; name: string }[] {
  try {
    return JSON.parse(localStorage.getItem("mycad.recent") || "[]");
  } catch {
    return [];
  }
}

let measureSeq = 0;
let openSeq = 0;
let toastTimer = 0;
const explodeCache = new Map<string, ExplodePlacementsData>();
let explodeInFlight = false;
let asSaved = new Set<string>(); // see-through as saved in the open file
let explodePending: { name: string; factor: number; fit: boolean } | null = null;

const SW_CONVERT_EXTS = new Set([
  ".x_t", ".x_b", ".xmt_txt", ".xmt_bin",
  ".sldprt", ".sldasm",
  ".sat", ".sab",
  ".catpart", ".catproduct",
  ".prt", ".asm",
  ".par", ".psm",
  ".jt", ".vda",
]);

function isNativeSw(path: string): boolean {
  return /\.(sldprt|sldasm)$/i.test(path);
}

function isSwConverted(path: string): boolean {
  const dot = path.lastIndexOf(".");
  return dot >= 0 && SW_CONVERT_EXTS.has(path.slice(dot).toLowerCase());
}

function parseExplodeViews(raw: any): ExplodeViewSummary[] {
  return list(raw, "explode_views").filter((v: any) => v && typeof v.name === "string");
}

async function fetchExplodePlacements(name: string, factor: number, fit: boolean): Promise<void> {
  const st = useStore.getState();
  const ses = st.session;
  if (!ses) return;
  const cacheKey = `${ses.sessionId}|${name}`;
  if (factor >= 1 && explodeCache.has(cacheKey)) {
    const cached = explodeCache.get(cacheKey)!;
    useStore.setState((cur) => ({
      explodeData: cached,
      explodeFitSeq: fit ? cur.explodeFitSeq + 1 : cur.explodeFitSeq,
    }));
    return;
  }
  if (explodeInFlight) {
    explodePending = { name, factor, fit: fit || !!explodePending?.fit };
    return;
  }
  explodeInFlight = true;
  try {
    const ev = st.explodeViews.find((v) => v.name === name);
    const q: any = { query: "explode_view", name, placements: true };
    if (factor < 1 && ev && ev.seconds > 0) q.time = factor * ev.seconds;
    const data = (await api.query(ses.sessionId, q)) as ExplodePlacementsData;
    if (factor >= 1) explodeCache.set(cacheKey, data);
    const cur = useStore.getState();
    const sameDoc = cur.session && (cur.session.sessionId === ses.sessionId || (ses.path && cur.session.path === ses.path));
    if (sameDoc && cur.explodeView === name && cur.explode > 0) {
      useStore.setState((s) => ({
        explodeData: data,
        explodeFitSeq: fit ? s.explodeFitSeq + 1 : s.explodeFitSeq,
      }));
    }
  } catch (e: any) {
    useStore.getState().say(e.message || "Could not load explode view", true);
  } finally {
    explodeInFlight = false;
    const next = explodePending;
    explodePending = null;
    if (next) {
      const cur = useStore.getState();
      if (cur.explodeView === next.name && cur.explode > 0) {
        void fetchExplodePlacements(next.name, next.factor, next.fit);
      }
    }
  }
}

function applySelection(next: Pick[]) {
  const { session, explodeView, explode, explodeViews } = useStore.getState();
  const seq = ++measureSeq;
  if (!session || next.length === 0 || next.length > 2) {
    useStore.setState({ sel: next, measure: null, measuring: false });
    return;
  }
  useStore.setState({ sel: next, measure: null, measuring: true });
  const q: any = { a: selRef(next[0]) };
  if (next[1]) q.b = selRef(next[1]);
  if (explodeView && explode > 0) {
    const ev = explodeViews.find((v) => v.name === explodeView);
    q.explode = explode < 1 && ev && ev.seconds > 0 ? { name: explodeView, time: explode * ev.seconds } : { name: explodeView };
  }
  api
    .measure(session.sessionId, q)
    .then((m) => seq === measureSeq && useStore.setState({ measure: m, measuring: false }))
    .catch((e) => seq === measureSeq && useStore.setState({ measure: { error: e.message }, measuring: false }));
}

export const useStore = create<S>((set, get) => ({
  session: null,
  state: null,
  mesh: null,
  meshKeepView: false,
  busy: null,
  toast: null,
  sel: [],
  mode: "body",
  multi: false,
  measure: null,
  measuring: false,
  section: { on: false, axis: "x", t: 0.5, flip: false, cap: true },
  sectionExact: null,
  explode: 0,
  explodeAxis: "auto",
  explodeView: null,
  explodeViews: [],
  explodeData: null,
  explodeFitSeq: 0,
  hidden: new Set(),
  transparent: new Set(),
  ortho: localStorage.getItem("mycad.ortho") === "1",
  unit: (localStorage.getItem("mycad.unit") === "in" ? "in" : "mm") as UnitMode,
  readOnly: true,
  authExpired: false,
  buildInfo: null,
  shot: null,
  closeShot: () => set({ shot: null }),
  // A ray-traced picture of what is on screen, made on the Mac.
  async renderView(cam) {
    const ses = get().session;
    if (!ses || get().shot?.status === "running") return;
    set({ shot: { status: "running" }, sheet: null });
    try {
      const w = cam.aspect >= 1 ? 1600 : Math.round(1600 * cam.aspect);
      const h = cam.aspect >= 1 ? Math.round(1600 / cam.aspect) : 1600;
      const j = await api.render(ses.sessionId, { camera: cam, size: `${w}x${h}`, samples: 96, timeLimit: 90 });
      for (;;) {
        await new Promise((r) => setTimeout(r, 1500));
        if (!get().shot) return; // closed while waiting
        const st = await api.renderJob(j.jobId);
        if (st.status === "done") return set({ shot: { status: "done", url: api.renderImageUrl(j.jobId) } });
        if (st.status === "error") throw new Error(st.error || "The render failed");
      }
    } catch (e: any) {
      set({ shot: { status: "error", error: e.message || "The render failed" } });
    }
  },
  sheet: null,
  setSheet: (sheet) => set({ sheet }),
  display: (localStorage.getItem("mycad.display") as DisplayMode) || "edges",
  autoColor: false,
  setDisplay(display) {
    localStorage.setItem("mycad.display", display);
    set({ display });
  },
  setAutoColor: (autoColor) => set({ autoColor }),
  dark: (localStorage.getItem("mycad.theme") || (window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark")) !== "light",
  sketch: null,
  recent: loadRecent(),

  say(text, bad = false) {
    set({ toast: { text, bad } });
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => set({ toast: null }), bad ? 7000 : 2600);
  },

  async openFile(path, opts) {
    const seq = ++openSeq;
    const name = path.split("/").pop() || path;
    set({ busy: "Opening " + name + "…" });
    try {
      // .sldprt / .sldasm: MitCad's own reader first; SolidWorks conversion only if that fails.
      let nativeSession: Awaited<ReturnType<typeof api.open>> | null = null;
      if (isNativeSw(path)) {
        try {
          nativeSession = await api.open(path, { native: true });
        } catch {
          nativeSession = null;
        }
        if (seq !== openSeq) {
          if (nativeSession) api.close(nativeSession.sessionId).catch(() => {});
          return;
        }
      }
      if (!nativeSession && isSwConverted(path)) {
        const c = await api.convert(path);
        if (seq !== openSeq) return;
        if (!c.cached && c.jobId) {
          set({ busy: c.stage || "Converting via SolidWorks…" });
          for (;;) {
            await new Promise((r) => setTimeout(r, 2000));
            if (seq !== openSeq) return;
            const st = await api.convertJob(c.jobId);
            if (seq !== openSeq) return;
            if (st.status === "done") break;
            if (st.status === "error") throw new Error(st.error || "SolidWorks conversion failed");
            if (st.stage) set({ busy: st.stage });
          }
        }
        set({ busy: "Importing " + name + "…" });
      }
      const old = get().session;
      const s = nativeSession ?? (await api.open(path, isNativeSw(path) ? { native: false } : undefined));
      if (seq !== openSeq) {
        api.close(s.sessionId).catch(() => {});
        return;
      }
      set({ busy: "Loading geometry…" });
      const mesh = await api.mesh(s.sessionId);
      if (seq !== openSeq) {
        api.close(s.sessionId).catch(() => {});
        return;
      }
      let explodeViews = parseExplodeViews(s.state?.explodeViews);
      if (s.state?.explodeViews === undefined) {
        try {
          explodeViews = parseExplodeViews(await api.query(s.sessionId, { query: "explode_views" }));
        } catch {
          explodeViews = [];
        }
      }
      if (seq !== openSeq) {
        api.close(s.sessionId).catch(() => {});
        return;
      }
      // bodies MitCad shows see-through (the core and cavity of a tooling file) are see-through here too
      asSaved = new Set();
      try {
        const q = await api.query(s.sessionId, { query: "bodies" });
        const clear = new Set((Array.isArray(q) ? q : q?.bodies ?? []).filter((b: any) => b.transparent).map((b: any) => b.uid));
        asSaved = new Set(mesh.instances.filter((i) => clear.has(i.bodyUid)).map((i) => `${i.occurrence}|${i.bodyUid}`));
      } catch {
        // shown solid
      }
      if (seq !== openSeq) {
        api.close(s.sessionId).catch(() => {});
        return;
      }
      explodeCache.clear();
      explodePending = null;
      if (old) api.close(old.sessionId).catch(() => {});
      const recent = [{ path, name }, ...get().recent.filter((r) => r.path !== path)].slice(0, 12);
      localStorage.setItem("mycad.recent", JSON.stringify(recent));
      localStorage.setItem("mycad.lastFile", path);
      set({
        session: s,
        state: s.state,
        mesh,
        meshKeepView: false,
        sheet: null,
        shot: null,
        autoColor: colorsUndefined(mesh), // designs without colours of their own get one per component
        sel: [],
        measure: null,
        sectionExact: null,
        hidden: new Set(),
        transparent: new Set(asSaved),
        explode: 0,
        explodeAxis: "auto",
        explodeView: null,
        explodeViews,
        explodeData: null,
        sketch: null,
        recent,
        section: { ...get().section, on: false, custom: null },
      });
    } catch (e: any) {
      if (seq !== openSeq) return;
      if (opts?.restore) {
        if (e?.status !== 401 && !get().authExpired) localStorage.removeItem("mycad.lastFile");
      } else {
        get().say(e.message || "Could not open the file", true);
      }
    } finally {
      if (seq === openSeq) set({ busy: null });
    }
  },

  async newDesign() {
    set({ busy: "Creating design…" });
    try {
      const old = get().session;
      const s = await api.create("Untitled.mitcad");
      const mesh = await api.mesh(s.sessionId);
      explodeCache.clear();
      explodePending = null;
      localStorage.removeItem("mycad.lastFile");
      if (old) api.close(old.sessionId).catch(() => {});
      set({
        session: s,
        state: s.state,
        mesh,
        meshKeepView: false,
        sel: [],
        measure: null,
        hidden: new Set(),
        transparent: new Set(),
        explode: 0,
        explodeAxis: "auto",
        explodeView: null,
        explodeViews: [],
        explodeData: null,
        sketch: null,
      });
    } catch (e: any) {
      get().say(e.message, true);
    } finally {
      set({ busy: null });
    }
  },

  async closeDoc() {
    openSeq++;
    measureSeq++;
    explodeCache.clear();
    explodePending = null;
    const s = get().session;
    localStorage.removeItem("mycad.lastFile");
    const url = new URL(window.location.href);
    if (url.searchParams.has("file")) {
      url.searchParams.delete("file");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    if (s) api.close(s.sessionId).catch(() => {});
    set({
      session: null,
      state: null,
      mesh: null,
      meshKeepView: false,
      busy: null,
      sel: [],
      measure: null,
      measuring: false,
      section: { ...get().section, on: false, custom: null },
      sectionExact: null,
      hidden: new Set(),
      transparent: new Set(),
      explode: 0,
      explodeAxis: "z",
      explodeView: null,
      explodeViews: [],
      explodeData: null,
      sheet: null,
      shot: null,
      sketch: null,
    });
  },

  async run(cmd, label) {
    const s = get().session;
    if (!s) return null;
    set({ busy: label || "Working…" });
    try {
      const r = await api.command(s.sessionId, cmd);
      const results = Array.isArray(r.result) ? r.result : [r.result];
      const err = results.map((x: any) => x && x.error).find(Boolean);
      explodeCache.clear();
      set({ state: r.state, explodeViews: parseExplodeViews(r.state?.explodeViews), sel: [], measure: null, sectionExact: null });
      const mesh = await api.mesh(s.sessionId);
      set({ mesh, meshKeepView: true });
      if (err) get().say(String(err), true);
      return r.result;
    } catch (e: any) {
      get().say(e.message || "The command failed", true);
      return null;
    } finally {
      set({ busy: null });
    }
  },

  async reloadMesh(keepView = true) {
    const s = get().session;
    if (!s) return;
    explodeCache.clear();
    const [state, mesh] = await Promise.all([api.state(s.sessionId), api.mesh(s.sessionId)]);
    set({ state, explodeViews: parseExplodeViews(state?.explodeViews), mesh, meshKeepView: keepView });
  },

  pick(p, additive) {
    const { sel, multi } = get();
    let next: Pick[];
    const same = (a: Pick, b: Pick) => a.kind === b.kind && a.instKey === b.instKey && a.index === b.index;
    if (!p) next = multi || additive ? sel : [];
    else if (sel.some((x) => same(x, p))) next = sel.filter((x) => !same(x, p));
    else if (multi || additive) next = [...sel, p];
    else next = sel.length >= 2 ? [p] : [...sel, p];
    applySelection(next);
  },
  setInstSel(keys, selected) {
    const { sel, mesh } = get();
    if (!mesh || keys.length === 0) return;
    const keySet = new Set(keys);
    let next: Pick[];
    if (!selected) {
      next = sel.filter((x) => !keySet.has(x.instKey));
    } else {
      const existing = new Set(sel.map((x) => x.instKey));
      const bodies = new Map(mesh.bodies.map((b) => [b.uid, b]));
      const added: Pick[] = [];
      for (const inst of mesh.instances) {
        const k = instKey(inst);
        if (!keySet.has(k) || existing.has(k)) continue;
        existing.add(k);
        const body = bodies.get(inst.bodyUid);
        const name = body?.name || inst.bodyUid;
        added.push({
          kind: "body",
          bodyUid: inst.bodyUid,
          bodyName: name,
          occurrence: inst.occurrence,
          instKey: k,
          index: 0,
          name,
          info: {},
          point: [0, 0, 0],
        });
      }
      next = added.length ? [...sel, ...added] : sel;
    }
    applySelection(next);
  },
  clearSel() {
    measureSeq++;
    set({ sel: [], measure: null, measuring: false });
  },
  setMode: (mode) => set({ mode }),
  setMulti: (multi) => set({ multi }),
  setSection: (p) => set({ section: { ...get().section, ...p }, sectionExact: null }),
  setSectionExact: (sectionExact) => set({ sectionExact }),
  setExplode(explode, fit = false) {
    const { explodeView } = get();
    if (!explodeView) {
      set((st) => ({ explode, explodeFitSeq: fit ? st.explodeFitSeq + 1 : st.explodeFitSeq }));
      return;
    }
    set({ explode });
    if (explode <= 0) {
      explodePending = null;
      set((st) => ({ explodeData: null, explodeFitSeq: fit ? st.explodeFitSeq + 1 : st.explodeFitSeq }));
      return;
    }
    void fetchExplodePlacements(explodeView, explode, fit);
  },
  setExplodeAxis(explodeAxis, activate = false) {
    set((st) => {
      const switchingFromSaved = st.explodeView !== null;
      const nextExplode = activate && (st.explode === 0 || switchingFromSaved) ? 1 : st.explode;
      const shouldFit = activate && (st.explode === 0 || switchingFromSaved || st.explodeAxis !== explodeAxis);
      return {
        explodeAxis,
        explodeView: null,
        explodeData: null,
        explode: nextExplode,
        explodeFitSeq: shouldFit ? st.explodeFitSeq + 1 : st.explodeFitSeq,
      };
    });
  },
  async selectExplodeView(name) {
    if (!name) {
      explodePending = null;
      const wasExploded = get().explode > 0 || get().explodeView !== null;
      set((st) => ({
        explodeView: null,
        explode: 0,
        explodeData: null,
        explodeFitSeq: wasExploded ? st.explodeFitSeq + 1 : st.explodeFitSeq,
      }));
      return;
    }
    set({ explodeView: name, explode: 1 });
    await fetchExplodePlacements(name, 1, true);
  },
  toggleHidden(key) {
    const h = new Set(get().hidden);
    if (h.has(key)) h.delete(key);
    else h.add(key);
    set({ hidden: h });
  },
  setHiddenAll(keys, hide) {
    const h = new Set(get().hidden);
    for (const k of keys) (hide ? h.add(k) : h.delete(k));
    set({ hidden: h });
  },
  toggleTransparent(key) {
    const t = new Set(get().transparent);
    if (t.has(key)) t.delete(key);
    else t.add(key);
    set({ transparent: t });
  },
  setTransparentAll(keys, on) {
    const t = new Set(get().transparent);
    for (const k of keys) (on ? t.add(k) : t.delete(k));
    set({ transparent: t });
  },
  isolate(keys) {
    const mesh = get().mesh;
    if (!mesh || keys.length === 0) return;
    const keep = new Set(keys);
    const h = new Set<string>();
    for (const i of mesh.instances) {
      const k = instKey(i);
      if (!keep.has(k)) h.add(k);
    }
    set({ hidden: h });
  },
  setOrtho(ortho) {
    localStorage.setItem("mycad.ortho", ortho ? "1" : "0");
    set({ ortho });
  },
  setUnit(unit) {
    localStorage.setItem("mycad.unit", unit);
    set({ unit });
  },
  resetView() {
    measureSeq++;
    explodePending = null;
    set((st) => ({
      hidden: new Set(),
      transparent: new Set(asSaved),
      sel: [],
      measure: null,
      measuring: false,
      explode: 0,
      explodeView: null,
      explodeData: null,
      section: { ...st.section, on: false, custom: null },
      sectionExact: null,
    }));
  },
  setDark(dark) {
    localStorage.setItem("mycad.theme", dark ? "dark" : "light");
    set({ dark });
  },
  setSketch: (sketch) => set({ sketch }),
}));

export const fmt = (v: any, digits = 3): string => {
  if (typeof v !== "number" || !isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a !== 0 && (a >= 1e7 || a < 1e-4)) return v.toExponential(3);
  return (Math.round(v * 10 ** digits) / 10 ** digits).toLocaleString("en-US", { maximumFractionDigits: digits });
};
export const deg = (rad: any) => (typeof rad === "number" ? fmt((rad * 180) / Math.PI, 2) + "°" : "–");

const MM_PER_IN = 25.4;
export const fmtLen = (mm: any, unit: UnitMode, digits?: number): string | null => {
  if (typeof mm !== "number" || !isFinite(mm)) return null;
  return unit === "in" ? `${fmt(mm / MM_PER_IN, digits ?? 4)} in` : `${fmt(mm, digits ?? 3)} mm`;
};
export const fmtArea = (mm2: any, unit: UnitMode, large = false): string | null => {
  if (typeof mm2 !== "number" || !isFinite(mm2)) return null;
  if (unit === "in") return `${fmt(mm2 / (MM_PER_IN * MM_PER_IN), large ? 3 : 4)} in²`;
  return large ? `${fmt(mm2 / 100, 2)} cm²` : `${fmt(mm2, 3)} mm²`;
};
export const fmtVol = (mm3: any, unit: UnitMode, large = false): string | null => {
  if (typeof mm3 !== "number" || !isFinite(mm3)) return null;
  if (unit === "in") return `${fmt(mm3 / (MM_PER_IN ** 3), large ? 3 : 4)} in³`;
  return large ? `${fmt(mm3 / 1000, 2)} cm³` : `${fmt(mm3, 3)} mm³`;
};
export const fmtMass = (kg: any, unit: UnitMode): string | null => {
  if (typeof kg !== "number" || !isFinite(kg)) return null;
  if (unit === "in") {
    const lb = kg * 2.20462262;
    return lb >= 1 ? `${fmt(lb, 3)} lb` : `${fmt(lb * 16, 2)} oz`;
  }
  return kg >= 1 ? `${fmt(kg, 3)} kg` : `${fmt(kg * 1000, 1)} g`;
};
export const fmtVec = (v: any, unit: UnitMode): string => {
  if (!Array.isArray(v)) return "–";
  const k = unit === "in" ? 1 / MM_PER_IN : 1;
  const d = unit === "in" ? 4 : 3;
  return v.map((x) => fmt(typeof x === "number" ? x * k : x, d)).join(", ");
};

// View only unless the server says otherwise, and read the MitCad codebase version it was built from.
onAuthExpired(() => useStore.setState({ authExpired: true }));
api
  .health()
  .then((h) =>
    useStore.setState({
      readOnly: h.readOnly !== false,
      buildInfo: h.mitcadVersion
        ? {
            mitcadVersion: String(h.mitcadVersion),
            upstreamTag: String(h.upstreamTag || "v" + h.mitcadVersion),
            gitDescribe: String(h.gitDescribe || ""),
            gitCommit: String(h.gitCommit || ""),
            builtAt: String(h.builtAt || ""),
            kernelBuildId: String(h.kernelBuildId || ""),
          }
        : null,
    }),
  )
  .catch(() => {});

// A design the server let go of while idle is opened again quietly; the view and the selection stay.
let reopening: Promise<string | null> | null = null;
onSessionLost((oldId) => {
  const cur = useStore.getState().session;
  if (!cur || !cur.path) return Promise.resolve(null);
  if (cur.sessionId !== oldId) return Promise.resolve(cur.sessionId);
  if (!reopening) {
    useStore.setState({ busy: "Reopening " + cur.name + "…" });
    reopening = api
      .open(cur.path)
      .then((n) => {
        useStore.setState({ session: n, state: n.state });
        return n.sessionId;
      })
      .catch(() => null)
      .finally(() => {
        reopening = null;
        useStore.setState({ busy: null });
      });
  }
  return reopening;
});
