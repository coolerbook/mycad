// Markups: notes pinned to the model (a face, edge or point) or to a whole view, with an optional
// picture of the view with drawn arrows, circles and strokes. Each one is a thread: replies, a status
// (open, addressed, resolved) and a product-development role that owns it (PRD, ID, ME, EE, SW, SCM),
// so it can be passed along the review flow. Stored by the server beside, never inside, the design.
// A markup can be sent to a design review hub, where the project's people answer it; their replies and
// resolves come back here. Comments MitCad itself keeps inside a .mitcad file are shown too, read only.
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { getScene } from "./App";
import { Icon } from "./icons";
import { useStore } from "./store";
import { api } from "./api";
import type { Pick } from "./scene";

export const ROLES: { id: string; label: string }[] = [
  { id: "PRD", label: "PRD (product)" },
  { id: "ID", label: "ID (industrial design)" },
  { id: "ME", label: "ME (mechanical)" },
  { id: "EE", label: "EE (electrical)" },
  { id: "SW", label: "SW (software)" },
  { id: "SCM", label: "SCM (supply chain)" },
];
const STATUS: Record<string, string> = { open: "Open", addressed: "Addressed", resolved: "Resolved" };

type Stroke = { tool: "pen" | "arrow" | "circle"; pts: [number, number][] }; // 0..1 of the view
export interface Markup {
  id: string;
  n: number;
  file: string;
  created: number;
  updated: number;
  author: string;
  text: string;
  role: string;
  status: "open" | "addressed" | "resolved";
  target: any;
  view: any;
  strokes: Stroke[];
  hasSnapshot: boolean;
  older?: boolean;
  version?: string; // CAD version its design file stands for ("V19"), "" when the path has none
  checkedIn?: string; // newest version it was found to be still open in
  stamp?: { mtimeMs?: number };
  replies: { author: string; text: string; created: number; hubId?: number; files?: number }[];
  native?: { id: string; created: string }; // carries this comment of the design file to the reviewers
  hub?: { project: string; space: string; version: number | string; comment: number; url: string; status: string };
  log: { at: number; by: string; what: string }[];
}

/** a comment MitCad keeps in the design file itself (its Comments panel) */
interface FileComment {
  id: string;
  text: string;
  author: string;
  status: "open" | "addressed" | "resolved";
  label?: string;
  place?: [number, number, number] | null;
  orphaned?: boolean;
  target: any;
  resolution?: string | null;
  created?: string;
  attachments?: { id: string }[];
  replies: { author: string; text: string; created?: string; attachments?: { id: string }[] }[];
}
interface HubTargets {
  setup: boolean;
  project?: string | null;
  spaces: { id: string; name: string; version: number | "draft" | null; restricted: boolean }[];
  roles?: Record<string, string>;
}

const API = "api/v1/";
async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const r = await fetch(API + path, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  let d: any;
  try {
    d = JSON.parse(t);
  } catch {
    throw new Error(r.ok ? "Sign-in expired, reload the page" : t.slice(0, 200));
  }
  if (!r.ok) throw new Error(d?.error || r.statusText);
  return d as T;
}

interface Draft {
  target: any | null;
  view: any;
  strokes: Stroke[];
  drawing: boolean;
  tool: Stroke["tool"];
  text: string;
  role: string;
}

interface MS {
  file: string | null;
  me: string;
  list: Markup[];
  version: string; // of the open design
  earlier: Markup[]; // not yet resolved on earlier versions of the open design
  everywhere: Markup[] | null; // all designs (inbox), loaded on demand
  active: string | null;
  showPins: boolean;
  placing: boolean;
  draft: Draft | null;
  busy: boolean;
  native: FileComment[]; // in the design file, read only
  nativeActive: string | null;
  loadNative: (sessionId: string | null) => Promise<void>;
  send: (id: string, space: string, version: number | string) => Promise<boolean>;
  sync: (ids?: string[]) => Promise<void>;
  /** the reviewer layer's entry for a comment of the design file, made on first use */
  adopt: (c: FileComment, role: string) => Promise<Markup | null>;
  load: (file: string | null) => Promise<void>;
  loadAll: () => Promise<void>;
  startNew: () => void;
  cancel: () => void;
  placeAt: (p: Pick | null) => void;
  save: () => Promise<void>;
  select: (id: string | null, go?: boolean) => void;
  update: (id: string, body: any) => Promise<void>;
  reply: (id: string, text: string) => Promise<boolean>;
  remove: (id: string) => Promise<void>;
}

/** a markup as the server gave it back, put in place of the old one (the list fields the server adds are kept) */
const replaced = (s: MS, m: Markup): Partial<MS> => {
  const put = (l: Markup[]) => l.map((x) => (x.id === m.id ? { ...m, older: x.older, version: x.version } : x));
  return { list: put(s.list), earlier: put(s.earlier), everywhere: null };
};

const toast = (t: string, bad = false) => useStore.getState().say(t, bad);

