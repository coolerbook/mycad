// SPDX-License-Identifier: MIT
// Split-line and tooling viewer (tooling engine): spin, zoom, toggle parts and line sets, tool blocks of one part.
// Data in window.SPLIT_DATA, written by build_viewer.py from the engine's data.json plus the project's settings and findings.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";

const D = window.SPLIT_DATA;
const $ = (s) => document.querySelector(s);
$("#title").textContent = D.title || "Split lines";
$("#subtitle").textContent = D.subtitle || "";
if (!D.findings || !D.findings.length) $("#findbox").hidden = true;
const CLEAR = new RegExp(D.clear || "window|lens|glass|clear", "i");
const b64 = (s, T) => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new T(u.buffer); };

const view = $("#view");
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
view.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xeef0f3);
const camera = new THREE.PerspectiveCamera(30, 1, 1, 5000);
camera.up.set(0, 0, 1);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.6));
const key = new THREE.DirectionalLight(0xffffff, 1.6);
camera.add(key); key.position.set(0.6, 0.8, 1); scene.add(camera);
const fill = new THREE.DirectionalLight(0xffffff, 0.5); fill.position.set(-1, -0.5, -0.6); scene.add(fill);

const root = new THREE.Group(); scene.add(root);
const center = new THREE.Vector3(...D.center);

// ---- parts
const partObjs = [];
D.parts.forEach((p, i) => {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(b64(p.V, Float32Array), 3));
  g.setIndex(new THREE.BufferAttribute(b64(p.T, Uint32Array), 1));
  g.computeVertexNormals();
  const col = new THREE.Color().setRGB(p.color[0], p.color[1], p.color[2], THREE.SRGBColorSpace);
  const clear = CLEAR.test(p.name);
  const m = new THREE.MeshStandardMaterial({ color: col, roughness: p.role === "hardware" ? 0.35 : 0.55, metalness: p.role === "hardware" ? 0.6 : 0.0,
    transparent: clear, opacity: clear ? 0.55 : 1, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(g, m);
  mesh.userData = { i, name: p.short || p.name, full: p.name, base: col.clone(), clear };
  mesh.visible = !p.hidden;
  root.add(mesh);
  partObjs.push(mesh);
});

// ---- line sets
const lineMats = [];
function lineSet(segs, color, width, opts = {}) {
  const geo = new LineSegmentsGeometry();
  geo.setPositions(segs);
  const mat = new LineMaterial({ color, linewidth: width, worldUnits: false, depthTest: !opts.xray, transparent: !!opts.opacity, opacity: opts.opacity || 1,
    dashed: !!opts.dashed, dashSize: 1.5, gapSize: 1.2 });
  lineMats.push(mat);
  const l = new LineSegments2(geo, mat);
  if (opts.dashed) l.computeLineDistances();
  l.renderOrder = opts.order || 2;
  return l;
}
// each set: {id, label, color, width, segs (base64 Float32 xyz pairs), part (index per segment for explode), on, swatch}
const setObjs = {};
D.sets.forEach((s) => {
  const segs = b64(s.segs, Float32Array);
  const grp = new THREE.Group();
  // split by owning part so explode can move them
  const own = s.owner ? b64(s.owner, Int16Array) : null;
  const byPart = new Map();
  for (let k = 0; k < segs.length / 6; k++) {
    const o = own ? own[k] : -1;
    if (!byPart.has(o)) byPart.set(o, []);
    const arr = byPart.get(o);
    for (let j = 0; j < 6; j++) arr.push(segs[k * 6 + j]);
  }
  byPart.forEach((arr, o) => {
    const l = lineSet(arr, s.color, s.width, { dashed: s.dashed, opacity: s.opacity, order: s.order });
    l.userData.owner = o;
    grp.add(l);
  });
  grp.visible = s.on;
  root.add(grp);
  setObjs[s.id] = grp;
});

// ---- faces each tooling slider forms (translucent violet), off at start
if (D.slideFaces) {
  const v = b64(D.slideFaces.V, Float32Array);
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(v, 3)); g.computeVertexNormals();
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x8b5cf6, transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
  const grp = new THREE.Group(); grp.add(m); grp.visible = false; root.add(grp); setObjs.slide_faces = grp;
  D.sets.push({ id: "slide_faces", label: "Faces a side slide forms", colorCss: "#c4b5fd", on: false });
}
// ---- explode
const exVec = D.parts.map((p) => new THREE.Vector3(...p.explode));
function applyExplode(f) {
  partObjs.forEach((m, i) => m.position.copy(exVec[i]).multiplyScalar(f));
  Object.values(setObjs).forEach((g) => g.children.forEach((l) => { const o = l.userData.owner; if (o >= 0) l.position.copy(exVec[o]).multiplyScalar(f); }));
}

