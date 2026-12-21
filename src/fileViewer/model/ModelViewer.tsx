import React from "react";
import { Icon } from "../../components/Icon";
import { Inspector } from "./Inspector";
import { positiveAxis, presets, type Preset } from "./camera";
import { modeLabels, modes, summarize, type ModelFile, type ModelInfo, type PreviewImage,
  type Shading, type ViewerHandle } from "./types";
import { defaults, Viewport, type Controls, type ModelSession } from "./viewport";
import "./viewer.css";

const paths = {
  cube: "m12 2 9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10",
  spin: "M5 8C1 9 1 15 9 16.5l4 .5m-3-3 3 3-3 3 M19 16c4-1 4-7-4-8.5L11 7m3-3-3 3 3 3",
  grid: "m12 4 10 8-10 8-10-8z M5.3 9.3l10 8m-6.6-10.6 10 8m-13.4 0 10-8m-6.6 10.6 10-8",
  fit: "M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5M9 9h6v6H9z",
  sheet: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  inspect: "M3 4h18v16H3z M14 4v16 M17 8h1m-1 4h1",
  pause: "M8 5v14m8-14v14",
};

function Glyph({ name }: { name: keyof typeof paths }) {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

function Action({ icon, title, active, onClick, label }: {
  icon: keyof typeof paths; title: string; active?: boolean; onClick: () => void; label?: string;
}) {
  return (
    <button className="iconBtn" type="button" aria-label={title} title={title} aria-pressed={active} onClick={onClick}>
      <Glyph name={icon} />
      {label && <span>{label}</span>}
    </button>
  );
}

type PlayerHandle = { progress: (time: number) => void };
const Player = React.forwardRef<PlayerHandle, {
  info: ModelInfo; state: Controls; view: Viewport;
}>(function Player({ info, state, view }, ref) {
  const slider = React.useRef<HTMLInputElement>(null);
  const elapsed = React.useRef<HTMLSpanElement>(null);
  const scrubClip = state.clip ?? Math.max(0, info.clips.findIndex(c => c.duration > 0));
  const duration = info.clips[scrubClip].duration;

  // Playback only updates the native slider and elapsed time. The geometry
  // inspector and the rest of the application never re-render on each tick.
  React.useImperativeHandle(ref, () => ({
    progress(time) {
      if (slider.current) slider.current.value = String(time);
      if (elapsed.current) elapsed.current.textContent = time.toFixed(2);
    },
  }), []);

  return (
    <div className="modelPlayer">
      <select aria-label="Animation clip" title="Animation clip" value={state.clip ?? ""}
        onChange={e => {
          const clip = e.target.value === "" ? null : Number(e.target.value);
          view.update({ clip, playing: state.playing && clip !== null && info.clips[clip].duration > 0 });
        }}>
        <option value="">Rest pose</option>
        {info.clips.map((clip, i) => <option key={i} value={i}>{clip.name}</option>)}
      </select>
      <button type="button" className="iconBtn" aria-label={state.playing ? "Pause animation" : "Play animation"}
        title={state.playing ? "Pause animation" : "Play animation"} disabled={!duration}
        onClick={() => view.togglePlayback()}>
        {state.playing ? <Glyph name="pause" /> : <Icon name="play" />}
      </button>
      <input type="range" min={0} step="any" max={duration} defaultValue={view.elapsed} aria-label="Animation time"
        disabled={!duration} onInput={e => {
          const time = e.currentTarget.valueAsNumber;
          if (state.clip === null || state.playing) view.update({ clip: scrubClip, playing: false });
          view.seek(time);
        }} />
      <span className="modelTime"><span ref={elapsed}>{view.elapsed.toFixed(2)}</span><span> / {duration.toFixed(2)}</span> s</span>
      <select aria-label="Playback speed" value={state.speed} onChange={e => view.update({ speed: Number(e.target.value) })}>
        {[0.25, 0.5, 1, 1.5, 2].map(speed => <option key={speed} value={speed}>{speed}×</option>)}
      </select>
    </div>
  );
});

function SheetPreview({ sheet, busy, onClose, onLayout }: {
  sheet: PreviewImage; busy: boolean; onClose: () => void; onLayout: (layout: PreviewImage["layout"]) => void;
}) {
  const [status, setStatus] = React.useState("");
  const image = React.useRef<HTMLImageElement>(null);
  const closeRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => closeRef.current?.focus({ preventScroll: true }), []);
  React.useLayoutEffect(() => {
    const url = URL.createObjectURL(sheet.blob);
    image.current!.src = url;
    setStatus("");
    return () => URL.revokeObjectURL(url);
  }, [sheet]);
  async function copy() {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": sheet.blob })]);
      setStatus("Copied PNG");
    } catch {
      setStatus("Clipboard unavailable");
    }
  }
  return (
    <div className="modelSheet" role="dialog" aria-modal="true" aria-label="Four-view sheet" aria-busy={busy}
      onKeyDown={e => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        } else if (e.key === "Tab") {
          const first = e.currentTarget.querySelector<HTMLElement>("select:enabled, button:enabled");
          if (e.shiftKey && e.target === first) {
            e.preventDefault();
            closeRef.current?.focus();
          } else if (!e.shiftKey && e.target === closeRef.current) {
            e.preventDefault();
            first?.focus();
          }
        }
      }}>
      <div>
        <strong>Four views</strong>
        <select aria-label="Sheet layout" value={sheet.layout} disabled={busy}
          onChange={e => onLayout(e.target.value as PreviewImage["layout"])}>
          <option value="orthographic">Orthographic</option>
          <option value="turntable">Turntable</option>
        </select>
        <span role="status">{status || modeLabels[sheet.shading]}</span>
        <button type="button" className="btn" disabled={busy} onClick={() => void copy()}>Copy PNG</button>
        <button type="button" ref={closeRef} className="iconBtn" aria-label="Close sheet" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <img ref={image} alt={sheet.views.join(", ") + " views"} />
    </div>
  );
}

