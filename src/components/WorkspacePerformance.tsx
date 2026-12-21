import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { Modal } from "../ui";

type Summary = { count: number; medianMs: number; p95Ms: number; over16ms: number };
type Metrics = {
  binaryBytes: number; outputWaits: number;
  dispatchBytes: number; prepared: number; cold: number; transitions: number;
  sessions: number[]; ptyBytes: number; ipcBatches: number; ipcBytes: number; dirtyRows: number;
  motionUpdates: number; occluded: number; vncUploadBytes: number; vncDecoded: number; vncFallback: number;
  tabFocus: Summary; projectFocus: Summary; activation: Summary;
  parse: Summary; input: Summary; encode: Summary; raster: Summary; gpu: Summary; present: Summary;
  residentBytes?: number; cpuSeconds?: number;
};

const timings = [
  ["tabFocus", "Tab selection to keyboard focus"],
  ["projectFocus", "Project selection to keyboard focus"],
  ["input", "Input queue and PTY write"], ["parse", "Terminal parsing"],
  ["activation", "Terminal switch · native request to display"],
  ["encode", "Metal encoding"], ["raster", "New glyphs · background rendering"],
  ["gpu", "GPU execution"], ["present", "Frame start to display"],
] as const;
const ms = (n: number) => n > 64 ? ">64 ms" : n.toFixed(2) + " ms";
const mb = (n: number) => (n / 1048576).toFixed(1) + " MiB";

export function WorkspacePerformance({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<Metrics>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let disposed = false, timer = 0;
    async function read() {
      try {
        const sample = await invoke<Metrics>("workspace_metrics");
        if (disposed) return;
        setData(sample);
        timer = window.setTimeout(read, 1000);
      } catch {
        if (!disposed) setError(true);
      }
    }
    void read();
    return () => { disposed = true; clearTimeout(timer); };
  }, []);
  return <Modal title="Workspace performance" className="workspacePerformance" onClose={onClose} actions={
    <button className="btn" type="button" onClick={onClose}>Close</button>
  }>
    {error ? <div role="alert">Performance counters are unavailable.</div> : !data ? "Reading counters…" :
    <div className="workspacePerformanceBody" role="region" aria-label="Workspace measurements" tabIndex={0}>
      <div className="hint">Since launch · {data.sessions[0]} interactive · {data.sessions[1]} visible · {data.sessions[2]} background · {data.sessions[3]} inactive</div>
      <table className="workspaceMetrics">
        <thead><tr><th>Operation</th><th>Samples</th><th>Median</th><th>p95</th></tr></thead>
        <tbody>{timings.map(([id, title]) => {
          const s = data[id];
          if (!s) return null;
          return <tr key={id}><td>{title}</td><td>{s.count.toLocaleString()}</td>
            <td>{s.count ? ms(s.medianMs) : "—"}</td><td>{s.count ? ms(s.p95Ms) : "—"}</td></tr>;
        })}</tbody>
      </table>
      <div className="hint">
        {data.present.count > 0 && <>Frames over 16.7 ms · {data.present.over16ms.toLocaleString()} of {data.present.count.toLocaleString()}<br /></>}
        {data.residentBytes != null && <>App process · {mb(data.residentBytes)} resident · {data.cpuSeconds?.toFixed(1)} CPU seconds<br /></>}
        PTYs · {mb(data.ptyBytes)} read · {mb(data.dispatchBytes)} decoded for direct dispatch · {mb(data.ipcBytes)} delivered in {data.ipcBatches.toLocaleString()} batches<br />
        Output flow · {mb(data.binaryBytes)} via binary reads · {data.outputWaits.toLocaleString()} waits for parser capacity<br />
        Terminal activations · {data.prepared} prepared · {data.cold} cold · {data.transitions} agent state changes<br />
        Renderer · {data.dirtyRows.toLocaleString()} rows refreshed · {data.motionUpdates.toLocaleString()} motion updates · {data.occluded.toLocaleString()} hidden draws skipped<br />
        VNC · {data.vncDecoded.toLocaleString()} native rectangles · {mb(data.vncUploadBytes)} uploaded · {data.vncFallback} fallbacks
      </div>
    </div>}
  </Modal>;
}
