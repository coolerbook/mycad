// Typed client for mitcad-webd. All URLs are relative to the page, so the app works both at
// envislabs.com/mcview/ (through the Worker) and at http://127.0.0.1:8795/ on the Mac.
const API = "api/v1/";

export class ApiError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

// The server lets go of open designs after a while without use (to give the memory back). When a call
// finds its design gone, the store reopens it and the call is tried once more with the new id.
let reopen: ((oldId: string) => Promise<string | null>) | null = null;
export const onSessionLost = (f: typeof reopen) => (reopen = f);
let authExpiredCb: (() => void) | null = null;
export const onAuthExpired = (f: () => void) => (authExpiredCb = f);

async function send(path: string, init?: RequestInit): Promise<Response> {
  let r = await fetch(API + path, init);
  const m = /^sessions\/([A-Za-z0-9_]+)\//.exec(path);
  if (r.status === 404 && m && reopen) {
    const id = await reopen(m[1]);
    if (id) r = await fetch(API + path.replace(m[1], id), init);
  }
  return r;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await send(path, init);
  const ct = r.headers.get("content-type") || "";
  if (!r.ok) {
    let msg = r.statusText || "Request failed";
    try {
      msg = ct.includes("json") ? (await r.json()).error || msg : (await r.text()).slice(0, 300) || msg;
    } catch {
      /* keep msg */
    }
    throw new ApiError(r.status, msg);
  }
  if (!ct.includes("json")) {
    authExpiredCb?.();
    throw new ApiError(r.status, "Sign-in expired — tap Sign in again");
  }
  return (await r.json()) as T;
}

const post = <T>(path: string, body?: unknown) =>
  req<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });

export interface DirEntry {
  name: string;
  path: string;
  kind: "dir" | "file";
  ext?: string;
  cad?: boolean;
  size?: number;
  mtimeMs?: number;
  isProject?: boolean;
}
export interface DirListing {
  path: string;
  entries: DirEntry[];
}

export interface ExplodeViewSummary {
  name: string;
  component: string;
  component_name?: string;
  seconds: number;
  steps: any[];
}
export interface ExplodePlacementsData {
  name: string;
  seconds: number;
  time?: number;
  placements: { path: string; transform: number[][] }[];
  body_placements: { path: string; body: string; transform: number[][] }[];
  design_trails: [[number, number, number], [number, number, number]][];
}

export interface DocState {
  document: any;
  timeline: any;
  parameters: any;
  bodies: any;
  components: any;
  instances: any;
  profiles: any;
  joints: any;
  drawings: any;
  explodeViews?: ExplodeViewSummary[];
  namedViews: any;
  datums: any;
}
export interface SessionInfo {
  sessionId: string;
  name: string;
  path: string;
  format: string;
  importReport?: any;
  state: DocState;
}

export interface FaceInfo {
  index: number;
  topoName: string;
  triStart: number;
  triCount: number;
  surface?: any;
}
export interface EdgeInfo {
  index: number;
  topoName: string;
  vertStart: number;
  vertCount: number;
  curve: any;
}
export interface VertexInfo {
  index: number;
  topoName: string;
  xyz: [number, number, number];
}
export interface BodyMesh {
  uid: string;
  name: string;
  component: string;
  visible: boolean;
  isMesh: boolean;
  color: [number, number, number, number];
  empty?: boolean;
  meshError?: string;
  faces: FaceInfo[];
  edges: EdgeInfo[];
  vertices: VertexInfo[];
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  edgePositions: Float32Array;
}
export interface InstanceInfo {
  bodyUid: string;
  occurrence: string;
  occurrenceName: string;
  component: string;
  visible: boolean;
  matrix: number[];
}
export interface MeshPacket {
  revision: number;
  tier: string;
  bounds: { min: number[]; max: number[] } | null;
  bodies: BodyMesh[];
  instances: InstanceInfo[];
  triangles: number;
}

