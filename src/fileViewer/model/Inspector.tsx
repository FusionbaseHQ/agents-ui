import React from "react";
import { Icon } from "../../components/Icon";
import { units, type ModelInfo, type Axis, type Unit } from "./types";
import type { Controls } from "./viewport";

type Props = {
  info: ModelInfo;
  controls: Controls;
  update: (state: Partial<Controls>) => void;
};

const axes = ["X", "Y", "Z"] as const;
const decimal = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });

function Dimensions({ info, controls, update }: Props) {
  const known = info.metresPerUnit != null;
  const unit = controls.unit || (known ? "m" : "");
  const scale = known && unit ? info.metresPerUnit! / units[unit] : unit ? units[unit] : 1;
  return (
    <section>
      <h4>Bounds <span>Rest pose</span></h4>
      <dl className="modelCounts">
        {info.budget.dimensions.map((value, i) => (
          <div key={i}>
            <dt><i className={"axis" + axes[i]} />{axes[i]}</dt>
            <dd title={String(value)}>{decimal.format(value * scale)} {unit ? known ? unit : "m" : "units"}</dd>
          </div>
        ))}
      </dl>
      <div className="modelField">
        <label>{known ? "Show in" : "Source unit"}
          <select value={unit} onChange={e => update({ unit: e.target.value as Unit | "" })}>
            {!known && <option value="">Unknown</option>}
            {Object.keys(units).map(u => <option key={u}>{u}</option>)}
          </select>
        </label>
        <label>Up axis
          <select value={controls.upAxis} onChange={e => update({ upAxis: e.target.value as Axis })}>
            {axes.map(axis => <option key={axis}>{axis}</option>)}
          </select>
        </label>
      </div>
    </section>
  );
}

function Budget(props: Props) {
  const { budget: b, warnings, textures, materials, format } = props.info;
  const counts = [
    ["Triangles", b.triangles], ["Vertices", b.vertices],
    ...(b.points ? [["Points", b.points]] : []), ...(b.lines ? [["Lines", b.lines]] : []),
    ...(b.submittedVertices !== b.vertices ? [["Instanced vertices", b.submittedVertices]] : []),
    ["Meshes", b.meshes], ["Materials", b.materials], ["Draw calls", b.drawCalls],
  ] as const;
  return (
    <>
      <section>
        <h4>Geometry <span>{format.toUpperCase()}</span></h4>
        <dl className="modelCounts">
          {counts.map(([label, count]) => (
            <div key={label} title={label === "Draw calls" ? "One pass, excluding inspection overlays" : undefined}>
              <dt>{label}</dt><dd>{count.toLocaleString()}</dd>
            </div>
          ))}
        </dl>
      </section>
      <Dimensions {...props} />
      {warnings.length > 0 && (
        <section className="modelWarnings">
          <h4><Icon name="alert-circle" size={14} /> Asset checks</h4>
          {warnings.map((warning, i) => <p key={i}>{warning}</p>)}
        </section>
      )}
      <section>
        <h4>Textures <span>{textures.length}</span></h4>
        {textures.length === 0 && <p>No texture maps</p>}
        <dl className="modelCounts">
          {textures.map(({ name, width, height, mime }, i) => (
            <div key={i} title={name + " · " + mime}>
              <dt>{name}</dt><dd>{width} × {height}</dd>
            </div>
          ))}
        </dl>
      </section>
      {materials.length > 0 && (
        <section>
          <details>
            <summary>Material slots ({materials.length})</summary>
            {materials.map((m, i) => (
              <p key={i} className="modelMaterial" title={m.name}>
                <i style={{ backgroundColor: "rgb(" + m.color.slice(0, 3).map(v =>
                  Math.round(255 * Math.max(0, v) ** (1 / 2.2))).join(",") + ")" }} />
                {m.name || "Material " + (i + 1)}
              </p>
            ))}
          </details>
        </section>
      )}
    </>
  );
}

function Rig({ info, controls, update }: Props) {
  const [collapsed, setCollapsed] = React.useState(new Set<number>());
  const [filter, setFilter] = React.useState("");
  const [limit, setLimit] = React.useState(200);
  const rows = React.useMemo(() => {
    const query = filter.toLowerCase().trim();
    let hiddenBelow = Infinity;
    return info.joints.flatMap((joint, i) => {
      if (query) {
        if (!joint.name.toLowerCase().includes(query)) return [];
      } else {
        if (joint.depth > hiddenBelow) return [];
        hiddenBelow = collapsed.has(joint.node) ? joint.depth : Infinity;
      }
      return [{ ...joint, branch: !query && info.joints[i + 1]?.parent === joint.node }];
    });
  }, [info, filter, collapsed]);
  function toggle(node: number) {
    const next = new Set(collapsed);
    if (!next.delete(node)) next.add(node);
    setCollapsed(next);
  }
  return (
    <section className="modelRig">
      <h4>Joints <span>{info.joints.length}</span></h4>
      <label className="modelCheck">
        <input type="checkbox" checked={controls.skeleton} onChange={e => update({ skeleton: e.target.checked })} />
        Show skeleton
      </label>
      {info.joints.length > 24 && (
        <input aria-label="Filter joints" type="search" placeholder="Find joint…" value={filter}
          onChange={e => setFilter(e.target.value)} />
      )}
      {!rows.length && <p>No matching joints</p>}
      {rows.slice(0, limit).map(j => (
        <div key={j.node} className="modelJoint" style={{ paddingLeft: filter ? 0 : Math.min(j.depth, 8) * 10 }}>
          {j.branch ? (
            <button type="button" aria-expanded={!collapsed.has(j.node)} aria-label={"Toggle " + j.name}
              onClick={() => toggle(j.node)}>
              <Icon name={collapsed.has(j.node) ? "chevron-right" : "chevron-down"} size={14} />
            </button>
          ) : <span />}
          <button type="button" title={j.name} aria-pressed={controls.skeleton && j.node === controls.selected}
            onClick={() => update({ selected: j.node, skeleton: true })}>
            {j.name || "Joint " + j.node}
          </button>
        </div>
      ))}
      {rows.length > limit && <button className="btn" type="button" onClick={() => setLimit(limit + 200)}>More joints</button>}
    </section>
  );
}

export function Inspector(props: Props) {
  const [rig, setRig] = React.useState(false);
  return (
    <aside className="modelInspector" aria-label="Model inspector">
      <div className="modelSections">
        <button type="button" aria-pressed={!rig} onClick={() => setRig(false)}>Budget</button>
        {props.info.joints.length > 0 && (
          <button type="button" aria-pressed={rig} onClick={() => {
            if (!rig) props.update({ skeleton: true });
            setRig(true);
          }}>Rig ({props.info.joints.length})</button>
        )}
      </div>
      <div className="modelInspectorScroll" key={String(rig)}>
        {rig ? <Rig {...props} /> : <Budget {...props} />}
      </div>
    </aside>
  );
}
