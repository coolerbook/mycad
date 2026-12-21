// Geometry of the tooling wizard's sketches: paths of lines and arcs in the sketch plane, in mm. An arc is kept on its first point as
// its bulge, tan(angle / 4), positive when it runs counter-clockwise. No DOM and no three.js: runs in node too.
export type P = [number, number];
export type Path = { pts: P[]; k: number[]; closed: boolean; kind?: "rect" | "circle" };
export type Sel = { path: number; at: "pt" | "seg" | "mid"; i: number } | null;
export type V = [number, number, number];
/** a sketch as it is kept with the setup, so that it can be opened again; o is on the plane, x and y are its axes, w looks at the viewer */
export type Saved = { o: V; x: V; y: V; w: V; paths: Path[]; side?: boolean; mc?: string }; // mc: the MitCad sketch in the tooling file

const TOL = 0.02; // points nearer than this are one
export const dist = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const same = (a: P, b: P) => dist(a, b) < TOL;
const mix = (a: P, b: P, t: number): P => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const next = (p: Path, i: number) => (i + 1) % p.pts.length;
/** how many lines and arcs a path has */
export const segs = (p: Path) => (p.closed ? p.pts.length : p.pts.length - 1);
export const clone = (l: Path[]): Path[] => l.map((p) => ({ ...p, pts: p.pts.map((q): P => [q[0], q[1]]), k: [...p.k] }));

export const line = (a: P, b: P, k = 0): Path => ({ pts: [a, b], k: [k, 0], closed: false });
export const rect = (a: P, b: P): Path => ({ pts: [a, [b[0], a[1]], b, [a[0], b[1]]], k: [0, 0, 0, 0], closed: true, kind: "rect" });
export const circle = (c: P, r: number): Path => ({ pts: [[c[0] - r, c[1]], [c[0] + r, c[1]]], k: [1, 1], closed: true, kind: "circle" });
export const polyline = (pts: P[], closed: boolean): Path => ({ pts, k: pts.map(() => 0), closed });

