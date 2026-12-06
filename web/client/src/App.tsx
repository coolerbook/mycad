import { useEffect, useRef, useState } from "react";
import { Scene3D } from "./scene";
import { useStore } from "./store";
import { Icon } from "./icons";
import { ViewCube } from "./viewcube";
import { DrawingsPanel, SheetViewer, ShotViewer } from "./drawings";
import { list } from "./store";
import type { DisplayMode } from "./scene";
import { CreatePanel, ExportPanel, FilesPanel, MeasurePanel, ModelPanel, SectionPanel } from "./panels";

// The streamed desktop app (web/desktop, /mycad/desktop/). Switched off: set to true and turn on DESKTOP_ENABLED in the Worker.
const FULL_APP = false;

let scene: Scene3D | null = null;
export const getScene = () => scene;

function Viewport() {
  const ref = useRef<HTMLDivElement>(null);
  const s = useStore();
  useEffect(() => {
    scene = new Scene3D(ref.current!);
    scene.onPick = (p, add) => useStore.getState().pick(p, add);
    (window as any).__scene = scene;
    return () => {
      scene?.dispose();
      scene = null;
    };
  }, []);
  useEffect(() => scene?.setPacket(s.mesh, s.meshKeepView), [s.mesh]);
  useEffect(() => scene?.setHidden(s.hidden), [s.hidden, s.mesh]);
  useEffect(() => scene?.setExplode(s.explode), [s.explode, s.mesh]);
  useEffect(() => scene?.setSection(s.section), [s.section, s.mesh]);
  useEffect(() => scene?.setSelection(s.sel), [s.sel, s.mesh, s.explode]);
  useEffect(() => scene?.setTheme(s.dark), [s.dark]);
  useEffect(() => scene?.setDisplay(s.display), [s.display, s.mesh]);
  useEffect(() => scene?.setAutoColor(s.autoColor), [s.autoColor, s.mesh]);
  useEffect(() => {
    if (scene) scene.mode = s.mode;
  }, [s.mode]);
  useEffect(() => {
    const curves = s.sectionExact?.curves3d?.map((c: any) => c.points) ?? null;
    scene?.setSectionCurves(curves);
  }, [s.sectionExact]);
  useEffect(() => {
    const b = s.measure?.between;
    const pts = b?.main_points || (b?.on_a && b?.on_b ? [b.on_a, b.on_b] : null);
    if (b && pts && pts.length === 2) {
      const v = b.main === "offset" && typeof b.offset === "number" ? b.offset : b.distance;
      scene?.setMeasure(pts, typeof v === "number" ? (Math.round(v * 1000) / 1000).toString() + " mm" : "");
    } else scene?.setMeasure(null, "");
  }, [s.measure]);
  useEffect(() => scene?.setSketch(s.sketch?.overlay ?? null), [s.sketch?.overlay]);
  return <div className="viewport" ref={ref} />;
}

const TABS: { id: string; label: string; icon: string }[] = [
  { id: "files", label: "Files", icon: "folder" },
  { id: "model", label: "Model", icon: "tree" },
  { id: "drawings", label: "Drawings", icon: "sheet" },
  { id: "measure", label: "Measure", icon: "ruler" },
  { id: "section", label: "Section", icon: "section" },
  { id: "create", label: "Create", icon: "plus" },
  { id: "export", label: "Export", icon: "download" },
];

function Panel({ id }: { id: string }) {
  switch (id) {
    case "files":
      return <FilesPanel />;
    case "model":
      return <ModelPanel />;
    case "drawings":
      return <DrawingsPanel />;
    case "measure":
      return <MeasurePanel />;
    case "section":
      return <SectionPanel />;
    case "create":
      return <CreatePanel />;
    case "export":
      return <ExportPanel />;
  }
  return null;
}

