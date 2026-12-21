import { isPanel, widgets, type PanelType, type WidgetSettings, type WidgetType } from "./widgetRegistry";
import { repairLinks, visibility, type LinkMeta } from "./clusters";
import { fitDisplay, projectChrome, projectRect, type Size, type WindowRect } from "./windowGeometry";
import type { TerminalSizing } from "./terminalSizing";
import type { SplitMode } from "../vnc/displayLayout";

export type Camera = { panX: number; panY: number; zoom: number; overview?: boolean };
export const canvasVersion = 2;
export type Point = { x: number; y: number };
export type Placement = Point & { viewId: string };
export type Target = { type: WidgetType; targetId: string; displayIndex?: number };
export type Resource = Target & { sessionId?: string; label: string; aspect?: number };
export type CanvasItem = Target & WindowRect & TerminalSizing & WidgetSettings & {
  parentId?: string;
  linkedHidden?: boolean;
  linkMeta?: LinkMeta;
  itemId: string;
  zIndex: number;
  visible: boolean;
  minimized: boolean;
};
export type CanvasView = { id: string; name: string; camera: Camera; items: CanvasItem[] };
export type ProjectCanvas = {
  schemaVersion: typeof canvasVersion;
  enabled: boolean;
  updatedAt: number;
  activeCanvasId: string;
  canvases: CanvasView[];
  splits?: Record<string, SplitMode>;
};
export type CanvasUpdate = (state: ProjectCanvas) => ProjectCanvas;
export type UpdateProjectCanvas = (projectId: string, update: CanvasUpdate) => void;

export const origin: Camera = { panX: 0, panY: 0, zoom: 1 };

export function defaultCanvas(): ProjectCanvas {
  return {
    schemaVersion: canvasVersion, enabled: false, updatedAt: 0, activeCanvasId: "default",
    canvases: [{ id: "default", name: "Default Workspace", camera: origin, items: [] }],
  };
}

export function targetKey(target: Target) {
  return target.type === "vnc-display" ? `vnc:${target.targetId}:${target.displayIndex ?? 0}` : `${target.type}:${target.targetId}`;
}

export function isShown(item: CanvasItem) {
  return item.visible && !item.minimized;
}

export function editView(state: ProjectCanvas, id: string, update: (view: CanvasView) => CanvasView) {
  const view = state.canvases.find((c) => c.id === id);
  if (!view) return state;
  const next = update(view);
  return next === view ? state : { ...state, canvases: state.canvases.map((c) => c === view ? next : c) };
}

export function removeTarget(state: ProjectCanvas, targetId: string): ProjectCanvas {
  const splits = { ...state.splits };
  delete splits[targetId];
  return { ...state, splits, canvases: state.canvases.map((view) => ({
    ...view, items: repairLinks(view.items.filter((item) => isPanel(item) || item.targetId !== targetId)),
  })) };
}

export function zoomAt(camera: Camera, zoom: number, x: number, y: number): Camera {
  zoom = Math.max(0.05, Math.min(4, zoom));
  const ratio = zoom / camera.zoom;
  return { zoom, ...(zoom < 0.5 && { overview: true }), panX: x - (x - camera.panX) * ratio, panY: y - (y - camera.panY) * ratio };
}

export function fitAll(viewport: Size, items: WindowRect[]): Camera {
  if (!items.length) return origin;
  const left = Math.min(...items.map((i) => i.x));
  const top = Math.min(...items.map((i) => i.y));
  const width = Math.max(...items.map((i) => i.x + i.width)) - left;
  const height = Math.max(...items.map((i) => i.y + i.height)) - top;
  const zoom = Math.min(1, Math.max(1, viewport.width - 40) / width, Math.max(1, viewport.height - 40) / height);
  return {
    zoom,
    ...(zoom < 0.5 && { overview: true }),
    panX: (viewport.width - width * zoom) / 2 - left * zoom,
    panY: (viewport.height - height * zoom) / 2 - top * zoom,
  };
}

export function offScreen(camera: Camera, viewport: Size, item: WindowRect) {
  // Match the independent rounding of the camera and window in WebKit.
  const rect = projectRect(item, camera.zoom);
  const left = Math.round(camera.panX) + rect.x;
  const top = Math.round(camera.panY) + rect.y;
  return left >= viewport.width || top >= viewport.height || left + rect.width <= 0 || top + rect.height <= 0;
}

function newItem({ type, targetId, displayIndex, aspect }: Resource, rect: WindowRect, zIndex: number): CanvasItem {
  const target = { type, targetId, displayIndex };
  const size = type === "vnc-display" ? fitDisplay(rect.width, rect.height, aspect ?? 16 / 9, projectChrome) : rect;
  return { ...target, itemId: targetKey(target), visible: true, minimized: false, zIndex,
    width: size.width, height: size.height, x: rect.x, y: rect.y };
}

