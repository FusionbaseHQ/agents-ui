import React from "react";
import { Icon } from "../../components/Icon";
import type { NativePlayer } from "./NativePlayer";
import type { Settings, Snapshot } from "./types";
import { clamp } from "./timecode";

const paths = {
  movie: "M3 4h18v16H3z M7 4v16 M17 4v16 M3 9h4m10 0h4M3 15h4m10 0h4M7 12h10",
  music: "M9 17V5l11-2v12 M9 9l11-2 M9 17a3.5 2.8 0 1 1-7 0 3.5 2.8 0 0 1 7 0 M20 15a3.5 2.8 0 1 1-7 0 3.5 2.8 0 0 1 7 0",
  expand: "M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5",
  shrink: "M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5",
  previous: "M5 5v14 M19 5 8.5 12 19 19Z",
  next: "M19 5v14 M5 5 15.5 12 5 19Z",
  rewind: "M2 12 11 5v14ZM12 12 21 5v14Z",
  forward: "M22 12 13 5v14ZM12 12 3 5v14Z",
  play: "M6 4v16l13-8Z",
  pause: "M6 5h4v14H6z M14 5h4v14h-4z",
  sound: "M3 9h4l5-4v14l-5-4H3Z M16 9a5 5 0 0 1 0 6 M19 5a10 10 0 0 1 0 14",
  silent: "M3 9h4l5-4v14l-5-4H3Z M16 9l6 6m0-6-6 6",
  repeat: "M4 11V8a2 2 0 0 1 2-2h13m-3-3 3 3-3 3 M20 13v3a2 2 0 0 1-2 2H5m3-3-3 3 3 3",
};

export function Glyph({ name }: { name: keyof typeof paths }) {
  const fill = name === "play" || name === "pause";
  return <svg viewBox="0 0 24 24" fill={fill ? "currentColor" : "none"} stroke="currentColor"
    strokeWidth={fill ? 1 : 1.8} strokeLinecap="round" strokeLinejoin="round" width={18} height={18} aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}

type ButtonProps = {
  label: string;
  glyph: keyof typeof paths;
  action: () => void;
  pressed?: boolean;
  className?: string;
  keys?: string;
};

export function Tool({ label, glyph, action, pressed, className = "", keys }: ButtonProps) {
  return <button type="button" className={`iconBtn ${className}`} title={keys ? `${label} (${keys})` : label}
    aria-label={label} aria-pressed={pressed} onClick={action}>
    <Glyph name={glyph} />
  </button>;
}

const rates = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
export function controls(player: NativePlayer, value: Settings) {
  const change = (patch: Partial<Settings>) =>
    player.send({ kind: "settings", value: { ...value, ...patch } });
  const volume = (v: number) => change({ volume: clamp(v, 0, 1), muted: v <= 0 });
  const mute = () => value.muted || !value.volume
    ? change({ muted: false, volume: value.volume || 0.75 }) : change({ muted: true });
  const move = (direction: 1 | -1, step: boolean) => step
    ? player.send({ kind: "step", direction })
    : player.send({ kind: "skip", seconds: direction * 5 });
  return { change, volume, mute, move };
}

export function Controls({ player, state: s }: { player: NativePlayer; state: Snapshot }) {
  const { settings } = s;
  const { change, volume, mute, move } = controls(player, settings);
  const silent = settings.muted || settings.volume === 0;
  return <div className="mediaControls">
    <div className="mediaVolume">
      <Tool label={silent ? "Unmute" : "Mute"} keys="M" action={mute} glyph={silent ? "silent" : "sound"} />
      <input type="range" min={0} max={100} value={silent ? 0 : Math.round(settings.volume * 100)}
        style={{ "--volume": (silent ? 0 : settings.volume * 100) + "%" } as React.CSSProperties}
        title="Volume" aria-label="Volume" onChange={e => volume(Number(e.target.value) / 100)} />
    </div>
    <div className="mediaTransport">
      <Tool label="Back 5 seconds" glyph="rewind" keys="J" className={s.canStep ? "mediaSkip" : ""} action={() => move(-1, false)} />
      {s.canStep && <Tool label="Previous frame" keys="←" glyph="previous" action={() => move(-1, true)} />}
      <Tool label={s.playing ? "Pause" : s.ended ? "Replay" : "Play"} keys="Space" glyph={s.playing ? "pause" : "play"}
        action={() => player.send({ kind: "toggle" })} className="mediaPlay" />
      {s.canStep && <Tool label="Next frame" keys="→" glyph="next" action={() => move(1, true)} />}
      <Tool label="Forward 5 seconds" glyph="forward" keys="L" className={s.canStep ? "mediaSkip" : ""} action={() => move(1, false)} />
    </div>
    <div className="mediaOptions">
      <Tool label="Loop" glyph="repeat" pressed={settings.repeat} action={() => change({ repeat: !settings.repeat })} />
      <label className="mediaRate" title="Playback speed">
        <span aria-hidden="true">{settings.speed}×</span>
        <Icon name="chevron-down" />
        <select aria-label="Playback speed" value={settings.speed} onChange={e => change({ speed: Number(e.target.value) })}>
          {rates.map(n => <option key={n} value={n}>{n}×</option>)}
        </select>
      </label>
    </div>
  </div>;
}
