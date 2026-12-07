// The 3D view: draws an MCG1 packet with three.js, picks faces/edges/vertices/bodies,
// clips with a capped section plane, explodes instances and shows measure and sketch overlays.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { BodyMesh, ExplodePlacementsData, InstanceInfo, MeshPacket } from "./api";

export type ExplodeAxis = "x" | "y" | "z";

export type PickKind = "face" | "edge" | "vertex" | "body";
export interface Pick {
  kind: PickKind;
  bodyUid: string;
  bodyName: string;
  occurrence: string;
  instKey: string;
  index: number;
  name: string;
  info: any;
  point: [number, number, number];
}
export interface SectionState {
  on: boolean;
  axis: "x" | "y" | "z";
  t: number; // 0..1 across the bounding box
  flip: boolean;
  cap: boolean;
}
export interface SketchOverlay {
  origin: number[];
  x: number[];
  y: number[];
  segments: number[][]; // [u0, v0, u1, v1] in sketch coordinates
  points: number[][];
}

interface Inst {
  key: string;
  info: InstanceInfo;
  body: BodyMesh;
  group: THREE.Group;
  mesh: THREE.Mesh;
  shade: THREE.MeshStandardMaterial;
  flat: THREE.MeshBasicMaterial; // hidden-line look: faces in the background colour, only there to cover edges behind
  color: THREE.Color; // the colour shown (the body's own, or an automatic one)
  lines: THREE.LineSegments | null;
  base: THREE.Matrix4;
  box: THREE.Box3;
  center: THREE.Vector3;
}

const SEL = 0xff8a1f;
const HOVER = 0x4cc2ff;

// How bodies are drawn.
export type DisplayMode = "edges" | "solid" | "hidden" | "wire";
// Automatic colours for designs that carry none (plain STEP files and the like).
const PALETTE = [0x6f9fd8, 0xe3a857, 0x7dbb8a, 0xd9808c, 0xa08fd0, 0x5cb8b2, 0xcfba5a, 0xb98d6e, 0x8fa6bf, 0xd893c4, 0x8dbb55, 0xe27d60];
// The pale stand-in colours MitCad gives bodies that have none of their own (two decimals).
const STAND_IN = new Set(["0.55,0.73,0.63", "0.58,0.67,0.78", "0.58,0.75,0.73", "0.62,0.71,0.76", "0.65,0.63,0.78", "0.73,0.58,0.68", "0.76,0.64,0.52", "0.78,0.73,0.56"]);
// True when a design with several bodies defines no colours: every body has a stand-in colour, or all share one.
export function colorsUndefined(p: MeshPacket) {
  const live = p.bodies.filter((b) => !b.empty);
  if (live.length < 2) return false;
  const keys = live.map((b) => b.color.slice(0, 3).map((c) => c.toFixed(2)).join());
  return new Set(keys).size <= 1 || keys.every((k) => STAND_IN.has(k));
}

export const instKey = (i: { occurrence: string; bodyUid: string }) => `${i.occurrence}|${i.bodyUid}`;

/** Pick the most natural single axis for exploding a design that defines no explode views. */
export function defaultExplodeAxis(p: MeshPacket): ExplodeAxis {
  if (p.instances.length < 2) return "z";
  const bodyBoxes = new Map<string, THREE.Box3>();
  for (const b of p.bodies) {
    if (b.empty || b.positions.length < 3) continue;
    const bb = new THREE.Box3();
    const v = new THREE.Vector3();
    for (let k = 0; k < b.positions.length; k += 3) {
      bb.expandByPoint(v.set(b.positions[k], b.positions[k + 1], b.positions[k + 2]));
    }
    bodyBoxes.set(b.uid, bb);
  }
  const occs = new Set(p.instances.map((i) => i.occurrence));
  const byOcc = occs.size > 1;
  const groups = new Map<string, THREE.Box3>();
  const total = new THREE.Box3();
  for (const info of p.instances) {
    const local = bodyBoxes.get(info.bodyUid);
    if (!local) continue;
    const wb = local.clone().applyMatrix4(new THREE.Matrix4().fromArray(info.matrix));
    total.union(wb);
    const gk = byOcc ? info.occurrence : instKey(info);
    const cur = groups.get(gk);
    if (cur) cur.union(wb);
    else groups.set(gk, wb);
  }
  if (groups.size < 2 || total.isEmpty()) return "z";
  const cMin = new THREE.Vector3(Infinity, Infinity, Infinity);
  const cMax = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  const tmp = new THREE.Vector3();
  for (const gb of groups.values()) {
    gb.getCenter(tmp);
    cMin.min(tmp);
    cMax.max(tmp);
  }
  const size = total.getSize(new THREE.Vector3());
  const spread = cMax.sub(cMin);
  const norm: Record<ExplodeAxis, number> = {
    x: size.x > 1e-6 ? spread.x / size.x : 0,
    y: size.y > 1e-6 ? spread.y / size.y : 0,
    z: size.z > 1e-6 ? spread.z / size.z : 0,
  };
  const order: ExplodeAxis[] = ["z", "x", "y"];
  const maxNorm = Math.max(norm.x, norm.y, norm.z);
  if (maxNorm >= 1e-3) {
    let best: ExplodeAxis = "z";
    for (const a of order) if (norm[a] > norm[best] + 1e-4) best = a;
    return best;
  }
  // Concentric parts with identical centers: use the longest axis if elongated, otherwise Z.
  const maxDim = Math.max(size.x, size.y, size.z);
  const minDim = Math.min(size.x, size.y, size.z);
  if (maxDim > minDim * 1.2) {
    let best: ExplodeAxis = "z";
    for (const a of order) if (size[a] > size[best] * 1.01) best = a;
    return best;
  }
  return "z";
}

