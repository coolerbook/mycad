import { useEffect, useRef } from "react";
import type { Scene3D } from "./scene";
import { Icon } from "./icons";

// A cube that turns with the model. Tap a face, an edge or a corner to look from there; drag it to orbit.
type V = [number, number, number];
const FACES: { name: string; n: V; u: V; w: V }[] = [
  { name: "Front", n: [0, -1, 0], u: [1, 0, 0], w: [0, 0, 1] },
  { name: "Back", n: [0, 1, 0], u: [-1, 0, 0], w: [0, 0, 1] },
  { name: "Right", n: [1, 0, 0], u: [0, 1, 0], w: [0, 0, 1] },
  { name: "Left", n: [-1, 0, 0], u: [0, -1, 0], w: [0, 0, 1] },
  { name: "Top", n: [0, 0, 1], u: [1, 0, 0], w: [0, 1, 0] },
  { name: "Bottom", n: [0, 0, -1], u: [1, 0, 0], w: [0, -1, 0] },
];
const HALF = 30; // half the cube's side, px

export function ViewCube({ scene }: { scene: () => Scene3D | null }) {
  const box = useRef<HTMLDivElement>(null);
  const faces = useRef<(HTMLDivElement | null)[]>([]);
  useEffect(() => {
    let alive = true;
    const place = () => {
      const sc = scene();
      if (!sc || !alive) return;
      const r = sc.viewRotation();
      // camera space (x right, y up, z to the viewer) -> CSS (y down)
      const cam = (v: V): V => [r[0] * v[0] + r[1] * v[1] + r[2] * v[2], -(r[3] * v[0] + r[4] * v[1] + r[5] * v[2]), r[6] * v[0] + r[7] * v[1] + r[8] * v[2]];
      FACES.forEach((f, i) => {
        const el = faces.current[i];
        if (!el) return;
        const x = cam(f.u);
        const y = cam([-f.w[0], -f.w[1], -f.w[2]]);
        const z = cam(f.n);
        el.style.transform = `matrix3d(${x[0]},${x[1]},${x[2]},0,${y[0]},${y[1]},${y[2]},0,${z[0]},${z[1]},${z[2]},0,${z[0] * HALF},${z[1] * HALF},${z[2] * HALF},1)`;
        el.style.zIndex = String(Math.round(z[2] * 10) + 10);
        el.classList.toggle("back", z[2] < -0.02);
      });
    };
    // The scene is created just after this component mounts: hook in when it exists.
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

  const drag = useRef<{ x: number; y: number; moved: boolean; dir: string | null } | null>(null);
  const down = (e: React.PointerEvent) => {
    const cell = (e.target as HTMLElement).closest("[data-dir]") as HTMLElement | null;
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
      <div className="vc-box" ref={box} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => (drag.current = null)}>
        {FACES.map((f, i) => (
          <div key={f.name} className="vc-face" ref={(el) => void (faces.current[i] = el)}>
            {[0, 1, 2].map((row) =>
              [0, 1, 2].map((col) => {
                const d = [0, 1, 2].map((k) => f.n[k] + (col - 1) * f.u[k] + (1 - row) * f.w[k]);
                const kind = row === 1 && col === 1 ? "mid" : row === 1 || col === 1 ? "edge" : "corner";
                return (
                  <i key={row + "" + col} className={"vc-" + kind} data-dir={d.join(",")} title={kind === "mid" ? f.name + " view" : ""}>
                    {kind === "mid" ? f.name : ""}
                  </i>
                );
              }),
            )}
          </div>
        ))}
      </div>
      <button className="vc-home ghost" title="Home view" onClick={() => scene()?.view("iso")}>
        <Icon n="home" size={15} />
      </button>
      <button className="vc-fit ghost" title="Fit the model in view" onClick={() => scene()?.fit()}>
        <Icon n="fit" size={15} />
      </button>
    </div>
  );
}
