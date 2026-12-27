// SPDX-License-Identifier: MIT
// Which slides, lifters and parting a part gets: what the user sketched first, each sketch tried on the part as it is now; where a sketch
// no longer fits, or nothing was drawn, what the geometry asks for; and what no tool piece can form is said plainly.
import { across, add, analyse, cross, dirName, dot, len, neg, suggestLifters, suggestSlides, sub, type Lifter, type Result, type Setup, type Slide, type Surface, type Topo, type V3 } from "./mold.ts";

/** a sketch's name, and the part features made after it (it was drawn on an older shape) */
export type Drawn = { name?: string; older?: string[] };
export type Told = { what: "parting" | "slide" | "lifter"; name: string; source: "sketch" | "geometry"; why: string; older?: string[] };
export type Blocker = { kind: "undercut" | "lifter"; at: V3; area: number; why: string; faces: number[] };
export type Inferred = { setup: Setup; result: Result; told: Told[]; moldable: boolean; blockers: Blocker[]; special: string[] };

const LEFT = 1; // mm2 of undercut that counts as left over
const LEAN = Math.sin((0.5 * Math.PI) / 180);
const key = (d: V3) => d.map((x) => Math.round(x)).join();
const undercuts = (r: Result) => r.findings.filter((f) => f.kind === "undercut");
const mm2 = (a: number) => (a < 10 ? a.toFixed(1) : a.toFixed(0)) + " mm²";
const after = (o?: string[]) => (o?.length ? ` The part changed after it was drawn (${o.slice(0, 4).join(", ")}${o.length > 4 ? ` and ${o.length - 4} more` : ""}).` : "");

/** the height where the outside is widest: walls below it lean to the core, walls above it to the cavity (a split draft); null: one way only */
export function waist(T: Topo, D: V3): number | null {
  let down = 0, up = 0;
  const cen: V3 = [0, 1, 2].map((k) => (T.lo[k] + T.hi[k]) / 2) as V3;
  const ups: [number, number][] = [], downs: [number, number][] = [], eps = Math.max(0.01, T.diag * 1e-4);
  for (let t = 0; t < T.face.length; t++) {
    const p = [0, 1, 2].map((k) => T.pos[T.tri[3 * t + k]]);
    const x = cross(sub(p[1], p[0]), sub(p[2], p[0])), a = len(x) / 2;
    if (a < 1e-9) continue;
    const n: V3 = [x[0] / 2 / a, x[1] / 2 / a, x[2] / 2 / a], z = dot(n, D);
    if (Math.abs(z) > 0.5 || Math.abs(z) < LEAN) continue;
    const flat = add(n, D, -z), l = len(flat), w: V3 = [flat[0] / l, flat[1] / l, flat[2] / l];
    const c: V3 = [0, 1, 2].map((k) => (p[0][k] + p[1][k] + p[2][k]) / 3) as V3;
    // an inner wall, also one that looks out through a window in the wall opposite
    if (dot(sub(c, cen), w) < 0 || isFinite(T.bvh.cast(add(c, n, eps), w))) continue;
    const h = p.map((q) => dot(q, D));
    if (z < 0) (down += a), downs.push([Math.max(...h), a]);
    else (up += a), ups.push([Math.min(...h), a]);
  }
  if (down < 2 || up < 2) return null;
  // the walls' own edge: near the top, the height where most of the leaning wall ends (a corner blend goes a few hundredths past it)
  const peak = downs.reduce((m, [h]) => Math.max(m, h), -Infinity), ends = downs.filter(([h]) => h > peak - 0.3);
  const at = (h: number) => ends.reduce((s, [g, a]) => s + (Math.abs(g - h) < 0.002 ? a : 0), 0);
  const top = ends.reduce((b, [h]) => (at(h) > at(b) ? h : b), peak);
  const above = ups.reduce((s, [h, a]) => s + (h > top - 0.5 ? a : 0), 0);
  return above > 0.8 * up ? top : null;
}