export const useMarkups = create<MS>((set, get) => ({
  file: null,
  me: "",
  list: [],
  version: "",
  earlier: [],
  everywhere: null,
  active: null,
  showPins: true,
  placing: false,
  draft: null,
  busy: false,
  native: [],
  nativeActive: null,
  async loadNative(sessionId) {
    set({ native: [] });
    if (!sessionId) return set({ nativeActive: null });
    try {
      const d = await api.query(sessionId, { query: "comments" });
      const list = Array.isArray(d) ? d : d?.comments;
      const now = useStore.getState().session;
      if (now?.sessionId === sessionId && Array.isArray(list)) set({ native: list });
    } catch {
      /* a format without comments */
    }
  },
  async adopt(c, role) {
    const { file } = get();
    if (!file) return null;
    try {
      const v = getScene()?.viewSnapshot();
      const m = await call<Markup>("markups", "POST", {
        file,
        text: c.text,
        role,
        native: { id: c.id, created: c.created ?? "" },
        target: c.label ? { bodyName: c.label } : null,
        view: v ? { p: v.p, t: v.t, u: v.u, ortho: v.ortho, h: v.h, z: v.z } : null,
        snapshot: await fileCommentPicture(c),
      });
      set({ list: [...get().list.filter((x) => x.id !== m.id), { ...m, version: get().version }], everywhere: null });
      return m;
    } catch (e: any) {
      toast(e.message, true);
      return null;
    }
  },
  async send(id, space, version) {
    try {
      // a comment of the design file may have changed since it was passed on: the reviewers get it as it is now
      const mine = [...get().list, ...get().earlier].find((x) => x.id === id);
      const c = mine && get().native.find((x) => isFor(mine, x));
      if (c) await call(`markups/${id}`, "POST", { text: c.text, snapshot: await fileCommentPicture(c) });
      const m = await call<Markup>(`markups/${id}/send`, "POST", { space, version });
      set(replaced(get(), m));
      toast(`Sent to the review hub as C-${m.hub?.comment}`);
      return true;
    } catch (e: any) {
      toast(e.message, true);
      return false;
    }
  },
  async sync(ids) {
    const todo = [...get().list, ...get().earlier].filter((m) => m.hub && (!ids || ids.includes(m.id)));
    let why = "";
    for (const m of todo) {
      try {
        const got = await call<Markup>(`markups/${m.id}/sync`, "POST", {});
        set(replaced(get(), got));
      } catch (e: any) {
        why = e.message;
      }
    }
    if (why) toast(why, true);
  },
  async load(file) {
    set({ file, nativeActive: file === get().file ? get().nativeActive : null, list: file === get().file ? get().list : [], earlier: file === get().file ? get().earlier : [], active: file === get().file ? get().active : null });
    if (!file) return;
    try {
      const d = await call<{ me: string; version: string; markups: Markup[]; earlier: Markup[] }>("markups?file=" + encodeURIComponent(file));
      if (get().file !== file) return;
      const fresh = !get().earlier.length;
      set({ me: d.me, list: d.markups, version: d.version, earlier: d.earlier });
      if (fresh && d.earlier.length) toast(`${d.earlier.length} markup${d.earlier.length > 1 ? "s" : ""} still open from earlier versions`);
      const url = new URL(window.location.href); // ?markup=<id>: the link a hub comment carries
      const want = url.searchParams.get("markup");
      if (want) {
        url.searchParams.delete("markup");
        window.history.replaceState(null, "", url.pathname + url.search + url.hash);
        if (d.markups.some((m) => m.id === want)) {
          set({ active: want });
          const m = d.markups.find((x) => x.id === want)!;
          if (m.native) set({ nativeActive: m.native.id });
          window.dispatchEvent(new Event("mycad-show-markup"));
        } else toast("That markup is no longer there", true);
      }
      void get().sync();
    } catch (e: any) {
      toast("Markups: " + e.message, true);
    }
  },
  async loadAll() {
    try {
      const d = await call<{ me: string; markups: Markup[] }>("markups");
      set({ me: d.me, everywhere: d.markups });
    } catch (e: any) {
      toast("Markups: " + e.message, true);
    }
  },
  startNew() {
    const sc = getScene();
    if (!sc || !get().file) return;
    set({ placing: true, draft: null, active: null });
    sc.pickOverride = (p) => get().placeAt(p);
  },
  cancel() {
    const sc = getScene();
    if (sc) sc.pickOverride = null;
    set({ placing: false, draft: null });
  },
  placeAt(p) {
    const sc = getScene();
    if (!sc) return;
    sc.pickOverride = null;
    const target = p
      ? {
          kind: p.kind,
          instKey: p.instKey,
          body: p.bodyUid,
          bodyName: p.bodyName,
          occurrence: p.occurrence,
          name: p.name,
          index: p.index,
          world: p.point,
          local: sc.instToLocal(p.instKey, p.point) ?? p.point,
        }
      : null;
    set({
      placing: false,
      draft: { target, view: sc.viewSnapshot(), strokes: [], drawing: false, tool: "arrow", text: "", role: "" },
    });
  },
  async save() {
    const { draft, file } = get();
    const sc = getScene();
    if (!draft || !file || !sc) return;
    if (!draft.text.trim() && !draft.strokes.length) return toast("Write a note or draw on the view first", true);
    set({ busy: true });
    try {
      const view = sc.viewSnapshot(); // the view as it is now: the drawing was made on it
      const snapshot = await composite(sc.snapshotPNG(), draft.strokes, draft.target ? sc.toScreen(draft.target.world) : null, sc.viewSize());
      const m = await call<Markup>("markups", "POST", {
        file,
        text: draft.text.trim(),
        role: draft.role,
        target: draft.target,
        view: { p: view.p, t: view.t, u: view.u, ortho: view.ortho, h: view.h, z: view.z },
        strokes: draft.strokes,
        snapshot,
      });
      set({ list: [...get().list, { ...m, version: get().version }], draft: null, active: m.id, everywhere: null });
      toast(`Markup ${m.n} saved` + (m.role ? `, passed to ${m.role}` : ""));
    } catch (e: any) {
      toast("Could not save: " + e.message, true);
    } finally {
      set({ busy: false });
    }
  },
  select(id, go = true) {
    set({ active: id });
    const m = [...get().list, ...get().earlier].find((x) => x.id === id);
    const sc = getScene();
    if (go && m?.view && sc) sc.restoreView(m.view);
  },
  async update(id, body) {
    try {
      const m = await call<Markup>("markups/" + id, "POST", body);
      set(replaced(get(), m));
    } catch (e: any) {
      toast(e.message, true);
    }
  },
  async reply(id, text) {
    try {
      const m = await call<Markup>(`markups/${id}/reply`, "POST", { text });
      set(replaced(get(), m));
      return true;
    } catch (e: any) {
      toast(e.message, true);
      return false;
    }
  },
  async remove(id) {
    try {
      await call("markups/" + id, "DELETE");
      set({ list: get().list.filter((x) => x.id !== id), earlier: get().earlier.filter((x) => x.id !== id), active: null, everywhere: null });
    } catch (e: any) {
      toast(e.message, true);
    }
  },
}));