// ---- UI: parts
const partsBox = $("#parts");
const groups = {};
D.parts.forEach((p, i) => { (groups[p.group] = groups[p.group] || []).push(i); });
Object.entries(groups).forEach(([gname, idx]) => {
  const det = document.createElement("details"); det.open = idx.length <= 15;
  const sum = document.createElement("summary");
  const gcb = document.createElement("input"); gcb.type = "checkbox"; gcb.checked = true;
  sum.appendChild(gcb); sum.appendChild(document.createTextNode(" " + gname));
  det.appendChild(sum);
  const cbs = [];
  idx.forEach((i) => {
    const lab = document.createElement("label"); lab.className = "row";
    const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = partObjs[i].visible;
    cb.onchange = () => { partObjs[i].visible = cb.checked; };
    const sw = document.createElement("span"); sw.className = "sw"; sw.style.background = "#" + partObjs[i].userData.base.getHexString();
    lab.append(cb, sw, document.createTextNode(D.parts[i].short));
    lab.title = D.parts[i].name;
    det.appendChild(lab); cbs.push(cb);
  });
  gcb.onclick = (e) => e.stopPropagation();
  gcb.onchange = () => cbs.forEach((cb) => { cb.checked = gcb.checked; cb.onchange(); });
  partsBox.appendChild(det);
});

// ---- UI: line sets
const setsBox = $("#sets");
D.sets.forEach((s) => {
  const lab = document.createElement("label"); lab.className = "row";
  const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = s.on;
  cb.onchange = () => { setObjs[s.id].visible = cb.checked; };
  const sw = document.createElement("span"); sw.className = "ln"; sw.style.background = s.swatch || s.colorCss;
  if (s.dashed) sw.style.background = "repeating-linear-gradient(90deg," + s.colorCss + " 0 5px,transparent 5px 9px)";
  lab.append(cb, sw, document.createTextNode(s.label));
  if (s.count) { const c = document.createElement("span"); c.className = "cnt"; c.textContent = s.count; lab.appendChild(c); }
  setsBox.appendChild(lab);
});

// ---- views
function fit(dir, dist) {
  const d = new THREE.Vector3(...dir).normalize();
  camera.position.copy(center).addScaledVector(d, dist || D.radius * 4.2);
  controls.target.copy(center);
  if (Math.abs(d.z) > 0.99) camera.up.set(0, d.z > 0 ? 1 : -1, 0); else camera.up.set(0, 0, 1);
  controls.update();
}
const VIEWS = { Front: [0, -1, 0], Back: [0, 1, 0], Left: [-1, 0, 0], Right: [1, 0, 0], Top: [0, 0, 1], Bottom: [0, 0, -1],
  "Front iso": [0.75, -1, 0.6], "Back iso": [-0.75, 1, 0.6], "Under iso": [0.8, 1, -0.7] };
const vb = $("#views");
Object.entries(VIEWS).forEach(([k, v]) => { const b = document.createElement("button"); b.textContent = k; b.onclick = () => { camera.up.set(0, 0, 1); fit(v); }; vb.appendChild(b); });

