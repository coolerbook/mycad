// SPDX-License-Identifier: MIT
// Test helper only (the page no longer uses it): builds the mold pieces as solids and moves them, to prove that the slides and lifters of
// src/mold.ts free the part. The real mold is built in MitCad by web/server/scripts/tooling/mold_blocks.py.
// The mold as solid blocks, cut in the browser: a plain box round the part (its size plus a margin on every side), scaled for shrinkage.
// A skirt runs from the parting line out to the box and splits it; from the two halves come cavity, core,
// slides and lifters by what mold.ts found, and the motion that takes it apart. Every piece is then moved on its own way and
// tested against the part, so a piece that cannot leave shows up as such. No DOM and no three.js: runs in a worker and in node.
import { flat, MARGIN, add, across, cross, dirName, dot, len, sub, unit, type LifterInfo, type Result, type Setup, type V3 } from "../mold.ts";

export type SteelIn = {
  pos: Float64Array; // the part's own mesh, closed
  tri: Uint32Array;
  bits: { pos: Float32Array; nrm: Float32Array; piece: Int16Array; under: Uint8Array };
  pieces: Result["pieces"];
  lifters: LifterInfo[];
  feet: V3[][];
  pull: V3;
  shrink: number; // percent
  margin: number; // steel round the part, mm
  profile: Result["profile"]; // a sketched parting line: its surface is the line carried straight through
  notches: boolean; // the skirt follows small notches in the line too
  only?: "skirt"; // the box and the parting surface alone
};
export type Block = { name: string; kind: "cavity" | "core" | "slide" | "lifter" | "part"; index: number; pos: Float32Array; idx: Uint32Array; vol: number; size: V3 };
/** where each piece is, as a function of the opening 0..1: way = sum over its steps */
export type Step = { from: number; to: number; by: V3 };
export type Hit = { name: string; mm3: number; at: V3; text: string };
/** the parting surface as triangles, on the part's own place at the mold's scale; flat: it is one plane */
export type Skirt = { tris: Float32Array; flat: boolean };
export type Steel = { skirt: Skirt | null; blocks: Block[]; moves: Step[][]; stages: { t: number; text: string }[]; box: V3; scale: number; center: V3; hits: Hit[]; notes: string[]; ms: number };

type Tri = [number, number, number];
export type EarcutFn = (flat: number[], holes?: number[], dim?: number) => number[];

export function steelInput(T: { pos: V3[]; tri: Uint32Array }, r: Result, setup: Setup, only?: "skirt"): SteelIn {
  return {
    pos: Float64Array.from(T.pos.flat()),
    tri: T.tri,
    bits: { pos: r.pos, nrm: r.nrm, piece: r.piece, under: r.under },
    pieces: r.pieces,
    lifters: r.lifters,
    feet: setup.lifters.map((l) => l.foot),
    pull: r.pull,
    shrink: setup.resin.shrink ?? 0,
    margin: setup.margin ?? MARGIN,
    profile: r.profile,
    notches: !!setup.notches,
    only,
  };
}

