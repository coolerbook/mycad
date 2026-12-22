// Molding checks without the viewer: the same engine (src/mold.ts) run on one body of a design that the local MyCAD server opens.
//   node tools/moldcheck.ts SERVER DESIGN BODY SETUP.json OUT.json
//   SERVER  e.g. http://127.0.0.1:8795   DESIGN  workspace path of a .mitcad   BODY  body uid, e.g. F8.b0
//   SETUP   the molding setup (mold.ts Setup; missing fields take defaults): pull, parting, slides, lifters, limits
// OUT gets: the pull, the tool pieces, every face of the body with the piece that forms it (by its MitCad face name), each slide's and
// lifter's faces and how deep they reach along its own direction, the findings (undercuts, draft, thin and thick walls) and totals.
// Only reads: the server is asked to open the design and to close it again.
import { readFileSync, writeFileSync } from "node:fs";
import { decodeMcg1 } from "../src/api.ts";
import { analyse, buildTopo, dot, prepare, suggestLifters, suggestSlides, type Setup, type V3 } from "../src/mold.ts";

const [server, design, body, setupPath, out] = process.argv.slice(2);
if (!out) {
  console.error("usage: node tools/moldcheck.ts SERVER DESIGN BODY SETUP.json OUT.json");
  process.exit(2);
}
const base = server.replace(/\/$/, "") + "/api/v1/";
const call = async (path: string, init?: RequestInit) => {
  const r = await fetch(base + path, init);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r;
};
const json = (o: any): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(o) });

const given = JSON.parse(readFileSync(setupPath, "utf8"));
const setup: Setup = {
  pull: null,
  flip: false,
  parting: { kind: "none" },
  slides: [],
  lifters: [],
  stroke: null,
  resin: { name: "", supplier: "", shrink: null },
  limits: { draft: 1, wallMin: 1.2, wallMax: 3.5 },
  ...given,
};

const s = await (await call("sessions", json({ path: design }))).json();
const sid = s.sessionId ?? s.id;
try {
  const m = decodeMcg1(await (await call(`sessions/${sid}/mesh?tier=final`)).arrayBuffer());
  const b = m.bodies.find((x) => x.uid === body || x.uid.endsWith("|" + body) || x.name === body);
  if (!b) throw new Error(`no body ${body}; there are ${m.bodies.map((x) => x.uid + " " + x.name).join(", ")}`);
  const inst = m.instances.find((i: any) => i.bodyUid === b.uid);
  const M = inst?.matrix ?? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const T = buildTopo(b, M);
  const S = prepare(T);
  if (given.suggest) {
    // what the engine would do by itself, for the user (or the agent) to accept or change
    const r0 = analyse(T, S, setup);
    // the user's own slides and lifters (from their sketches) are kept as drawn; what their drafts still leave locked is inferred
    // (Raj 2026-12-21: always infer the slides, lifters, core and cavity from the drafts as they are, never ask to flip a draft):
    // a slide for each direction of undercut that none of theirs takes, then lifters for what is left inside
    const mine = new Set(setup.slides.map((s) => s.dir.map((x) => Math.round(x)).join()));
    const more = suggestSlides(T, S, { ...setup, pull: r0.pull }).map((x) => x.slide).filter((s) => !mine.has(s.dir.map((x) => Math.round(x)).join()));
    const left = new Set(r0.findings.filter((f) => f.kind === "undercut" && f.slide).map((f) => f.slide!.map((x) => Math.round(x)).join()));
    setup.slides = [...setup.slides, ...more.filter((s) => left.has(s.dir.map((x) => Math.round(x)).join()))];
    const r1 = analyse(T, S, setup);
    setup.lifters = [...setup.lifters, ...suggestLifters(T, r1).lifters];
  }
  const r = analyse(T, S, setup);
  // each face's piece: the one that forms most of its triangles
  const votes = b.faces.map(() => new Map<number, number>());
  for (let t = 0; t < r.face.length; t++) {
    const f = r.face[t], p = r.piece[t];
    if (f >= 0 && p >= 0) votes[f].set(p, (votes[f].get(p) ?? 0) + 1);
  }
  const faces = b.faces.map((f, i) => {
    const v = [...votes[i].entries()].sort((a, c) => c[1] - a[1])[0];
    return { name: f.topoName, piece: v ? r.pieces[v[0]].name : null };
  });
  // how far each slide or lifter reaches into the part along its own direction: the deepest point of the faces it forms
  const reach = r.pieces.map((p, k) => {
    let lo = Infinity, hi = -Infinity, zlo = Infinity, zhi = -Infinity, must = Infinity;
    for (let t = 0; t < r.piece.length; t++)
      if (r.piece[t] === k)
        for (let j = 0; j < 3; j++) {
          const q: V3 = [r.pos[9 * t + 3 * j], r.pos[9 * t + 3 * j + 1], r.pos[9 * t + 3 * j + 2]], d = dot(q, p.dir);
          const z = dot(q, r.pull);
          if (r.need[t]) must = Math.min(must, d);
          (lo = Math.min(lo, d)), (hi = Math.max(hi, d)), (zlo = Math.min(zlo, z)), (zhi = Math.max(zhi, z));
        }
    return { ...p, faces: faces.filter((f) => f.piece === p.name).map((f) => f.name), deepest: lo, mustReach: isFinite(must) ? must : null, outermost: hi, alongPull: [zlo, zhi] };
  });
  const round = (x: number) => Math.round(x * 1000) / 1000;
  writeFileSync(
    out,
    JSON.stringify(
      {
        design,
        body,
        pull: r.pull,
        pullFrom: r.from,
        setup: { ...setup, slides: setup.slides.map(({ id, dir, region }) => ({ id, dir, region: region.kind === "outline" ? { kind: "outline", pts: region.pts } : region })) },
        pieces: reach.map((p) => ({ ...p, area: round(p.area), deepest: round(p.deepest), mustReach: p.mustReach == null ? null : round(p.mustReach), outermost: round(p.outermost), alongPull: p.alongPull.map(round) })),
        faces,
        lifters: r.lifters,
        findings: r.findings.map(({ bits, faces: f, ...x }) => ({ ...x, faces: f.map((i) => b.faces[i]?.topoName) })),
        totals: r.totals,
        nominalWall: round(r.nominal),
        notes: r.notes,
      },
      null,
      1,
    ),
  );
  console.log(`pull ${r.pull.map(round)} (${r.from}); pieces ${r.pieces.map((p) => `${p.name} ${round(p.area / 100)} cm2`).join(", ")}; undercut ${round(r.totals.undercut / 100)} cm2 left; ${r.findings.length} findings`);
} finally {
  await fetch(base + "sessions/" + sid, { method: "DELETE" });
}