/** the part's outline seen along D, when it has no hollows (else null: a hull would take in places outside the part) */
export function silhouette(T: Topo, D: V3, at?: number, inset = 0.1): V3[] | null {
  const [u, v] = across(D);
  // at the height where the part's outside parts (something that sticks out further up is not under the part)
  const rim = at == null ? T.pos : T.pos.filter((p) => Math.abs(dot(p, D) - at) < 0.5);
  const P = rim.map((p) => [dot(p, u), dot(p, v)] as [number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (Q: [number, number][]) => {
    const h: [number, number][] = [];
    for (const q of Q) {
      while (h.length > 1) {
        const a = h[h.length - 2], b = h[h.length - 1], l = Math.hypot(q[0] - a[0], q[1] - a[1]) || 1;
        if (((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0])) / l > 0.01) break;
        h.pop();
      }
      h.push(q);
    }
    return h.slice(0, -1);
  };
  const H = [...half(P), ...half([...P].reverse())];
  if (H.length < 3) return null;
  const lo = Math.min(...T.pos.map((p) => dot(p, D))), x0 = P[0][0], x1 = P[P.length - 1][0];
  const y0 = Math.min(...P.map((p) => p[1])), y1 = Math.max(...P.map((p) => p[1]));
  let all = 0, hit = 0;
  for (let i = 0; i < 24; i++)
    for (let j = 0; j < 24; j++) {
      const x = x0 + ((i + 0.51) / 24) * (x1 - x0), y = y0 + ((j + 0.51) / 24) * (y1 - y0);
      if (!H.every((a, k) => { const b = H[(k + 1) % H.length]; return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) >= 0; })) continue;
      all++;
      if (isFinite(T.bvh.cast(add(add([u[0] * x, u[1] * x, u[2] * x], v, y), D, lo - 1), D))) hit++;
    }
  // a little inside the outside, within the wall: run exactly along the walls, it would take a skin of steel off the cavity
  const line = H.map((a, i) => {
    const b = H[(i + 1) % H.length], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, n = [-(b[1] - a[1]) / l, (b[0] - a[0]) / l];
    return { n, c: n[0] * a[0] + n[1] * a[1] + inset };
  });
  const In = H.map((q, i): [number, number] => {
    const a = line[(i + H.length - 1) % H.length], b = line[i], det = a.n[0] * b.n[1] - a.n[1] * b.n[0];
    return Math.abs(det) < 1e-6 ? [q[0] + inset * b.n[0], q[1] + inset * b.n[1]] : [(a.c * b.n[1] - b.c * a.n[1]) / det, (a.n[0] * b.c - b.n[0] * a.c) / det];
  });
  return hit >= 0.97 * all ? In.map((q) => add(add([u[0] * q[0], u[1] * q[0], u[2] * q[0]], v, q[1]), D, lo)) : null;
}