// ---- findings
const fb = $("#findings");
D.findings.forEach((f, n) => {
  const div = document.createElement("div"); div.className = "find " + f.tone;
  div.innerHTML = "<b>" + (n + 1) + ". " + f.title + "</b><span>" + f.text + "</span>";
  div.onclick = () => {
    const ms = $("#moldpart"); const want = f.mold ? String(D.mold.findIndex((m) => m.label === f.mold)) : "-1";
    if (ms.value !== want) { ms.value = want; ms.dispatchEvent(new Event("change")); }
    if (f.mold) { $("#moldopen").value = f.open || 0; moldOpen(f.open || 0); }
    camera.up.set(0, 0, 1);
    const t = new THREE.Vector3(...f.at);
    const d = new THREE.Vector3(...f.dir).normalize();
    controls.target.copy(t);
    camera.position.copy(t).addScaledVector(d, f.dist || 160);
    controls.update();
    if (f.show) f.show.forEach((id) => { if (setObjs[id]) { setObjs[id].visible = true; } });
    document.querySelectorAll("#sets input").forEach((cb, k) => { cb.checked = setObjs[D.sets[k].id].visible; });
    if (f.hide) f.hide.forEach((nm) => partObjs.forEach((m, i) => { if (D.parts[i].name.startsWith(nm) || (D.parts[i].short || "").startsWith(nm)) { m.visible = false; } }));
    syncPartBoxes();
  };
  fb.appendChild(div);
});
function syncPartBoxes() {
  let k = 0;
  Object.values(groups).forEach((idx) => idx.forEach((i) => { const cbs = document.querySelectorAll("#parts label.row input"); cbs[k].checked = partObjs[i].visible; k++; }));
}
$("#allparts").onclick = () => { partObjs.forEach((m) => (m.visible = true)); document.querySelectorAll("#parts input").forEach((c) => (c.checked = true)); };

// ---- tooling inserts: faces of one part coloured by the tool piece that forms them; "open the tool" pulls each piece along its direction
const MOLD_COL = { cavity: 0x38bdf8, core: 0xf97316, slider: 0x8b5cf6, lifter: 0x10b981, arc: 0xeab308, none: 0xef4444 };
const MOLD_TXT = { cavity: "Cavity (outside half, opens with the main pull)", core: "Core (inside half)", slider: "Slider (side action)",
  lifter: "Lifter (angled, rides out with ejection)", arc: "Arc core (swings out round a pivot)", none: "Not mouldable as drawn" };
