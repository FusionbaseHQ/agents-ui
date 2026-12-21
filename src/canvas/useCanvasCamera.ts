import { useLayoutEffect, useRef } from "react";
import { zoomAt, type Camera } from "./projectCanvas";

export function useCanvasCamera(key: string, camera: Camera | undefined, save: (camera: Camera) => void) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef(save);
  useLayoutEffect(() => { saveRef.current = save; });

  useLayoutEffect(() => {
    const viewport = viewportRef.current!;
    const stage = stageRef.current!;
    if (!camera) {
      stage.style.removeProperty("transform");
      delete stage.dataset.zoom;
      delete stage.dataset.panX;
      delete stage.dataset.panY;
      stage.style.removeProperty("--canvas-zoom");
      return;
    }
    const commit = saveRef.current;
    let current = camera;
    let frame = 0;
    let timer = 0;
    let space = false;
    let drag: { id: number; x: number; y: number; start: Camera } | null = null;

    function paint() {
      frame = 0;
      const { zoom, panX, panY } = current;
      // Pin the terminal cell grid during a pinch. At rest, project at
      // physical size and let each terminal fit once at the final zoom.
      const scale = timer ? zoom / (Number(stage.dataset.zoom) || zoom) : 1;
      const x = Math.round(panX), y = Math.round(panY);
      stage.style.transform = `translate3d(${x}px,${y}px,0) scale(${scale})`;
      stage.dataset.panX = String(x);
      stage.dataset.panY = String(y);
      if (drag || timer) stage.dispatchEvent(new CustomEvent("canvasmotion", { detail: { x, y, zoom } }));
      if (!timer && stage.dataset.zoom !== String(zoom)) {
        stage.dataset.zoom = String(zoom);
        stage.style.setProperty("--canvas-zoom", String(zoom));
        stage.dispatchEvent(new Event("canvaszoom"));
      }
      if (zoomRef.current) zoomRef.current.textContent = Math.round(zoom * 100) + "%";
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }
    function flush() {
      if (!timer) return;
      clearTimeout(timer);
      timer = 0;
      delete viewport.dataset.wheeling;
      cancelAnimationFrame(frame);
      paint();
      stage.dispatchEvent(new Event("canvasmotionend"));
      commit(current);
    }
    function wheel(event: WheelEvent) {
      const zooming = event.ctrlKey || event.metaKey;
      if (!zooming && (event.target as Element).closest(".canvasWindow")) return;
      event.preventDefault();
      event.stopPropagation();
      if (drag || viewport.dataset.windowGesture) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1;
      if (zooming) {
        const bounds = viewport.getBoundingClientRect();
        current = zoomAt(current, current.zoom * Math.exp(-event.deltaY * unit * 0.003),
          event.clientX - bounds.left, event.clientY - bounds.top);
      } else {
        current = { ...current, panX: current.panX - event.deltaX * unit, panY: current.panY - event.deltaY * unit };
      }
      schedule();
      if (!timer) viewport.dataset.wheeling = "true";
      clearTimeout(timer);
      timer = window.setTimeout(flush, 100);
    }
    function down(event: PointerEvent) {
      flush();
      if (!event.isPrimary || drag || viewport.dataset.windowGesture || !viewport.contains(event.target as Node)) return;
      const background = event.target === viewport || event.target === stage;
      if (event.button === 1 && (event.target as Element).closest?.("[data-model-viewport]")) return;
      if (event.button !== 1 && !(event.button === 0 && (space || background))) return;
      event.preventDefault();
      event.stopPropagation();
      viewport.focus({ preventScroll: true });
      viewport.setPointerCapture(event.pointerId);
      viewport.dataset.panning = "true";
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, start: current };
    }
    function move(event: PointerEvent) {
      if (!drag || drag.id !== event.pointerId) return;
      event.stopPropagation();
      current = { ...drag.start, panX: drag.start.panX + event.clientX - drag.x, panY: drag.start.panY + event.clientY - drag.y };
      schedule();
    }
    function finish(cancel: boolean) {
      if (!drag) return;
      const { start, id } = drag;
      drag = null;
      delete viewport.dataset.panning;
      if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id);
      stage.dispatchEvent(new Event("canvasmotionend"));
      if (cancel) current = start;
      else if (current.panX !== start.panX || current.panY !== start.panY) commit(current);
      schedule();
    }
    function up(event: PointerEvent) {
      if (event.pointerId !== drag?.id) return;
      if (event.type === "pointerup") move(event);
      finish(event.type !== "pointerup");
    }
    function keyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && drag) {
        event.preventDefault();
        event.stopImmediatePropagation();
        finish(true);
      }
      // Never steal spaces typed into xterm, the remote desktop, or a form.
      if (event.code !== "Space" || event.metaKey || event.ctrlKey || event.altKey ||
          (event.target !== document.body && event.target !== viewport)) return;
      event.preventDefault();
      space = true;
      viewport.dataset.space = "true";
    }
    function keyUp(event?: KeyboardEvent) {
      if (event && event.code !== "Space") return;
      space = false;
      delete viewport.dataset.space;
    }
    function blur() {
      keyUp();
      finish(true);
      flush();
    }
    paint();
    viewport.addEventListener("wheel", wheel, { capture: true, passive: false });
    window.addEventListener("pointerdown", down, true);
    viewport.addEventListener("pointermove", move);
    viewport.addEventListener("pointerup", up);
    viewport.addEventListener("pointercancel", up);
    viewport.addEventListener("lostpointercapture", up);
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", blur);
    window.addEventListener("pagehide", flush);
    return () => {
      viewport.removeEventListener("wheel", wheel, true);
      window.removeEventListener("pointerdown", down, true);
      viewport.removeEventListener("pointermove", move);
      viewport.removeEventListener("pointerup", up);
      viewport.removeEventListener("pointercancel", up);
      viewport.removeEventListener("lostpointercapture", up);
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("pagehide", flush);
      blur();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [key, camera]);

  return { viewportRef, stageRef, zoomRef };
}
