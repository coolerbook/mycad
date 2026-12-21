// node --test test/sketch.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addPoint, along, arcOf, centre, circle, dist, drag, flatten, fromEdge, has, hit, join, line, midOf, polyline, rect, remove, result, reverse, round, segs, setAngle, setLength, setPoint, setRadius, snap, thin, through,
  type P, type Path,
} from "../src/sketch.ts";

const near = (a: number, b: number, tol = 1e-6, what = "") => assert.ok(Math.abs(a - b) <= tol, `${what} ${a} should be ${b}`);
const at = (a: P, b: P, tol = 1e-6) => assert.ok(dist(a, b) <= tol, `${a} should be ${b}`);
const area = (l: P[]) => l.reduce((s, a, i) => s + a[0] * l[(i + 1) % l.length][1] - l[(i + 1) % l.length][0] * a[1], 0) / 2;

test("an arc runs through the point given, on either side and past half a turn", () => {
  for (const m of [[5, 3], [5, -3], [5, 9], [5, -9], [1, 4]] as P[]) {
    const k = through([0, 0], m, [10, 0]), { c, r, from, turn } = arcOf([0, 0], [10, 0], k);
    near(dist(c, m), r), near(dist(c, [0, 0]), r), near(dist(c, [10, 0]), r);
    const a = Math.atan2(m[1] - c[1], m[0] - c[0]), t = ((((a - from) * Math.sign(turn)) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    assert.ok(t < Math.abs(turn), "the point lies on the arc drawn");
    for (const p of along([0, 0], [10, 0], k)) near(dist(p, c), r);
  }
  assert.equal(through([0, 0], [5, 0], [10, 0]), 0);
});
test("lines and arcs that meet join into one outline whatever way they were drawn", () => {
  const l = join([line([0, 0], [10, 0]), line([10, 10], [10, 0]), line([0, 10], [10, 10], through([0, 10], [5, 14], [10, 10])), line([0, 10], [0, 0])]);
  assert.equal(l.length, 1);
  assert.ok(l[0].closed);
  assert.equal(segs(l[0]), 4);
  const f = flatten(l[0]);
  near(Math.max(...f.map((p) => p[1])), 14, 0.05), near(Math.min(...f.map((p) => p[1])), 0);
  near(Math.abs(area(flatten(reverse(l[0])))), Math.abs(area(f)));
});
test("rectangle: dragging a corner or a side keeps it a rectangle, width and height are set by number", () => {
  let l = [rect([0, 0], [20, 10])];
  l = drag(l, { path: 0, at: "pt", i: 1 }, [20, 0], [25, -5]);
  assert.deepEqual(l[0].pts, [[0, -5], [25, -5], [25, 10], [0, 10]]);
  l = drag(l, { path: 0, at: "seg", i: 1 }, [25, 0], [30, 7]);
  assert.deepEqual(l[0].pts, [[0, -5], [30, -5], [30, 10], [0, 10]]);
  l = setLength(l, { path: 0, at: "seg", i: 0 }, 12);
  l = setLength(l, { path: 0, at: "seg", i: 1 }, 8);
  assert.deepEqual(l[0].pts, [[0, -5], [12, -5], [12, 3], [0, 3]]);
  l = setPoint(l, { path: 0, at: "mid", i: 0 }, [0, 0]);
  at(centre(l[0]), [0, 0]);
  near(Math.abs(area(flatten(l[0]))), 96);
});
test("circle: radius, centre and dragging", () => {
  let l = [circle([5, 5], 3)];
  near(area(flatten(l[0], 1)), Math.PI * 9, 0.01);
  l = setRadius(l, { path: 0, at: "seg", i: 0 }, 4);
  at(centre(l[0]), [5, 5]);
  l = drag(l, { path: 0, at: "seg", i: 0 }, [9, 5], [5, 15]);
  near(dist(l[0].pts[0], l[0].pts[1]), 20), at(centre(l[0]), [5, 5]);
  l = setPoint(l, { path: 0, at: "mid", i: 0 }, [1, 2]);
  at(centre(l[0]), [1, 2]);
});
test("sizes of a line and an arc", () => {
  let l = [line([1, 1], [4, 5])];
  at(setLength(l, { path: 0, at: "seg", i: 0 }, 10)[0].pts[1], [7, 9]);
  at(setAngle(l, { path: 0, at: "seg", i: 0 }, 90)[0].pts[1], [1, 6]);
  for (const m of [[5, 2], [5, 9], [5, -9]] as P[]) {
    l = setRadius([line([0, 0], [10, 0], through([0, 0], m, [10, 0]))], { path: 0, at: "seg", i: 0 }, 7);
    near(arcOf([0, 0], [10, 0], l[0].k[0]).r, 7);
    assert.equal(Math.abs(l[0].k[0]) > 1, Math.abs(m[1]) > 5);
  }
});
test("a corner is rounded by a true arc, and not when there is no room", () => {
  for (const p of [rect([0, 0], [20, 10]), reverse(rect([0, 0], [20, 10]))]) {
    const l = round([p], { path: 0, at: "pt", i: 2 }, 3)!;
    assert.equal(segs(l[0]), 5);
    near(Math.abs(area(flatten(l[0], 1))), 200 - 9 * (1 - Math.PI / 4), 0.01);
    assert.equal(round([p], { path: 0, at: "pt", i: 2 }, 11), null);
  }
});
test("points are added and taken out; a line taken out opens the outline, and it can be closed again", () => {
  const c = [line([0, 0], [10, 0], through([0, 0], [5, 5], [10, 0]))], m = midOf(c[0], 0), n = addPoint(c, { path: 0, at: "seg", i: 0 });
  at(n[0].pts[1], m), near(arcOf(n[0].pts[0], n[0].pts[1], n[0].k[0]).r, 5);
  let l = remove([rect([0, 0], [20, 10])], { path: 0, at: "seg", i: 1 });
  assert.ok(!l[0].closed);
  assert.equal(segs(l[0]), 3);
  assert.ok(join([...l, line([20, 0], [20, 10])])[0].closed);
  l = remove([rect([0, 0], [20, 10])], { path: 0, at: "pt", i: 0 });
  near(Math.abs(area(flatten(l[0]))), 100);
  assert.equal(remove([polyline([[0, 0], [1, 0], [2, 0], [3, 0]], false)], { path: 0, at: "seg", i: 1 }).length, 2);
  assert.equal(remove(l, { path: 0, at: "mid", i: 0 }).length, 0);
});
test("part edges come in as lines, arcs and circles", () => {
  const ring = Array.from({ length: 41 }, (_, i): P => [3 + 5 * Math.cos((i * Math.PI) / 20), 2 + 5 * Math.sin((i * Math.PI) / 20)]);
  const c = fromEdge(ring)!;
  assert.equal(c.kind, "circle");
  near(dist(c.pts[0], c.pts[1]), 10, 1e-3), at(centre(c), [3, 2], 1e-3);
  const a = fromEdge(ring.slice(0, 11))!;
  assert.equal(segs(a), 1), near(arcOf(a.pts[0], a.pts[1], a.k[0]).r, 5, 1e-3);
  assert.equal(segs(fromEdge([[0, 0], [1, 0], [2, 0]])!), 1);
  assert.equal(fromEdge([[1, 1], [1, 1]]), null, "seen end on");
  assert.ok(has([a], fromEdge(ring.slice(0, 11))!) && !has([a], c));
  assert.deepEqual(thin([[0, 0], [1, 0], [2, 0], [2, 5]]), [[0, 0], [2, 0], [2, 5]]);
});
test("snapping: corners before edges, edges before level, the grid last", () => {
  const E = { chains: [[[0, 0], [100, 0]] as P[]], corners: [[0, 0], [100, 0]] as P[] };
  at(snap([1, 1], 3, [], E, null, 0).p, [0, 0]);
  at(snap([50, 1], 3, [], E, null, 0).p, [50, 0]);
  const s = snap([60, 31], 3, [], E, [20, 30], 0);
  assert.equal(s.on, "level"), at(s.p, [60, 30]);
  at(snap([61.3, 44.2], 1, [], E, null, 5).p, [60, 45]);
  at(snap([1, 1], 3, [], null, null, 0).p, [1, 1]);
  const slant = { chains: [[[50, 0], [60, 100]] as P[]], corners: [] as P[] };
  at(snap([54, 41], 3, [], slant, [0, 40], 0).p, [54, 40]); // level, and on the edge
  at(snap([54, 60], 3, [], slant, [0, 40], 0).p, [56, 60], 0.3);
  at(snap([1, 1], 3, [line([0, 0], [9, 9])], null, null, 0).p, [0, 0]); // closing works without snapping
});
test("picking: a point before the line it is on", () => {
  const l = [rect([0, 0], [20, 10]), circle([50, 0], 5)];
  assert.deepEqual(hit(l, [19.5, 0.2], 1), { path: 0, at: "pt", i: 1 });
  assert.deepEqual(hit(l, [10, 0.2], 1), { path: 0, at: "seg", i: 0 });
  assert.deepEqual(hit(l, [10, 5], 1), { path: 0, at: "mid", i: 0 });
  assert.equal(hit(l, [50, 5.1], 1)!.path, 1);
  assert.equal(hit(l, [30, 30], 1), null);
});
test("what a sketch gives: an outline, or a parting line from side to side", () => {
  const T = (r: ReturnType<typeof result>) => ("text" in r ? r.text : "");
  assert.match(T(result([], true)), /closed outline/);
  assert.match(T(result([rect([0, 0], [1, 1]), line([5, 5], [6, 6])], true)), /2 separate/);
  assert.match(T(result([line([0, 0], [5, 0])], true)), /not closed/);
  const step: Path[] = [line([10, 5], [0, 5]), line([-10, 0], [0, 0]), line([0, 5], [0, 0])];
  const r = result(step, false);
  assert.deepEqual("pts" in r && r.pts, [[-10, 0], [0, 0], [0, 5], [10, 5]]);
  assert.match(T(result([polyline([[0, 0], [10, 0], [5, 5]], false)], false)), /turn back/);
});
