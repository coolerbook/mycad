// cuts the mold blocks (toolsteel.ts) beside the page, so the view stays free
import Module from "manifold-3d";
import wasm from "manifold-3d/manifold.wasm?url";
// @ts-ignore no types for this file
import earcut from "three/src/extras/lib/earcut.js";
import { buildSteel, type SteelIn } from "./toolsteel";

const lib = Module({ locateFile: () => wasm }).then((m: any) => (m.setup(), m));
self.onmessage = async (e: MessageEvent<SteelIn>) => {
  try {
    const r = buildSteel(await lib, earcut, e.data);
    (self as any).postMessage({ ok: r }, r.blocks.flatMap((b) => [b.pos.buffer, b.idx.buffer]));
  } catch (x: any) {
    (self as any).postMessage({ err: /abort/i.test(String(x?.message)) ? "This shape could not be cut into blocks." : String(x?.message ?? x) });
  }
};
