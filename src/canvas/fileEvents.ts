import type { CodeEditorFsEvent, CodeEditorPersistedState } from "../components/CodeEditorPanel";
import { repairLinks } from "./clusters";
import { canvasVersion, type ProjectCanvas } from "./projectCanvas";

export function canvasViewKey(projectId: string, viewId: string) {
  return JSON.stringify([projectId, viewId]);
}

export function draftKeyFor(viewKey: string, itemId: string) {
  return JSON.stringify([viewKey, itemId]);
}

type DirtyTabs = { tabs: readonly { dirty: boolean }[] };
type LiveEditor = { workspaceSnapshot: () => DirtyTabs };

// A cached draft remains present while an editor is mounted, even if it
// has since been saved. Prefer the live tab and only consult other drafts.
export function hasUnsavedEditors(
  workspaces: Record<string, { codeEditorPersistedState: DirtyTabs | null }>,
  current: string,
  side: LiveEditor | null,
  drafts: Map<string, CodeEditorPersistedState>,
  editors: Map<string, LiveEditor>,
  viewKey: string,
) {
  const dirty = (state?: DirtyTabs | null) => state?.tabs.some(tab => tab.dirty);
  if (dirty(side?.workspaceSnapshot())) return true;
  for (const [key, workspace] of Object.entries(workspaces)) {
    if (side && key === current) continue;
    if (dirty(workspace.codeEditorPersistedState)) return true;
  }
  const live = new Set<string>();
  for (const [id, editor] of editors) {
    if (dirty(editor.workspaceSnapshot())) return true;
    live.add(draftKeyFor(viewKey, id));
  }
  for (const [key, draft] of drafts) {
    if (!live.has(key) && dirty(draft)) return true;
  }
  return false;
}

export function withinPath(path: string | null | undefined, base: string) {
  return Boolean(path && base && (path === base || path.startsWith(base + "/")));
}

export function changedPath(path: string | undefined | null, event: CodeEditorFsEvent) {
  if (!path) return undefined;
  if (event.type === "delete") return withinPath(path, event.path) ? undefined : path;
  return withinPath(path, event.from) ? event.to + path.slice(event.from.length) : path;
}

// Suspended editors hold the only copy of their unsaved text and the original
// file's modification time. Rebase both together without reading from disk.
export function updateEditorPaths(state: CodeEditorPersistedState | null, event: CodeEditorFsEvent) {
  if (!state) return null;
  let changed = false;
  const tabs = state.tabs.flatMap(tab => {
    const path = changedPath(tab.path, event);
    if (path === tab.path) return [tab];
    changed = true;
    return path ? [{ ...tab, path, fileRoot: changedPath(tab.fileRoot, event) }] : [];
  });
  if (!changed) return state;
  if (!tabs.length) return null;
  return { tabs, activePath: changedPath(state.activePath, event) ?? tabs[tabs.length - 1].path };
}

// The same absolute path can exist on the Mac and on several SSH targets.
// Update all views of this project, including hidden windows, on this host only.
export function updateCanvasPaths(canvas: ProjectCanvas, host: string | undefined, event: CodeEditorFsEvent) {
  if (canvas.schemaVersion !== canvasVersion) return canvas;
  let changed = false;
  const canvases = canvas.canvases.map(view => {
    let touched = false;
    const items = view.items.flatMap(item => {
      if ((item.type !== "file" && item.type !== "file-tree") || item.sshTarget !== host) return [item];
      const rootPath = changedPath(item.rootPath, event);
      const filePath = changedPath(item.filePath, event);
      const selectedPath = changedPath(item.selectedPath, event);
      if (rootPath === item.rootPath && filePath === item.filePath && selectedPath === item.selectedPath) return [item];
      touched = true;
      if (!rootPath || (item.type === "file" && !filePath)) return [];
      return [{ ...item, rootPath, filePath, selectedPath }];
    });
    if (!touched) return view;
    changed = true;
    return { ...view, items: items.length === view.items.length ? items : repairLinks(items) };
  });
  return changed ? { ...canvas, canvases } : canvas;
}

export function visitCanvasFiles(projectId: string, canvas: ProjectCanvas | undefined,
  visit: (key: string, itemId: string, host: string | undefined, active: boolean) => void,
) {
  if (canvas?.schemaVersion !== canvasVersion) return;
  for (const view of canvas.canvases) {
    const viewKey = canvasViewKey(projectId, view.id);
    for (const item of view.items) {
      if (item.type === "file") visit(draftKeyFor(viewKey, item.itemId), item.itemId, item.sshTarget, view.id === canvas.activeCanvasId);
    }
  }
}