/** centre, radius and start angle and turn of an arc */
export function arcOf(a: P, b: P, k: number) {
  const d = dist(a, b), h = (1 - k * k) / (4 * k);
  const c: P = [(a[0] + b[0]) / 2 - (b[1] - a[1]) * h, (a[1] + b[1]) / 2 + (b[0] - a[0]) * h];
  return { c, r: (d * (1 + k * k)) / (4 * Math.abs(k)), from: Math.atan2(a[1] - c[1], a[0] - c[0]), turn: 4 * Math.atan(k) };
}
/** the bulge of the arc from a to b through m; 0 when they lie in line */
export function through(a: P, m: P, b: P): number {
  const u = [a[0] - m[0], a[1] - m[1]], v = [b[0] - m[0], b[1] - m[1]];
  const x = u[0] * v[1] - u[1] * v[0], ang = Math.atan2(Math.abs(x), u[0] * v[0] + u[1] * v[1]);
  if (Math.abs(x) < 1e-9 * (Math.hypot(...u) * Math.hypot(...v) + 1e-12) || dist(a, b) < 1e-9) return 0;
  const k = Math.tan((Math.PI - ang) / 2);
  return x > 0 ? -k : k; // m on the right of a to b: counter-clockwise
}
/** points along one line or arc, without its end */
export function along(a: P, b: P, k: number, step = 7.5): P[] {
  if (Math.abs(k) < 1e-6) return [a];
  const { c, r, from, turn } = arcOf(a, b, k), n = Math.max(2, Math.ceil(Math.abs(turn) / ((step * Math.PI) / 180) - 1e-6));
  return Array.from({ length: n }, (_, i): P => (i ? [c[0] + r * Math.cos(from + (turn * i) / n), c[1] + r * Math.sin(from + (turn * i) / n)] : a));
}
/** the path as points; a closed one does not repeat its first */
export function flatten(p: Path, step?: number): P[] {
  const out: P[] = [];
  for (let i = 0; i < segs(p); i++) out.push(...along(p.pts[i], p.pts[next(p, i)], p.k[i], step));
  if (!p.closed) out.push(p.pts[p.pts.length - 1]);
  return out;
}
export const midOf = (p: Path, i: number): P => {
  const a = p.pts[i], b = p.pts[next(p, i)], k = p.k[i];
  if (Math.abs(k) < 1e-6) return mix(a, b, 0.5);
  const { c, r, from, turn } = arcOf(a, b, k);
  return [c[0] + r * Math.cos(from + turn / 2), c[1] + r * Math.sin(from + turn / 2)];
};
export function reverse(p: Path): Path {
  const n = p.pts.length, m = segs(p), k = p.pts.map(() => 0);
  if (p.closed) for (let i = 0; i < n; i++) k[i] = -p.k[(2 * n - 2 - i) % n];
  else for (let i = 0; i < m; i++) k[i] = -p.k[m - 1 - i];
  return { ...p, pts: [...p.pts].reverse(), k };
}
/** pieces whose ends meet become one path, and a path that comes back to its start closes */
export function join(paths: Path[]): Path[] {
  const out = clone(paths);
  const close = (p: Path) => {
    const n = p.pts.length;
    if (!p.closed && n > 2 && same(p.pts[0], p.pts[n - 1])) p.pts.pop(), p.k.pop(), (p.closed = true);
  };
  out.forEach(close);
  for (let again = true; again; ) {
    again = false;
    for (let i = 0; i < out.length && !again; i++)
      for (let j = i + 1; j < out.length && !again; j++) {
        let a = out[i], b = out[j];
        if (a.closed || b.closed) continue;
        const [a0, a1, b0, b1] = [a.pts[0], a.pts[a.pts.length - 1], b.pts[0], b.pts[b.pts.length - 1]];
        if (same(a1, b0)) void 0;
        else if (same(a1, b1)) b = reverse(b);
        else if (same(a0, b1)) [a, b] = [b, a];
        else if (same(a0, b0)) a = reverse(a);
        else continue;
        const c: Path = { pts: [...a.pts, ...b.pts.slice(1)], k: [...a.k.slice(0, -1), ...b.k], closed: false };
        close(c);
        out[i] = c;
        out.splice(j, 1);
        again = true;
      }
  }
  return out;
}

const foot = (p: P, a: P, b: P): P => {
  const x = b[0] - a[0], y = b[1] - a[1], l = x * x + y * y;
  return mix(a, b, l > 1e-12 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / l)) : 0);
};
/** the point, else the line or arc, else the centre handle under the pointer */
export function hit(paths: Path[], p: P, r: number): Sel {
  let best: Sel = null, d = r;
  paths.forEach((q, path) => q.kind !== "circle" && q.pts.forEach((x, i) => dist(p, x) < d && ((d = dist(p, x)), (best = { path, at: "pt", i }))));
  if (best) return best;
  paths.forEach((q, path) => q.closed && dist(p, centre(q)) < d && ((d = dist(p, centre(q))), (best = { path, at: "mid", i: 0 })));
  if (best) return best;
  d = r * 0.8;
  paths.forEach((q, path) => {
    for (let i = 0; i < segs(q); i++) {
      const l = [...along(q.pts[i], q.pts[next(q, i)], q.k[i]), q.pts[next(q, i)]];
      for (let j = 1; j < l.length; j++) {
        const x = dist(p, foot(p, l[j - 1], l[j]));
        if (x < d) (d = x), (best = { path, at: "seg", i });
      }
    }
  });
  return best;
}
export function centre(p: Path): P {
  const q = p.kind === "circle" ? p.pts : flatten(p), u = q.map((x) => x[0]), v = q.map((x) => x[1]);
  return [(Math.min(...u) + Math.max(...u)) / 2, (Math.min(...v) + Math.max(...v)) / 2];
}

