export type Size = { width: number; height: number };
export type WindowRect = Size & { x: number; y: number };
export const resizeEdges = ["n", "ne", "e", "se", "s", "sw", "w", "nw"] as const;
export type WindowAction = "move" | (typeof resizeEdges)[number];

// Position and size are rounded independently. A move at fractional zoom
// must never change the terminal width and trigger a PTY resize.
export function projectRect(rect: WindowRect, zoom: number): WindowRect {
  const x = Math.round(rect.x * zoom);
  const y = Math.round(rect.y * zoom);
  return {
    x, y,
    width: Math.round(rect.width * zoom),
    height: Math.round(rect.height * zoom),
  };
}

const minWidth = 320;
const minHeight = 220;
// Keep the exterior resize handles inside the pane, even when flush to an edge.
const gutter = 5;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function windowRect(pane: Size, preferred: WindowRect | null, maximized: boolean): WindowRect {
  if (maximized) return { x: 0, y: 0, ...pane };
  const maxWidth = Math.max(0, pane.width - 2 * gutter);
  const maxHeight = Math.max(0, pane.height - 2 * gutter);
  const width = Math.min(maxWidth, Math.max(minWidth, preferred?.width ?? Math.round(pane.width * 0.94)));
  const height = Math.min(maxHeight, Math.max(minHeight, preferred?.height ?? Math.round(pane.height * 0.94)));
  return {
    x: clamp(preferred?.x ?? Math.round((pane.width - width) / 2), gutter, pane.width - width - gutter),
    y: clamp(preferred?.y ?? Math.round((pane.height - height) / 2), gutter, pane.height - height - gutter),
    width,
    height,
  };
}

export function dragRect(pane: Size | null, start: WindowRect, action: WindowAction, dx: number, dy: number): WindowRect {
  const box = pane ? windowRect(pane, start, false) : start;
  if (action === "move") {
    const moved = { ...box, x: start.x + dx, y: start.y + dy };
    return pane ? windowRect(pane, moved, false) : moved;
  }
  // Clamp the moving edge, keeping its opposite edge anchored.
  let { x, y } = box;
  let right = x + box.width;
  let bottom = y + box.height;
  const w = Math.min(box.width, minWidth);
  const h = Math.min(box.height, minHeight);
  if (action.includes("w")) x = clamp(start.x + dx, pane ? gutter : -Infinity, right - w);
  if (action.includes("n")) y = clamp(start.y + dy, pane ? gutter : -Infinity, bottom - h);
  if (action.includes("e")) right = clamp(start.x + start.width + dx, x + w, pane ? pane.width - gutter : Infinity);
  if (action.includes("s")) bottom = clamp(start.y + start.height + dy, y + h, pane ? pane.height - gutter : Infinity);
  return { x, y, width: right - x, height: bottom - y };
}

export type DisplayPlacement = { index: number; count: number; aspect: number; gridAspect: number; tiled: boolean };

// The stage sits inside a 1px frame, below a 37px toolbar.
const chromeWidth = 2;
const chromeHeight = 39;
const displayTitleWidth = 84;
// The project canvas has a taller 43px bar and two border pixels.
export const projectChrome = 45;

export function fitDisplay(width: number, height: number, aspect: number, chrome = chromeHeight) {
  const w = Math.max(0, Math.min(width - chromeWidth, (height - chrome) * aspect));
  return { width: Math.round(w) + chromeWidth, height: Math.round(w / aspect) + chrome };
}