const isFor = (m: Markup, c: FileComment) => m.native?.id === c.id && m.native.created === (c.created ?? "");
const nativeOf = (m: Markup, native: FileComment[]) => native.find((c) => isFor(m, c));

/** open a markup, or the comment of the design file it belongs to */
function show(m: Markup, go: boolean) {
  const c = nativeOf(m, useMarkups.getState().native);
  if (!c) return useMarkups.getState().select(m.id, go);
  useMarkups.setState({ nativeActive: c.id, active: null });
  const w = go ? fileCommentPlace(c) : null;
  if (w) getScene()?.centerOn(w);
}

/** what the reviewers see of a comment of the design file: its own pictures (MitCad's drawn captures), else the view with its pin */
async function fileCommentPicture(c: FileComment): Promise<string | undefined> {
  const sid = useStore.getState().session?.sessionId;
  if (sid && c.attachments?.length) {
    const imgs = await Promise.all(
      c.attachments.map(async (a) => {
        const d = await api.query(sid, { query: "comment_attachment", comment: c.id, id: a.id });
        const img = new Image();
        img.src = `data:${d.media_type};base64,${d.data}`;
        await img.decode();
        return img;
      }),
    );
    const w = Math.max(...imgs.map((i) => i.width));
    const h = imgs.reduce((t, i) => t + i.height, 0) + 8 * (imgs.length - 1);
    const k = Math.min(1, 1600 / w, 4000 / h);
    const cv = document.createElement("canvas");
    cv.width = Math.round(w * k);
    cv.height = Math.round(h * k);
    const g = cv.getContext("2d")!;
    g.scale(k, k);
    let y = 0;
    for (const i of imgs) {
      g.drawImage(i, 0, y);
      y += i.height + 8;
    }
    return cv.toDataURL("image/png");
  }
  const sc = getScene();
  if (!sc) return undefined;
  const at = fileCommentPlace(c);
  return composite(sc.snapshotPNG(), [], at ? sc.toScreen(at) : null, sc.viewSize());
}

// The saved picture: the view, the strokes in red and the pin.
async function composite(png: string, strokes: Stroke[], pin: { x: number; y: number } | null, size: [number, number]) {
  const img = new Image();
  img.src = png;
  await img.decode();
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const g = c.getContext("2d")!;
  g.drawImage(img, 0, 0);
  const k = img.width / Math.max(1, size[0]);
  drawStrokes(g, strokes, c.width, c.height, Math.max(2, 3 * k));
  if (pin) {
    g.fillStyle = "#e11d48";
    g.strokeStyle = "#fff";
    g.lineWidth = 2 * k;
    g.beginPath();
    g.arc(pin.x * k, pin.y * k, 8 * k, 0, Math.PI * 2);
    g.fill();
    g.stroke();
  }
  return c.toDataURL("image/png");
}