export class Scene3D {
  private el: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(30, 1, 0.1, 10000);
  private controls: OrbitControls;
  private root = new THREE.Group();
  private overlay = new THREE.Group();
  private selGroup = new THREE.Group();
  private hoverGroup = new THREE.Group();
  private measureGroup = new THREE.Group();
  private sectionGroup = new THREE.Group();
  private sketchGroup = new THREE.Group();
  private explodeTrailGroup = new THREE.Group();
  private geoms = new Map<string, { geo: THREE.BufferGeometry; edge: THREE.BufferGeometry | null }>();
  private insts: Inst[] = [];
  private bounds = new THREE.Box3(new THREE.Vector3(-50, -50, -50), new THREE.Vector3(50, 50, 50));
  private currentBounds = new THREE.Box3(new THREE.Vector3(-50, -50, -50), new THREE.Vector3(50, 50, 50));
  private plane = new THREE.Plane(new THREE.Vector3(1, 0, 0), 0);
  private section: SectionState = { on: false, axis: "x", t: 0.5, flip: false, cap: true };
  private capMesh: THREE.Mesh;
  private stencilMeshes: THREE.Mesh[] = [];
  private hidden = new Set<string>();
  private sel: Pick[] = [];
  private explode = 0;
  private explodeAxis: ExplodeAxis = "z";
  private explodeData: ExplodePlacementsData | null = null;
  private explodeUseSaved = false;
  private axisDeltas: Record<ExplodeAxis, Map<string, number>> = { x: new Map(), y: new Map(), z: new Map() };
  private dirty = true;
  private raf = 0;
  private ro: ResizeObserver;
  private ray = new THREE.Raycaster();
  private down: { x: number; y: number; t: number } | null = null;
  private label: HTMLDivElement;
  private labelAt: THREE.Vector3 | null = null;
  private light: THREE.DirectionalLight;
  private grid: THREE.GridHelper | null = null;
  private dark = true;
  private hoverKey = "";

  private display: DisplayMode = "edges";
  private autoColor = false;
  private anim = 0;
  /** Called whenever the camera turns or moves (the view cube follows it). */
  onCamera: (() => void) | null = null;

  mode: PickKind = "face";
  onPick: (p: Pick | null, additive: boolean) => void = () => {};
  onSketchPoint: ((uv: [number, number]) => void) | null = null;
  private sketchFrame: { o: THREE.Vector3; x: THREE.Vector3; y: THREE.Vector3 } | null = null;

