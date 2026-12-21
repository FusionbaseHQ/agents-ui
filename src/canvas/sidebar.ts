import { visibility } from "./clusters";
import { canvasVersion, type ProjectCanvas } from "./projectCanvas";
import { isPanel, widgets, type WidgetType } from "./widgetRegistry";

export type WindowAction = "open" | "hide" | "toggle-linked";
export type SidebarAction = (projectId: string, id: string, action: WindowAction) => void;

export type SidebarWindow = {
  id: string;
  type: WidgetType;
  label: string;
  detail?: string;
  shown: boolean;
  parentId?: string;
  hasLinked: boolean;
  linkedHidden?: boolean;
};

type Session = { id: string; persistId: string; name: string; displayCount?: number; closing?: boolean };

// Derive project rows from the same layout that owns the windows. Existing
// session rows stay authoritative for PTY and connection actions.
export function sidebarWindows(canvas: ProjectCanvas | undefined, sessions: Session[]) {
  const view = canvas?.schemaVersion === canvasVersion
    ? canvas.canvases.find((v) => v.id === canvas.activeCanvasId) : undefined;
  const rows: SidebarWindow[] = [];
  const sessionRows = new Map<string, SidebarWindow>();
  let front: string | undefined;
  let top = -Infinity;
  if (view) {
    const byId = new Map(sessions.filter((s) => !s.closing).map((s) => [s.persistId, s]));
    const visible = visibility(view.items);
    const parents = new Set(view.items.map((i) => i.parentId));
    const multi = new Set(view.items.filter((item) => item.type === "vnc-display" && item.displayIndex).map((i) => i.targetId));
    for (const item of view.items) {
      const session = byId.get(item.targetId);
      const split = canvas?.splits?.[item.targetId];
      const count = session?.displayCount ?? (typeof split === "number" ? split : undefined);
      if (item.type === "vnc-display" && count != null && (item.displayIndex ?? 0) >= count) continue;
      const panel = isPanel(item);
      if (!panel && !session) continue;
      const display = item.type === "vnc-display" && multi.has(item.targetId) && count !== 1;
      const row: SidebarWindow = {
        id: item.itemId, type: item.type, shown: visible.has(item.itemId),
        label: panel ? widgets[item.type].title(item) : display
          ? `${session!.name} — Display ${(item.displayIndex ?? 0) + 1}` : session!.name,
        detail: item.filePath ?? item.rootPath ?? item.url,
        parentId: item.parentId, hasLinked: parents.has(item.itemId), linkedHidden: item.linkedHidden,
      };
      if (row.shown && item.zIndex > top) {
        front = row.id;
        top = item.zIndex;
      }
      if (panel || display) rows.push(row);
      else sessionRows.set(session!.id, row);
    }
  }
  return { rows, sessionRows, front };
}