function drawStrokes(g: CanvasRenderingContext2D, strokes: Stroke[], w: number, h: number, lw: number) {
  g.strokeStyle = "#e11d48";
  g.lineWidth = lw;
  g.lineCap = "round";
  g.lineJoin = "round";
  for (const s of strokes) {
    const pts = s.pts.map(([x, y]) => [x * w, y * h] as [number, number]);
    if (pts.length < 2) continue;
    g.beginPath();
    if (s.tool === "pen") {
      g.moveTo(...pts[0]);
      for (const p of pts.slice(1)) g.lineTo(...p);
    } else if (s.tool === "arrow") {
      const [a, b] = [pts[0], pts[pts.length - 1]];
      g.moveTo(...a);
      g.lineTo(...b);
      const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      const hl = lw * 5;
      g.moveTo(...b);
      g.lineTo(b[0] - hl * Math.cos(ang - 0.45), b[1] - hl * Math.sin(ang - 0.45));
      g.moveTo(...b);
      g.lineTo(b[0] - hl * Math.cos(ang + 0.45), b[1] - hl * Math.sin(ang + 0.45));
    } else {
      const [a, b] = [pts[0], pts[pts.length - 1]];
      g.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.abs(b[0] - a[0]) / 2 + 1, Math.abs(b[1] - a[1]) / 2 + 1, 0, 0, Math.PI * 2);
    }
    g.stroke();
  }
}

/** keeps the markup list in step with the open design */
export function useMarkupSync() {
  const path = useStore((s) => s.session?.path ?? null);
  const sid = useStore((s) => s.session?.sessionId ?? null);
  useEffect(() => void useMarkups.getState().loadNative(sid), [sid]);
  useEffect(() => {
    useMarkups.getState().cancel();
    void useMarkups.getState().load(path);
  }, [path]);
}

/** where a comment of the design file is drawn now; null when its part is hidden or it has no place */
function fileCommentPlace(c: FileComment): number[] | null {
  const sc = getScene();
  if (!sc || !c.place) return null;
  if (!c.target?.body || c.orphaned) return c.place;
  const occ = c.target.occurrence;
  const key = sc.instanceKeys().find((k) => k.endsWith("|" + c.target.body) && (!occ || k.startsWith((Array.isArray(occ) ? occ.join("/") : occ) + "|")));
  if (!key) return c.place;
  return sc.instVisible(key) ? sc.designToWorld(key, c.place) : null;
}

// Numbered pins over the 3D view, and the drawing layer while a new markup is drawn.
export function MarkupOverlay() {
  const { list, earlier, showPins, active, draft, placing, native, nativeActive } = useMarkups();
  const fileRefs = useRef(new Map<string, HTMLButtonElement>());
  const own = showPins ? native.filter((c) => c.place && (c.status !== "resolved" || c.id === nativeActive)) : [];
  const mesh = useStore((s) => s.mesh);
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const draftRef = useRef<HTMLDivElement>(null);
  const shown = showPins ? [...list, ...earlier].filter((m) => m.target?.world && (m.status !== "resolved" || m.id === active)) : [];
  useEffect(() => {
    const sc = getScene();
    if (!sc) return;
    const place = () => {
      for (const m of shown) {
        const el = refs.current.get(m.id);
        if (!el) continue;
        const t = m.target;
        // another version of the design names its parts anew: the pin stays at the place it was put
        const w = m.file !== useMarkups.getState().file ? t.world : (t.instKey && sc.instVisible(t.instKey) && sc.instToWorld(t.instKey, t.local)) || (t.instKey && !sc.instVisible(t.instKey) ? null : t.world);
        const p = w ? sc.toScreen(w) : null;
        if (!p) {
          el.style.display = "none";
          continue;
        }
        el.style.display = "";
        el.style.transform = `translate(${p.x}px, ${p.y}px)`;
        el.classList.toggle("behind", sc.occluded(w!));
      }
      for (const c of own) {
        const el = fileRefs.current.get(c.id);
        if (!el) continue;
        const w = fileCommentPlace(c);
        const p = w ? sc.toScreen(w) : null;
        el.style.display = p ? "" : "none";
        if (!p) continue;
        el.style.transform = `translate(${p.x}px, ${p.y}px)`;
        el.classList.toggle("behind", sc.occluded(w!));
      }
      const d = useMarkups.getState().draft;
      if (draftRef.current) {
        const p = d?.target ? sc.toScreen(sc.instToWorld(d.target.instKey, d.target.local) ?? d.target.world) : null;
        draftRef.current.style.display = p ? "" : "none";
        if (p) draftRef.current.style.transform = `translate(${p.x}px, ${p.y}px)`;
      }
    };
    sc.afterRender.add(place);
    sc.invalidate();
    return () => void sc.afterRender.delete(place);
  }, [shown.map((m) => m.id + m.status).join(), own.map((c) => c.id + c.status).join(), mesh, draft?.target]);
  return (
    <>
      {shown.map((m) => (
        <button
          key={m.id}
          ref={(el) => void (el ? refs.current.set(m.id, el) : refs.current.delete(m.id))}
          className={"mk-pin s-" + m.status + (earlier.includes(m) ? " earlier" : "") + (m.id === active ? " on" : "")}
          title={`${m.version ? m.version + ", " : ""}${m.n}. ${m.text.slice(0, 80)}${m.role ? " (" + m.role + ")" : ""}`}
          onClick={() => {
            useMarkups.getState().select(m.id, false);
            window.dispatchEvent(new Event("mycad-show-markup"));
          }}
        >
          {m.n}
        </button>
      ))}
      {own.map((c) => (
        <button
          key={c.id}
          ref={(el) => void (el ? fileRefs.current.set(c.id, el) : fileRefs.current.delete(c.id))}
          className={"mk-pin infile s-" + c.status + (c.id === nativeActive ? " on" : "")}
          title={`${c.id} in the design file: ${c.text.slice(0, 80)}`}
          onClick={() => {
            useMarkups.setState({ nativeActive: c.id });
            window.dispatchEvent(new Event("mycad-show-markup"));
          }}
        >
          {c.id}
        </button>
      ))}
      {draft?.target && (
        <div ref={draftRef} className="mk-pin draft">
          +
        </div>
      )}
      {placing && (
        <div className="mk-hint">
          Click the part to pin the note, or
          <button onClick={() => useMarkups.getState().placeAt(null)}>mark up the whole view</button>
          <button className="ghost" onClick={() => useMarkups.getState().cancel()}>
            Cancel
          </button>
        </div>
      )}
      {draft?.drawing && <DrawLayer />}
    </>
  );
}

