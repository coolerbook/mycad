// The sketch tools of the tooling wizard: draws and edits a sketch (sketch.ts) on a plane in the 3D view, with a bar for the tools,
// the sizes of what is picked, snapping and undo. Nothing here touches the design.
import { useEffect, useMemo, useRef, useState } from "react";
import { getScene } from "./App";
import {
  addPoint, along, angleOf, arcOf, centre, circle, dist, drag, fromEdge, has, hit, join, line, nearestEdge, rect, remove, result, round, segs, setAngle, setLength, setPoint, setRadius, snap, through,
  type Edges, type P, type Path, type Saved, type Sel, type Snap, type V,
} from "./sketch";

type ToolId = "select" | "line" | "rect" | "circle" | "arc" | "edge" | "level";
const ICON: Record<ToolId, string> = {
  select: "M4 2l9 8-4.5.6L11 15l-2 1-2.4-4.6L4 14z",
  line: "M3 13L13 3M2 12h2v2H2zM12 2h2v2h-2z",
  rect: "M2.5 4h11v8h-11z",
  circle: "M8 2.5a5.5 5.5 0 1 0 .01 0M8 7.5v1M7.5 8h1",
  arc: "M2.5 12.5A8 8 0 0 1 13.5 12.5M8 4v.1",
  edge: "M3 6l5-3 5 3-5 3zM3 13l5-3 5 3",
  level: "M1 8h14M8 6v4",
};
const NAME: Record<ToolId, string> = { select: "Select", line: "Line", rect: "Rectangle", circle: "Circle", arc: "Arc", edge: "Part edge", level: "Level line" };
const f2 = (x: number) => String(+x.toFixed(2));