// Tile at native size. Extra rows stay in world space, reachable by panning
// or explicitly choosing Fit All. A small viewport never shrinks the camera.
export function tile(view: CanvasView, resources: Resource[], viewport: Size, reset = false): CanvasView {
  const old = new Map(view.items.map((item) => [item.itemId, item]));
  const visible = visibility(view.items);
  const targets = resources.filter((r) => reset || !old.has(targetKey(r)) || visible.has(targetKey(r)));
  if (!targets.length) return view;
  const gap = 16;
  const availableWidth = viewport.width - gap;
  const maxColumns = Math.max(1, Math.floor(availableWidth / (450 + gap)));
  const ideal = Math.sqrt(targets.length * viewport.width / Math.max(1, viewport.height) / 1.55);
  const columns = Math.min(targets.length, maxColumns, Math.max(1, Math.round(ideal)));
  const rows = Math.ceil(targets.length / columns);
  const width = Math.max(320, Math.floor(availableWidth / columns) - gap);
  const height = Math.max(276, Math.floor((viewport.height - gap) / rows) - gap);
  // A row of widescreen displays may need less height. Give that space to
  // terminal rows instead of leaving a band of empty space above each Mac.
  const rowHeights = Array.from({ length: rows }, (_, row) => {
    const group = targets.slice(row * columns, (row + 1) * columns);
    if (group.some((r) => r.type !== "vnc-display")) return null;
    return Math.max(...group.map((r) => fitDisplay(width, height, r.aspect ?? 16 / 9, projectChrome).height));
  });
  const free = height * rows - rowHeights.reduce<number>((sum, h) => sum + (h ?? 0), 0);
  const flexible = rowHeights.filter((h) => h === null).length;
  const remaining = viewport.height - gap - rows * (height + gap) + free;
  let y = gap + (flexible ? 0 : Math.max(0, Math.floor(remaining / 2)));
  const slots = rowHeights.map((fixed) => {
    const row = { y, height: fixed ?? Math.floor(free / flexible) };
    y += row.height + gap;
    return row;
  });
  const tiled = targets.map((resource, index) => {
    const rect = { x: gap + (index % columns) * (width + gap), width, ...slots[Math.floor(index / columns)] };
    const item = newItem(resource, rect, targets.length - index);
    const previous = old.get(item.itemId);
    if (previous && old.size === targets.length) item.zIndex = previous.zIndex;

    item.x += Math.round((width - item.width) / 2);
    item.y += Math.round((rect.height - item.height) / 2);
    return { ...previous, ...item, ...(reset && previous?.linkedHidden ? { linkedHidden: false } : {}) };
  });
  const changed = new Set(tiled.map((item) => item.itemId));
  return { ...view, camera: origin, items: [...tiled, ...view.items.filter((i) => !changed.has(i.itemId))] };
}

// Never prune during progressive restore, a reconnect or a display hotplug.
// Only an explicit session removal deletes its slots across all named views.
export function reconcile(view: CanvasView, resources: Resource[], viewport: Size): CanvasView {
  if (!resources.length || !viewport.width || !viewport.height) return view;
  if (!view.items.length) return tile(view, resources, viewport);
  const old = new Map(view.items.map((item) => [item.itemId, item]));
  const aspects = new Map(resources.map((r) => [targetKey(r), r.aspect]));
  let changed = false;
  const items = view.items.map((item) => {
    const aspect = aspects.get(item.itemId);
    if (!aspect) return item;
    // A changed remote resolution can change the screen's aspect. Only
    // re-fit that display, never use the local app size to constrain it.
    const { height } = fitDisplay(item.width, Infinity, aspect, projectChrome);
    if (height === item.height) return item;
    changed = true;
    return { ...item, height };
  });
  const visible = visibility(view.items);
  const live = resources.flatMap((r) => {
    const item = old.get(targetKey(r));
    return item && visible.has(item.itemId) ? [item] : [];
  });
  const { zoom, panX, panY } = view.camera;
  const w = viewport.width / zoom;
  const h = viewport.height / zoom;
  let z = Math.max(0, ...items.map((i) => i.zIndex));
  for (const resource of resources) {
    if (old.has(targetKey(resource))) continue;
    const width = Math.max(360, Math.min(800, Math.floor(w * 0.74)));
    const height = Math.max(245, Math.min(500, Math.floor(h * 0.74)));
    const x = Math.round((16 - panX) / zoom);
    const y = Math.round((16 - panY) / zoom);
    const item = newItem(resource, { x, y, width, height }, ++z);
    const candidates = [{ x, y }, ...live.flatMap((i) => [
      { x: i.x + i.width + 16, y: i.y }, { x: i.x, y: i.y + i.height + 16 },
    ])];
    const spot = candidates.find((p) => p.x >= x && p.y >= y && p.x + item.width <= w - panX / zoom &&
      p.y + item.height <= h - panY / zoom && live.every((i) => i.x + i.width <= p.x || i.y + i.height <= p.y ||
        p.x + item.width <= i.x || p.y + item.height <= i.y));
    const offset = (live.length % 6) * 36;
    item.x = spot?.x ?? x + Math.min(offset, Math.max(0, w - item.width - 32));
    item.y = spot?.y ?? y + Math.min(offset, Math.max(0, h - item.height - 32));
    items.push(item);
    live.push(item);
  }
  if (items.length === view.items.length) return changed ? { ...view, items } : view;
  // A late RFB handshake or a restored session should not cover a file the
  // user just opened. Explicit session selections still go through raise().
  const front = view.items.filter((item) => visible.has(item.itemId)).sort((a, b) => b.zIndex - a.zIndex)[0];
  const next = { ...view, items };
  return front && isPanel(front) ? raise(next, front.itemId) : next;
}

