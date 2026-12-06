import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Scene3D } from "./scene";
import { useStore } from "./store";
import { Icon } from "./icons";
import { CreatePanel, ExportPanel, FilesPanel, MeasurePanel, ModelPanel, ParamsPanel, SectionPanel, TimelinePanel } from "./panels";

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
  { id: "measure", label: "Measure", icon: "ruler" },
  { id: "section", label: "Section", icon: "section" },
  { id: "params", label: "Params", icon: "fx" },
  { id: "timeline", label: "Timeline", icon: "history" },
  { id: "create", label: "Create", icon: "plus" },
  { id: "export", label: "Export", icon: "download" },
];

function Panel({ id }: { id: string }) {
  switch (id) {
    case "files":
      return <FilesPanel />;
    case "model":
      return <ModelPanel />;
    case "measure":
      return <MeasurePanel />;
    case "section":
      return <SectionPanel />;
    case "params":
      return <ParamsPanel />;
    case "timeline":
      return <TimelinePanel />;
    case "create":
      return <CreatePanel />;
    case "export":
      return <ExportPanel />;
  }
  return null;
}

function Dock({ tabs, side }: { tabs: string[]; side: string }) {
  const ro = useStore((x) => x.readOnly);
  tabs = tabs.filter((t) => !(ro && t === "create"));
  const [tab, setTab] = useState(tabs[0]);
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
      <div className="seg">
        <button onClick={() => scene?.fit()} title="Fit the model in view">
          <Icon n="fit" size={16} />
        </button>
        {(["iso", "top", "front", "right"] as const).map((v) => (
          <button key={v} onClick={() => scene?.view(v)} title={v[0].toUpperCase() + v.slice(1) + " view"}>
            {v[0].toUpperCase() + v.slice(1)}
          </button>
        ))}
      </div>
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
    if (mobile && s.session) setSheet(null);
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
        {s.session && !s.readOnly && (
          <button
            className="primary"
            title="Save"
            onClick={async () => {
              const st = useStore.getState();
              let path = st.session!.format === "mitcad" ? st.session!.path : "";
              if (!path) {
                const base = (st.session!.path || "_mycad_uploads/" + st.session!.name).replace(/\.[^./]+$/, "");
                path = window.prompt("Save as (inside Working_Directory)", base + ".mitcad") || "";
                if (!path) return;
              }
              try {
                const r = await api.save(st.session!.sessionId, path);
                useStore.setState({ session: { ...st.session!, path: r.path, format: "mitcad", name: r.path.split("/").pop()! } });
                await st.reloadMesh(true);
                st.say("Saved " + r.path);
              } catch (e: any) {
                st.say(e.message, true);
              }
            }}
          >
            <Icon n="save" size={16} />
            <span className="lbl">Save</span>
          </button>
        )}
        <button className="ghost" onClick={() => s.setDark(!s.dark)} title="Light / dark">
          <Icon n={s.dark ? "sun" : "moon"} size={16} />
        </button>
      </header>
      <div className="main">
        {!mobile && <Dock side="left" tabs={["files", "model", "timeline"]} />}
        <div className="center">
          <Viewport />
          <Toolbar />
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
        {!mobile && <Dock side="right" tabs={["measure", "section", "params", "create", "export"]} />}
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
            {TABS.filter((t) => !(s.readOnly && t.id === "create")).map((t) => (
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
