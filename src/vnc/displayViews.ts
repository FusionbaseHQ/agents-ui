import { Damage, observeFramebuffer } from "./commits";
import { nativeDamage } from "./nativeDamage";
import { Channel, invoke } from "@tauri-apps/api/core";
import type RFB from "@novnc/novnc/core/rfb.js";
import { framebufferPoint } from "./displayLayout";
import { sendPointer } from "./remoteDesktop";
import type { WindowRect } from "../canvas/windowGeometry";

type DisplayView = { canvas: HTMLCanvasElement; screen: WindowRect };

// A pending move from one display must never follow a button press in
// another. Share one move queue and flush button changes immediately.
function sharedPointer(rfb: RFB, socket: WebSocket) {
  let frame = 0;
  let last: { x: number; y: number } | null = null;
  let buttons = 0;
  function cancel() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  }
  function flush() {
    frame = 0;
    if (last && !rfb.viewOnly && socket.readyState === WebSocket.OPEN) {
      sendPointer(socket, last.x, last.y, buttons);
    }
  }
  function send(point: { x: number; y: number }, mask: number, move = false) {
    if (move && last?.x === point.x && last.y === point.y && buttons === mask) return;
    last = point;
    buttons = mask;
    if (move) {
      if (!frame) frame = requestAnimationFrame(flush);
    } else {
      cancel();
      flush();
    }
  }
  return { send, cancel };
}