function DrawLayer() {
  const draft = useMarkups((s) => s.draft)!;
  const cv = useRef<HTMLCanvasElement>(null);
  const cur = useRef<Stroke | null>(null);
  const redraw = () => {
    const c = cv.current;
    if (!c) return;
    c.width = c.clientWidth * devicePixelRatio;
    c.height = c.clientHeight * devicePixelRatio;
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, c.width, c.height);
    const all = [...useMarkups.getState().draft!.strokes, ...(cur.current ? [cur.current] : [])];
    drawStrokes(g, all, c.width, c.height, 3 * devicePixelRatio);
  };
  useEffect(redraw, [draft.strokes]);
  const at = (e: React.PointerEvent): [number, number] => {
    const r = cv.current!.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
  };
  return (
    <canvas
      ref={cv}
      className="mk-draw"
      onPointerDown={(e) => {
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        cur.current = { tool: draft.tool, pts: [at(e)] };
      }}
      onPointerMove={(e) => {
        if (!cur.current) return;
        const p = at(e);
        if (cur.current.tool === "pen") cur.current.pts.push(p);
        else cur.current.pts = [cur.current.pts[0], p];
        redraw();
      }}
      onPointerUp={() => {
        const s = cur.current;
        cur.current = null;
        if (!s || s.pts.length < 2) return redraw();
        const d = useMarkups.getState().draft!;
        useMarkups.setState({ draft: { ...d, strokes: [...d.strokes, { ...s, pts: s.pts.map(([x, y]) => [+x.toFixed(4), +y.toFixed(4)]) }] } });
      }}
    />
  );
}

const when = (ms: number) => {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" });
};

function RoleSelect({ value, onChange, none = "Nobody yet" }: { value: string; onChange: (v: string) => void; none?: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{none}</option>
      {ROLES.map((r) => (
        <option key={r.id} value={r.id}>
          {r.label}
        </option>
      ))}
    </select>
  );
}

function DraftForm() {
  const d = useMarkups((s) => s.draft)!;
  const busy = useMarkups((s) => s.busy);
  const set = (p: Partial<Draft>) => useMarkups.setState({ draft: { ...d, ...p } });
  return (
    <div className="mk-draft">
      <div className="mk-sub">
        New markup {d.target ? `on ${d.target.bodyName || "the part"}` : "on the whole view"}
      </div>
      <textarea rows={4} autoFocus placeholder="What should change, or what is the question?" value={d.text} onChange={(e) => set({ text: e.target.value })} />
      <label className="row">
        <span className="mk-lbl">Pass to</span>
        <RoleSelect value={d.role} onChange={(role) => set({ role })} />
      </label>
      <div className="row">
        <button className={d.drawing ? "on" : ""} onClick={() => set({ drawing: !d.drawing })} title="Draw on the view (the camera holds still while drawing)">
          <Icon n="region" size={15} />
          {d.drawing ? "Drawing on" : "Draw on view"}
        </button>
        {d.drawing && (
          <span className="seg">
            {(["arrow", "circle", "pen"] as const).map((t) => (
              <button key={t} className={d.tool === t ? "on" : ""} onClick={() => set({ tool: t })}>
                {t === "arrow" ? "Arrow" : t === "circle" ? "Circle" : "Pen"}
              </button>
            ))}
          </span>
        )}
        {d.strokes.length > 0 && (
          <button className="ghost" onClick={() => set({ strokes: d.strokes.slice(0, -1) })} title="Take back the last stroke">
            <Icon n="undo" size={15} />
          </button>
        )}
      </div>
      <div className="row">
        <button className="primary" disabled={busy} onClick={() => void useMarkups.getState().save()}>
          {busy ? "Saving" : "Save markup"}
        </button>
        <button className="ghost" onClick={() => useMarkups.getState().cancel()}>
          Cancel
        </button>
      </div>
    </div>
  );
}

