import React, { useLayoutEffect, useRef } from "react";
import { Icon } from "../components/Icon";
import { descendants } from "./clusters";
import type { CanvasItem, Point } from "./projectCanvas";
import { projectRect, type WindowRect } from "./windowGeometry";
import type { WindowBinding } from "./CanvasWindow";

type Preview = { id: string; rect: WindowRect; together: boolean };
export function previewCluster(stage: HTMLElement, detail: Preview | null) {
  stage.dispatchEvent(new CustomEvent("canvaspreview", { detail }));
}

function curve(a: Point, b: Point, horizontal = true) {
  const x = (a.x + b.x) / 2;
  const y = (a.y + b.y) / 2;
  const controls = horizontal ? `${x} ${a.y} ${x} ${b.y}` : `${a.x} ${y} ${b.x} ${y}`;
  return `M${a.x} ${a.y} C${controls} ${b.x} ${b.y}`;
}

function tether(parent: WindowRect, child: WindowRect) {
  const a = { x: parent.x + parent.width / 2, y: parent.y + parent.height / 2 };
  const b = { x: child.x + child.width / 2, y: child.y + child.height / 2 };
  const horizontal = Math.abs(b.x - a.x) / (parent.width + child.width) >
    Math.abs(b.y - a.y) / (parent.height + child.height);
  if (horizontal) {
    const sign = Math.sign(b.x - a.x);
    a.x += sign * parent.width / 2;
    b.x -= sign * (child.width / 2 + 3);
  } else {
    const sign = Math.sign(b.y - a.y);
    a.y += sign * parent.height / 2;
    b.y -= sign * (child.height / 2 + 3);
  }
  return curve(a, b, horizontal);
}

// The dragged frame owns the animation clock. Apply its delta to companions
// and the SVG in the very same frame. Only pointerup edits the project.
export function CanvasTethers({ items, front }: { items: CanvasItem[]; front?: string }) {
  const ref = useRef<SVGSVGElement>(null);
  const last = useRef<Preview | null>(null);
  const ids = new Set(items.map((item) => item.itemId));
  const links = items.filter((i) => i.parentId && ids.has(i.parentId));
  useLayoutEffect(() => {
    const svg = ref.current!;
    const stage = svg.parentElement!;
    const paths = svg.querySelectorAll("path[data-tether]");
    const frames = new Map<string, HTMLElement>();
    let group: Set<string> | undefined;
    function draw(event?: Event) {
      if (event?.type === "canvaspreview") last.current = (event as CustomEvent<Preview | null>).detail;
      const preview = last.current;
      const zoom = Number(stage.dataset.zoom) || 1;
      const start = preview && items.find((i) => i.itemId === preview.id);
      if (preview?.together && start && !group) {
        group = descendants(items, start.itemId, true);
        group.delete(start.itemId);
        for (const el of stage.querySelectorAll<HTMLElement>(".canvasWindow[data-item-id]")) {
          if (group.has(el.dataset.itemId!)) frames.set(el.dataset.itemId!, el);
        }
      }
      const boxes = new Map<string, WindowRect>();
      for (const item of items) {
        let rect: WindowRect = item;
        if (preview && start) {
          if (item === start) rect = preview.rect;
          else if (group?.has(item.itemId)) rect = {
            ...item, x: item.x + (preview.rect.x - start.x), y: item.y + (preview.rect.y - start.y),
          };
        }
        const box = projectRect(rect, zoom);
        boxes.set(item.itemId, box);
        const frame = frames.get(item.itemId);
        if (frame) frame.style.transform = `translate3d(${box.x}px,${box.y}px,0)`;
      }
      links.forEach((item, index) => {
        paths[index].setAttribute("d", tether(boxes.get(item.parentId!)!, boxes.get(item.itemId)!));
      });
      if (!preview) { group = undefined; frames.clear(); }
    }
    draw();
    stage.addEventListener("canvaszoom", draw);
    stage.addEventListener("canvaspreview", draw);
    return () => {
      stage.removeEventListener("canvaszoom", draw);
      stage.removeEventListener("canvaspreview", draw);
    };
  });
  return (
    <svg ref={ref} className="canvasTethers" aria-hidden="true">
      <defs><marker id="canvasArrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
        <path d="M0 0L8 4 0 8Z" fill="var(--accent)" />
      </marker></defs>
      {links.map((i) => <path key={i.itemId} data-tether={i.itemId}
        data-selected={front === i.itemId || front === i.parentId || undefined} markerEnd="url(#canvasArrow)" />)}
    </svg>
  );
}