/** M: the loaded manifold-3d module */
export function buildSteel(M: any, earcut: EarcutFn, I: SteelIn): Steel {
  const t0 = Date.now(), notes: string[] = [];
  const D = unit(I.pull), [U, V] = across(D); // own frame: x = U, y = V, z = the pull
  const toL = (p: V3): V3 => [dot(p, U), dot(p, V), dot(p, D)];
  const toW = (p: V3): V3 => add(add([U[0] * p[0], U[1] * p[0], U[2] * p[0]], V, p[1]), D, p[2]);
  const n = I.pos.length / 3;
  const P = new Float32Array(n * 3);
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    const q = toL([I.pos[i * 3], I.pos[i * 3 + 1], I.pos[i * 3 + 2]]);
    for (let k = 0; k < 3; k++) (P[i * 3 + k] = q[k]), (lo[k] = Math.min(lo[k], q[k])), (hi[k] = Math.max(hi[k], q[k]));
  }
  const scale = 1 / (1 - I.shrink / 100);
  const c: V3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const all: any[] = []; // everything made in the library's memory, freed at the end
  const keep = <T,>(x: T): T => (all.push(x), x);
  const solid = (v: Float32Array, t: Uint32Array) => {
    const m = new M.Mesh({ numProp: 3, vertProperties: v, triVerts: t });
    m.merge?.();
    return keep(new M.Manifold(m));
  };
  try {
    const part = solid(P, I.tri);
    if (part.volume() <= 0) throw new Error("The part's surface is not closed, so no solid blocks can be cut from it.");
    // the box: the part at the mold's scale and the margin on every side
    const half = [0, 1, 2].map((k) => ((hi[k] - lo[k]) * scale + 2 * I.margin) / 2 / scale) as V3;
    const b0 = sub(c, half), b1 = add(c, half);
    const brick = (a: V3, b: V3) => keep(keep(M.Manifold.cube([b[0] - a[0], b[1] - a[1], b[2] - a[2]])).translate(a));
    const steel = keep(brick(b0, b1).subtract(part));
    const tiny = part.volume() * 1e-6 + 0.05;

    /** everything that leaves along e from the surface formed by one piece: the space the surface sweeps on its way out of the box */
    const sweep = (piece: number, e: V3): { bodies: any[]; rim: V3[][] } => {
      const [a, b] = across(e);
      const f = (p: V3): V3 => [dot(p, a), dot(p, b), dot(p, e)];
      const g = (p: V3): V3 => add(add([a[0] * p[0], a[1] * p[0], a[2] * p[0]], b, p[1]), e, p[2]);
      const far = Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => dot([i & 1 ? b0[0] : b1[0], i & 2 ? b0[1] : b1[1], i & 4 ? b0[2] : b1[2]], e))) + 5;
      const at = new Map<string, number>(), pts: V3[] = [], tris: Tri[] = [];
      const B = I.bits;
      for (let i = 0; i < B.piece.length; i++) {
        if (B.piece[i] !== piece || B.under[i]) continue;
        const t = [0, 1, 2].map((k) => {
          const q = toL([B.pos[i * 9 + k * 3], B.pos[i * 9 + k * 3 + 1], B.pos[i * 9 + k * 3 + 2]]);
          const key = q.map((x) => Math.round(x * 5000)).join();
          let id = at.get(key);
          if (id === undefined) at.set(key, (id = pts.length)), pts.push(f(q));
          return id;
        }) as Tri;
        if (t[0] !== t[1] && t[1] !== t[2] && t[0] !== t[2]) tris.push(t);
      }
      const bodies: any[] = [], rims: V3[][] = [];
      for (const patch of patches(tris)) {
        // the holes of the patch are closed over (shut-offs), its rim is open to the outside
        const loops = rimLoops(patch);
        if (!loops.length) continue;
        const area = (l: number[]) => Math.abs(l.reduce((s, x, i) => s + pts[x][0] * pts[l[(i + 1) % l.length]][1] - pts[l[(i + 1) % l.length]][0] * pts[x][1], 0) / 2);
        const high = (l: number[]) => l.reduce((s, x) => s + pts[x][2], 0) / l.length;
        const big = Math.max(...loops.map(area));
        const rim = loops.filter((l) => area(l) >= 0.85 * big).reduce((x, y) => (high(y) > high(x) ? y : x));
        const face: Tri[] = patch.map(([x, y, z]) => [x, z, y]); // seen from the steel: out of the plastic is into the steel
        for (const l of loops) if (l !== rim) face.push(...cap(l.map((i) => pts[i]), earcut).map(([x, y, z]): Tri => [l[x], l[y], l[z]]));
        const use = new Map<number, number>(), v: number[] = [], t: number[] = [];
        const id = (i: number) => {
          let k = use.get(i);
          if (k === undefined) use.set(i, (k = use.size)), v.push(...g(pts[i]), ...g([pts[i][0], pts[i][1], far]));
          return k * 2;
        };
        for (const [x, y, z] of face) {
          const [i, j, k] = [id(x), id(y), id(z)];
          t.push(i, j, k, i + 1, k + 1, j + 1);
        }
        for (let i = 0; i < rim.length; i++) {
          // rim runs with the patch; the reversed face runs against it
          const x = id(rim[i]), y = id(rim[(i + 1) % rim.length]);
          t.push(x, y, y + 1, x, y + 1, x + 1);
        }
        try {
          const s = solid(Float32Array.from(v), Uint32Array.from(t));
          if (s.volume() > tiny) bodies.push(s);
        } catch {
          notes.push(`A small piece of ${I.pieces[piece].name}'s surface could not be turned into steel.`);
        }
        if (big > 1) rims.push(rim.map((i) => g(pts[i])));
      }
      return { bodies, rim: rims };
    };
    const join = (l: any[]) => (l.length ? keep(M.Manifold.union(l)) : null);
    const cut = (a: any, l: any) => (l ? keep(a.subtract(l)) : a);

    const cw = toW(c);
    const place = (q: V3): V3 => {
      const w = toW(q);
      return [0, 1, 2].map((k) => cw[k] + (w[k] - cw[k]) * scale) as V3;
    };
    // --- the skirt: from the parting line out to the box, and all that lies below it
    const sc = sweep(1, [0, 0, -1]);
    const sk = makeSkirt(M, earcut, { rims: sc.rim, notches: I.notches, bits: I.bits, toL, b0, b1, mid: c[2], keep, solid, brick, profile: I.profile && { u: toL(I.profile.u), h: I.profile.h } });
    notes.push(...sk.notes);
    const skirt: Skirt = { tris: Float32Array.from(sk.tris.flatMap((q) => place([0, 1, 2].map((k) => Math.max(b0[k], Math.min(b1[k], q[k]))) as V3))), flat: sk.flat };
    const box: V3 = [2 * half[0] * scale, 2 * half[1] * scale, 2 * half[2] * scale];
    if (I.only) return { skirt, blocks: [], moves: [], stages: [], box, scale, center: cw, hits: [], notes: [...new Set(notes)], ms: Date.now() - t0 };

    const local = I.pieces.map((p) => toL(p.dir));
    const kinds = I.pieces.map((p) => p.kind);
    let rest = steel;
    // --- slides: a plug as far as the wall goes, on a carrier that runs out through the side of the box
    const slides = new Map<number, any>();
    const reach = new Map<number, number>();
    kinds.forEach((k, i) => {
      if (k !== "slide") return;
      const e = local[i], sw = sweep(i, e);
      if (!sw.bodies.length) return;
      const [a, b] = across(e);
      const pts = sw.rim.flat(), q = pts.map((p) => [dot(p, a), dot(p, b), dot(p, e)]);
      const mn = [0, 1, 2].map((x) => Math.min(...q.map((p) => p[x]))), mx = [0, 1, 2].map((x) => Math.max(...q.map((p) => p[x])));
      const low = lowest(I, i, (p) => dot(toL(p), e));
      const at = (x: number, y: number, z: number): V3 => add(add([a[0] * x, a[1] * x, a[2] * x], b, y), e, z);
      const out = Math.max(...[b0, b1].flatMap((p) => [b0, b1].flatMap((r) => [b0, b1].map((s) => dot([p[0], r[1], s[2]], e))))) + 5;
      // the carrier starts clear of all that stands out within its outline
      let face = mx[2];
      for (let j = 0; j < n; j++) {
        const p: V3 = [P[j * 3], P[j * 3 + 1], P[j * 3 + 2]], x = dot(p, a), y = dot(p, b);
        if (x > mn[0] - 4 && x < mx[0] + 4 && y > mn[1] - 4 && y < mx[1] + 4) face = Math.max(face, dot(p, e));
      }
      const skin = face + Math.min(8, I.margin / 3);
      const hull = keep(M.Manifold.hull([0, 1, 2, 3, 4, 5, 6, 7].map((h) => at(h & 1 ? mn[0] - 4 : mx[0] + 4, h & 2 ? mn[1] - 4 : mx[1] + 4, h & 4 ? skin : out))));
      const body = keep(rest.intersect(join([...sw.bodies, hull])));
      slides.set(i, body);
      reach.set(i, skin - low);
      rest = cut(rest, body);
    });
    // --- core: all that leaves downwards from its surface, and what lies below the parting surface outside
    const down = join([...sc.bodies, sk.below]);
    // --- lifters: the outline up to the part's inside, on a leaning rod down through the core. What a lifter's own surface frees on
    // the way sideways is its too, so that an opening it forms is filled up to the outer edge
    const lifters = new Map<number, any>(), tops = new Map<number, any>();
    const first = kinds.indexOf("lifter");
    I.lifters.forEach((l, j) => {
      const i = first + j, e = local[i], w = flat(e, [0, 0, 1]), v = cross([0, 0, 1], w);
      if (!(l.travel > 0)) return;
      const foot = I.feet[j].map(toL), z0 = l.low;
      const xs = foot.map((p) => dot(p, w)), ys = foot.map((p) => dot(p, v));
      const x1 = Math.max(...xs), ya = Math.min(...ys), yb = Math.max(...ys);
      const poly = foot.map((p) => [p[0], p[1]] as [number, number]);
      if (poly.reduce((s, p, k) => s + p[0] * poly[(k + 1) % poly.length][1] - poly[(k + 1) % poly.length][0] * p[1], 0) < 0) poly.reverse();
      const head = keep(keep(M.Manifold.extrude([poly], b1[2] - z0)).translate([0, 0, z0]));
      const tan = (l.travel * dot(e, w)) / Math.max(1, l.stroke + l.travel * e[2]), wide = Math.min(yb - ya, 20) / 2, ym = (ya + yb) / 2, thick = Math.min(LEAN, x1 - Math.min(...xs));
      const at = (x: number, y: number, z: number): V3 => [w[0] * x + v[0] * y, w[1] * x + v[1] * y, z];
      const drop = z0 + 2 - (b0[2] - 5);
      const rod = keep(M.Manifold.hull([0, 1, 2, 3, 4, 5, 6, 7].map((h) => at(x1 - (h & 1 ? thick : 0) - (h & 4 ? drop * tan : 0), ym + (h & 2 ? wide : -wide), h & 4 ? b0[2] - 5 : z0 + 2))));
      const sw = join(sweep(i, e).bodies);
      const shape = keep((l.inside ? head : join([head, rod])).intersect(down));
      const body = keep(rest.intersect(sw ? join([shape, keep(sw.intersect(head))]) : shape));
      // only what hangs together with the head
      const big = lumps(body).reduce((x: Lump | null, y) => (!x || y.vol > x.vol ? y : x), null);
      if (!big || big.vol < tiny) return;
      const main = solid(big.v, big.t);
      lifters.set(i, main), tops.set(i, head);
      rest = cut(rest, main);
    });
    // both halves from one cut: cutting the finished core out again makes millions of slivers along a surface that is not flat
    let [core, cavity] = (rest.split(down) as [any, any]).map(keep);
    // steel that hangs loose belongs to the other half: what does not reach the top goes to the core, what does not reach the bottom to the cavity
    const sort = (x: any, reaches: (b: any) => boolean) => {
      const yes: any[] = [], no: any[] = [];
      for (const p of lumps(x)) if (p.vol > tiny) (reaches(p) ? yes : no).push(solid(p.v, p.t));
      return [yes, no];
    };
    const [cy, cn] = sort(cavity, (b) => b.hi[2] > b1[2] - 0.01);
    const [ky, kn] = sort(core, (b) => b.lo[2] < b0[2] + 0.01);
    const shared = (a: any, b: any): number => keep(a.intersect(b)).volume();
    const stuck = (x: any, d: V3) => shared(keep(x.translate(d)), part) > 0.02 * x.volume();
    const up = kn.filter((x) => !stuck(x, [0, 0, 1])), home = kn.filter((x) => !up.includes(x));
    // a loose bit in the pocket behind a lifter goes with that lifter
    for (const x of cn) {
      const l = [...lifters.keys()].find((k) => shared(x, tops.get(k)) > 0.9 * x.volume());
      if (l === undefined) home.push(x);
      else lifters.set(l, join([lifters.get(l), x]));
    }
    core = join([...ky, ...home]) ?? core;
    cavity = join([...cy, ...up]) ?? cavity;
    // --- the way apart
    const S = (hi[2] - lo[2]) * scale;
    const stroke = (I.lifters.length ? Math.max(...I.lifters.map((l) => l.stroke)) : Math.ceil(S / scale + 10)) * scale;
    const open = Math.ceil(2 * S + stroke + 30);
    const move = new Map<number, Step[]>();
    const w = (v: V3, k: number): V3 => toW([v[0] * k, v[1] * k, v[2] * k]);
    const has = slides.size > 0, inner = [...lifters.keys()].some((i) => I.lifters[i - first].inside);
    const a0 = has ? 0.22 : 0, a1 = a0 + 0.26, a2 = a1 + 0.22, a3 = inner ? a2 + 0.15 : a2;
    move.set(0, [{ from: a0, to: a1, by: w([0, 0, 1], open) }]);
    move.set(1, []);
    for (const i of slides.keys()) {
      const go = (reach.get(i)! + 2) * scale;
      reach.set(i, go);
      move.set(i, [{ from: 0, to: a0, by: w(local[i], go) }, { from: a0, to: a1, by: w([0, 0, 1], open) }]);
    }
    for (const i of lifters.keys()) {
      const l = I.lifters[i - first];
      const slip = w(local[i], l.travel * scale);
      move.set(i, l.inside ? [{ from: a1, to: a2, by: w([0, 0, 1], stroke) }, { from: a2, to: a3, by: slip }] : [{ from: a1, to: a2, by: add(w([0, 0, 1], stroke), slip) }]);
    }
    const partMove: Step[] = [{ from: a1, to: a2, by: w([0, 0, 1], stroke) }, { from: a3, to: 1, by: w([0, 0, 1], S + 10) }];
    const stages = [
      ...(has ? [{ t: 0, text: "Slides pull back" }] : []),
      { t: a0, text: "Mold opens" },
      { t: a1, text: [...lifters.keys()].some((i) => !I.lifters[i - first].inside) ? "Part and lifters rise, lifters slip free" : inner ? "Part and inside slides rise off the core" : "Part is pushed off the core" },
      ...(inner ? [{ t: a2, text: "Inside slides pull back" }] : []),
      { t: a3, text: "Part comes off" },
    ];

    // --- does every piece really get away from the part? (mesh accuracy: a hair of overlap along upright walls does not count)
    const hits: Hit[] = [];
    const test = (name: string, body: any, ways: V3[], text: string, other = part) => {
      let worst = 0, at: V3 = [0, 0, 0];
      for (const d of ways) {
        const x = keep(keep(body.translate(d)).intersect(other));
        // thin films come from the mesh, real catches have some body
        for (const p of lumps(x))
          if (p.vol > 0.3 && p.vol / p.area > 0.02 && p.vol > worst) (worst = p.vol), (at = toW([(p.lo[0] + p.hi[0]) / 2, (p.lo[1] + p.hi[1]) / 2, (p.lo[2] + p.hi[2]) / 2]));
      }
      if (worst) hits.push({ name, mm3: worst, at, text });
    };
    const times = (v: V3, ks: number[]) => ks.map((k): V3 => [v[0] * k, v[1] * k, v[2] * k]);
    const H = hi[2] - lo[2];
    for (const [i, b] of slides) test(I.pieces[i].name, b, times(local[i], [0.5, 1, 2, (reach.get(i)! / scale) * 0.5, reach.get(i)! / scale]), `catches on the part on its way ${dirName(I.pieces[i].dir)}`);
    test("Cavity", cavity, times([0, 0, 1], [0.5, 2, H / 4, H / 2]), "catches on the part when the mold opens");
    test("Core", core, times([0, 0, -1], [0.5, 2, H / 4, H / 2]), "holds the part: an undercut is left on its side");
    for (const [i, b] of lifters) {
      const l = I.lifters[i - first];
      test(I.pieces[i].name, b, [...times(local[i], [0.25, 0.5, 0.75, 1].map((k) => k * l.travel)), ...[0.25, 0.5].map((k): V3 => [local[i][0] * l.travel, local[i][1] * l.travel, local[i][2] * l.travel - k * H])], "catches on the part while it slips free");
      // an inside slide is pulled only when it is up: is the core out of its way by then?
      if (l.inside) test(I.pieces[i].name, b, [0.25, 0.5, 0.75, 1].map((k): V3 => add([0, 0, stroke / scale], local[i], k * l.travel)), "runs into the core when it is pulled: a longer ejection stroke clears it", core);
    }
    // lifters against each other and the slides' carriers
    const ls = [...lifters];
    for (let x = 0; x < ls.length; x++)
      for (let y = x + 1; y < ls.length; y++) {
        const A = I.lifters[ls[x][0] - first], B = I.lifters[ls[y][0] - first];
        const v = keep(keep(ls[x][1].translate(times(local[ls[x][0]], [A.travel])[0])).intersect(keep(ls[y][1].translate(times(local[ls[y][0]], [B.travel])[0])))).volume();
        if (v > 1) hits.push({ name: I.pieces[ls[x][0]].name, mm3: v, at: toW(c), text: `runs into ${I.pieces[ls[y][0]].name} when both have slipped` });
      }

    // --- out: back to the design's directions, at the mold's scale
    const give = (s: any, name: string, kind: Block["kind"], index: number): Block => {
      const m = s.getMesh(), np = m.numProp, nv = m.vertProperties.length / np, pos = new Float32Array(nv * 3);
      for (let i = 0; i < nv; i++) {
        pos.set(place([m.vertProperties[i * np], m.vertProperties[i * np + 1], m.vertProperties[i * np + 2]]), i * 3);
      }
      const b = s.boundingBox();
      return { name, kind, index, pos, idx: Uint32Array.from(m.triVerts), vol: (s.volume() * scale ** 3) / 1000, size: [0, 1, 2].map((k) => (b.max[k] - b.min[k]) * scale) as V3 };
    };
    const blocks: Block[] = [], moves: Step[][] = [];
    const put = (s: any, i: number) => (blocks.push(give(s, I.pieces[i].name, I.pieces[i].kind, i)), moves.push(move.get(i)!));
    put(cavity, 0), put(core, 1);
    for (const [i, s] of slides) put(s, i);
    for (const [i, s] of lifters) put(s, i);
    blocks.push(give(part, "Part", "part", -1)), moves.push(partMove);
    return { skirt, blocks, moves, stages, box, scale, center: cw, hits, notes: [...new Set(notes)], ms: Date.now() - t0 };
  } finally {
    for (const x of new Set(all)) {
      try {
        x.delete?.();
      } catch {
        /* freed already */
      }
    }
  }
}
const LEAN = 8;