export function decodeMcg1(buf: ArrayBuffer): MeshPacket {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "MCG1") throw new Error("Not a mesh packet");
  const mlen = dv.getUint32(4, true);
  const m = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, mlen)));
  let off = 8 + mlen;
  const positions = new Float32Array(buf, off, m.buffers.positionsBytes / 4);
  off += m.buffers.positionsBytes;
  const normals = new Float32Array(buf, off, m.buffers.normalsBytes / 4);
  off += m.buffers.normalsBytes;
  const indices = new Uint32Array(buf, off, m.buffers.indicesBytes / 4);
  off += m.buffers.indicesBytes;
  const edgePositions = new Float32Array(buf, off, m.buffers.edgePositionsBytes / 4);
  let triangles = 0;
  const bodies: BodyMesh[] = m.bodies.map((b: any) => {
    const vo = b.vertOffset || 0;
    const vc = b.vertCount || 0;
    const io = b.indexOffset || 0;
    const ic = b.indexCount || 0;
    const eo = b.edgeVertOffset || 0;
    const ec = b.edgeVertCount || 0;
    triangles += ic / 3;
    return {
      ...b,
      faces: b.faces || [],
      edges: b.edges || [],
      vertices: b.vertices || [],
      positions: positions.subarray(vo * 3, (vo + vc) * 3),
      normals: normals.subarray(vo * 3, (vo + vc) * 3),
      indices: indices.subarray(io, io + ic),
      edgePositions: edgePositions.subarray(eo * 3, (eo + ec) * 3),
    };
  });
  return { revision: m.revision, tier: m.tier, bounds: m.bounds, bodies, instances: m.instances, triangles };
}

export const api = {
  health: () => req<any>("health"),
  tree: (path: string) => req<DirListing>("workspace/tree?path=" + encodeURIComponent(path)),
  search: (q: string) => req<{ results: DirEntry[] }>("workspace/search?q=" + encodeURIComponent(q)),
  sessions: () => req<{ sessions: any[] }>("sessions"),
  open: (path: string, options?: any) => post<SessionInfo>("sessions", { path, options }),
  create: (name: string, unit = "mm") => post<SessionInfo>("sessions", { name, unit }),
  close: (id: string) => req<any>("sessions/" + id, { method: "DELETE" }),
  state: (id: string) => req<DocState>(`sessions/${id}/state`),
  async mesh(id: string, tier: "preview" | "final" = "final", preview = false): Promise<MeshPacket> {
    const r = await send(`sessions/${id}/mesh?tier=${tier}${preview ? "&preview=1" : ""}`);
    const ct = r.headers.get("content-type") || "";
    if (ct.includes("text/html")) {
      authExpiredCb?.();
      throw new ApiError(401, "Sign-in expired — tap Sign in again");
    }
    if (!r.ok) throw new ApiError(r.status, "Could not load the geometry");
    return decodeMcg1(await r.arrayBuffer());
  },
  command: (id: string, cmd: unknown) => post<{ result: any; state: DocState }>(`sessions/${id}/command`, cmd),
  query: (id: string, q: unknown) => post<any>(`sessions/${id}/query`, q),
  preview: (id: string, cmd: unknown) => post<any>(`sessions/${id}/preview`, cmd),
  measure: (id: string, q: unknown) => post<any>(`sessions/${id}/measure`, q),
  section: (id: string, origin: number[], normal: number[]) =>
    post<any>(`sessions/${id}/section`, { origin, normal }),
  save: (id: string, path?: string, force = false) =>
    post<{ saved: boolean; path: string }>(`sessions/${id}/save`, { path, force }),
  render: (id: string, opts: unknown) => post<{ jobId: string }>(`sessions/${id}/render`, opts),
  renderJob: (job: string) => req<{ status: string; error: string }>("renders/" + job),
  renderImageUrl: (job: string) => `${API}renders/${job}/image`,
  convert: (path: string) => post<{ cached: boolean; jobId?: string; status?: string; stage?: string }>("convert", { path }),
  convertJob: (job: string) => req<{ jobId: string; status: string; stage?: string; error?: string }>("converts/" + job),
  async exportFile(id: string, body: any): Promise<{ blob: Blob; name: string }> {
    const r = await send(`sessions/${id}/export`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      let msg = "Export failed";
      try {
        msg = (await r.json()).error || msg;
      } catch {
        /* keep */
      }
      throw new ApiError(r.status, msg);
    }
    const cd = r.headers.get("content-disposition") || "";
    const name = /filename="([^"]+)"/.exec(cd)?.[1] || "design." + body.format;
    return { blob: await r.blob(), name };
  },
  async upload(file: File, targetDir: string, onProgress: (f: number) => void): Promise<DirEntry> {
    const init = await post<{ uploadId: string; chunkSize: number }>("uploads/init", {
      filename: file.name,
      totalBytes: file.size,
      targetDir,
    });
    const chunk = Math.min(init.chunkSize || 32 * 1024 * 1024, 32 * 1024 * 1024);
    for (let off = 0; off < file.size || off === 0; off += chunk) {
      const part = file.slice(off, off + chunk);
      await req<any>(`uploads/${init.uploadId}/chunk?offset=${off}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: part,
      });
      onProgress(Math.min(1, (off + part.size) / Math.max(1, file.size)));
      if (file.size === 0) break;
    }
    return post<DirEntry>(`uploads/${init.uploadId}/complete`);
  },
};

export function saveBlob(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 2000);
}
