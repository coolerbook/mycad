// SPDX-License-Identifier: MIT
// Molding check of one part, from the mesh the viewer already has (exact face by face, no CAD kernel needed):
// the user gives a parting line (edges or a sketched line) and side slides; from those come the pull direction, the tool
// piece that forms each bit of surface, the draft against that piece's own direction, undercuts and wall thickness.
// Pure calculation: no three.js, no DOM (test/mold.test.ts runs it in node). Lengths in mm, angles in degrees.

export type V3 = [number, number, number];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: V3, b: V3, k = 1): V3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const neg = (a: V3): V3 => [-a[0], -a[1], -a[2]];
const DEG = 180 / Math.PI;

export const AXES: { id: string; dir: V3 }[] = [
  { id: "+X", dir: [1, 0, 0] },
  { id: "-X", dir: [-1, 0, 0] },
  { id: "+Y", dir: [0, 1, 0] },
  { id: "-Y", dir: [0, -1, 0] },
  { id: "+Z", dir: [0, 0, 1] },
  { id: "-Z", dir: [0, 0, -1] },
];
/** the nearest main axis when the direction is within `deg` of it, else the direction itself */
export function snapAxis(d: V3, deg = 1): V3 {
  const u = unit(d);
  const a = AXES.find((x) => dot(x.dir, u) > Math.cos(deg / DEG));
  return a ? [...a.dir] : u;
}
export function dirName(d: V3): string {
  const u = unit(d);
  const best = AXES.reduce((a, b) => (dot(b.dir, u) > dot(a.dir, u) ? b : a));
  const off = Math.acos(Math.min(1, dot(best.dir, u))) * DEG;
  return off < 0.05 ? best.id : `${best.id} tilted ${off.toFixed(1)}°`;
}

// ------------------------------------------------------------------ what the user sets
export type Parting =
  | { kind: "none" }
  | { kind: "edges"; edges: V3[] } // a point on each picked edge (survives a new mesh of the same part)
  | { kind: "plane"; at: V3; n: V3 } // a flat parting surface: a picked face or a height
  | { kind: "sketch"; view: V3; pts: V3[] }; // a line drawn looking along `view`; it runs on level past its ends
export type Region =
  | { kind: "auto" } // every undercut this direction can free
  | { kind: "edges"; edges: V3[] }
  | { kind: "outline"; pts: V3[] }; // closed outline drawn looking against the slide's direction
export type Slide = { id: string; dir: V3; region: Region; own?: boolean };
/** a lifter: a piece of the core that rises with the part and slips sideways (`dir`) out of an undercut inside. foot: its outline
 *  seen along the pull; it reaches from just below the undercut up to the part's inside. inside: it does not lean, but rises straight with
 *  the part and is pulled sideways once both are off the core. own: the direction is the user's and is never changed by the program.
 *  travel, bottom: the user's own, else worked out from the undercut */
export type Lifter = { id: string; dir: V3; foot: V3[]; by: "auto" | "edges" | "sketch"; edges?: V3[]; inside?: boolean; own?: boolean; travel?: number; bottom?: number };
export type Resin = { name: string; supplier: string; shrink: number | null };
export type Limits = { draft: number; wallMin: number; wallMax: number };
export type Setup = { pull: V3 | null; flip: boolean; parting: Parting; slides: Slide[]; lifters: Lifter[]; stroke: number | null; margin?: number; notches?: boolean; resin: Resin; limits: Limits; asked?: { slides?: boolean; lifters?: boolean } };

// ------------------------------------------------------------------ topology from the mesh
export type Chain = { id: number; faces: [number, number]; pts: V3[]; ends: [number, number]; len: number };
export type Topo = {
  pos: V3[];
  tri: Uint32Array;
  nrm: Float32Array; // 9 per triangle: a normal at each corner
  face: Int32Array;
  nf: number;
  chains: Chain[];
  lo: V3;
  hi: V3;
  diag: number;
  bvh: Bvh;
};

export type MeshIn = {
  positions: ArrayLike<number>;
  normals: ArrayLike<number>;
  indices: ArrayLike<number>;
  faces: { triStart: number; triCount: number }[];
};

/** matrix: column-major 4x4 (part -> design) */
export function buildTopo(b: MeshIn, m: number[]): Topo {
  const nv = b.positions.length / 3;
  const pos: V3[] = [];
  const map = new Map<string, number>();
  const id = new Uint32Array(nv);
  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  for (let i = 0; i < nv; i++) {
    const x = b.positions[i * 3], y = b.positions[i * 3 + 1], z = b.positions[i * 3 + 2];
    const k = `${Math.round(x * 2000)},${Math.round(y * 2000)},${Math.round(z * 2000)}`;
    let w = map.get(k);
    if (w === undefined) {
      w = pos.length;
      map.set(k, w);
      pos.push([m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]);
    }
    id[i] = w;
  }
  const T: number[] = [], N: number[] = [], F: number[] = [];
  const hasN = b.normals.length === b.positions.length;
  b.faces.forEach((f, fi) => {
    for (let t = f.triStart; t < f.triStart + f.triCount; t++) {
      const ix = [b.indices[t * 3], b.indices[t * 3 + 1], b.indices[t * 3 + 2]];
      if (det < 0) ix.reverse();
      const v = ix.map((i) => id[i]);
      const cr = cross(sub(pos[v[1]], pos[v[0]]), sub(pos[v[2]], pos[v[0]]));
      if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2] || len(cr) < 1e-12) continue;
      const g = unit(cr);
      T.push(...v);
      F.push(fi);
      for (const i of ix) {
        let n: V3 = g;
        if (hasN) {
          const x = b.normals[i * 3], y = b.normals[i * 3 + 1], z = b.normals[i * 3 + 2];
          const w = unit([m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z]);
          if (dot(w, g) > 0.5) n = w; // a bad normal at a cone tip or a sliver: the flat one is safer
        }
        N.push(...n);
      }
    }
  });
  const tri = Uint32Array.from(T), face = Int32Array.from(F);
  // seams: mesh edges between two faces
  const em = new Map<number, number[]>();
  const nW = pos.length;
  for (let t = 0; t < face.length; t++)
    for (let e = 0; e < 3; e++) {
      const a = tri[t * 3 + e], c = tri[t * 3 + ((e + 1) % 3)];
      const k = Math.min(a, c) * nW + Math.max(a, c);
      const l = em.get(k);
      if (l) l.push(face[t]);
      else em.set(k, [face[t]]);
    }
  type Seg = { a: number; b: number; key: string; f: [number, number]; used: boolean };
  const segs: Seg[] = [];
  const at = new Map<number, Seg[]>();
  for (const [k, fs] of em) {
    const f2 = fs.find((x) => x !== fs[0]);
    if (f2 === undefined) continue;
    const f: [number, number] = [Math.min(fs[0], f2), Math.max(fs[0], f2)];
    const s: Seg = { a: Math.floor(k / nW), b: k % nW, key: f.join("|"), f, used: false };
    segs.push(s);
    for (const n of [s.a, s.b]) {
      const l = at.get(n);
      if (l) l.push(s);
      else at.set(n, [s]);
    }
  }
  const chains: Chain[] = [];
  const walk = (s: Seg, from: number) => {
    // follow the seam away from node `from` until faces change or several seams meet
    const nodes: number[] = [];
    let cur = s, n = s.a === from ? s.b : s.a;
    for (;;) {
      nodes.push(n);
      const l = at.get(n)!;
      if (l.length !== 2) break;
      const nx = l[0] === cur ? l[1] : l[0];
      if (nx.used || nx.key !== cur.key) break;
      nx.used = true;
      cur = nx;
      n = nx.a === n ? nx.b : nx.a;
    }
    return nodes;
  };
  for (const s of segs) {
    if (s.used) continue;
    s.used = true;
    const f = walk(s, s.a);
    const closed = f[f.length - 1] === s.a;
    const nodes = closed ? [s.a, ...f] : [...walk(s, s.b).reverse(), ...f];
    const pts = nodes.map((n) => pos[n]);
    let L = 0;
    for (let i = 1; i < pts.length; i++) L += len(sub(pts[i], pts[i - 1]));
    chains.push({ id: chains.length, faces: s.f, pts, ends: [nodes[0], nodes[nodes.length - 1]], len: L });
  }
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of pos) for (let k = 0; k < 3; k++) (lo[k] = Math.min(lo[k], p[k])), (hi[k] = Math.max(hi[k], p[k]));
  return { pos, tri, nrm: Float32Array.from(N), face, nf: b.faces.length, chains, lo, hi, diag: len(sub(hi, lo)), bvh: new Bvh(pos, tri) };
}

const segDist = (p: V3, a: V3, b: V3) => {
  const d = sub(b, a);
  const t = Math.max(0, Math.min(1, dot(sub(p, a), d) / (dot(d, d) || 1)));
  return len(sub(p, add(a, d, t)));
};
export function nearestChain(T: Topo, p: V3): { id: number; d: number } {
  let id = -1, d = Infinity;
  for (const c of T.chains)
    for (let i = 1; i < c.pts.length; i++) {
      const e = segDist(p, c.pts[i - 1], c.pts[i]);
      if (e < d) (d = e), (id = c.id);
    }
  return { id, d };
}
/** a point on the edge itself, half way along: how a picked edge is remembered */
export function chainMid(c: Chain): V3 {
  let l = c.len / 2;
  for (let i = 1; i < c.pts.length; i++) {
    const s = len(sub(c.pts[i], c.pts[i - 1]));
    if (l <= s) return add(c.pts[i - 1], sub(c.pts[i], c.pts[i - 1]), l / (s || 1));
    l -= s;
  }
  return c.pts[0];
}
export const chainsAt = (T: Topo, pts: V3[]) => [...new Set(pts.map((p) => nearestChain(T, p)).filter((x) => x.id >= 0 && x.d < T.diag * 0.01).map((x) => x.id))];

