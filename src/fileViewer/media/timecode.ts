export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function frameAt(frame: number | null, boundaries: readonly number[], time: number) {
  if (frame === null) return null;
  let offset = 0;
  while (offset < boundaries.length && boundaries[offset] <= time + 0.0000006) offset++;
  return frame + offset;
}

export function timecode(seconds: number, hours = seconds >= 3600, millis = true): string {
  if (!Number.isFinite(seconds)) return "–:––";
  const n = Math.round(Math.max(0, seconds) * 1000);
  const two = (x: number) => String(Math.floor(x)).padStart(2, "0");
  const h = Math.floor(n / 3600000);
  return (hours || h ? two(h) + ":" : "") + two((n / 60000) % 60) + ":" + two((n / 1000) % 60)
    + (millis ? "." + String(n % 1000).padStart(3, "0") : "");
}

export function parseTimecode(text: string): number | null {
  const match = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!match) return null;
  const [, h, m, s] = match;
  const seconds = Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s);
  return !Number.isFinite(seconds) || (h != null && Number(m) >= 60) || (m != null && Number(s) >= 60)
    ? null : seconds;
}