  constructor(el: HTMLElement) {
    this.el = el;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, stencil: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.localClippingEnabled = true;
    el.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.touchAction = "none";
    this.renderer.domElement.style.display = "block";

    this.camera.up.set(0, 0, 1);
    this.camera.position.set(220, -260, 180);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.rotateSpeed = 0.9;
    this.controls.zoomSpeed = 1.2;
    this.controls.screenSpacePanning = true;
    this.controls.zoomToCursor = true;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    this.controls.addEventListener("change", () => {
      this.invalidate();
      this.onCamera?.();
    });

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x555566, 1.15));
    this.light = new THREE.DirectionalLight(0xffffff, 1.6);
    this.scene.add(this.light);
    this.scene.add(this.light.target);
    this.scene.add(this.root, this.sectionGroup, this.overlay);
    this.overlay.add(this.explodeTrailGroup, this.hoverGroup, this.selGroup, this.measureGroup, this.sketchGroup);

    this.capMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        color: 0xd9a05b,
        side: THREE.DoubleSide,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp,
        stencilZFail: THREE.ReplaceStencilOp,
        stencilZPass: THREE.ReplaceStencilOp,
      }),
    );
    this.capMesh.renderOrder = 2;
    this.capMesh.onAfterRender = (r) => r.clearStencil();
    this.capMesh.visible = false;
    this.sectionGroup.add(this.capMesh);

    this.label = document.createElement("div");
    this.label.className = "measure-label";
    this.label.style.display = "none";
    el.appendChild(this.label);

    this.setTheme(true);
    const c = this.renderer.domElement;
    c.addEventListener("pointerdown", this.onDown);
    c.addEventListener("pointerup", this.onUp);
    c.addEventListener("pointermove", this.onMove);
    c.addEventListener("pointerleave", () => this.setHover(null));
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(el);
    this.resize();
    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      if (this.dirty) this.render();
    };
    loop();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.controls.dispose();
    this.clearPacket();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.label.remove();
  }

  invalidate() {
    this.dirty = true;
  }

  setTheme(dark: boolean) {
    this.dark = dark;
    this.scene.background = new THREE.Color(dark ? 0x1a1e25 : 0xf3f5f8);
    this.rebuildGrid();
    this.applyDisplay();
    if (this.explodeTrailGroup.children.length > 0) this.applyExplode();
    this.invalidate();
  }

  private rebuildGrid() {
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.geometry.dispose();
    }
    const size = this.bounds.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.y, 10);
    const step = Math.pow(10, Math.floor(Math.log10(span / 4)));
    const n = Math.ceil((span * 1.6) / step / 2) * 2;
    const g = new THREE.GridHelper(n * step, n, this.dark ? 0x333b48 : 0xc3cad4, this.dark ? 0x22272f : 0xe3e7ed);
    g.rotation.x = Math.PI / 2;
    const c = this.bounds.getCenter(new THREE.Vector3());
    g.position.set(Math.round(c.x / step) * step, Math.round(c.y / step) * step, Math.min(0, this.bounds.min.z));
    (g.material as THREE.Material).depthWrite = false;
    this.grid = g;
    this.scene.add(g);
  }

  private resize() {
    const w = Math.max(1, this.el.clientWidth);
    const h = Math.max(1, this.el.clientHeight);
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + "px";
    this.renderer.domElement.style.height = h + "px";
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  private render() {
    this.dirty = false;
    const center = this.currentBounds.getCenter(new THREE.Vector3());
    const radius = Math.max(1, this.currentBounds.getSize(new THREE.Vector3()).length() * 0.65);
    const d = this.camera.position.distanceTo(center);
    this.camera.near = Math.max(radius / 2000, d - radius * 1.5, 0.01);
    this.camera.far = d + radius * 3;
    this.camera.updateProjectionMatrix();
    this.light.position.copy(this.camera.position).add(new THREE.Vector3(0, 0, radius * 0.3));
    this.light.target.position.copy(this.controls.target);
    this.renderer.render(this.scene, this.camera);
    if (this.labelAt) {
      const p = this.labelAt.clone().project(this.camera);
      const w = this.el.clientWidth;
      const h = this.el.clientHeight;
      this.label.style.transform = `translate(-50%,-130%) translate(${((p.x + 1) / 2) * w}px,${((1 - p.y) / 2) * h}px)`;
      this.label.style.display = p.z < 1 ? "block" : "none";
    }
  }

  // ---------- geometry ----------
  private clearPacket() {
    for (const g of this.geoms.values()) {
      g.geo.dispose();
      g.edge?.dispose();
    }
    this.geoms.clear();
    for (const i of this.insts) {
      i.shade.dispose();
      i.flat.dispose();
      this.root.remove(i.group);
    }
    for (const m of this.stencilMeshes) m.parent?.remove(m);
    this.stencilMeshes = [];
    this.insts = [];
    this.sel = [];
    this.axisDeltas = { x: new Map(), y: new Map(), z: new Map() };
    this.clearGroup(this.explodeTrailGroup);
    this.clearGroup(this.selGroup);
    this.clearGroup(this.hoverGroup);
  }

  private clearGroup(g: THREE.Group) {
    for (const c of [...g.children]) {
      g.remove(c);
      const m = (c as any).material as THREE.Material | undefined;
      m?.dispose();
      const geo = (c as any).geometry as THREE.BufferGeometry | undefined;
      if (geo && geo.userData.own) geo.dispose();
    }
  }

  setPacket(p: MeshPacket | null, keepView: boolean) {
    if (this.insts.length === 0) keepView = false;
    this.clearPacket();
    if (!p) {
      this.invalidate();
      return;
    }
    const byUid = new Map<string, BodyMesh>();
    for (const b of p.bodies) {
      byUid.set(b.uid, b);
      if (b.empty || b.positions.length === 0) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(b.positions, 3));
      if (b.normals.length === b.positions.length) geo.setAttribute("normal", new THREE.BufferAttribute(b.normals, 3));
      geo.setIndex(new THREE.BufferAttribute(b.indices, 1));
      if (b.normals.length !== b.positions.length) geo.computeVertexNormals();
      geo.computeBoundingBox();
      geo.computeBoundingSphere();
      let edge: THREE.BufferGeometry | null = null;
      if (b.edgePositions.length) {
        edge = new THREE.BufferGeometry();
        edge.setAttribute("position", new THREE.BufferAttribute(b.edgePositions, 3));
        edge.computeBoundingSphere();
      }
      this.geoms.set(b.uid, { geo, edge });
    }
    const box = new THREE.Box3();
    for (const info of p.instances) {
      const body = byUid.get(info.bodyUid);
      const g = this.geoms.get(info.bodyUid);
      if (!body || !g) continue;
      const base = new THREE.Matrix4().fromArray(info.matrix);
      const group = new THREE.Group();
      group.matrixAutoUpdate = false;
      group.matrix.copy(base);
      const col = new THREE.Color(body.color[0], body.color[1], body.color[2]);
      const alpha = body.color[3] ?? 1;
      const mat = new THREE.MeshStandardMaterial({
        color: col,
        metalness: 0.08,
        roughness: 0.55,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
        transparent: alpha < 0.98,
        opacity: alpha,
        clippingPlanes: [],
      });
      const flat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, clippingPlanes: [] });
      const mesh = new THREE.Mesh(g.geo, mat);
      mesh.renderOrder = 6;
      group.add(mesh);
      let lines: THREE.LineSegments | null = null;
      if (g.edge) {
        lines = new THREE.LineSegments(g.edge, new THREE.LineBasicMaterial({ color: 0x1b222c, transparent: true, opacity: 0.75, clippingPlanes: [] }));
        lines.renderOrder = 7;
        group.add(lines);
      }
      const bb = g.geo.boundingBox!.clone().applyMatrix4(base);
      box.union(bb);
      const inst: Inst = {
        key: instKey(info),
        info,
        body,
        group,
        mesh,
        shade: mat,
        flat,
        color: col.clone(),
        lines,
        base,
        box: bb,
        center: bb.getCenter(new THREE.Vector3()),
      };
      mesh.userData.inst = inst;
      if (lines) lines.userData.inst = inst;
      this.insts.push(inst);
      this.root.add(group);
    }
    if (!box.isEmpty()) {
      this.bounds = box;
      this.currentBounds = box.clone();
    }
    this.axisDeltas = {
      x: this.computeAxisDeltas("x"),
      y: this.computeAxisDeltas("y"),
      z: this.computeAxisDeltas("z"),
    };
    this.rebuildGrid();
    this.applyDisplay();
    this.applyVisibility();
    this.applyExplode();
    this.applySection();
    if (!keepView) this.fit();
    this.invalidate();
  }

  setDisplay(mode: DisplayMode) {
    this.display = mode;
    this.applyDisplay();
  }

  setAutoColor(on: boolean) {
    this.autoColor = on;
    this.applyDisplay();
  }

  /** The colour a placed body is drawn in, as CSS (for the list beside the view). */
  colorOf(key: string) {
    const i = this.insts.find((x) => x.key === key);
    return i ? "#" + i.color.getHexString() : "";
  }

  private applyDisplay() {
    // Automatic colours go by component; a design that is one component gets one per body.
    const comps = new Set(this.insts.map((i) => i.info.component));
    const keyOf = (i: Inst) => (comps.size > 1 ? i.info.component : i.info.bodyUid);
    const slot = new Map<string, number>();
    const bg = this.scene.background as THREE.Color;
    const ink = new THREE.Color(this.dark ? 0xdfe5ee : 0x1b222c);
    for (const i of this.insts) {
      if (this.autoColor) {
        const k = keyOf(i);
        if (!slot.has(k)) slot.set(k, slot.size);
        i.color.setHex(PALETTE[slot.get(k)! % PALETTE.length]);
      } else i.color.setRGB(i.body.color[0], i.body.color[1], i.body.color[2]);
      i.shade.color.copy(i.color);
      i.flat.color.copy(bg);
      const wire = this.display === "wire";
      i.mesh.material = this.display === "hidden" ? i.flat : i.shade;
      i.shade.colorWrite = !wire;
      i.shade.depthWrite = !wire;
      if (i.lines) {
        const lm = i.lines.material as THREE.LineBasicMaterial;
        i.lines.visible = this.display !== "solid";
        if (this.display === "edges") {
          lm.color.setHex(0x1b222c);
          lm.opacity = 0.75;
        } else {
          // Wireframe keeps each part's colour so parts can be told apart; hidden-line is plain ink.
          lm.color.copy(wire ? i.color.clone().lerp(ink, 0.35) : ink);
          lm.opacity = 1;
        }
      }
    }
    this.invalidate();
  }

  setHidden(h: Set<string>) {
    this.hidden = h;
    this.applyVisibility();
  }

  private applyVisibility() {
    for (const i of this.insts) i.group.visible = i.info.visible && i.body.visible && !this.hidden.has(i.key);
    this.setHover(null);
    this.rebuildSelection();
  }

  private computeAxisDeltas(axis: ExplodeAxis): Map<string, number> {
    const out = new Map<string, number>();
    if (this.insts.length < 2) return out;
    const occs = new Set(this.insts.map((i) => i.info.occurrence));
    const byOcc = occs.size > 1;
    const map = new Map<string, { id: string; insts: Inst[]; box: THREE.Box3 }>();
    for (const inst of this.insts) {
      const id = byOcc ? inst.info.occurrence : inst.key;
      const g = map.get(id);
      if (g) {
        g.insts.push(inst);
        g.box.union(inst.box);
      } else {
        map.set(id, { id, insts: [inst], box: inst.box.clone() });
      }
    }
    const groups = [...map.values()].map((g) => {
      const sz = g.box.getSize(new THREE.Vector3());
      return {
        ...g,
        min: g.box.min[axis],
        max: g.box.max[axis],
        span: Math.max(0, g.box.max[axis] - g.box.min[axis]),
        center: (g.box.min[axis] + g.box.max[axis]) / 2,
        vol: sz.x * sz.y * sz.z,
      };
    });
    if (groups.length < 2) return out;
    groups.sort((a, b) => {
      if (Math.abs(a.center - b.center) > 1e-4) return a.center - b.center;
      if (Math.abs(a.min - b.min) > 1e-4) return a.min - b.min;
      if (Math.abs(b.vol - a.vol) > 1e-4) return b.vol - a.vol;
      return a.id.localeCompare(b.id);
    });
    const totalSpan = Math.max(this.bounds.max[axis] - this.bounds.min[axis], 1e-3);
    const avgSpan = groups.reduce((s, g) => s + g.span, 0) / groups.length;
    const diag = Math.max(this.bounds.getSize(new THREE.Vector3()).length(), 1);
    const gap = Math.max(Math.min(avgSpan * 0.35, (totalSpan / Math.max(groups.length, 3)) * 0.7), diag * 0.035);
    let cursor = 0;
    const targetCenters: number[] = [];
    for (let k = 0; k < groups.length; k++) {
      if (k > 0) cursor += gap;
      targetCenters.push(cursor + groups[k].span / 2);
      cursor += groups[k].span;
    }
    const origMid = (this.bounds.min[axis] + this.bounds.max[axis]) / 2;
    const shift = origMid - cursor / 2;
    for (let k = 0; k < groups.length; k++) {
      const delta = targetCenters[k] + shift - groups[k].center;
      for (const inst of groups[k].insts) out.set(inst.key, delta);
    }
    return out;
  }

  setExplode(f: number, axis: ExplodeAxis = this.explodeAxis, data: ExplodePlacementsData | null = null, useSaved = false) {
    this.explode = f;
    this.explodeAxis = axis;
    this.explodeData = data;
    this.explodeUseSaved = useSaved;
    this.applyExplode();
  }

  private applyExplode() {
    this.clearGroup(this.explodeTrailGroup);
    this.setHover(null);
    const mat4FromRows = (t: number[][]): THREE.Matrix4 | null => {
      if (!Array.isArray(t) || t.length < 3 || !Array.isArray(t[0])) return null;
      return new THREE.Matrix4().set(
        t[0][0], t[0][1], t[0][2], t[0][3],
        t[1][0], t[1][1], t[1][2], t[1][3],
        t[2][0], t[2][1], t[2][2], t[2][3],
        t[3]?.[0] ?? 0, t[3]?.[1] ?? 0, t[3]?.[2] ?? 0, t[3]?.[3] ?? 1,
      );
    };

    if (this.explodeUseSaved && this.explodeData && this.explode > 0) {
      const placed = new Map<string, THREE.Matrix4>();
      for (const p of this.explodeData.placements || []) {
        const m = mat4FromRows(p.transform);
        if (m) placed.set(p.path, m);
      }
      const placedBodies = new Map<string, THREE.Matrix4>();
      for (const bp of this.explodeData.body_placements || []) {
        const m = mat4FromRows(bp.transform);
        if (m) placedBodies.set(`${bp.path}|${bp.body}`, m);
      }
      for (const i of this.insts) {
        const m = placedBodies.get(i.key) ?? (i.info.occurrence ? placed.get(i.info.occurrence) : undefined) ?? i.base;
        i.group.matrix.copy(m);
        i.group.updateMatrixWorld(true);
      }
      const trails = this.explodeData.design_trails || [];
      if (trails.length > 0) {
        const pts: number[] = [];
        for (const seg of trails) {
          if (Array.isArray(seg) && seg.length === 2 && seg[0]?.length >= 3 && seg[1]?.length >= 3) {
            pts.push(seg[0][0], seg[0][1], seg[0][2], seg[1][0], seg[1][1], seg[1][2]);
          }
        }
        if (pts.length >= 6) {
          const g = new THREE.BufferGeometry();
          g.userData.own = true;
          g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
          const span = Math.max(1, this.bounds.getSize(new THREE.Vector3()).length());
          const l = new THREE.LineSegments(
            g,
            new THREE.LineDashedMaterial({
              color: this.dark ? 0x9aa7ba : 0x475569,
              dashSize: span * 0.025,
              gapSize: span * 0.015,
              transparent: true,
              opacity: 0.8,
            }),
          );
          l.computeLineDistances();
          l.renderOrder = 15;
          this.explodeTrailGroup.add(l);
        }
      }
    } else if (!this.explodeUseSaved && this.explode > 0) {
      const deltas = this.axisDeltas[this.explodeAxis];
      const t = new THREE.Matrix4();
      for (const i of this.insts) {
        const d = (deltas.get(i.key) ?? 0) * this.explode;
        const dx = this.explodeAxis === "x" ? d : 0;
        const dy = this.explodeAxis === "y" ? d : 0;
        const dz = this.explodeAxis === "z" ? d : 0;
        i.group.matrix.copy(t.makeTranslation(dx, dy, dz).multiply(i.base));
        i.group.updateMatrixWorld(true);
      }
    } else {
      for (const i of this.insts) {
        i.group.matrix.copy(i.base);
        i.group.updateMatrixWorld(true);
      }
    }

    const box = new THREE.Box3();
    for (const i of this.insts) {
      const bb = i.mesh.geometry.boundingBox;
      if (bb) box.union(bb.clone().applyMatrix4(i.group.matrix));
    }
    this.currentBounds = box.isEmpty() ? this.bounds.clone() : box;
    if (this.capMesh.visible) {
      const size = this.currentBounds.getSize(new THREE.Vector3()).length() * 3;
      this.capMesh.scale.set(size, size, 1);
    }
    this.rebuildSelection();
  }

  // ---------- section ----------
  setSection(s: SectionState) {
    this.section = s;
    this.applySection();
  }

  sectionPlane(): { origin: number[]; normal: number[] } {
    const n = new THREE.Vector3(this.section.axis === "x" ? 1 : 0, this.section.axis === "y" ? 1 : 0, this.section.axis === "z" ? 1 : 0);
    const a = this.section.axis;
    const pos = this.bounds.min[a] + (this.bounds.max[a] - this.bounds.min[a]) * this.section.t;
    const o = this.bounds.getCenter(new THREE.Vector3());
    o[a] = pos;
    return { origin: o.toArray(), normal: n.toArray() };
  }

  sectionPosition(): number {
    const a = this.section.axis;
    return this.bounds.min[a] + (this.bounds.max[a] - this.bounds.min[a]) * this.section.t;
  }

  private applySection() {
    const s = this.section;
    for (const m of this.stencilMeshes) m.parent?.remove(m);
    this.stencilMeshes = [];
    const { origin, normal } = this.sectionPlane();
    const n = new THREE.Vector3().fromArray(normal).multiplyScalar(s.flip ? 1 : -1);
    this.plane.setFromNormalAndCoplanarPoint(n, new THREE.Vector3().fromArray(origin));
    const planes = s.on ? [this.plane] : [];
    for (const i of this.insts) {
      i.shade.clippingPlanes = planes;
      i.flat.clippingPlanes = planes;
      if (i.lines) (i.lines.material as THREE.Material).clippingPlanes = planes;
      if (s.on && s.cap && !i.body.isMesh) {
        for (const front of [false, true]) {
          const m = new THREE.MeshBasicMaterial({
            depthWrite: false,
            depthTest: false,
            colorWrite: false,
            stencilWrite: true,
            stencilFunc: THREE.AlwaysStencilFunc,
            side: front ? THREE.FrontSide : THREE.BackSide,
            clippingPlanes: planes,
            stencilFail: front ? THREE.DecrementWrapStencilOp : THREE.IncrementWrapStencilOp,
            stencilZFail: front ? THREE.DecrementWrapStencilOp : THREE.IncrementWrapStencilOp,
            stencilZPass: front ? THREE.DecrementWrapStencilOp : THREE.IncrementWrapStencilOp,
          });
          const sm = new THREE.Mesh(i.mesh.geometry, m);
          sm.renderOrder = 1;
          i.group.add(sm);
          this.stencilMeshes.push(sm);
        }
      }
    }
    this.capMesh.visible = s.on && s.cap;
    if (this.capMesh.visible) {
      const size = this.currentBounds.getSize(new THREE.Vector3()).length() * 3;
      this.capMesh.scale.set(size, size, 1);
      this.capMesh.position.fromArray(origin);
      this.capMesh.lookAt(new THREE.Vector3().fromArray(origin).add(n));
    }
    this.invalidate();
  }

  setSectionCurves(curves: number[][][] | null) {
    for (const c of [...this.sectionGroup.children]) {
      if (c !== this.capMesh) {
        this.sectionGroup.remove(c);
        (c as any).geometry?.dispose();
      }
    }
    if (curves) {
      const pts: number[] = [];
      for (const poly of curves) for (let i = 0; i + 1 < poly.length; i++) pts.push(...poly[i], ...poly[i + 1]);
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
      const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xff3355, depthTest: false }));
      l.renderOrder = 20;
      this.sectionGroup.add(l);
    }
    this.invalidate();
  }

  // ---------- camera ----------
  fit() {
    const c = this.currentBounds.getCenter(new THREE.Vector3());
    const r = Math.max(1, this.currentBounds.getSize(new THREE.Vector3()).length() / 2);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    const fov = (this.camera.fov * Math.PI) / 180;
    const fitH = r / Math.sin(fov / 2);
    const fitW = r / Math.sin(Math.atan(Math.tan(fov / 2) * this.camera.aspect));
    this.controls.target.copy(c);
    this.camera.position.copy(c).add(dir.multiplyScalar(Math.max(fitH, fitW) * 1.05));
    this.controls.update();
    this.invalidate();
    this.onCamera?.();
  }

  view(name: "iso" | "top" | "bottom" | "front" | "back" | "right" | "left") {
    const dirs: Record<string, [number, number, number]> = {
      iso: [1, -1, 0.8],
      top: [0, 0, 1],
      bottom: [0, 0, -1],
      front: [0, -1, 0],
      back: [0, 1, 0],
      right: [1, 0, 0],
      left: [-1, 0, 0],
    };
    this.lookFrom(dirs[name]);
  }

  /** Turn the camera to look at the model from this direction (a short glide), fitted in view. */
  lookFrom(dir: number[]) {
    const d = new THREE.Vector3().fromArray(dir).normalize();
    if (Math.abs(d.z) > 0.9999) d.set(0, -0.0001, Math.sign(d.z)).normalize(); // straight down or up: keep +Y (or -Y) at the top
    const c = this.currentBounds.getCenter(new THREE.Vector3());
    const r = Math.max(1, this.currentBounds.getSize(new THREE.Vector3()).length() / 2);
    const fov = (this.camera.fov * Math.PI) / 180;
    const dist = Math.max(r / Math.sin(fov / 2), r / Math.sin(Math.atan(Math.tan(fov / 2) * this.camera.aspect))) * 1.05;
    const t0 = this.controls.target.clone();
    const o0 = this.camera.position.clone().sub(t0);
    const d0 = o0.length();
    const n0 = o0.clone().normalize();
    const turn = new THREE.Quaternion().setFromUnitVectors(n0, d);
    const start = performance.now();
    cancelAnimationFrame(this.anim);
    const step = () => {
      const k = Math.min(1, (performance.now() - start) / 320);
      const e = k * k * (3 - 2 * k);
      const q = new THREE.Quaternion().slerp(turn, e);
      this.controls.target.lerpVectors(t0, c, e);
      this.camera.position.copy(this.controls.target).add(n0.clone().applyQuaternion(q).multiplyScalar(d0 + (dist - d0) * e));
      this.camera.up.set(0, 0, 1);
      this.controls.update();
      this.invalidate();
      this.onCamera?.();
      if (k < 1) this.anim = requestAnimationFrame(step);
    };
    step();
  }

  /** Orbit by a drag of dx, dy pixels (used by the view cube). */
  orbitBy(dx: number, dy: number) {
    cancelAnimationFrame(this.anim);
    const Z = new THREE.Vector3(0, 0, 1);
    const o = this.camera.position.clone().sub(this.controls.target);
    o.applyAxisAngle(Z, -dx * 0.01);
    const ang = o.angleTo(Z);
    const next = Math.min(Math.PI - 0.002, Math.max(0.002, ang - dy * 0.01));
    const axis = new THREE.Vector3().crossVectors(o, Z);
    if (axis.lengthSq() > 1e-12) o.applyAxisAngle(axis.normalize(), ang - next);
    this.camera.position.copy(this.controls.target).add(o);
    this.controls.update();
    this.invalidate();
    this.onCamera?.();
  }

  /** Where the camera is, for rendering the same view: mm, Z up; height = how much of the model shows at the target. */
  cameraState() {
    const eye = this.camera.position;
    const target = this.controls.target;
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
    const height = 2 * eye.distanceTo(target) * Math.tan((this.camera.fov * Math.PI) / 360);
    return { eye: eye.toArray(), target: target.toArray(), up: up.toArray(), height, aspect: this.camera.aspect };
  }

  /** World-to-camera rotation, row by row (for the view cube). */
  viewRotation(): number[] {
    this.camera.updateMatrixWorld();
    const e = this.camera.matrixWorldInverse.elements;
    return [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]];
  }

  lookAlong(origin: number[], normal: number[]) {
    this.camera.position.copy(this.controls.target).add(new THREE.Vector3().fromArray(normal).normalize());
    this.fit();
  }

  // ---------- picking ----------
  private worldPerPixel(at: THREE.Vector3) {
    const d = this.camera.position.distanceTo(at);
    return (2 * d * Math.tan((this.camera.fov * Math.PI) / 360)) / Math.max(1, this.el.clientHeight);
  }

  private ndc(e: { clientX: number; clientY: number }) {
    const r = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  }

  private pickAt(e: { clientX: number; clientY: number }, touch: boolean): Pick | null {
    const ndc = this.ndc(e);
    this.ray.setFromCamera(ndc, this.camera);
    const visible = this.insts.filter((i) => i.group.visible);
    const clipped = (p: THREE.Vector3) => this.section.on && this.plane.distanceToPoint(p) < 0;
    const hits = this.ray.intersectObjects(visible.map((i) => i.mesh), false).filter((h) => !clipped(h.point));
    const surf = hits[0];
    const tolPx = touch ? 22 : 9;
    const mk = (inst: Inst, kind: PickKind, index: number, name: string, info: any, pt: THREE.Vector3): Pick => ({
      kind,
      bodyUid: inst.body.uid,
      bodyName: inst.body.name,
      occurrence: inst.info.occurrence,
      instKey: inst.key,
      index,
      name,
      info,
      point: pt.toArray() as [number, number, number],
    });
    if (this.mode === "vertex") {
      const r = this.renderer.domElement.getBoundingClientRect();
      let best: Pick | null = null;
      let bestD = tolPx;
      const v = new THREE.Vector3();
      for (const inst of visible) {
        for (const vx of inst.body.vertices) {
          v.fromArray(vx.xyz).applyMatrix4(inst.group.matrix);
          if (clipped(v)) continue;
          const w = v.clone();
          v.project(this.camera);
          if (v.z > 1) continue;
          const dx = ((v.x - ndc.x) / 2) * r.width;
          const dy = ((v.y - ndc.y) / 2) * r.height;
          const dist = Math.hypot(dx, dy);
          if (dist < bestD) {
            if (surf && w.distanceTo(this.camera.position) > surf.distance + this.worldPerPixel(surf.point) * 12) continue;
            bestD = dist;
            best = mk(inst, "vertex", vx.index, vx.topoName, { xyz: vx.xyz }, w);
          }
        }
      }
      return best;
    }
    if (this.mode === "edge") {
      const at = surf ? surf.point : this.controls.target;
      this.ray.params.Line = { threshold: this.worldPerPixel(at) * tolPx };
      const lh = this.ray
        .intersectObjects(visible.filter((i) => i.lines).map((i) => i.lines!), false)
        .filter((h) => !clipped(h.point))
        .filter((h) => !surf || h.distance < surf.distance + this.worldPerPixel(surf.point) * 14)
        .sort((a, b) => (a as any).distanceToRay - (b as any).distanceToRay)[0];
      if (!lh) return null;
      const inst = lh.object.userData.inst as Inst;
      const seg = lh.index ?? 0;
      const ed = inst.body.edges.find((x) => seg >= x.vertStart && seg < x.vertStart + x.vertCount);
      if (!ed) return null;
      return mk(inst, "edge", ed.index, ed.topoName, ed.curve, lh.point);
    }
    if (!surf) return null;
    const inst = surf.object.userData.inst as Inst;
    if (this.mode === "body") return mk(inst, "body", 0, inst.body.name, {}, surf.point);
    const tri = surf.faceIndex ?? 0;
    const faces = inst.body.faces;
    let lo = 0;
    let hi = faces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (faces[mid].triStart <= tri) lo = mid;
      else hi = mid - 1;
    }
    const f = faces[lo];
    if (!f) return mk(inst, "body", 0, inst.body.name, {}, surf.point);
    return mk(inst, "face", f.index, f.topoName, f.surface || {}, surf.point);
  }

  private onDown = (e: PointerEvent) => {
    this.down = { x: e.clientX, y: e.clientY, t: performance.now() };
  };

  private onUp = (e: PointerEvent) => {
    const d = this.down;
    this.down = null;
    if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6 || performance.now() - d.t > 700) return;
    if (e.button !== 0) return;
    if (this.onSketchPoint && this.sketchFrame) {
      this.ray.setFromCamera(this.ndc(e), this.camera);
      const f = this.sketchFrame;
      const n = f.x.clone().cross(f.y).normalize();
      const pl = new THREE.Plane().setFromNormalAndCoplanarPoint(n, f.o);
      const hit = this.ray.ray.intersectPlane(pl, new THREE.Vector3());
      if (hit) {
        const rel = hit.sub(f.o);
        this.onSketchPoint([rel.dot(f.x), rel.dot(f.y)]);
      }
      return;
    }
    this.onPick(this.pickAt(e, e.pointerType === "touch"), e.shiftKey || e.metaKey || e.ctrlKey);
  };

  private onMove = (e: PointerEvent) => {
    if (e.pointerType === "touch" || this.down || e.buttons) return;
    if (this.onSketchPoint) return;
    this.setHover(this.pickAt(e, false));
  };

  private setHover(p: Pick | null) {
    const k = p ? `${p.kind}|${p.instKey}|${p.index}` : "";
    if (k === this.hoverKey) return;
    this.hoverKey = k;
    this.clearGroup(this.hoverGroup);
    if (p) this.addHighlight(this.hoverGroup, p, HOVER, 0.35);
    this.renderer.domElement.style.cursor = p ? "pointer" : "";
    this.invalidate();
  }

  setSelection(sel: Pick[]) {
    this.sel = sel;
    this.rebuildSelection();
  }

  private rebuildSelection() {
    this.clearGroup(this.selGroup);
    for (const p of this.sel) this.addHighlight(this.selGroup, p, SEL, 0.6);
    this.invalidate();
  }

  private addHighlight(group: THREE.Group, p: Pick, color: number, opacity: number) {
    const inst = this.insts.find((i) => i.key === p.instKey);
    if (!inst || !inst.group.visible) return;
    let obj: THREE.Object3D | null = null;
    if (p.kind === "face" || p.kind === "body") {
      const geo = new THREE.BufferGeometry();
      geo.userData.own = true;
      geo.setAttribute("position", inst.mesh.geometry.getAttribute("position"));
      const f = p.kind === "face" ? inst.body.faces.find((x) => x.index === p.index) : null;
      const idx = f ? inst.body.indices.subarray(f.triStart * 3, (f.triStart + f.triCount) * 3) : inst.body.indices;
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      obj = new THREE.Mesh(
        geo,
        new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity,
          side: THREE.DoubleSide,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -2,
          clippingPlanes: this.section.on ? [this.plane] : [],
        }),
      );
    } else if (p.kind === "edge") {
      const ed = inst.body.edges.find((x) => x.index === p.index);
      if (!ed) return;
      const pos = inst.body.edgePositions.subarray(ed.vertStart * 3, (ed.vertStart + ed.vertCount) * 3);
      // Drawn as thin tubes of camera-facing quads would be heavy; three stacked lines read as a thick line.
      const geo = new THREE.BufferGeometry();
      geo.userData.own = true;
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      obj = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, depthTest: false, linewidth: 3 }));
      const pts = new THREE.Points(geo, new THREE.PointsMaterial({ color, size: 5, sizeAttenuation: false, depthTest: false }));
      pts.renderOrder = 30;
      obj.add(pts);
    } else {
      const geo = new THREE.BufferGeometry();
      geo.userData.own = true;
      const v = inst.body.vertices.find((x) => x.index === p.index);
      if (!v) return;
      geo.setAttribute("position", new THREE.Float32BufferAttribute(v.xyz, 3));
      obj = new THREE.Points(geo, new THREE.PointsMaterial({ color, size: 12, sizeAttenuation: false, depthTest: false }));
    }
    obj.renderOrder = 30;
    obj.matrixAutoUpdate = false;
    obj.matrix.copy(inst.group.matrix);
    group.add(obj);
  }

  // ---------- measure overlay ----------
  setMeasure(points: number[][] | null, text: string) {
    this.clearGroup(this.measureGroup);
    this.labelAt = null;
    this.label.style.display = "none";
    if (points && points.length === 2) {
      const g = new THREE.BufferGeometry();
      g.userData.own = true;
      g.setAttribute("position", new THREE.Float32BufferAttribute([...points[0], ...points[1]], 3));
      const l = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xffe14d, depthTest: false }));
      l.renderOrder = 40;
      const pts = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xffe14d, size: 9, sizeAttenuation: false, depthTest: false }));
      pts.renderOrder = 41;
      this.measureGroup.add(l, pts);
      this.labelAt = new THREE.Vector3().fromArray(points[0]).add(new THREE.Vector3().fromArray(points[1])).multiplyScalar(0.5);
      this.label.textContent = text;
    }
    this.invalidate();
  }

  // ---------- sketch overlay ----------
  setSketch(s: SketchOverlay | null) {
    this.clearGroup(this.sketchGroup);
    this.sketchFrame = null;
    if (s) {
      const o = new THREE.Vector3().fromArray(s.origin);
      const x = new THREE.Vector3().fromArray(s.x).normalize();
      const y = new THREE.Vector3().fromArray(s.y).normalize();
      this.sketchFrame = { o, x, y };
      const at = (u: number, v: number) => o.clone().addScaledVector(x, u).addScaledVector(y, v).toArray();
      const pos: number[] = [];
      for (const sg of s.segments) pos.push(...at(sg[0], sg[1]), ...at(sg[2], sg[3]));
      const g = new THREE.BufferGeometry();
      g.userData.own = true;
      g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x35d07f, depthTest: false }));
      l.renderOrder = 50;
      this.sketchGroup.add(l);
      const pp: number[] = [];
      for (const p of s.points) pp.push(...at(p[0], p[1]));
      const pg = new THREE.BufferGeometry();
      pg.userData.own = true;
      pg.setAttribute("position", new THREE.Float32BufferAttribute(pp, 3));
      const pts = new THREE.Points(pg, new THREE.PointsMaterial({ color: 0xffffff, size: 6, sizeAttenuation: false, depthTest: false }));
      pts.renderOrder = 51;
      this.sketchGroup.add(pts);
      // axes of the sketch plane
      const r = Math.max(20, this.bounds.getSize(new THREE.Vector3()).length() * 0.6);
      const ag = new THREE.BufferGeometry();
      ag.userData.own = true;
      ag.setAttribute("position", new THREE.Float32BufferAttribute([...at(-r, 0), ...at(r, 0), ...at(0, -r), ...at(0, r)], 3));
      const al = new THREE.LineSegments(ag, new THREE.LineBasicMaterial({ color: 0x6b7a90, depthTest: false }));
      al.renderOrder = 49;
      this.sketchGroup.add(al);
    }
    this.invalidate();
  }

  sketchNormal(): number[] | null {
    const f = this.sketchFrame;
    return f ? f.x.clone().cross(f.y).normalize().toArray() : null;
  }

  stats() {
    let tris = 0;
    for (const i of this.insts) tris += i.body.indices.length / 3;
    return { instances: this.insts.length, triangles: tris };
  }

  screenshot(): string {
    this.render();
    return this.renderer.domElement.toDataURL("image/png");
  }
}
