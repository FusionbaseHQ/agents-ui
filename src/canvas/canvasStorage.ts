import { clampOffset, type TerminalSizing } from "./terminalSizing";
import { safeStorageSetItem } from "../utils/appStorage";
import { repairLinks } from "./clusters";
import { isWidgetType, widgets } from "./widgetRegistry";
import { canvasVersion, isShown, targetKey, type Camera, type CanvasItem, type CanvasView, type ProjectCanvas } from "./projectCanvas";

// Keep the original key so unsynced v1 caches participate in timestamp comparison.
const prefix = "agents-ui-project-canvas-v1-";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function coordinate(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER;
}
function parseItem(value: unknown): CanvasItem | null {
  if (!record(value)) return null;
  const { type, targetId, displayIndex, x, y, width, height, zIndex, visible, minimized } = value;
  if (!isWidgetType(type) || typeof targetId !== "string" || !targetId ||
      !coordinate(x) || !coordinate(y) || !coordinate(width) || !coordinate(height) ||
      width <= 0 || height <= 0 || !coordinate(zIndex)) return null;
  const index = type === "vnc-display" && coordinate(displayIndex) && Number.isInteger(displayIndex) && displayIndex >= 0 && displayIndex < 255
    ? displayIndex : undefined;
  if (type === "vnc-display" && index == null) return null;
  const target = { type, targetId, displayIndex: index } as const;
  const sizing: TerminalSizing = {};
  if (type === "terminal") {
    if (value.terminalMode === "scale" || value.terminalMode === "reflow") sizing.terminalMode = value.terminalMode;
    if (coordinate(value.fontOffset)) sizing.fontOffset = clampOffset(value.fontOffset);
  }
  const descriptor = widgets[type];
  const settings = descriptor.session ? {} : descriptor.parse(value);
  const links: Pick<CanvasItem, "parentId" | "linkMeta" | "linkedHidden"> = {};
  if (typeof value.linkedHidden === "boolean") links.linkedHidden = value.linkedHidden;
  if (typeof value.parentId === "string" && value.parentId) {
    links.parentId = value.parentId;
    const meta = record(value.linkMeta) ? value.linkMeta : {};
    const side = meta.dockedSide;
    links.linkMeta = { followMove: meta.followMove !== false, cascadeHide: true };
    if (side === "left" || side === "right" || side === "top" || side === "bottom") links.linkMeta.dockedSide = side;
  }
  return { ...target, ...settings, ...sizing, ...links, itemId: targetKey(target), x, y, width, height, zIndex, visible: visible !== false, minimized: minimized === true };
}

// The backend round-trips the versioned payload. Validate individual layouts
// here so damaged camera data cannot make the rest of a project unloadable.
export function parseCanvas(value: unknown): ProjectCanvas | undefined {
  if (!record(value) || (value.schemaVersion !== 1 && value.schemaVersion !== canvasVersion) || !Array.isArray(value.canvases)) return;
  const canvases: CanvasView[] = [];
  for (const raw of value.canvases) {
    if (!record(raw) || typeof raw.id !== "string" || !raw.id || canvases.some((c) => c.id === raw.id) ||
        typeof raw.name !== "string" || !Array.isArray(raw.items)) continue;
    const { panX, panY, zoom, overview } = record(raw.camera) ? raw.camera : {};
    let camera: Camera = coordinate(panX) && coordinate(panY) && coordinate(zoom) && zoom > 0 && zoom <= 4
      ? { panX, panY, zoom } : { panX: 0, panY: 0, zoom: 1 };
    const seen = new Set<string>();
    const items: CanvasItem[] = [];
    for (const row of raw.items) {
      const item = parseItem(row);
      if (item && !seen.has(item.itemId)) {
        seen.add(item.itemId);
        items.push(item);
      }
    }
    // Older automatic tiling could write an unreadably small camera. Keep
    // every world rectangle, including a deliberate new Fit All overview.
    if (camera.zoom < 0.5) {
      if (overview === true) camera.overview = true;
      else {
        const front = items.filter(isShown).sort((a, b) => b.zIndex - a.zIndex)[0];
        camera = { zoom: 1, panX: front ? 16 - front.x : 0, panY: front ? 16 - front.y : 0 };
      }
    }
    canvases.push({ id: raw.id, name: raw.name.trim() || "Workspace", camera, items: repairLinks(items) });
  }
  if (!canvases.length) return;
  const active = canvases.find((c) => c.id === value.activeCanvasId) ?? canvases[0];
  const splits = record(value.splits) ? Object.fromEntries(Object.entries(value.splits).filter(
    ([, mode]) => mode === 1 || mode === 2 || mode === 3 || mode === "auto",
  )) as ProjectCanvas["splits"] : undefined;
  return { schemaVersion: canvasVersion, canvases, activeCanvasId: active.id, enabled: value.enabled === true,
    updatedAt: coordinate(value.updatedAt) ? value.updatedAt : 0, splits };
}

export function loadCanvas(projectId: string, disk: unknown): ProjectCanvas | undefined {
  const saved = parseCanvas(disk);
  try {
    const cached = parseCanvas(JSON.parse(localStorage.getItem(prefix + projectId) ?? "null"));
    if (cached && (!saved || cached.updatedAt > saved.updatedAt)) return cached;
  } catch { /* The disk snapshot remains available without browser storage. */ }
  return saved;
}

export function cacheCanvas(projectId: string, state: ProjectCanvas, onQuota: (key: string) => void) {
  safeStorageSetItem(prefix + projectId, JSON.stringify(state), onQuota);
}

export function dropCanvasCache(projectId: string) {
  try { localStorage.removeItem(prefix + projectId); } catch { /* best effort */ }
}