// ------------------------------------------------------------------ loops of edges
export type LoopInfo = { closed: boolean; open: number[]; gap: number; normal: V3 | null; loops: V3[][] };
export function loopInfo(T: Topo, ids: number[]): LoopInfo {
  const deg = new Map<number, number>();
  for (const i of ids) for (const e of T.chains[i].ends) deg.set(e, (deg.get(e) || 0) + 1);
  const open = [...deg].filter(([, n]) => n % 2).map(([k]) => k);
  // string the edges together
  const left = new Set(ids), loops: V3[][] = [];
  let best: V3 = [0, 0, 0];
  while (left.size) {
    const start = [...left].find((i) => T.chains[i].ends.some((e) => open.includes(e))) ?? [...left][0];
    left.delete(start);
    const c0 = T.chains[start];
    const rev = !open.includes(c0.ends[0]) && open.includes(c0.ends[1]);
    const pts = rev ? [...c0.pts].reverse() : [...c0.pts];
    const first = rev ? c0.ends[1] : c0.ends[0];
    let end = rev ? c0.ends[0] : c0.ends[1];
    while (end !== first) {
      const nx = [...left].find((i) => T.chains[i].ends.includes(end));
      if (nx === undefined) break;
      left.delete(nx);
      const c = T.chains[nx];
      const fw = c.ends[0] === end;
      pts.push(...(fw ? c.pts : [...c.pts].reverse()).slice(1));
      end = fw ? c.ends[1] : c.ends[0];
    }
    loops.push(pts);
    let a: V3 = [0, 0, 0];
    for (let i = 0; i < pts.length; i++) a = add(a, cross(sub(pts[i], pts[0]), sub(pts[(i + 1) % pts.length], pts[0])), 0.5);
    if (len(a) > len(best)) best = a;
  }
  const L = ids.reduce((s, i) => s + T.chains[i].len, 0);
  // a line with next to no area has no direction of its own
  const normal = len(best) > 0.004 * L * L ? unit(best) : null;
  const gap = open.length === 2 ? len(sub(T.pos[open[0]], T.pos[open[1]])) : 0;
  return { closed: ids.length > 0 && !open.length, open, gap, normal, loops };
}

/** cheapest way along edges from node a to node b; leaving the level of the line costs extra */
function route(T: Topo, a: number, b: number, skip: Set<number>, up: V3, only?: Set<number>): number[] | null {
  const at = new Map<number, Chain[]>();
  for (const c of T.chains) for (const e of c.ends) (at.get(e) ?? at.set(e, []).get(e)!).push(c);
  const dist = new Map([[a, 0]]), via = new Map<number, [number, number]>(), done = new Set<number>();
  for (;;) {
    let n = -1, d = Infinity;
    for (const [k, v] of dist) if (!done.has(k) && v < d) (d = v), (n = k);
    if (n < 0) return null;
    if (n === b) break;
    done.add(n);
    for (const c of at.get(n) || []) {
      if (skip.has(c.id) || (only && !only.has(c.id)) || c.ends[0] === c.ends[1]) continue;
      const o = c.ends[0] === n ? c.ends[1] : c.ends[0];
      let rise = 0;
      for (let i = 1; i < c.pts.length; i++) rise += Math.abs(dot(sub(c.pts[i], c.pts[i - 1]), up));
      const w = d + c.len + 20 * rise;
      if (w < (dist.get(o) ?? Infinity)) dist.set(o, w), via.set(o, [n, c.id]);
    }
  }
  const out: number[] = [];
  for (let n = b; n !== a; n = via.get(n)![0]) out.push(via.get(n)![1]);
  return out;
}
/** joins the two loose ends of a line along the part's edges */
export function closeLine(T: Topo, ids: number[], up: V3): number[] | null {
  const L = loopInfo(T, ids);
  if (L.closed) return ids;
  if (L.open.length !== 2) return null;
  const r = route(T, L.open[0], L.open[1], new Set(ids), up);
  return r ? [...ids, ...r] : null;
}
/** edges where a face of the cavity meets a face of the core: where a parting line would naturally run */
export function meeting(T: Topo, r: Result): Set<number> {
  const w = new Float64Array(T.nf);
  for (let i = 0; i < r.piece.length; i++) {
    const p = r.pos.subarray(i * 9, i * 9 + 9);
    const a = len(cross([p[3] - p[0], p[4] - p[1], p[5] - p[2]], [p[6] - p[0], p[7] - p[1], p[8] - p[2]]));
    w[r.face[i]] += r.piece[i] === 0 ? a : r.piece[i] === 1 ? -a : 0;
  }
  return new Set(T.chains.filter((c) => w[c.faces[0]] * w[c.faces[1]] < 0).map((c) => c.id));
}
/** closed lines that go through one edge: first the one along `prefer` (see meeting), then the most level and longest */
export function loopsThrough(T: Topo, id: number, up: V3, prefer?: Set<number>): number[][] {
  const c = T.chains[id];
  if (c.ends[0] === c.ends[1]) return [[id]];
  const out: number[][] = [];
  const put = (l: number[] | null) => {
    if (!l || !loopInfo(T, l).closed) return;
    const k = [...l].sort((a, b) => a - b).join();
    if (!out.some((o) => [...o].sort((a, b) => a - b).join() === k)) out.push(l);
  };
  for (const f of c.faces) {
    // the outline of the face beside it that holds this edge
    const rim = T.chains.filter((x) => x.faces.includes(f));
    const got = [id], seen = new Set(got);
    let end = c.ends[1];
    while (end !== c.ends[0]) {
      const nx = rim.find((x) => !seen.has(x.id) && x.ends.includes(end));
      if (!nx) break;
      seen.add(nx.id);
      got.push(nx.id);
      end = nx.ends[0] === end ? nx.ends[1] : nx.ends[0];
    }
    put(got);
  }
  const r = route(T, c.ends[0], c.ends[1], new Set([id]), up);
  put(r && [id, ...r]);
  const rise = (l: number[]) => {
    let lo = Infinity, hi = -Infinity;
    for (const i of l) for (const p of T.chains[i].pts) (lo = Math.min(lo, dot(p, up))), (hi = Math.max(hi, dot(p, up)));
    return hi - lo;
  };
  const size = (l: number[]) => l.reduce((s, i) => s + T.chains[i].len, 0);
  out.sort((a, b) => 4 * rise(a) - size(a) - (4 * rise(b) - size(b)));
  if (prefer?.has(id)) {
    const q = route(T, c.ends[0], c.ends[1], new Set([id]), [0, 0, 0], prefer);
    const n = out.length;
    put(q && [id, ...q]);
    if (out.length > n) out.unshift(out.pop()!);
    else if (q) {
      const k = [id, ...q].sort((a, b) => a - b).join();
      out.sort((a, b) => +([...b].sort((x, y) => x - y).join() === k) - +([...a].sort((x, y) => x - y).join() === k));
    }
  }
  return out;
}

/** faces reachable from each other without crossing the given edges: a part number per face */
function split(T: Topo, ids: number[]): { of: Int32Array; n: number } {
  const cut = new Set(ids), adj: number[][] = Array.from({ length: T.nf }, () => []);
  for (const c of T.chains) if (!cut.has(c.id)) adj[c.faces[0]].push(c.faces[1]), adj[c.faces[1]].push(c.faces[0]);
  const of = new Int32Array(T.nf).fill(-1);
  const real = new Set(T.face);
  let n = 0;
  for (const f of real) {
    if (of[f] >= 0) continue;
    const todo = [f];
    of[f] = n;
    while (todo.length) for (const g of adj[todo.pop()!]) if (of[g] < 0) (of[g] = n), todo.push(g);
    n++;
  }
  return { of, n };
}

// ------------------------------------------------------------------ ray casting
class Bvh {
  private box: Float64Array;
  private a: Int32Array; // child index, or first triangle of a leaf
  private n: Int32Array; // 0 = inner node, else triangles in the leaf
  private P: Float64Array; // corner, edge 1, edge 2 per triangle, in leaf order
  private stack = new Int32Array(128);
  constructor(pos: V3[], tri: Uint32Array) {
    const nt = tri.length / 3;
    const ord = Int32Array.from({ length: nt }, (_, i) => i);
    const cen = new Float64Array(nt * 3), lo = new Float64Array(nt * 3), hi = new Float64Array(nt * 3);
    for (let t = 0; t < nt; t++)
      for (let k = 0; k < 3; k++) {
        const x = pos[tri[t * 3]][k], y = pos[tri[t * 3 + 1]][k], z = pos[tri[t * 3 + 2]][k];
        lo[t * 3 + k] = Math.min(x, y, z);
        hi[t * 3 + k] = Math.max(x, y, z);
        cen[t * 3 + k] = (x + y + z) / 3;
      }
    const box: number[] = [], a: number[] = [], n: number[] = [];
    const make = (s: number, e: number): number => {
      const me = a.length;
      a.push(0), n.push(0);
      const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c = [...b];
      for (let i = s; i < e; i++)
        for (let k = 0; k < 3; k++) {
          const t = ord[i] * 3 + k;
          b[k] = Math.min(b[k], lo[t]), (b[k + 3] = Math.max(b[k + 3], hi[t]));
          c[k] = Math.min(c[k], cen[t]), (c[k + 3] = Math.max(c[k + 3], cen[t]));
        }
      box.push(...b);
      if (e - s <= 4) {
        a[me] = s, (n[me] = e - s);
        return me;
      }
      const w = [c[3] - c[0], c[4] - c[1], c[5] - c[2]], k = w.indexOf(Math.max(...w));
      ord.subarray(s, e).sort((x, y) => cen[x * 3 + k] - cen[y * 3 + k]);
      const mid = (s + e) >> 1;
      make(s, mid); // the first child follows its parent directly
      a[me] = make(mid, e);
      return me;
    };
    if (nt) make(0, nt);
    this.box = Float64Array.from(box);
    this.a = Int32Array.from(a);
    this.n = Int32Array.from(n);
    this.P = new Float64Array(nt * 9);
    ord.forEach((t, i) => {
      const A = pos[tri[t * 3]];
      this.P.set([...A, ...sub(pos[tri[t * 3 + 1]], A), ...sub(pos[tri[t * 3 + 2]], A)], i * 9);
    });
  }
  /** distance to the nearest hit (Infinity = none); any: stop at the first one found. hitN gets the hit's normal */
  cast(o: V3, d: V3, any = false, hitN?: V3): number {
    if (!this.n.length) return Infinity;
    const { box, a, n, P, stack } = this;
    const ix = 1 / (d[0] || 1e-300), iy = 1 / (d[1] || 1e-300), iz = 1 / (d[2] || 1e-300);
    let best = Infinity, sp = 0, hit = -1;
    stack[sp++] = 0;
    while (sp) {
      const k = stack[--sp], b = k * 6;
      let t0 = (box[b] - o[0]) * ix, t1 = (box[b + 3] - o[0]) * ix, u0 = (box[b + 1] - o[1]) * iy, u1 = (box[b + 4] - o[1]) * iy;
      let near = Math.min(t0, t1), far = Math.max(t0, t1);
      near = Math.max(near, Math.min(u0, u1)), (far = Math.min(far, Math.max(u0, u1)));
      t0 = (box[b + 2] - o[2]) * iz, (t1 = (box[b + 5] - o[2]) * iz);
      near = Math.max(near, Math.min(t0, t1), 0), (far = Math.min(far, Math.max(t0, t1), best));
      if (near > far) continue;
      if (!n[k]) {
        stack[sp++] = a[k];
        stack[sp++] = k + 1;
        continue;
      }
      for (let i = a[k]; i < a[k] + n[k]; i++) {
        const p = i * 9;
        const e1x = P[p + 3], e1y = P[p + 4], e1z = P[p + 5], e2x = P[p + 6], e2y = P[p + 7], e2z = P[p + 8];
        const hx = d[1] * e2z - d[2] * e2y, hy = d[2] * e2x - d[0] * e2z, hz = d[0] * e2y - d[1] * e2x;
        const det = e1x * hx + e1y * hy + e1z * hz;
        if (Math.abs(det) < 1e-14) continue;
        const f = 1 / det, sx = o[0] - P[p], sy = o[1] - P[p + 1], sz = o[2] - P[p + 2];
        const u = f * (sx * hx + sy * hy + sz * hz);
        if (u < -1e-9 || u > 1 + 1e-9) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = f * (d[0] * qx + d[1] * qy + d[2] * qz);
        if (v < -1e-9 || u + v > 1 + 1e-9) continue;
        const t = f * (e2x * qx + e2y * qy + e2z * qz);
        if (t > 1e-7 && t < best) {
          best = t;
          hit = p;
          if (any) return t;
        }
      }
    }
    if (hitN && hit >= 0) {
      const g = unit(cross([P[hit + 3], P[hit + 4], P[hit + 5]], [P[hit + 6], P[hit + 7], P[hit + 8]]));
      hitN[0] = g[0], (hitN[1] = g[1]), (hitN[2] = g[2]);
    }
    return best;
  }
}