export function Sketcher(props: {
  frame: { o: V; x: V; y: V; w: V };
  shift: V; // from the design to where the part is drawn
  chains: V[][]; // the part's edges
  loop: (i: number) => number[]; // the edges of the closed line through one
  outline: boolean; // a closed outline, else a parting line
  what: string;
  names: [string, string]; // of the two axes
  start: Path[];
  reach: number; // size of the part
  touch: boolean;
  views?: { name: string; on: boolean; go: () => void }[];
  onLook: () => void;
  onDone: (pts: P[], paths: Path[]) => string | void; // a text when it cannot be used
  onCancel: () => void;
}) {
  const { frame: F, outline, reach } = props;
  const [S, setS] = useState<{ now: Path[]; back: Path[][]; fwd: Path[][] }>({ now: props.start, back: [], fwd: [] });
  const [tool, setTool0] = useState<ToolId>(props.start.length ? "select" : outline ? "line" : "line");
  const [sel, setSel] = useState<Sel>(null);
  const [pen, setPen] = useState<P[]>([]); // the clicks of what is being drawn
  const [at, setAt] = useState<Snap | null>(null);
  const [snapOn, setSnapOn] = useState(true), [grid, setGrid] = useState(0), [whole, setWhole] = useState(false);
  const [say, setSay] = useState("");
  const held = useRef<{ s: NonNullable<Sel>; from: Path[]; grab: P; moved: boolean } | null>(null);
  const paths = S.now;

  const E = useMemo((): Edges & { from: number[] } => {
    const chains: P[][] = [], from: number[] = [], corners: P[] = [];
    const uv = (p: V): P => [p[0] * F.x[0] + p[1] * F.x[1] + p[2] * F.x[2], p[0] * F.y[0] + p[1] * F.y[1] + p[2] * F.y[2]];
    props.chains.forEach((c, i) => {
      const q = c.map(uv);
      corners.push(q[0], q[q.length - 1]);
      if (Math.max(...q.map((p) => dist(p, q[0]))) > 0.02) chains.push(q), from.push(i);
    });
    return { chains, from, corners };
  }, [props.chains, F]);

  const put = (now: Path[], pick: Sel = null) => {
    setS((s) => ({ now, back: [...s.back.slice(-99), s.now], fwd: [] }));
    setSel(pick);
    setSay("");
  };
  const undo = () => (setPen([]), setSel(null), setS((s) => (s.back.length ? { now: s.back[s.back.length - 1], back: s.back.slice(0, -1), fwd: [s.now, ...s.fwd] } : s)));
  const redo = () => (setPen([]), setSel(null), setS((s) => (s.fwd.length ? { now: s.fwd[0], back: [...s.back, s.now], fwd: s.fwd.slice(1) } : s)));
  const setTool = (t: ToolId) => (setTool0(t), setPen([]), setSel(null), setSay(""));
  /** adds a piece; it joins what it touches and is picked, so that its size can be typed */
  const lay = (p: Path) => {
    const n = join([...paths, p]), a = p.pts[0], b = p.pts[1 % p.pts.length];
    let pick: Sel = null;
    n.forEach((q, path) => {
      for (let i = 0; i < segs(q); i++) {
        const [x, y] = [q.pts[i], q.pts[(i + 1) % q.pts.length]];
        if ((dist(x, a) < 0.03 && dist(y, b) < 0.03) || (dist(x, b) < 0.03 && dist(y, a) < 0.03)) pick ??= { path, at: "seg", i };
      }
    });
    put(n, pick);
    return n;
  };
  const ends = (l: Path[], p: P) => l.some((q) => !q.closed && (dist(q.pts[0], p) < 0.03 || dist(q.pts[q.pts.length - 1], p) < 0.03));

  const click = (raw: P, r: number) => {
    const from = pen.length ? pen[pen.length - 1] : null;
    if (tool === "select") return setSel(hit(paths, raw, r));
    if (tool === "edge") {
      const e = nearestEdge(E, raw, r * 1.6);
      if (!e) return setSay("No edge of the part here");
      const ids = whole ? props.loop(E.from[e.i]) : [E.from[e.i]];
      const add = ids.flatMap((i) => {
        const c = E.from.indexOf(i), p = c < 0 ? null : fromEdge(E.chains[c]);
        return p && !has(paths, p) ? [p] : [];
      });
      if (!add.length) return setSay("This edge is in the sketch already");
      return put(join([...paths, ...add]));
    }
    const p = snap(raw, r, paths, snapOn ? E : null, from, grid).p;
    if (tool === "level") return put([line([p[0] - reach / 2, p[1]], [p[0] + reach / 2, p[1]])], { path: 0, at: "seg", i: 0 });
    if (from && dist(from, p) < 0.02) return;
    if (tool === "line") {
      if (!from) return setPen([p]);
      const n = lay(line(from, p));
      return setPen(ends(n, p) ? [p] : []); // goes on until the outline is closed
    }
    if (tool === "arc") {
      if (pen.length < 2) return setPen([...pen, p]);
      const k = through(pen[0], raw, pen[1]), n = lay(line(pen[0], pen[1], k));
      return setPen(ends(n, pen[1]) ? [pen[1]] : []);
    }
    if (!from) return setPen([p]);
    if (tool === "rect") {
      if (Math.abs(p[0] - from[0]) < 0.02 || Math.abs(p[1] - from[1]) < 0.02) return;
      lay(rect(from, p));
    } else lay(circle(from, dist(from, p)));
    setPen([]);
  };

  // --- the view: what is drawn, and what the pointer does
  const live = useRef({ click, paths, tool, pen, sel });
  live.current = { click, paths, tool, pen, sel };
  const opts = useRef({ snapOn, grid });
  opts.current = { snapOn, grid };
  useEffect(() => {
    const sc = getScene();
    if (!sc) return;
    sc.startSketchInput((e) => {
      const L = live.current, r = e.mm * (e.touch ? 20 : 11);
      if (e.k === "down") {
        const s = L.tool === "select" ? hit(L.paths, e.uv, r) : null;
        held.current = s && { s, from: L.paths, grab: e.uv, moved: false };
        if (s) setSel(s);
        return !!s;
      }
      const h = held.current;
      if (e.k === "drag" && h) {
        if (!h.moved && dist(e.uv, h.grab) < e.mm * 4) return false;
        h.moved = true;
        const q = h.s.at === "seg" ? { p: opts.current.grid ? snap(e.uv, r, [], null, null, opts.current.grid).p : e.uv, on: "", lines: [] } : snap(e.uv, r, h.from, opts.current.snapOn ? E : null, null, opts.current.grid, h.s);
        setAt(h.s.at === "seg" ? null : q);
        setS((s) => ({ ...s, now: drag(h.from, h.s, h.s.at === "pt" ? h.from[h.s.path].pts[h.s.i] : h.s.at === "mid" ? centre(h.from[h.s.path]) : h.grab, q.p) }));
        return true;
      }
      if (e.k === "up" && h) {
        held.current = null;
        setAt(null);
        if (h.moved)
          setS((s) => {
            const now = join(s.now);
            if (now.length !== h.from.length || now.some((p, i) => p.pts.length !== h.from[i].pts.length)) setSel(null);
            return { now, back: [...s.back.slice(-99), h.from], fwd: [] };
          });
        return true;
      }
      if (e.k === "move") {
        const n = L.tool === "edge" ? nearestEdge(E, e.uv, r * 1.6) : null;
        setAt(L.tool === "select" ? null : L.tool === "edge" ? n && { p: n.at, on: "e" + n.i, lines: [] } : L.tool === "arc" && L.pen.length === 2 ? { p: e.uv, on: "", lines: [] } : snap(e.uv, r, L.paths, opts.current.snapOn ? E : null, L.pen[L.pen.length - 1] ?? null, opts.current.grid));
      }
      if (e.k === "click") L.click(e.uv, r);
      return false;
    });
    return () => {
      sc.startSketchInput(null);
      sc.setSketch(null);
    };
  }, [E]);

  useEffect(() => {
    const sc = getScene();
    if (!sc) return;
    const seg = (a: P, b: P, k: number) => {
      const l = [...along(a, b, k, 4), b];
      return l.slice(1).map((q, i) => [...l[i], ...q]);
    };
    const all: number[][] = [], hot: number[][] = [], ghost: number[][] = [], dash: number[][] = [];
    const pts: number[][] = [], hotPts: number[][] = [], mids: number[][] = [];
    paths.forEach((p, j) => {
      for (let i = 0; i < segs(p); i++) (sel?.path === j && (sel.at === "mid" || (sel.at === "seg" && (sel.i === i || p.kind === "circle"))) ? hot : all).push(...seg(p.pts[i], p.pts[(i + 1) % p.pts.length], p.k[i]));
      if (p.kind !== "circle") p.pts.forEach((q, i) => (sel?.path === j && sel.at === "pt" && sel.i === i ? hotPts : pts).push(q));
      if (p.closed) (sel?.path === j && sel.at === "mid" ? hotPts : mids).push(centre(p));
    });
    if (!outline) {
      // the line runs on level past both ends
      const q = paths.flatMap((p) => p.pts).sort((a, b) => a[0] - b[0]);
      if (q.length) dash.push([q[0][0] - 2 * reach, q[0][1], ...q[0]], [...q[q.length - 1], q[q.length - 1][0] + 2 * reach, q[q.length - 1][1]]);
    }
    let label: { uv: P; text: string } | null = null;
    const a = pen[0], p = at?.p;
    pen.forEach((q) => hotPts.push(q));
    if (p && tool === "edge" && at!.on[0] === "e") {
      const c = E.chains[+at!.on.slice(1)];
      for (let i = 1; i < c.length; i++) ghost.push([...c[i - 1], ...c[i]]);
    } else if (p && tool !== "select") hotPts.push(p);
    for (const [x, y] of at?.lines ?? []) dash.push([...x, ...y]);
    if (a && p && dist(a, p) > 1e-6) {
      if (tool === "line") ghost.push([...a, ...p]), (label = { uv: p, text: `${f2(dist(a, p))} mm, ${f2(angleOf(a, p))}°` });
      if (tool === "rect") ghost.push(...rect(a, p).pts.map((q, i, l) => [...q, ...l[(i + 1) % 4]])), (label = { uv: p, text: `${f2(Math.abs(p[0] - a[0]))} × ${f2(Math.abs(p[1] - a[1]))} mm` });
      if (tool === "circle") {
        const c = circle(a, dist(a, p));
        ghost.push(...seg(c.pts[0], c.pts[1], 1), ...seg(c.pts[1], c.pts[0], 1));
        label = { uv: p, text: `⌀ ${f2(2 * dist(a, p))} mm` };
      }
      if (tool === "arc") {
        if (pen.length === 1) ghost.push([...a, ...p]);
        else {
          const k = through(a, p, pen[1]);
          ghost.push(...seg(a, pen[1], k));
          if (k) label = { uv: p, text: `R ${f2(arcOf(a, pen[1], k).r)} mm` };
        }
      }
    }
    if (!label && at && ["corner", "edge", "point", "middle", "level", "upright", "in line", "origin"].includes(at.on)) label = { uv: at.p, text: at.on === "corner" ? "corner of the part" : at.on === "edge" ? "on a part edge" : at.on };
    const s = props.shift, o: V = [F.o[0] + s[0], F.o[1] + s[1], F.o[2] + s[2]];
    sc.setSketch({ origin: o, x: F.x, y: F.y, segments: [], points: [], label, more: [
      { color: 0x16a34a, segments: all, points: pts, size: 8 },
      { color: 0xf59e0b, segments: hot, points: hotPts, size: 10 }, { color: 0x0ea5e9, segments: ghost, points: [] }, { color: 0x94a3b8, segments: dash, points: mids, size: 7 },
    ] });
  }, [paths, sel, pen, at, tool, F, E, ...props.shift]);

  // --- keys
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  const res = result(paths, outline);
  const done = () => {
    if ("text" in res) return setSay(res.text);
    const t = props.onDone(res.pts, join(paths));
    if (t) setSay(t);
  };
  const drop = () => sel && put(remove(paths, sel));
  keys.current = (e) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test((e.target as HTMLElement)?.tagName);
    const z = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z";
    if (typing && e.key !== "Escape") return;
    if (z) e.shiftKey ? redo() : undo();
    else if (e.key === "Escape") pen.length ? setPen([]) : sel ? setSel(null) : setTool("select");
    else if (e.key === "Delete" || e.key === "Backspace") drop();
    else if (e.key === "Enter") pen.length ? setPen([]) : done();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  useEffect(() => {
    const k = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, []);

  // --- the bar
  const tools: ToolId[] = outline ? ["select", "line", "rect", "circle", "arc", "edge"] : ["select", "level", "line", "arc", "edge"];
  const p = sel ? paths[sel.path] : null;
  const seg = p && sel!.at === "seg" && sel!.i < segs(p) ? { a: p.pts[sel!.i], b: p.pts[(sel!.i + 1) % p.pts.length], k: p.k[sel!.i] } : null;
  const point = p && sel ? (sel.at === "mid" || p.kind === "circle" ? centre(p) : sel.at === "pt" ? p.pts[sel.i] : null) : null;
  const size = (label: string, v: number, set: (x: number) => Path[] | null, key: string) => (
    <Num key={key + label} label={label} v={v} onSet={(x) => {
      const n = set(x);
      n ? put(n, sel) : setSay("Not possible at this size");
    }} />
  );
  const where = p && sel ? `${S.back.length}|${sel.path}|${sel.at}|${sel.i}` : "";
  const HELP: Record<ToolId, string> = {
    select: paths.length ? "Drag a point, a line or the center. Pick one to type its size." : "Nothing drawn yet: choose a tool",
    line: pen.length ? "Next point. Click the first point to close, Esc to stop" : "Click the first point",
    rect: pen.length ? "Opposite corner" : "First corner",
    circle: pen.length ? "A point on the circle" : "Center of the circle",
    arc: pen.length === 2 ? "A point the arc runs through" : pen.length ? "End of the arc" : "Start of the arc",
    edge: "Pick edges of the part to copy them into the sketch",
    level: "Click the height, or type it. It replaces what is drawn",
  };
  return (
    <div className="mk-hint sk-bar" onKeyDown={(e) => e.stopPropagation()}>
      <div className="sk-row sk-head">
        <b>{outline ? `Outline of ${props.what}` : "Parting line"}</b>
        <span className="grow tool-sub sk-help" title={HELP[tool]}>{HELP[tool]}</span>
        {props.views && !paths.length && !pen.length && (
          <select aria-label="Look from" value={props.views.findIndex((v) => v.on)} onChange={(e) => props.views![+e.target.value].go()}>
            {props.views.map((v, i) => <option key={i} value={i}>From {v.name}</option>)}
          </select>
        )}
        <button onClick={props.onCancel}>Cancel</button>
        <button className="primary" title={"text" in res ? res.text : ""} onClick={done}>Done</button>
      </div>
      <div className="sk-row sk-tools">
        {tools.map((t) => (
          <button key={t} className={tool === t ? "on" : ""} title={NAME[t]} onClick={() => setTool(t)}>
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round"><path d={ICON[t]} /></svg>
            {NAME[t]}
          </button>
        ))}
      </div>
      {tool === "edge" && (
        <label className="mk-check"><input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} /> Whole closed line at once</label>
      )}
      {p && sel && (
        <div className="sk-row sk-size">
          {p.kind === "circle" && size("⌀", 2 * (dist(p.pts[0], p.pts[1]) / 2), (x) => setRadius(paths, sel, x / 2), where)}
          {p.kind === "rect" && sel.at !== "pt" && [0, 1].map((i) => size(Math.abs(p.pts[i][1] - p.pts[i + 1][1]) < 1e-6 ? "Width" : "Height", dist(p.pts[i], p.pts[i + 1]), (x) => setLength(paths, { ...sel, at: "seg", i }, x), where))}
          {seg && !p.kind && size("Length", dist(seg.a, seg.b), (x) => setLength(paths, sel, x), where)}
          {seg && !p.kind && Math.abs(seg.k) < 1e-6 && size("Angle", angleOf(seg.a, seg.b), (x) => setAngle(paths, sel, x), where)}
          {seg && !p.kind && Math.abs(seg.k) > 1e-6 && size("Radius", arcOf(seg.a, seg.b, seg.k).r, (x) => setRadius(paths, sel, x), where)}
          {seg && !outline && Math.abs(seg.k) < 1e-6 && Math.abs(seg.a[1] - seg.b[1]) < 1e-6 && size(`Height ${props.names[1]}`, seg.a[1], (y) => drag(paths, sel, seg.a, [seg.a[0], y]), where)}
          {point && size(props.names[0], point[0], (x) => setPoint(paths, p.kind === "circle" ? { ...sel, at: "mid" } : sel, [x, point[1]]), where)}
          {point && size(props.names[1], point[1], (y) => setPoint(paths, p.kind === "circle" ? { ...sel, at: "mid" } : sel, [point[0], y]), where)}
          {sel.at === "pt" && p.kind !== "circle" && (p.closed || (sel.i > 0 && sel.i < p.pts.length - 1)) && size("Round", 0, (x) => {
            const n = round(paths, sel, x);
            return n;
          }, where)}
          {seg && p.kind !== "circle" && <button onClick={() => put(addPoint(paths, sel), { path: sel.path, at: "pt", i: sel.i + 1 })}>Add point</button>}
          <button onClick={drop}>Delete</button>
        </div>
      )}
      {say && <div className="mold-note">{say}</div>}
      <div className="sk-row sk-foot">
        <label className="mk-check" title="Corners and edges of the part, points of the sketch, level and upright"><input type="checkbox" checked={snapOn} onChange={(e) => setSnapOn(e.target.checked)} /> Snap</label>
        <select aria-label="Grid" value={grid} onChange={(e) => setGrid(+e.target.value)}>
          <option value={0}>{props.touch ? "Grid" : "No grid"}</option>
          {[0.5, 1, 5, 10].map((g) => <option key={g} value={g}>{props.touch ? `${g} mm` : `${g} mm grid`}</option>)}
        </select>
        <button title="Look square at the sketch" onClick={props.onLook}>{props.touch ? "Square" : "Square view"}</button>
        <span className="grow" />
        <button disabled={!S.back.length} title="Undo (Cmd or Ctrl Z)" aria-label="Undo" onClick={undo}>{props.touch ? "↶" : "Undo"}</button>
        <button disabled={!S.fwd.length} aria-label="Redo" onClick={redo}>{props.touch ? "↷" : "Redo"}</button>
        <button disabled={!paths.length} onClick={() => (setPen([]), put([]))}>Clear</button>
      </div>
    </div>
  );
}

/** a size that takes effect with Enter or on leaving the field */
function Num({ label, v, onSet }: { label: string; v: number; onSet: (x: number) => void }) {
  const [t, setT] = useState<string | null>(null);
  const go = () => {
    const x = parseFloat((t ?? "").replace(",", "."));
    if (t !== null && isFinite(x) && Math.abs(x - v) > 1e-6) onSet(x);
    setT(null);
  };
  return (
    <label>
      {label} <input inputMode="decimal" value={t ?? f2(v)} onFocus={(e) => e.target.select()} onChange={(e) => setT(e.target.value)} onBlur={go} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
    </label>
  );
}
export type { Saved };
