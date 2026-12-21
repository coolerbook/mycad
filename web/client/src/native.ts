// A wizard sketch kept as a real MitCad sketch in the tooling file (NAME_tooling.mitcad, the only file the viewer may change).
// The sketcher draws and edits it with the same tools; every change is a MitCad sketch command, so the solver, constraints,
// dimensions and linked projections of part edges are MitCad's own. Coordinates: the sketcher's (u, v) on its frame <-> the sketch's own.
import { api } from "./api";
import { circle, line, type P, type Path, type V } from "./sketch";

const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a: V, b: V, s = 1): V => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];

/** what each drawn path is in the MitCad sketch */
export type Ref = { curve: string; pts: (string | null)[]; center?: string; projected: boolean; construction: boolean };
export type View = { paths: Path[]; refs: Ref[]; points: { id: string; at: P }[]; dof: number; error: string | null };

export class Native {
  n = 0; // commands done since it was opened, for Cancel
  private O: V = [0, 0, 0];
  private X: V = [1, 0, 0];
  private Y: V = [0, 1, 0];
  private flip = false; // the sketch's frame is a mirror image of the sketcher's
  private dims: any[] = [];
  private constructor(
    readonly sid: string,
    public uid: string,
    private F: { o: V; x: V; y: V; w: V },
  ) {}

  /** opens the sketch with this uid, or makes a new one square to the sketcher's view */
  static async open(sid: string, uid: string | undefined, F: { o: V; x: V; y: V; w: V }, name: string) {
    const N = new Native(sid, uid ?? "", F);
    if (uid) {
      const q = await api.query(sid, { query: "sketch", uid }).catch(() => null);
      if (!q || q.error === "not found" || !q.frame || Math.abs(dot(q.frame.normal, F.w)) < 0.999) N.uid = "";
    }
    if (!N.uid) {
      const a = F.w.map(Math.abs), plane = a[2] >= a[0] && a[2] >= a[1] ? "xy" : a[1] >= a[0] ? "xz" : "yz";
      const r = await N.run({ cmd: "sketch.create", name, plane });
      N.uid = r.uid;
    }
    const q = await api.query(sid, { query: "sketch", uid: N.uid });
    N.O = q.frame.origin;
    N.X = q.frame.x_axis;
    N.Y = q.frame.y_axis;
    // the two frames share the plane's normal up to its sign
    const det = dot(N.X, F.x) * dot(N.Y, F.y) - dot(N.X, F.y) * dot(N.Y, F.x);
    N.flip = det < 0;
    return N;
  }

  /** sketcher (u, v) -> the sketch's own coordinates */
  them = (p: P): [number, number] => {
    const w = add(add(this.F.o, this.F.x, p[0]), this.F.y, p[1]);
    const r = (x: number) => Math.round(x * 1e4) / 1e4;
    return [r(dot(add(w, this.O, -1), this.X)), r(dot(add(w, this.O, -1), this.Y))];
  };
  /** the sketch's coordinates -> sketcher (u, v) */
  mine = (q: number[]): P => {
    const w = add(add(this.O, this.X, q[0]), this.Y, q[1]);
    return [dot(add(w, this.F.o, -1), this.F.x), dot(add(w, this.F.o, -1), this.F.y)];
  };
  /** a vector in the sketcher's frame -> the sketch's */
  themBy = (d: P): [number, number] => {
    const w = add(add([0, 0, 0], this.F.x, d[0]), this.F.y, d[1]);
    return [dot(w, this.X), dot(w, this.Y)];
  };

  /** one command or several in order; throws with MitCad's own message when one is refused */
  async run(c: any | any[]): Promise<any> {
    let last: any = null;
    for (const x of Array.isArray(c) ? c : [c]) {
      const r = await api.command(this.sid, x.cmd.startsWith("sketch.") && x.cmd !== "sketch.create" ? { sketch: this.uid, ...x } : x);
      const res = Array.isArray(r.result) ? r.result[0] : r.result;
      if (res?.error) throw new Error(String(res.error));
      this.n++;
      last = res;
    }
    return last;
  }
  async undo() {
    if (this.n <= 1) return false; // never past the sketch's own creation
    await api.command(this.sid, { cmd: "undo" });
    this.n--;
    return true;
  }

  /** a line level in the sketcher's view is horizontal or vertical in the sketch's own frame */
  hv = (level: boolean) => ((Math.abs(dot(level ? this.F.x : this.F.y, this.X)) > 0.5) ? "horizontal" : "vertical");
  /** Cancel: every change since it was opened goes, a new sketch too */
  async revert() {
    for (; this.n > 0; this.n--) await api.command(this.sid, { cmd: "undo" });
  }

  async redo() {
    await api.command(this.sid, { cmd: "redo" });
    this.n++;
  }

  async load(): Promise<View> {
    const q = await api.query(this.sid, { query: "sketch", uid: this.uid });
    this.dims = q.dimensions ?? [];
    const at = new Map<string, P>();
    const points: View["points"] = [];
    for (const e of q.entities ?? []) if (e.type === "point" && e.at) at.set(e.id, this.mine(e.at)), points.push({ id: e.id, at: this.mine(e.at) });
    const projected = new Set<string>((q.projections ?? []).flatMap((p: any) => p.entities ?? p.made ?? []));
    const paths: Path[] = [], refs: Ref[] = [];
    for (const e of q.entities ?? []) {
      const g = e.geometry ?? {};
      const ref: Ref = { curve: e.id, pts: [e.start ?? null, e.end ?? null], center: e.center, projected: projected.has(e.id) || !!e.projected, construction: !!e.construction };
      if (e.type === "line" && g.start && g.end) paths.push(line(this.mine(g.start), this.mine(g.end)));
      else if (e.type === "circle" && g.center) {
        const c = circle(this.mine(g.center), g.radius);
        paths.push(c);
        ref.pts = [];
      } else if (e.type === "arc" && g.start && g.end) {
        let sweep = g.end_angle - g.start_angle;
        while (sweep <= 0) sweep += 2 * Math.PI;
        while (sweep > 2 * Math.PI) sweep -= 2 * Math.PI;
        const k = Math.tan(sweep / 4) * (this.flip ? -1 : 1);
        paths.push(line(this.mine(g.start), this.mine(g.end), k));
      } else if (Array.isArray(g.points) && g.points.length > 1) {
        const pts = g.points.map((x: number[]) => this.mine(x));
        paths.push({ pts, k: pts.slice(1).map(() => 0), closed: false });
        ref.pts = [e.start ?? null, ...pts.slice(2).map(() => null), e.end ?? null];
      } else continue;
      refs.push(ref);
    }
    return { paths, refs, points, dof: q.dof ?? 0, error: q.error ?? (q.conflicts?.length ? "The sketch's constraints conflict." : null) };
  }

  /** a distance between two points: changes the dimension there, or adds one */
  async distance(a: string, b: string, value: number) {
    const d = this.dims.find((x) => x.type === "distance" && ((x.a === a && x.b === b) || (x.a === b && x.b === a)) && !x.driven);
    return d ? this.run({ cmd: "sketch.set_dimension", dimension: d.id, value }) : this.run({ cmd: "sketch.add_dimension", dimension: { type: "distance", a, b }, value });
  }
  async radius(curve: string, value: number) {
    const d = this.dims.find((x) => (x.type === "radius" || x.type === "diameter") && x.curve === curve && !x.driven);
    if (d) return this.run({ cmd: "sketch.set_dimension", dimension: d.id, value: d.type === "diameter" ? 2 * value : value });
    return this.run({ cmd: "sketch.add_dimension", dimension: { type: "radius", curve }, value });
  }
}
