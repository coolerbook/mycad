import { useEffect, useMemo, useRef, useState } from "react";
import { api, saveBlob, type DirEntry } from "./api";
import { getScene } from "./App";
import { instKey, type PickKind } from "./scene";
import { deg, fmt, fmtArea, fmtLen, fmtMass, fmtVec, fmtVol, list, useStore, type UnitMode } from "./store";
import { Icon } from "./icons";

const size = (n?: number) =>
  n == null ? "" : n > 1e9 ? (n / 1e9).toFixed(1) + " GB" : n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : n > 1e3 ? Math.round(n / 1e3) + " kB" : n + " B";

// ---------------------------------------------------------------- Files
export function FilesPanel() {
  const s = useStore();
  const [path, setPath] = useState(localStorage.getItem("mycad.dir") || "");
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [found, setFound] = useState<DirEntry[] | null>(null);
  const [up, setUp] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const load = (p: string) => {
    setEntries(null);
    setErr("");
    api
      .tree(p)
      .then((r) => {
        setEntries(r.entries);
        setPath(r.path || "");
        localStorage.setItem("mycad.dir", r.path || "");
      })
      .catch((e) => {
        setErr(e.message);
        if (p) load("");
      });
  };
  useEffect(() => load(path), []);
  useEffect(() => {
    if (q.trim().length < 2) return setFound(null);
    const t = setTimeout(() => api.search(q.trim()).then((r) => setFound(r.results)).catch(() => setFound([])), 250);
    return () => clearTimeout(t);
  }, [q]);

  const parts = path ? path.split("/") : [];
  const shown = (found ?? entries ?? []).filter((e) => all || found || e.kind === "dir" || e.cad);
  const upload = async (f: File) => {
    try {
      setUp("0%");
      const r = await api.upload(f, "", (x) => setUp(Math.round(x * 100) + "%"));
      setUp(null);
      if (r.cad) await s.openFile(r.path);
      else s.say("Uploaded " + r.name);
      load(path);
    } catch (e: any) {
      setUp(null);
      s.say(e.message, true);
    }
  };
  return (
    <div className="files">
      <div className="row">
        <input placeholder="Search designs…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="row">
        <button onClick={() => file.current?.click()} disabled={!!up}>
          {up ? "Uploading " + up : "Upload"}
        </button>
        {!s.readOnly && <button onClick={() => s.newDesign()}>New design</button>}
        <input ref={file} type="file" hidden onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
      </div>
      {!found && (
        <div className="crumbs">
          <a onClick={() => load("")}>Working_Directory</a>
          {parts.map((p, i) => (
            <span key={i}>
              {" / "}
              <a onClick={() => load(parts.slice(0, i + 1).join("/"))}>{p}</a>
            </span>
          ))}
        </div>
      )}
      {err && <div className="note bad">{err}</div>}
      {!entries && !found && !err && <div className="note">Loading…</div>}
      <ul className="list">
        {shown.map((e) => (
          <li key={e.path} className={e.kind === "file" && !e.cad ? "dim" : ""} onClick={() => (e.kind === "dir" ? load(e.path) : e.cad || found ? s.openFile(e.path) : null)}>
            <span className={"ico" + (e.kind === "dir" ? " dir" : "")}><Icon n={e.kind === "dir" ? "folder" : e.cad ? "cube" : "file"} size={16} /></span>
            <span className="name">{found ? e.path : e.name}</span>
            <span className="meta">{e.kind === "file" ? size(e.size) : ""}</span>
          </li>
        ))}
        {(entries || found) && shown.length === 0 && <li className="dim">Nothing to open here</li>}
      </ul>
      {!found && (
        <label className="check">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show all files
        </label>
      )}
      {s.recent.length > 0 && !found && (
        <>
          <h4>Recent</h4>
          <ul className="list">
            {s.recent.map((r) => (
              <li key={r.path} onClick={() => s.openFile(r.path)} title={r.path}>
                <span className="ico"><Icon n="cube" size={16} /></span>
                <span className="name">{r.name}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Model tree
function TriCheckbox({
  checked,
  indeterminate,
  onChange,
  "aria-label": ariaLabel,
}: {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (checked: boolean) => void;
  "aria-label"?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = !!indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      className="tree-cb"
      checked={checked}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

export function ModelPanel() {
  const s = useStore();
  const [, redraw] = useState(0);
  const [filter, setFilter] = useState("");
  useEffect(() => {
    const t = setTimeout(() => redraw((n) => n + 1), 60); // after the view has taken the new colours
    return () => clearTimeout(t);
  }, [s.autoColor, s.mesh]);
  useEffect(() => setFilter(""), [s.session?.sessionId]);
  const mesh = s.mesh;
  const props = useMemo(() => new Map(list(s.state?.bodies).map((b: any) => [b.uid, b])), [s.state]);
  if (!mesh) return <div className="note">Open a design to see its parts.</div>;
  const names = new Map(mesh.bodies.map((b) => [b.uid, b]));
  const fq = filter.trim().toLowerCase();
  const groups = new Map<string, typeof mesh.instances>();
  for (const i of mesh.instances) {
    const g = i.occurrenceName || "";
    const bName = names.get(i.bodyUid)?.name || i.bodyUid;
    if (fq && !bName.toLowerCase().includes(fq) && !g.toLowerCase().includes(fq)) continue;
    groups.set(g, [...(groups.get(g) || []), i]);
  }
  const allKeys = mesh.instances.map(instKey);
  const shownKeys = [...groups.values()].flat().map(instKey);
  const sel = new Set(s.sel.map((x) => x.instKey));
  const selKeys = allKeys.filter((k) => sel.has(k));
  const shownSelCount = shownKeys.filter((k) => sel.has(k)).length;
  const allSelHidden = selKeys.length > 0 && selKeys.every((k) => s.hidden.has(k));
  const allSelTrans = selKeys.length > 0 && selKeys.every((k) => s.transparent.has(k));
  const canShowAll = s.hidden.size > 0 || s.transparent.size > 0;
  return (
    <div>
      <div className="row">
        <button
          type="button"
          disabled={!canShowAll}
          onClick={() => {
            s.setHiddenAll(allKeys, false);
            s.setTransparentAll(allKeys, false);
          }}
        >
          Show all
        </button>
        <button type="button" disabled={selKeys.length === 0} onClick={() => s.isolate(selKeys)}>
          Isolate{selKeys.length > 0 ? ` (${selKeys.length})` : ""}
        </button>
        <button type="button" disabled={selKeys.length === 0} onClick={() => s.setHiddenAll(selKeys, !allSelHidden)}>
          {allSelHidden ? "Show" : "Hide"}
          {selKeys.length > 0 ? ` (${selKeys.length})` : ""}
        </button>
        <button
          type="button"
          className={allSelTrans ? "on" : ""}
          disabled={selKeys.length === 0}
          onClick={() => s.setTransparentAll(selKeys, !allSelTrans)}
          title={allSelTrans ? "Make selected opaque" : "Make selected transparent"}
        >
          {allSelTrans ? "Opaque" : "Transparent"}
        </button>
        <button
          type="button"
          disabled={selKeys.length === 0}
          onClick={() => getScene()?.fitSelection(selKeys)}
          title="Zoom to selected parts"
        >
          <Icon n="fit" size={14} />
          Zoom
        </button>
      </div>
      {s.explodeViews.length > 0 ? (
        <div className="explode-box">
          <div className="row">
            <span className="note">Explode</span>
            <select
              aria-label="Exploded view"
              value={s.explodeView ? s.explodeView : s.explode > 0 && s.explodeAxis === "auto" ? "__auto__" : ""}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "__auto__") s.setExplodeAxis("auto", true);
                else void s.selectExplodeView(v || null);
              }}
            >
              <option value="">Assembled</option>
              {s.explodeViews.map((v) => (
                <option key={v.name} value={v.name}>
                  {v.name}
                </option>
              ))}
              {mesh.instances.length >= 2 && <option value="__auto__">Auto explode</option>}
            </select>
          </div>
          {(s.explodeView || s.explode > 0) && (
            <label className="slider">
              Amount ({Math.round(s.explode * 100)}%)
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={s.explode}
                aria-valuetext={`${Math.round(s.explode * 100)}%`}
                onChange={(e) => s.setExplode(+e.target.value)}
              />
            </label>
          )}
        </div>
      ) : (
        <div className="explode-box">
          <label className="slider">
            Explode ({s.explodeAxis === "auto" ? "Auto" : `${s.explodeAxis.toUpperCase()} axis`} · {Math.round(s.explode * 100)}%)
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              disabled={mesh.instances.length < 2}
              value={s.explode}
              aria-valuetext={`${Math.round(s.explode * 100)}%`}
              onChange={(e) => s.setExplode(+e.target.value)}
            />
          </label>
          <div className="seg wide">
            {(["auto", "x", "y", "z"] as const).map((a) => (
              <button
                key={a}
                type="button"
                disabled={mesh.instances.length < 2}
                className={s.explodeAxis === a ? "on" : ""}
                onClick={() => s.setExplodeAxis(a, true)}
              >
                {a === "auto" ? "Auto" : a.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="note">
        {mesh.bodies.length} bodies · {mesh.instances.length} placed · {Math.round(mesh.triangles).toLocaleString()} triangles
      </div>
      {allKeys.length >= 2 && (
        <div className="row tree-filter">
          <input
            type="search"
            placeholder="Filter parts…"
            aria-label="Filter parts"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {filter && (
            <button type="button" className="ghost tree-clear" onClick={() => setFilter("")} aria-label="Clear filter">
              <Icon n="close" size={14} />
            </button>
          )}
        </div>
      )}
      {shownKeys.length > 0 && (
        <div className="tree-bar">
          <label className="tree-all">
            <TriCheckbox
              checked={shownSelCount === shownKeys.length}
              indeterminate={shownSelCount > 0 && shownSelCount < shownKeys.length}
              onChange={(checked) => s.setInstSel(shownKeys, checked)}
              aria-label={fq ? "Select filtered parts" : "Select all parts"}
            />
            <span>
              {selKeys.length > 0
                ? `${selKeys.length} of ${allKeys.length} selected`
                : fq
                  ? `Select ${shownKeys.length} matching`
                  : "Select all"}
            </span>
          </label>
          {selKeys.length > 0 && (
            <button type="button" className="ghost tree-clear" onClick={() => s.clearSel()}>
              Clear
            </button>
          )}
        </div>
      )}
      {fq && shownKeys.length === 0 && <div className="note">No parts match "{filter.trim()}".</div>}
      {[...groups.entries()].map(([g, items]) => {
        const gKeys = items.map(instKey);
        const gSelCount = gKeys.filter((k) => sel.has(k)).length;
        const gAllHidden = gKeys.every((k) => s.hidden.has(k));
        return (
          <div key={g}>
            {g && (
              <div className="grp">
                <label className="grp-check">
                  <TriCheckbox
                    checked={gSelCount === gKeys.length}
                    indeterminate={gSelCount > 0 && gSelCount < gKeys.length}
                    onChange={(checked) => s.setInstSel(gKeys, checked)}
                    aria-label={`Select all in ${g}`}
                  />
                  <span className="grp-name">{g}</span>
                </label>
                <button
                  type="button"
                  className="eye"
                  title={gAllHidden ? `Show ${g}` : `Hide ${g}`}
                  aria-label={gAllHidden ? `Show ${g}` : `Hide ${g}`}
                  aria-pressed={gAllHidden}
                  onClick={() => s.setHiddenAll(gKeys, !gAllHidden)}
                >
                  <Icon n={gAllHidden ? "eyeOff" : "eye"} size={16} />
                </button>
              </div>
            )}
            <ul className="list">
              {items.map((i) => {
                const k = instKey(i);
                const b = names.get(i.bodyUid);
                const p = props.get(i.bodyUid);
                const label = b?.name || i.bodyUid;
                const hidden = s.hidden.has(k);
                const trans = s.transparent.has(k);
                const selected = sel.has(k);
                return (
                  <li key={k} className={"tree-item" + (hidden ? " dim" : "") + (trans ? " ghosted" : "") + (selected ? " sel" : "")}>
                    <label className="tree-label">
                      <input
                        type="checkbox"
                        className="tree-cb"
                        checked={selected}
                        onChange={(e) => s.setInstSel([k], e.target.checked)}
                      />
                      <span className="sw" style={{ background: getScene()?.colorOf(k) || "" }} />
                      <span className="name">{label}</span>
                      <span className="meta">{p?.volume ? fmtVol(p.volume, s.unit, true) : p?.kind || ""}</span>
                    </label>
                    <button
                      type="button"
                      className={"eye" + (trans ? " on-ghost" : "")}
                      title={trans ? `Make ${label} opaque` : `Make ${label} transparent`}
                      aria-label={trans ? `Make ${label} opaque` : `Make ${label} transparent`}
                      aria-pressed={trans}
                      onClick={() => s.toggleTransparent(k)}
                    >
                      <Icon n="ghost" size={14} />
                    </button>
                    <button
                      type="button"
                      className="eye"
                      title={hidden ? `Show ${label}` : `Hide ${label}`}
                      aria-label={hidden ? `Show ${label}` : `Hide ${label}`}
                      aria-pressed={hidden}
                      onClick={() => s.toggleHidden(k)}
                    >
                      <Icon n={hidden ? "eyeOff" : "eye"} size={16} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- Measure
const vec = (v: any) => (Array.isArray(v) ? v.map((x) => fmt(x, 3)).join(", ") : "–");

function Row({ k, v }: { k: string; v: any }) {
  if (v == null || v === "–" || v === "") return null;
  return (
    <tr>
      <td>{k}</td>
      <td>{v}</td>
    </tr>
  );
}

function Entity({ label, pick, m, unit }: { label: string; pick: any; m: any; unit: UnitMode }) {
  const i = pick.info || {};
  const c = m?.circle;
  return (
    <>
      <tr className="head">
        <td colSpan={2}>
          {label}: {pick.kind} of {pick.bodyName}
          {i.type ? " · " + i.type : ""}
        </td>
      </tr>
      <Row k="Diameter" v={c ? fmtLen(c.radius * 2, unit) : i.diameter ? fmtLen(i.diameter, unit) : null} />
      <Row k="Radius" v={c ? fmtLen(c.radius, unit) : i.radius ? fmtLen(i.radius, unit) : null} />
      <Row k="Length" v={m?.length != null ? fmtLen(m.length, unit) : i.length ? fmtLen(i.length, unit) : null} />
      <Row k="Area" v={m?.area != null ? fmtArea(m.area, unit) : null} />
      <Row k="Volume" v={m?.volume != null ? fmtVol(m.volume, unit) : null} />
      <Row k="Point" v={m?.point ? fmtVec(m.point, unit) : pick.kind === "vertex" ? fmtVec(i.xyz, unit) : null} />
      <Row k="Centre" v={c ? fmtVec(c.center, unit) : i.center ? fmtVec(i.center, unit) : null} />
      <Row k="Normal" v={m?.plane ? vec(m.plane.normal) : null} />
      <Row k="Axis" v={m?.axis ? vec(m.axis.direction) : null} />
    </>
  );
}

const PICK_MODES: [PickKind, string, string][] = [
  ["face", "Face", "face"],
  ["edge", "Edge", "edge"],
  ["vertex", "Point", "point"],
  ["body", "Body", "cube"],
];

export function MeasurePanel() {
  const s = useStore();
  const m = s.measure;
  const b = m?.between;
  const u = s.unit;
  if (!s.session) return <div className="note">Open a design, then tap faces, edges or points.</div>;
  return (
    <div>
      <div className="seg wide pick-seg" role="group" aria-label="Selection type">
        {PICK_MODES.map(([mode, label, icon]) => (
          <button
            key={mode}
            type="button"
            className={s.mode === mode ? "on" : ""}
            aria-pressed={s.mode === mode}
            onClick={() => s.setMode(mode)}
            title={"Select: " + label}
          >
            <Icon n={icon} size={15} />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <div className="row measure-bar">
        <div className="seg unit-seg" role="group" aria-label="Display units">
          {(["mm", "in"] as const).map((unit) => (
            <button
              key={unit}
              type="button"
              className={u === unit ? "on" : ""}
              aria-pressed={u === unit}
              onClick={() => s.setUnit(unit)}
            >
              {unit}
            </button>
          ))}
        </div>
        {s.sel.length > 0 && (
          <button type="button" className="ghost tree-clear" onClick={() => s.clearSel()}>
            <Icon n="close" size={14} />
            Clear ({s.sel.length})
          </button>
        )}
      </div>
      {s.sel.length === 0 && (
        <div className="note">
          Choose Face, Edge, Point or Body above, then tap one entity for its size or two for the distance and angle between them.
        </div>
      )}
      {s.sel.length > 2 && <div className="note">{s.sel.length} selected. Measuring works with one or two.</div>}
      {m?.error && <div className="note bad">{m.error}</div>}
      {s.sel.length > 0 && s.sel.length <= 2 && (
        <table className="kv">
          <tbody>
            {b && (
              <>
                <tr className="big">
                  <td>{b.main === "offset" ? "Offset" : "Distance"}</td>
                  <td>{fmtLen(b.main === "offset" && b.offset != null ? b.offset : b.distance, u) || "–"}</td>
                </tr>
                <Row k="Minimum distance" v={fmtLen(b.distance, u)} />
                <Row k="Angle" v={b.angle != null ? deg(b.angle) : null} />
                <Row k="Axis distance" v={fmtLen(b.axis_distance, u)} />
                <Row k="Centre distance" v={fmtLen(b.center_distance, u)} />
                {b.on_a && b.on_b && (
                  <Row k={`ΔX, ΔY, ΔZ (${u})`} v={fmtVec(b.on_b.map((x: number, i: number) => Math.abs(x - b.on_a[i])), u)} />
                )}
              </>
            )}
            {s.sel[0] && <Entity label="A" pick={s.sel[0]} m={m?.a} unit={u} />}
            {s.sel[1] && <Entity label="B" pick={s.sel[1]} m={m?.b} unit={u} />}
          </tbody>
        </table>
      )}
      {s.measuring && <div className="note">Measuring…</div>}
      <BodyProps />
    </div>
  );
}

function BodyProps() {
  const s = useStore();
  const [p, setP] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setP(null), [s.session?.sessionId, s.state]);
  if (!s.session) return null;
  const t = p?.total;
  const u = s.unit;
  const k = u === "in" ? 1 / 25.4 : 1;
  return (
    <div className="block">
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          api
            .measure(s.session!.sessionId, { query: "properties" })
            .then(setP)
            .catch((e) => s.say(e.message, true))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "Computing…" : "Whole design: volume, mass, size"}
      </button>
      {t && (
        <table className="kv">
          <tbody>
            <Row k="Volume" v={fmtVol(t.volume, u, true)} />
            <Row k="Surface" v={fmtArea(t.area, u, true)} />
            <Row k="Mass" v={t.mass != null ? fmtMass(t.mass, u) : "no material set"} />
            <Row k={`Centre of mass (${u})`} v={t.center_of_mass ? fmtVec(t.center_of_mass, u) : null} />
            <Row
              k="Size X × Y × Z"
              v={t.bbox?.size ? `${t.bbox.size.map((x: number) => fmt(x * k, u === "in" ? 3 : 2)).join(" × ")} ${u}` : null}
            />
            <Row k="Faces / edges" v={`${t.faces} / ${t.edges}`} />
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Section
export function SectionPanel() {
  const s = useStore();
  const sec = s.section;
  const u = s.unit;
  const [busy, setBusy] = useState(false);
  if (!s.session) return <div className="note">Open a design to cut through it.</div>;
  const ex = s.sectionExact;
  const face = s.sel.length === 1 && s.sel[0].kind === "face" && s.sel[0].info?.type === "plane" ? s.sel[0] : null;
  const cutOnFace = () => {
    if (!face) return;
    const pl = getScene()?.facePlane(face);
    if (!pl) return;
    s.setSection({
      on: true,
      t: pl.t,
      flip: false,
      custom: { origin: pl.origin, normal: pl.normal, label: face.bodyName },
    });
  };
  const lookAtCut = () => {
    const sc = getScene();
    if (!sc) return;
    if (sec.custom) {
      const n = sec.custom.normal;
      sc.lookFrom(sec.flip ? [-n[0], -n[1], -n[2]] : n);
      return;
    }
    sc.view(sec.axis === "x" ? (sec.flip ? "left" : "right") : sec.axis === "y" ? (sec.flip ? "front" : "back") : sec.flip ? "bottom" : "top");
  };
  const posText = fmtLen(getScene()?.sectionPosition(), u, u === "in" ? 3 : 2) || "–";
  return (
    <div>
      <label className="check big">
        <input type="checkbox" checked={sec.on} onChange={(e) => s.setSection({ on: e.target.checked })} /> Cross-section
      </label>
      <div className="seg wide">
        {(["x", "y", "z"] as const).map((a) => (
          <button
            key={a}
            type="button"
            className={!sec.custom && sec.axis === a ? "on" : ""}
            onClick={() => s.setSection({ axis: a, custom: null, on: true })}
          >
            {a.toUpperCase()}
          </button>
        ))}
        <button type="button" onClick={() => s.setSection({ flip: !sec.flip, on: true })}>
          Flip
        </button>
      </div>
      <div className="row">
        <button type="button" disabled={!face} onClick={cutOnFace} title="Slice directly along the selected flat face">
          <Icon n="face" size={14} />
          Cut on selected face
        </button>
        {!face && s.mode !== "face" && (
          <button type="button" className="ghost" onClick={() => s.setMode("face")} title="Switch selection to Face mode">
            Pick face
          </button>
        )}
      </div>
      {sec.custom && (
        <div className="note">
          Custom plane{sec.custom.label ? ` (${sec.custom.label})` : ""} · offset {posText}
        </div>
      )}
      <label className="slider">
        {sec.custom ? "Offset along face normal" : "Position"}
        <input type="range" min={0} max={1} step={0.002} value={sec.t} onChange={(e) => s.setSection({ t: +e.target.value, on: true })} />
      </label>
      {!sec.custom && (
        <div className="note">
          {sec.axis.toUpperCase()} = {posText}
        </div>
      )}
      <label className="check">
        <input type="checkbox" checked={sec.cap} onChange={(e) => s.setSection({ cap: e.target.checked })} /> Fill the cut
      </label>
      <div className="row">
        <button
          type="button"
          disabled={!sec.on || busy}
          onClick={() => {
            const pl = getScene()!.sectionPlane();
            setBusy(true);
            api
              .section(s.session!.sessionId, pl.origin, pl.normal)
              .then((r) => s.setSectionExact(r))
              .catch((e) => s.say(e.message, true))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "Cutting…" : "Exact cut: area and outline"}
        </button>
        <button type="button" disabled={!sec.on} onClick={lookAtCut}>
          Look at cut
        </button>
      </div>
      {ex && (
        <table className="kv">
          <tbody>
            <Row k="Cut area" v={fmtArea(ex.area ?? ex.total?.area, u)} />
            <Row k="Outline length" v={fmtLen(ex.length ?? ex.total?.length, u)} />
            <Row k="Bodies cut" v={ex.cut ?? ex.total?.cut ?? list(ex.bodies).filter((b: any) => b.clip === "cut").length} />
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Parameters
export function ParamsPanel() {
  const s = useStore();
  const params = list(s.state?.parameters, "parameters");
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [nn, setNn] = useState("");
  const [nv, setNv] = useState("");
  const [onlyUser, setOnlyUser] = useState(true);
  useEffect(() => setEdit({}), [s.state]);
  if (!s.session) return <div className="note">Open a design to see its parameters.</div>;
  const hasUser = params.some((p: any) => p.kind === "user");
  const shown = params.filter((p: any) => !onlyUser || !hasUser || p.kind === "user" || p.favorite);
  const commit = (p: any) => {
    const v = edit[p.name];
    if (v == null || v === (p.shown_expression ?? p.expression)) return;
    s.run({ cmd: "set_parameter", name: p.name, expression: v }, "Updating " + p.name + "…");
  };
  return (
    <div>
      {hasUser && (
        <label className="check">
          <input type="checkbox" checked={onlyUser} onChange={(e) => setOnlyUser(e.target.checked)} /> Only my parameters
        </label>
      )}
      {params.length === 0 && <div className="note">This design has no parameters{s.session.format !== "mitcad" ? " (imported geometry)" : ""}.</div>}
      <table className="params">
        <tbody>
          {shown.map((p: any) => (
            <tr key={p.name} title={p.comment || ""}>
              <td className="pn">{p.name}</td>
              <td>
                <input
                  value={edit[p.name] ?? p.shown_expression ?? p.expression ?? ""}
                  disabled={p.kind === "reference" || s.readOnly}
                  onChange={(e) => setEdit({ ...edit, [p.name]: e.target.value })}
                  onBlur={() => commit(p)}
                  onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
                />
              </td>
              <td className="pv">{p.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!s.readOnly && <h4>Add parameter</h4>}
      <div className="row" hidden={s.readOnly}>
        <input placeholder="name" value={nn} onChange={(e) => setNn(e.target.value)} />
        <input placeholder="value, e.g. 12 mm" value={nv} onChange={(e) => setNv(e.target.value)} />
        <button
          disabled={!nn || !nv}
          onClick={async () => {
            await s.run({ cmd: "add_parameter", name: nn, expression: nv }, "Adding parameter…");
            setNn("");
            setNv("");
          }}
        >
          Add
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- History (read-only view of an import's source history + the timeline)
export function HistoryPanel() {
  const s = useStore();
  if (!s.session) return <div className="note">Open a design to see how it was built.</div>;
  const r: any = s.session.importReport;
  const h = r?.history;
  const m = r?.mates;
  const src: any[] = Array.isArray(h?.features) ? h.features : [];
  const done = src.filter((f) => f.translated).length;
  return (
    <div>
      {r?.importPath && (
        <div className="note">
          Opened with {r.importPath === "native" ? "MitCad's own reader (no SolidWorks)" : "SolidWorks conversion (STEP)"}.
        </div>
      )}
      {h && (
        <>
          <div className={"note" + (h.replayed ? "" : " bad")}>
            {h.replayed
              ? "Source history replayed as live features."
              : "Source history not used: " + (h.reason || "bodies come in as stored") + "."}
          </div>
          {src.length > 0 && (
            <>
              <div className="note">
                Source features: {done} of {src.length} translated
              </div>
              <ul className="list tl">
                {src.map((f, i) => (
                  <li key={i} className={f.translated ? "" : "dim"}>
                    <div className="line">
                      <span className={"dot " + (f.translated ? "ok" : "error")} />
                      <span className="name">{f.name}</span>
                      <span className="meta">{f.kind}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {m && typeof m.read === "number" && (
        <div className="note">
          Mates: {m.read} read, {m.in_joints ?? 0} in {m.joints ?? 0} joints, {m.not_mapped ?? 0} not mapped.
        </div>
      )}
      <div className="note">
        <b>Timeline in MitCad</b>
      </div>
      <TimelinePanel />
    </div>
  );
}

// ---------------------------------------------------------------- Timeline
export function TimelinePanel() {
  const s = useStore();
  const tl = s.state?.timeline;
  const feats = list(tl, "features");
  const [open, setOpen] = useState<string | null>(null);
  const [def, setDef] = useState("");
  const marker = typeof tl?.marker === "number" ? tl.marker : feats.length;
  if (!s.session) return <div className="note">Open a design to see how it was built.</div>;
  const load = async (uid: string) => {
    if (open === uid) return setOpen(null);
    setOpen(uid);
    setDef("…");
    try {
      const f = await api.query(s.session!.sessionId, { query: "feature", uid });
      setDef(JSON.stringify(f.def ?? f, null, 1));
    } catch (e: any) {
      setDef("// " + e.message);
    }
  };
  return (
    <div>
      {feats.length === 0 && <div className="note">No features (imported geometry or an empty design).</div>}
      <ul className="list tl">
        {feats.map((f: any, i: number) => (
          <li key={f.uid} className={(i >= marker ? "dim " : "") + (f.status === "error" ? "err " : "") + (open === f.uid ? "open" : "")}>
            <div className="line" onClick={() => load(f.uid)}>
              <span className={"dot " + f.status} />
              <span className="name">{f.name}</span>
              <span className="meta">{f.type}</span>
            </div>
            {f.error && <div className="note bad">{String(f.error)}</div>}
            {open === f.uid && (
              <div className="feat">
                <textarea value={def} readOnly={s.readOnly} onChange={(e) => setDef(e.target.value)} spellCheck={false} rows={Math.min(16, def.split("\n").length + 1)} />
                <div className="row" hidden={s.readOnly}>
                  <button
                    onClick={() => {
                      try {
                        s.run({ cmd: "edit_feature", uid: f.uid, def: JSON.parse(def) }, "Rebuilding…");
                      } catch (e: any) {
                        s.say("Not valid JSON: " + e.message, true);
                      }
                    }}
                  >
                    Apply
                  </button>
                  <button onClick={() => s.run({ cmd: "suppress_feature", uid: f.uid, suppressed: !f.suppressed }, "Rebuilding…")}>
                    {f.suppressed ? "Unsuppress" : "Suppress"}
                  </button>
                  <button onClick={() => s.run({ cmd: "set_marker", position: i + 1 === marker ? feats.length : i + 1 }, "Rolling…")}>
                    {i + 1 === marker ? "Roll to end" : "Roll back to here"}
                  </button>
                  <button
                    onClick={() => {
                      const n = window.prompt("Name", f.name);
                      if (n) s.run({ cmd: "rename_feature", uid: f.uid, name: n });
                    }}
                  >
                    Rename
                  </button>
                  <button
                    className="danger"
                    onClick={() => window.confirm(`Delete ${f.name} and what depends on it?`) && s.run({ cmd: "delete_feature", uid: f.uid, dependents: true }, "Deleting…")}
                  >
                    Delete
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------- Create
const TEMPLATES: Record<string, any> = {
  Box: { type: "box", plane: "xy", corner: [0, 0], length: 60, width: 40, height: 20, operation: "new_body" },
  Cylinder: { type: "cylinder", plane: "xy", center: [0, 0], diameter: 30, height: 40, operation: "new_body" },
  Sphere: { type: "sphere", plane: "xy", center: [0, 0], diameter: 30, operation: "new_body" },
};

export function CreatePanel() {
  const s = useStore();
  const [json, setJson] = useState('{"query": "document"}');
  const [out, setOut] = useState("");
  const [r, setR] = useState("2");
  const [dist, setDist] = useState("10");
  const [op, setOp] = useState("new_body");
  if (!s.session) return <div className="note">Open or create a design first.</div>;
  const edges = s.sel.filter((x) => x.kind === "edge");
  const faces = s.sel.filter((x) => x.kind === "face");
  const oneBody = (xs: typeof s.sel) => xs.length > 0 && xs.every((x) => x.bodyUid === xs[0].bodyUid);
  const profiles = list(s.state?.profiles, "profiles");
  const num = (v: string) => (isNaN(+v) ? v : +v);
  return (
    <div>
      <h4>Solids</h4>
      <div className="row">
        {Object.keys(TEMPLATES).map((k) => (
          <button key={k} onClick={() => s.run({ cmd: "add_feature", def: TEMPLATES[k] }, "Adding " + k + "…")}>
            {k}
          </button>
        ))}
      </div>
      <div className="note">Sizes can be changed afterwards under Timeline or Params.</div>

      <SketchTools />

      <h4>Extrude a sketch region</h4>
      {profiles.length === 0 && <div className="note">Draw a closed shape in a sketch first.</div>}
      {profiles.length > 0 && (
        <>
          <div className="row">
            <input value={dist} onChange={(e) => setDist(e.target.value)} placeholder="distance" />
            <select value={op} onChange={(e) => setOp(e.target.value)}>
              <option value="new_body">New body</option>
              <option value="join">Join</option>
              <option value="cut">Cut</option>
            </select>
          </div>
          <ul className="list">
            {profiles.slice(0, 40).map((p: any, i: number) => (
              <li
                key={i}
                onClick={() =>
                  s.run(
                    { cmd: "add_feature", def: { type: "extrude", profiles: [{ sketch: p.sketch, region: p.region }], extent: { type: "distance", distance: num(dist) }, operation: op } },
                    "Extruding…",
                  )
                }
              >
                <span className="ico"><Icon n="region" size={16} /></span>
                <span className="name">
                  {p.sketch_name || p.sketch} · region {i + 1}
                </span>
                <span className="meta">{p.consumed ? "used" : ""}</span>
              </li>
            ))}
          </ul>
        </>
      )}

      <h4>Edges and faces</h4>
      <div className="row">
        <input value={r} onChange={(e) => setR(e.target.value)} placeholder="size" />
        <button
          disabled={!oneBody(edges)}
          onClick={() => s.run({ cmd: "add_feature", def: { type: "fillet", body: edges[0].bodyUid, edges: edges.map((e) => e.name), radius: num(r) } }, "Rounding…")}
        >
          Fillet
        </button>
        <button
          disabled={!oneBody(edges)}
          onClick={() =>
            s.run({ cmd: "add_feature", def: { type: "chamfer", body: edges[0].bodyUid, edges: edges.map((e) => e.name), size: { type: "equal_distance", distance: num(r) } } }, "Chamfering…")
          }
        >
          Chamfer
        </button>
        <button
          disabled={!oneBody(faces)}
          onClick={() => s.run({ cmd: "add_feature", def: { type: "shell", body: faces[0].bodyUid, faces: faces.map((f) => f.name), inside: num(r), outside: 0 } }, "Shelling…")}
        >
          Shell
        </button>
      </div>
      <div className="note">
        Pick edges (Edge + Multi) for Fillet and Chamfer, or the faces to open for Shell. {edges.length} edges, {faces.length} faces selected.
      </div>

      <h4>Command console</h4>
      <textarea value={json} onChange={(e) => setJson(e.target.value)} rows={5} spellCheck={false} />
      <div className="row">
        <button
          onClick={async () => {
            try {
              const j = JSON.parse(json);
              const isQ = !Array.isArray(j) && j.query;
              const res = isQ ? await api.query(s.session!.sessionId, j) : await s.run(j, "Running…");
              setOut(JSON.stringify(res, null, 1));
            } catch (e: any) {
              setOut("Error: " + e.message);
            }
          }}
        >
          Run
        </button>
        <span className="note">Any MitCad command or query as JSON.</span>
      </div>
      {out && <pre className="out">{out.slice(0, 20000)}</pre>}
    </div>
  );
}

// ---------------------------------------------------------------- Sketch
function overlayOf(q: any) {
  const fr = q.frame || {};
  const origin = fr.origin || [0, 0, 0];
  const x = fr.x_axis || [1, 0, 0];
  const y = fr.y_axis || [0, 1, 0];
  const segs: number[][] = [];
  const points: number[][] = [];
  const arc = (c: number[], rad: number, a0: number, a1: number) => {
    const n = Math.max(8, Math.ceil(Math.abs(a1 - a0) / (Math.PI / 24)));
    for (let i = 0; i < n; i++) {
      const t0 = a0 + ((a1 - a0) * i) / n;
      const t1 = a0 + ((a1 - a0) * (i + 1)) / n;
      segs.push([c[0] + rad * Math.cos(t0), c[1] + rad * Math.sin(t0), c[0] + rad * Math.cos(t1), c[1] + rad * Math.sin(t1)]);
    }
  };
  for (const e of list(q.entities)) {
    const g = e.geometry || {};
    if (e.type === "point" && Array.isArray(e.at)) points.push(e.at);
    else if (Array.isArray(g.points) && g.points.length > 1) {
      for (let i = 0; i + 1 < g.points.length; i++) segs.push([...g.points[i], ...g.points[i + 1]]);
    } else if (e.type === "line" && g.start && g.end) segs.push([g.start[0], g.start[1], g.end[0], g.end[1]]);
    else if (e.type === "circle" && g.center) arc(g.center, g.radius, 0, Math.PI * 2);
    else if (g.center && g.start && g.end) {
      const rad = g.radius ?? Math.hypot(g.start[0] - g.center[0], g.start[1] - g.center[1]);
      let a0 = Math.atan2(g.start[1] - g.center[1], g.start[0] - g.center[0]);
      let a1 = Math.atan2(g.end[1] - g.center[1], g.end[0] - g.center[0]);
      if (g.clockwise) [a0, a1] = [a1, a0];
      if (a1 <= a0) a1 += Math.PI * 2;
      arc(g.center, rad, a0, a1);
    } else if (g.start && g.end) segs.push([g.start[0], g.start[1], g.end[0], g.end[1]]);
  }
  return { origin, x, y, segments: segs, points };
}

function SketchTools() {
  const s = useStore();
  const sk = s.sketch;
  const [w, setW] = useState("");
  const face = s.sel.length === 1 && s.sel[0].kind === "face" && s.sel[0].info?.type === "plane" ? s.sel[0] : null;
  const sketches = list(s.state?.timeline, "features").filter((f: any) => f.type === "sketch");

  const refresh = async (uid: string, keep?: Partial<NonNullable<typeof sk>>) => {
    const q = await api.query(s.session!.sessionId, { query: "sketch", uid });
    useStore.getState().setSketch({ uid, tool: null, pending: null, ...keep, overlay: overlayOf(q), status: { dof: q.dof, error: q.error } });
    return q;
  };
  const begin = async (plane: any) => {
    const res = await s.run({ cmd: "sketch.create", plane }, "Starting sketch…");
    const feats = list(useStore.getState().state?.timeline, "features").filter((f: any) => f.type === "sketch");
    const uid = res?.uid || res?.sketch || feats[feats.length - 1]?.uid;
    if (uid) {
      await refresh(uid, { tool: "line" });
      const n = getScene()?.sketchNormal();
      if (n) getScene()?.lookAlong([0, 0, 0], n);
    }
  };

  useEffect(() => {
    const sc = getScene();
    if (!sc) return;
    if (!sk || !sk.tool) {
      sc.onSketchPoint = null;
      return;
    }
    sc.onSketchPoint = async (uv) => {
      const st = useStore.getState();
      const cur = st.sketch;
      if (!cur || !cur.tool) return;
      const rnd = (v: number) => Math.round(v * 100) / 100;
      const p: [number, number] = [rnd(uv[0]), rnd(uv[1])];
      if (!cur.pending) {
        st.setSketch({ ...cur, pending: p });
        st.say("First point set. Tap the second point.");
        return;
      }
      const a = cur.pending;
      let cmd: any;
      if (cur.tool === "line") cmd = { cmd: "sketch.add_line", sketch: cur.uid, start: a, end: p };
      else if (cur.tool === "rect")
        cmd = { cmd: "sketch.add_rectangle", sketch: cur.uid, corner: [Math.min(a[0], p[0]), Math.min(a[1], p[1])], width: rnd(Math.abs(p[0] - a[0])), height: rnd(Math.abs(p[1] - a[1])) };
      else cmd = { cmd: "sketch.add_circle", sketch: cur.uid, center: a, diameter: rnd(2 * Math.hypot(p[0] - a[0], p[1] - a[1])) };
      await st.run(cmd, "Drawing…");
      await refresh(cur.uid, { tool: cur.tool, pending: cur.tool === "line" ? p : null });
    };
    return () => {
      sc.onSketchPoint = null;
    };
  }, [sk?.uid, sk?.tool]);

  return (
    <>
      <h4>Sketch</h4>
      {!sk && (
        <>
          <div className="row">
            {["xy", "xz", "yz"].map((p) => (
              <button key={p} onClick={() => begin(p)}>
                New on {p.toUpperCase()}
              </button>
            ))}
            <button disabled={!face} onClick={() => face && begin({ body: face.bodyUid, face: face.name })}>
              New on selected face
            </button>
          </div>
          {sketches.length > 0 && (
            <div className="row">
              <select value={w} onChange={(e) => setW(e.target.value)}>
                <option value="">Edit a sketch…</option>
                {sketches.map((f: any) => (
                  <option key={f.uid} value={f.uid}>
                    {f.name}
                  </option>
                ))}
              </select>
              <button disabled={!w} onClick={() => refresh(w, { tool: null }).catch((e) => s.say(e.message, true))}>
                Open
              </button>
            </div>
          )}
        </>
      )}
      {sk && (
        <>
          <div className="seg wide">
            {(["line", "rect", "circle"] as const).map((t) => (
              <button key={t} className={sk.tool === t ? "on" : ""} onClick={() => s.setSketch({ ...sk, tool: sk.tool === t ? null : t, pending: null })}>
                {t === "rect" ? "Rectangle" : t[0].toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <div className="row">
            <button onClick={() => s.setSketch({ ...sk, pending: null })} disabled={!sk.pending}>
              End chain
            </button>
            <button
              onClick={() => {
                const n = getScene()?.sketchNormal();
                if (n) getScene()?.lookAlong([0, 0, 0], n);
              }}
            >
              Face the sketch
            </button>
            <button onClick={() => s.setSketch(null)}>Finish sketch</button>
          </div>
          <div className="note">
            {sk.tool ? "Tap two points in the view: " + (sk.tool === "line" ? "start and end." : sk.tool === "rect" ? "opposite corners." : "centre and rim.") : "Choose a tool."}
            {sk.status?.dof != null ? ` Free to move: ${sk.status.dof}.` : ""} Sizes become parameters you can edit under Params.
          </div>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Export
export function ExportPanel() {
  const s = useStore();
  const [busy, setBusy] = useState("");
  if (!s.session) return <div className="note">Open a design to download or picture it.</div>;
  const id = s.session.sessionId;
  const exp = async (format: string) => {
    setBusy(format);
    try {
      const r = await api.exportFile(id, { format });
      saveBlob(r.blob, r.name);
    } catch (e: any) {
      s.say(e.message, true);
    }
    setBusy("");
  };
  return (
    <div>
      <h4>Download</h4>
      <div className="row wrap">
        {["step", "stl", "3mf", "glb", "obj", "iges", "usdz"].map((f) => (
          <button key={f} disabled={!!busy} onClick={() => exp(f)}>
            {busy === f ? "…" : f.toUpperCase()}
          </button>
        ))}
      </div>
      <div className="note">USDZ opens in AR on an iPhone.</div>
      <h4>Picture</h4>
      <div className="row">
        <button
          onClick={() => {
            const a = document.createElement("a");
            a.href = getScene()!.screenshot();
            a.download = s.session!.name.replace(/\.[^.]+$/, "") + ".png";
            a.click();
          }}
        >
          Screenshot
        </button>
        <button disabled={s.shot?.status === "running"} onClick={() => getScene() && s.renderView(getScene()!.cameraState())}>
          Render this view
        </button>
      </div>
    </div>
  );
}