function Dock({ tabs, side }: { tabs: string[]; side: string }) {
  const ro = useStore((x) => x.readOnly);
  const hasDrawings = useStore((x) => list(x.state?.drawings, "drawings").length > 0);
  tabs = tabs.filter((t) => !(ro && t === "create") && !(t === "drawings" && !hasDrawings));
  const [tab0, setTab] = useState(tabs[0]);
  const tab = tabs.includes(tab0) ? tab0 : tabs[0];
  return (
    <div className={"dock dock-" + side}>
      <div className="tabs">
        {TABS.filter((t) => tabs.includes(t.id)).map((t) => (
          <button key={t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>
            <Icon n={t.icon} size={16} />
            {t.label}
          </button>
        ))}
      </div>
      <div className="panel">
        <Panel id={tab} />
      </div>
    </div>
  );
}

const DISPLAYS: [DisplayMode, string][] = [
  ["edges", "Solid with edges"],
  ["solid", "Solid"],
  ["hidden", "Hidden line"],
  ["wire", "Wireframe"],
];

function DisplayMenu() {
  const s = useStore();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const f = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", f);
    return () => window.removeEventListener("pointerdown", f);
  }, [open]);
  const place = () => {
    // The toolbar scrolls sideways on a phone, so the list is placed on the page, under the button.
    const r = ref.current!.getBoundingClientRect();
    return { left: Math.max(8, Math.min(r.left, window.innerWidth - 228)), top: r.bottom + 6 };
  };
  return (
    <div className="seg" ref={ref}>
      <button onClick={() => setOpen(!open)} title="How the model is drawn" className={open ? "on" : ""}>
        <Icon n="shade" size={16} />
        <span className="lbl">{DISPLAYS.find((d) => d[0] === s.display)?.[1]}</span>
        <Icon n="caret" size={14} />
      </button>
      {open && (
        <div className="menu" style={place()}>
          {DISPLAYS.map(([id, label]) => (
            <button
              key={id}
              onClick={() => {
                s.setDisplay(id);
                setOpen(false);
              }}
            >
              <span className="tick">{s.display === id && <Icon n="check" size={15} />}</span>
              {label}
            </button>
          ))}
          <hr />
          <button onClick={() => s.setAutoColor(!s.autoColor)} title="Give each component its own colour">
            <span className="tick">{s.autoColor && <Icon n="check" size={15} />}</span>
            Colour by component
          </button>
        </div>
      )}
    </div>
  );
}

