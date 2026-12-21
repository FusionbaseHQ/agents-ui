import React, { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { displayRect, dragDisplay, dragRect, projectRect, resizeEdges, windowRect, type DisplayPlacement, type WindowAction, type WindowRect } from "./windowGeometry";
import type { Dock } from "./clusters";
import { isPanel } from "./widgetRegistry";
import { LinkButton, previewCluster } from "./CanvasTethers";
import type { CanvasItem, Point } from "./projectCanvas";

export type WindowBinding = {
  item: CanvasItem;
  front: boolean;
  maximized: boolean;
  focus: () => void;
  minimize: () => void;
  toggleLinked?: () => void;
  toggleMaximize: () => void;
  shown: boolean;
  canLink: (parentId: string) => boolean;
  link: (parentId?: string) => void;
  menu: (at: Point) => void;
  focusCluster?: () => void;
  snap: (rect: WindowRect, zoom: number) => Dock | undefined;
  commit: (rect: WindowRect, together: boolean, dock?: Dock) => void;
};

type Props = {
  world?: WindowBinding;
  inline?: boolean;
  aspect?: number;
  active: boolean;
  placement?: DisplayPlacement;
  label: string;
  hidden?: boolean;
  onFocusViewer: () => void;
  title: React.ReactNode;
  controls?: React.ReactNode;
  children: React.ReactNode;
};

function bringForward(frame: HTMLDivElement) {
  const pane = frame.parentElement;
  if (!pane || (frame.style.zIndex && frame.style.zIndex === pane.dataset.topWindow)) return;
  const level = Number(pane.dataset.topWindow ?? 0) + 1;
  pane.dataset.topWindow = String(level);
  frame.style.zIndex = String(level);
}

export function CanvasWindow({
  active, placement, label, hidden, onFocusViewer, title, controls, children, world, inline, aspect,
}: Props) {
  const frameRef = useRef<HTMLDivElement>(null);
  const preferred = useRef<WindowRect | null>(null);
  const [localMax, setMaximized] = useState(false);
  const maximized = world ? world.maximized : localMax;
  const { x, y, width, height } = world?.item ?? {};
  const inWorld = Boolean(world);
  // Focus raises the window and can change props in the middle of a gesture.
  // Keep the pointer capture and starting rectangle until the pointer releases.
  const callbacks = useRef({ world, onFocusViewer });
  useLayoutEffect(() => { callbacks.current = { world, onFocusViewer }; });
  const raise = (e: React.SyntheticEvent<HTMLDivElement>) => {
    if (inline) return;
    if (world) world.focus();
    else bringForward(e.currentTarget);
  };
  const toggle = () => {
    if (world) world.toggleMaximize();
    else setMaximized((value) => !value);
    onFocusViewer();
  };
  const toggleLabel = maximized ? "Restore window" : "Maximize in workspace";

  const isDisplay = Boolean(placement);
  useLayoutEffect(() => {
    if (!inWorld && !hidden && isDisplay && frameRef.current) bringForward(frameRef.current);
  }, [hidden, isDisplay, inWorld]);

  useLayoutEffect(() => {
    const pane = frameRef.current?.parentElement;
    if (inline || !active || hidden || !pane || !frameRef.current) return;
    const frame = frameRef.current;

    const viewport = inWorld ? frame.closest<HTMLElement>(".canvasViewport")! : pane;
    const stage = frame.closest<HTMLElement>(".canvasWorld");
    let size = { width: viewport.clientWidth, height: viewport.clientHeight };
    function layout(): WindowRect {
      if (inWorld && !maximized) return { x: x!, y: y!, width: width!, height: height! };
      return placement && !maximized
        ? displayRect(size, placement, preferred.current)
        : windowRect(size, preferred.current, maximized);
    }
    function adjust(start: WindowRect, action: WindowAction, dx: number, dy: number) {
      const bounds = inWorld ? null : size;
      const ratio = aspect ?? placement?.aspect;
      return ratio ? dragDisplay(bounds, start, action, dx, dy, ratio) : dragRect(bounds, start, action, dx, dy);
    }
    let rect = layout();
    let animation: number | null = null;
    let gesture: {
      target: HTMLElement;
      id: number;
      action: WindowAction;
      together: boolean;
      shift: boolean;
      zoom: number;
      start: WindowRect;
      x: number;
      y: number;
      dx: number;
      dy: number;
    } | null = null;

    function projection() {
      if (!gesture) return { box: layout(), dock: undefined };
      const { start, action, dx, dy, shift, together, zoom } = gesture;
      const next = adjust(start, action, dx, dy);
      const dock = shift && together && (dx || dy) ? callbacks.current.world?.snap(next, zoom) : undefined;
      return { box: dock?.rect ?? next, dock };
    }

    // Move the existing window without repainting or remounting its canvas.
    function paint() {
      animation = null;
      const next = projection();
      rect = next.box;
      if (next.dock) frame.dataset.dock = next.dock.side;
      else delete frame.dataset.dock;
      const zoom = inWorld && !maximized ? Number(stage?.dataset.zoom) || 1 : 1;
      const box = projectRect(rect, zoom);
      frame.style.transform = `translate3d(${box.x}px, ${box.y}px, 0)`;
      frame.style.width = box.width + "px";
      frame.style.height = box.height + "px";
      if (inWorld && gesture && stage) previewCluster(stage, {
        id: frame.dataset.itemId!, rect, together: gesture.together,
      });
    }
    function schedule() {
      if (animation === null) animation = requestAnimationFrame(paint);
    }
    paint();
    if (inWorld && !maximized) stage?.addEventListener("canvaszoom", paint);
    const observer = inWorld && !maximized ? null : new ResizeObserver(([entry]) => {
      const width = Math.floor(entry.contentRect.width);
      const height = Math.floor(entry.contentRect.height);
      if (width === size.width && height === size.height) return;
      size = { width, height };
      schedule();
    });
    observer?.observe(viewport);

    function finish(commit: boolean) {
      if (!gesture) return;
      const { target, id, action, dx, dy, together } = gesture;
      const next = projection();
      delete frame.dataset.dock;
      if (inWorld && stage) previewCluster(stage, null);
      gesture = null;
      if (commit && (dx || dy)) {
        if (inWorld) callbacks.current.world?.commit(next.box, together, next.dock);
        else preferred.current = next.box;
      }
      delete viewport.dataset.windowGesture;
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", end);
      target.removeEventListener("pointercancel", end);
      target.removeEventListener("lostpointercapture", end);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape, true);
      if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
      delete frame.dataset.gesture;
      schedule();
      if (inWorld && action !== "move") frame.dispatchEvent(new Event("canvasresizeend"));
    }
    function cancel() {
      finish(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    }
    function move(event: PointerEvent) {
      if (!gesture || event.pointerId !== gesture.id) return;
      event.stopPropagation();
      gesture.shift = event.shiftKey;
      gesture.dx = Math.round((event.clientX - gesture.x) / gesture.zoom);
      gesture.dy = Math.round((event.clientY - gesture.y) / gesture.zoom);
      schedule();
    }
    function end(event: PointerEvent) {
      if (!gesture || event.pointerId !== gesture.id) return;
      if (event.type === "pointerup") move(event);
      finish(event.type === "pointerup");
    }
    function begin(event: PointerEvent) {
      if (maximized || gesture || event.button !== 0 || !event.isPrimary) return;
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-window-handle]") : null;
      if (!target) return;
      // Suppress compatibility mouse events and capture until release, even
      // when the pointer crosses the remote canvas or leaves the pane.
      event.preventDefault();
      event.stopPropagation();
      target.setPointerCapture(event.pointerId);
      if (frame.hasAttribute("tabindex")) frame.focus({ preventScroll: true });
      else callbacks.current.onFocusViewer();
      const action = target.dataset.windowHandle as WindowAction;
      gesture = {
        zoom: inWorld ? Number(stage?.dataset.zoom) || 1 : 1,
        target, id: event.pointerId, action, start: rect, shift: event.shiftKey, together: action === "move" && !event.altKey,
        x: event.clientX, y: event.clientY, dx: 0, dy: 0,
      };
      frame.dataset.gesture = action;
      viewport.dataset.windowGesture = action;
      target.addEventListener("pointermove", move);
      target.addEventListener("pointerup", end);
      target.addEventListener("pointercancel", end);
      target.addEventListener("lostpointercapture", end);
      window.addEventListener("blur", cancel);
      window.addEventListener("keydown", escape, true);
    }
    frame.addEventListener("pointerdown", begin);
    return () => {
      observer?.disconnect();
      stage?.removeEventListener("canvaszoom", paint);
      frame.removeEventListener("pointerdown", begin);
      cancel();
      if (animation !== null) cancelAnimationFrame(animation);
      frame.style.removeProperty("transform");
      frame.style.removeProperty("width");
      frame.style.removeProperty("height");
    };
  }, [active, maximized, hidden, inline, inWorld, x, y, width, height, aspect, placement, world?.item.itemId]);

  return (
    <div
      ref={frameRef}
      hidden={hidden}
      tabIndex={world && isPanel(world.item) ? -1 : undefined}
      role={inline ? undefined : "group"}
      aria-label={inline ? undefined : label}
      data-item-id={world?.item.itemId}
      data-canvas-parent={world?.item.linkMeta?.followMove === false ? undefined : world?.item.parentId}
      data-front={world?.front || undefined}
      style={world ? { zIndex: world.item.zIndex } : undefined}
      className={inline ? "canvasInline" : `canvasWindow${maximized ? " canvasMaximized" : ""}`}
      onPointerDownCapture={raise}
      onFocusCapture={raise}
    >
      {!inline && <div className="canvasWindowBar"
        onContextMenu={world ? (event) => {
          event.preventDefault();
          event.stopPropagation();
          world.menu({ x: event.clientX, y: event.clientY });
        } : undefined} role="group" aria-label="Window controls">
        <div
          className="canvasTitleBar"
          data-window-handle="move"
          title={maximized ? "Double-click to restore" : world
            ? `Shift-drag to dock · Alt-drag to move alone · Double-click to ${world.focusCluster ? "focus cluster" : "maximize"}`
            : "Drag to move · Double-click to maximize"}
          onDoubleClick={!maximized && world?.focusCluster ? world.focusCluster : toggle}
        >
          <Icon name={maximized ? "monitor" : "grip"} size={16} />
          {title}
        </div>
        {controls}
        {world?.toggleLinked && (
          <button type="button" className={`iconBtn canvasToggleLinked${world.item.linkedHidden ? " iconBtnActive" : ""}`}
            title={world.item.linkedHidden ? "Show linked" : "Hide linked"}
            aria-label={world.item.linkedHidden ? "Show linked" : "Hide linked"}
            aria-expanded={!world.item.linkedHidden} onClick={world.toggleLinked}>
            <Icon name={world.item.linkedHidden ? "chevron-right" : "chevron-down"} />
          </button>
        )}
        {world && <LinkButton world={world} />}
        {world && (
          <button type="button" className="iconBtn" title="Minimize window" aria-label="Minimize window" onClick={world.minimize}>
            <Icon name="minimize" size={15} />
          </button>
        )}
        <button type="button" className="iconBtn" title={toggleLabel} aria-label={toggleLabel} onClick={toggle}>
          <Icon name={maximized ? "restore" : "maximize"} size={15} />
        </button>
      </div>}
      {children}
      {!inline && !maximized && resizeEdges.map((edge) => (
        <div key={edge} aria-hidden="true" className={`canvasEdge canvasEdge-${edge}`} data-window-handle={edge} />
      ))}
    </div>
  );
}