function displaySlot(pane: Size, { index, count, gridAspect, tiled }: DisplayPlacement): WindowRect {
  if (!tiled) {
    // Keep every title bar reachable while giving the front display most of the pane.
    const dx = Math.min(72, Math.floor(pane.width * 0.18 / Math.max(1, count - 1)));
    const dy = Math.min(60, Math.floor(pane.height * 0.24 / Math.max(1, count - 1)));
    const width = pane.width - 2 * gutter - dx * (count - 1);
    const height = pane.height - 2 * gutter - dy * (count - 1);
    return { x: gutter + index * dx, y: gutter + index * dy, width, height };
  }
  // Choose the grid with the largest fitted image instead of always using a row.
  let columns = 1;
  let best = -1;
  for (let n = 1; n <= count; n++) {
    const candidate = fitDisplay(pane.width / n - 2 * gutter, pane.height / Math.ceil(count / n) - 2 * gutter, gridAspect);
    // Break ties in favor of fewer rows so even a title-only strip fits.
    if (candidate.width >= best) {
      best = candidate.width;
      columns = n;
    }
  }
  const cellW = pane.width / columns;
  const cellH = pane.height / Math.ceil(count / columns);
  const row = Math.floor(index / columns);
  const items = Math.min(columns, count - row * columns);
  return {
    x: Math.round((index % columns + (columns - items) / 2) * cellW) + gutter,
    y: Math.round(row * cellH) + gutter,
    width: Math.floor(cellW) - 2 * gutter,
    height: Math.floor(cellH) - 2 * gutter,
  };
}

export function displayRect(pane: Size, placement: DisplayPlacement, preferred: WindowRect | null): WindowRect {
  const slot = preferred ?? displaySlot(pane, placement);
  const size = fitDisplay(
    Math.min(slot.width, pane.width - 2 * gutter),
    Math.min(preferred ? Infinity : slot.height, pane.height - 2 * gutter), placement.aspect,
  );
  // A short split can leave less height than the toolbar in a cascade.
  // Tile the captions temporarily and let the display fit inside the
  // remaining space. Keep the preferred geometry for a larger pane.
  if (size.width < displayTitleWidth) {
    const tile = displaySlot(pane, { ...placement, tiled: true });
    const image = fitDisplay(tile.width, tile.height, placement.aspect);
    const width = Math.max(0, Math.min(tile.width, Math.max(displayTitleWidth, image.width)));
    const height = Math.max(0, Math.min(tile.height, image.height));
    return {
      width, height,
      x: tile.x + Math.round((tile.width - width) / 2),
      y: tile.y + Math.round((tile.height - height) / 2),
    };
  }
  return {
    ...size,
    x: clamp(preferred?.x ?? slot.x + Math.round((slot.width - size.width) / 2), gutter, pane.width - gutter - size.width),
    y: clamp(preferred?.y ?? slot.y + Math.round((slot.height - size.height) / 2), gutter, pane.height - gutter - size.height),
  };
}

export function dragDisplay(
  pane: Size | null, start: WindowRect, action: WindowAction, dx: number, dy: number, aspect: number,
): WindowRect {
  if (action === "move") {
    if (!pane) return { ...start, x: start.x + dx, y: start.y + dy };
    return {
      ...start,
      x: clamp(start.x + dx, gutter, pane.width - start.width - gutter),
      y: clamp(start.y + dy, gutter, pane.height - start.height - gutter),
    };
  }
  const west = action.includes("w");
  const north = action.includes("n");
  const dw = west ? -dx : action.includes("e") ? dx : 0;
  const dh = north ? -dy : action.includes("s") ? dy : 0;
  const delta = Math.abs(dw) >= Math.abs(dh * aspect) ? dw : dh * aspect;
  const maxWidth = pane ? (west ? start.x + start.width : pane.width - start.x) - gutter : Infinity;
  const maxHeight = pane ? (north ? start.y + start.height : pane.height - start.y) - gutter : Infinity;
  const requested = Math.max(Math.min(start.width, minWidth), start.width + delta);
  const { width, height } = fitDisplay(Math.min(maxWidth, requested), maxHeight, aspect, pane ? chromeHeight : projectChrome);
  if (pane && width < Math.min(start.width, displayTitleWidth)) return start;
  return {
    x: west ? start.x + start.width - width : start.x,
    y: north ? start.y + start.height - height : start.y,
    width, height,
  };
}
