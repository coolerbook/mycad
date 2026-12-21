import { useEffect, useRef, useState } from "react";
import { Scene3D } from "./scene";
import { fmtLen, list, useStore } from "./store";
import { Icon } from "./icons";
import { ViewCube } from "./viewcube";
import { DrawingsPanel, SheetViewer, ShotViewer } from "./drawings";
import type { DisplayMode } from "./scene";
import { ContextMenu, ToolLinesLegend, ToolView, useToolLines, ViewTabs } from "./tooling";
import { MoldView } from "./molding";
import { MarkupOverlay, MarkupPanel, useMarkupSync } from "./markup";
import { CreatePanel, ExportPanel, FilesPanel, HistoryPanel, MeasurePanel, ModelPanel, SectionPanel } from "./panels";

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
  useEffect(() => scene?.setTransparent(s.transparent), [s.transparent, s.mesh]);
  useEffect(() => scene?.setOrtho(s.ortho), [s.ortho]);
  useEffect(
    () => scene?.setExplode(s.explode, s.explodeAxis, s.explodeData, s.explodeView !== null),
    [s.explode, s.explodeAxis, s.explodeData, s.explodeView, s.mesh],
  );
  useEffect(() => {
    if (s.explodeFitSeq > 0) scene?.fit();
  }, [s.explodeFitSeq]);
  useEffect(() => scene?.setSection(s.section), [s.section, s.mesh]);
  useEffect(() => scene?.setSelection(s.sel), [s.sel, s.mesh, s.explode, s.explodeAxis, s.explodeData, s.explodeView]);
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
      scene?.setMeasure(pts, fmtLen(v, s.unit) || "");
    } else scene?.setMeasure(null, "");
  }, [s.measure, s.unit]);
  useEffect(() => scene?.setSketch(s.sketch?.overlay ?? null), [s.sketch?.overlay]);
  return <div className="viewport" ref={ref} />;
}

const TABS: { id: string; label: string; icon: string }[] = [
  { id: "files", label: "Files", icon: "folder" },
  { id: "model", label: "Model", icon: "tree" },
  { id: "drawings", label: "Drawings", icon: "sheet" },
  { id: "measure", label: "Measure", icon: "ruler" },
  { id: "section", label: "Section", icon: "section" },
  { id: "markup", label: "Markup", icon: "pin" },
  { id: "history", label: "History", icon: "history" },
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
    case "markup":
      return <MarkupPanel />;
    case "history":
      return <HistoryPanel />;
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
  useEffect(() => {
    if (!tabs.includes("markup")) return;
    const f = () => setTab("markup"); // a pin was pressed, or a link to a markup opened
    window.addEventListener("mycad-show-markup", f);
    return () => window.removeEventListener("mycad-show-markup", f);
  }, []);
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

function ToolLinesHost() {
  const tl = useToolLines();
  return <ToolLinesLegend t={tl} />;
}

function DisplayMenu() {
  const s = useStore();
  const tl = useToolLines();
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
          <button type="button" onClick={() => s.setAutoColor(!s.autoColor)} title="Give each component its own colour">
            <span className="tick">{s.autoColor && <Icon n="check" size={15} />}</span>
            Colour by component
          </button>
          <button type="button" onClick={() => s.setOrtho(!s.ortho)} title="Parallel projection without perspective foreshortening">
            <span className="tick">{s.ortho && <Icon n="check" size={15} />}</span>
            Orthographic view
          </button>
          <hr />
          <button type="button" disabled={!s.session || tl.busy} onClick={() => { tl.toggle(); setOpen(false); }} title="Where the outside parts meet, and the mold parting and side-slide lines">
            <span className="tick">{tl.on && <Icon n="check" size={15} />}</span>
            {tl.busy ? "Split and tool lines… " + Math.round(tl.f * 100) + " %" : "Split and tool lines"}
          </button>
        </div>
      )}
    </div>
  );
}

