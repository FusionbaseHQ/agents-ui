import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CodeEditorFsEvent, CodeEditorPanelHandle, CodeEditorPersistedState } from "../components/CodeEditorPanel";
import { canvasViewKey } from "./fileEvents";
import type { CodeEditorThemeId } from "../monaco/editorThemes";
import type { TerminalPaneSession } from "../components/TerminalPane";
import type { SplitMode } from "../vnc/displayLayout";
import type { TerminalSizing } from "./terminalSizing";
import type { WindowBinding } from "./CanvasWindow";
import {
  addItem, editView, fitAll, makeWidgetId, offScreen, raise, reconcile, setVisibility, targetKey, tile, zoomAt,
  type Placement, type Point,
  type CanvasItem, type CanvasUpdate, type CanvasView, type ProjectCanvas, type Resource, type UpdateProjectCanvas,
} from "./projectCanvas";
import { useCanvasCamera } from "./useCanvasCamera";
import { changeRect, companion, descendants, link, nearestDock, repairLinks, visibility } from "./clusters";
import { isPanel, previewUrl, widgets, type WidgetSettings, type WidgetType } from "./widgetRegistry";
import type { Size } from "./windowGeometry";

export type CanvasFiles = {
  root: string;
  theme: CodeEditorThemeId;
  editors: Map<string, CodeEditorPanelHandle>;
  drafts: Map<string, CodeEditorPersistedState>;
  pick: (point?: Point) => void;
  sshTarget?: string;
  activeFile: string | null;
  fsEvent: CodeEditorFsEvent | null;
  hasUnsavedChanges: (path: string) => boolean;
  connection?: "connected" | "disconnected" | "reconnecting";
  open: (root: string, path: string, mode?: WidgetSettings["fileMode"]) => void;
  rename: (from: string, to: string) => void;
  remove: (path: string) => void;
  pin: (path: string, file?: string) => void;
};

export type CanvasProps = {
  canvasFiles?: CanvasFiles;
  openBrowserTab?: (url: string, target: "internal" | "external") => void;
  canvas?: ProjectCanvas;
  canvasSelection: { id: string } | { itemId: string } | null;
  onCanvasUpdate: UpdateProjectCanvas;
  onCanvasScreens?: (sessionId: string, count?: number) => void;
  onActivateSession: (id: string) => void;
  onNewTerminal: (projectId: string, point?: Placement) => void;
  onNewVnc: (projectId: string, point?: Placement) => void;
  onReconnectSession: (id: string) => void;
};

export type DisplayWindows = {
  windows: (WindowBinding | undefined)[];
  split?: SplitMode;
  setSplit: (value: SplitMode) => void;
  arrange: (reset: boolean) => void;
  toggle: (index: number) => void;
};

type Props = CanvasProps & { sessions: TerminalPaneSession[]; activeProjectId: string; activeId: string | null };

