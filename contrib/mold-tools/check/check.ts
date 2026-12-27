// SPDX-License-Identifier: MIT
// The molding check on MitCad's own query answers: no viewer, no server, no CAD kernel of its own.
//   node check/check.ts DRAFT.json FACES.json SETUP.json OUT.json
//   DRAFT  the answer of {"query": "draft_analysis", "bodies": [BODY], "refinement": "high"}   (0.97.0 or newer: it needs triangle_faces)
//   FACES  the answer of {"query": "faces", "body": BODY}
//   SETUP  what the user decided, {} for nothing: pull, parting, slides, lifters, limits (mold.ts, Setup)
// OUT: the pull, the tool pieces, each face's piece by MitCad face name, how far each slide and lifter reaches, what the user drew and
// whether it was used (sketches), whether the part can be molded (moldable, blockers), undercuts, draft and wall findings.
// The same input always gives the same output.
import { readFileSync, writeFileSync } from "node:fs";
import { infer } from "./infer.ts";
import { buildTopo, dot, prepare, type MeshIn, type Setup, type V3 } from "./mold.ts";

const [draftPath, facesPath, setupPath, out] = process.argv.slice(2);
if (!out) {
  console.error("usage: node check/check.ts DRAFT.json FACES.json SETUP.json OUT.json");
  process.exit(2);
}
const read = (p: string) => {
  const j = JSON.parse(readFileSync(p, "utf8"));
  return j.result ?? j;
};
const answer = read(draftPath).bodies[0];
if (!answer.triangle_faces) throw new Error("the draft_analysis answer has no triangle_faces: MitCad 0.97.0 or newer is needed");
const fq = read(facesPath);
const names: string[] = (Array.isArray(fq) ? fq : fq.faces).map((f: any) => f.names[0]);
const body: string = answer.body;

// MitCad's triangles, face by face; a corner's normal is the mean of its own face's triangles there, as the draft overlay shades them
function mesh(): MeshIn {
  const of: number[][][] = names.map(() => []);
  for (const k of ["positive", "under", "negative"]) answer.triangles[k].forEach((t: number[], i: number) => of[answer.triangle_faces[k][i]].push(t));
  const positions: number[] = [], normals: number[] = [], indices: number[] = [], faces: { triStart: number; triCount: number }[] = [];
  for (const tris of of) {
    const at = new Map<string, number>(), sum: number[][] = [], start = indices.length / 3;
    // sorted, so the order MitCad answers in does not matter
    tris.sort((a, b) => { for (let i = 0; i < 9; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; });
    const first = positions.length / 3;
    for (const t of tris) {
      const p = [t.slice(0, 3), t.slice(3, 6), t.slice(6, 9)];
      const u = [0, 1, 2].map((i) => p[1][i] - p[0][i]), v = [0, 1, 2].map((i) => p[2][i] - p[0][i]);
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      for (const q of p) {
        const key = q.map((x) => x.toFixed(6)).join();
        let i = at.get(key);
        if (i === undefined) at.set(key, (i = sum.length)), sum.push([0, 0, 0]), positions.push(...q);
        for (let j = 0; j < 3; j++) sum[i][j] += n[j];
        indices.push(first + i);
      }
    }
    for (const s of sum) {
      const l = Math.hypot(...s) || 1;
      normals.push(s[0] / l, s[1] / l, s[2] / l);
    }
    faces.push({ triStart: start, triCount: indices.length / 3 - start });
  }
  return { positions, normals, indices, faces };
}

const setup: Setup = {
  pull: null, flip: false, parting: { kind: "none" }, slides: [], lifters: [], stroke: null,
  resin: { name: "", supplier: "", shrink: null }, limits: { draft: 1, wallMin: 1.2, wallMax: 3.5 },
  ...read(setupPath),
};
const T = buildTopo(mesh(), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const S = prepare(T);
const inf = infer(T, S, setup);
Object.assign(setup, inf.setup);
const r = inf.result;

// each face's piece: the one that forms most of its triangles
const votes = names.map(() => new Map<number, number>());
for (let t = 0; t < r.face.length; t++) if (r.face[t] >= 0 && r.piece[t] >= 0) votes[r.face[t]].set(r.piece[t], (votes[r.face[t]].get(r.piece[t]) ?? 0) + 1);
const faces = names.map((name, i) => {
  const v = [...votes[i].entries()].sort((a, c) => c[1] - a[1] || a[0] - c[0])[0];
  return { name, piece: v ? r.pieces[v[0]].name : null };
});
const round = (x: number) => Math.round(x * 1000) / 1000;
// how far each piece reaches along its own direction, and how high it stands along the pull
const pieces = r.pieces.map((p, k) => {
  let lo = Infinity, hi = -Infinity, zlo = Infinity, zhi = -Infinity, must = Infinity;
  for (let t = 0; t < r.piece.length; t++)
    if (r.piece[t] === k)
      for (let j = 0; j < 3; j++) {
        const q: V3 = [r.pos[9 * t + 3 * j], r.pos[9 * t + 3 * j + 1], r.pos[9 * t + 3 * j + 2]], d = dot(q, p.dir), z = dot(q, r.pull);
        if (r.need[t]) must = Math.min(must, d);
        (lo = Math.min(lo, d)), (hi = Math.max(hi, d)), (zlo = Math.min(zlo, z)), (zhi = Math.max(zhi, z));
      }
  return { ...p, area: round(p.area), faces: faces.filter((f) => f.piece === p.name).map((f) => f.name), deepest: round(lo), mustReach: isFinite(must) ? round(must) : null, outermost: round(hi), alongPull: [round(zlo), round(zhi)] };
});
writeFileSync(out, JSON.stringify({
  body, pull: r.pull, pullFrom: r.from,
  setup: { ...setup, slides: setup.slides.map(({ id, dir, region }) => ({ id, dir, region: region.kind === "outline" ? { kind: "outline", pts: region.pts } : region })) },
  pieces, faces, lifters: r.lifters, moldable: inf.moldable, sketches: inf.told, special: inf.special,
  blockers: inf.blockers.map((x) => ({ ...x, at: x.at.map(round), area: round(x.area), faces: x.faces.map((i) => names[i]) })),
  findings: r.findings.map(({ bits, faces: f, ...x }) => ({ ...x, faces: f.map((i) => names[i]) })),
  totals: r.totals, nominalWall: round(r.nominal), notes: r.notes,
}, null, 1));
console.log(`pull ${r.pull.map(round)}; ${pieces.map((p) => `${p.name} ${round(p.area / 100)} cm2`).join(", ")}; undercut left ${round(r.totals.undercut)} mm2; ${r.findings.length} findings`);
for (const t of inf.told) console.log(`${t.source === "sketch" ? "your sketch" : "from geometry"}: ${t.name}: ${t.why}`);
for (const t of inf.special) console.log(`special action: ${t}`);
if (!inf.moldable) console.log(`CANNOT BE MOLDED AS DRAWN:\n${inf.blockers.map((x) => `  ${round(x.area)} mm2 at (${x.at.map((q) => q.toFixed(1)).join(", ")}): ${x.why}`).join("\n")}`);
