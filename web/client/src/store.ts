import { create } from "zustand";
import { api, onSessionLost, type DocState, type MeshPacket, type SessionInfo } from "./api";
import { colorsUndefined, type DisplayMode, type Pick, type PickKind, type SectionState, type SketchOverlay } from "./scene";

export const list = (x: any, key?: string): any[] =>
  Array.isArray(x) ? x : x && key && Array.isArray(x[key]) ? x[key] : [];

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
  hidden: Set<string>;
  dark: boolean;
  readOnly: boolean;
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
  openFile: (path: string) => Promise<void>;
  newDesign: () => Promise<void>;
  closeDoc: () => Promise<void>;
  run: (cmd: unknown, label?: string) => Promise<any | null>;
  reloadMesh: (keepView?: boolean) => Promise<void>;
  pick: (p: Pick | null, additive: boolean) => void;
  clearSel: () => void;
  setMode: (m: PickKind) => void;
  setMulti: (m: boolean) => void;
  setSection: (p: Partial<SectionState>) => void;
  setSectionExact: (r: any | null) => void;
  setExplode: (f: number) => void;
  toggleHidden: (key: string) => void;
  setHiddenAll: (keys: string[], hide: boolean) => void;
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
let toastTimer = 0;

export const useStore = create<S>((set, get) => ({
  session: null,
  state: null,
  mesh: null,
  meshKeepView: false,
  busy: null,
  toast: null,
  sel: [],
  mode: "face",
  multi: false,
  measure: null,
  measuring: false,
  section: { on: false, axis: "x", t: 0.5, flip: false, cap: true },
  sectionExact: null,
  explode: 0,
  hidden: new Set(),
  readOnly: true,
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

  async openFile(path) {
    const name = path.split("/").pop() || path;
    set({ busy: "Opening " + name + "…" });
    try {
      const old = get().session;
      const s = await api.open(path);
      set({ busy: "Loading geometry…" });
      const mesh = await api.mesh(s.sessionId);
      if (old) api.close(old.sessionId).catch(() => {});
      const recent = [{ path, name }, ...get().recent.filter((r) => r.path !== path)].slice(0, 12);
      localStorage.setItem("mycad.recent", JSON.stringify(recent));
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
        explode: 0,
        sketch: null,
        recent,
        section: { ...get().section, on: false },
      });
    } catch (e: any) {
      get().say(e.message || "Could not open the file", true);
    } finally {
      set({ busy: null });
    }
  },

  async newDesign() {
    set({ busy: "Creating design…" });
    try {
      const old = get().session;
      const s = await api.create("Untitled.mitcad");
      const mesh = await api.mesh(s.sessionId);
      if (old) api.close(old.sessionId).catch(() => {});
      set({ session: s, state: s.state, mesh, meshKeepView: false, sel: [], measure: null, hidden: new Set(), sketch: null });
    } catch (e: any) {
      get().say(e.message, true);
    } finally {
      set({ busy: null });
    }
  },

  async closeDoc() {
    const s = get().session;
    if (s) api.close(s.sessionId).catch(() => {});
    set({ session: null, state: null, mesh: null, sel: [], measure: null, sketch: null });
  },

  async run(cmd, label) {
    const s = get().session;
    if (!s) return null;
    set({ busy: label || "Working…" });
    try {
      const r = await api.command(s.sessionId, cmd);
      const results = Array.isArray(r.result) ? r.result : [r.result];
      const err = results.map((x: any) => x && x.error).find(Boolean);
      set({ state: r.state, sel: [], measure: null, sectionExact: null });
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
    const [state, mesh] = await Promise.all([api.state(s.sessionId), api.mesh(s.sessionId)]);
    set({ state, mesh, meshKeepView: keepView });
  },

  pick(p, additive) {
    const { sel, multi, session } = get();
    let next: Pick[];
    const same = (a: Pick, b: Pick) => a.kind === b.kind && a.instKey === b.instKey && a.index === b.index;
    if (!p) next = multi || additive ? sel : [];
    else if (sel.some((x) => same(x, p))) next = sel.filter((x) => !same(x, p));
    else if (multi || additive) next = [...sel, p];
    else next = sel.length >= 2 ? [p] : [...sel, p];
    set({ sel: next, measure: null });
    if (!session || next.length === 0 || next.length > 2) return;
    const seq = ++measureSeq;
    set({ measuring: true });
    const q: any = { a: selRef(next[0]) };
    if (next[1]) q.b = selRef(next[1]);
    api
      .measure(session.sessionId, q)
      .then((m) => seq === measureSeq && set({ measure: m, measuring: false }))
      .catch((e) => seq === measureSeq && set({ measure: { error: e.message }, measuring: false }));
  },
  clearSel: () => set({ sel: [], measure: null }),
  setMode: (mode) => set({ mode }),
  setMulti: (multi) => set({ multi }),
  setSection: (p) => set({ section: { ...get().section, ...p }, sectionExact: null }),
  setSectionExact: (sectionExact) => set({ sectionExact }),
  setExplode: (explode) => set({ explode }),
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

// View only unless the server says otherwise.
api.health().then((h) => useStore.setState({ readOnly: h.readOnly !== false })).catch(() => {});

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