function ExplodeMenu() {
  const s = useStore();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);
  if (!s.session) return null;
  const place = () => {
    const r = ref.current!.getBoundingClientRect();
    return { left: Math.max(8, Math.min(r.left, window.innerWidth - 248)), top: r.bottom + 6 };
  };
  const hasSaved = s.explodeViews.length > 0;
  const canAuto = (s.mesh?.instances.length ?? 0) >= 2;
  const active = s.explode > 0;
  const autoActive = active && !s.explodeView && s.explodeAxis === "auto";
  const label = active
    ? s.explodeView
      ? s.explodeView
      : s.explodeAxis === "auto"
        ? "Auto explode"
        : `Explode ${s.explodeAxis.toUpperCase()}`
    : "Explode";
  return (
    <div className="seg" ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title="Exploded view"
        className={open || active ? "on" : ""}
      >
        <Icon n="explode" size={16} />
        <span className="lbl">{label}</span>
        <Icon n="caret" size={14} />
      </button>
      {open && (
        <div className="menu explode-menu" style={place()}>
          {hasSaved ? (
            <>
              <button
                type="button"
                onClick={() => {
                  void s.selectExplodeView(null);
                  setOpen(false);
                }}
              >
                <span className="tick">{!active && <Icon n="check" size={15} />}</span>
                <span className="menu-name">Assembled</span>
              </button>
              {s.explodeViews.map((v) => (
                <button
                  key={v.name}
                  type="button"
                  onClick={() => {
                    void s.selectExplodeView(v.name);
                    setOpen(false);
                  }}
                >
                  <span className="tick">{s.explodeView === v.name && active && <Icon n="check" size={15} />}</span>
                  <span className="menu-name">{v.name}</span>
                  {Array.isArray(v.steps) && v.steps.length > 0 && (
                    <span className="menu-meta">{v.steps.length}</span>
                  )}
                </button>
              ))}
              {canAuto && (
                <>
                  <hr />
                  <button
                    type="button"
                    onClick={() => {
                      s.setExplodeAxis("auto", true);
                      setOpen(false);
                    }}
                  >
                    <span className="tick">{autoActive && <Icon n="check" size={15} />}</span>
                    <span className="menu-name">Auto explode</span>
                  </button>
                </>
              )}
              {(s.explodeView || active) && (
                <>
                  <hr />
                  <div className="menu-ctrl">
                    <div className="menu-lbl">
                      <span>Amount</span>
                      <span>{Math.round(s.explode * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.01}
                      value={s.explode}
                      aria-label="Explode amount"
                      aria-valuetext={`${Math.round(s.explode * 100)}%`}
                      onChange={(e) => s.setExplode(+e.target.value)}
                    />
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  s.setExplode(0, true);
                  setOpen(false);
                }}
              >
                <span className="tick">{s.explode === 0 && <Icon n="check" size={15} />}</span>
                <span className="menu-name">Assembled</span>
              </button>
              <button
                type="button"
                disabled={!canAuto}
                onClick={() => {
                  s.setExplodeAxis("auto", true);
                  setOpen(false);
                }}
              >
                <span className="tick">{autoActive && <Icon n="check" size={15} />}</span>
                <span className="menu-name">Auto explode</span>
              </button>
              <hr />
              <div className="menu-ctrl">
                <div className="menu-lbl">
                  <span>Mode</span>
                </div>
                <div className="seg wide">
                  {(["auto", "x", "y", "z"] as const).map((a) => (
                    <button
                      key={a}
                      type="button"
                      disabled={!canAuto}
                      className={s.explodeAxis === a ? "on" : ""}
                      onClick={() => s.setExplodeAxis(a, true)}
                    >
                      {a === "auto" ? "Auto" : a.toUpperCase()}
                    </button>
                  ))}
                </div>
                <div className="menu-lbl">
                  <span>Amount</span>
                  <span>{Math.round(s.explode * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  disabled={!canAuto}
                  value={s.explode}
                  aria-label="Explode amount"
                  aria-valuetext={`${Math.round(s.explode * 100)}%`}
                  onChange={(e) => s.setExplode(+e.target.value)}
                />
                {!canAuto && <div className="note">Only one body in this design.</div>}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Toolbar() {
  const s = useStore();
  if (!s.session) return null;
  const doc = s.state?.document;
  return (
    <div className="hud">
      <div className="seg">
        <button type="button" className={s.multi ? "on" : ""} onClick={() => s.setMulti(!s.multi)} title="Keep adding to the selection">
          <Icon n="layers" size={16} />
          <span className="lbl">Multi</span>
        </button>
        {s.sel.length > 0 && (
          <button type="button" onClick={() => s.clearSel()} title="Clear the selection">
            <Icon n="close" size={16} />
            <span className="lbl">{s.sel.length}</span>
          </button>
        )}
      </div>
      <DisplayMenu />
      <ExplodeMenu />
      <div className="seg">
        <button type="button" disabled={s.shot?.status === "running"} onClick={() => scene && s.renderView(scene.cameraState())} title="Ray-traced picture of this view">
          <Icon n="camera" size={16} />
          <span className="lbl">Render</span>
        </button>
        <button
          type="button"
          onClick={() => {
            s.resetView();
            scene?.view("iso");
          }}
          title="Reset visibility, transparency, explode, section and camera"
        >
          <Icon n="reset" size={16} />
          <span className="lbl">Reset</span>
        </button>
      </div>
      {!s.readOnly && (
        <div className="seg">
          <button type="button" disabled={!doc?.undo} onClick={() => s.run({ cmd: "undo" }, "Undo")} title={"Undo " + (doc?.undo || "")}>
            <Icon n="undo" size={16} />
          </button>
          <button type="button" disabled={!doc?.redo} onClick={() => s.run({ cmd: "redo" }, "Redo")} title={"Redo " + (doc?.redo || "")}>
            <Icon n="redo" size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

function QuickSelBar() {
  const s = useStore();
  if (!s.session || s.sel.length === 0 || s.sheet || s.shot || s.busy) return null;
  const keys = [...new Set(s.sel.map((x) => x.instKey))];
  if (keys.length === 0) return null;
  const allHidden = keys.every((k) => s.hidden.has(k));
  const allTrans = keys.every((k) => s.transparent.has(k));
  return (
    <div className="qbar seg" role="toolbar" aria-label="Selection actions">
      <button type="button" onClick={() => scene?.fitSelection(keys)} title="Zoom to selected">
        <Icon n="fit" size={15} />
        <span className="lbl">Zoom</span>
      </button>
      <button type="button" onClick={() => s.isolate(keys)} title="Hide all other parts">
        <Icon n="isolate" size={15} />
        <span className="lbl">Isolate</span>
      </button>
      <button
        type="button"
        className={allTrans ? "on" : ""}
        onClick={() => s.setTransparentAll(keys, !allTrans)}
        title={allTrans ? "Make selected opaque" : "Make selected transparent"}
      >
        <Icon n="ghost" size={15} />
        <span className="lbl">{allTrans ? "Opaque" : "Ghost"}</span>
      </button>
      <button
        type="button"
        onClick={() => s.setHiddenAll(keys, !allHidden)}
        title={allHidden ? "Show selected" : "Hide selected"}
      >
        <Icon n={allHidden ? "eye" : "eyeOff"} size={15} />
        <span className="lbl">{allHidden ? "Show" : "Hide"}</span>
      </button>
      <button type="button" onClick={() => s.clearSel()} title="Clear selection" aria-label="Clear selection">
        <Icon n="close" size={15} />
      </button>
    </div>
  );
}

function InstallButton() {
  const [deferred, setDeferred] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [installed, setInstalled] = useState(
    () =>
      window.matchMedia?.("(display-mode: standalone)").matches ||
      (navigator as any).standalone === true,
  );
  const supportsWebInstall = typeof (Navigator.prototype as any).install === "function";

  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferred(e);
    };
    const onInstalled = () => {
      setInstalled(true);
      setDeferred(null);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const canInstall = !installed && (supportsWebInstall || !!deferred);
  if (!canInstall) return null;

  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (supportsWebInstall) {
        await (navigator as any).install();
        setInstalled(true);
      } else if (deferred) {
        const promptEvent = deferred;
        setDeferred(null);
        await promptEvent.prompt();
        const { outcome } = await promptEvent.userChoice;
        if (outcome === "accepted") setInstalled(true);
      }
    } catch (err: any) {
      if (err?.name !== "AbortError") console.error(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="ghost install-btn"
      aria-disabled={busy ? "true" : undefined}
      onClick={onClick}
      title="Install MyCAD as an app"
    >
      <Icon n="download" size={15} />
      <span className="lbl">Install</span>
    </button>
  );
}

export function App() {
  const s = useStore();
  useMarkupSync();
  const [sheet, setSheet] = useState<string | null>("files");
  const [mobile, setMobile] = useState(window.innerWidth < 768);
  useEffect(() => {
    const f = () => setMobile(window.innerWidth < 768);
    window.addEventListener("resize", f);
    return () => window.removeEventListener("resize", f);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = s.dark ? "dark" : "light";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", s.dark ? "#1a1e25" : "#ffffff");
  }, [s.dark]);
  useEffect(() => {
    if (!mobile) return;
    if (s.session) {
      setSheet(null);
      // The view grows when the sheet closes: fit the model to the new shape.
      const t = setTimeout(() => getScene()?.fit(), 120);
      return () => clearTimeout(t);
    }
    setSheet((cur) => (cur === "files" ? cur : null));
  }, [s.session?.sessionId]);
  useEffect(() => {
    if (mobile && s.sel.length && sheet === null) setSheet("measure");
  }, [s.sel.length]);
  useEffect(() => {
    if (!mobile) return;
    const f = () => setSheet("markup");
    window.addEventListener("mycad-show-markup", f);
    return () => window.removeEventListener("mycad-show-markup", f);
  }, [mobile]);
  const doc = s.state?.document;
  return (
    <div className={"app " + (mobile ? "mobile" : "desktop") + (mobile && sheet ? " sheet-open" : "")}>
      <header>
        <b className="brand"><img className="brand-logo" src="./icon-192.png?v=2" width={22} height={22} alt="" />MyCAD</b>
        <span className="title">
          {s.session ? s.session.name : "No design open"}
          {doc?.modified && !s.readOnly ? " •" : ""}
        </span>
        {s.session && (
          <button
            type="button"
            className="ghost close-file"
            onClick={() => void s.closeDoc()}
            title={`Close ${s.session.name}`}
            aria-label="Close file"
          >
            <Icon n="close" size={15} />
            <span className="lbl">Close</span>
          </button>
        )}
        <span className="grow" />
        {FULL_APP && (
        <a className="btn fullapp" href="desktop/" title="The complete MitCad desktop program, streamed from the Mac">
          <Icon n="monitor" size={16} />
          <span className="lbl">Full app</span>
        </a>
        )}
        <InstallButton />
        {s.buildInfo && (
          <span
            className="badge ver"
            title={`Compiled from MitCad ${s.buildInfo.mitcadVersion} (${s.buildInfo.gitDescribe || s.buildInfo.gitCommit})${s.buildInfo.builtAt ? " · built " + s.buildInfo.builtAt : ""}${s.buildInfo.kernelBuildId ? "\n" + s.buildInfo.kernelBuildId : ""}`}
          >
            <span className="lbl">MitCad </span>v{s.buildInfo.mitcadVersion}
          </span>
        )}
        {s.readOnly && <span className="badge" title="This version does not change your files">View only</span>}
        <button className="ghost" onClick={() => s.setDark(!s.dark)} title="Light / dark">
          <Icon n={s.dark ? "sun" : "moon"} size={16} />
        </button>
      </header>
      <div className="main">
        {!mobile && <Dock side="left" tabs={["files", "model", "drawings"]} />}
        <div className="center-col">
        <ViewTabs />
        <div className="center">
          <Viewport />
          <Toolbar />
          <ViewCube scene={getScene} />
          <QuickSelBar />
          <ToolLinesHost />
          <ContextMenu />
          <ToolView />
          <MoldView />
          <MarkupOverlay />
          <SheetViewer />
          <ShotViewer />
          {!s.session && !s.busy && (
            <div className="empty">
              <img className="empty-logo" src="./icon-192.png?v=2" width={68} height={68} alt="" />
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
          {s.authExpired && (
            <div className="reauth" role="alert">
              <span>Sign-in expired.</span>
              <button type="button" className="primary" onClick={() => window.location.reload()}>
                Sign in again
              </button>
            </div>
          )}
          {s.toast && <div className={"toast" + (s.toast.bad ? " bad" : "")}>{s.toast.text}</div>}
        </div>
        </div>
        {!mobile && <Dock side="right" tabs={["measure", "section", "markup", "history", "create", "export"]} />}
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
