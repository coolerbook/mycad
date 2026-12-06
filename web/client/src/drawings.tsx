import { useEffect, useRef, useState } from "react";
import { api, saveBlob } from "./api";
import { Icon } from "./icons";
import { list, useStore } from "./store";

// The drawings kept in the design: pick a sheet to see it over the 3D view.
export function DrawingsPanel() {
  const s = useStore();
  const drawings = list(s.state?.drawings, "drawings");
  if (!s.session) return <div className="note">Open a design to see its drawings.</div>;
  if (!drawings.length) return <div className="note">This design has no drawings.</div>;
  return (
    <div>
      {drawings.map((d: any) => (
        <div key={d.drawing}>
          <h4>
            {d.name}
            {d.component_name && d.component_name !== "Root" ? " · " + d.component_name : ""}
          </h4>
          <ul className="list">
            {(d.sheets || []).map((sh: any, i: number) => (
              <li key={i} className={s.sheet?.drawing === d.drawing && s.sheet?.index === i ? "sel" : ""} onClick={() => s.setSheet({ drawing: d.drawing, index: i, name: d.name + " · " + (sh.name || "Sheet " + (i + 1)) })}>
                <span className="ico">
                  <Icon n="sheet" size={16} />
                </span>
                <span className="name">{sh.name || "Sheet " + (i + 1)}</span>
                <span className="meta">
                  {sh.size} · {sh.views} view{sh.views === 1 ? "" : "s"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div className="note">The first time a sheet is opened it is drawn from the model, which can take half a minute.</div>
    </div>
  );
}

// The sheet itself: drag to move, wheel or pinch to zoom.
export function SheetViewer() {
  const s = useStore();
  const sheet = s.sheet;
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  const [t, setT] = useState({ x: 0, y: 0, k: 1 });
  const box = useRef<HTMLDivElement>(null);
  const pts = useRef(new Map<number, { x: number; y: number }>());
  useEffect(() => {
    if (!sheet || !s.session) return;
    let gone = false;
    let made = "";
    setUrl("");
    setErr("");
    setT({ x: 0, y: 0, k: 1 });
    api
      .exportFile(s.session.sessionId, { format: "svg", drawing: sheet.drawing, sheet: sheet.index })
      .then((r) => {
        if (gone) return;
        made = URL.createObjectURL(new Blob([r.blob], { type: "image/svg+xml" }));
        setUrl(made);
      })
      .catch((e) => !gone && setErr(e.message || "Could not draw the sheet"));
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [sheet?.drawing, sheet?.index, s.session?.sessionId]);
  if (!sheet) return null;
  const zoomAt = (cx: number, cy: number, f: number) =>
    setT((p) => {
      const k = Math.min(40, Math.max(0.3, p.k * f));
      const r = box.current!.getBoundingClientRect();
      const ox = cx - r.left - r.width / 2;
      const oy = cy - r.top - r.height / 2;
      return { k, x: ox - ((ox - p.x) * k) / p.k, y: oy - ((oy - p.y) * k) / p.k };
    });
  const down = (e: React.PointerEvent) => {
    pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    box.current!.setPointerCapture(e.pointerId);
  };
  const move = (e: React.PointerEvent) => {
    const m = pts.current;
    const was = m.get(e.pointerId);
    if (!was) return;
    if (m.size === 1) setT((p) => ({ ...p, x: p.x + e.clientX - was.x, y: p.y + e.clientY - was.y }));
    else if (m.size === 2) {
      const other = [...m.entries()].find(([id]) => id !== e.pointerId)![1];
      const before = Math.hypot(was.x - other.x, was.y - other.y);
      const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
      if (before > 0) zoomAt((e.clientX + other.x) / 2, (e.clientY + other.y) / 2, after / before);
    }
    m.set(e.pointerId, { x: e.clientX, y: e.clientY });
  };
  const up = (e: React.PointerEvent) => pts.current.delete(e.pointerId);
  const pdf = async () => {
    try {
      const r = await api.exportFile(s.session!.sessionId, { format: "pdf", drawing: sheet.drawing });
      saveBlob(r.blob, r.name);
    } catch (e: any) {
      s.say(e.message, true);
    }
  };
  return (
    <div className="sheetview">
      <div
        className="sv-stage"
        ref={box}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onWheel={(e) => zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.15 : 1 / 1.15)}
      >
        {url && <img src={url} draggable={false} style={{ transform: `translate(${t.x}px, ${t.y}px) scale(${t.k})` }} />}
        {!url && !err && (
          <div className="busy">
            <div className="spin" />
            Drawing the sheet…
          </div>
        )}
        {err && <div className="note bad">{err}</div>}
      </div>
      <div className="sv-bar seg">
        <span className="sv-name">{sheet.name}</span>
        <button title="Zoom out" onClick={() => setT((p) => ({ ...p, k: Math.max(0.3, p.k / 1.3) }))}>
          −
        </button>
        <button title="Fit" onClick={() => setT({ x: 0, y: 0, k: 1 })}>
          <Icon n="fit" size={16} />
        </button>
        <button title="Zoom in" onClick={() => setT((p) => ({ ...p, k: Math.min(40, p.k * 1.3) }))}>
          +
        </button>
        <button title="Download the drawing as PDF" onClick={pdf}>
          <Icon n="download" size={16} />
          <span className="lbl">PDF</span>
        </button>
        <button title="Back to the model" onClick={() => s.setSheet(null)}>
          <Icon n="close" size={16} />
        </button>
      </div>
    </div>
  );
}

// The ray-traced picture of the current view, over the 3D view.
export function ShotViewer() {
  const s = useStore();
  const shot = s.shot;
  if (!shot) return null;
  return (
    <div className="sheetview shot">
      <div className="sv-stage">
        {shot.status === "done" && <img src={shot.url} draggable={false} />}
        {shot.status === "running" && (
          <div className="busy">
            <div className="spin" />
            Rendering this view on the Mac…
          </div>
        )}
        {shot.status === "error" && <div className="note bad">{shot.error}</div>}
      </div>
      <div className="sv-bar seg">
        <span className="sv-name">Render</span>
        {shot.status === "done" && (
          <a className="btn" href={shot.url} download={(s.session?.name || "design").replace(/\.[^.]+$/, "") + "-render.png"} title="Download the picture">
            <Icon n="download" size={16} />
            <span className="lbl">PNG</span>
          </a>
        )}
        <button title="Back to the model" onClick={() => s.closeShot()}>
          <Icon n="close" size={16} />
        </button>
      </div>
    </div>
  );
}