// ------------------------------------------------------------------ the surface in small pieces
type Bit = { p: [V3, V3, V3]; n: [V3, V3, V3]; face: number; from: number };
export type Surface = { bits: Bit[]; wall: Float32Array; nominal: number };

const mid = (a: V3, b: V3): V3 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
const lerp = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const cenOf = (b: Bit): V3 => [(b.p[0][0] + b.p[1][0] + b.p[2][0]) / 3, (b.p[0][1] + b.p[1][1] + b.p[2][1]) / 3, (b.p[0][2] + b.p[1][2] + b.p[2][2]) / 3];
const nrmOf = (b: Bit): V3 => unit(add(add(b.n[0], b.n[1]), b.n[2]));
const areaOf = (b: Bit) => len(cross(sub(b.p[1], b.p[0]), sub(b.p[2], b.p[0]))) / 2;

/** area-weighted value below which the share q of the area lies */
function quantile(v: [number, number][], q: number): number {
  if (!v.length) return 0;
  v.sort((a, b) => a[0] - b[0]);
  const tot = v.reduce((s, x) => s + x[1], 0);
  let s = 0;
  for (const x of v) if ((s += x[1]) >= q * tot) return x[0];
  return v[v.length - 1][0];
}

/** cuts the surface fine enough to colour it, and measures the wall under every piece (independent of the tool setup) */
export function prepare(T: Topo): Surface {
  const bits: Bit[] = [];
  const nt = T.face.length;
  const max = T.diag / (nt > 40000 ? 15 : 45);
  for (let t = 0; t < nt; t++) {
    const c = (k: number): V3 => [T.nrm[t * 9 + k * 3], T.nrm[t * 9 + k * 3 + 1], T.nrm[t * 9 + k * 3 + 2]];
    const todo: Bit[] = [{ p: [T.pos[T.tri[t * 3]], T.pos[T.tri[t * 3 + 1]], T.pos[T.tri[t * 3 + 2]]], n: [c(0), c(1), c(2)], face: T.face[t], from: 0 }];
    while (todo.length) {
      const b = todo.pop()!;
      const l = [0, 1, 2].map((i) => len(sub(b.p[(i + 1) % 3], b.p[i])));
      const i = l.indexOf(Math.max(...l));
      if (l[i] <= max || bits.length > 150000) {
        b.from = bits.length;
        bits.push(b);
        continue;
      }
      const j = (i + 1) % 3, k = (i + 2) % 3, m = mid(b.p[i], b.p[j]), mn = unit(add(b.n[i], b.n[j]));
      todo.push({ p: [b.p[i], m, b.p[k]], n: [b.n[i], mn, b.n[k]], face: b.face, from: 0 });
      todo.push({ p: [m, b.p[j], b.p[k]], n: [mn, b.n[j], b.n[k]], face: b.face, from: 0 });
    }
  }
  // Wall: straight through the part, limited by the largest ball that fits under the surface (a ray into the rim of a wall
  // would run down its whole height). Near an outer edge the ball shrinks to nothing, so the face's own typical ball is the floor.
  const thru = new Float32Array(bits.length), ball = new Float32Array(bits.length);
  const per: [number, number][][] = Array.from({ length: T.nf }, () => []);
  const eps = Math.max(1e-3, T.diag * 1e-5);
  const cones = [Math.PI / 6, Math.PI / 4].map((a) => [Math.cos(a), Math.sin(a)]);
  bits.forEach((b, i) => {
    const c = cenOf(b), g = unit(cross(sub(b.p[1], b.p[0]), sub(b.p[2], b.p[0])));
    const o = add(c, g, -eps), d = neg(g);
    const t0 = T.bvh.cast(o, d) + eps;
    const u = unit(cross(g, Math.abs(g[0]) < 0.7 ? [1, 0, 0] : [0, 1, 0])), v = cross(g, u);
    let D = t0;
    for (const [co, si] of cones)
      for (let k = 0; k < 8; k++) {
        const a = (k * Math.PI) / 4;
        D = Math.min(D, T.bvh.cast(o, add(add([d[0] * co, d[1] * co, d[2] * co], u, Math.cos(a) * si), v, Math.sin(a) * si)) / co);
      }
    thru[i] = t0;
    ball[i] = D;
    if (isFinite(D)) per[b.face].push([D, areaOf(b)]);
  });
  const floor = per.map((v) => quantile(v, 0.8));
  const wall = new Float32Array(bits.length);
  const all: [number, number][] = [];
  bits.forEach((b, i) => {
    const w = Math.min(thru[i], Math.max(ball[i], floor[b.face]));
    wall[i] = isFinite(w) ? w : 0;
    if (wall[i] > 0) all.push([wall[i], areaOf(b)]);
  });
  return { bits, wall, nominal: quantile(all, 0.5) };
}

/** cuts a piece where the function with these corner values is zero */
function cut(b: Bit, f: number[], out: Bit[]) {
  const e = 1e-6;
  const pos = f.map((x) => x > e), ne = f.map((x) => x < -e);
  if (!pos.some(Boolean) || !ne.some(Boolean)) return void out.push(b);
  const P: { p: V3; n: V3; s: number }[] = [];
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    P.push({ p: b.p[i], n: b.n[i], s: pos[i] ? 1 : ne[i] ? -1 : 0 });
    if ((pos[i] && ne[j]) || (ne[i] && pos[j])) {
      const t = f[i] / (f[i] - f[j]);
      P.push({ p: lerp(b.p[i], b.p[j], t), n: unit(lerp(b.n[i], b.n[j], t)), s: 0 });
    }
  }
  for (const s of [1, -1]) {
    const q = P.filter((x) => x.s === s || x.s === 0);
    for (let i = 2; i < q.length; i++) out.push({ p: [q[0].p, q[i - 1].p, q[i].p], n: [q[0].n, q[i - 1].n, q[i].n], face: b.face, from: b.from });
  }
}

// ------------------------------------------------------------------ parting line and pull direction
/** two directions across `d`, along the main axes when d is one */
export function across(d: V3): [V3, V3] {
  const u = unit(cross(Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0], d));
  return [u, cross(d, u)];
}
/** the direction a parting line asks for (its own normal), or null when it does not say */
export function lineNormal(T: Topo, p: Parting): V3 | null {
  if (p.kind === "plane") return unit(p.n);
  if (p.kind === "edges") {
    const ids = chainsAt(T, p.edges), n = loopInfo(T, ids).normal;
    // a line that is level for the most part but climbs over an opening leans a little: take the main axis it is level to
    const a = n && AXES.find((x) => dot(x.dir, n) > Math.cos(15 / DEG));
    if (!a) return n;
    let all = 0, flat = 0;
    for (const i of ids)
      for (let k = 1; k < T.chains[i].pts.length; k++) {
        const d = sub(T.chains[i].pts[k], T.chains[i].pts[k - 1]), l = len(d);
        all += l;
        if (Math.abs(dot(d, a.dir)) < 0.01 * l) flat += l;
      }
    return flat > 0.5 * all ? [...a.dir] : n;
  }
  if (p.kind === "sketch" && p.pts.length > 1) {
    let a = p.pts[0], b = p.pts[1], best = 0;
    for (const x of p.pts) for (const y of p.pts) if (len(sub(x, y)) > best) (best = len(sub(x, y))), (a = x), (b = y);
    // a line with level pieces is a level line with steps in it: the steps do not tilt the mold
    const run = unit(sub(b, a));
    let flat = 0;
    for (let i = 1, r = run; i < p.pts.length; i++) {
      const d = sub(p.pts[i], p.pts[i - 1]), l = len(d);
      if (l > Math.max(flat, 1e-6) && Math.abs(dot(d, run)) > 0.7 * l && AXES.some((x) => dot(x.dir, d) > Math.cos(0.5 / DEG) * l)) {
        flat = l;
        a = p.pts[i - 1];
        b = dot(d, r) > 0 ? p.pts[i] : add(a, d, -1);
      }
    }
    const n = cross(sub(b, a), p.view);
    return len(n) > 1e-6 ? unit(n) : null;
  }
  return null;
}
/** height of a sketched line under the point at u (level past its ends) */
function heightAt(H: [number, number][], u: number) {
  if (u <= H[0][0]) return H[0][1];
  for (let i = 1; i < H.length; i++) if (u <= H[i][0]) return H[i - 1][1] + ((H[i][1] - H[i - 1][1]) * (u - H[i - 1][0])) / (H[i][0] - H[i - 1][0] || 1e-9);
  return H[H.length - 1][1];
}
const profile = (pts: V3[], U: V3, D: V3) => pts.map((p) => [dot(p, U), dot(p, D)] as [number, number]).sort((a, b) => a[0] - b[0]);