// ------------------------------------------------------------------ changes; each gives new paths
const edit = (paths: Path[], i: number, f: (p: Path) => void): Path[] => {
  const l = clone(paths);
  f(l[i]);
  return l;
};
/** drags what is picked from where it was to `to`; `grab` is where the pointer took hold */
export function drag(paths: Path[], s: NonNullable<Sel>, grab: P, to: P): Path[] {
  return edit(paths, s.path, (p) => {
    const d: P = [to[0] - grab[0], to[1] - grab[1]], n = p.pts.length;
    const shift = (i: number, x: P) => (p.pts[i] = [p.pts[i][0] + x[0], p.pts[i][1] + x[1]]);
    if (s.at === "mid") return p.pts.forEach((_, i) => shift(i, d));
    if (p.kind === "circle") {
      const c = centre(p), r = Math.max(0.05, dist(c, to));
      return void (p.pts = circle(c, r).pts);
    }
    if (s.at === "pt") {
      if (p.kind === "rect") {
        const o = p.pts[(s.i + 2) % 4], a = (s.i + 1) % 4, b = (s.i + 3) % 4;
        // each neighbour keeps the side it shares with the corner across
        const level = Math.abs(p.pts[s.i][1] - p.pts[a][1]) < Math.abs(p.pts[s.i][0] - p.pts[a][0]);
        p.pts[s.i] = [to[0], to[1]];
        p.pts[a] = level ? [o[0], to[1]] : [to[0], o[1]];
        p.pts[b] = level ? [to[0], o[1]] : [o[0], to[1]];
      } else p.pts[s.i] = [to[0], to[1]];
      return;
    }
    const j = (s.i + 1) % n;
    if (p.kind === "rect") {
      const a = p.pts[s.i], b = p.pts[j], l = dist(a, b) || 1, m: P = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l], t = d[0] * m[0] + d[1] * m[1];
      d[0] = m[0] * t;
      d[1] = m[1] * t;
    }
    shift(s.i, d), shift(j, d);
  });
}
export const setPoint = (paths: Path[], s: NonNullable<Sel>, to: P) => drag(paths, s, s.at === "mid" ? centre(paths[s.path]) : paths[s.path].pts[s.i], to);
/** the length of a line (its end moves), of an arc its chord, of a rectangle's side the rectangle's width or height */
export function setLength(paths: Path[], s: NonNullable<Sel>, l: number): Path[] {
  return edit(paths, s.path, (p) => {
    const n = p.pts.length, a = p.pts[s.i], j = (s.i + 1) % n, b = p.pts[j], d = dist(a, b);
    if (!(l > 0) || d < 1e-9) return;
    const by: P = [((b[0] - a[0]) * (l - d)) / d, ((b[1] - a[1]) * (l - d)) / d];
    for (const i of p.kind === "rect" ? [j, (j + 1) % n] : [j]) p.pts[i] = [p.pts[i][0] + by[0], p.pts[i][1] + by[1]];
  });
}
export const angleOf = (a: P, b: P) => (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
export function setAngle(paths: Path[], s: NonNullable<Sel>, deg: number): Path[] {
  return edit(paths, s.path, (p) => {
    const j = (s.i + 1) % p.pts.length, a = p.pts[s.i], d = dist(a, p.pts[j]), t = (deg * Math.PI) / 180;
    p.pts[j] = [a[0] + d * Math.cos(t), a[1] + d * Math.sin(t)];
    delete p.kind;
  });
}
/** the radius of a circle, or of an arc between the ends it has; an arc cannot be tighter than half the way between them */
export function setRadius(paths: Path[], s: NonNullable<Sel>, r: number): Path[] {
  return edit(paths, s.path, (p) => {
    if (!(r > 0)) return;
    if (p.kind === "circle") return void (p.pts = circle(centre(p), r).pts);
    const k = p.k[s.i], d = dist(p.pts[s.i], p.pts[next(p, s.i)]), q = Math.max(r, d / 2);
    const small = (2 * q - Math.sqrt(Math.max(0, 4 * q * q - d * d))) / d;
    p.k[s.i] = Math.sign(k) * (Math.abs(k) > 1 ? 1 / small : small);
  });
}
/** a point in the middle of a line or arc */
export function addPoint(paths: Path[], s: NonNullable<Sel>): Path[] {
  const m = midOf(paths[s.path], s.i);
  return edit(paths, s.path, (p) => {
    const half = Math.tan(Math.atan(p.k[s.i]) / 2);
    p.pts.splice(s.i + 1, 0, m);
    p.k.splice(s.i, 1, half, half);
    delete p.kind;
  });
}
/** takes out a point (its neighbours are joined), a line (the path opens there) or a whole path by its centre */
export function remove(paths: Path[], s: NonNullable<Sel>): Path[] {
  const l = clone(paths), p = l[s.path], n = p.pts.length;
  if (s.at === "mid" || p.kind === "circle") return l.filter((_, i) => i !== s.path);
  delete p.kind;
  if (s.at === "pt") {
    const before = (s.i + n - 1) % n;
    if (p.closed || s.i > 0) p.k[before] = 0;
    p.pts.splice(s.i, 1), p.k.splice(s.i, 1);
    if (p.closed && p.pts.length < 3) p.closed = false;
    if (!p.closed && p.pts.length) p.k[p.pts.length - 1] = 0;
    return l.filter((x) => x.pts.length > 1);
  }
  if (p.closed) {
    const at = (i: number) => (s.i + 1 + i) % n;
    l[s.path] = { pts: p.pts.map((_, i) => p.pts[at(i)]), k: p.k.map((_, i) => (i === n - 1 ? 0 : p.k[at(i)])), closed: false };
    return l;
  }
  const a: Path = { pts: p.pts.slice(0, s.i + 1), k: [...p.k.slice(0, s.i), 0], closed: false }, b: Path = { pts: p.pts.slice(s.i + 1), k: p.k.slice(s.i + 1), closed: false };
  l.splice(s.path, 1, a, b);
  return l.filter((x) => x.pts.length > 1);
}
/** rounds a corner between two straight lines; null when it cannot be done at this size */
export function round(paths: Path[], s: NonNullable<Sel>, r: number): Path[] | null {
  const p = paths[s.path], n = p.pts.length, h = (s.i + n - 1) % n, j = (s.i + 1) % n;
  if (s.at !== "pt" || p.kind === "circle" || (!p.closed && (s.i === 0 || s.i === n - 1)) || !(r > 0) || Math.abs(p.k[h]) > 1e-6 || Math.abs(p.k[s.i]) > 1e-6) return null;
  const c = p.pts[s.i], a = p.pts[h], b = p.pts[j], la = dist(a, c), lb = dist(b, c);
  const u: P = [(a[0] - c[0]) / la, (a[1] - c[1]) / la], v: P = [(b[0] - c[0]) / lb, (b[1] - c[1]) / lb];
  const x = u[0] * v[1] - u[1] * v[0], ang = Math.atan2(Math.abs(x), u[0] * v[0] + u[1] * v[1]), t = r / Math.tan(ang / 2);
  if (ang > Math.PI - 1e-3 || ang < 1e-3 || t > la - 1e-6 || t > lb - 1e-6) return null;
  return edit(paths, s.path, (q) => {
    q.pts.splice(s.i, 1, [c[0] + u[0] * t, c[1] + u[1] * t], [c[0] + v[0] * t, c[1] + v[1] * t]);
    q.k.splice(s.i, 0, (x < 0 ? 1 : -1) * Math.tan((Math.PI - ang) / 4)); // from a over c to b turning left: counter-clockwise
    delete q.kind;
  });
}

// ------------------------------------------------------------------ the part's own edges
/** an edge of the part as seen in the sketch: a line, an arc or a circle where it is one, else its points. null: seen end on */
export function fromEdge(pts: P[]): Path | null {
  const q = pts.filter((p, i) => !i || dist(p, pts[i - 1]) > 1e-6), n = q.length;
  const size = Math.max(...q.map((p) => dist(p, q[0])));
  if (n < 2 || size < TOL) return null;
  const closed = n > 3 && same(q[0], q[n - 1]);
  if (closed) {
    const c = centre(polyline(q, true)), r = q.map((p) => dist(p, c)), m = r.reduce((a, b) => a + b, 0) / n;
    if (n > 8 && r.every((x) => Math.abs(x - m) < Math.max(TOL, 0.004 * m))) return circle(c, Math.max(...r));
    return polyline(thin(q).slice(0, -1), true);
  }
  const a = q[0], b = q[n - 1];
  // seen from its side an edge runs there and back: only its extent counts
  if (q.every((p) => dist(p, foot(p, a, b)) < TOL)) return line(a, b);
  if (n > 3 && !same(a, b)) {
    const k = through(a, q[n >> 1], b);
    if (k) {
      const { c, r } = arcOf(a, b, k);
      if (q.every((p) => Math.abs(dist(p, c) - r) < Math.max(TOL, 0.004 * r)) && r < 50 * size) return line(a, b, k);
    }
  }
  const t = thin(q);
  return polyline(t, false);
}
/** leaves out points that lie on the line between their neighbours */
export function thin(q: P[], tol = TOL): P[] {
  if (q.length < 3) return q;
  const a = q[0], b = q[q.length - 1];
  let m = 0, d = -1;
  for (let i = 1; i < q.length - 1; i++) {
    const x = dist(q[i], foot(q[i], a, b));
    if (x > d) (d = x), (m = i);
  }
  return d <= tol ? [a, b] : [...thin(q.slice(0, m + 1), tol).slice(0, -1), ...thin(q.slice(m), tol)];
}
/** is this piece already in the sketch? */
export const has = (paths: Path[], p: Path) =>
  Array.from({ length: segs(p) }, (_, i) => midOf(p, i)).concat(p.pts).every((m) => hit(paths, m, 0.05) !== null);

export type Edges = { chains: P[][]; corners: P[] };
/** the part's edge nearest to a place in the sketch */
export function nearestEdge(E: Edges, p: P, r: number): { i: number; at: P; d: number } | null {
  let best: { i: number; at: P; d: number } | null = null, d = r;
  E.chains.forEach((c, i) => {
    for (let j = 1; j < c.length; j++) {
      if (Math.min(c[j][0], c[j - 1][0]) > p[0] + d || Math.max(c[j][0], c[j - 1][0]) < p[0] - d) continue;
      const at = foot(p, c[j - 1], c[j]), x = dist(at, p);
      if (x < d - 1e-9) (d = x), (best = { i, at, d: x });
    }
  });
  return best;
}
export type Snap = { p: P; on: string; lines: [P, P][] };
/** where a click lands: on a point of the sketch, a corner or an edge of the part, else level with or straight over other points, else on the grid */
export function snap(p: P, r: number, paths: Path[], E: Edges | null, from: P | null, grid: number, skip?: NonNullable<Sel>): Snap {
  const near = (l: P[], on: string): Snap | null => {
    let b: P | null = null, d = r;
    for (const q of l) if (dist(p, q) < d) (d = dist(p, q)), (b = q);
    return b && { p: [b[0], b[1]], on, lines: [] };
  };
  const own = paths.flatMap((q, i) => (skip?.path === i && skip.at !== "pt" ? [] : q.pts.filter((_, j) => !(skip?.path === i && skip.i === j))));
  if (!E) {
    // without snapping an outline can still be closed on its own ends
    const end = near(paths.flatMap((q, i) => (q.closed ? [] : [0, q.pts.length - 1].filter((j) => !(skip?.path === i && (skip.at !== "pt" || skip.i === j))).map((j) => q.pts[j]))), "point");
    if (end) return end;
  }
  if (!E) return { p: grid ? [Math.round(p[0] / grid) * grid, Math.round(p[1] / grid) * grid] : p, on: "", lines: [] };
  const s = near(own, "point") ?? near(E.corners, "corner") ?? near(paths.flatMap((q, i) => (skip?.path === i ? [] : Array.from({ length: segs(q) }, (_, j) => midOf(q, j)))), "middle") ?? near([[0, 0]], "origin");
  if (s) return s;
  const e = nearestEdge(E, p, r * 0.7);
  if (e) {
    // level with or straight over the last point when that is near too: where the edge crosses that line
    const c = E.chains[e.i];
    for (const k of from ? ([1, 0] as const) : []) {
      if (Math.abs(p[k] - from![k]) > r * 0.6) continue;
      let b: P | null = null, d = r;
      for (let j = 1; j < c.length; j++) {
        const f = (from![k] - c[j - 1][k]) / (c[j][k] - c[j - 1][k]);
        if (!(f >= 0 && f <= 1)) continue;
        const q: P = [c[j - 1][0] + f * (c[j][0] - c[j - 1][0]), c[j - 1][1] + f * (c[j][1] - c[j - 1][1])];
        q[k] = from![k];
        if (dist(q, p) < d) (d = dist(q, p)), (b = q);
      }
      if (b) return { p: b, on: k ? "level" : "upright", lines: [[from!, b]] };
      const q: P = k ? [p[0], from![1]] : [from![0], p[1]];
      return { p: q, on: k ? "level" : "upright", lines: [[from!, q]] };
    }
    return { p: e.at, on: "edge", lines: [] };
  }
  let [u, v] = grid ? [Math.round(p[0] / grid) * grid, Math.round(p[1] / grid) * grid] : p, on = grid ? "grid" : "";
  const lines: [P, P][] = [], a = [...(from ? [from] : []), ...own];
  const best = (k: 0 | 1) => {
    let b: P | null = null, d = r * 0.6;
    for (const q of a) if (Math.abs(q[k] - p[k]) < d - 1e-9) (d = Math.abs(q[k] - p[k])), (b = q);
    return b;
  };
  const x = best(0), y = best(1);
  if (x) (u = x[0]), (on = x === from ? "upright" : "in line");
  if (y) (v = y[1]), (on = y === from ? "level" : "in line");
  if (x) lines.push([x, [u, v]]);
  if (y) lines.push([y, [u, v]]);
  return { p: [u, v], on, lines };
}

/** what the sketch gives: one closed outline, or for a parting line its points from one side to the other. text: what is missing */
export function result(paths: Path[], outline: boolean): { pts: P[] } | { text: string } {
  const l = join(paths);
  if (!l.length) return { text: outline ? "Draw a closed outline." : "Draw the line, or place a level one." };
  if (outline) {
    if (l.length > 1) return { text: `${l.length} separate pieces: connect them, or delete what is not needed.` };
    const pts = flatten(l[0]);
    if (pts.length < 3) return { text: "The outline is not closed yet." };
    const area = Math.abs(pts.reduce((s, a, i) => s + a[0] * pts[(i + 1) % pts.length][1] - pts[(i + 1) % pts.length][0] * a[1], 0) / 2);
    return area < 0.01 ? { text: "The outline has no area." } : { pts };
  }
  const run = l.map((p) => {
    const q = flatten(p);
    return q[0][0] > q[q.length - 1][0] ? q.reverse() : q;
  });
  run.sort((a, b) => a[0][0] - b[0][0]);
  const pts = run.flat();
  if (l.some((p) => p.closed) || pts.some((p, i) => i && p[0] < pts[i - 1][0] - 0.05)) return { text: "The parting line may not turn back on itself." };
  return { pts };
}
