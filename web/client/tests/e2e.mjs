// End-to-end check of MCView against a running mitcad-webd.
//   node tests/e2e.mjs [baseUrl] [designPath relative to the workspace] [outDir]
import { chromium, devices } from "playwright";
import fs from "node:fs";

const base = process.argv[2] || "http://127.0.0.1:8795/";
const design = process.argv[3] || "";
const out = process.argv[4] || "/tmp/mycad-e2e";
fs.mkdirSync(out, { recursive: true });
const fail = [];
const ok = (c, m) => (c ? console.log("ok  ", m) : (fail.push(m), console.log("FAIL", m)));

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });

async function nonBlank(page) {
  return page.evaluate(() => {
    const c = document.querySelector(".viewport canvas");
    const url = window.__scene.screenshot();
    return new Promise((res) => {
      const im = new Image();
      im.onload = () => {
        const k = document.createElement("canvas");
        k.width = 64;
        k.height = 64;
        const g = k.getContext("2d");
        g.drawImage(im, 0, 0, 64, 64);
        const d = g.getImageData(0, 0, 64, 64).data;
        const seen = new Set();
        for (let i = 0; i < d.length; i += 4) seen.add((d[i] >> 4) + "," + (d[i + 1] >> 4) + "," + (d[i + 2] >> 4));
        res({ colors: seen.size, w: c.width, h: c.height });
      };
      im.src = url;
    });
  });
}

async function run(name, ctxOpts, mobile) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(base);
  await page.waitForSelector(".viewport canvas");
  if (mobile) ok(await page.locator(".tabbar").isVisible(), name + ": phone tab bar shown");
  else ok(await page.locator(".dock-left").isVisible(), name + ": desktop docks shown");

  // new design + box through the UI state (same calls the buttons make)
  await page.evaluate(async (design) => {
    const st = window.__store.getState();
    if (design) await st.openFile(design);
    else {
      await st.newDesign();
      await window.__store.getState().run({ cmd: "add_feature", def: { type: "box", plane: "xy", corner: [0, 0], length: 60, width: 40, height: 20, operation: "new_body" } });
    }
  }, design);
  await page.waitForFunction(() => window.__store.getState().mesh && !window.__store.getState().busy, null, { timeout: 180000 });
  const info = await page.evaluate(() => {
    const m = window.__store.getState().mesh;
    return { bodies: m.bodies.length, inst: m.instances.length, tris: m.triangles, faces: m.bodies[0]?.faces.length, edges: m.bodies[0]?.edges.length };
  });
  console.log("    mesh", JSON.stringify(info));
  ok(info.bodies > 0 && info.tris > 0, name + ": geometry arrived");
  if (!design) ok(info.faces === 6 && info.edges === 12, name + ": box has 6 faces and 12 edges");
  await page.waitForTimeout(400);
  const nb = await nonBlank(page);
  ok(nb.colors > 6, name + `: view is drawn (${nb.colors} colour bins)`);
  await page.screenshot({ path: `${out}/${name}-1-open.png` });

  if (!design) {
    // exact measure between the two faces normal to X: 60 mm apart
    const r = await page.evaluate(async () => {
      const st = window.__store.getState();
      const b = st.mesh.bodies[0];
      const inst = st.mesh.instances[0];
      const fx = b.faces.filter((f) => f.surface?.type === "plane" && Math.abs(Math.abs(f.surface.normal[0]) - 1) < 1e-9);
      const mk = (f) => ({ kind: "face", bodyUid: b.uid, bodyName: b.name, occurrence: inst.occurrence, instKey: inst.occurrence + "|" + inst.bodyUid, index: f.index, name: f.topoName, info: f.surface, point: [0, 0, 0] });
      st.pick(mk(fx[0]), false);
      window.__store.getState().pick(mk(fx[1]), false);
      for (let i = 0; i < 100 && !window.__store.getState().measure; i++) await new Promise((r) => setTimeout(r, 50));
      return window.__store.getState().measure;
    });
    const d = r?.between?.offset ?? r?.between?.distance;
    ok(Math.abs(Math.abs(d) - 60) < 1e-6, name + `: exact distance between the X faces = ${d}`);
    await page.screenshot({ path: `${out}/${name}-2-measure.png` });

    // parameter edit -> volume changes
    const vol = await page.evaluate(async () => {
      const st = window.__store.getState();
      const ps = st.state.parameters.parameters || st.state.parameters;
      const p = ps.find((x) => Math.abs(x.value - 60) < 1e-9);
      await st.run({ cmd: "set_parameter", name: p.name, expression: "80 mm" });
      const m = await fetch(`api/v1/sessions/${st.session.sessionId}/measure`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "properties" }) }).then((r) => r.json());
      return m.total.volume;
    });
    ok(Math.abs(vol - 80 * 40 * 20) < 1e-6, name + `: after length 60 -> 80 the volume is ${vol}`);
  }

  // section
  await page.evaluate(() => window.__store.getState().setSection({ on: true, axis: "x", t: 0.5 }));
  await page.waitForTimeout(300);
  const sec = await page.evaluate(async () => {
    const st = window.__store.getState();
    const pl = window.__scene.sectionPlane();
    return fetch(`api/v1/sessions/${st.session.sessionId}/section`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(pl) }).then((r) => r.json());
  });
  console.log("    section keys", Object.keys(sec).join(","), "curves", sec.curves3d?.length);
  if (!design) ok(JSON.stringify(sec).includes("800"), name + ": exact section area of the box is 40 x 20 = 800");
  await page.screenshot({ path: `${out}/${name}-3-section.png` });
  await page.evaluate(() => window.__store.getState().setSection({ on: false }));

  // panels render without errors
  if (mobile) {
    for (const t of ["Files", "Model", "Measure", "Section", "Params", "Timeline", "Create", "Export"]) {
      await page.locator(".tabbar button", { hasText: t }).click();
      await page.waitForTimeout(120);
    }
    await page.screenshot({ path: `${out}/${name}-4-sheet.png` });
  } else {
    for (const t of ["Model", "Timeline", "Files"]) await page.locator(".dock-left .tabs button", { hasText: t }).click();
    for (const t of ["Section", "Params", "Create", "Export", "Measure"]) await page.locator(".dock-right .tabs button", { hasText: t }).click();
    await page.locator(".dock-left .tabs button", { hasText: "Timeline" }).click();
    await page.screenshot({ path: `${out}/${name}-4-panels.png` });
  }
  ok(errors.length === 0, name + ": no page errors" + (errors.length ? " -> " + errors.slice(0, 3).join(" | ") : ""));
  await ctx.close();
}

await run("desktop", { viewport: { width: 1440, height: 900 } }, false);
await run("phone", { ...devices["iPhone 14"] }, true);
await browser.close();
console.log(fail.length ? `\n${fail.length} FAILED` : "\nALL OK");
process.exit(fail.length ? 1 : 0);