export function useProjectCanvas({
  activeProjectId: projectId, activeId, canvas, sessions, canvasSelection, onActivateSession,
  onCanvasUpdate, onCanvasScreens, onNewTerminal, onNewVnc, canvasFiles,
}: Props) {
  const view = canvas?.canvases.find((c) => c.id === canvas.activeCanvasId);
  const key = view ? canvasViewKey(projectId, view.id) : "";
  const [displays, setDisplays] = useState(new Map<string, { screens: Size[]; split: SplitMode }>());
  const reportScreens = useCallback((sessionId: string, screens: Size[] | null, split: SplitMode) => {
    onCanvasScreens?.(sessionId, screens?.length);
    setDisplays((prev) => {
      if (!screens && !prev.has(sessionId)) return prev;
      const next = new Map(prev);
      if (screens) next.set(sessionId, { screens, split });
      else next.delete(sessionId);
      return next;
    });
  }, [onCanvasScreens]);
  const resources = useMemo(() => {
    const result: Resource[] = [];
    if (!key) return result;
    for (const session of sessions) {
      if (session.projectId !== projectId || session.temporary || session.closing) continue;
      const base = { targetId: session.persistId, sessionId: session.id };
      if (session.sessionKind === "vnc" && session.vncConfig) {
        // A restored Mac may only have Display 2 visible. Keep saved slots
        // available during the handshake so it can wake the lazy session.
        const saved = view?.items.filter((i) => i.type === "vnc-display" && i.targetId === base.targetId) ?? [];
        const count = Math.max(1, ...saved.map((i) => (i.displayIndex ?? 0) + 1));
        // An inactive viewer may still be reporting its standalone split.
        // Wait for the requested projection before adapting saved geometry.
        const report = displays.get(session.id);
        const split = canvas?.splits?.[session.persistId];
        const screens = report && (!split || split === report.split)
          ? report.screens : Array<Size>(count).fill({ width: 0, height: 0 });
        screens.forEach(({ width, height }, displayIndex) => result.push({
          ...base, type: "vnc-display", displayIndex,
          label: `${session.name} — Display ${displayIndex + 1}`, aspect: height ? width / height : undefined,
        }));
      } else {
        result.push({ ...base, type: "terminal", label: session.name });
      }
    }
    for (const item of view?.items ?? []) {
      if (!isPanel(item)) continue;
      const { type, targetId } = item;
      result.push({ type, targetId, label: widgets[type].title(item) });
    }
    return result;
  }, [sessions, projectId, displays, key, view?.items, canvas?.splits]);

  const update = useCallback((change: CanvasUpdate) => onCanvasUpdate(projectId, change), [onCanvasUpdate, projectId]);
  const edit = useCallback((change: (current: CanvasView) => CanvasView) => {
    if (view) update((state) => editView(state, view.id, change));
  }, [view?.id, update]);

  const [max, setMax] = useState<{ key: string; itemId: string } | null>(null);
  const byKey = new Map(resources.map((r) => [targetKey(r), r]));
  const live = (view?.items ?? []).filter((item) => byKey.has(item.itemId));
  const visible = visibility(view?.items ?? []);
  const shown = live.filter((item) => visible.has(item.itemId)).sort((a, b) => b.zIndex - a.zIndex);
  const maximized = max?.key === key && shown.some((i) => i.itemId === max.itemId) ? max.itemId : null;
  const front = shown.find((i) => i.itemId === maximized) ?? shown[0];
  const frontSession = front && byKey.get(front.itemId)?.sessionId;
  const { viewportRef, stageRef, zoomRef } = useCanvasCamera(key, maximized ? undefined : view?.camera,
    (camera) => edit((c) => ({ ...c, camera })));
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  useLayoutEffect(() => {
    if (!key) return;
    const viewport = viewportRef.current!;
    const measure = () => {
      const width = viewport.clientWidth;
      const height = viewport.clientHeight;
      setSize((prev) => prev.width === width && prev.height === height ? prev : { width, height });
    };
    measure();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); });
    });
    observer.observe(viewport);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [key, viewportRef]);

  // A new canvas can first render before the RFB handshake advertises the
  // second display. Finish tiling only the untouched, provisional layout.
  // Any manual edit replaces the view object, invalidating this reference.
  const provisional = useRef<CanvasView | null>(null);
  useLayoutEffect(() => {
    if (!maximized && max) setMax(null);
    if (provisional.current !== view) provisional.current = null;
    if (!view || !size.width || !size.height) return;
    const initial = !view.items.length || provisional.current === view;
    const next = initial && resources.length > view.items.length
      ? tile(view, resources, size)
      : reconcile(view, resources, size);
    provisional.current = initial && resources.some((r) => r.type === "vnc-display" && !r.aspect) ? next : null;
    if (next !== view) edit((current) => current === view ? next : reconcile(current, resources, size));
  }, [size, view, resources, edit, max, maximized]);

  function activate(item: CanvasItem, reveal = false) {
    if (maximized && maximized !== item.itemId) setMax(null);
    if (front === item && !reveal) return;
    edit((c) => {
      const raised = raise(c, item.itemId);
      if (!reveal) return raised;
      // Reveal the title and as much of the window as fits with a small
      // margin, keeping the user's zoom and every world rectangle intact.
      const { zoom, panX, panY } = c.camera;
      const shift = (pos: number, extent: number, limit: number) =>
        Math.max(12 - pos, Math.min(0, limit - 12 - pos - Math.min(extent, limit - 24)));
      const dx = shift(item.x * zoom + panX, item.width * zoom, size.width);
      const dy = shift(item.y * zoom + panY, item.height * zoom, size.height);
      if (!dx && !dy) return raised;
      return { ...raised, camera: { ...c.camera, panX: panX + dx, panY: panY + dy } };
    });
  }

  // Explicit sidebar selections can restore a minimized window. Merely loading
  // a different project or layout must respect its saved visibility and stack.
  const previous = useRef({ key: "", activeId, canvasSelection });
  useLayoutEffect(() => {
    const prev = previous.current;
    if (!key) {
      previous.current = { key, activeId, canvasSelection };
      return;
    }
    if (canvasSelection && "itemId" in canvasSelection && canvasSelection !== prev.canvasSelection) {
      // A sidebar selection can enable the canvas. Wait until it has a size.
      if (!size.width || !size.height) return;
      previous.current = { key, activeId, canvasSelection };
      const selectedWindow = live.find((item) => item.itemId === canvasSelection.itemId);
      if (selectedWindow) activate(selectedWindow, true);
      return;
    }
    const selected = canvasSelection !== prev.canvasSelection && canvasSelection && "id" in canvasSelection && canvasSelection.id === activeId;
    const switching = key !== prev.key;
    const target = selected || (!switching && activeId !== prev.activeId);
    if (target && activeId && resources.some((r) => r.sessionId === activeId)) {
      const match = [...shown, ...live].find((item) => byKey.get(item.itemId)?.sessionId === activeId);
      if (!match) return; // still reconciling a newly spawned session
      previous.current = { key, activeId, canvasSelection };
      if (selected || (visible.has(match.itemId) && activeId !== frontSession)) activate(match, true);
      return;
    }
    previous.current = { key, activeId, canvasSelection };
    if (frontSession && frontSession !== activeId) onActivateSession(frontSession);
  });

  function patch(item: CanvasItem, changes: Partial<CanvasItem>) {
    edit((c) => ({ ...c, items: c.items.map((row) => row.itemId === item.itemId ? { ...row, ...changes } : row) }));
  }
  function setSizing(item: CanvasItem, sizing: TerminalSizing) {
    patch(item, sizing);
  }
  function toggle(item: CanvasItem) {
    if (visible.has(item.itemId)) edit((v) => setVisibility(v, item.itemId, "hide"));
    else activate(item, true);
  }
  function arrange(reset: boolean) {
    setMax(null);
    edit((c) => tile(c, resources, size, reset));
  }
  type Context = { key: string; anchor: Point; itemId?: string; point?: Point };
  const [context, setContext] = useState<Context | null>(null);
  function backgroundMenu(event: React.MouseEvent) {
    if (!view || maximized || (event.target as Element).closest(".canvasWindow,button")) return;
    event.preventDefault();
    const rect = stageRef.current!.getBoundingClientRect();
    const zoom = Number(stageRef.current!.dataset.zoom) || 1;
    setContext({ key, anchor: { x: event.clientX, y: event.clientY },
      point: { x: Math.round((event.clientX - rect.left) / zoom), y: Math.round((event.clientY - rect.top) / zoom) } });
  }
  function add(type: WidgetType, point?: Point) {
    if (!view) return;
    setMax(null);
    const placement = point && { ...point, viewId: view.id };
    if (type === "file") return canvasFiles?.pick(point);
    if (type === "terminal") return onNewTerminal(projectId, placement);
    if (type === "vnc-display") return onNewVnc(projectId, placement);
    const settings = type === "file-tree" ? { rootPath: canvasFiles?.root, sshTarget: canvasFiles?.sshTarget }
      : type === "note" ? { content: "" } : {};
    const targetId = makeWidgetId();
    edit((v) => addItem(v, { type, targetId }, point, settings));
  }
  function close(item: CanvasItem) {
    if (!isPanel(item)) return;
    edit((v) => ({ ...v, items: repairLinks(v.items.filter((row) => row.itemId !== item.itemId)) }));
  }
  function preview(id: string, url: string) {
    setMax(null);
    const targetId = makeWidgetId();
    edit((v) => {
      const terminal = v.items.find((i) => i.itemId === id);
      if (!terminal) return v;
      const existing = companion(v.items, id, "browser");
      const next = existing
        ? raise({ ...v, items: v.items.map((row) => row === existing ? { ...row, url } : row) }, existing.itemId)
        : addItem(v, { type: "browser", targetId }, { x: terminal.x + terminal.width + 28, y: terminal.y }, { url }, id);
      const browser = existing ?? next.items[next.items.length - 1];
      if (existing && !offScreen(v.camera, size, browser)) return next;
      return { ...next, camera: fitAll(size, [terminal, browser]) };
    });
  }
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!key || !stage) return;
    function open(event: Event) {
      const id = (event.target as Element).closest<HTMLElement>(".canvasWindow")?.dataset.itemId;
      const url = previewUrl((event as CustomEvent<string>).detail);
      if (!id || !url || byKey.get(id)?.type !== "terminal") return;
      event.preventDefault();
      preview(id, url);
    }
    stage.addEventListener("terminalpreview", open);
    return () => stage.removeEventListener("terminalpreview", open);
  });
  function focusCluster(item: CanvasItem) {
    const ids = descendants(live, item.itemId);
    setMax(null);
    edit((v) => ({ ...v, camera: fitAll(size, shown.filter((i) => ids.has(i.itemId))) }));
  }
  function binding(item: CanvasItem): WindowBinding {
    return {
      item, front: front === item, maximized: maximized === item.itemId,
      focus: () => activate(item),
      minimize: () => edit((v) => setVisibility(v, item.itemId, "minimize")),
      toggleLinked: view?.items.some((child) => child.parentId === item.itemId)
        ? () => edit((v) => setVisibility(v, item.itemId, "toggle-linked")) : undefined,
      toggleMaximize: () => setMax(maximized === item.itemId ? null : { key, itemId: item.itemId }),
      shown: visible.has(item.itemId) && (!maximized || maximized === item.itemId),
      menu: (anchor) => setContext({ key, anchor, itemId: item.itemId }),
      canLink: (id) => !descendants(view!.items, item.itemId).has(id),
      link: (id) => edit((v) => link(v, item.itemId, id)),
      focusCluster: live.some((other) => other.parentId === item.itemId) ? () => focusCluster(item) : undefined,
      snap: (rect, zoom) => nearestDock(shown, item.itemId, rect, zoom),
      commit: (rect, together, dock) => edit((v) => {
        const next = changeRect(v, item.itemId, rect, together);
        return dock ? link(next, item.itemId, dock.parentId, dock.side) : next;
      }),
    };
  }
  const bindings = new Map(live.map((i) => [i.itemId, binding(i)]));
  function displayWindows(session: TerminalPaneSession): DisplayWindows | undefined {
    if (!canvas || session.projectId !== projectId) return;
    const windows = resources.filter((r) => r.sessionId === session.id).map((r) => bindings.get(targetKey(r)));
    return {
      windows,
      split: canvas.splits?.[session.persistId],
      setSplit: (value) => update((s) => ({ ...s, splits: { ...s.splits, [session.persistId]: value } })),
      arrange,
      toggle: (index) => { if (windows[index]) toggle(windows[index].item); },
    };
  }

  const toolbar = canvas && view ? {
    canvas, view, update, arrange, zoomRef, maximized, toggle, add, close,
    context: context?.key === key ? context : null, setContext,
    filesAvailable: Boolean(canvasFiles?.root), bindings,
    showAll: () => {
      setMax(null);
      edit((c) => ({
        ...c, camera: fitAll(size, live),
        items: c.items.map((row) => ({ ...row, visible: true, minimized: false, linkedHidden: false })),
      }));
    },
    windows: live.map((item) => ({ item, resource: byKey.get(item.itemId)!, shown: visible.has(item.itemId), outside: offScreen(view.camera, size, item) })),
    fit: () => {
      setMax(null);
      edit((c) => ({ ...c, camera: fitAll(size, shown) }));
    },
    zoom: (factor: number) => {
      setMax(null);
      edit((c) => ({ ...c, camera: zoomAt(c.camera, factor ? c.camera.zoom * factor : 1, size.width / 2, size.height / 2) }));
    },
  } : null;
  return { key, toolbar, backgroundMenu, live, byKey, activate, patch, front, viewportRef, stageRef, setSizing, bindings, displayWindows, reportScreens, maximized, frontSession, shown };
}
