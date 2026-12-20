// Markups: notes pinned to the model (a face, edge or point) or to a whole view, with an optional
// picture of the view with drawn arrows, circles and strokes. Each one is a thread: replies, a status
// (open, addressed, resolved) and a product-development role that owns it (PRD, ID, ME, EE, SW, SCM),
// so it can be passed along the review flow. Stored by the server beside, never inside, the design.
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { getScene } from "./App";
import { Icon } from "./icons";
import { useStore } from "./store";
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
  replies: { author: string; text: string; created: number }[];
  log: { at: number; by: string; what: string }[];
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
  everywhere: Markup[] | null; // all designs (inbox), loaded on demand
  active: string | null;
  showPins: boolean;
  placing: boolean;
  draft: Draft | null;
  busy: boolean;
  load: (file: string | null) => Promise<void>;
  loadAll: () => Promise<void>;
  startNew: () => void;
  cancel: () => void;
  placeAt: (p: Pick | null) => void;
  save: () => Promise<void>;
  select: (id: string | null, go?: boolean) => void;
  update: (id: string, body: any) => Promise<void>;
  reply: (id: string, text: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

const toast = (t: string, bad = false) => useStore.getState().say(t, bad);

export const useMarkups = create<MS>((set, get) => ({
  file: null,
  me: "",
  list: [],
  everywhere: null,
  active: null,
  showPins: true,
  placing: false,
  draft: null,
  busy: false,
  async load(file) {
    set({ file, list: file === get().file ? get().list : [], active: file === get().file ? get().active : null });
    if (!file) return;
    try {
      const d = await call<{ me: string; markups: Markup[] }>("markups?file=" + encodeURIComponent(file));
      if (get().file === file) set({ me: d.me, list: d.markups });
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
      set({ list: [...get().list, m], draft: null, active: m.id, everywhere: null });
      toast(`Markup ${m.n} saved` + (m.role ? `, passed to ${m.role}` : ""));
    } catch (e: any) {
      toast("Could not save: " + e.message, true);
    } finally {
      set({ busy: false });
    }
  },
  select(id, go = true) {
    set({ active: id });
    const m = get().list.find((x) => x.id === id);
    const sc = getScene();
    if (go && m?.view && sc) sc.restoreView(m.view);
  },
  async update(id, body) {
    try {
      const m = await call<Markup>("markups/" + id, "POST", body);
      set({ list: get().list.map((x) => (x.id === id ? { ...m, older: x.older } : x)), everywhere: null });
    } catch (e: any) {
      toast(e.message, true);
    }
  },
  async reply(id, text) {
    try {
      const m = await call<Markup>(`markups/${id}/reply`, "POST", { text });
      set({ list: get().list.map((x) => (x.id === id ? { ...m, older: x.older } : x)), everywhere: null });
    } catch (e: any) {
      toast(e.message, true);
    }
  },
  async remove(id) {
    try {
      await call("markups/" + id, "DELETE");
      set({ list: get().list.filter((x) => x.id !== id), active: null, everywhere: null });
    } catch (e: any) {
      toast(e.message, true);
    }
  },
}));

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
  useEffect(() => {
    useMarkups.getState().cancel();
    void useMarkups.getState().load(path);
  }, [path]);
}