function inPoly(poly: [number, number][], x: number, y: number) {
  let r = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++)
    if (poly[i][1] > y !== poly[j][1] > y && x < ((poly[j][0] - poly[i][0]) * (y - poly[i][1])) / (poly[j][1] - poly[i][1]) + poly[i][0]) r = !r;
  return r;
}
/** the part of a direction that is square to the pull */
export const flat = (d: V3, D: V3): V3 => {
  const w = add(d, D, -dot(d, D));
  return len(w) > 1e-6 ? unit(w) : across(D)[0];
};
/** a direction as two angles: turned round `up`, and raised towards it */
export function toAngles(d: V3, up: V3): [number, number] {
  const u = unit(d), [a, b] = across(up), z = Math.max(-1, Math.min(1, dot(u, up)));
  return [Math.abs(z) > 0.99999 ? 0 : Math.atan2(dot(u, b), dot(u, a)) * DEG, Math.asin(z) * DEG];
}
export function fromAngles(turn: number, tilt: number, up: V3): V3 {
  const [a, b] = across(up), c = Math.cos(tilt / DEG);
  return snapAxis(add(add([a[0] * c * Math.cos(turn / DEG), a[1] * c * Math.cos(turn / DEG), a[2] * c * Math.cos(turn / DEG)], b, c * Math.sin(turn / DEG)), up, Math.sin(tilt / DEG)), 0.001);
}
/** an insert outlined from the side it faces: as wide and as low as drawn, as deep as what it has to free (or the surface there) */
export function footSeen(T: Topo, r: Result, dir: V3, pts: V3[]): { foot: V3[]; bottom: number } | null {
  const D = r.pull, w = flat(dir, D), v = cross(D, w), poly = pts.map((p) => [dot(p, v), dot(p, D)] as [number, number]);
  const deep: V3[] = [], skin: V3[] = [];
  for (let i = 0; i < r.piece.length; i++) {
    const p = [0, 3, 6].map((k): V3 => [r.pos[i * 9 + k], r.pos[i * 9 + k + 1], r.pos[i * 9 + k + 2]]);
    const c = add(add([p[0][0] / 3, p[0][1] / 3, p[0][2] / 3], p[1], 1 / 3), p[2], 1 / 3), n = unit([r.nrm[i * 9], r.nrm[i * 9 + 1], r.nrm[i * 9 + 2]]);
    if (!inPoly(poly, dot(c, v), dot(c, D)) || !ownSide(T, c, neg(w)) || dot(n, w) < REL) continue;
    if (r.under[i] || r.pieces[r.piece[i]].kind === "lifter") deep.push(...p);
    else if (r.piece[i] === 1 && dot(n, w) > 0.5) skin.push(...p);
  }
  const use = deep.length ? deep : skin;
  if (!use.length) return null;
  const W = use.map((p) => dot(p, w)), V = poly.map((p) => p[0]), bottom = Math.min(...poly.map((p) => p[1]));
  const at = (x: number, y: number): V3 => add(add([w[0] * x, w[1] * x, w[2] * x], v, y), D, bottom);
  return { foot: footRound(D, w, [at(Math.min(...W), Math.min(...V)), at(Math.max(...W), Math.max(...V))], LIFTER_THICK, 0), bottom };
}
/** a slide comes from its own side of the part: it does not reach through one wall and across the inside to the other */
function ownSide(T: Topo, c: V3, d: V3) {
  let far = -Infinity, near = Infinity;
  for (let i = 0; i < 8; i++) {
    const h = dot([i & 1 ? T.lo[0] : T.hi[0], i & 2 ? T.lo[1] : T.hi[1], i & 4 ? T.lo[2] : T.hi[2]], d);
    (far = Math.max(far, h)), (near = Math.min(near, h));
  }
  return far - dot(c, d) < 0.55 * (far - near);
}
// a little off the surface: on a curved wall the flat mesh pieces stand in each other's way by the accuracy of the mesh
// (0.1 mm on a wall that runs along the way, where a mesh step of a few hundredths would lock the whole wall below it)
const openTo = (T: Topo, c: V3, n: V3, d: V3, eps: number) =>
  T.bvh.cast(add(c, n, 3 * eps), d, true) === Infinity || (Math.abs(dot(n, d)) < 0.02 && T.bvh.cast(add(c, n, Math.max(0.1, 3 * eps)), d, true) === Infinity);

/** main axis with the least surface that neither way frees, Z first when it is as good */
export function guessPull(T: Topo, S: Surface): V3 {
  const step = Math.max(1, Math.floor(S.bits.length / 1500)), eps = Math.max(0.01, T.diag * 1e-4);
  let best: V3 = [0, 0, 1], bv = Infinity;
  for (const d of [[0, 0, 1], [0, 1, 0], [1, 0, 0]] as V3[]) {
    let bad = 0, tot = 0;
    for (let i = 0; i < S.bits.length; i += step) {
      const b = S.bits[i], a = areaOf(b), c = cenOf(b), n = nrmOf(b), z = dot(n, d);
      tot += a;
      if (!(z > -0.01 && openTo(T, c, n, d, eps)) && !(z < 0.01 && openTo(T, c, n, neg(d), eps))) bad += a;
    }
    if (bad / tot < bv - 0.01) (bv = bad / tot), (best = d);
  }
  return best;
}

// ------------------------------------------------------------------ the check
export type Finding = {
  kind: "undercut" | "draft" | "thin" | "thick";
  title: string;
  detail: string;
  at: V3;
  look: V3; // from the part towards the viewer
  area: number;
  faces: number[];
  slide?: V3; // a slide this way would free it
  bits: number[]; // its pieces of surface
  piece: number; // the tool piece that forms it
};
export type LifterInfo = {
  id: string;
  area: number; // undercut it frees
  depth: number; // how far the undercut goes under
  travel: number; // sideways, with clearance
  stroke: number; // of the ejection
  angle: number; // degrees
  room: number; // free way behind the undercut
  size: V3; // along its travel, across, along the pull
  low: number; // its lower end, along the pull
  inside: boolean;
  state: "ok" | "check" | "bad";
  note: string;
};
export type Result = {
  pull: V3;
  from: "line" | "set" | "guess";
  pieces: { name: string; kind: "cavity" | "core" | "slide" | "lifter"; dir: V3; area: number }[];
  pos: Float32Array;
  nrm: Float32Array;
  face: Int32Array;
  piece: Int16Array; // index in pieces
  draft: Float32Array; // degrees against the piece's own direction
  under: Uint8Array;
  need: Uint8Array; // the faces a marked slide must form: undercuts without it, or faces square to it (not a rim it merely can reach)
  wall: Float32Array;
  nominal: number;
  line: number[]; // the parting line on the part, as segments
  slideWalls: { id: string; tris: number[] }[]; // the shut-off faces a sketched outline makes
  sheet: number[]; // the parting surface of a sketched line, as triangles
  profile: { u: V3; h: [number, number][] } | null; // the same line: its height along the pull at each place along u
  notes: string[];
  lifters: LifterInfo[];
  findings: Finding[];
  totals: { undercut: number; draft: number; thin: number; thick: number };
};

export const MARGIN = 100; // the mold box stands out this much past the part on every side, unless the user says otherwise
export const CLEAR = 2; // a lifter or slide goes this much further than the undercut is deep
export const LIFTER_THICK = 8; // the least body of a lifter behind the undercut
const REL = -Math.sin(0.5 / DEG); // a wall may lean back this much before it counts as an undercut (mesh accuracy)