type Props = ModelFile & { session?: ModelSession; onOpenBytes: () => void };

const ModelViewer = React.forwardRef<ViewerHandle, Props>(function ModelViewer(
  { path, target, root, session, onOpenBytes }, ref,
) {
  const container = React.useRef<HTMLDivElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const compass = React.useRef<HTMLDivElement>(null);
  const viewport = React.useRef<Viewport | null>(null);
  const player = React.useRef<PlayerHandle>(null);
  const [info, setInfo] = React.useState<ModelInfo | null>(null);
  const [loadingMaps, setLoadingMaps] = React.useState(false);
  const [state, setState] = React.useState(defaults);
  const [retry, setRetry] = React.useState(0);
  const [error, setError] = React.useState("");
  const [inspector, setInspector] = React.useState<boolean | undefined>(session?.inspector);
  const [wide, setWide] = React.useState(false);
  const [sheet, setSheet] = React.useState<PreviewImage | null>(null);
  const sheetRevision = React.useRef(0);
  const [busy, setBusy] = React.useState(false);
  const [sheetError, setSheetError] = React.useState("");
  const inspecting = inspector ?? wide;

  const live = () => {
    if (!viewport.current) throw new Error("The model viewer is unavailable.");
    return viewport.current;
  };

  React.useLayoutEffect(() => {
    setError("");
    setBusy(false);
    setSheet(null);
    setSheetError("");
    setInfo(null);
    setLoadingMaps(false);
    setState(defaults);
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 685));
    observer.observe(container.current!);
    let lastOrientation: number[] = [];
    const view = new Viewport({ path, root, target }, surface.current!, {
      orient({ x, y, z }) {
        const axes = compass.current;
        if (!axes || x.every((v, i) => v === lastOrientation[i] && y[i] === lastOrientation[i + 3])) return;
        lastOrientation = [...x, ...y];
        for (let i = 0; i < 3; i++) {
          const button = axes.children[i] as HTMLButtonElement;
          const dx = 26 * x[i], dy = -26 * y[i];
          button.style.transform = "translate(" + dx + "px," + dy + "px)";
          button.style.zIndex = String(Math.round(100 + z[i] * 100));
          button.style.setProperty("--angle", Math.atan2(-dy, -dx) + "rad");
          button.style.setProperty("--length", Math.max(0, Math.hypot(dx, dy) - 9) + "px");
        }
      },
      loadingMaps: model => {
        setInfo(model);
        setLoadingMaps(true);
      },
      controls: setState,
      progress: value => player.current?.progress(value),
      error: e => setError(e instanceof Error ? e.message : String(e)),
    }, session);
    viewport.current = view;
    view.ready.then(result => {
      if (view !== viewport.current) return;
      setInfo(result);
      setLoadingMaps(false);
    }, () => {});
    return () => {
      observer.disconnect();
      viewport.current = null;
      view.dispose();
    };
  }, [path, root, target, retry, session]);

  React.useImperativeHandle(ref, () => ({
    path, target, error: error || null,
    loaded: !!info && !loadingMaps && !error,
    rendered: () => viewport.current?.rendered ?? false,
    summary: () => info && !loadingMaps && !error ? summarize(info, state.unit) : null,
    sheet: async request => {
      if (error) throw new Error(error);
      return live().sheet(request);
    },
    screenshot: (w, h) => live().screenshot(w, h),
  }), [info, loadingMaps, error, path, target, state.unit]);

  async function preview(layout: PreviewImage["layout"] = "orthographic") {
    if (busy) return;
    const view = live();
    const revision = ++sheetRevision.current;
    const current = () => revision === sheetRevision.current && view === viewport.current;
    setBusy(true);
    setSheetError("");
    try {
      const result = await view.preview(layout, sheet);
      if (current()) setSheet(result);
    } catch (e) {
      if (current()) setSheetError(e instanceof Error ? e.message : String(e));
    } finally {
      if (current()) setBusy(false);
    }
  }

  return (
    <div className="modelViewer" ref={container}>
      {info && !error && (
        <div className="modelBar" role="group" aria-label="3D viewport controls">
          <strong><Glyph name="cube" />3D Viewport</strong>
          <select aria-label="Shading mode" value={state.shading}
            onChange={e => live().update({ shading: e.target.value as Shading })}>
            {modes.map(mode => <option key={mode} value={mode}>{modeLabels[mode]}</option>)}
          </select>
          <Action icon="grid" title="Show grid" active={state.grid} onClick={() => live().update({ grid: !state.grid })} />
          <Action icon="spin" title="Turntable spin" active={state.spin} onClick={() => live().update({ spin: !state.spin })} />
          <Action icon="fit" title="Reset view (F)" onClick={() => live().reset()} />
          <button type="button" className="iconBtn" title="Reload model from disk" aria-label="Reload model from disk"
            onClick={() => setRetry(r => r + 1)}>
            <Icon name="refresh" size={16} />
          </button>
          <span className="modelSpacer" />
          <Action icon="sheet" title="Preview four views" label={busy ? "…" : "Sheet"} onClick={() => void preview()} />
          <Action icon="inspect" title="Model inspector" active={inspecting} onClick={() => {
            if (session) session.inspector = !inspecting;
            setInspector(!inspecting);
          }} />
        </div>
      )}
      <div className="modelMain">
        <div className="modelScene">
          <div className="modelSurface" ref={surface} data-model-viewport="" tabIndex={0}
            role="region" aria-label="3D model viewport"
            aria-description="Drag to orbit. Shift drag to pan. Scroll to zoom. F resets. Space plays or spins." />
          {info && !error && (
            <>
              <div className="modelCamera">
                <select title="View direction" aria-label="View direction" value=""
                  onChange={e => live().reset(e.target.value as Preset)}>
                  <option value="" disabled>View</option>
                  {Object.keys(presets).map(p => <option key={p}>{p}</option>)}
                </select>
                <button type="button" aria-label="Orthographic projection" aria-pressed={state.ortho}
                  onClick={() => live().update({ ortho: !state.ortho })}>
                  {state.ortho ? "Ortho" : "Perspective"}
                </button>
              </div>
              <div className="modelCompass" ref={compass} role="group" aria-label="Model orientation">
                {(["X", "Y", "Z"] as const).map(axis => (
                  <button type="button" className={"axis" + axis} key={axis}
                    title={"View from +" + axis} aria-label={"View from +" + axis}
                    onClick={() => live().reset(positiveAxis[state.upAxis][axis])}>
                    {axis}
                  </button>
                ))}
              </div>
              <div className="modelHelp" role="status">
                {loadingMaps ? "Loading texture maps…" : state.shading === "uv" && info.budget.missingUv > 0
                  ? "Pink indicates missing UVs"
                  : "Drag to orbit · Shift drag to pan · Scroll to zoom"}
              </div>
            </>
          )}
        </div>
        {info && inspecting && !error && (
          <Inspector info={info} controls={state} update={patch => live().update(patch)} />
        )}
      </div>
      {info && info.clips.length > 0 && !error && viewport.current && (
        <Player ref={player} info={info} state={state} view={viewport.current} />
      )}
      {!info && !error && (
        <div className="fileViewerCenter"><Glyph name="cube" /><div className="fileViewerTitle">Loading 3D model…</div></div>
      )}
      {error && (
        <div className="fileViewerCenter" role="alert">
          <div className="fileViewerTitle">Cannot preview this model</div>
          <div className="modelError">{error}</div>
          <div className="modelActions">
            <button type="button" className="btn" onClick={() => setRetry(r => r + 1)}>Retry</button>
            <button type="button" className="btn" onClick={onOpenBytes}>Open bytes</button>
          </div>
        </div>
      )}
      {sheetError && (
        <div className="modelSheetError" role="alert">{sheetError}
          <button type="button" className="iconBtn" aria-label="Close" onClick={() => setSheetError("")}>
            <Icon name="close" />
          </button>
        </div>
      )}
      {sheet && <SheetPreview sheet={sheet} busy={busy} onLayout={preview} onClose={() => {
        sheetRevision.current++;
        setBusy(false);
        setSheet(null);
        surface.current?.focus({ preventScroll: true });
      }} />}
    </div>
  );
});

export default ModelViewer;
