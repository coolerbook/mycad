// The 3D view: draws an MCG1 packet with three.js, picks faces/edges/vertices/bodies,
// clips with a capped section plane, explodes instances and shows measure and sketch overlays.
import * as THREE from "three";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { BodyMesh, ExplodePlacementsData, InstanceInfo, MeshPacket } from "./api";

export type ExplodeAxis = "x" | "y" | "z";
export type ExplodeMode = "auto" | ExplodeAxis;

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
export interface CustomSectionPlane {
  origin: [number, number, number];
  normal: [number, number, number];
  label?: string;
}
export interface SectionState {
  on: boolean;
  axis: "x" | "y" | "z";
  t: number; // 0..1 across the bounding box (or custom plane range)
  flip: boolean;
  cap: boolean;
  custom?: CustomSectionPlane | null;
}
export interface SketchOverlay {
  origin: number[];
  x: number[];
  y: number[];
  segments: number[][]; // [u0, v0, u1, v1] in sketch coordinates
  points: number[][];
  more?: { color: number; segments: number[][]; points: number[][]; size?: number }[]; // the same in other colours
  label?: { uv: [number, number]; text: string } | null;
}
/** the pointer on the sketch plane; mm: how much one pixel is there */
export type SketchPointer = { k: "down" | "move" | "drag" | "up" | "click"; uv: [number, number]; mm: number; touch: boolean };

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
  private persp = new THREE.PerspectiveCamera(30, 1, 0.1, 10000);
  private orthoCam = new THREE.OrthographicCamera(-100, 100, 100, -100, -10000, 10000);
  private camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = this.persp;
  private isOrtho = false;
  private aspect = 1;
  private orthoBaseH = 200;
  private controls: OrbitControls;
  private root = new THREE.Group();
  private overlay = new THREE.Group();
  private selGroup = new THREE.Group();
  private hoverGroup = new THREE.Group();
  private measureGroup = new THREE.Group();
  private sectionGroup = new THREE.Group();
  private sketchGroup = new THREE.Group();
  private sketchLabel = false;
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
  private transparent = new Set<string>();
  private sel: Pick[] = [];
  private explode = 0;
  private explodeMode: ExplodeMode = "auto";
  private explodeData: ExplodePlacementsData | null = null;
  private explodeUseSaved = false;
  private axisDeltas: Record<ExplodeAxis, Map<string, number>> = { x: new Map(), y: new Map(), z: new Map() };
  private autoExplode: {
    entries: Map<string, { delta: THREE.Vector3; round: number }>;
    trails: { origin: THREE.Vector3; delta: THREE.Vector3; round: number }[];
    maxRound: number;
  } = { entries: new Map(), trails: [], maxRound: 0 };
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
  /** right-click (or long-press) on a body: the body under the pointer and where the menu goes */
  onContext: (p: Pick | null, x: number, y: number) => void = () => {};
  onSketchPoint: ((uv: [number, number]) => void) | null = null;
  /** when set, the next click goes here instead of onPick (markup placement) */
  pickOverride: ((p: Pick | null) => void) | null = null;
  /** called after every frame is drawn (markup pins follow the camera) */
  afterRender = new Set<() => void>();
  private onSketch: ((e: SketchPointer) => boolean) | null = null;
  private sketchHold = false; // a point of the sketch is being dragged
  private sketchFrame: { o: THREE.Vector3; x: THREE.Vector3; y: THREE.Vector3 } | null = null;

  constructor(el: HTMLElement) {
    this.el = el;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, stencil: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.localClippingEnabled = true;
    el.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.touchAction = "none";
    this.renderer.domElement.style.display = "block";

    this.persp.up.set(0, 0, 1);
    this.persp.position.set(220, -260, 180);
    this.orthoCam.up.set(0, 0, 1);
    this.orthoCam.position.copy(this.persp.position);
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
    c.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const was = this.mode;
      this.mode = "body" as any;
      const p = this.pickAt(e, false);
      this.mode = was;
      this.onContext(p, e.clientX, e.clientY);
    });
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

  private updateOrthoFrustum() {
    const halfH = this.orthoBaseH / 2;
    const halfW = halfH * this.aspect;
    this.orthoCam.left = -halfW;
    this.orthoCam.right = halfW;
    this.orthoCam.top = halfH;
    this.orthoCam.bottom = -halfH;
    this.orthoCam.updateProjectionMatrix();
  }

  setOrtho(on: boolean) {
    if (this.isOrtho === on) return;
    cancelAnimationFrame(this.anim);
    const target = this.controls.target;
    const tanHalf = Math.tan((this.persp.fov * Math.PI) / 360);
    if (on) {
      const dist = Math.max(this.persp.position.distanceTo(target), 1e-3);
      this.orthoBaseH = Math.max(2 * dist * tanHalf, 1e-3);
      this.orthoCam.position.copy(this.persp.position);
      this.orthoCam.up.copy(this.persp.up);
      this.orthoCam.quaternion.copy(this.persp.quaternion);
      this.orthoCam.zoom = 1;
      this.updateOrthoFrustum();
      this.camera = this.orthoCam;
    } else {
      const h = this.orthoBaseH / Math.max(this.orthoCam.zoom, 1e-6);
      const dist = Math.max(h / (2 * tanHalf), 1e-3);
      const dir = this.orthoCam.position.clone().sub(target).normalize();
      if (dir.lengthSq() < 1e-6) dir.set(1, -1, 0.8).normalize();
      this.persp.up.copy(this.orthoCam.up);
      this.persp.position.copy(target).add(dir.multiplyScalar(dist));
      this.persp.aspect = this.aspect;
      this.persp.updateProjectionMatrix();
      this.camera = this.persp;
    }
    this.isOrtho = on;
    this.controls.object = this.camera;
    this.controls.update();
    this.invalidate();
    this.onCamera?.();
  }

  private resize() {
    const w = Math.max(1, this.el.clientWidth);
    const h = Math.max(1, this.el.clientHeight);
    this.aspect = w / h;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + "px";
    this.renderer.domElement.style.height = h + "px";
    this.persp.aspect = this.aspect;
    this.persp.updateProjectionMatrix();
    this.updateOrthoFrustum();
    this.invalidate();
  }

  private render() {
    this.dirty = false;
    const center = this.currentBounds.getCenter(new THREE.Vector3());
    const radius = Math.max(1, this.currentBounds.getSize(new THREE.Vector3()).length() * 0.65);
    const d = this.camera.position.distanceTo(center);
    if (this.isOrtho) {
      const span = Math.max(d + radius * 4, radius * 6);
      this.orthoCam.near = -span;
      this.orthoCam.far = span;
      this.orthoCam.updateProjectionMatrix();
    } else {
      this.persp.near = Math.max(radius / 2000, d - radius * 1.5, 0.01);
      this.persp.far = d + radius * 3;
      this.persp.updateProjectionMatrix();
    }
    this.light.position.copy(this.camera.position).add(new THREE.Vector3(0, 0, radius * 0.3));
    this.light.target.position.copy(this.controls.target);
    this.renderer.render(this.scene, this.camera);
    for (const f of this.afterRender) f();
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
    this.autoExplode = { entries: new Map(), trails: [], maxRound: 0 };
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
    this.autoExplode = this.computeAutoExplode();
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

  setTransparent(t: Set<string>) {
    this.transparent = t;
    this.applyDisplay();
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
      const ghost = this.transparent.has(i.key);
      const baseAlpha = i.body.color[3] ?? 1;
      const alpha = ghost ? Math.min(baseAlpha, 0.22) : baseAlpha;
      i.shade.color.copy(i.color);
      i.shade.transparent = alpha < 0.98;
      i.shade.opacity = alpha;
      i.flat.color.copy(bg);
      const wire = this.display === "wire";
      i.mesh.material = this.display === "hidden" && !ghost ? i.flat : i.shade;
      i.shade.colorWrite = !wire;
      i.shade.depthWrite = !wire && !ghost && alpha >= 0.98;
      i.mesh.renderOrder = ghost ? 12 : 6;
      if (i.lines) {
        const lm = i.lines.material as THREE.LineBasicMaterial;
        i.lines.visible = this.display !== "solid";
        if (this.display === "edges") {
          lm.color.setHex(0x1b222c);
          lm.opacity = ghost ? 0.25 : 0.75;
        } else {
          // Wireframe keeps each part's colour so parts can be told apart; hidden-line is plain ink.
          lm.color.copy(wire ? i.color.clone().lerp(ink, 0.35) : ink);
          lm.opacity = ghost ? 0.3 : 1;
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

  private explodeUnits() {
    const live = this.insts.filter((i) => i.info.visible && i.body.visible);
    const pool = live.length >= 2 ? live : this.insts;
    const occs = new Set(pool.map((i) => i.info.occurrence));
    const byOcc = occs.size > 1;
    const map = new Map<string, { id: string; insts: Inst[]; box: THREE.Box3 }>();
    for (const inst of pool) {
      const id = byOcc ? inst.info.occurrence : inst.key;
      const g = map.get(id);
      if (g) {
        g.insts.push(inst);
        g.box.union(inst.box);
      } else {
        map.set(id, { id, insts: [inst], box: inst.box.clone() });
      }
    }
    return [...map.values()];
  }

  private computeAxisDeltas(axis: ExplodeAxis): Map<string, number> {
    const out = new Map<string, number>();
    if (this.insts.length < 2) return out;
    const raw = this.explodeUnits();
    if (raw.length < 2) return out;
    const bounds = new THREE.Box3();
    for (const g of raw) bounds.union(g.box);
    const groups = raw.map((g) => {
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
    groups.sort((a, b) => {
      if (Math.abs(a.center - b.center) > 1e-4) return a.center - b.center;
      if (Math.abs(a.min - b.min) > 1e-4) return a.min - b.min;
      if (Math.abs(b.vol - a.vol) > 1e-4) return b.vol - a.vol;
      return a.id.localeCompare(b.id);
    });
    const totalSpan = Math.max(bounds.max[axis] - bounds.min[axis], 1e-3);
    const avgSpan = groups.reduce((s, g) => s + g.span, 0) / groups.length;
    const diag = Math.max(bounds.getSize(new THREE.Vector3()).length(), 1);
    const gap = Math.max(Math.min(avgSpan * 0.35, (totalSpan / Math.max(groups.length, 3)) * 0.7), diag * 0.035);
    let cursor = 0;
    const targetCenters: number[] = [];
    for (let k = 0; k < groups.length; k++) {
      if (k > 0) cursor += gap;
      targetCenters.push(cursor + groups[k].span / 2);
      cursor += groups[k].span;
    }
    const origMid = (bounds.min[axis] + bounds.max[axis]) / 2;
    const shift = origMid - cursor / 2;
    for (let k = 0; k < groups.length; k++) {
      const delta = targetCenters[k] + shift - groups[k].center;
      for (const inst of groups[k].insts) out.set(inst.key, delta);
    }
    return out;
  }

  /** Placement- and stack-order-aware auto explode: peels outer/stacked parts away from the core anchor without collisions. */
  private computeAutoExplode() {
    const entries = new Map<string, { delta: THREE.Vector3; round: number }>();
    const trails: { origin: THREE.Vector3; delta: THREE.Vector3; round: number }[] = [];
    const raw = this.explodeUnits();
    if (raw.length < 2) return { entries, trails, maxRound: 0 };

    type Dir = { axis: ExplodeAxis; sign: 1 | -1; key: string };
    const DIRS: Dir[] = [
      { axis: "x", sign: 1, key: "+x" },
      { axis: "x", sign: -1, key: "-x" },
      { axis: "y", sign: 1, key: "+y" },
      { axis: "y", sign: -1, key: "-y" },
      { axis: "z", sign: 1, key: "+z" },
      { axis: "z", sign: -1, key: "-z" },
    ];
    const AXES: ExplodeAxis[] = ["x", "y", "z"];
    const PERP: Record<ExplodeAxis, [ExplodeAxis, ExplodeAxis]> = {
      x: ["y", "z"],
      y: ["x", "z"],
      z: ["x", "y"],
    };

    const bounds = new THREE.Box3();
    const units = raw.map((g) => {
      bounds.union(g.box);
      const sz = g.box.getSize(new THREE.Vector3());
      const center = g.box.getCenter(new THREE.Vector3());
      return {
        ...g,
        min: g.box.min,
        max: g.box.max,
        size: sz,
        center,
        vol: Math.max(sz.x * sz.y * sz.z, 1e-6),
        area: { x: sz.y * sz.z, y: sz.x * sz.z, z: sz.x * sz.y } as Record<ExplodeAxis, number>,
      };
    });
    const asmSize = bounds.getSize(new THREE.Vector3());
    const asmCenter = bounds.getCenter(new THREE.Vector3());
    const asmDiag = Math.max(asmSize.length(), 1);
    const eps = asmDiag * 1e-4;

    const perpOverlap = (aMin: THREE.Vector3, aMax: THREE.Vector3, aSize: THREE.Vector3, bMin: THREE.Vector3, bMax: THREE.Vector3, bSize: THREE.Vector3, ax: ExplodeAxis) => {
      const [p, q] = PERP[ax];
      const ovP = Math.min(aMax[p], bMax[p]) - Math.max(aMin[p], bMin[p]);
      const ovQ = Math.min(aMax[q], bMax[q]) - Math.max(aMin[q], bMin[q]);
      const minP = Math.max(Math.min(aSize[p], bSize[p]), eps);
      const minQ = Math.max(Math.min(aSize[q], bSize[q]), eps);
      if (ovP > Math.min(eps, minP * 0.05) && ovQ > Math.min(eps, minQ * 0.05) && ovP / minP > 0.02 && ovQ / minQ > 0.02) {
        return ovP * ovQ;
      }
      return 0;
    };

    const n = units.length;
    const encloses = (bi: number, ai: number) => {
      const B = units[bi];
      const A = units[ai];
      if (B.vol <= A.vol * 1.15) return false;
      return (
        B.min.x <= A.min.x + eps && B.max.x >= A.max.x - eps &&
        B.min.y <= A.min.y + eps && B.max.y >= A.max.y - eps &&
        B.min.z <= A.min.z + eps && B.max.z >= A.max.z - eps
      );
    };

    const blocks = (bi: number, ai: number, ax: ExplodeAxis, s: 1 | -1) => {
      if (bi === ai || encloses(bi, ai)) return false;
      const B = units[bi];
      const A = units[ai];
      if (perpOverlap(A.min, A.max, A.size, B.min, B.max, B.size, ax) <= 0) return false;
      const aMin = s > 0 ? A.min[ax] : -A.max[ax];
      const aMax = s > 0 ? A.max[ax] : -A.min[ax];
      const aMid = s * A.center[ax];
      const bMin = s > 0 ? B.min[ax] : -B.max[ax];
      const bMax = s > 0 ? B.max[ax] : -B.min[ax];
      const bMid = s * B.center[ax];
      const tol = Math.min(A.size[ax], B.size[ax]) * 0.02 + eps;
      return bMax > aMin + eps && (bMax > aMax + tol || (bMin > aMin + tol && bMid > aMid + tol));
    };

    const contactScore = (ui: number, ax: ExplodeAxis, rem: Set<number>) => {
      const u = units[ui];
      const maxArea = Math.max(u.area.x, u.area.y, u.area.z, eps);
      const faceFactor = Math.sqrt(Math.max(u.area[ax], eps) / maxArea);
      let total = 0;
      for (const vi of rem) {
        if (vi === ui || encloses(vi, ui) || encloses(ui, vi)) continue;
        const v = units[vi];
        const ov = perpOverlap(u.min, u.max, u.size, v.min, v.max, v.size, ax);
        if (ov <= 0) continue;
        if (!blocks(vi, ui, ax, 1) && !blocks(vi, ui, ax, -1)) continue;
        const gap = Math.max(0, Math.max(u.min[ax] - v.max[ax], v.min[ax] - u.max[ax]));
        total += (ov / Math.max(u.area[ax], eps)) * faceFactor / (1 + gap / Math.max(asmDiag * 0.08, eps));
      }
      return total;
    };

    // 1. Select stationary anchor (largest central enclosing/connected core).
    let maxVol = 0;
    for (const u of units) if (u.vol > maxVol) maxVol = u.vol;
    let anchor = 0;
    let bestAnchorScore = -Infinity;
    for (let i = 0; i < n; i++) {
      const u = units[i];
      const volScore = u.vol / Math.max(maxVol, 1e-9);
      const centScore = Math.max(0, 1 - u.center.distanceTo(asmCenter) / (asmDiag * 0.5));
      let encCnt = 0;
      let nbrCnt = 0;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        if (encloses(i, j)) encCnt++;
        const v = units[j];
        if (AXES.some((ax) => perpOverlap(u.min, u.max, u.size, v.min, v.max, v.size, ax) > 0)) nbrCnt++;
      }
      const sc = 0.40 * volScore + 0.25 * centScore + 0.20 * (nbrCnt / (n - 1)) + 0.15 * (encCnt / (n - 1));
      if (sc > bestAnchorScore) {
        bestAnchorScore = sc;
        anchor = i;
      }
    }

    // 2. Iteratively peel unblocked outer/stacked layers away from the anchor.
    const allIdx = new Set<number>();
    for (let i = 0; i < n; i++) allIdx.add(i);
    const initMating = units.map((_, i) => ({
      x: contactScore(i, "x", allIdx),
      y: contactScore(i, "y", allIdx),
      z: contactScore(i, "z", allIdx),
    }));

    const rem = new Set<number>(allIdx);
    const peeled: { idx: number; dir: Dir; round: number }[] = [];
    const unblockedHint = new Map<number, Dir>();
    const shellExitHint = new Map<number, Dir>();
    let round = 0;

    while (rem.size > 1) {
      const rBox = new THREE.Box3();
      for (const i of rem) rBox.union(units[i].box);
      const rCent = rBox.getCenter(new THREE.Vector3());
      const rSize = rBox.getSize(new THREE.Vector3());

      const cands: { idx: number; dir: Dir; score: number }[] = [];
      const deferred: { idx: number; dir: Dir; score: number }[] = [];

      for (const i of rem) {
        if (i === anchor) continue;
        const u = units[i];
        const eff: Record<ExplodeAxis, number> = {
          x: contactScore(i, "x", rem) + 0.35 * initMating[i].x,
          y: contactScore(i, "y", rem) + 0.35 * initMating[i].y,
          z: contactScore(i, "z", rem) + 0.35 * initMating[i].z,
        };
        const maxEff = Math.max(eff.x, eff.y, eff.z);
        const encShells: number[] = [];
        for (const j of rem) if (j !== i && encloses(j, i)) encShells.push(j);

        let freeDirs: Dir[] = [];
        for (const d of DIRS) {
          let blocked = false;
          for (const j of rem) {
            if (j !== i && blocks(j, i, d.axis, d.sign)) {
              blocked = true;
              break;
            }
          }
          if (blocked) continue;
          if (maxEff > 0.25 && eff[d.axis] < maxEff * 0.35 && unblockedHint.get(i)?.key !== d.key) continue;
          freeDirs.push(d);
        }
        if (freeDirs.length === 0) continue;

        const shellPrefs = encShells.map((sh) => shellExitHint.get(sh)).filter(Boolean) as Dir[];
        let matchesShell = true;
        if (shellPrefs.length > 0) {
          const prefKeys = new Set(shellPrefs.map((d) => d.key));
          const aligned = freeDirs.filter((d) => prefKeys.has(d.key));
          if (aligned.length > 0) freeDirs = aligned;
          else matchesShell = false;
        }

        const maxDim = Math.max(u.size.x, u.size.y, u.size.z, eps);
        let bestD = freeDirs[0];
        let bestS = -Infinity;
        for (const d of freeDirs) {
          const ax = d.axis;
          const s = d.sign;
          let maxOppOv = 0;
          let hasOpp = false;
          for (const j of rem) {
            if (j === i) continue;
            if (blocks(j, i, ax, (s > 0 ? -1 : 1) as 1 | -1)) {
              hasOpp = true;
              const ov = perpOverlap(u.min, u.max, u.size, units[j].min, units[j].max, units[j].size, ax) / Math.max(u.area[ax], eps);
              if (ov > maxOppOv) maxOppOv = ov;
            }
          }
          let sc = hasOpp ? 3.0 + 2.0 * maxOppOv : 0;
          sc += 2.5 * eff[ax];
          if (unblockedHint.get(i)?.key === d.key) sc += 5.0;
          for (const sh of encShells) {
            if (shellExitHint.get(sh)?.key === d.key) {
              sc += 4.0;
            } else {
              const b = units[sh];
              const ex = s > 0 ? b.max[ax] - u.max[ax] : u.min[ax] - b.min[ax];
              sc += Math.max(0, 2.0 * (1 - ex / Math.max(b.size[ax], eps)));
            }
          }
          sc += 0.6 * (1 - u.size[ax] / maxDim);
          const outward = Math.max(-1, Math.min(1, ((u.center[ax] - rCent[ax]) * s) / Math.max(rSize[ax] * 0.5, eps)));
          sc += 1.0 * outward;
          if (sc > bestS) {
            bestS = sc;
            bestD = d;
          }
        }
        (matchesShell ? cands : deferred).push({ idx: i, dir: bestD, score: bestS });
      }

      let chosen = cands.length > 0 ? cands : deferred;
      if (chosen.length === 0) {
        // Fallback for interlocked cycles: peel the part with fewest blockers & shortest exit path.
        let bestIdx = -1;
        let bestD = DIRS[4];
        let bestBlockers = Infinity;
        let bestExit = Infinity;
        for (const i of rem) {
          if (i === anchor) continue;
          const u = units[i];
          for (const d of DIRS) {
            let cnt = 0;
            let exit = 0;
            for (const j of rem) {
              if (j === i || !blocks(j, i, d.axis, d.sign)) continue;
              cnt++;
              const b = units[j];
              const ex = d.sign > 0 ? b.max[d.axis] - u.min[d.axis] : u.max[d.axis] - b.min[d.axis];
              if (ex > exit) exit = ex;
            }
            if (cnt < bestBlockers || (cnt === bestBlockers && exit < bestExit)) {
              bestBlockers = cnt;
              bestExit = exit;
              bestIdx = i;
              bestD = d;
            }
          }
        }
        if (bestIdx < 0) break;
        chosen = [{ idx: bestIdx, dir: bestD, score: 0 }];
      }

      const peelSet = new Set(chosen.map((c) => c.idx));
      for (const c of chosen) {
        const u = units[c.idx];
        const ax = c.dir.axis;
        for (const j of rem) {
          if (!peelSet.has(j) && j !== anchor && blocks(c.idx, j, ax, c.dir.sign)) {
            const v = units[j];
            const gap = Math.max(0, Math.max(u.min[ax] - v.max[ax], v.min[ax] - u.max[ax]));
            const ovRatio = perpOverlap(v.min, v.max, v.size, u.min, u.max, u.size, ax) / Math.max(v.area[ax], eps);
            if (gap <= asmDiag * 0.06 && ovRatio >= 0.35) unblockedHint.set(j, c.dir);
          }
          if (encloses(j, c.idx) && !shellExitHint.has(j)) shellExitHint.set(j, c.dir);
        }
      }
      for (const c of chosen) {
        peeled.push({ idx: c.idx, dir: c.dir, round });
        rem.delete(c.idx);
      }
      round++;
    }

    // 3. Replay from anchor outward in assembly order to guarantee zero overlap while keeping co-planar layers aligned.
    const maxRound = Math.max(0, round - 1);
    const placed: { min: THREE.Vector3; max: THREE.Vector3; size: THREE.Vector3 }[] = [
      { min: units[anchor].min.clone(), max: units[anchor].max.clone(), size: units[anchor].size.clone() },
    ];
    for (const inst of units[anchor].insts) {
      entries.set(inst.key, { delta: new THREE.Vector3(0, 0, 0), round: maxRound });
    }
    const minGap = Math.max(asmDiag * 0.025, Math.min(asmDiag * 0.05, (asmDiag * 0.65) / Math.max(n, 4)));

    for (let k = peeled.length - 1; k >= 0; k--) {
      const { idx, dir, round: r } = peeled[k];
      const u = units[idx];
      const ax = dir.axis;
      const s = dir.sign;
      const gap = Math.max(minGap, Math.min(u.size[ax] * 0.45, asmDiag * 0.10));
      let dist = 0;
      for (const p of placed) {
        if (perpOverlap(u.min, u.max, u.size, p.min, p.max, p.size, ax) > 0) {
          const need = s > 0 ? p.max[ax] + gap - u.min[ax] : u.max[ax] - (p.min[ax] - gap);
          if (need > dist) dist = need;
        }
      }
      if (dist < gap) dist = gap;
      const delta = new THREE.Vector3(
        ax === "x" ? s * dist : 0,
        ax === "y" ? s * dist : 0,
        ax === "z" ? s * dist : 0,
      );
      placed.push({
        min: u.min.clone().add(delta),
        max: u.max.clone().add(delta),
        size: u.size.clone(),
      });
      for (const inst of u.insts) entries.set(inst.key, { delta, round: r });
      if (delta.lengthSq() > eps * eps) {
        trails.push({ origin: u.center.clone(), delta, round: r });
      }
    }
    return { entries, trails, maxRound };
  }

  setExplode(f: number, mode: ExplodeMode = this.explodeMode, data: ExplodePlacementsData | null = null, useSaved = false) {
    this.explode = f;
    this.explodeMode = mode;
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
    } else if (!this.explodeUseSaved && this.explode > 0 && this.explodeMode === "auto") {
      const { entries, trails, maxRound } = this.autoExplode;
      const stageScale = (r: number) => {
        if (maxRound <= 0) return this.explode;
        const start = 0.35 * (r / maxRound);
        const u = Math.max(0, Math.min(1, (this.explode - start) / 0.65));
        return u * u * (3 - 2 * u);
      };
      const t = new THREE.Matrix4();
      for (const i of this.insts) {
        const e = entries.get(i.key);
        if (e) {
          const sc = stageScale(e.round);
          i.group.matrix.copy(t.makeTranslation(e.delta.x * sc, e.delta.y * sc, e.delta.z * sc).multiply(i.base));
        } else {
          i.group.matrix.copy(i.base);
        }
        i.group.updateMatrixWorld(true);
      }
      if (trails.length > 0) {
        const pts: number[] = [];
        for (const tr of trails) {
          const sc = stageScale(tr.round);
          if (sc <= 0.01) continue;
          pts.push(
            tr.origin.x, tr.origin.y, tr.origin.z,
            tr.origin.x + tr.delta.x * sc, tr.origin.y + tr.delta.y * sc, tr.origin.z + tr.delta.z * sc,
          );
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
              opacity: 0.65,
            }),
          );
          l.computeLineDistances();
          l.renderOrder = 15;
          this.explodeTrailGroup.add(l);
        }
      }
    } else if (!this.explodeUseSaved && this.explode > 0) {
      const ax = this.explodeMode as ExplodeAxis;
      const deltas = this.axisDeltas[ax];
      const t = new THREE.Matrix4();
      for (const i of this.insts) {
        const d = (deltas.get(i.key) ?? 0) * this.explode;
        const dx = ax === "x" ? d : 0;
        const dy = ax === "y" ? d : 0;
        const dz = ax === "z" ? d : 0;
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

  private boundsRangeAlong(n: THREE.Vector3): [number, number] {
    const b = this.currentBounds;
    let minP = Infinity;
    let maxP = -Infinity;
    for (const x of [b.min.x, b.max.x]) {
      for (const y of [b.min.y, b.max.y]) {
        for (const z of [b.min.z, b.max.z]) {
          const p = x * n.x + y * n.y + z * n.z;
          if (p < minP) minP = p;
          if (p > maxP) maxP = p;
        }
      }
    }
    if (!isFinite(minP) || !isFinite(maxP)) return [-50, 50];
    return [minP, maxP];
  }

  /** World-space origin, normal, and normalized slider position t for a selected planar face. */
  facePlane(p: Pick): { origin: [number, number, number]; normal: [number, number, number]; t: number } | null {
    if (p.kind !== "face" || p.info?.type !== "plane") return null;
    if (!Array.isArray(p.info.origin) || !Array.isArray(p.info.normal)) return null;
    const inst = this.insts.find((i) => i.key === p.instKey);
    const o = new THREE.Vector3().fromArray(p.info.origin);
    const n = new THREE.Vector3().fromArray(p.info.normal);
    if (inst) {
      o.applyMatrix4(inst.group.matrix);
      n.transformDirection(inst.group.matrix);
    }
    if (n.lengthSq() < 1e-10) return null;
    n.normalize();
    const [minP, maxP] = this.boundsRangeAlong(n);
    const span = Math.max(maxP - minP, 1e-6);
    const t = Math.max(0, Math.min(1, (o.dot(n) - minP) / span));
    return {
      origin: o.toArray() as [number, number, number],
      normal: n.toArray() as [number, number, number],
      t,
    };
  }

  sectionPlane(): { origin: number[]; normal: number[] } {
    const custom = this.section.custom;
    if (custom) {
      const n = new THREE.Vector3().fromArray(custom.normal).normalize();
      const [minP, maxP] = this.boundsRangeAlong(n);
      const pos = minP + (maxP - minP) * this.section.t;
      const base = new THREE.Vector3().fromArray(custom.origin);
      const o = base.addScaledVector(n, pos - base.dot(n));
      return { origin: o.toArray(), normal: n.toArray() };
    }
    const n = new THREE.Vector3(this.section.axis === "x" ? 1 : 0, this.section.axis === "y" ? 1 : 0, this.section.axis === "z" ? 1 : 0);
    const a = this.section.axis;
    const pos = this.bounds.min[a] + (this.bounds.max[a] - this.bounds.min[a]) * this.section.t;
    const o = this.bounds.getCenter(new THREE.Vector3());
    o[a] = pos;
    return { origin: o.toArray(), normal: n.toArray() };
  }

  sectionPosition(): number {
    const custom = this.section.custom;
    if (custom) {
      const n = new THREE.Vector3().fromArray(custom.normal).normalize();
      const [minP, maxP] = this.boundsRangeAlong(n);
      const pos = minP + (maxP - minP) * this.section.t;
      const base = new THREE.Vector3().fromArray(custom.origin);
      return pos - base.dot(n); // offset in mm from the picked face
    }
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
  private fitBox(box: THREE.Box3, animate = false) {
    const c = box.getCenter(new THREE.Vector3());
    const r = Math.max(0.5, box.getSize(new THREE.Vector3()).length() / 2);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    if (dir.lengthSq() < 1e-6) dir.set(1, -1, 0.8).normalize();
    const fov = (this.persp.fov * Math.PI) / 180;
    const fitH = r / Math.sin(fov / 2);
    const fitW = r / Math.sin(Math.atan(Math.tan(fov / 2) * Math.max(this.aspect, 0.1)));
    const targetDist = Math.max(fitH, fitW) * 1.05;
    const targetOrthoH = Math.max(2 * r, (2 * r) / Math.max(this.aspect, 0.1)) * 1.15;

    if (!animate) {
      cancelAnimationFrame(this.anim);
      this.controls.target.copy(c);
      if (this.isOrtho) {
        this.orthoBaseH = targetOrthoH;
        this.orthoCam.zoom = 1;
        this.updateOrthoFrustum();
        this.orthoCam.position.copy(c).add(dir.multiplyScalar(Math.max(targetDist, r * 4)));
      } else {
        this.persp.position.copy(c).add(dir.multiplyScalar(targetDist));
      }
      this.controls.update();
      this.invalidate();
      this.onCamera?.();
      return;
    }

    const t0 = this.controls.target.clone();
    const d0 = this.camera.position.distanceTo(t0);
    const h0 = this.orthoBaseH / Math.max(this.orthoCam.zoom, 1e-6);
    const start = performance.now();
    cancelAnimationFrame(this.anim);
    const step = () => {
      const k = Math.min(1, (performance.now() - start) / 260);
      const e = k * k * (3 - 2 * k);
      this.controls.target.lerpVectors(t0, c, e);
      if (this.isOrtho) {
        this.orthoBaseH = h0 + (targetOrthoH - h0) * e;
        this.orthoCam.zoom = 1;
        this.updateOrthoFrustum();
        const dist = d0 + (Math.max(targetDist, r * 4) - d0) * e;
        this.orthoCam.position.copy(this.controls.target).add(dir.clone().multiplyScalar(dist));
      } else {
        this.persp.position.copy(this.controls.target).add(dir.clone().multiplyScalar(d0 + (targetDist - d0) * e));
      }
      this.controls.update();
      this.invalidate();
      this.onCamera?.();
      if (k < 1) this.anim = requestAnimationFrame(step);
    };
    step();
  }

  fit() {
    this.fitBox(this.currentBounds, false);
  }

  /** extra objects drawn in world coordinates (split/tool lines, tool blocks) */
  addOverlay(o: THREE.Object3D) {
    this.overlay.add(o);
    this.invalidate();
  }
  removeOverlay(o: THREE.Object3D) {
    this.overlay.remove(o);
    this.invalidate();
  }
  instanceBox(key: string): THREE.Box3 | null {
    const i = this.insts.find((x) => x.key === key);
    const bb = i?.mesh.geometry.boundingBox;
    return i && bb ? bb.clone().applyMatrix4(i.group.matrix) : null;
  }
  /** the mesh of one placed body and its matrix in the design as modelled (not exploded) */
  instanceMesh(key: string): { body: BodyMesh; matrix: number[] } | null {
    const i = this.insts.find((x) => x.key === key);
    return i ? { body: i.body, matrix: i.base.toArray() } : null;
  }
  /** the section plane, for overlays that must be cut with the part (the plane object follows the section) */
  clipPlanes(): THREE.Plane[] {
    return [this.plane];
  }
  /** direction from the part towards the camera */
  eyeDir(): number[] {
    return this.camera.position.clone().sub(this.controls.target).normalize().toArray();
  }
  /** the camera as it is now, to come back to later (in-app tool view tabs) */
  viewSnapshot() {
    return { p: this.camera.position.clone(), t: this.controls.target.clone(), u: this.camera.up.clone(), ortho: this.isOrtho, h: this.orthoBaseH, z: this.orthoCam.zoom };
  }
  restoreView(v: ReturnType<Scene3D["viewSnapshot"]>) {
    cancelAnimationFrame(this.anim);
    if (v.ortho !== this.isOrtho) return this.fit();
    this.controls.target.copy(v.t);
    this.camera.position.copy(v.p);
    this.camera.up.copy(v.u);
    if (this.isOrtho) {
      this.orthoBaseH = v.h;
      this.orthoCam.zoom = v.z;
      this.updateOrthoFrustum();
    }
    this.controls.update();
    this.invalidate();
    this.onCamera?.();
  }
  /** world point -> pixel position in the view; null when behind the camera */
  toScreen(world: number[]): { x: number; y: number } | null {
    const v = new THREE.Vector3().fromArray(world).project(this.camera);
    if (v.z > 1 || v.z < -1) return null;
    return { x: ((v.x + 1) / 2) * this.el.clientWidth, y: ((1 - v.y) / 2) * this.el.clientHeight };
  }
  /** a point in an instance's own frame <-> world (pins follow explode and moved parts) */
  instToLocal(key: string, world: number[]): number[] | null {
    const i = this.insts.find((x) => x.key === key);
    return i ? new THREE.Vector3().fromArray(world).applyMatrix4(i.group.matrix.clone().invert()).toArray() : null;
  }
  instToWorld(key: string, local: number[]): number[] | null {
    const i = this.insts.find((x) => x.key === key);
    return i ? new THREE.Vector3().fromArray(local).applyMatrix4(i.group.matrix).toArray() : null;
  }
  /** a point of the design as modelled -> where it is drawn now (its part may be exploded away) */
  designToWorld(key: string, at: number[]): number[] | null {
    const i = this.insts.find((x) => x.key === key);
    return i ? new THREE.Vector3().fromArray(at).applyMatrix4(i.base.clone().invert()).applyMatrix4(i.group.matrix).toArray() : null;
  }
  /** turns no camera, only slides the view so that this point is in the middle */
  centerOn(world: number[]) {
    const d = new THREE.Vector3().fromArray(world).sub(this.controls.target);
    this.controls.target.add(d);
    this.camera.position.add(d);
    this.controls.update();
    this.invalidate();
    this.onCamera?.();
  }
  instVisible(key: string) {
    return !!this.insts.find((x) => x.key === key)?.group.visible;
  }
  /** true when something in the model sits in front of this world point (a pin behind the part) */
  occluded(world: number[]): boolean {
    const p = new THREE.Vector3().fromArray(world);
    const ndc = p.clone().project(this.camera);
    this.ray.setFromCamera(new THREE.Vector2(ndc.x, ndc.y), this.camera);
    const d = this.ray.ray.origin.distanceTo(p);
    const vis = this.insts.filter((i) => i.group.visible).map((i) => i.mesh);
    const h = this.ray.intersectObjects(vis, false)[0];
    return !!h && h.distance < d - this.worldPerPixel(p) * 6;
  }
  /** the view as a PNG data URL, at most maxW pixels wide */
  snapshotPNG(maxW = 1600): string {
    this.render();
    const src = this.renderer.domElement;
    const k = Math.min(1, maxW / src.width);
    const c = document.createElement("canvas");
    c.width = Math.round(src.width * k);
    c.height = Math.round(src.height * k);
    c.getContext("2d")!.drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL("image/png");
  }
  instanceKeys(): string[] {
    return this.insts.map((i) => i.key);
  }
  viewSize(): [number, number] {
    return [this.el.clientWidth, this.el.clientHeight];
  }
  fitWorldBox(box: THREE.Box3) {
    this.fitBox(box, true);
  }
  /** world-space box of the visible instances whose body name is `name` (nearest to `near` when given) */
  instanceOf(name: string, near?: number[]): { key: string; box: THREE.Box3 } | null {
    let best: { key: string; box: THREE.Box3 } | null = null;
    let bd = Infinity;
    for (const i of this.insts) {
      if (i.body.name !== name) continue;
      const bb = i.mesh.geometry.boundingBox;
      if (!bb) continue;
      const box = bb.clone().applyMatrix4(i.group.matrix);
      const c = box.getCenter(new THREE.Vector3());
      const d = near ? c.distanceTo(new THREE.Vector3(near[0], near[1], near[2])) : 0;
      if (d < bd) {
        bd = d;
        best = { key: i.key, box };
      }
    }
    return best;
  }

  fitSelection(keys: string[]) {
    if (keys.length === 0) return;
    const set = new Set(keys);
    const box = new THREE.Box3();
    for (const i of this.insts) {
      if (!set.has(i.key) || !i.group.visible) continue;
      const bb = i.mesh.geometry.boundingBox;
      if (bb) box.union(bb.clone().applyMatrix4(i.group.matrix));
    }
    if (!box.isEmpty()) this.fitBox(box, true);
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

  /** Turn the camera to look at the model (or at a box in it) from this direction (a short glide), fitted in view. */
  lookFrom(dir: number[], box?: THREE.Box3) {
    const d = new THREE.Vector3().fromArray(dir).normalize();
    if (Math.abs(d.z) > 0.9999) d.set(0, -0.0001, Math.sign(d.z)).normalize(); // straight down or up: keep +Y (or -Y) at the top
    const b = box ?? this.currentBounds;
    const c = b.getCenter(new THREE.Vector3());
    const r = Math.max(1, b.getSize(new THREE.Vector3()).length() / 2);
    const fov = (this.persp.fov * Math.PI) / 180;
    const dist = Math.max(r / Math.sin(fov / 2), r / Math.sin(Math.atan(Math.tan(fov / 2) * Math.max(this.aspect, 0.1)))) * 1.05;
    const targetOrthoH = Math.max(2 * r, (2 * r) / Math.max(this.aspect, 0.1)) * 1.15;
    const t0 = this.controls.target.clone();
    const o0 = this.camera.position.clone().sub(t0);
    const d0 = o0.length();
    const n0 = o0.clone().normalize();
    const h0 = this.orthoBaseH / Math.max(this.orthoCam.zoom, 1e-6);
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
      if (this.isOrtho) {
        this.orthoBaseH = h0 + (targetOrthoH - h0) * e;
        this.orthoCam.zoom = 1;
        this.updateOrthoFrustum();
      }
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
    const height = this.isOrtho
      ? this.orthoBaseH / Math.max(this.orthoCam.zoom, 1e-6)
      : 2 * eye.distanceTo(target) * Math.tan((this.persp.fov * Math.PI) / 360);
    return { eye: eye.toArray(), target: target.toArray(), up: up.toArray(), height, aspect: this.aspect };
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
    if (this.isOrtho) {
      return this.orthoBaseH / Math.max(this.orthoCam.zoom, 1e-6) / Math.max(1, this.el.clientHeight);
    }
    const d = this.camera.position.distanceTo(at);
    return (2 * d * Math.tan((this.persp.fov * Math.PI) / 360)) / Math.max(1, this.el.clientHeight);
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
    const surf = hits.find((h) => !this.transparent.has((h.object.userData.inst as Inst).key)) ?? hits[0];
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
      const tmp = new THREE.Vector3();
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
            const rayDepth = tmp.copy(w).sub(this.ray.ray.origin).dot(this.ray.ray.direction);
            if (surf && rayDepth > surf.distance + this.worldPerPixel(surf.point) * 12) continue;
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
    if (this.onSketch && e.button === 0 && e.isPrimary && this.sketchSend("down", e)) {
      this.sketchHold = true;
      this.controls.enabled = false;
    }
  };

  /** hands the pointer to the sketch; dragging the view then moves it sideways, so that it stays square to the sketch */
  startSketchInput(f: ((e: SketchPointer) => boolean) | null) {
    this.onSketch = f;
    this.setHover(null);
    this.sketchHold = false;
    this.controls.enabled = true;
    this.controls.mouseButtons = { LEFT: f ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: f ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN };
    this.controls.touches = { ONE: f ? THREE.TOUCH.PAN : THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    this.renderer.domElement.style.cursor = f ? "crosshair" : "";
  }
  private sketchSend(k: SketchPointer["k"], e: PointerEvent): boolean {
    const f = this.sketchFrame;
    if (!f || !this.onSketch) return false;
    this.ray.setFromCamera(this.ndc(e), this.camera);
    const hit = this.ray.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(f.x.clone().cross(f.y).normalize(), f.o), new THREE.Vector3());
    if (!hit) return false;
    const rel = hit.clone().sub(f.o);
    return this.onSketch({ k, uv: [rel.dot(f.x), rel.dot(f.y)], mm: this.worldPerPixel(hit), touch: e.pointerType === "touch" });
  }

  private onUp = (e: PointerEvent) => {
    const d = this.down;
    this.down = null;
    if (this.sketchHold) {
      this.sketchHold = false;
      this.controls.enabled = true;
      this.sketchSend("up", e);
      return;
    }
    if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6 || performance.now() - d.t > 700) return;
    if (e.button !== 0) return;
    if (this.onSketch) return void this.sketchSend("click", e);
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
    if (this.pickOverride) {
      const was = this.mode;
      if (was === "body") this.mode = "face";
      const p = this.pickAt(e, e.pointerType === "touch");
      this.mode = was;
      return this.pickOverride(p);
    }
    this.onPick(this.pickAt(e, e.pointerType === "touch"), e.shiftKey || e.metaKey || e.ctrlKey);
  };

  private onMove = (e: PointerEvent) => {
    if (this.sketchHold) return void this.sketchSend("drag", e);
    if (e.pointerType === "touch" || this.down || e.buttons) return;
    if (this.onSketch) return void this.sketchSend("move", e);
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
    if (this.sketchLabel) (this.labelAt = null), (this.label.style.display = "none"), (this.sketchLabel = false);
    if (s) {
      const o = new THREE.Vector3().fromArray(s.origin);
      const x = new THREE.Vector3().fromArray(s.x).normalize();
      const y = new THREE.Vector3().fromArray(s.y).normalize();
      this.sketchFrame = { o, x, y };
      const at = (u: number, v: number) => o.clone().addScaledVector(x, u).addScaledVector(y, v).toArray();
      for (const m of s.more ?? []) {
        const buf = (l: number[][]) => {
          const g = new THREE.BufferGeometry();
          g.userData.own = true;
          return g.setAttribute("position", new THREE.Float32BufferAttribute(l.flatMap((q) => at(q[0], q[1])), 3));
        };
        const wide = new LineSegmentsGeometry();
        wide.userData.own = true;
        const l = new LineSegments2(wide, new LineMaterial({ color: m.color, linewidth: 2.5, depthTest: false }));
        l.visible = m.segments.length > 0;
        if (l.visible) wide.setPositions(m.segments.flatMap((q) => [...at(q[0], q[1]), ...at(q[2], q[3])]));
        const p = new THREE.Points(buf(m.points), new THREE.PointsMaterial({ color: m.color, size: m.size ?? 6, sizeAttenuation: false, depthTest: false }));
        l.renderOrder = 52;
        p.renderOrder = 53;
        this.sketchGroup.add(l, p);
      }
      if (s.label !== undefined) {
        this.labelAt = s.label ? new THREE.Vector3(...at(s.label.uv[0], s.label.uv[1])) : null;
        this.label.textContent = s.label?.text ?? "";
        if (!s.label) this.label.style.display = "none";
        this.sketchLabel = true;
      }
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