export function analyse(T: Topo, S: Surface, setup: Setup): Result {
  const eps = Math.max(0.01, T.diag * 1e-4);
  const notes: string[] = [];
  let P = setup.parting;
  if (P.kind === "plane") {
    const [a, b] = across(unit(P.n));
    P = { kind: "sketch", view: b, pts: [add(P.at, a, -T.diag), add(P.at, a, T.diag)] };
  }
  // --- direction
  let from: Result["from"] = "guess";
  let D: V3;
  const ln = lineNormal(T, setup.parting);
  if (setup.pull) (D = unit(setup.pull)), (from = "set");
  else if (ln) (D = snapAxis(ln, 1)), (from = "line");
  else D = guessPull(T, S);
  // which way is the outside: the cavity forms the outer, mostly closed side
  const lateral = (d: V3) => {
    const [u, v] = across(d);
    return Array.from({ length: 8 }, (_, k) => add([u[0] * Math.cos((k * Math.PI) / 4), u[1] * Math.cos((k * Math.PI) / 4), u[2] * Math.cos((k * Math.PI) / 4)], v, Math.sin((k * Math.PI) / 4)));
  };
  let L = lateral(D);
  const seesOut = (c: V3, n: V3) => {
    let ok = 0, all = 0;
    for (const r of L) if (dot(n, r) > -0.05) all++, openTo(T, c, n, r, eps) && ok++;
    return all ? ok / all : 0;
  };
  if (from !== "set") {
    const step = Math.max(1, Math.floor(S.bits.length / 2000));
    let up = 0;
    for (let i = 0; i < S.bits.length; i += step) {
      const b = S.bits[i], n = nrmOf(b), z = dot(n, D);
      if (Math.abs(z) > 0.5 && seesOut(cenOf(b), n) > 0.35) up += areaOf(b) * Math.sign(z);
    }
    if (up < 0) D = neg(D);
  }
  if (setup.flip) D = neg(D);
  L = lateral(D);

  // --- cut the surface along sketched lines
  let bits = S.bits;
  let side: (b: Bit, c: V3, n: V3) => number = () => 0; // +1 cavity side of the line, -1 core side, 0 no line
  let cutBy: Set<number> | null = null; // the picked edges
  let strict: Int8Array | null = null; // the line separates the faces cleanly: side per face
  const line: number[] = [];
  let sheet: number[] = [];
  let profileOf: Result["profile"] = null;
  const [bu] = across(D);
  if (P.kind === "sketch" && P.pts.length) {
    const c0 = cross(D, P.view);
    const U = len(c0) > 0.05 ? unit(c0) : bu;
    const H = profile(P.pts, U, D);
    for (let i = 1; i < H.length; i++) if (H[i][0] - H[i - 1][0] < 1e-3) H[i][0] = H[i - 1][0] + 1e-3; // a step straight up
    profileOf = { u: U, h: H };
    for (const [u] of H.slice(1, -1).length ? H : []) {
      const nx: Bit[] = [];
      for (const b of bits) cut(b, b.p.map((p) => dot(p, U) - u), nx);
      bits = nx;
    }
    const h = (p: V3) => dot(p, D) - heightAt(H, dot(p, U));
    const nx: Bit[] = [];
    for (const b of bits) cut(b, b.p.map(h), nx);
    bits = nx;
    side = (_b, c, n) => (Math.abs(h(c)) < 1e-4 ? Math.sign(dot(n, D)) || 1 : Math.sign(h(c)));
    // the parting surface: the line carried through along the view
    const W = unit(cross(U, D));
    const span = (k: V3) => {
      const c = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => dot([i & 1 ? T.lo[0] : T.hi[0], i & 2 ? T.lo[1] : T.hi[1], i & 4 ? T.lo[2] : T.hi[2]], k));
      const m = T.diag * 0.12;
      return [Math.min(...c) - m, Math.max(...c) + m];
    };
    const [u0, u1] = span(U), [w0, w1] = span(W);
    const us = [u0, ...H.map((x) => x[0]).filter((u) => u > u0 && u < u1), u1];
    const pt = (u: number, w: number): V3 => add(add([U[0] * u, U[1] * u, U[2] * u], D, heightAt(H, u)), W, w);
    for (let i = 1; i < us.length; i++) {
      const a = pt(us[i - 1], w0), b = pt(us[i], w0), c = pt(us[i], w1), d = pt(us[i - 1], w1);
      sheet.push(...a, ...b, ...c, ...a, ...c, ...d);
    }
  } else if (P.kind === "edges" && P.edges.length) {
    const ids = chainsAt(T, P.edges), info = loopInfo(T, ids);
    if (ids.length < P.edges.length) notes.push("Some picked edges are no longer on the part. Check the parting line.");
    for (const i of ids) for (let k = 1; k < T.chains[i].pts.length; k++) line.push(...T.chains[i].pts[k - 1], ...T.chains[i].pts[k]);
    if (!info.closed) notes.push("The parting line does not close yet, so the sides are judged by its height.");
    cutBy = new Set(ids);
    const sp = split(T, ids);
    if (info.closed && sp.n >= 2) {
      // which side each separated part of the surface is on: by its area above or below the line
      const w = new Float64Array(sp.n);
      for (const b of bits) w[sp.of[b.face]] += areaOf(b) * (dot(nrmOf(b), D) + 0.2 * Math.sign(nearest(info.loops, cenOf(b), D)));
      if (w.some((x) => x > 0) && w.some((x) => x < 0)) strict = Int8Array.from(sp.of, (k) => (k < 0 ? 0 : w[k] >= 0 ? 1 : -1));
    } else if (info.closed) notes.push("Openings in the part join its two sides, so the faces there go to the half that can leave them. To set a shut-off yourself, add the edge of the opening to the line.");
    side = (_b, c, n) => {
      const h = nearest(info.loops, c, D);
      return Math.abs(h) < 0.02 ? Math.sign(dot(n, D)) || 1 : Math.sign(h);
    };
  }

  // --- slide outlines
  const slideWalls: Result["slideWalls"] = [];
  const outline = setup.slides.map((s) => {
    if (s.region.kind !== "outline" || s.region.pts.length < 3) return null;
    const [u, v] = across(s.dir);
    const poly = s.region.pts.map((p) => [dot(p, u), dot(p, v)] as [number, number]);
    const nx: Bit[] = [];
    let cur = bits;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const n = [a[1] - b[1], b[0] - a[0]], l = Math.hypot(n[0], n[1]) || 1;
      const lo = [Math.min(a[0], b[0]), Math.min(a[1], b[1])], hi = [Math.max(a[0], b[0]), Math.max(a[1], b[1])];
      const o: Bit[] = [];
      for (const t of cur) {
        const q = t.p.map((p) => [dot(p, u), dot(p, v)]);
        const off = [0, 1].some((k) => Math.max(...q.map((x) => x[k])) < lo[k] - 1e-6 || Math.min(...q.map((x) => x[k])) > hi[k] + 1e-6);
        if (off || dot(nrmOf(t), s.dir) < -0.05) o.push(t);
        else cut(t, q.map((x) => ((x[0] - a[0]) * n[0] + (x[1] - a[1]) * n[1]) / l), o);
      }
      cur = o;
    }
    nx.push(...cur);
    bits = nx;
    const inside = (p: V3) => {
      return inPoly(poly, dot(p, u), dot(p, v));
    };
    return { inside, poly, u, v };
  });

  // --- lifter outlines, seen along the pull
  const feet = setup.lifters.map((l) => {
    const w = flat(l.dir, D), v = cross(D, w), d = unit(l.dir);
    const poly = l.foot.map((p) => [dot(p, w), dot(p, v)] as [number, number]);
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], n = [a[1] - b[1], b[0] - a[0]], k = Math.hypot(n[0], n[1]) || 1;
      const lo = [Math.min(a[0], b[0]), Math.min(a[1], b[1])], hi = [Math.max(a[0], b[0]), Math.max(a[1], b[1])];
      const o: Bit[] = [];
      for (const t of bits) {
        const q = t.p.map((p) => [dot(p, w), dot(p, v)]);
        const off = [0, 1].some((k) => Math.max(...q.map((x) => x[k])) < lo[k] - 1e-6 || Math.min(...q.map((x) => x[k])) > hi[k] + 1e-6);
        if (off || dot(nrmOf(t), D) > 0.05) o.push(t);
        else cut(t, q.map((x) => ((x[0] - a[0]) * n[0] + (x[1] - a[1]) * n[1]) / k), o);
      }
      bits = o;
    }
    return { w, v, d, poly, inside: (p: V3) => inPoly(poly, dot(p, w), dot(p, v)) };
  });

  // --- which piece forms each bit
  const N = bits.length;
  const C = bits.map(cenOf), Nn = bits.map(nrmOf), A = bits.map(areaOf);
  const frees = (i: number, d: V3) => dot(Nn[i], d) >= REL && openTo(T, C[i], Nn[i], d, eps);
  const pulls = (i: number, d: V3) => ownSide(T, C[i], d) && frees(i, d);
  const sd = new Int8Array(N);
  const ol = (setup.parting as { outline?: V3[] }).outline;
  const rim = setup.parting.kind === "plane" && ol && ol.length >= 3 ? (() => {
    const [u, v] = across(D), poly = ol.map((p) => [dot(p, u), dot(p, v)] as [number, number]);
    return (c: V3) => inPoly(poly, dot(c, u), dot(c, v));
  })() : null;
  const grp = new Map<number, number[]>();
  for (let i = 0; i < N; i++) {
    sd[i] = side(bits[i], C[i], Nn[i]);
    // a face above a flat parting line that faces down, inside the part's closed outline and open below (the roof of a notch in the
    // rim): the core reaches up through the opening and forms it, as the mold blocks build it (the parting line steps up round it)
    if (sd[i] > 0 && rim && dot(Nn[i], D) <= -REL && rim(C[i]) && openTo(T, C[i], Nn[i], neg(D), eps)) sd[i] = -1;
    const k = bits[i].face * 3 + sd[i] + 1;
    const g = grp.get(k);
    if (g) g.push(i);
    else grp.set(k, [i]);
  }
  const pieces: Result["pieces"] = [
    { name: "Cavity", kind: "cavity", dir: D, area: 0 },
    { name: "Core", kind: "core", dir: neg(D), area: 0 },
    ...setup.slides.map((s, i) => ({ name: `Slide ${i + 1} (${dirName(s.dir)})`, kind: "slide" as const, dir: unit(s.dir), area: 0 })),
    ...feet.map((f, i) => ({ name: `${setup.lifters[i].inside ? "Inside slide" : "Lifter"} ${i + 1} (${dirName(f.d)})`, kind: "lifter" as const, dir: f.d, area: 0 })),
  ];
  let piece = new Int16Array(N), under = new Uint8Array(N);
  const freeUp = new Uint8Array(N), freeDn = new Uint8Array(N);
  // a face so low and so steep that it hides less than 0.02 mm (a corner blend across a split draft's widest line) traps nothing
  const tall = new Float64Array(T.nf * 2);
  for (let f = 0; f < T.nf; f++) (tall[2 * f] = Infinity), (tall[2 * f + 1] = -Infinity);
  for (let t = 0; t < T.face.length; t++)
    for (let k = 0; k < 3; k++) {
      const h = dot(T.pos[T.tri[3 * t + k]], D), f = T.face[t];
      (tall[2 * f] = Math.min(tall[2 * f], h)), (tall[2 * f + 1] = Math.max(tall[2 * f + 1], h));
    }
  const flatAt = setup.parting.kind === "plane" ? dot(setup.parting.at, D) : null;
  const slight = (i: number) => {
    // the same for the strip of a taller face that runs a hair past a flat parting line
    const past = flatAt == null ? Infinity : Math.max(...bits[i].p.map((p) => Math.abs(dot(p, D) - flatAt)));
    const h = Math.min(past, tall[2 * bits[i].face + 1] - tall[2 * bits[i].face]), z = Math.abs(dot(Nn[i], D));
    return h < 0.3 && z < 0.1 && h * z < 0.02;
  };
  for (let i = 0; i < N; i++) {
    const s = slight(i);
    (freeUp[i] = +(s || frees(i, D))), (freeDn[i] = +(s || frees(i, pieces[1].dir)));
  }
  const assign = (byLine: boolean) => {
    const pc = new Int16Array(N), un = new Uint8Array(N);
    let bad = 0;
    for (const g of grp.values()) {
      const s = sd[g[0]];
      let k: number;
      if (byLine) k = strict![bits[g[0]].face] > 0 ? 0 : 1;
      else {
        let a = 0, fu = 0, fd = 0, z = 0;
        for (const i of g) (a += A[i]), (fu += freeUp[i] * A[i]), (fd += freeDn[i] * A[i]), (z += A[i] * dot(Nn[i], D));
        const u = fu / a > 0.6, d = fd / a > 0.6;
        const st = Math.max(1, Math.floor(g.length / 24));
        let o = 0, n = 0;
        for (let j = 0; j < g.length; j += st) (o += seesOut(C[g[j]], Nn[g[j]])), n++;
        const outer = o / n > 0.35;
        if (outer && s) k = s > 0 ? 0 : 1; // the outside follows the line
        else if (u && d) k = outer ? 0 : 1;
        else if (u || d) k = u ? 0 : 1;
        else k = fu === fd ? (z >= 0 ? 0 : 1) : fu > fd ? 0 : 1;
      }
      for (const i of g) (pc[i] = k), (un[i] = (k ? freeDn[i] : freeUp[i]) ? 0 : 1), (bad += un[i] * A[i]);
    }
    return { pc, un, bad };
  };
  let as = assign(false);
  if (cutBy) {
    // the wall of an opening that reaches the core without crossing the line is the core's to shut off, when only the core gets out of it
    const next: number[][] = Array.from({ length: T.nf }, () => []);
    for (const c of T.chains) if (!cutBy.has(c.id)) next[c.faces[0]].push(c.faces[1]), next[c.faces[1]].push(c.faces[0]);
    const mine = Array.from({ length: T.nf }, () => [0, 0, 0, 0]); // area, core's, free down, free up
    for (let i = 0; i < N; i++) {
      const m = mine[bits[i].face];
      (m[0] += A[i]), (m[1] += as.pc[i] * A[i]), (m[2] += freeDn[i] * A[i]), (m[3] += freeUp[i] * A[i]);
    }
    const core = mine.map((m) => m[0] > 0 && m[1] > 0.5 * m[0]);
    const todo = core.flatMap((c, f) => (c ? [f] : []));
    while (todo.length)
      for (const f of next[todo.pop()!]) {
        const m = mine[f];
        if (core[f] || m[2] < 0.6 * m[0] || m[3] > 0.4 * m[0]) continue;
        core[f] = true;
        todo.push(f);
        for (let i = 0; i < N; i++) if (bits[i].face === f) (as.bad += ((1 - freeDn[i]) - as.un[i]) * A[i]), (as.pc[i] = 1), (as.un[i] = 1 - freeDn[i]);
      }
  }
  if (strict) {
    // the line cuts the surface in two. That is the split the user drew, unless it only rounds off a rim and leaves
    // the inside stuck to the cavity: then the line is read as the outside's line
    const l = assign(true);
    if (l.bad <= as.bad + 0.02 * A.reduce((x, y) => x + y, 0)) as = l;
  }
  (piece = as.pc), (under = as.un);
  const need = new Uint8Array(N);

  // --- slides: what the user marked first, then "auto" slides take the undercuts they can free
  setup.slides.forEach((s, si) => {
    const d = pieces[si + 2].dir;
    let take: ((i: number) => boolean) | null = null;
    if (s.region.kind === "edges") {
      const ids = chainsAt(T, s.region.edges);
      const sp = split(T, ids);
      const ar = new Float64Array(sp.n);
      for (let i = 0; i < N; i++) ar[sp.of[bits[i].face]] += A[i];
      const big = ar.indexOf(Math.max(...ar));
      if (sp.n < 2) notes.push(`Slide ${si + 1}: its edges do not close round an area yet.`);
      else take = (i) => sp.of[bits[i].face] !== big;
    } else if (outline[si]) {
      const o = outline[si]!;
      // what the core already forms stays with it: a slide does not reach through a window to the far wall
      // and a face its half already frees stays with it unless it faces the slide more than the pull (a side wall square to the
      // slide, or the top of a rounded rim, is not the slide's)
      take = (i) => (piece[i] !== 1 || !!under[i]) && o.inside(C[i]) && frees(i, d) && (!!under[i] || dot(Nn[i], d) > Math.abs(dot(Nn[i], D)));
    }
    if (take) {
      let lo = Infinity;
      for (let i = 0; i < N; i++)
        if (take(i)) (need[i] = +(!!under[i] || dot(Nn[i], d) > 0.95)), (piece[i] = si + 2), (under[i] = frees(i, d) ? 0 : 1), (lo = Math.min(lo, ...bits[i].p.map((p) => dot(p, d))));
      const o = outline[si];
      if (o && isFinite(lo)) {
        const top = Math.max(...[T.lo, T.hi].map((p) => dot(p, d)), dot([d[0] > 0 ? T.hi[0] : T.lo[0], d[1] > 0 ? T.hi[1] : T.lo[1], d[2] > 0 ? T.hi[2] : T.lo[2]], d)) + T.diag * 0.12;
        const pt = (q: [number, number], h: number): V3 => add(add([o.u[0] * q[0], o.u[1] * q[0], o.u[2] * q[0]], o.v, q[1]), d, h);
        const tris: number[] = [];
        o.poly.forEach((q, i) => {
          const r = o.poly[(i + 1) % o.poly.length];
          tris.push(...pt(q, lo), ...pt(r, lo), ...pt(r, top), ...pt(q, lo), ...pt(r, top), ...pt(q, top));
        });
        slideWalls.push({ id: s.id, tris });
      } else if (o) notes.push(`Slide ${si + 1}: nothing inside its outline can be reached from ${dirName(d)}.`);
    }
  });
  const autos = setup.slides.map((s, i) => ({ s, k: i + 2 })).filter((x) => x.s.region.kind === "auto");
  if (autos.length) {
    const cen: V3 = mid(T.lo, T.hi);
    for (const g of grp.values()) {
      const u = g.filter((i) => under[i]);
      if (!u.length) continue;
      const ga = g.reduce((s, i) => s + A[i], 0), ua = u.reduce((s, i) => s + A[i], 0);
      let best = -1, bs = -Infinity, bw: number[] = [];
      for (const a of autos) {
        const d = pieces[a.k].dir;
        const ok = u.filter((i) => pulls(i, d));
        const oa = ok.reduce((s, i) => s + A[i], 0);
        if (oa < 0.3 * ua) continue;
        // equally free both ways (a hole through both walls): the slide on its own side of the part
        const z = u.reduce((s, i) => s + A[i] * (dot(Nn[i], d) + 0.5 * (dot(sub(C[i], cen), d) / T.diag)), 0) / ua;
        const sc = oa / ua + z;
        if (sc > bs) {
          // a face on the outside that would else be split between the slide and the core is the slide's as a whole
          const mineToo = ua > 0.5 * ga || (g.some((i) => piece[i] === 1 && !under[i]) && g.reduce((s, i) => s + A[i] * seesOut(C[i], Nn[i]), 0) > 0.35 * ga);
          const whole = mineToo ? g.filter((i) => pulls(i, d)) : [];
          (bs = sc), (best = a.k), (bw = whole.reduce((s, i) => s + A[i], 0) > 0.9 * ga ? g : ok);
        }
      }
      if (best >= 0) for (const i of bw) (piece[i] = best), (under[i] = frees(i, pieces[best].dir) ? 0 : 1);
    }
  }

  // --- lifters: the undercuts left inside their outline, and the core's surface above them
  const reach = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => dot([i & 1 ? T.lo[0] : T.hi[0], i & 2 ? T.lo[1] : T.hi[1], i & 4 ? T.lo[2] : T.hi[2]], D));
  const deepD = Math.max(...reach) - Math.min(...reach);
  const stroke = setup.stroke && setup.stroke > 0 ? setup.stroke : Math.ceil(deepD + 10);
  const lifters: LifterInfo[] = setup.lifters.map((l, li) => {
    const f = feet[li], k = 2 + setup.slides.length + li;
    const info: LifterInfo = { id: l.id, area: 0, depth: 0, travel: 0, stroke, angle: 0, room: 0, size: [0, 0, 0], low: 0, inside: !!l.inside, state: "bad", note: "Nothing inside its outline can slip out this way." };
    const mine: number[] = [], bottom = l.bottom ?? -Infinity;
    for (let i = 0; i < N; i++) if (under[i] && dot(Nn[i], f.d) >= REL && f.inside(C[i]) && dot(C[i], D) >= bottom) mine.push(i);
    const cast = (i: number) => T.bvh.cast(add(C[i], Nn[i], eps), f.d);
    // drawn where nothing hangs under: it is made all the same and forms the surface there
    const plain = !mine.length && l.by !== "auto";
    if (plain) for (let i = 0; i < N; i++) if (piece[i] === 1 && dot(Nn[i], D) < 0.02 && dot(Nn[i], f.d) >= REL && f.inside(C[i]) && dot(C[i], D) >= bottom && cast(i) >= (l.travel ?? CLEAR)) mine.push(i);
    if (!mine.length) return info;
    const span = (d: V3) => {
      let a = Infinity, b = -Infinity;
      for (const i of mine) for (const p of bits[i].p) (a = Math.min(a, dot(p, d))), (b = Math.max(b, dot(p, d)));
      return [a, b];
    };
    const [w0, w1] = span(f.w), [d0, d1] = span(f.d), z0 = l.bottom ?? span(D)[0];
    const side = dot(f.d, f.w), rise = dot(f.d, D); // of its way: sideways, and along the pull
    info.depth = plain ? 0 : d1 - d0;
    info.travel = l.travel ?? info.depth + CLEAR;
    const short = info.travel < info.depth - 0.6;
    info.angle = l.inside ? 0 : Math.atan2(info.travel * side, Math.max(0.1, stroke + info.travel * rise)) * DEG;
    info.low = z0;
    const way = mine.map((i) => [cast(i) - (d1 - dot(C[i], f.d)), A[i]] as [number, number]);
    info.room = Math.min(quantile(way, 0.05), 4 * T.diag);
    for (const i of mine) (piece[i] = k), (under[i] = !short && cast(i) >= info.travel ? 0 : 1), (info.area += under[i] ? 0 : A[i]);
    for (let i = 0; i < N; i++)
      if (piece[i] === 1 && !under[i] && Math.max(dot(bits[i].p[0], D), dot(bits[i].p[1], D), dot(bits[i].p[2], D)) > info.low + 0.01 && dot(Nn[i], D) < 0.02 && dot(Nn[i], f.d) >= REL && f.inside(C[i]) && cast(i) >= info.travel) piece[i] = k;
    const xs = f.poly.map((p) => p[0]), ys = f.poly.map((p) => p[1]);
    let top = z0;
    for (let i = 0; i < N; i++) if (piece[i] === k) top = Math.max(top, dot(C[i], D));
    info.size = [Math.max(...xs) - w0, Math.max(...ys) - Math.min(...ys), top - info.low];
    const need = Math.max(...xs) - w1 + info.travel;
    info.state = "ok";
    info.note = "";
    const say = (st: LifterInfo["state"], t: string) => {
      if (st === "bad" || info.state === "ok") info.state = st;
      info.note += (info.note ? " " : "") + t;
    };
    if (plain) say("check", "No undercut inside its outline: it forms the surface there.");
    if (short) say("bad", `Travels less than the undercut is deep (${info.depth.toFixed(1)} mm).`);
    if (info.angle > 10) say("bad", `Too steep: a longer ejection stroke (${Math.ceil(info.travel / Math.tan(10 / DEG))} mm), an inside slide or a shallower undercut is needed.`);
    else if (info.angle > 5) say("check", "Over 5°: more wear, agree it with the toolmaker.");
    if (info.room < need) say("bad", `Needs ${need.toFixed(0)} mm behind the undercut, there are ${Math.max(0, info.room).toFixed(0)}.`);
    if (info.size[1] > 40 && !l.inside) say("check", "Wide for a lifter.");
    return info;
  });
  // what is still caught inside an outline once every insert has its share
  lifters.forEach((l, li) => {
    let left = 0;
    for (let i = 0; i < N; i++) if (under[i] && feet[li].inside(C[i]) && dot(C[i], D) >= l.low - 0.01) left += A[i];
    if (l.area <= 0 || left < 1) return;
    l.state = "bad";
    l.note = `Leaves ${left < 100 ? `${left.toFixed(0)} mm²` : `${(left / 100).toFixed(1)} cm²`} of undercut inside its outline.` + (l.note ? " " + l.note : "");
  });

  // --- numbers per bit
  const pos = new Float32Array(N * 9), nrm = new Float32Array(N * 9), face = new Int32Array(N), draft = new Float32Array(N), wall = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const b = bits[i];
    for (let k = 0; k < 3; k++) pos.set(b.p[k], i * 9 + k * 3), nrm.set(b.n[k], i * 9 + k * 3);
    face[i] = b.face;
    draft[i] = Math.asin(Math.max(-1, Math.min(1, dot(Nn[i], pieces[piece[i]].dir)))) * DEG;
    wall[i] = S.wall[b.from];
    pieces[piece[i]].area += A[i];
  }
  if (P.kind !== "edges") {
    // the line as it falls on the part: where cavity and core meet
    const m = new Map<string, { k: number; a: V3; b: V3 }>();
    const r = (p: V3) => p.map((x) => Math.round(x * 500)).join();
    for (let i = 0; i < N; i++) {
      if (piece[i] > 1 && P.kind !== "sketch") continue;
      const s = P.kind === "sketch" ? (sd[i] > 0 ? 0 : 1) : piece[i];
      for (let e = 0; e < 3; e++) {
        const a = bits[i].p[e], b = bits[i].p[(e + 1) % 3], ka = r(a), kb = r(b), k = ka < kb ? ka + "|" + kb : kb + "|" + ka;
        const o = m.get(k);
        if (!o) m.set(k, { k: s, a, b });
        else if (o.k !== s) line.push(...a, ...b);
      }
    }
  }

  // --- findings
  const findings: Finding[] = [];
  const totals = { undercut: 0, draft: 0, thin: 0, thick: 0 };
  /** pieces of surface with a problem that touch (on one face or across an edge) become one finding */
  const touch = new Set(T.chains.map((c) => c.faces[0] * T.nf + c.faces[1]));
  const cell = T.diag / 40;
  const collect = (bad: (i: number) => boolean, minArea: number, tag: (i: number) => number = () => 0) => {
    const root = new Map<number, number>();
    const find = (i: number) => {
      while (root.get(i) !== i) root.set(i, root.get(root.get(i)!)!), (i = root.get(i)!);
      return i;
    };
    // per cell of space: one piece for each face and tag found there
    const cells = new Map<string, Map<string, number>>();
    for (let i = 0; i < N; i++) {
      if (!bad(i)) continue;
      root.set(i, i);
      const t = tag(i);
      for (const p of bits[i].p) {
        const k = p.map((x) => Math.floor(x / cell)).join();
        const c = cells.get(k) ?? cells.set(k, new Map()).get(k)!;
        const me = face[i] + "|" + t;
        if (c.has(me)) {
          root.set(find(i), find(c.get(me)!));
          continue;
        }
        for (const [o, j] of c) {
          const [f, u] = o.split("|").map(Number);
          if (u === t && touch.has(Math.min(f, face[i]) * T.nf + Math.max(f, face[i]))) root.set(find(i), find(j));
        }
        c.set(me, i);
      }
    }
    const out = new Map<number, number[]>();
    for (const i of root.keys()) (out.get(find(i)) ?? out.set(find(i), []).get(find(i))!).push(i);
    return [...out.values()]
      .map((v) => ({ v, area: v.reduce((s, i) => s + A[i], 0) }))
      .filter((x) => x.area >= minArea)
      .sort((a, b) => b.area - a.area);
  };
  const spot = (v: number[], area: number) => {
    let c: V3 = [0, 0, 0];
    for (const i of v) c = add(c, C[i], A[i] / area);
    const i = v.reduce((a, b) => (len(sub(C[b], c)) < len(sub(C[a], c)) ? b : a));
    return { at: C[i], look: Nn[i], faces: [...new Set(v.map((k) => face[k]))] };
  };
  const [lu, lv] = across(D);
  const ways = [lu, neg(lu), lv, neg(lv)];
  const cen = mid(T.lo, T.hi);
  // the fewest slides that would free the undercuts: the way that frees most first, then the next for what is left
  const way = new Int8Array(N).fill(-1);
  let open: number[] = [];
  for (let i = 0; i < N; i++) if (under[i]) open.push(i), (totals.undercut += A[i]);
  const can = ways.map((d) => new Set(open.filter((i) => pulls(i, d))));
  for (let r = 0; r < 4 && open.length; r++) {
    const ar = can.map((c) => open.reduce((s, i) => s + (c.has(i) ? A[i] : 0), 0));
    const top = Math.max(...ar);
    if (top < 1) break;
    // as good as the best: the side the undercut is on
    const mine = ar.map((x, k) => (x < 0.98 * top ? -Infinity : open.reduce((s, i) => s + (can[k].has(i) ? A[i] * dot(sub(C[i], cen), ways[k]) : 0), 0)));
    const k = mine.indexOf(Math.max(...mine));
    for (const i of open) if (can[k].has(i)) way[i] = k;
    open = open.filter((i) => way[i] < 0);
  }
  for (const { v, area } of collect((i) => !!under[i], 0.5, (i) => way[i])) {
    const s = spot(v, area);
    const st = Math.max(1, Math.floor(v.length / 60)), some = v.filter((_, i) => i % st === 0);
    const share = (d: V3) => some.filter((i) => frees(i, d)).length / some.length;
    const w = way[v[0]];
    let detail: string, slide: V3 | undefined;
    if (w >= 0) (slide = ways[w]), (detail = `A slide moving ${dirName(ways[w])} would free it.`);
    else {
      const b = lifterWay(T, D, v.map((i) => ({ p: bits[i].p, c: C[i], n: Nn[i], a: A[i] })));
      detail = b ? `Inside: a lifter slipping ${dirName(b.w)} would free it (${b.depth.toFixed(1)} mm deep, ${b.room > 200 ? "plenty" : `${Math.round(b.room)} mm`} of room).` : "No straight way out: change the shape or the parting line.";
    }
    for (const p of pieces.slice(2, 2 + setup.slides.length)) {
      // a wall a slide reaches but that tapers the wrong way: turning the taper is cheaper than a tool piece
      const lean = v.filter((i) => ownSide(T, C[i], p.dir) && dot(Nn[i], p.dir) < REL && dot(Nn[i], p.dir) > -0.21);
      const q = lean.reduce((s, i) => s + A[i], 0);
      if (q > 0.6 * area) detail += ` Or taper it the other way: it leans ${(Math.asin(-lean.reduce((s, i) => s + A[i] * dot(Nn[i], p.dir), 0) / q) * DEG).toFixed(0)}° against ${p.name}.`;
    }
    findings.push({ kind: "undercut", title: "Undercut", detail, area, slide, ...s, bits: v, piece: piece[v[0]] });
  }
  const lim = setup.limits;
  for (const { v, area } of collect((i) => !under[i] && draft[i] < lim.draft, 2, (i) => piece[i])) {
    totals.draft += area;
    const q = quantile(v.map((i) => [draft[i], A[i]]), 0.1);
    const now = Math.abs(q) < 0.05 ? 0 : q;
    const pd = pieces[piece[v[0]]].dir;
    let h0 = Infinity, h1 = -Infinity;
    for (const i of v) for (const p of bits[i].p) (h0 = Math.min(h0, dot(p, pd))), (h1 = Math.max(h1, dot(p, pd)));
    const move = (h1 - h0) * (Math.tan(lim.draft / DEG) - Math.tan(Math.max(0, now) / DEG));
    findings.push({
      kind: "draft",
      title: now <= 0 ? "No draft" : `Draft ${now.toFixed(1)}°`,
      detail: `${pieces[piece[v[0]]].name}: open it ${lim.draft}° towards ${dirName(pd)}. Over its ${(h1 - h0).toFixed(1)} mm that moves the far edge ${move.toFixed(2)} mm.`,
      area,
      ...spot(v, area),
      bits: v,
      piece: piece[v[0]],
    });
  }
  for (const { v, area } of collect((i) => wall[i] > 0 && wall[i] < lim.wallMin, 2)) {
    totals.thin += area;
    findings.push({ kind: "thin", title: `Thin wall ${quantile(v.map((i) => [wall[i], A[i]]), 0.1).toFixed(2)} mm`, detail: `Below ${lim.wallMin} mm: may not fill.`, area, ...spot(v, area), bits: v, piece: -1 });
  }
  for (const { v, area } of collect((i) => wall[i] > lim.wallMax, 2)) {
    totals.thick += area;
    findings.push({ kind: "thick", title: `Thick section ${quantile(v.map((i) => [wall[i], A[i]]), 0.9).toFixed(1)} mm`, detail: `Over ${lim.wallMax} mm (typical wall ${S.nominal.toFixed(1)} mm): sink marks and long cooling.`, area, ...spot(v, area), bits: v, piece: -1 });
  }
  return { pull: D, from, pieces, pos, nrm, face, piece, draft, under, need, wall, nominal: S.nominal, line, slideWalls, sheet, profile: profileOf, notes, lifters, findings, totals };
}