type Lump = { v: Float32Array; t: Uint32Array; vol: number; area: number; lo: V3; hi: V3 };
/** the separate lumps of a solid (done here: the library's own way stops on some shapes that only touch) */
function lumps(x: any): Lump[] {
  const m = x.getMesh(), np = m.numProp, nv = m.vertProperties.length / np, up = Uint32Array.from({ length: nv }, (_, i) => i);
  const root = (i: number) => {
    while (up[i] !== i) i = up[i] = up[up[i]];
    return i;
  };
  const from = m.mergeFromVert ?? [], to = m.mergeToVert ?? [], T = m.triVerts;
  for (let i = 0; i < from.length; i++) up[root(from[i])] = root(to[i]);
  for (let i = 0; i < T.length; i += 3) (up[root(T[i])] = root(T[i + 1])), (up[root(T[i + 1])] = root(T[i + 2]));
  const g = new Map<number, number[]>();
  for (let i = 0; i < T.length; i += 3) {
    const r = root(T[i]);
    (g.get(r) ?? g.set(r, []).get(r)!).push(i);
  }
  // copies of one point become one again
  const one = new Map<number, number>();
  for (let i = 0; i < from.length; i++) one.set(from[i], to[i]);
  const real = (i: number) => {
    while (one.has(i)) i = one.get(i)!;
    return i;
  };
  return [...g.values()].map((l) => {
    const id = new Map<number, number>(), v: number[] = [], t: number[] = [];
    const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
    for (const i of l)
      for (let k = 0; k < 3; k++) {
        const w = real(T[i + k]);
        let n = id.get(w);
        if (n === undefined) {
          id.set(w, (n = id.size));
          for (let c = 0; c < 3; c++) {
            const q = m.vertProperties[w * np + c];
            v.push(q), (lo[c] = Math.min(lo[c], q)), (hi[c] = Math.max(hi[c], q));
          }
        }
        t.push(n);
      }
    let vol = 0, area = 0;
    const p = (n: number): V3 => [v[n * 3] - lo[0], v[n * 3 + 1] - lo[1], v[n * 3 + 2] - lo[2]];
    for (let i = 0; i < t.length; i += 3) {
      const a = p(t[i]), b = p(t[i + 1]), c = p(t[i + 2]);
      (vol += dot(a, cross(b, c)) / 6), (area += len(cross(sub(b, a), sub(c, a))) / 2);
    }
    return { v: Float32Array.from(v), t: Uint32Array.from(t), vol, area, lo, hi };
  });
}

