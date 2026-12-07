import { useEffect, useRef, useState } from "react";
import type { Scene3D } from "./scene";
import { useStore } from "./store";
import { Icon } from "./icons";

// A 26-facet chamfered ViewCube (6 cardinal faces, 12 beveled 45° edge facets, 8 isometric vertex facets).
// Tap any face, edge, or vertex facet to glide to that view; drag anywhere on the cube to orbit.
type V = [number, number, number];
type FacetKind = "face" | "edge" | "corner";

interface Facet {
  id: string;
  label: string;
  kind: FacetKind;
  dir: V;
  n: V;
  verts: V[];
  center: V;
  u?: V;
  w?: V;
}

const SIZE = 116;
const CX = SIZE / 2;
const CY = SIZE / 2;
const EYE = 260;
const H = 34; // half outer cube extent
const A = 21.5; // half inner square face extent (chamfer inset = H - A = 12.5)

const norm = (v: V): V => {
  const m = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / m, v[1] / m, v[2] / m];
};
const avg = (vs: V[]): V => {
  const n = vs.length;
  return [
    vs.reduce((s, v) => s + v[0], 0) / n,
    vs.reduce((s, v) => s + v[1], 0) / n,
    vs.reduce((s, v) => s + v[2], 0) / n,
  ];
};

function dirLabel(d: V): string {
  const parts: string[] = [];
  if (d[2] > 0) parts.push("Top");
  else if (d[2] < 0) parts.push("Bottom");
  if (d[1] < 0) parts.push("Front");
  else if (d[1] > 0) parts.push("Back");
  if (d[0] > 0) parts.push("Right");
  else if (d[0] < 0) parts.push("Left");
  return parts.join(" · ");
}

function buildFacets(): Facet[] {
  const out: Facet[] = [];

  // 1. Six cardinal square faces
  const cardinals: { name: string; n: V; u: V; w: V }[] = [
    { name: "Front", n: [0, -1, 0], u: [1, 0, 0], w: [0, 0, 1] },
    { name: "Back", n: [0, 1, 0], u: [-1, 0, 0], w: [0, 0, 1] },
    { name: "Right", n: [1, 0, 0], u: [0, 1, 0], w: [0, 0, 1] },
    { name: "Left", n: [-1, 0, 0], u: [0, -1, 0], w: [0, 0, 1] },
    { name: "Top", n: [0, 0, 1], u: [1, 0, 0], w: [0, 1, 0] },
    { name: "Bottom", n: [0, 0, -1], u: [1, 0, 0], w: [0, -1, 0] },
  ];
  for (const f of cardinals) {
    const pt = (su: number, sw: number): V => [
      f.n[0] * H + su * A * f.u[0] + sw * A * f.w[0],
      f.n[1] * H + su * A * f.u[1] + sw * A * f.w[1],
      f.n[2] * H + su * A * f.u[2] + sw * A * f.w[2],
    ];
    const verts: V[] = [pt(-1, -1), pt(1, -1), pt(1, 1), pt(-1, 1)];
    out.push({
      id: "f-" + f.name,
      label: f.name,
      kind: "face",
      dir: f.n,
      n: f.n,
      verts,
      center: [f.n[0] * H, f.n[1] * H, f.n[2] * H],
      u: f.u,
      w: f.w,
    });
  }

  // 2. Twelve 45° beveled edge facets (in-between plane views)
  const axisPairs: [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2][] = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 2, 0],
  ];
  for (const [a1, a2, a3] of axisPairs) {
    for (const s1 of [-1, 1]) {
      for (const s2 of [-1, 1]) {
        const mk = (v1: number, v2: number, v3: number): V => {
          const p: V = [0, 0, 0];
          p[a1] = v1;
          p[a2] = v2;
          p[a3] = v3;
          return p;
        };
        const dir = mk(s1, s2, 0);
        const verts: V[] = [
          mk(s1 * H, s2 * A, -A),
          mk(s1 * H, s2 * A, A),
          mk(s1 * A, s2 * H, A),
          mk(s1 * A, s2 * H, -A),
        ];
        out.push({
          id: `e-${dir.join(",")}`,
          label: dirLabel(dir),
          kind: "edge",
          dir,
          n: norm(dir),
          verts,
          center: avg(verts),
        });
      }
    }
  }

  // 3. Eight triangular corner / vertex facets (isometric views)
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const dir: V = [sx, sy, sz];
        const verts: V[] = [
          [sx * H, sy * A, sz * A],
          [sx * A, sy * H, sz * A],
          [sx * A, sy * A, sz * H],
        ];
        out.push({
          id: `c-${dir.join(",")}`,
          label: dirLabel(dir),
          kind: "corner",
          dir,
          n: norm(dir),
          verts,
          center: avg(verts),
        });
      }
    }
  }

  return out;
}

const FACETS = buildFacets();
const LIGHT = norm([-0.28, -0.42, 0.86]);

function facetFill(kind: FacetKind, lit: number, dark: boolean): string {
  // Subtle directional shading so main faces, 45° edge chamfers, and corner triangles read clearly in 3D.
  if (dark) {
    const base = kind === "face" ? 21 : kind === "edge" ? 16 : 13;
    const l = Math.round(base + lit * (kind === "face" ? 11 : 9));
    return `hsl(216 17% ${l}%)`;
  }
  const base = kind === "face" ? 91 : kind === "edge" ? 84 : 78;
  const l = Math.round(base + lit * (kind === "face" ? 9 : 8));
  return `hsl(214 24% ${l}%)`;
}