// Numbered pins over the 3D view, and the drawing layer while a new markup is drawn.
export function MarkupOverlay() {
  const { list, showPins, active, draft, placing } = useMarkups();
  const mesh = useStore((s) => s.mesh);
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const draftRef = useRef<HTMLDivElement>(null);
  const shown = showPins ? list.filter((m) => m.target && (m.status !== "resolved" || m.id === active)) : [];
  useEffect(() => {
    const sc = getScene();
    if (!sc) return;
    const place = () => {
      for (const m of shown) {
        const el = refs.current.get(m.id);
        if (!el) continue;
        const t = m.target;
        const w = (t.instKey && sc.instVisible(t.instKey) && sc.instToWorld(t.instKey, t.local)) || (t.instKey && !sc.instVisible(t.instKey) ? null : t.world);
        const p = w ? sc.toScreen(w) : null;
        if (!p) {
          el.style.display = "none";
          continue;
        }
        el.style.display = "";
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
  }, [shown.map((m) => m.id + m.status).join(), mesh, draft?.target]);
  return (
    <>
      {shown.map((m) => (
        <button
          key={m.id}
          ref={(el) => void (el ? refs.current.set(m.id, el) : refs.current.delete(m.id))}
          className={"mk-pin s-" + m.status + (m.id === active ? " on" : "")}
          title={`${m.n}. ${m.text.slice(0, 80)}${m.role ? " (" + m.role + ")" : ""}`}
          onClick={() => useMarkups.getState().select(m.id, false)}
        >
          {m.n}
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

function Thread({ m }: { m: Markup }) {
  const st = useMarkups();
  const [reply, setReply] = useState("");
  const [showLog, setShowLog] = useState(false);
  return (
    <div className="mk-thread">
      {m.hasSnapshot && (
        <a href={`${API}markups/${m.id}/snapshot`} target="_blank" rel="noreferrer">
          <img className="mk-shot" src={`${API}markups/${m.id}/snapshot`} alt={`Markup ${m.n}`} />
        </a>
      )}
      {m.older && <div className="mk-older">Made on an older copy of this design: the file has changed since.</div>}
      <div className="row">
        <span className="mk-lbl">Owner</span>
        <RoleSelect value={m.role} onChange={(role) => void st.update(m.id, { role })} />
      </div>
      <div className="row mk-status">
        {Object.entries(STATUS).map(([k, v]) => (
          <button key={k} className={m.status === k ? "on" : ""} onClick={() => void st.update(m.id, { status: k })}>
            {v}
          </button>
        ))}
      </div>
      {m.replies.map((r, i) => (
        <div key={i} className="mk-reply">
          <b>{r.author}</b> <span className="dim">{when(r.created)}</span>
          <div>{r.text}</div>
        </div>
      ))}
      <textarea rows={2} placeholder="Reply" value={reply} onChange={(e) => setReply(e.target.value)} />
      <div className="row">
        <button
          className="primary"
          disabled={!reply.trim()}
          onClick={() => {
            void st.reply(m.id, reply.trim());
            setReply("");
          }}
        >
          Reply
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
            if (confirm(`Delete markup ${m.n}? This cannot be undone.`)) void st.remove(m.id);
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
    .filter((m) => (filter === "open" ? m.status !== "resolved" : true))
    .filter((m) => !role || m.role === role)
    .sort((a, b) => (scope === "all" ? b.updated - a.updated : a.n - b.n));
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
      {!items.length && <p className="dim">{scope === "design" ? "No markups on this design yet." : "No markups yet."}</p>}
      {items.map((m) => {
        const on = st.active === m.id && scope === "design";
        return (
          <div key={m.id} className={"mk-card s-" + m.status + (on ? " on" : "")}>
            <div
              className="mk-head"
              onClick={() => {
                if (scope === "all") {
                  if (m.file !== session?.path) void useStore.getState().openFile(m.file);
                  setScope("design");
                  setTimeout(() => useMarkups.getState().select(m.id, true), 50);
                  return;
                }
                st.select(on ? null : m.id, !on);
              }}
            >
              <span className={"mk-num s-" + m.status}>{m.n}</span>
              <div className="mk-body">
                <div className="mk-text">{m.text || <i className="dim">(picture only)</i>}</div>
                <div className="dim mk-meta">
                  {scope === "all" && <span>{m.file.split("/").pop()} · </span>}
                  {m.author} · {when(m.created)}
                  {m.role && <span className="mk-role">{m.role}</span>}
                  {m.status !== "open" && <span className="mk-st">{STATUS[m.status]}</span>}
                  {m.replies.length > 0 && <span> · {m.replies.length} repl{m.replies.length === 1 ? "y" : "ies"}</span>}
                </div>
              </div>
            </div>
            {on && <Thread m={m} />}
          </div>
        );
      })}
    </div>
  );
}
