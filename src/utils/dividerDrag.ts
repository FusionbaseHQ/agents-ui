import type { PointerEvent as ReactPointerEvent } from "react";

// Keep the pointer over the divider even while crossing another terminal,
// remote display or iframe. One preview per frame, one state commit on release.
export function trackDivider(
  event: ReactPointerEvent<HTMLElement>,
  axis: "x" | "y",
  preview: (delta: number) => void,
  finish: (commit: boolean) => void,
): () => void {
  event.preventDefault();
  const { currentTarget: handle, pointerId } = event;
  const coordinate = axis === "x" ? "clientX" : "clientY";
  const start = event[coordinate];
  const capture = { capture: true };
  const body = document.body.style;
  const { cursor, userSelect, webkitUserSelect } = body;
  let latest = 0, applied = 0;
  let frame: number | undefined;
  let ended = false;

  function apply() {
    frame = undefined;
    if (latest === applied) return;
    applied = latest;
    preview(applied);
  }

  function move(e: PointerEvent) {
    if (e.pointerId !== pointerId) return;
    latest = e[coordinate] - start;
    if (frame === undefined) frame = requestAnimationFrame(apply);
  }

  function end(commit: boolean) {
    if (ended) return;
    ended = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    document.removeEventListener("pointermove", move, capture);
    document.removeEventListener("pointerup", up, capture);
    document.removeEventListener("pointercancel", lost, capture);
    handle.removeEventListener("lostpointercapture", lost);
    window.removeEventListener("blur", blur);
    try {
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    } catch { /* the handle or pointer may already be gone */ }
    body.cursor = cursor;
    body.userSelect = userSelect;
    body.webkitUserSelect = webkitUserSelect;
    if (commit) apply();
    finish(commit);
  }

  function up(e: PointerEvent) {
    if (e.pointerId !== pointerId) return;
    latest = e[coordinate] - start;
    end(true);
  }

  function lost(e: PointerEvent) {
    if (e.pointerId === pointerId) end(true);
  }

  function blur() { end(true); }

  try { handle.setPointerCapture(pointerId); } catch { /* document listeners still work */ }
  body.cursor = axis === "x" ? "ew-resize" : "ns-resize";
  body.userSelect = "none";
  body.webkitUserSelect = "none";
  document.addEventListener("pointermove", move, capture);
  document.addEventListener("pointerup", up, capture);
  document.addEventListener("pointercancel", lost, capture);
  handle.addEventListener("lostpointercapture", lost);
  window.addEventListener("blur", blur);
  return () => end(false);
}
