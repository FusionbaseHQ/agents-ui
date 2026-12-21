// Keep the eager file classifier tiny. The player and timing code load on demand.
const video = /\.(mp4|m4v|mov|qt|webm|mkv|ogv|avi|mpg|mpeg|3gp)$/i;
const audio = /\.(mp3|m4a|m4b|aac|wav|wave|aiff?|aifc|caf|flac|oga|ogg|opus|weba)$/i;

export function mediaKind(path: string) {
  return video.test(path) ? "video" : audio.test(path) ? "audio" : null;
}

export type MediaInfo = {
  id: string;
  size: number;
  extension: string;
  mime: string;
  video: boolean;
  tags: {
    title: string | null;
    album: string | null;
    artist: string | null;
    sampleRate: number | null;
    channels: number | null;
  };
};

export type Settings = { volume: number; muted: boolean; speed: number; repeat: boolean };
export type MediaSession = { time?: number; settings?: Settings };
type Traffic = { fetched: number; reads: number; hits: number };

export type MediaSummary = {
  kind: "audio" | "video";
  time: number;
  duration: number;
  playing: boolean;
  width: number;
  height: number;
  frame: number | null;
  frameCount: number | null;
  fps: number | null;
  tags: MediaInfo["tags"];
  stream: Traffic | null;
};

export type Snapshot = Omit<MediaSummary, "kind" | "tags" | "stream"> & Traffic & {
  revision: number;
  ready: boolean;
  upcoming: number[];
  waiting: boolean;
  seeking: boolean;
  ended: boolean;
  settings: Settings;
  buffered: [number, number][];
  canStep: boolean;
  error: string | null;
};

export type Command =
  | { kind: "toggle" | "pause" }
  | { kind: "seek" | "scrub" | "timecode"; time: number }
  | { kind: "frame"; number: number }
  | { kind: "step"; direction: 1 | -1 }
  | { kind: "skip"; seconds: number }
  | { kind: "settings"; value: Settings };

export type MediaViewerHandle = {
  path: string;
  target: string | null;
  loaded: boolean;
  error: string | null;
  summary: () => MediaSummary | null;
  readyForCapture: () => boolean;
  capture: (width: number, height: number) => Promise<{
    data: string; width: number; height: number; sourceWidth: number; sourceHeight: number;
  }>;
};
