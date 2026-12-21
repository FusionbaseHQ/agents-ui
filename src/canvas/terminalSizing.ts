export type TerminalMode = "scale" | "reflow";
export type TerminalSizing = { terminalMode?: TerminalMode; fontOffset?: number };

export function clampOffset(value: number) {
  return Math.max(-6, Math.min(16, Math.round(value)));
}

// Measure the content box in screen pixels. Derive a logical size first so
// zooming the camera never gets counted twice. A monospace cell is roughly
// 0.6 em wide. Favor 90 columns, easing toward a readable floor in small tiles.
export function terminalFontSize(
  width: number, height: number, zoom: number, mode: TerminalMode, offset: number,
) {
  const logicalWidth = width / zoom;
  const logicalHeight = height / zoom;
  const byWidth = logicalWidth / 54;
  const byHeight = logicalHeight / (24 * 1.2);
  const floor = 15 + Math.max(0, logicalWidth - 480) / 165 + Math.max(0, logicalHeight - 320) / 365;
  const adaptive = Math.min(48, Math.max(floor, 0.85 * byWidth + 0.15 * byHeight));
  const size = mode === "scale" ? adaptive : 15;
  return Math.max(9, Math.round((size + clampOffset(offset)) * zoom));
}