export function ViewCube({ scene }: { scene: () => Scene3D | null }) {
  const dark = useStore((s) => s.dark);
  const darkRef = useRef(dark);
  darkRef.current = dark;

  const box = useRef<HTMLDivElement>(null);
  const polys = useRef<(SVGPolygonElement | null)[]>([]);
  const labels = useRef<(SVGTextElement | null)[]>([]);
  const placeRef = useRef<() => void>(() => {});
  const [hover, setHover] = useState<{ id: string; label: string } | null>(null);

  useEffect(() => {
    let alive = true;
    const place = () => {
      const sc = scene();
      if (!sc || !alive) return;
      const r = sc.viewRotation();
      const isDark = darkRef.current;

      // World -> camera space (with Y flipped for SVG y-down; Z points toward viewer)
      const cam = (v: V): V => [
        r[0] * v[0] + r[1] * v[1] + r[2] * v[2],
        -(r[3] * v[0] + r[4] * v[1] + r[5] * v[2]),
        r[6] * v[0] + r[7] * v[1] + r[8] * v[2],
      ];
      const proj = (c: V): [number, number] => {
        const s = EYE / (EYE - c[2]);
        return [CX + c[0] * s, CY + c[1] * s];
      };

      FACETS.forEach((f, i) => {
        const poly = polys.current[i];
        if (!poly) return;
        const nc = cam(f.n);
        const cc = cam(f.center);
        // Perspective back-face test for a convex polyhedron: (eye - center) · normal > 0
        const facing = -cc[0] * nc[0] - cc[1] * nc[1] + (EYE - cc[2]) * nc[2];
        if (facing <= 0.5) {
          poly.style.display = "none";
          const txt = labels.current[i];
          if (txt) txt.style.display = "none";
          return;
        }
        const pts = f.verts
          .map((v) => {
            const p = proj(cam(v));
            return `${p[0].toFixed(2)},${p[1].toFixed(2)}`;
          })
          .join(" ");
        const lit = Math.max(0, Math.min(1, nc[0] * LIGHT[0] + nc[1] * LIGHT[1] + nc[2] * LIGHT[2]));
        poly.style.display = "";
        poly.setAttribute("points", pts);
        poly.setAttribute("fill", facetFill(f.kind, lit, isDark));

        const txt = labels.current[i];
        if (txt && f.u && f.w) {
          if (nc[2] < 0.14) {
            txt.style.display = "none";
          } else {
            const p0 = proj(cc);
            const pu = proj(cam([f.center[0] + f.u[0], f.center[1] + f.u[1], f.center[2] + f.u[2]]));
            const pv = proj(cam([f.center[0] - f.w[0], f.center[1] - f.w[1], f.center[2] - f.w[2]]));
            const ux = pu[0] - p0[0];
            const uy = pu[1] - p0[1];
            const vx = pv[0] - p0[0];
            const vy = pv[1] - p0[1];
            txt.style.display = "";
            txt.setAttribute("transform", `matrix(${ux.toFixed(4)} ${uy.toFixed(4)} ${vx.toFixed(4)} ${vy.toFixed(4)} ${p0[0].toFixed(2)} ${p0[1].toFixed(2)})`);
          }
        }
      });
    };

    placeRef.current = place;
    const hook = setInterval(() => {
      const sc = scene();
      if (sc) {
        sc.onCamera = place;
        place();
        clearInterval(hook);
      }
    }, 50);
    return () => {
      alive = false;
      clearInterval(hook);
      const sc = scene();
      if (sc) sc.onCamera = null;
    };
  }, []);

  useEffect(() => {
    placeRef.current();
  }, [dark]);

  const drag = useRef<{ x: number; y: number; moved: boolean; dir: string | null } | null>(null);
  const down = (e: React.PointerEvent) => {
    const cell = (e.target as Element).closest("[data-dir]") as SVGElement | null;
    drag.current = { x: e.clientX, y: e.clientY, moved: false, dir: cell?.dataset.dir ?? null };
    box.current!.setPointerCapture(e.pointerId);
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    setHover(null);
    d.x = e.clientX;
    d.y = e.clientY;
    scene()?.orbitBy(dx * 1.6, dy * 1.6);
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved && d.dir) scene()?.lookFrom(d.dir.split(",").map(Number));
  };

  return (
    <div className="viewcube">
      <div
        className="vc-box"
        ref={box}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => (drag.current = null)}
        onPointerLeave={() => setHover(null)}
      >
        <svg className="vc-svg" viewBox={`0 0 ${SIZE} ${SIZE}`} width={SIZE} height={SIZE} aria-label="View orientation cube">
          <g className="vc-polys">
            {FACETS.map((f, i) => (
              <polygon
                key={f.id}
                ref={(el) => void (polys.current[i] = el)}
                className={`vc-poly vc-${f.kind}`}
                data-dir={f.dir.join(",")}
                onPointerEnter={() => !drag.current?.moved && setHover({ id: f.id, label: f.label })}
              >
                <title>{f.label} view</title>
              </polygon>
            ))}
          </g>
          <g className="vc-labels">
            {FACETS.map((f, i) =>
              f.kind === "face" ? (
                <text
                  key={f.id + "-lbl"}
                  ref={(el) => void (labels.current[i] = el)}
                  className={"vc-lbl" + (hover?.id === f.id ? " on" : "")}
                  textAnchor="middle"
                  dominantBaseline="central"
                >
                  {f.label}
                </text>
              ) : null,
            )}
          </g>
        </svg>
      </div>
      {hover && <div className="vc-tip">{hover.label}</div>}
      <button type="button" className="vc-home ghost" title="Home view" onClick={() => scene()?.view("iso")}>
        <Icon n="home" size={15} />
      </button>
      <button type="button" className="vc-fit ghost" title="Fit the model in view" onClick={() => scene()?.fit()}>
        <Icon n="fit" size={15} />
      </button>
    </div>
  );
}
