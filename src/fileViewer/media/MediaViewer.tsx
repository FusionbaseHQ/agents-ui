import React from "react";
import { formatBytes } from "../bytes";
import { Controls, controls, Glyph, Tool } from "./Controls";
import { NativePlayer, type Source } from "./NativePlayer";
import { Timeline, type TimelineHandle } from "./Timeline";
import { mediaKind, type MediaInfo, type MediaSession, type MediaViewerHandle, type Snapshot } from "./types";
import "./viewer.css";

type Props = Source & {
  session?: MediaSession;
  onOpen: (file: MediaInfo) => void;
  onOpenBytes: () => void;
};

function AudioCard({ info, name, playing }: { info: MediaInfo; name: string; playing: boolean }) {
  const { tags } = info;
  const title = tags.title || name.replace(/\.[^.]+$/, "");
  const subtitle = [tags.artist, tags.album].filter(Boolean).join(" · ");
  return <div className="mediaAudio">
    <div className="mediaRecord" data-playing={playing || undefined} aria-hidden="true"><i /></div>
    <div className="mediaTrackName">
      <strong title={title}>{title}</strong>
      {subtitle && <span title={subtitle}>{subtitle}</span>}
    </div>
  </div>;
}

function Details({ info, state: s, video }: { info: MediaInfo; state: Snapshot | null; video: boolean }) {
  const { sampleRate, channels } = info.tags;
  const size = s?.width ? `${s.width} × ${s.height}` : "";
  const cadence = s?.fps ? Number(s.fps.toFixed(3)) + " fps" : s?.frameCount && s.frameCount > 1 ? "VFR" : "";
  const hz = sampleRate ? (sampleRate / 1000) + " kHz" : "";
  const sound = channels === 1 ? "Mono" : channels === 2 ? "Stereo" : channels ? channels + " ch" : "";
  const details = (video ? [size, cadence] : [hz, sound]).filter(Boolean);
  return <div className="mediaDetails" title={[info.mime, ...details, formatBytes(info.size)].join(" · ")}>
    <Glyph name={video ? "movie" : "music"} />
    <b>{info.extension.toUpperCase()}</b>
    {details.map((d, i) => <span className={i ? "mediaSecondary" : ""} key={d}>{d}</span>)}
    <span className="mediaFileSize">{formatBytes(info.size)}</span>
  </div>;
}

