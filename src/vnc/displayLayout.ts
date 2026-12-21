import type RFB from "@novnc/novnc/core/rfb.js";
import type { Size, WindowRect } from "../canvas/windowGeometry";

export type SplitMode = "auto" | 1 | 2 | 3;
export type ScreenLayout = Size & { screens: WindowRect[] };

export function parseScreens(data: Uint8Array, width: number, height: number): WindowRect[] {
  const count = data[0];
  if (!count || data.length < 4 + count * 16) return [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const screens: WindowRect[] = [];
  for (let i = 0; i < count; i++) {
    // Four header bytes followed by id, x, y, width, height and flags.
    const offset = 8 + i * 16;
    const screen = {
      x: view.getUint16(offset),
      y: view.getUint16(offset + 2),
      width: view.getUint16(offset + 4),
      height: view.getUint16(offset + 6),
    };
    if (!screen.width || !screen.height || screen.x + screen.width > width || screen.y + screen.height > height) {
      return [];
    }
    // A mirror is one viewport. Reject inconsistent, partially overlapping layouts.
    if (screens.some((s) => sameRect(s, screen))) continue;
    if (screens.some((s) => s.x < screen.x + screen.width && screen.x < s.x + s.width &&
        s.y < screen.y + screen.height && screen.y < s.y + s.height)) return [];
    screens.push(screen);
  }
  return screens.sort((a, b) => a.x - b.x || a.y - b.y);
}

function sameRect(a: WindowRect, b: WindowRect) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function sameLayout(previous: ScreenLayout | null, next: ScreenLayout): boolean {
  return previous !== null && previous.width === next.width && previous.height === next.height &&
    previous.screens.length === next.screens.length && previous.screens.every((s, i) => sameRect(s, next.screens[i]));
}

export function displaysFor(frame: Size, layout: ScreenLayout | null, mode: SplitMode): WindowRect[] {
  const { width, height } = frame;
  if (mode === "auto" && layout && layout.width === width && layout.height === height && layout.screens.length > 1) {
    return layout.screens;
  }
  // ARD can report just one logical desktop. Only infer common side-by-side
  // 16:9 and 16:10 arrangements. Leave ordinary 21:9 ultrawides intact.
  const count = mode === "auto"
    ? [2, 3].find((n) => [16 / 9, 16 / 10].some((ratio) => Math.abs(width / height / n - ratio) < 0.025)) ?? 1
    : Math.min(mode, width);
  return Array.from({ length: count }, (_, i) => {
    const x = Math.floor(width * i / count);
    return { x, y: 0, width: Math.floor(width * (i + 1) / count) - x, height };
  });
}

// The bundled noVNC discards the geometry in ExtendedDesktopSize. Peek at
// complete descriptors without consuming any bytes or changing its decoder.
// Keep the dependency on these internals scoped to this RFB instance.
type DesktopDecoder = {
  _handleExtendedDesktopSize: () => boolean;
  _FBU: WindowRect;
  _sock: { rQlen: number; rQpeek8(): number; rQslice(start: number, end: number): Uint8Array };
};

export function observeScreenLayout(rfb: RFB, onLayout: (layout: ScreenLayout) => void) {
  const decoder = rfb as unknown as Partial<DesktopDecoder>;
  const decode = decoder._handleExtendedDesktopSize;
  const sock = decoder._sock;
  if (!decode || !sock?.rQslice || !sock.rQpeek8) return;
  decoder._handleExtendedDesktopSize = function () {
    const rect = decoder._FBU;
    if (!rect || sock.rQlen < 4 || (rect.x === 1 && rect.y !== 0)) return decode.call(rfb);
    const length = 4 + sock.rQpeek8() * 16;
    if (sock.rQlen < length) return decode.call(rfb);
    const { width, height } = rect;
    const screens = parseScreens(sock.rQslice(0, length), width, height);
    // noVNC may issue a single-screen resize inside the first decode.
    if (screens.length > 1) rfb.resizeSession = false;
    const done = decode.call(rfb);
    if (done) onLayout({ width, height, screens });
    return done;
  };
  return () => { decoder._handleExtendedDesktopSize = decode; };
}

export function framebufferPoint(
  screen: WindowRect, bounds: Pick<DOMRect, "left" | "top" | "width" | "height">, clientX: number, clientY: number,
) {
  if (!bounds.width || !bounds.height) return null;
  const x = Math.floor((clientX - bounds.left) * screen.width / bounds.width);
  const y = Math.floor((clientY - bounds.top) * screen.height / bounds.height);
  return {
    x: screen.x + Math.max(0, Math.min(screen.width - 1, x)),
    y: screen.y + Math.max(0, Math.min(screen.height - 1, y)),
  };
}