export function raise(view: CanvasView, itemId: string): CanvasView {
  const item = view.items.find((i) => i.itemId === itemId);
  const top = Math.max(0, ...view.items.map((i) => i.zIndex));
  if (!item || (item.zIndex === top && visibility(view.items).has(itemId))) return view;
  const restore = new Set([itemId]);
  let parent = item;
  while (parent.parentId && !restore.has(parent.parentId)) {
    const next = view.items.find((i) => i.itemId === parent.parentId);
    if (!next) break;
    restore.add(next.itemId);
    parent = next;
  }
  return { ...view, items: view.items.map((i) => restore.has(i.itemId)
    ? { ...i, zIndex: i === item ? top + 1 : i.zIndex, minimized: false, visible: true,
        ...(i !== item && i.linkedHidden ? { linkedHidden: false } : {}) } : i) };
}

export function setVisibility(view: CanvasView, itemId: string, action: "hide" | "minimize" | "toggle-linked") {
  return { ...view, items: view.items.map((row) => {
    if (row.itemId !== itemId) return row;
    if (action === "toggle-linked") return { ...row, linkedHidden: !row.linkedHidden };
    return { ...row, visible: action !== "hide", minimized: action === "minimize" };
  }) };
}

export function makeWidgetId() {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function addItem(view: CanvasView, target: Target, point?: Point, settings: WidgetSettings = {}, parentId?: string) {
  const descriptor = widgets[target.type];
  const { panX, panY, zoom } = view.camera;
  const offset = (view.items.filter(isShown).length % 5) * 28;
  const rect = {
    x: point?.x ?? Math.round((20 + offset - panX) / zoom),
    y: point?.y ?? Math.round((20 + offset - panY) / zoom),
    width: descriptor.width, height: descriptor.height,
  };
  const top = Math.max(0, ...view.items.map((i) => i.zIndex));
  const item = newItem({ ...target, label: descriptor.label }, rect, top + 1);
  const added: CanvasItem = { ...item, ...settings };
  if (parentId) {
    added.parentId = parentId;
    added.linkMeta = { followMove: true, cascadeHide: true };
  }
  return { ...view, items: [...view.items.filter((i) => i.itemId !== added.itemId), added] };
}

export function activeCanvasFile(canvas: ProjectCanvas, sshTarget?: string) {
  const view = canvas.canvases.find((v) => v.id === canvas.activeCanvasId);
  if (!view) return null;
  const files = view.items.filter((item) => item.type === "file" && item.sshTarget === sshTarget);
  if (!files.length) return null;
  const visible = visibility(view.items);
  return files.sort((a, b) => b.zIndex - a.zIndex).find((item) => visible.has(item.itemId))?.filePath ?? null;
}

export function findCanvasFile(view: CanvasView | undefined, settings: WidgetSettings) {
  return view?.items.find((item) => item.type === "file" &&
    item.filePath === settings.filePath && item.sshTarget === settings.sshTarget);
}

// A file is a first-class window. Reopening its exact path reveals the same
// editor, including any unsaved changes. Folders always get independent trees.
export function openPanel(view: CanvasView, targetId: string, type: PanelType,
  settings: WidgetSettings, point?: Point) {
  if (type === "file") {
    const file = findCanvasFile(view, settings);
    if (file) return raise(view, file.itemId);
  }
  return addItem(view, { type, targetId }, point, settings);
}