export function infer(T: Topo, S: Surface, given: Setup): Inferred {
  const told: Told[] = [];
  const name = (x: Drawn, d: string) => x.name ?? d;
  const bare = (s: Setup): Setup => ({ ...s, slides: [], lifters: [] });
  const score = (r: Result) => undercuts(r).reduce((s, f) => s + f.area, 0);

  // --- parting
  let setup: Setup = { ...given };
  let base = analyse(T, S, bare(setup));
  const D = base.pull, H = T.pos.map((p) => dot(p, D)), lo = Math.min(...H), hi = Math.max(...H);
  const w = waist(T, D), drawn = given.parting as Setup["parting"] & Drawn & { outline?: V3[]; at?: V3 };
  const atHeight = (h: number, outline?: V3[] | null) =>
    ({ kind: "plane", at: [D[0] * h, D[1] * h, D[2] * h], n: D, from: "geometry", ...(outline ? { outline } : {}) }) as unknown as Setup["parting"];
  let outline = drawn.kind === "plane" ? drawn.outline ?? null : null;
  if (outline) {
    const [u, v] = across(D);
    const off = Math.max(...[u, neg(u), v, neg(v)].map((d) => Math.abs(Math.max(...outline!.map((p) => dot(p, d))) - Math.max(...T.pos.map((p) => dot(p, d))))));
    if (off > 1) {
      outline = silhouette(T, D);
      told.push({ what: "parting", name: name(drawn, "Parting line") + " (outline)", source: "geometry", older: drawn.older, why: `Its outline is ${off.toFixed(1)} mm off the part's own.${after(drawn.older)}` });
    }
  }
  let why = "", height = w ?? lo;
  if (drawn.kind === "none") why = "No parting line is drawn.";
  else if (drawn.kind === "plane") {
    const h = dot(drawn.at!, D);
    if (h < lo - 0.5 || h > hi + 0.5) why = `It lies outside the part (at ${h.toFixed(1)} mm, the part runs from ${lo.toFixed(1)} to ${hi.toFixed(1)} mm).`;
    else if (w != null && Math.abs(w - h) > 0.5) why = `It is at ${h.toFixed(1)} mm, but the outside is widest at ${w.toFixed(1)} mm.`;
  }
  if (!why && drawn.kind !== "none") {
    // it lies on the part: does it trap more than the height the geometry asks for?
    const b = analyse(T, S, bare({ ...setup, pull: D, flip: false, parting: atHeight(height, outline ?? silhouette(T, D, height, Math.min(0.8, 0.4 * S.nominal)) ?? silhouette(T, D)) }));
    if (score(base) > score(b) + Math.max(5, 0.1 * score(b))) why = `It traps ${mm2(score(base) - score(b))} more of the part than a line at ${height.toFixed(1)} mm.`;
  }
  if (why) {
    setup = { ...setup, pull: D, flip: false, parting: atHeight(height, outline ?? silhouette(T, D, height, Math.min(0.8, 0.4 * S.nominal)) ?? silhouette(T, D)) };
    base = analyse(T, S, bare(setup));
    told.push({ what: "parting", name: name(drawn, "Parting line"), source: "geometry", older: drawn.older, why: `${why}${after(drawn.older)} The parting is at ${height.toFixed(1)} mm.` });
  } else {
    if (drawn.kind === "plane") setup = { ...setup, parting: { ...drawn, ...(outline ? { outline } : { outline: undefined }) } as Setup["parting"] };
    told.push({ what: "parting", name: name(drawn, "Parting line"), source: "sketch", older: drawn.older, why: "Fits the part as it is now." });
  }

  /** what the kept pieces leave: slides for the ways none of them takes, lifters for the inside, then a slide of the same way */
  const fill = (s: Setup): { setup: Setup; result: Result; slides: Slide[]; lifters: Lifter[] } => {
    let r = analyse(T, S, s);
    const slides: Slide[] = [], lifters: Lifter[] = [];
    const have = new Set(s.slides.map((x) => key(x.dir)));
    const open = () => new Set(undercuts(r).filter((f) => f.slide).map((f) => key(f.slide!)));
    const all = undercuts(r).length ? suggestSlides(T, S, s).map((x) => x.slide) : [];
    const put = (sl: Slide[], li: Lifter[]) => {
      if (!sl.length && !li.length) return;
      slides.push(...sl), lifters.push(...li);
      s = { ...s, slides: [...s.slides, ...sl], lifters: [...s.lifters, ...li] };
      r = analyse(T, S, s);
    };
    let o = open();
    put(all.filter((x) => o.has(key(x.dir)) && !have.has(key(x.dir))), []);
    put([], suggestLifters(T, r).lifters);
    o = open();
    put(all.filter((x) => o.has(key(x.dir)) && !slides.includes(x)), []);
    return { setup: s, result: r, slides, lifters };
  };
  const says = (what: "slide" | "lifter", d: V3, s: string): Told => ({ what, name: `${what === "slide" ? "Slide" : "Lifter"} ${dirName(d)}`, source: "geometry", why: s });

  // --- the user's slides, one by one
  const keepS: Slide[] = [], tellS: Told[] = [];
  for (const s of setup.slides) {
    const d = s as Slide & Drawn, nm = name(d, `Slide ${dirName(s.dir)}`);
    const r = analyse(T, S, { ...setup, slides: [...keepS, s], lifters: [] });
    const formed = r.pieces[2 + keepS.length].area;
    const left = undercuts(r).filter((f) => f.slide && key(f.slide) === key(s.dir)).reduce((a, f) => a + f.area, 0);
    let bad = formed < 0.5 ? "Nothing of the part inside its outline can be formed from its side." : "";
    if (!bad && left > LEFT && d.older?.length) {
      const b = analyse(T, S, { ...setup, slides: [...keepS, { ...s, region: { kind: "auto" } }], lifters: [] });
      if (score(b) < score(r) - LEFT) bad = `It misses ${mm2(left)} that has to be formed from its side.`;
    }
    if (!bad) keepS.push(s);
    tellS.push({ what: "slide", name: nm, source: bad ? "geometry" : "sketch", older: d.older,
      why: bad ? bad + after(d.older) : left > LEFT ? `Used as drawn; ${mm2(left)} beside it needs another piece.` : "Fits the part as it is now." });
  }
  // --- the user's lifters
  let keepL = [...setup.lifters];
  const tellL = new Map<string, Told>();
  for (const l of setup.lifters) {
    const d = l as Lifter & Drawn, nm = name(d, `Lifter ${dirName(l.dir)}`), old = !!d.older?.length;
    const r = analyse(T, S, { ...setup, slides: keepS, lifters: keepL });
    const i = r.lifters.find((x) => x.id === l.id)!, k = r.pieces[2 + keepS.length + keepL.indexOf(l)];
    const others = keepL.filter((x) => x !== l);
    let bad = k.area < 0.5 ? "Nothing inside its outline can slip out its way." : old && i.area < 0.5 ? "No undercut is left inside its outline." : "";
    if (!bad && old && i.state === "bad") {
      const a = fill({ ...setup, slides: keepS, lifters: keepL }).result, b = fill({ ...setup, slides: keepS, lifters: others }).result;
      const n = (x: Result) => x.lifters.filter((q) => q.state === "bad").length;
      if (score(b) < score(a) - LEFT || (score(b) < score(a) + LEFT && n(b) < n(a))) bad = i.note;
    }
    if (bad) keepL = others;
    tellL.set(l.id, { what: "lifter", name: nm, source: bad ? "geometry" : "sketch", older: d.older, why: bad ? bad + after(d.older) : i.note || "Fits the part as it is now." });
  }
  let got = fill({ ...setup, slides: keepS, lifters: keepL });
  // sketches that leave something locked which the geometry alone can free do not fit either
  if (score(got.result) > LEFT && (keepS.length || keepL.length)) {
    const g = fill(bare(setup));
    if (score(g.result) < score(got.result) - LEFT) {
      for (const t of [...tellS, ...tellL.values()])
        if (t.source === "sketch") (t.source = "geometry"), (t.why = `With it ${mm2(score(got.result))} stays locked, without it ${mm2(score(g.result))}.${after(t.older)}`);
      got = g;
    }
  }
  // a drawn slide the part no longer needs is still used, and said to be optional
  for (const t of tellS.filter((x) => x.source === "sketch")) {
    const s = keepS[tellS.filter((x) => x.source === "sketch").indexOf(t)];
    const without = fill({ ...setup, slides: keepS.filter((x) => x !== s), lifters: keepL });
    if (score(without.result) <= score(got.result) + LEFT && !without.slides.length && without.lifters.length <= got.lifters.length)
      t.why = "Works as drawn, but it is optional: the cavity, core and other pieces can form everything without it.";
  }
  told.push(...tellS, ...tellL.values());
  told.push(...got.slides.map((x) => says("slide", x.dir, "Added for an undercut that no sketch covers.")), ...got.lifters.map((x) => says("lifter", x.dir, "Added for an undercut that no sketch covers.")));

  // --- a lifter that cannot work leaning may work as an inside slide; what is left after that cannot be molded as drawn
  const special: string[] = [], blockers: Blocker[] = [];
  let r = got.result;
  for (const i of r.lifters.filter((x) => x.state === "bad")) {
    const n = got.setup.lifters.findIndex((x) => x.id === i.id), l = got.setup.lifters[n];
    const t = analyse(T, S, { ...got.setup, lifters: got.setup.lifters.map((x, k) => (k === n ? { ...x, inside: true } : x)) });
    const label = `Lifter ${n + 1} (${dirName(l.dir)})`, as = t.lifters.find((x) => x.id === i.id)!;
    if (as.state !== "bad" && score(t) < score(r) + LEFT) special.push(`${label} cannot work as a leaning lifter (${i.note}) It needs an inside slide or a collapsible core.`);
    else {
      const m = l.foot.reduce((s, p) => add(s, p, 1 / l.foot.length), [0, 0, 0] as V3);
      blockers.push({ kind: "lifter", at: add(m, D, i.low - dot(m, D)), area: i.area, why: `${label}: ${i.note}`, faces: [] });
    }
  }
  for (const f of undercuts(r)) if (f.area > LEFT) blockers.push({ kind: "undercut", at: f.at, area: f.area, why: f.detail, faces: f.faces });
  return { setup: got.setup, result: r, told, moldable: !blockers.length, blockers, special };
}