const SPACE_ROLE = (t: HubTargets, role: string) => t.spaces.find((s) => s.id === t.roles?.[role] && s.version)?.id ?? "";

// Sending a markup to the review hub: which space, who will see it, then the press that posts it.
function SendToHub({ m }: { m: Markup }) {
  const st = useMarkups();
  const [t, setT] = useState<HubTargets | null>(null);
  const [space, setSpace] = useState("");
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<"" | "loading" | "sending">("");
  const start = async () => {
    setOpen(true);
    setState("loading");
    try {
      const d = await call<HubTargets>("hub/targets?file=" + encodeURIComponent(m.file));
      setT(d);
      setSpace(SPACE_ROLE(d, m.role));
    } catch (e: any) {
      toast(e.message, true);
      setOpen(false);
    }
    setState("");
  };
  if (!open)
    return (
      <div className="row">
        <button onClick={() => void start()}>
          <Icon n="upload" size={15} />
          Send to review hub
        </button>
      </div>
    );
  if (state === "loading" || !t) return <p className="dim">Asking the review hub</p>;
  if (!t.setup) return <p className="dim">The review hub is not connected to MCView yet.</p>;
  if (!t.project) return <p className="dim">This design is not in a project on the review hub.</p>;
  const s = t.spaces.find((x) => x.id === space);
  return (
    <div className="mk-send">
      <label className="row">
        <span className="mk-lbl">{t.project}</span>
        <select value={space} onChange={(e) => setSpace(e.target.value)}>
          <option value="">Choose a space</option>
          {t.spaces.map((x) => (
            <option key={x.id} value={x.id} disabled={!x.version}>
              {x.name}
              {x.version === "draft" ? " (draft)" : x.version ? ` (version ${x.version})` : " (nothing published yet)"}
            </option>
          ))}
        </select>
      </label>
      {s && (
        <div className="dim">
          {s.version === "draft" ? "Only this space's contributors will see it, on the draft." : `Everyone who can open ${s.name} will see the note${m.hasSnapshot ? " and the picture" : ""}, on version ${s.version}.`}
          {m.replies.length > 0 && " Replies written here so far are not sent."}
          {m.native && " Replies inside MitCad are not sent."}
        </div>
      )}
      <div className="row">
        <button
          className="primary"
          disabled={!s || state === "sending"}
          onClick={async () => {
            setState("sending");
            await st.send(m.id, s!.id, s!.version!);
            setState("");
          }}
        >
          {state === "sending" ? "Sending" : "Send"}
        </button>
        <button className="ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// Comments kept in the .mitcad file by MitCad itself.
function FileComments({ all, role }: { all: boolean; role: string }) {
  const { native, nativeActive, list, earlier, adopt } = useMarkups();
  const [busy, setBusy] = useState(false);
  const layer = (c: FileComment) => list.find((m) => isFor(m, c)) ?? earlier.find((m) => isFor(m, c)); // a comment copied into a newer version keeps its reviewers
  const items = native
    .filter((c) => all || c.status !== "resolved" || c.id === nativeActive || layer(c)?.status === "open")
    .filter((c) => !role || layer(c)?.role === role);
  if (!items.length) return null;
  return (
    <>
      <div className="mk-sub mk-file-head" title="Written in MitCad and saved in the design file. Their text is changed in MitCad; owners and reviewers' answers are kept here.">
        MitCad comments (in the design file)
      </div>
      {items.map((c) => {
        const on = c.id === nativeActive;
        const m = layer(c);
        return (
          <div key={c.id} className={"mk-card s-" + c.status + (on ? " on" : "")}>
            <div
              className="mk-head"
              onClick={() => {
                useMarkups.setState({ nativeActive: on ? null : c.id });
                const w = on ? null : fileCommentPlace(c);
                if (w) getScene()?.centerOn(w);
              }}
            >
              <span className={"mk-num infile s-" + c.status}>{c.id}</span>
              <div className="mk-body">
                <div className="mk-text">{c.text}</div>
                <div className="dim mk-meta">
                  {c.author === "user" ? "MitCad user" : c.author}
                  {c.created && " · " + when(Date.parse(c.created))}
                  {c.label && " · " + c.label}
                  {c.orphaned && <span className="mk-st">Target gone</span>}
                  {c.status !== "open" && <span className="mk-st">{STATUS[c.status]} in MitCad</span>}
                  {m?.role && <span className="mk-role">{m.role}</span>}
                  {m?.hub && <span className="mk-st">Reviewers: {STATUS[m.status]}</span>}
                </div>
              </div>
            </div>
            {on && (
              <div className="mk-thread">
                <FileImages c={c.id} list={c.attachments} />
                {c.replies.map((r, i) => (
                  <div key={i} className="mk-reply">
                    <b>{r.author === "user" ? "MitCad user" : r.author}</b> <span className="dim">{r.created && when(Date.parse(r.created))}</span>
                    <div>{r.text}</div>
                    <FileImages c={c.id} list={r.attachments} />
                  </div>
                ))}
                {c.resolution && <div className="mk-reply">Done: {c.resolution}</div>}
                <div className="mk-sub mk-file-head">Reviewers</div>
                {m ? (
                  <Thread m={m} />
                ) : (
                  <div className="row">
                    <button
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        await adopt(c, "");
                        setBusy(false);
                      }}
                    >
                      <Icon n="plus" size={15} />
                      Pass to someone or send for review
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

function FileImages({ c, list }: { c: string; list?: { id: string }[] }) {
  const sid = useStore((s) => s.session?.sessionId);
  const [src, setSrc] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    if (sid && list?.length)
      Promise.all(list.map((a) => api.query(sid, { query: "comment_attachment", comment: c, id: a.id })))
        .then((d) => live && setSrc(d.map((x: any) => `data:${x.media_type};base64,${x.data}`)))
        .catch((e) => toast("Picture: " + e.message, true));
    return () => void (live = false);
  }, [sid, c]);
  return (
    <>
      {src.map((x, i) => (
        <img key={i} className="mk-shot" src={x} alt={`Picture ${i + 1} of ${c}`} />
      ))}
    </>
  );
}

function Thread({ m }: { m: Markup }) {
  const st = useMarkups();
  const [reply, setReply] = useState("");
  const [showLog, setShowLog] = useState(false);
  const earlier = m.status !== "resolved" && st.earlier.some((x) => x.id === m.id) && m.version !== st.version;
  return (
    <div className="mk-thread">
      {m.hasSnapshot && !m.native && (
        <a href={`${API}markups/${m.id}/snapshot`} target="_blank" rel="noreferrer">
          <img className="mk-shot" src={`${API}markups/${m.id}/snapshot`} alt={`Markup ${m.n}`} />
        </a>
      )}
      {m.older && (
        <div className="mk-older">
          Made on the file as saved {m.stamp?.mtimeMs ? new Date(m.stamp.mtimeMs).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "earlier"}. It has changed since.
        </div>
      )}
      {earlier && (
        <div className="mk-older">
          Made on {m.version}. Is it done in {st.version}?
          <div className="row">
            <button onClick={() => void st.update(m.id, { status: "resolved", seenIn: st.file })}>Done in {st.version}</button>
            <button disabled={m.checkedIn === st.version} onClick={() => void st.update(m.id, { stillOpenIn: st.file })}>
              {m.checkedIn === st.version ? `Still open in ${st.version}` : "Still open"}
            </button>
          </div>
        </div>
      )}
      <div className="row">
        <span className="mk-lbl">Owner</span>
        <RoleSelect value={m.role} onChange={(role) => void st.update(m.id, { role })} />
      </div>
      <div className="row mk-status">
        {Object.entries(STATUS).map(([k, v]) => (
          <button key={k} className={m.status === k ? "on" : ""} onClick={() => void st.update(m.id, { status: k, seenIn: st.file })}>
            {v}
          </button>
        ))}
      </div>
      {m.hub ? (
        <div className="row mk-hub">
          <a href={m.hub.url} target="_blank" rel="noreferrer">
            {m.hub.project} {m.hub.space.toUpperCase()} {m.hub.version === "draft" ? "draft" : "V" + m.hub.version}, C-{m.hub.comment}
          </a>
          <span className="grow" />
          <button className="ghost" onClick={() => void st.sync([m.id])} title="Fetch replies and resolves from the review hub">
            <Icon n="redo" size={15} />
            Refresh
          </button>
        </div>
      ) : (
        <SendToHub m={m} />
      )}
      {m.replies.map((r, i) => (
        <div key={i} className="mk-reply">
          <b>{r.author}</b> <span className="dim">{when(r.created)}</span>
          <div>{r.text}</div>
          {!!r.files && <div className="dim">{r.files} file{r.files > 1 ? "s" : ""} on the hub</div>}
        </div>
      ))}
      <textarea rows={2} placeholder={m.hub ? "Reply (the hub's reviewers see it)" : "Reply"} value={reply} onChange={(e) => setReply(e.target.value)} />
      <div className="row">
        <button
          className="primary"
          disabled={!reply.trim()}
          onClick={async () => {
            if (await st.reply(m.id, reply.trim())) setReply("");
          }}
        >
          {m.hub ? "Reply on the hub" : "Reply"}
        </button>
        {m.view && (
          <button onClick={() => st.select(m.id, true)} title="Turn the camera back to where the markup was made">
            <Icon n="camera" size={15} />
            Go to view
          </button>
        )}
        <span className="grow" />
        <button className="ghost" onClick={() => setShowLog(!showLog)}>
          History
        </button>
        <button
          className="ghost"
          title="Delete this markup"
          onClick={() => {
            const what = m.native ? `the reviewer notes on ${m.native.id}` : `markup ${m.n}`;
            if (confirm(`Delete ${what}? This cannot be undone.${m.hub ? " The comment on the review hub stays." : ""}${m.native ? " The comment in the design file stays." : ""}`)) void st.remove(m.id);
          }}
        >
          <Icon n="close" size={15} />
        </button>
      </div>
      {showLog && (
        <ul className="mk-log">
          {m.log.map((l, i) => (
            <li key={i}>
              {when(l.at)}: {l.by} {l.what}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function MarkupPanel() {
  const st = useMarkups();
  const session = useStore((s) => s.session);
  const [filter, setFilter] = useState<"open" | "all">("open");
  const [role, setRole] = useState("");
  const [scope, setScope] = useState<"design" | "all">("design");
  useEffect(() => {
    if (scope === "all" && !st.everywhere) void st.loadAll();
  }, [scope, st.everywhere]);
  const src = scope === "all" ? st.everywhere ?? [] : st.list;
  const items = src
    .filter((m) => scope === "all" || !nativeOf(m, st.native)) // shown with the comment it belongs to
    .filter((m) => (filter === "open" ? m.status !== "resolved" : true))
    .filter((m) => !role || m.role === role)
    .sort((a, b) => (scope === "all" ? b.updated - a.updated : a.n - b.n));
  const old = st.earlier
    .filter((m) => !nativeOf(m, st.native) && (filter === "all" || m.status !== "resolved" || m.id === st.active))
    .filter((m) => !role || m.role === role);
  const card = (m: Markup) => {
        const on = st.active === m.id && scope === "design";
        return (
          <div key={m.id} className={"mk-card s-" + m.status + (on ? " on" : "")}>
            <div
              className="mk-head"
              onClick={() => {
                if (scope === "all") {
                  if (m.file !== session?.path) void useStore.getState().openFile(m.file);
                  setScope("design");
                  setTimeout(() => show(m, true), 50);
                  return;
                }
                st.select(on ? null : m.id, !on);
              }}
            >
              <span className={"mk-num s-" + m.status + (m.native ? " infile" : "")}>{m.native ? m.native.id : m.n}</span>
              <div className="mk-body">
                <div className="mk-text">{m.text || <i className="dim">(picture only)</i>}</div>
                <div className="dim mk-meta">
                  {scope === "all" && <span>{m.file.split("/").pop()} · </span>}
                  {m.author} · {when(m.created)}
                  {m.version && <span className="mk-ver">{m.version}</span>}
                  {!m.version && m.stamp?.mtimeMs && <span className="mk-ver">{when(m.stamp.mtimeMs)} file</span>}
                  {m.checkedIn && m.status !== "resolved" && <span className="mk-st">Still open in {m.checkedIn}</span>}
                  {m.role && <span className="mk-role">{m.role}</span>}
                  {m.status !== "open" && <span className="mk-st">{STATUS[m.status]}</span>}
                  {m.replies.length > 0 && <span> · {m.replies.length} repl{m.replies.length === 1 ? "y" : "ies"}</span>}
                </div>
              </div>
            </div>
            {on && <Thread m={m} />}
          </div>
        );
  };
  const openCount = st.list.filter((m) => m.status !== "resolved").length;
  return (
    <div className="mk-panel">
      <div className="row">
        <span className="seg">
          <button className={scope === "design" ? "on" : ""} onClick={() => setScope("design")}>
            This design{openCount ? ` (${openCount})` : ""}
          </button>
          <button className={scope === "all" ? "on" : ""} onClick={() => setScope("all")}>
            All designs
          </button>
        </span>
      </div>
      {scope === "design" && (
        <>
          {!session && <p className="dim">Open a design to mark it up.</p>}
          {session && !st.draft && !st.placing && (
            <div className="row">
              <button className="primary" onClick={() => st.startNew()}>
                <Icon n="plus" size={15} />
                New markup
              </button>
              <label className="mk-check">
                <input type="checkbox" checked={st.showPins} onChange={(e) => useMarkups.setState({ showPins: e.target.checked })} />
                Pins on model
              </label>
            </div>
          )}
          {st.placing && <p className="dim">Click the part where the note belongs.</p>}
          {st.draft && <DraftForm />}
        </>
      )}
      <div className="row">
        <select value={filter} onChange={(e) => setFilter(e.target.value as any)}>
          <option value="open">Open and addressed</option>
          <option value="all">All, with resolved</option>
        </select>
        <RoleSelect value={role} onChange={setRole} none="Any owner" />
      </div>
      {!items.length && <p className="dim">{scope === "design" ? (st.native.length ? "No MCView markups on this design." : "No markups on this design yet.") : "No markups yet."}</p>}
      {items.map(card)}
      {scope === "design" && old.length > 0 && (
        <>
          <div className="mk-sub mk-file-head">
            Still open from earlier versions ({old.length})
          </div>
          {old.map(card)}
        </>
      )}
      {scope === "design" && <FileComments all={filter === "all"} role={role} />}
    </div>
  );
}