function Toolbar() {
  const s = useStore();
  const doc = s.state?.document;
  const modes: [any, string, string][] = [
    ["face", "Face", "face"],
    ["edge", "Edge", "edge"],
    ["vertex", "Point", "point"],
    ["body", "Body", "cube"],
  ];
  return (
    <div className="hud">
      <div className="seg" title="What a tap selects">
        {modes.map(([m, l, ic]) => (
          <button key={m} className={s.mode === m ? "on" : ""} onClick={() => s.setMode(m)} title={"Select: " + l}>
            <Icon n={ic} size={16} />
            <span className="lbl">{l}</span>
          </button>
        ))}
      </div>
      <div className="seg">
        <button className={s.multi ? "on" : ""} onClick={() => s.setMulti(!s.multi)} title="Keep adding to the selection">
          <Icon n="layers" size={16} />
          <span className="lbl">Multi</span>
        </button>
        {s.sel.length > 0 && (
          <button onClick={() => s.clearSel()} title="Clear the selection">
            <Icon n="close" size={16} />
            <span className="lbl">{s.sel.length}</span>
          </button>
        )}
      </div>
      <DisplayMenu />
      {s.session && (
        <div className="seg">
          <button disabled={s.shot?.status === "running"} onClick={() => scene && s.renderView(scene.cameraState())} title="Ray-traced picture of this view">
            <Icon n="camera" size={16} />
            <span className="lbl">Render</span>
          </button>
        </div>
      )}
      {s.session && !s.readOnly && (
        <div className="seg">
          <button disabled={!doc?.undo} onClick={() => s.run({ cmd: "undo" }, "Undo")} title={"Undo " + (doc?.undo || "")}>
            <Icon n="undo" size={16} />
          </button>
          <button disabled={!doc?.redo} onClick={() => s.run({ cmd: "redo" }, "Redo")} title={"Redo " + (doc?.redo || "")}>
            <Icon n="redo" size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

export function App() {
  const s = useStore();
  const [sheet, setSheet] = useState<string | null>("files");
  const [mobile, setMobile] = useState(window.innerWidth < 768);
  useEffect(() => {
    const f = () => setMobile(window.innerWidth < 768);
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = s.dark ? "dark" : "light";
  }, [s.dark]);
  useEffect(() => {
    if (mobile && s.session) {
      setSheet(null);
      // The view grows when the sheet closes: fit the model to the new shape.
      const t = setTimeout(() => getScene()?.fit(), 120);
      return () => clearTimeout(t);
    }
  }, [s.session?.sessionId]);
  useEffect(() => {
    if (mobile && s.sel.length && sheet === null) setSheet("measure");
  }, [s.sel.length]);
  const doc = s.state?.document;
  return (
    <div className={"app " + (mobile ? "mobile" : "desktop") + (mobile && sheet ? " sheet-open" : "")}>
      <header>
        <b className="brand"><Icon n="cube" size={18} />MyCAD</b>
        <span className="title">
          {s.session ? s.session.name : "No design open"}
          {doc?.modified && !s.readOnly ? " •" : ""}
        </span>
        <span className="grow" />
        {FULL_APP && (
        <a className="btn fullapp" href="desktop/" title="The complete MitCad desktop program, streamed from the Mac">
          <Icon n="monitor" size={16} />
          <span className="lbl">Full app</span>
        </a>
        )}
        {s.readOnly && <span className="badge" title="This version does not change your files">View only</span>}
        <button className="ghost" onClick={() => s.setDark(!s.dark)} title="Light / dark">
          <Icon n={s.dark ? "sun" : "moon"} size={16} />
        </button>
      </header>
      <div className="main">
        {!mobile && <Dock side="left" tabs={["files", "model", "drawings"]} />}
        <div className="center">
          <Viewport />
          <Toolbar />
          <ViewCube scene={getScene} />
          <SheetViewer />
          <ShotViewer />
          {!s.session && !s.busy && (
            <div className="empty">
              <Icon n="cube" size={54} />
              <h2>MyCAD</h2>
              <p>Open a design from Files{mobile ? " below" : " on the left"}, or upload one.</p>
            </div>
          )}
          {s.busy && (
            <div className="busy">
              <div className="spin" />
              {s.busy}
            </div>
          )}
          {s.toast && <div className={"toast" + (s.toast.bad ? " bad" : "")}>{s.toast.text}</div>}
        </div>
        {!mobile && <Dock side="right" tabs={["measure", "section", "create", "export"]} />}
      </div>
      {mobile && (
        <>
          {sheet && (
            <div className="sheet">
              <div className="sheet-head" onClick={() => setSheet(null)}>
                <i className="grab" />
                <b>{TABS.find((t) => t.id === sheet)?.label}</b>
                <button className="ghost" title="Close">
                  <Icon n="close" size={16} />
                </button>
              </div>
              <div className="panel">
                <Panel id={sheet} />
              </div>
            </div>
          )}
          <nav className="tabbar">
            {TABS.filter((t) => !(s.readOnly && t.id === "create") && !(t.id === "drawings" && !list(s.state?.drawings, "drawings").length)).map((t) => (
              <button key={t.id} className={sheet === t.id ? "on" : ""} onClick={() => setSheet(sheet === t.id ? null : t.id)}>
                <Icon n={t.icon} size={20} />
                {t.label}
              </button>
            ))}
          </nav>
        </>
      )}
    </div>
  );
}
