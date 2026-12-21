import type { CanvasItem, CanvasView } from "./projectCanvas";
import type { WindowRect } from "./windowGeometry";

export type LinkMeta = {
  followMove: boolean;
  cascadeHide: boolean;
  dockedSide?: "left" | "right" | "top" | "bottom";
};

export function descendants(items: CanvasItem[], root: string, followOnly = false) {
  const children = new Map<string, CanvasItem[]>();
  for (const item of items) {
    if (!item.parentId || (followOnly && item.linkMeta?.followMove === false)) continue;
    const siblings = children.get(item.parentId) ?? [];
    siblings.push(item);
    children.set(item.parentId, siblings);
  }
  const ids = new Set([root]);
  for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child.itemId);
  return ids;
}

function unlink(item: CanvasItem) {
  const { parentId, linkMeta, ...rest } = item;
  return rest;
}

// Repair dangling references and cut cycles in untrusted saved layouts.
// Never remove a companion or change its own visibility or world position.
export function repairLinks(items: CanvasItem[]) {
  const byId = new Map(items.map((item) => [item.itemId, item]));
  const done = new Set<string>();
  for (const start of items) {
    const path = new Set<string>();
    let row = start;
    while (row.parentId && !done.has(row.itemId)) {
      path.add(row.itemId);
      const parent = byId.get(row.parentId);
      if (!parent || path.has(parent.itemId)) {
        byId.set(row.itemId, unlink(row));
        break;
      }
      row = parent;
    }
    for (const id of path) done.add(id);
  }
  return [...byId.values()];
}

export function link(view: CanvasView, id: string, parentId?: string, side?: Dock["side"]): CanvasView {
  if (parentId && (!view.items.some((i) => i.itemId === parentId) || descendants(view.items, id).has(parentId))) return view;
  return { ...view, items: view.items.map((row) => {
    if (row.itemId === parentId && row.linkedHidden) return { ...row, linkedHidden: false };
    if (row.itemId !== id) return row;
    return parentId
      ? { ...row, parentId, linkMeta: { followMove: true, cascadeHide: true, ...(side && { dockedSide: side }) } }
      : unlink(row);
  }) };
}

export function changeRect(view: CanvasView, id: string, rect: WindowRect, together: boolean): CanvasView {
  const start = view.items.find((i) => i.itemId === id);
  if (!start) return view;
  const ids = together && descendants(view.items, id, true);
  const { x, y, width, height } = rect;
  return { ...view, items: view.items.map((item) => {
    // A free adjustment releases the dock while retaining the relationship.
    if (item.linkMeta?.dockedSide && (item === start || (item.parentId === id && !together))) {
      const { dockedSide, ...linkMeta } = item.linkMeta;
      return item === start ? { ...item, x, y, width, height, linkMeta } : { ...item, linkMeta };
    }
    if (item === start) return { ...item, x, y, width, height };
    if (!ids || !ids.has(item.itemId)) return item;
    return { ...item, x: item.x + (x - start.x), y: item.y + (y - start.y) };
  }) };
}

// Keep each window's own hide/minimize state independent. A collapsed
// parent remains visible but stops traversal into its entire subtree.
export function visibility(items: CanvasItem[]) {
  const ids = new Set(items.map((item) => item.itemId));
  const children = new Map<string, CanvasItem[]>();
  const stack: CanvasItem[] = [];
  for (const item of items) {
    if (!item.visible || item.minimized) continue;
    if (!item.parentId || !ids.has(item.parentId)) stack.push(item);
    else {
      const siblings = children.get(item.parentId) ?? [];
      siblings.push(item);
      children.set(item.parentId, siblings);
    }
  }
  const visible = new Set<string>();
  while (stack.length) {
    const item = stack.pop()!;
    visible.add(item.itemId);
    if (!item.linkedHidden) for (const child of children.get(item.itemId) ?? []) stack.push(child);
  }
  return visible;
}

// Prefer a direct relation, then the closest tool in the same cluster.
// Walking the graph in both directions also supports sibling tools.
export function companion(items: CanvasItem[], id: string, type: CanvasItem["type"]) {
  const visited = new Set([id]);
  for (const next of visited) {
    const current = items.find((item) => item.itemId === next);
    if (!current) continue;
    if (next !== id && current.type === type) return current;
    if (current.parentId) visited.add(current.parentId);
    for (const item of items) if (item.parentId === next) visited.add(item.itemId);
  }
}

export type Dock = { parentId: string; side: NonNullable<LinkMeta["dockedSide"]>; rect: WindowRect };

// Compare perpendicular gaps in screen pixels so the magnet feels the same
// at any zoom. Only parallel edges with actual overlap can attract each other.
export function nearestDock(items: CanvasItem[], id: string, rect: WindowRect, zoom: number): Dock | undefined {
  const excluded = descendants(items, id);
  const gap = 16;
  let distance = 24 / zoom;
  let nearest: Dock | undefined;
  function offer(parentId: string, side: Dock["side"], axis: "x" | "y", value: number) {
    const delta = Math.abs(rect[axis] - value);
    if (delta >= distance) return;
    distance = delta;
    nearest = { parentId, side, rect: { ...rect, [axis]: value } };
  }
  for (const other of items) {
    if (excluded.has(other.itemId)) continue;
    const overlapY = Math.min(rect.y + rect.height, other.y + other.height) - Math.max(rect.y, other.y);
    const overlapX = Math.min(rect.x + rect.width, other.x + other.width) - Math.max(rect.x, other.x);
    if (overlapY > 24) {
      offer(other.itemId, "left", "x", other.x - gap - rect.width);
      offer(other.itemId, "right", "x", other.x + other.width + gap);
    }
    if (overlapX > 24) {
      offer(other.itemId, "top", "y", other.y - gap - rect.height);
      offer(other.itemId, "bottom", "y", other.y + other.height + gap);
    }
  }
  return nearest;
}