const moldRoot = new THREE.Group(); moldRoot.visible = false; scene.add(moldRoot);
const moldParts = (D.mold || []).map((mp, k) => {
  const g = new THREE.Group(); g.visible = false; moldRoot.add(g);
  const box = new THREE.Box3();
  const faces = new THREE.Group(); faces.visible = false; g.add(faces);
  const pcs = mp.pieces.map((p) => {
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(b64(p.V, Float32Array), 3)); geo.computeVertexNormals();
    geo.computeBoundingBox(); box.union(geo.boundingBox);
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: MOLD_COL[p.kind], roughness: 0.6, side: THREE.DoubleSide,
      emissive: p.kind === "none" ? 0x660000 : 0x000000, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
    m.userData = { name: mp.label + " face: " + p.name, dir: new THREE.Vector3(0, 0, 0), kind: p.kind }; faces.add(m); return m;
  });
  // red (not mouldable) faces always shown on the part
  const bad = pcs.filter((m) => m.userData.kind === "none").map((m) => { const c = m.clone(); g.add(c); return c; });
  // the part itself, true colour
  let partMesh = null;
  if (mp.part >= 0) { partMesh = partObjs[mp.part].clone(); partMesh.material = partObjs[mp.part].material.clone(); partMesh.position.set(0, 0, 0); partMesh.visible = true; g.add(partMesh); }
  const blocks = (mp.blocks || []).map((b) => {
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(b64(b.V, Float32Array), 3));
    geo.setIndex(new THREE.BufferAttribute(b64(b.T, Uint32Array), 1)); geo.computeVertexNormals(); geo.computeBoundingBox(); box.union(geo.boundingBox);
    const m = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: MOLD_COL[b.kind], roughness: 0.45, metalness: 0.25, side: THREE.DoubleSide,
      transparent: true, opacity: 0.45, depthWrite: false }));
    const e = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 30), new THREE.LineBasicMaterial({ color: MOLD_COL[b.kind], transparent: true, opacity: 0.8 }));
    m.add(e);
    m.userData = { name: mp.label + " tool: " + b.name + " (" + b.vol + " cm³ of steel)", dir: new THREE.Vector3(...b.dir), kind: b.kind };
    if (b.kind === "arc") m.userData.arc = { axis: new THREE.Vector3(...b.axis).normalize(), pivot: new THREE.Vector3(...b.pivot), turn: b.sense * b.angle * Math.PI / 180 };
    g.add(m); return m;
  });
  const opt = document.createElement("option"); opt.value = k; opt.textContent = mp.label + (blocks.length ? "" : " (faces only)"); $("#moldpart").appendChild(opt);
  return { g, pcs, faces, blocks, partMesh, box, mp };
});
function moldOpen(t) {
  moldParts.forEach((P) => {
    const s = P.box.getSize(new THREE.Vector3()).length() * 0.45 * t;
    P.blocks.forEach((m) => {
      const a = m.userData.arc;
      if (!a) { m.position.copy(m.userData.dir).multiplyScalar(s); return; }
      // an arc core swings round its pivot first (first half of the slider), then rides out with the core
      const q = new THREE.Quaternion().setFromAxisAngle(a.axis, a.turn * Math.min(1, 2 * t));
      m.quaternion.copy(q); m.position.copy(a.pivot).sub(a.pivot.clone().applyQuaternion(q));
    });
  });
}
$("#moldopen").oninput = (e) => moldOpen(+e.target.value);
$("#moldglass").onchange = (e) => moldParts.forEach((P) => P.blocks.forEach((m) => { m.material.transparent = e.target.checked; m.material.opacity = e.target.checked ? 0.45 : 1; m.material.depthWrite = !e.target.checked; m.material.needsUpdate = true; }));
$("#moldfaces").onchange = (e) => moldParts.forEach((P) => { P.faces.visible = e.target.checked || !P.blocks.length; });
$("#moldpart").onchange = (e) => {
  const k = +e.target.value; root.visible = k < 0; moldRoot.visible = k >= 0;
  moldParts.forEach((P, i) => { P.g.visible = i === k; P.faces.visible = $("#moldfaces").checked || !P.blocks.length; });
  const lg = $("#moldlegend"); lg.innerHTML = "";
  if (k < 0) { controls.target.copy(center); fit(D.startView || VIEWS["Back iso"]); return; }
  const P = moldParts[k];
  const sw = (c) => '<span style="display:inline-block;width:10px;height:10px;margin-right:6px;background:#' + c.toString(16).padStart(6, "0") + '"></span>';
  const say = (t, css) => { const d = document.createElement("div"); d.style.cssText = css || ""; d.textContent = t; return d; };
  const after = [];
  if (P.mp.pull && P.mp.pull !== "Z") after.push(say("The tool opens along " + P.mp.pull + " for this part.", "color:#667;margin-top:4px"));
  if (P.mp.note) after.push(say(P.mp.note.charAt(0).toUpperCase() + P.mp.note.slice(1) + ".", "color:#b45309;margin-top:4px"));
  if (P.blocks.length) {
    lg.innerHTML = "<b>Tool blocks</b>";
    P.mp.blocks.forEach((b) => { const d = document.createElement("div"); d.innerHTML = sw(MOLD_COL[b.kind]) + b.name + " <span style='color:#667'>" + b.vol + " cm³" +
      (b.kind === "arc" ? ", swings " + Math.round(b.angle) + "°" + (b.clash_pct > 2 ? ", <span style='color:#b45309'>about " + b.clash_pct + " % of it meets the part on the way</span>" : "") : "") + "</span>"; lg.appendChild(d); });
    if (P.mp.pieces.some((p) => p.kind === "none")) { const d = document.createElement("div"); d.innerHTML = sw(MOLD_COL.none) + "Faces not mouldable as drawn (on the part)"; lg.appendChild(d); }
  } else {
    lg.innerHTML = "<b>Faces by tool piece</b> (no blocks for this part)";
    P.mp.pieces.forEach((p) => { const d = document.createElement("div"); d.innerHTML = sw(MOLD_COL[p.kind]) + p.name + " <span style='color:#667'>" + p.n + " faces</span>"; lg.appendChild(d); });
  }
  after.forEach((d) => lg.appendChild(d));
  const c = P.box.getCenter(new THREE.Vector3()); const r = P.box.getSize(new THREE.Vector3()).length();
  camera.up.set(0, 0, 1); controls.target.copy(c); camera.position.copy(c).addScaledVector(new THREE.Vector3(0.8, -1, 0.7).normalize(), r * 2.4); controls.update();
};
// ---- explode, tint, x-ray
$("#explode").oninput = (e) => applyExplode(+e.target.value);
$("#tint").onchange = (e) => {
  const pal = [0xd94a3d, 0x3b82c4, 0xe39b2d, 0x5b9e5b, 0x8e6cc4, 0x3fb2b0, 0xc45b9e, 0x7a7f8a];
  let k = 0;
  partObjs.forEach((m, i) => { m.material.color.copy(e.target.checked && D.parts[i].role === "shell" ? new THREE.Color(pal[k++ % pal.length]) : m.userData.base); });
};
$("#xray").onchange = (e) => lineMats.forEach((m) => { m.depthTest = !e.target.checked; m.needsUpdate = true; });
$("#ghost").onchange = (e) => partObjs.forEach((m) => { const c = m.userData.clear; m.material.transparent = e.target.checked || c; m.material.opacity = e.target.checked ? 0.35 : (c ? 0.55 : 1); m.material.depthWrite = !e.target.checked; m.material.needsUpdate = true; });