function lowest(I: SteelIn, piece: number, h: (p: V3) => number) {
  let lo = Infinity;
  for (let i = 0; i < I.bits.piece.length; i++)
    if (I.bits.piece[i] === piece) for (let k = 0; k < 9; k += 3) lo = Math.min(lo, h([I.bits.pos[i * 9 + k], I.bits.pos[i * 9 + k + 1], I.bits.pos[i * 9 + k + 2]]));
  return lo;
}

/** triangles that hang together over shared edges */
function patches(t: Tri[]): Tri[][] {
  const e = new Map<string, number>(), up = t.map((_, i) => i);
  const root = (i: number) => {
    while (up[i] !== i) i = up[i] = up[up[i]];
    return i;
  };
  t.forEach((q, i) => {
    for (let k = 0; k < 3; k++) {
      const a = q[k], b = q[(k + 1) % 3], key = a < b ? a + "_" + b : b + "_" + a, o = e.get(key);
      if (o === undefined) e.set(key, i);
      else up[root(i)] = root(o);
    }
  });
  const g = new Map<number, Tri[]>();
  t.forEach((q, i) => (g.get(root(i)) ?? g.set(root(i), []).get(root(i))!).push(q));
  return [...g.values()];
}
/** the open edges of a patch strung into loops, running with its triangles */
function rimLoops(t: Tri[]): number[][] {
  const e = new Map<string, number>();
  for (const q of t) for (let k = 0; k < 3; k++) e.set(q[k] + "_" + q[(k + 1) % 3], (e.get(q[k] + "_" + q[(k + 1) % 3]) || 0) + 1);
  const next = new Map<number, number[]>();
  for (const [k, m] of e) {
    const [a, b] = k.split("_").map(Number);
    for (let x = m - (e.get(b + "_" + a) || 0); x > 0; x--) (next.get(a) ?? next.set(a, []).get(a)!).push(b);
  }
  const out: number[][] = [];
  for (const s of [...next.keys()])
    while (next.get(s)?.length) {
      // walk on; a loop that touches itself is taken off as its own
      let path = [s];
      for (;;) {
        const l = next.get(path[path.length - 1]);
        if (!l?.length) break;
        const b = l.pop()!, i = path.indexOf(b);
        if (i < 0) path.push(b);
        else {
          if (path.length - i > 2) out.push(path.slice(i));
          path = path.slice(0, i + 1);
          if (path.length === 1 && !next.get(path[0])?.length) break;
        }
      }
    }
  return out;
}
/** fills a loop in its own best plane; the result runs with the reversed patch (the way the loop goes) */
function cap(l: V3[], earcut: EarcutFn): Tri[] {
  let m: V3 = [0, 0, 0];
  for (let i = 0; i < l.length; i++) m = add(m, cross(sub(l[i], l[0]), sub(l[(i + 1) % l.length], l[0])));
  const flat = len(m) > 1e-9 ? unit(m) : ([0, 0, 1] as V3);
  const [a, b] = across(flat);
  // a hair of disorder: points exactly in line would be left out, and the fill would no longer meet its neighbours
  const wide = Math.sqrt(len(m)) * 1e-6 + 1e-7;
  const q = l.flatMap((p, i) => [dot(p, a) + wide * Math.sin(i * 12.9898), dot(p, b) + wide * Math.sin(i * 78.233)]);
  const t = l.length === 3 ? [0, 1, 2] : earcut(q), out: Tri[] = [];
  if (t.length !== 3 * (l.length - 2)) return l.slice(2).map((_, i): Tri => [0, i + 1, i + 2]);
  if (l.length === 3) return [[0, 1, 2]];
  for (let i = 0; i < t.length; i += 3) {
    const [x, y, z] = [t[i], t[i + 1], t[i + 2]];
    const s = (q[y * 2] - q[x * 2]) * (q[z * 2 + 1] - q[x * 2 + 1]) - (q[z * 2] - q[x * 2]) * (q[y * 2 + 1] - q[x * 2 + 1]);
    out.push(s >= 0 ? [x, y, z] : [x, z, y]);
  }
  return out;
}
const zMode = (l: V3[]) => {
  // the height most of the line runs at
  const w = new Map<number, number>();
  for (let i = 0; i < l.length; i++) {
    const a = l[i], b = l[(i + 1) % l.length], k = Math.round(a[2] * 20);
    if (Math.abs(a[2] - b[2]) < 0.02) w.set(k, (w.get(k) || 0) + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  let z = l.reduce((s, p) => s + p[2], 0) / l.length, m = 0;
  for (const [k, d] of w) if (d > m) (m = d), (z = k / 20);
  return z;
};
type XY = [number, number];
const areaXY = (l: number[][]) => l.reduce((s, p, i) => s + p[0] * l[(i + 1) % l.length][1] - l[(i + 1) % l.length][0] * p[1], 0) / 2;

type SkirtIn = {
  rims: V3[][]; notches: boolean; bits: SteelIn["bits"]; toL: (p: V3) => V3; b0: V3; b1: V3; mid: number; profile: { u: V3; h: [number, number][] } | null;
  keep: <T>(x: T) => T; solid: (v: Float32Array, t: Uint32Array) => any; brick: (a: V3, b: V3) => any;
};
/** The parting surface out to the box, and the solid below it that splits the box. It leaves the line square to it and square to the
 *  pull, so a line that is not level gives a surface that is not level. A sketched line is carried straight through instead. */
function makeSkirt(M: any, earcut: EarcutFn, I: SkirtIn): { below: any; tris: V3[]; flat: boolean; notes: string[] } {
  const { b0, b1, keep } = I, out = 5, z0 = b0[2] - out;
  const x0 = b0[0] - out, y0 = b0[1] - out, x1 = b1[0] + out, y1 = b1[1] + out;
  const biggest = (l: XY[][]) => l.reduce((x, y) => (Math.abs(areaXY(y)) > Math.abs(areaXY(x)) ? y : x), [] as XY[]);
  /** the line seen along the pull, without points that fall on each other */
  const outline = (l: V3[]) => biggest(keep(keep(new M.CrossSection([l.map((p) => [p[0], p[1]])], "NonZero")).simplify(1e-3)).toPolygons());
  const level = (z: number, hole: V3[] | null, notes: string[] = []) => {
    const q: XY[] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], h = hole ? outline(hole) : [];
    let all = [...q, ...h], t: Tri[];
    try {
      t = fill(all, h.length ? [4] : [], earcut);
    } catch {
      (all = q), (t = fill(q, [], earcut)); // for the picture only: the cut is the plane
    }
    return { below: I.brick([x0, y0, z0], [x1, y1, z]), tris: t.flat().map((i): V3 => [all[i][0], all[i][1], z]), flat: true, notes };
  };
  if (I.profile) {
    const { u, h } = I.profile, w: V3 = cross(u, [0, 0, 1]), far = Math.hypot(x1 - x0, y1 - y0) + Math.hypot(b0[0] + b1[0], b0[1] + b1[1]);
    const top: XY[] = [[-far, h[0][1]], ...h.filter((p) => Math.abs(p[0]) < far), [far, h[h.length - 1][1]]];
    if (top.every((p) => Math.abs(p[1] - top[0][1]) < 1e-3)) return level(top[0][1], null);
    const at = (p: XY, k: number): V3 => [u[0] * p[0] + w[0] * k, u[1] * p[0] + w[1] * k, p[1]];
    // a prism: x along the line, z along the pull, carried through the box
    const poly: XY[] = [[-far, z0], [far, z0], ...[...top].reverse()];
    const n = poly.length, v: number[] = [], f: number[] = [], t = fill(poly, [], earcut);
    for (const p of poly) v.push(...at(p, -far), ...at(p, far));
    // u, pull and w = u x pull: seen from +w the outline runs the other way
    for (const [a, b, c] of t) f.push(a * 2, c * 2, b * 2, a * 2 + 1, b * 2 + 1, c * 2 + 1);
    for (let i = 0; i < n; i++) {
      const a = i * 2, b = ((i + 1) % n) * 2;
      f.push(a, b, b + 1, a, b + 1, a + 1);
    }
    let s = I.solid(Float32Array.from(v), Uint32Array.from(f));
    if (s.volume() < 0) {
      for (let i = 0; i < f.length; i += 3) [f[i + 1], f[i + 2]] = [f[i + 2], f[i + 1]];
      s = I.solid(Float32Array.from(v), Uint32Array.from(f));
    }
    // the surface itself, cut off at the box
    const tris: V3[] = [];
    for (let i = 1; i < top.length; i++) {
      let q = [at(top[i - 1], -far), at(top[i], -far), at(top[i], far), at(top[i - 1], far)];
      for (const [k, lim, sg] of [[0, b0[0], 1], [0, b1[0], -1], [1, b0[1], 1], [1, b1[1], -1]] as [number, number, number][]) {
        const r: V3[] = [];
        q.forEach((a, j) => {
          const b = q[(j + 1) % q.length], da = (a[k] - lim) * sg, db = (b[k] - lim) * sg;
          if (da >= 0) r.push(a);
          if (da >= 0 !== db >= 0) r.push(add(a, sub(b, a), da / (da - db)));
        });
        q = r;
      }
      for (let j = 2; j < q.length; j++) tris.push(q[0], q[j - 1], q[j]);
    }
    return { below: s, tris, flat: false, notes: [] };
  }
  if (!I.rims.length) return level(I.mid, null, ["No parting line was found on the part; the box is split at mid height."]);
  let rim = I.rims.reduce((x, y) => (Math.abs(areaXY(y)) > Math.abs(areaXY(x)) ? y : x));
  if (areaXY(rim) < 0) rim = [...rim].reverse();
  rim = bridge(rim, I);
  const zs = rim.map((p) => p[2]);
  if (Math.max(...zs) - Math.min(...zs) < 0.05) return level(zMode(rim), rim);
  // height of the line at the place on it nearest to (x, y)
  const height = (x: number, y: number) => {
    let best = Infinity, z = 0;
    for (let i = 0; i < rim.length; i++) {
      const a = rim[i], b = rim[(i + 1) % rim.length], ex = b[0] - a[0], ey = b[1] - a[1], l = ex * ex + ey * ey;
      const t = l > 1e-12 ? Math.max(0, Math.min(1, ((x - a[0]) * ex + (y - a[1]) * ey) / l)) : 0;
      const d = (a[0] + t * ex - x) ** 2 + (a[1] + t * ey - y) ** 2;
      if (d < best - 1e-12) (best = d), (z = a[2] + t * (b[2] - a[2]));
    }
    return z;
  };
  const room = Math.min(b1[0] - Math.max(...rim.map((p) => p[0])), b1[1] - Math.max(...rim.map((p) => p[1])), Math.min(...rim.map((p) => p[0])) - b0[0], Math.min(...rim.map((p) => p[1])) - b0[1]);
  const dense = (l: XY[], step: number): V3[] =>
    l.flatMap((a, i) => {
      const b = l[(i + 1) % l.length], n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
      return Array.from({ length: n }, (_, k): V3 => {
        const x = a[0] + ((b[0] - a[0]) * k) / n, y = a[1] + ((b[1] - a[1]) * k) / n;
        return [x, y, height(x, y)];
      });
    });
  const round = Math.hypot(x1 - x0, y1 - y0);
  const build = (first: V3[]) => {
    const rings: V3[][] = [first];
    const cs = keep(new M.CrossSection([first.map((p) => [p[0], p[1]])], "Positive"));
    for (const k of [0.04, 0.15, 0.4, 0.8]) {
      const l = keep(cs.offset(room * k, "Round", 2, 48)).toPolygons() as XY[][];
      rings.push(dense(biggest(l), round / 150));
    }
    rings.push(dense([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], round / 60));
    const v: number[] = [], f: number[] = [], tris: V3[] = [], from: number[] = [];
    for (const r of rings) {
      from.push(v.length / 6);
      for (const p of r) v.push(p[0], p[1], p[2], p[0], p[1], z0);
    }
    const all = rings.flat();
    for (let r = 1; r < rings.length; r++) {
      const O = rings[r], N = rings[r - 1], id = (i: number) => (i < O.length ? from[r] + i : from[r - 1] + i - O.length);
      for (const q of fill([...O, ...N].map((p): XY => [p[0], p[1]]), [O.length], earcut)) {
        const [a, b, c] = q.map(id);
        f.push(a * 2, b * 2, c * 2, a * 2 + 1, c * 2 + 1, b * 2 + 1);
        tris.push(all[a], all[b], all[c]);
      }
    }
    const wall = (s: number, m: number, turn: boolean) => {
      for (let i = 0; i < m; i++) {
        const a = (s + i) * 2, b = (s + ((i + 1) % m)) * 2;
        if (turn) f.push(a, b + 1, b, a, a + 1, b + 1);
        else f.push(a, b, b + 1, a, b + 1, a + 1);
      }
    };
    wall(from[rings.length - 1], rings[rings.length - 1].length, true), wall(0, first.length, false);
    const below = I.solid(Float32Array.from(v), Uint32Array.from(f));
    if (!(below.volume() > 0)) throw new Error("empty");
    return { below, tris, flat: false, notes: [] };
  };
  try {
    return build(rim);
  } catch {
    // a line that touches or crosses itself seen along the pull: its outer outline
    try {
      return build(dense(outline(rim), round / 150));
    } catch {
      return level(zMode(rim), null, ["No surface could be run out from this parting line; the box is split flat at the height most of it has. Sketch the line or pick other edges."]);
    }
  }
}
/** Where a slide or lifter borders the core the line is not a parting line, and at a small notch in the edge the core shuts off against
 *  the cavity: there it runs on straight in height from one side to the other. */
function bridge(rim: V3[], I: SkirtIn): V3[] {
  const key = (p: V3) => p.map((x) => Math.round(x * 50)).join(), own = new Set<string>(), B = I.bits, n = rim.length;
  for (let i = 0; i < B.piece.length; i++)
    if (B.piece[i] > 1) {
      const q = [0, 3, 6].map((k) => key(I.toL([B.pos[i * 9 + k], B.pos[i * 9 + k + 1], B.pos[i * 9 + k + 2]])));
      for (let k = 0; k < 3; k++) own.add(q[k] + "|" + q[(k + 1) % 3]).add(q[(k + 1) % 3] + "|" + q[k]);
    }
  const l = rim.map((p): V3 => [...p]);
  const step = (i: number) => Math.hypot(l[(i + 1) % n][0] - l[i % n][0], l[(i + 1) % n][1] - l[i % n][1]);
  /** levels the points between i and i + m */
  const run = (i: number, m: number) => {
    let all = 0, way = 0;
    for (let j = 0; j < m; j++) all += step(i + j);
    const a = l[i % n][2], b = l[(i + m) % n][2];
    for (let j = 1; j < m; j++) (way += step(i + j - 1)), (l[(i + j) % n][2] = a + ((b - a) * way) / (all || 1));
  };
  const theirs = rim.map((p, i) => own.has(key(p) + "|" + key(rim[(i + 1) % n])));
  const s = theirs.indexOf(false);
  if (s >= 0)
    for (let i = 0; i < n; ) {
      let m = 0;
      while (m < n && theirs[(s + i + m) % n]) m++;
      if (m > 1) run(s + i, m);
      i += m || 1;
    }
  if (I.notches) return l;
  // a notch: straight up (or down) and back again within a small part of the way round
  const total = l.reduce((x, _, i) => x + step(i), 0);
  const steep = (i: number) => (step(i) < 0.3 * Math.abs(l[(i + 1) % n][2] - l[i % n][2]) ? l[(i + 1) % n][2] - l[i % n][2] : 0);
  for (let i = 0; i < n; i++) {
    const up = steep(i);
    if (Math.abs(up) < 0.05) continue;
    let way = 0;
    for (let m = 1; m < n && way < NOTCH * total; m++) {
      way += step(i + m - 1);
      if (m > 1 && steep(i + m - 1) * up < 0 && Math.abs(l[(i + m) % n][2] - l[i][2]) < 0.5) {
        run(i, m);
        break;
      }
    }
  }
  return l;
}
const NOTCH = 0.2; // of the length of the line
/** triangles of a flat outline with a hole, every one the same way round and every point used */
function fill(p: XY[], holes: number[], earcut: EarcutFn): Tri[] {
  // a hair of disorder, or points exactly in line would be left out
  const big = Math.max(...p.map((q) => Math.abs(q[0]) + Math.abs(q[1]))) * 1e-8 + 1e-7;
  const q = p.flatMap((x, i) => [x[0] + big * Math.sin(i * 12.9898), x[1] + big * Math.sin(i * 78.233)]);
  const t = earcut(q, holes), out: Tri[] = [];
  if (t.length !== 3 * (p.length + 2 * holes.length - 2)) throw new Error("The parting surface does not close.");
  for (let i = 0; i < t.length; i += 3) {
    const [x, y, z] = [t[i], t[i + 1], t[i + 2]];
    out.push((q[y * 2] - q[x * 2]) * (q[z * 2 + 1] - q[x * 2 + 1]) - (q[z * 2] - q[x * 2]) * (q[y * 2 + 1] - q[x * 2 + 1]) >= 0 ? [x, y, z] : [x, z, y]);
  }
  return out;
}
