// SPDX-License-Identifier: MIT
// node --test test/mold.test.ts   (parts: make_fixtures.py)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyse, buildTopo, chainMid, closeLine, dirName, loopInfo, lineNormal, loopsThrough, meeting, nearestChain, prepare, footSeen, fromAngles, toAngles, suggestLifters, suggestSlides, type Setup, type V3 } from "../mold.ts";

import { infer, waist } from "../infer.ts";
import Module from "manifold-3d";
import earcut from "three/src/extras/lib/earcut.js";
import { buildSteel, steelInput } from "./toolsteel.ts";

const fix = JSON.parse(readFileSync(new URL("./mold_fixtures.json", import.meta.url), "utf8"));
const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const load = (k: string, m = I4) => {
  const T = buildTopo(fix[k], m);
  return { T, S: prepare(T) };
};
const setup = (u: Partial<Setup> = {}): Setup => ({ pull: null, flip: false, parting: { kind: "none" }, slides: [], lifters: [], stroke: null, resin: { name: "", supplier: "", shrink: null }, limits: { draft: 1, wallMin: 1.2, wallMax: 3.5 }, ...u });
const near = (a: number, b: number, tol: number, what = "") => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} should be ${b} +- ${tol}`);
const rim = (T: any, p: V3): V3[] => loopsThrough(T, nearestChain(T, p).id, [0, 0, 1])[0].map((i) => chainMid(T.chains[i]));

test("edges: a box cap has 24 edges and one click finds the whole bottom outline", () => {
  const { T } = load("cap");
  assert.equal(T.chains.length, 24);
  const ids = loopsThrough(T, nearestChain(T, [0, -20, 0]).id, [0, 0, 1])[0];
  const l = loopInfo(T, ids);
  assert.ok(l.closed);
  near(ids.reduce((s, i) => s + T.chains[i].len, 0), 200, 0.01, "length");
  assert.equal(dirName(l.normal!).slice(1), "Z");
});

test("an open line is reported and can be closed along the edges", () => {
  const { T } = load("cap");
  const ids = ([[0, -20, 0], [30, 0, 0], [0, 20, 0]] as V3[]).map((p) => nearestChain(T, p).id);
  const l = loopInfo(T, ids);
  assert.ok(!l.closed);
  near(l.gap, 40, 0.01, "gap");
  assert.ok(loopInfo(T, closeLine(T, ids, [0, 0, 1])!).closed);
});

test("cap: line on the bottom outline gives +Z, cavity outside, core inside, zero draft on every wall", () => {
  const { T, S } = load("cap");
  const r = analyse(T, S, setup({ parting: { kind: "edges", edges: rim(T, [0, -20, 0]) } }));
  assert.equal(r.from, "line");
  assert.equal(dirName(r.pull), "+Z");
  near(r.pieces[0].area, 60 * 40 + 200 * 20, 1, "cavity");
  near(r.pieces[1].area, 56 * 36 + 184 * 18 + (2400 - 2016), 1, "core");
  assert.equal(r.totals.undercut, 0);
  near(r.totals.draft, 200 * 20 + 184 * 18, 1, "no-draft area");
  near(r.nominal, 2, 0.01, "wall");
  assert.equal(r.totals.thin, 0);
  assert.equal(r.totals.thick, 0);
});

test("cap with 2 degrees draft passes at 1 degree and fails at 3", () => {
  const { T, S } = load("drafted");
  const p = setup({ parting: { kind: "edges", edges: rim(T, [0, -20, 0]) } });
  assert.equal(analyse(T, S, p).findings.length, 0);
  assert.ok(analyse(T, S, { ...p, limits: { ...p.limits, draft: 3 } }).totals.draft > 5000);
});

test("window: an undercut that a slide from the front frees, with or without a parting line", () => {
  const { T, S } = load("window");
  for (const parting of [{ kind: "none" }, { kind: "edges", edges: rim(T, [20, -20, 0]) }] as Setup["parting"][]) {
    const r = analyse(T, S, setup({ parting }));
    const u = r.findings.filter((f) => f.kind === "undercut");
      near(r.totals.undercut, 2 * (10 + 6) * 2, 0.5, "undercut area");
    assert.equal(u.length, 1);
    assert.equal(dirName(u[0].slide!), "-Y");
    const s = analyse(T, S, setup({ parting, slides: [{ id: "a", dir: [0, -1, 0], region: { kind: "auto" } }] }));
    assert.equal(s.totals.undercut, 0);
    near(s.pieces[2].area, 64, 0.5, "slide area");
  }
});

test("windows in opposite walls go to the slide on their own side", () => {
  const { T, S } = load("both");
  const r = analyse(T, S, setup({ slides: [{ id: "a", dir: [0, -1, 0], region: { kind: "auto" } }, { id: "b", dir: [0, 1, 0], region: { kind: "auto" } }] }));
  assert.equal(r.totals.undercut, 0);
  near(r.pieces[2].area, 64, 0.5, "front");
  near(r.pieces[3].area, 64, 0.5, "back");
});

test("a sketched outline makes the slide's own face: it cuts the wall exactly", () => {
  const { T, S } = load("window");
  const pts: V3[] = [[-10, -30, 4], [10, -30, 4], [10, -30, 16], [-10, -30, 16]];
  const r = analyse(T, S, setup({ slides: [{ id: "a", dir: [0, -1, 0], region: { kind: "outline", pts } }] }));
  assert.equal(r.totals.undercut, 0);
  // wall inside the outline 20 x 12 less the 10 x 6 window, plus the window's own 4 sides; the far wall seen through it stays with the core
  near(r.pieces[2].area, 240 - 60 + 64, 0.5, "slide area");
  assert.equal(r.slideWalls[0].tris.length, 4 * 18);
});

test("boss is a thick section, plain walls are not", () => {
  const { T, S } = load("boss");
  const r = analyse(T, S, setup());
  assert.ok(r.findings.some((f) => f.kind === "thick"));
  const worst = Math.max(...r.wall);
  assert.ok(worst > 8 && worst < 13, "boss " + worst);
});

test("round bar: a sketched line at mid height has no undercut, one 5 mm higher has", () => {
  const { T, S } = load("rod");
  const line = (z: number): Setup["parting"] => ({ kind: "sketch", view: [0, 1, 0], pts: [[-25, 0, z], [25, 0, z]] });
  const r = analyse(T, S, setup({ parting: line(0) }));
  assert.equal(dirName(r.pull).slice(1), "Z");
  near(r.totals.undercut, 0, 0.5, "undercut");
  near(r.pieces[0].area, r.pieces[1].area, 5, "halves");
  const h = analyse(T, S, setup({ parting: line(5) }));
  // the band between z 0 and 5 leans the wrong way: 2 sides x 50 long x 30 degrees of a 10 mm radius
  near(h.totals.undercut, 2 * 50 * 10 * (Math.PI / 6), 25, "band");
});

test("a stepped sketched line follows its steps", () => {
  const { T, S } = load("cap");
  const r = analyse(T, S, setup({ pull: [0, 0, 1], parting: { kind: "sketch", view: [0, 1, 0], pts: [[-30, 0, 5], [0, 0, 5], [0, 0, 10], [30, 0, 10]] } }));
  // outside below the line belongs to the core half: 60 x 5 + 60 x 10 on front and back... left 40 x 5, right 40 x 10
  const outerBelow = 2 * (30 * 5 + 30 * 10) + 40 * 5 + 40 * 10;
  near(r.pieces[0].area, 2400 + 4000 - outerBelow, 5, "cavity");
});

test("the same part turned on its side finds its own direction", () => {
  // part Z -> design X
  const m = [0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 5, 6, 7, 1];
  const { T, S } = load("window", m);
  const g = analyse(T, S, setup());
  assert.equal(dirName(g.pull), "+X");
});

test("cap with a slot open below: one click on the outer edge follows the outside, over the slot", () => {
  const { T, S } = load("slot");
  const base = analyse(T, S, setup());
  const ids = loopsThrough(T, nearestChain(T, [0, 20, 0]).id, [0, 0, 1], meeting(T, base))[0];
  assert.ok(loopInfo(T, ids).closed);
  const r = analyse(T, S, setup({ parting: { kind: "edges", edges: ids.map((i) => chainMid(T.chains[i])) } }));
  assert.equal(r.from, "line");
  assert.equal(dirName(r.pull), "+Z");
  assert.equal(r.totals.undercut, 0);
  // the outline of the rim alone (outside and inside edges) must not leave the inside stuck to the cavity
  const rim = T.chains.filter((c) => c.pts.every((p) => Math.abs(p[2]) < 1e-6));
  const q = analyse(T, S, setup({ parting: { kind: "edges", edges: rim.map(chainMid) } }));
  assert.equal(q.totals.undercut, 0);
  assert.ok(q.pieces[1].area > 4000);
});

test("a step in a sketched line does not tilt the pull, a line that slopes all the way does", () => {
  const { T } = load("cap");
  const step = lineNormal(T, { kind: "sketch", view: [1, 0, 0], pts: [[0, -6, 0], [0, 0, 8], [0, 20, 8]] })!;
  near(Math.abs(step[2]), 1, 1e-9);
  const slope = lineNormal(T, { kind: "sketch", view: [1, 0, 0], pts: [[0, -20, 0], [0, 20, 8]] })!;
  near(Math.abs(slope[2]), Math.cos(Math.atan(0.2)), 1e-9);
});

test("slides are suggested where a window needs them, none for a plain cap", () => {
  const c = load("cap"), w = load("both");
  assert.equal(suggestSlides(c.T, c.S, setup()).length, 0);
  const s = suggestSlides(w.T, w.S, setup()).map((x) => dirName(x.slide.dir)).sort();
  assert.deepEqual(s, ["+Y", "-Y"]);
});

test("a flat parting surface: its normal is the pull, its height splits the walls", () => {
  const { T, S } = load("cap");
  const r = analyse(T, S, setup({ parting: { kind: "plane", at: [0, 0, 12], n: [0, 0, 1] } }));
  assert.equal(dirName(r.pull), "+Z");
  near(r.pieces[0].area, 60 * 40 + 200 * 8, 5, "cavity above the plane");
});

test("a catch inside gets one lifter: way, depth, travel and angle", () => {
  const { T, S } = load("clip");
  const s = setup();
  assert.equal(suggestSlides(T, S, s).length, 0);
  const l = suggestLifters(T, analyse(T, S, s)).lifters;
  assert.equal(l.length, 1);
  assert.equal(dirName(l[0].dir), "-X");
  const r = analyse(T, S, { ...s, lifters: l }), f = r.lifters[0];
  near(r.totals.undercut, 0, 0.1, "left");
  assert.ok(f.depth >= 3 && f.depth <= 3.6, `depth ${f.depth}: 3 mm, and at most one bit of surface more`);
  near(f.travel, f.depth + 2, 1e-6, "travel");
  near(f.stroke, 30, 0.05, "stroke"); // the cap's 20 mm and 10 more
  near(f.angle, (Math.atan(f.travel / 30) * 180) / Math.PI, 0.05, "angle");
  const far = analyse(T, S, { ...s, lifters: l, stroke: 60 }).lifters[0];
  near(far.angle, (Math.atan(f.travel / 60) * 180) / Math.PI, 0.05, "a longer stroke makes it more upright");
});

const M: any = await (Module as any)();
M.setup();
const volume = (k: string) => {
  const p = fix[k].positions, t = fix[k].indices, q = (i: number) => p.slice(t[i] * 3, t[i] * 3 + 3);
  let v = 0;
  for (let i = 0; i < t.length; i += 3) {
    const [a, b, c] = [q(i), q(i + 1), q(i + 2)];
    v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
  }
  return Math.abs(v) / 1000;
};
for (const k of ["cap", "window", "both", "clip", "boss", "slot", "drafted", "arch", "step"])
  test(`mold blocks of "${k}": they fill the box, the part has its shrinkage, nothing catches`, () => {
    const { T, S } = load(k);
    const s = setup({ resin: { name: "", supplier: "", shrink: 0.5 } });
    s.slides = suggestSlides(T, S, s).map((x) => x.slide);
    s.lifters = suggestLifters(T, analyse(T, S, s)).lifters;
    const b = buildSteel(M, earcut, steelInput(T, analyse(T, S, s), s));
    near(b.blocks.reduce((n, x) => n + x.vol, 0), (b.box[0] * b.box[1] * b.box[2]) / 1000, 0.05, "all pieces together");
    near(b.scale, 1 / 0.995, 1e-9, "scale");
    near(b.blocks.at(-1)!.vol, volume(k) * b.scale ** 3, 0.01, "part");
    assert.equal(b.blocks.length, 3 + s.slides.length + s.lifters.length);
    assert.deepEqual(b.hits, []);
  });

test("a catch without its lifter is found when the blocks move", () => {
  const { T, S } = load("clip");
  const s = setup({ resin: { name: "", supplier: "", shrink: 0.5 } });
  const b = buildSteel(M, earcut, steelInput(T, analyse(T, S, s), s));
  assert.ok(b.hits.some((h) => h.name === "Core" && h.mm3 > 5), JSON.stringify(b.hits));
});

const shrunk = (u: Partial<Setup> = {}) => setup({ resin: { name: "", supplier: "", shrink: 0.5 }, ...u });
const blocks = (T: any, S: any, s: Setup) => buildSteel(M, earcut, steelInput(T, analyse(T, S, s), s));

test("directions as two angles come back the same", () => {
  for (const up of [[0, 0, 1], [0, 1, 0], [0.6, 0, 0.8]] as V3[])
    for (const [a, b] of [[0, 0], [30, 0], [-120, 25], [75, -60]]) {
      const [x, y] = toAngles(fromAngles(a, b, up), up);
      near(x, a, 0.01, "turn"), near(y, b, 0.01, "tilt");
    }
});

test("the user's inside slide: it does not lean, rises with the part, then slips free", () => {
  const { T, S } = load("clip");
  const s = shrunk();
  s.lifters = suggestLifters(T, analyse(T, S, s)).lifters.map((l) => ({ ...l, inside: true }));
  const r = analyse(T, S, s);
  assert.equal(r.lifters[0].angle, 0);
  assert.equal(r.lifters[0].state, "ok");
  near(r.totals.undercut, 0, 0.1, "left");
  const b = blocks(T, S, s);
  assert.deepEqual(b.hits, []);
  assert.ok(b.stages.some((x) => x.text === "Inside slides pull back"));
  const m = b.moves[b.blocks.findIndex((x) => x.kind === "lifter")];
  assert.equal(m.length, 2);
  near(Math.hypot(m[0].by[0], m[0].by[1]), 0, 1e-6, "rises straight");
  // pulled before the core is out of its way: said, not hidden
  assert.ok(blocks(T, S, { ...s, stroke: 3 }).hits.some((h) => /runs into the core/.test(h.text)));
});

test("a tilted way is taken as given, and its catches are found", () => {
  const { T, S } = load("clip");
  const s = shrunk();
  const l = suggestLifters(T, analyse(T, S, s)).lifters[0];
  const turn = (deg: number) => {
    const c = Math.cos((deg * Math.PI) / 180), n = Math.sin((deg * Math.PI) / 180);
    return { ...s, lifters: [{ ...l, own: true, dir: [-c, 0, n] as V3 }] };
  };
  // the catch lies over the lifter's lower part: up and away is blocked by it on the way, down and away is free
  const a = analyse(T, S, turn(20)), b = analyse(T, S, turn(-20));
  near(a.pieces.at(-1)!.dir[2], Math.sin(Math.PI / 9), 1e-6, "direction kept");
  assert.notEqual(a.totals.undercut < 1 && b.totals.undercut < 1, true, "one of the two ways is blocked");
});

test("own travel: too short is said, long enough frees", () => {
  const { T, S } = load("clip");
  const s = shrunk();
  const l = suggestLifters(T, analyse(T, S, s)).lifters[0];
  const short = analyse(T, S, { ...s, lifters: [{ ...l, travel: 1 }] });
  assert.equal(short.lifters[0].state, "bad");
  assert.ok(short.totals.undercut > 10);
  assert.ok(analyse(T, S, { ...s, lifters: [{ ...l, travel: 9 }] }).totals.undercut < 0.1);
});

test("an insert outlined from the side it faces; one drawn where nothing hangs under is made all the same", () => {
  const c = load("clip"), s = shrunk();
  const r = analyse(c.T, c.S, s);
  const box = (y0: number, y1: number, z0: number, z1: number): V3[] => [[0, y0, z0], [0, y1, z0], [0, y1, z1], [0, y0, z1]];
  const f = footSeen(c.T, r, [-1, 0, 0], box(-6, 6, 4, 14))!;
  near(f.bottom, 4, 1e-6, "lower end");
  near(Math.max(...f.foot.map((p) => p[1])), 6, 1e-6, "width as drawn");
  const mine = { ...s, lifters: [{ id: "a", dir: [-1, 0, 0] as V3, by: "sketch" as const, own: true, ...f }] };
  const q = analyse(c.T, c.S, mine);
  near(q.totals.undercut, 0, 0.1, "left");
  near(q.lifters[0].low, 4, 1e-6);
  assert.deepEqual(blocks(c.T, c.S, mine).hits, []);
  const p = load("cap"), g = footSeen(p.T, analyse(p.T, p.S, s), [-1, 0, 0], box(-6, 6, 4, 14))!;
  const plain = { ...s, lifters: [{ id: "a", dir: [-1, 0, 0] as V3, by: "sketch" as const, own: true, ...g }] };
  assert.equal(analyse(p.T, p.S, plain).lifters[0].state, "check");
  const b = blocks(p.T, p.S, plain);
  assert.equal(b.blocks.length, 4);
  assert.deepEqual(b.hits, []);
});

const heights = (b: ReturnType<typeof blocks>, f: (x: number, y: number) => boolean) => {
  const z: number[] = [], t = b.skirt!.tris;
  for (let i = 0; i < t.length; i += 3) if (f(t[i], t[i + 1])) z.push(t[i + 2]);
  return [Math.min(...z), Math.max(...z)];
};
test("the box is the part and 100 mm on every side, or the user's margin", () => {
  const { T, S } = load("cap");
  const k = 1 / 0.995;
  const b = blocks(T, S, shrunk());
  [60, 40, 20].forEach((x, i) => near([...b.box].sort((p, q) => q - p)[i], x * k + 200, 1e-3, "side"));
  near(Math.max(...blocks(T, S, shrunk({ margin: 30 })).box), 60 * k + 60, 1e-3, "own margin");
});
test("the skirt runs from the parting line to the box and is where cavity and core part", () => {
  for (const [k, hi] of [["cap", 0], ["slot", 0], ["window", 0], ["arch", 6], ["step", 6]] as [string, number][]) {
    const { T, S } = load(k), s = shrunk();
    s.slides = suggestSlides(T, S, s).map((x) => x.slide);
    const b = blocks(T, S, s), at = b.center[2], up = (z: number) => at + (z - at) * b.scale;
    assert.deepEqual(b.notes, [], k);
    assert.equal(b.skirt!.flat, hi === 0, k);
    const [lo, top] = heights(b, () => true);
    near(lo, up(0), 0.03, k + " lowest"), near(top, up(hi), 0.08, k + " highest");
    const xs = [...b.skirt!.tris].filter((_, i) => i % 3 === 0);
    near(Math.max(...xs), b.center[0] + b.box[0] / 2, 1e-3, k + " reaches the box");
    const only = buildSteel(M, earcut, steelInput(T, analyse(T, S, s), s, "skirt"));
    assert.equal(only.blocks.length, 0);
    assert.deepEqual([...only.skirt!.tris], [...b.skirt!.tris]);
  }
});
test("a stepped line gives a stepped skirt: low on its low side, high on its high side", () => {
  const { T, S } = load("step");
  const b = blocks(T, S, shrunk()), at = b.center[2];
  const l = heights(b, (x) => x < -40), h = heights(b, (x) => x > 40);
  near(l[1], at + (0 - at) * b.scale, 0.03, "low side"), near(h[0], at + (6 - at) * b.scale, 0.03, "high side");
});
test("a sketched stepped line is carried straight through the box", () => {
  const { T, S } = load("rod");
  const s = shrunk({ pull: [0, 0, 1], parting: { kind: "sketch", view: [0, 1, 0], pts: [[-25, 0, 0], [0, 0, 0], [0, 0, 3], [25, 0, 3]] } });
  const b = blocks(T, S, s);
  near(heights(b, (x) => x < -1)[1], b.center[2] + (0 - b.center[2]) * b.scale, 0.03), near(heights(b, (x) => x > 1)[0], b.center[2] + (3 - b.center[2]) * b.scale, 0.03);
  near(b.blocks.reduce((n, x) => n + x.vol, 0), (b.box[0] * b.box[1] * b.box[2]) / 1000, 0.2, "all pieces together");
});

test("the skirt goes straight past a small notch, or follows it when asked", () => {
  const { T, S } = load("slot");
  assert.ok(blocks(T, S, shrunk()).skirt!.flat);
  const b = blocks(T, S, shrunk({ notches: true }));
  assert.deepEqual(b.notes, []);
  assert.ok(!b.skirt!.flat);
  near(heights(b, () => true)[1], b.center[2] + (10 - b.center[2]) * b.scale, 0.05, "over the notch");
  assert.deepEqual(b.hits, []);
});

// ------------------------------------------------------------------ sketches first, then the geometry (src/infer.ts)
const plane = (z: number, u: object = {}) => ({ kind: "plane", at: [0, 0, z], n: [0, 0, 1], name: "Parting line", ...u }) as unknown as Setup["parting"];
const drawnSlide = (z0: number, z1: number, older: string[] = []) =>
  ({ id: "s", dir: [0, -1, 0], own: true, name: "Slider", older, region: { kind: "outline", pts: [[-10, -30, z0], [10, -30, z0], [10, -30, z1], [-10, -30, z1]] } }) as any;
const run = (k: string, u: Partial<Setup>) => {
  const { T, S } = load(k);
  return infer(T, S, setup(u));
};

test("sketches that fit are used as drawn, nothing is added", () => {
  const r = run("window", { parting: plane(0), slides: [drawnSlide(4, 16, ["Fillet1"])] });
  assert.ok(r.moldable);
  assert.deepEqual(r.told.map((t) => t.source), ["sketch", "sketch"]);
  assert.equal(r.setup.slides.length, 1);
  assert.equal(r.setup.slides[0].region.kind, "outline");
});

test("a slide sketch the part has moved away from is replaced by the geometry's slide", () => {
  const r = run("window", { parting: plane(0), slides: [drawnSlide(15, 19, ["Move window"])] });
  assert.ok(r.moldable);
  assert.equal(r.result.totals.undercut, 0);
  assert.equal(r.setup.slides.length, 1);
  assert.equal(r.setup.slides[0].region.kind, "auto");
  const t = r.told.find((x) => x.name === "Slider")!;
  assert.equal(t.source, "geometry");
  assert.match(t.why, /Move window/);
});

test("a new slide sketch that misses part of the undercut stays, and the rest is still formed", () => {
  const r = run("window", { parting: plane(0), slides: [drawnSlide(15, 19)] });
  assert.equal(r.told.find((x) => x.name === "Slider")!.source, "sketch");
  assert.ok(r.moldable);
});

test("nothing drawn: parting, slide and lifter all come from the geometry", () => {
  const a = run("window", {}), b = run("clip", {});
  assert.ok(a.moldable && b.moldable);
  assert.equal(a.setup.parting.kind, "plane");
  assert.equal(a.setup.slides.length, 1);
  assert.equal(b.setup.lifters.length, 1);
});

test("a parting line at the old bottom moves to the widest line of a split draft; one drawn there stays", () => {
  const { T } = load("waist");
  near(waist(T, [0, 0, 1])!, 10, 0.01, "waist");
  assert.equal(waist(load("drafted").T, [0, 0, 1]), null);
  const a = run("waist", { parting: plane(0, { older: ["Draft2"] }) }), b = run("waist", { parting: plane(10) });
  assert.equal(a.told[0].source, "geometry");
  near((a.setup.parting as any).at[2], 10, 0.01, "moved to");
  assert.equal(b.told[0].source, "sketch");
  assert.ok(a.moldable && b.moldable);
});

test("a closed void cannot be molded: said, with where it is", () => {
  const r = run("sealed", { parting: plane(0) });
  assert.equal(r.moldable, false);
  assert.ok(r.blockers.length > 0);
  for (const b of r.blockers) assert.ok(Math.abs(b.at[0]) < 5 && Math.abs(b.at[1]) < 5 && b.at[2] > 9 && b.at[2] < 17, `at ${b.at}`);
});

test("a drawn slide nothing needs is kept and said to be optional; one a window needs is not", () => {
  const a = run("cap", { parting: plane(0), slides: [drawnSlide(4, 16)] }), b = run("window", { parting: plane(0), slides: [drawnSlide(4, 16)] });
  assert.equal(a.setup.slides.length, 1);
  assert.match(a.told.find((t) => t.name === "Slider")!.why, /optional/);
  assert.doesNotMatch(b.told.find((t) => t.name === "Slider")!.why, /optional/);
});