// ---- pick: name of a part under the pointer
const ray = new THREE.Raycaster(); const ptr = new THREE.Vector2(); const tip = $("#tip");
let down = null;
renderer.domElement.addEventListener("pointerdown", (e) => { down = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener("pointerup", (e) => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4) return;
  const r = renderer.domElement.getBoundingClientRect();
  ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ptr, camera);
  const hit = moldRoot.visible ? ray.intersectObjects(moldParts.flatMap((P) => P.g.visible ? [...P.blocks, ...(P.partMesh ? [P.partMesh] : [])] : []), false)[0] : ray.intersectObjects(partObjs.filter((m) => m.visible), false)[0];
  if (hit) { tip.textContent = hit.object.userData.name; tip.style.left = e.clientX - r.left + 12 + "px"; tip.style.top = e.clientY - r.top + 12 + "px"; tip.hidden = false; }
  else tip.hidden = true;
});

// ---- size + loop
function resize() {
  const w = view.clientWidth, h = view.clientHeight;
  renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix();
  lineMats.forEach((m) => m.resolution.set(w, h));
}
window.addEventListener("resize", resize);
resize();
fit(D.startView || VIEWS["Back iso"]);
renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });
if (location.hash === "#cover") { document.getElementById("side").style.display = "none"; resize(); camera.up.set(0, 0, 1); const cv = D.cover || {}; fit(cv.dir || D.startView || [-0.9, 1, 0.55], cv.dist); document.querySelector(".hint").remove(); }
window.__viewer = { moldParts, moldOpen, camera, controls, fit, setObjs, partObjs, applyExplode };