function bindPointer({ canvas, screen }: DisplayView, rfb: RFB, pointerQueue: ReturnType<typeof sharedPointer>) {
  let captured: number | null = null;
  let last: { x: number; y: number } | null = null;
  let mask = 0;
  let wheelX = 0;
  let wheelY = 0;
  const point = (e: MouseEvent) => framebufferPoint(screen, canvas.getBoundingClientRect(), e.clientX, e.clientY);
  function send(buttons: number) {
    if (last) pointerQueue.send(last, buttons);
  }
  function release() {
    if (mask) send(0);
    mask = 0;
    const id = captured;
    captured = null;
    if (id !== null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
  }
  function pointer(e: PointerEvent) {
    if (!e.isPrimary || (captured !== null && e.pointerId !== captured)) return;
    if (e.type === "pointerdown") {
      e.preventDefault();
      rfb.focus({ preventScroll: true });
    }
    if (rfb.viewOnly) return;
    if (e.type === "pointerdown") {
      captured = e.pointerId;
      canvas.setPointerCapture(captured);
    }
    // A drag started on the chrome, a scrollbar or outside this window.
    if (captured === null && (e.buttons || e.type === "pointerup")) return;
    const next = point(e);
    if (!next) return;
    // DOM buttons are left/right/middle. RFB uses left/middle/right.
    const buttons = (e.buttons & 1) | ((e.buttons & 2) << 1) | ((e.buttons & 4) >> 1);
    const move = e.type === "pointermove" && buttons === mask;
    last = next;
    mask = buttons;
    pointerQueue.send(next, mask, move);
    if (e.type === "pointerup") release();
  }
  function wheel(e: WheelEvent) {
    if (rfb.viewOnly || (e.altKey && canvas.dataset.scale === "actual")) return;
    e.preventDefault();
    e.stopPropagation();
    last = point(e);
    const unit = e.deltaMode === 0 ? 1 : 50;
    wheelX += e.deltaX * unit;
    wheelY += e.deltaY * unit;
    // Match noVNC's 50 CSS pixel threshold for trackpads.
    if (Math.abs(wheelX) >= 50) {
      send(mask | (wheelX < 0 ? 32 : 64));
      send(mask);
      wheelX = 0;
    }
    if (Math.abs(wheelY) >= 50) {
      send(mask | (wheelY < 0 ? 8 : 16));
      send(mask);
      wheelY = 0;
    }
  }
  const suppress = (e: Event) => e.preventDefault();
  const focus = () => rfb.focus({ preventScroll: true });
  canvas.addEventListener("focus", focus);
  canvas.addEventListener("pointerdown", pointer);
  canvas.addEventListener("pointermove", pointer);
  canvas.addEventListener("pointerup", pointer);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("lostpointercapture", release);
  canvas.addEventListener("wheel", wheel, { passive: false });
  canvas.addEventListener("contextmenu", suppress);
  window.addEventListener("blur", release);
  return () => {
    release();
    canvas.removeEventListener("focus", focus);
    canvas.removeEventListener("pointerdown", pointer);
    canvas.removeEventListener("pointermove", pointer);
    canvas.removeEventListener("pointerup", pointer);
    canvas.removeEventListener("pointercancel", release);
    canvas.removeEventListener("lostpointercapture", release);
    canvas.removeEventListener("wheel", wheel);
    canvas.removeEventListener("contextmenu", suppress);
    window.removeEventListener("blur", release);
  };
}

export function bindDisplayViews(master: HTMLCanvasElement, views: DisplayView[], rfb: RFB, socket: WebSocket, bridge?: string) {
  let native: ReturnType<typeof nativeDamage> | undefined;
  let ready = false, failed = false;
  let stream: Channel<boolean> | undefined;
  const sources = new Set<HTMLCanvasElement>();
  const presented = new Set<HTMLCanvasElement>();
  const pointer = sharedPointer(rfb, socket);
  const targets = views.map((view) => ({
    ...view,
    ctx: view.canvas.getContext("2d", { alpha: false }),
    unbind: bindPointer(view, rfb, pointer),
    changes: new Damage(),
  }));
  function restore(canvas: HTMLCanvasElement) {
    if (!presented.delete(canvas)) return;
    const target = targets.find(t => t.canvas === canvas);
    if (target) paintTarget(target);
  }
  function stop() {
    stream = undefined;
    native?.dispose();
    native = undefined;
    ready = false;
    for (const { canvas } of targets) {
      canvas.removeAttribute("data-video-ready");
      restore(canvas);
    }
    sources.clear();
  }
  function projection(e: Event) {
    const canvas = e.currentTarget as HTMLCanvasElement;
    const enabled = (e as CustomEvent<boolean>).detail;
    if (e.type === "canvas-present") {
      if (enabled && ready) presented.add(canvas);
      else restore(canvas);
      return;
    }
    if (!enabled) {
      sources.delete(canvas);
      if (!sources.size) stop();
      else canvas.removeAttribute("data-video-ready");
      return;
    }
    const session = canvas.closest<HTMLElement>("[data-vnc-session-id]")?.dataset.vncSessionId;
    if (!session || failed) return;
    sources.add(canvas);
    if (ready) canvas.toggleAttribute("data-video-ready", true);
    if (native || stream) return;
    if (!bridge) { mirror(session); return; }
    // Both crops share a single native subscription. Rust sends only readiness
    // and failure notifications. The live master remains available for input,
    // a missing decoder, or an immediate return to web rendering.
    const channel = stream = new Channel<boolean>();
    const fallback = () => {
      if (stream !== channel) return;
      stream = undefined;
      ready = false;
      for (const source of sources) {
        source.removeAttribute("data-video-ready");
        restore(source);
      }
      mirror(session);
    };
    channel.onmessage = ok => {
      if (stream !== channel) return;
      if (ok) attached();
      else fallback();
    };
    void invoke<boolean>("native_canvas_stream", { session, bridge, status: channel })
      .then(ok => { if (!ok) fallback(); }, fallback);
  }
  function attached() {
    ready = true;
    for (const source of sources) source.toggleAttribute("data-video-ready", true);
  }
  function mirror(session: string) {
    native = nativeDamage(master, session,
      data => invoke("native_canvas_pixels", data), () => { failed = true; stop(); },
      attached);
    native.damage(0, 0, master.width, master.height);
  }
  for (const { canvas } of targets) {
    canvas.addEventListener("canvas-video", projection);
    canvas.addEventListener("canvas-present", projection);
    canvas.dispatchEvent(new Event("canvas-source", { bubbles: true }));
  }
  function syncCursor() {
    for (const { canvas } of targets) {
      canvas.style.cursor = rfb.viewOnly || master.style.cursor === "none" ? "default" : master.style.cursor;
    }
  }
  const observer = new MutationObserver(syncCursor);
  observer.observe(master, { attributeFilter: ["style"] });
  syncCursor();

  let animation = 0;
  function paintTarget(target: typeof targets[number]) {
    const { ctx, screen, changes } = target;
    if (ctx) changes.paint((x, y, w, h) => {
      ctx.drawImage(master, x, y, w, h, x - screen.x, y - screen.y, w, h);
    });
    changes.reset();
  }
  function paint() {
    animation = 0;
    for (const target of targets) {
      // While Metal is presenting, keep only the bounds of changes made
      // since handoff. Restoring a static display costs no canvas readback.
      if (!presented.has(target.canvas)) paintTarget(target);
    }
  }
  function invalidate(x: number, y: number, width: number, height: number) {
    for (const target of targets) {
      const { screen } = target;
      const left = Math.max(x, screen.x);
      const top = Math.max(y, screen.y);
      const right = Math.min(x + width, screen.x + screen.width);
      const bottom = Math.min(y + height, screen.y + screen.height);
      if (left >= right || top >= bottom) continue;
      target.changes.add(left, top, right - left, bottom - top);
      if (!animation && !presented.has(target.canvas)) animation = requestAnimationFrame(paint);
    }
  }

  const detach = observeFramebuffer(master, rfb, invalidate, () => native);
  invalidate(0, 0, master.width, master.height);
  return () => {
    detach();
    if (animation) cancelAnimationFrame(animation);
    for (const { canvas } of targets) {
      canvas.removeEventListener("canvas-video", projection);
      canvas.removeEventListener("canvas-present", projection);
    }
    stop();
    pointer.cancel();
    observer.disconnect();
    for (const target of targets) target.unbind();
  };
}