const MediaViewer = React.forwardRef<MediaViewerHandle, Props>(function MediaViewer(
  { path, root, target, session, onOpen, onOpenBytes }, ref,
) {
  const container = React.useRef<HTMLDivElement>(null);
  const surface = React.useRef<HTMLDivElement>(null);
  const timeline = React.useRef<TimelineHandle>(null);
  const player = React.useRef<NativePlayer | null>(null);
  const local = React.useRef<MediaSession>({});
  const opened = React.useRef(onOpen);
  opened.current = onOpen;
  const [info, setInfo] = React.useState<MediaInfo | null>(null);
  const [state, setState] = React.useState<Snapshot | null>(null);
  const [error, setError] = React.useState("");
  const [retry, setRetry] = React.useState(0);
  const [expanded, setExpanded] = React.useState(false);

  function restoreInline(el: HTMLElement) {
    if (!el.hasAttribute("popover")) return;
    el.hidePopover();
    // Let the browser finish removing the top layer before reusing this
    // size container inline. Chromium can otherwise leave its children
    // at zero size. Only flush layout on this transition.
    void el.offsetWidth;
    el.removeAttribute("popover");
    setExpanded(false);
  }

  React.useLayoutEffect(() => {
    const el = container.current!;
    setError("");
    setInfo(null);
    setState(null);
    let last = "";
    const client = new NativePlayer({ path, root, target }, session ?? local.current, {
      onOpen(file) {
        setInfo(file);
        opened.current(file);
      },
      onHide() { restoreInline(el); },
      onState(s, clockSample) {
        if (clockSample) timeline.current?.update(s);
        const signature = [s.width, s.height, s.duration, s.ready, s.waiting, s.playing, s.ended, s.canStep, s.fps,
          s.frameCount, s.settings.volume, s.settings.muted, s.settings.speed, s.settings.repeat,
          target ? s.fetched : 0, ...s.buffered].join("/");
        if (signature !== last) {
          last = signature;
          setState(s);
        }
      },
      onError: setError,
    });
    player.current = client;
    if (typeof ref === "function") ref(client);
    else if (ref) ref.current = client;
    // A Canvas layout can mount several minimized files at once. Open
    // only visible slots, with no SSH traffic for the rest.
    let pending: IntersectionObserver | undefined;
    const attach = () => {
      if (player.current !== client || !surface.current) return;
      pending?.disconnect();
      void client.attach(el, surface.current);
    };
    queueMicrotask(() => {
      if (player.current !== client) return;
      if (el.getClientRects().length && !el.closest("[hidden]")) return attach();
      pending = new IntersectionObserver(entries => {
        if (entries.some(e => e.isIntersecting)) attach();
      });
      pending.observe(el);
    });
    return () => {
      pending?.disconnect();
      client.dispose();
      player.current = null;
      if (typeof ref === "function") ref(null);
      else if (ref) ref.current = null;
    };
  }, [path, root, target, session, retry, ref]);

  function expand() {
    const el = container.current!;
    if (el.hasAttribute("popover")) {
      restoreInline(el);
    } else {
      el.setAttribute("popover", "manual");
      el.showPopover();
      setExpanded(true);
    }
    el.focus({ preventScroll: true });
  }

  function keyDown(e: React.KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey || e.nativeEvent.isComposing || e.defaultPrevented) return;
    if (expanded && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      expand();
      return;
    }
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
    const p = player.current;
    const s = p?.state;
    if (!p || !s?.duration || error) return;
    const { move, mute, volume } = controls(p, s.settings);
    switch (e.key.toLowerCase()) {
      case " ":
        if (e.target instanceof HTMLButtonElement) return;
        if (!e.repeat) p.send({ kind: "toggle" });
        break;
      case "k": if (!e.repeat) p.send({ kind: "toggle" }); break;
      case "j": move(-1, false); break;
      case "l": move(1, false); break;
      case "arrowleft": case ",": move(-1, s.canStep && !e.shiftKey); break;
      case "arrowright": case ".": move(1, s.canStep && !e.shiftKey); break;
      case "arrowup": volume(s.settings.volume + 0.05); break;
      case "arrowdown": volume(s.settings.volume - 0.05); break;
      case "m": if (!e.repeat) mute(); break;
      case "home": p.send({ kind: "seek", time: 0 }); break;
      case "end": p.send({ kind: "seek", time: s.duration }); break;
      case "f": if (!e.repeat && container.current?.showPopover) expand(); break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  const name = path.split("/").pop() || path;
  const video = state?.ready ? state.width > 0 : info?.video ?? mediaKind(path) === "video";
  const loaded = !!state?.ready;
  return <div className="mediaViewer" ref={container} tabIndex={0} role={expanded ? "dialog" : "group"}
    aria-label={`Media player for ${name}`} onKeyDown={keyDown}
    onPointerDown={e => {
      if (e.button === 0 && !(e.target as Element).closest("input,select")) e.currentTarget.focus({ preventScroll: true });
    }}>
    <div className="mediaHeading">
      {info ? <Details info={info} state={state} video={video} /> :
        <div className="mediaDetails"><Glyph name={video ? "movie" : "music"} /><b>{video ? "Video" : "Audio"}</b></div>}
      <span className="mediaWait">{state?.waiting && loaded &&
        <i className="mediaLoading" role="status" aria-label="Buffering" />}</span>
      {target != null && <span className="mediaRemote"
        title={state ? `${formatBytes(state.fetched)} fetched · ${state.reads} SSH reads · ${state.hits} cache hits` : "Streaming over SSH"}>
        <span>SSH</span>{state && <small>{formatBytes(state.fetched)} read</small>}
      </span>}
      {typeof HTMLElement.prototype.showPopover === "function" &&
        <Tool label={expanded ? "Exit expanded view" : "Expand player"} keys={expanded ? "Esc" : "F"}
          glyph={expanded ? "shrink" : "expand"} action={expand} />}
    </div>
    <div className="mediaBody">
      <div ref={surface} className="mediaSurface" hidden={!video || !!error || !loaded}
        onClick={() => { if (loaded) player.current?.send({ kind: "toggle" }); }} />
      {!video && info && loaded && !error && <AudioCard info={info} name={name} playing={state.playing} />}
      {!loaded && !error && <div className="mediaOpening" role="status">
        <i className="mediaLoading" />{target != null ? "Opening SSH stream…" : "Opening media…"}
      </div>}
      {error && <div className="mediaProblem" role="alert">
        <strong title={name}>Couldn’t play {name}</strong>
        <span>{error === "Cannot Open" ? "macOS couldn’t decode this format or codec." : error}</span>
        <div>
          <button type="button" className="btn" onClick={() => setRetry(n => n + 1)}>Retry</button>
          <button type="button" className="btn" onClick={onOpenBytes}>Open bytes</button>
        </div>
      </div>}
    </div>
    {loaded && !error && player.current && <div className="mediaFooter">
      <Timeline ref={timeline} player={player.current} duration={state.duration} frames={state.frameCount} buffered={state.buffered} />
      <Controls player={player.current} state={state} />
    </div>}
  </div>;
});

export default MediaViewer;