/** how far a point is above the nearest place (seen along d) of a set of lines */
function nearest(loops: V3[][], c: V3, d: V3): number {
  let best = Infinity, h = 0;
  for (const l of loops)
    for (let i = 0; i < l.length; i++) {
      const a = l[i], b = l[(i + 1) % l.length];
      const e = sub(b, a), ef = add(e, d, -dot(e, d)), w = sub(c, a), wf = add(w, d, -dot(w, d));
      const t = Math.max(0, Math.min(1, dot(wf, ef) / (dot(ef, ef) || 1)));
      const q = add(wf, ef, -t), r = dot(q, q);
      if (r < best) (best = r), (h = dot(w, d) - t * dot(e, d));
    }
  return h;
}

// ------------------------------------------------------------------ suggestions
type Spot = { p: V3[]; c: V3; n: V3; a: number };
/** the sideways way a lifter can slip out of these pieces of surface: enough room behind, the least travel */
function lifterWay(T: Topo, D: V3, v: Spot[]): { w: V3; depth: number; room: number } | null {
  const [a, b] = across(D), eps = Math.max(0.01, T.diag * 1e-4);
  const all = v.reduce((s, x) => s + x.a, 0), st = Math.max(1, Math.floor(v.length / 150));
  // straight away from the surface when there is room for it; along a wall only when there is not
  let m: V3 = [0, 0, 0];
  for (const x of v) m = add(m, x.n, x.a / all);
  let best: { w: V3; depth: number; room: number } | null = null, top = -Infinity;
  for (const w of [a, neg(a), b, neg(b)]) {
    const ok = v.filter((x) => dot(x.n, w) >= REL);
    if (ok.reduce((s, x) => s + x.a, 0) < 0.85 * all) continue;
    let lo = Infinity, hi = -Infinity;
    for (const x of ok) for (const p of x.p) (lo = Math.min(lo, dot(p, w))), (hi = Math.max(hi, dot(p, w)));
    const depth = hi - lo;
    const room = Math.min(4 * T.diag, quantile(ok.filter((_, i) => i % st === 0).map((x) => [T.bvh.cast(add(x.c, x.n, eps), w) - (hi - dot(x.c, w)), x.a]), 0.05));
    if (room < CLEAR + 1) continue;
    const sc = (room >= depth + CLEAR + LIFTER_THICK ? 10 : 0) + 3 * dot(m, w) - depth / T.diag;
    if (sc > top) (top = sc), (best = { w, depth, room });
  }
  return best;
}
let ids = 0;
const uid = () => `s${++ids}`; // counted, not random: the same part gives the same answer
/** the slides that free the most, largest first; what they leave is for lifters */
export function suggestSlides(T: Topo, S: Surface, setup: Setup): { slide: Slide; area: number; places: number }[] {
  const r = analyse(T, S, { ...setup, slides: [], lifters: [] });
  const by = new Map<string, { slide: Slide; area: number; places: number }>();
  for (const f of r.findings) {
    if (!f.slide) continue;
    const k = dirName(f.slide), o = by.get(k);
    if (o) (o.area += f.area), o.places++;
    else by.set(k, { slide: { id: uid(), dir: f.slide, region: { kind: "auto" } }, area: f.area, places: 1 });
  }
  return [...by.values()].filter((x) => x.area >= 2).sort((a, b) => b.area - a.area);
}
/** a safe outline for a lifter that slips `w`: from the bottom of the undercut to a sound body behind it, with a margin to each side */
export function footRound(D: V3, w: V3, pts: V3[], thick = LIFTER_THICK, side = 3): V3[] {
  w = flat(w, D);
  const v = cross(D, w), W = pts.map((p) => dot(p, w)), V = pts.map((p) => dot(p, v)), z = dot(pts[0], D);
  const a = Math.min(...W) - 0.05, b = Math.max(...W) + thick, c = Math.min(...V) - side, d = Math.max(...V) + side;
  const at = (x: number, y: number): V3 => add(add([w[0] * x, w[1] * x, w[2] * x], v, y), D, z);
  return [at(a, c), at(b, c), at(b, d), at(a, d)];
}
/** one lifter per undercut left over; neighbours that slip the same way share one */
export function suggestLifters(T: Topo, r: Result): { lifters: Lifter[]; left: Finding[] } {
  const D = r.pull, left: Finding[] = [];
  const v3 = (a: ArrayLike<number>, i: number): V3 => [a[i], a[i + 1], a[i + 2]];
  type G = { w: V3; pts: V3[]; w0: number; w1: number; v0: number; v1: number; room: number };
  let gs: G[] = [];
  for (const f of r.findings) {
    if (f.kind !== "undercut" || r.pieces[f.piece].kind === "lifter") continue;
    const sp: Spot[] = f.bits.map((i) => {
      const p = [0, 3, 6].map((k) => v3(r.pos, i * 9 + k));
      return { p, c: [0, 1, 2].map((k) => (p[0][k] + p[1][k] + p[2][k]) / 3) as V3, n: unit(add(add(v3(r.nrm, i * 9), v3(r.nrm, i * 9 + 3)), v3(r.nrm, i * 9 + 6))), a: len(cross(sub(p[1], p[0]), sub(p[2], p[0]))) / 2 };
    });
    const b = lifterWay(T, D, sp);
    if (!b) {
      left.push(f);
      continue;
    }
    const v = cross(D, b.w), pts = sp.flatMap((x) => x.p);
    const g: G = { w: b.w, pts, w0: Infinity, w1: -Infinity, v0: Infinity, v1: -Infinity, room: b.room };
    for (const p of pts) (g.w0 = Math.min(g.w0, dot(p, g.w))), (g.w1 = Math.max(g.w1, dot(p, g.w))), (g.v0 = Math.min(g.v0, dot(p, v))), (g.v1 = Math.max(g.v1, dot(p, v)));
    gs.push(g);
  }
  // sharing a lifter must not make either travel much further than it needs
  for (let again = true; again; ) {
    again = false;
    for (let i = 0; i < gs.length && !again; i++)
      for (let j = i + 1; j < gs.length && !again; j++) {
        const a = gs[i], b = gs[j];
        if (dot(a.w, b.w) < 0.99 || Math.max(a.v0, b.v0) - Math.min(a.v1, b.v1) > 8) continue;
        const deep = Math.max(a.w1, b.w1) - Math.min(a.w0, b.w0);
        if (deep > Math.min(a.w1 - a.w0, b.w1 - b.w0) + 3) continue;
        gs[i] = { w: a.w, pts: a.pts.concat(b.pts), w0: Math.min(a.w0, b.w0), w1: Math.max(a.w1, b.w1), v0: Math.min(a.v0, b.v0), v1: Math.max(a.v1, b.v1), room: Math.min(a.room, b.room) };
        gs = gs.filter((_, k) => k !== j);
        again = true;
      }
  }
  const lifters = gs.map((g): Lifter => {
    const v = cross(D, g.w), z = dot(g.pts[0], D);
    const at = (x: number, y: number): V3 => add(add([g.w[0] * x, g.w[1] * x, g.w[2] * x], v, y), D, z);
    const thick = Math.max(4, Math.min(LIFTER_THICK, g.room - (g.w1 - g.w0) - CLEAR - 0.5));
    return { id: uid(), dir: g.w, by: "auto", foot: footRound(D, g.w, [at(g.w0, g.v0), at(g.w1, g.v1)], thick) };
  });
  return { lifters, left };
}
/** the way for a lifter whose outline the user drew: the one that frees most of the undercut inside it */
export function lifterDir(T: Topo, S: Surface, setup: Setup, foot: V3[], D: V3): V3 {
  const [a, b] = across(D);
  let best = a, top = -1;
  for (const w of [a, neg(a), b, neg(b)]) {
    const r = analyse(T, S, { ...setup, lifters: [...setup.lifters, { id: "try", dir: w, foot, by: "sketch" }] });
    const l = r.lifters[r.lifters.length - 1], q = l.area - (l.state === "bad" ? 0.5 * l.area : 0) - 0.001 * l.travel;
    if (q > top) (top = q), (best = w);
  }
  return best;
}