export function LinkButton({ world }: { world: WindowBinding }) {
  const cancel = useRef<(() => void) | null>(null);
  const dragged = useRef(false);
  useLayoutEffect(() => () => cancel.current?.(), []);
  function start(e: React.PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0 || !e.isPrimary || cancel.current || world.maximized) return;
    const button = e.currentTarget;
    const viewport = button.closest<HTMLElement>(".canvasViewport")!;
    const line = viewport.querySelector<SVGPathElement>(".canvasWire path")!;
    const bounds = viewport.getBoundingClientRect();
    const id = e.pointerId;
    const from = { x: e.clientX - bounds.left, y: e.clientY - bounds.top };
    let to = from;
    let frame = 0;
    let candidate: HTMLElement | null = null;
    dragged.current = false;
    button.setPointerCapture(id);
    function paint() {
      frame = 0;
      line.setAttribute("d", curve(from, to));
      const hit = document.elementFromPoint(to.x + bounds.left, to.y + bounds.top);
      const target = hit?.closest<HTMLElement>(".canvasWindow[data-item-id]");
      const valid = target && viewport.contains(target) && world.canLink(target.dataset.itemId!) ? target : null;
      if (candidate === valid) return;
      if (candidate) delete candidate.dataset.linkTarget;
      candidate = valid;
      if (candidate) candidate.dataset.linkTarget = "true";
    }
    function move(event: PointerEvent) {
      if (event.pointerId !== id) return;
      to = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      if (!dragged.current && Math.hypot(to.x - from.x, to.y - from.y) < 4) return;
      dragged.current = true;
      viewport.dataset.windowGesture = "link";
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function end(event: PointerEvent) {
      if (event.pointerId !== id) return;
      move(event);
      if (dragged.current && event.type === "pointerup") {
        cancelAnimationFrame(frame);
        paint();
        if (candidate) world.link(candidate.dataset.itemId);
      }
      cleanup();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") cleanup();
    }
    function cleanup() {
      cancelAnimationFrame(frame);
      if (candidate) delete candidate.dataset.linkTarget;
      line.removeAttribute("d");
      delete viewport.dataset.windowGesture;
      button.removeEventListener("pointermove", move);
      button.removeEventListener("pointerup", end);
      button.removeEventListener("pointercancel", cleanup);
      button.removeEventListener("lostpointercapture", cleanup);
      window.removeEventListener("blur", cleanup);
      window.removeEventListener("keydown", escape, true);
      if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
      cancel.current = null;
    }
    cancel.current = cleanup;
    button.addEventListener("pointermove", move);
    button.addEventListener("pointerup", end);
    button.addEventListener("pointercancel", cleanup);
    button.addEventListener("lostpointercapture", cleanup);
    window.addEventListener("blur", cleanup);
    window.addEventListener("keydown", escape, true);
  }
  const linked = Boolean(world.item.parentId);
  return (
    <button className={`iconBtn canvasLink${linked ? " iconBtnActive" : ""}`} type="button"
      aria-label={linked ? "Unlink" : "Link to…"} onPointerDown={start}
      title={`${linked ? "Unlink" : "Link to…"} · Drag onto a parent window · Right-click for actions`}
      onClick={(event) => {
        if (event.detail && dragged.current) return;
        if (linked) world.link();
        else {
          const rect = event.currentTarget.getBoundingClientRect();
          world.menu({ x: rect.left, y: rect.bottom });
        }
      }}>
      <Icon name="link" />
    </button>
  );
}
