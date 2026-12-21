import React from "react";
import { clamp, frameAt, parseTimecode, timecode } from "./timecode";
import type { NativePlayer } from "./NativePlayer";
import type { Snapshot } from "./types";

export type TimelineHandle = { update: (s: Snapshot) => void };

// Keep text nodes stable. Replacing them every presentation tick also
// wakes the workspace observers responsible for native window occlusion.
function label(el: HTMLSpanElement | null, value: string) {
  if (!el) return;
  if (!el.firstChild) el.textContent = value;
  else if (el.firstChild.nodeValue !== value) el.firstChild.nodeValue = value;
}

type Props = {
  player: NativePlayer;
  duration: number;
  frames: number | null;
  buffered: [number, number][];
};

export const Timeline = React.forwardRef<TimelineHandle, Props>(function Timeline(
  { player, duration, frames, buffered }, ref,
) {
  const track = React.useRef<HTMLDivElement>(null);
  const elapsed = React.useRef<HTMLSpanElement>(null);
  const number = React.useRef<HTMLSpanElement>(null);
  const tooltip = React.useRef<HTMLSpanElement>(null);
  const pointer = React.useRef<{ id: number; time: number } | null>(null);
  const [editing, setEditing] = React.useState<"time" | "frame" | null>(null);
  const hours = duration >= 3600;

  // Keep the readout and playhead in lockstep without rerendering the editor.
  React.useLayoutEffect(() => {
    let raf = 0;
    const paint = (time: number, frame: number | null) => {
      const t = timecode(time, hours);
      label(elapsed.current, t);
      label(number.current, frame == null ? "–" : String(frame));
      const el = track.current;
      if (!el) return;
      el.style.setProperty("--played", (100 * time / duration) + "%");
      el.setAttribute("aria-valuenow", time.toFixed(3));
      el.setAttribute("aria-valuetext", t);
    };
    function update(s: Snapshot) {
      cancelAnimationFrame(raf);
      if (pointer.current) {
        if (s.frame != null) label(number.current, String(s.frame));
        return;
      }
      const start = performance.now();
      function tick() {
        if (pointer.current) return;
        // Interpolate the UI only, never seek or drive the native clock.
        const dt = s.playing && !s.waiting ? (performance.now() - start) / 1000 : 0;
        const t = Math.min(duration, s.time + Math.min(dt, 0.2) * s.settings.speed);
        paint(t, frameAt(s.frame, s.upcoming, t));
        if (s.playing && !s.waiting && dt < 0.2) raf = requestAnimationFrame(tick);
      }
      tick();
    }
    const handle = { update };
    if (typeof ref === "function") ref(handle);
    else if (ref) ref.current = handle;
    if (player.state) update(player.state);
    return () => {
      cancelAnimationFrame(raf);
      if (typeof ref === "function") ref(null);
      else if (ref) ref.current = null;
    };
  }, [player, ref, hours, duration, frames, editing]);

  function hover(x: number) {
    const rect = track.current!.getBoundingClientRect();
    const fraction = clamp((x - rect.left) / Math.max(1, rect.width), 0, 1);
    const time = fraction * duration;
    if (!pointer.current) label(tooltip.current, timecode(time, hours));
    return time;
  }

  function drag(time: number) {
    if (!pointer.current) return;
    pointer.current.time = time;
    const el = track.current!;
    el.style.setProperty("--played", (time / duration * 100) + "%");
    el.setAttribute("aria-valuenow", time.toFixed(3));
    const code = timecode(time, hours);
    el.setAttribute("aria-valuetext", code);
    label(elapsed.current, code);
    player.scrub(time);
  }

  function finish(event: React.PointerEvent) {
    if (pointer.current?.id !== event.pointerId) return;
    const time = event.type === "pointerup" ? hover(event.clientX) : pointer.current.time;
    pointer.current = null;
    track.current!.removeAttribute("data-drag");
    if (tooltip.current) tooltip.current.textContent = "";
    player.send({ kind: "seek", time });
  }

  function editInput(which: "time" | "frame") {
    const state = player.state;
    const value = which === "time" ? timecode(state?.time ?? 0, hours) : String(state?.frame ?? 1);
    return <input className="mediaJump" autoFocus defaultValue={value} inputMode={which === "frame" ? "numeric" : "text"}
      aria-label={which === "time" ? "Go to time" : "Go to frame"}
      onFocus={e => e.currentTarget.select()}
      onInput={e => e.currentTarget.removeAttribute("aria-invalid")}
      onBlur={() => setEditing(null)}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key !== "Escape" && e.key !== "Enter") return;
        e.preventDefault();
        if (e.key === "Enter") {
          const text = e.currentTarget.value.trim();
          const time = parseTimecode(text);
          if (which === "time" && time != null) player.send({ kind: "timecode", time: clamp(time, 0, duration) });
          else if (which === "frame" && frames && /^\d+$/.test(text)) {
            player.send({ kind: "frame", number: clamp(Number(text), 1, frames) });
          } else {
            e.currentTarget.setAttribute("aria-invalid", "true");
            e.currentTarget.select();
            return;
          }
        }
        setEditing(null);
        track.current?.focus({ preventScroll: true });
      }} />;
  }

  return <>
    <div className="mediaReadout" data-hours={hours || undefined}>
      <div>
        {editing === "time" ? editInput("time") :
          <button type="button" aria-label="Go to time" title="Go to time (hh:mm:ss.mmm)" onClick={() => setEditing("time")}>
            <span ref={elapsed} />
          </button>}
        <span className="mediaTotal"> / {timecode(duration, hours, false)}</span>
      </div>
      <span className="mediaHintSlot" aria-hidden="true"><span className="mediaHint" ref={tooltip} /></span>
      {frames != null && <div>
        {editing === "frame" ? editInput("frame") :
          <button type="button" aria-label="Go to frame" title="Go to frame" onClick={() => setEditing("frame")}>
            <span className="mediaFrameWord">Frame </span><span className="mediaFrameHash">#</span><span ref={number} />
          </button>}
        <span className="mediaFrameTotal"> / {frames}</span>
      </div>}
    </div>
    <div className="mediaTrack" tabIndex={0} role="slider" aria-label="Playback position"
      aria-valuemin={0} aria-valuemax={duration} ref={track}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0 || pointer.current) return;
        e.preventDefault();
        e.stopPropagation();
        e.currentTarget.dataset.pointerFocus = "true";
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.dataset.drag = "true";
        pointer.current = { id: e.pointerId, time: 0 };
        drag(hover(e.clientX));
      }}
      onPointerMove={e => {
        if (pointer.current?.id === e.pointerId) drag(hover(e.clientX));
        else if (!pointer.current) hover(e.clientX);
      }}
      onBlur={e => { delete e.currentTarget.dataset.pointerFocus; }}
      onKeyDown={e => { delete e.currentTarget.dataset.pointerFocus; }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
      <div className="mediaRail">
        {buffered.map(([start, end]) =>
          <span key={start} style={{ left: (100 * start / duration) + "%", width: (100 * (end - start) / duration) + "%" }} />)}
        <i />
      </div>
      <span className="mediaHandle" />
    </div>
  </>;
});
