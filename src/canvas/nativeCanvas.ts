import { useLayoutEffect, useMemo, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { TerminalRegistry } from "../SessionTerminal";
import type { TerminalPaneSession } from "../components/TerminalPane";
import type { useProjectCanvas } from "./useProjectCanvas";
import { projectRect, type WindowRect } from "./windowGeometry";
import { observeWorkspaceLayers, overlaps, visibleWorkspaceRect, workspacePanels, workspacePopup } from "../utils/workspaceGeometry";

type World = ReturnType<typeof useProjectCanvas>;
type Drag = { id: string; rect: WindowRect; together: boolean };
type Motion = { scale: number; panX: number; panY: number; drag?: Drag };
type Layer = { id: string; parent?: string; rect: WindowRect };
type Surface = { item: string; session: string; rect: WindowRect } & (
  { kind: "terminal"; cols: number; rows: number; fg: number; bg: number } |
  { kind: "display"; source: WindowRect }
);
type Model = { width: number; height: number; viewport: WindowRect; live: string[]; remotes: string[]; layers: Layer[]; surfaces: Surface[] };

const changed = ".canvasWindow,.terminalSearchBar,.terminalClipboardNotice,.vncOverlay,canvas[data-vnc-display]";

const inside = (a: DOMRect, b: DOMRect) => a.width > 0 && a.height > 0 &&
  a.left >= b.left && a.top >= b.top && a.right <= b.right && a.bottom <= b.bottom;
function relative(r: DOMRect, x = 0, y = 0) {
  return { x: r.left - x, y: r.top - y, width: r.width, height: r.height };
}
function color(css?: string) {
  return css && /^#[0-9a-f]{6}$/i.test(css) ? parseInt(css.slice(1), 16) : undefined;
}

let sequence = 0;
const nextRevision = () => sequence = Math.max(sequence + 1, Math.round(performance.timeOrigin * 1000 + performance.now() * 1000));

// A single click-through layer in the existing WKWebView's window. Layout,
// stacking, scrolling, links, input, and persistence stay with CanvasWindow.
// Never project a surface that could cover another piece of app UI.
export function useNativeCanvas(world: World, sessions: TerminalPaneSession[], registry: React.MutableRefObject<TerminalRegistry>, theme: string,
  primary: string | null, secondary: string | null) {
  const { viewportRef, stageRef } = world;
  const enabled = "__TAURI_INTERNALS__" in window && /Macintosh|Mac OS X/.test(navigator.userAgent);
  const liveIds = useMemo(() => {
    const ids = new Set<string>();
    if (enabled) {
      for (const s of sessions) if (!s.closing && !s.exited && s.sessionKind !== "vnc") ids.add(s.id);
    }
    return ids;
  }, [enabled, sessions]);
  const latest = useRef(liveIds);
  const refresh = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const previous = latest.current;
    if (previous === liveIds) return;
    latest.current = liveIds;
    if (!viewportRef.current?.classList.contains("canvasViewport")) {
      // Only a lifecycle change to the inline primary or secondary can
      // affect eligibility. Newly focused panes are measured below.
      if ((!primary || previous.has(primary) === liveIds.has(primary)) &&
          (!secondary || previous.has(secondary) === liveIds.has(secondary))) return;
    } else if (previous.size === liveIds.size && [...liveIds].every(id => previous.has(id))) return;
    refresh.current();
  }, [liveIds, primary, secondary, viewportRef]);
  useLayoutEffect(() => refresh.current(), [world.key, world.toolbar?.view, world.maximized, theme]);
  const switchPane = useRef(() => {});
  useLayoutEffect(() => switchPane.current(), [world.key, primary, secondary]);

  useLayoutEffect(() => {
    const root = viewportRef.current, stage = stageRef.current;
    const viewport = root?.closest<HTMLElement>(".terminalPane");
    if (!enabled || !viewport || !root || !stage) return;
    const row = viewport.closest<HTMLElement>(".workspaceRow");
    let disposed = false, failed = false;
    let animation = 0, timer = 0, revision = 0;
    let last: Model | null = null;
    let lastPayload = "";
    let requested: HTMLElement[] = [];
    let moving = false, composing = false, coveredViewport = false;
    let base = { x: 0, y: 0, zoom: 1 };
    let originX = 0, originY = 0;
    let motionId = 0, pending = false;
    let next: Motion | undefined;

    function sendMotion() {
      if (!next || !last?.surfaces.length || disposed || failed) return;
      // These covers stay fixed while the world moves. A previously clear
      // surface could travel behind one without another DOM measurement.
      if (coveredViewport) { suspend(); return; }
      if (pending) return;
      const motion = next, ticket = revision;
      next = undefined;
      pending = true;
      // At most one packet in flight. Drop superseded pointer samples.
      void invoke("native_canvas_motion", { revision, sequence: ++motionId, motion })
        .catch(() => { if (!disposed && revision === ticket) disable(); })
        .finally(() => { pending = false; sendMotion(); });
    }
    function preview(event: Event) {
      if (!moving) return;
      const drag = (event as CustomEvent<Drag | null>).detail;
      if (!drag) { endMotion(); return; }
      const rect = projectRect(drag.rect, base.zoom);
      rect.x += base.x;
      rect.y += base.y;
      next = { panX: 0, panY: 0, scale: 1, drag: { ...drag, rect } };
      sendMotion();
    }
    function camera(event: Event) {
      const { x, y, zoom } = (event as CustomEvent<typeof base>).detail;
      const scale = zoom / base.zoom;
      moving = true;
      next = { panX: originX + x - base.x * scale, panY: originY + y - base.y * scale, scale };
      sendMotion();
    }
    function endMotion() {
      if (!moving) return;
      moving = false;
      next = undefined;
      lastPayload = "";
      request();
    }
    const observed = new Set<Element>();
    const terminalListeners = new Map<Element, () => void>();
    const video = new Set<HTMLCanvasElement>();
    const presented = new Set<HTMLElement>();

    function fallback() {
      for (const el of presented) el.dispatchEvent(new CustomEvent("canvas-present", { detail: false }));
      presented.clear();
    }
    function stopVideo(canvas: HTMLCanvasElement) {
      canvas.dispatchEvent(new CustomEvent("canvas-video", { detail: false }));
      video.delete(canvas);
    }
    function send(model: Model | null, targets: HTMLElement[] = [], sources: HTMLCanvasElement[] = []) {
      const payload = JSON.stringify(model);
      if (payload === lastPayload && targets.length === requested.length && targets.every((el, i) => requested[i] === el) &&
          sources.length === video.size && sources.every(c => video.has(c))) return;
      lastPayload = payload;
      last = model;
      next = undefined;
      requested = targets;
      // ac_embed hides the previous drawable on every new layout, even
      // when the same terminal survives a split, resize or theme change.
      // Let the mirror draw until this exact revision has been presented.
      fallback();
      const ticket = revision = nextRevision();
      void invoke<string[] | null>("native_canvas", { model, revision: ticket }).then(painted => {
        if (disposed || ticket !== revision || !model) return;
        if (!painted) { disable(); return; }
        for (const c of [...video]) if (!sources.includes(c)) stopVideo(c);
        for (const canvas of sources) {
          video.add(canvas);
          canvas.dispatchEvent(new CustomEvent("canvas-video", { detail: true }));
        }
        for (const [i, el] of targets.entries()) {
          if (!el.isConnected || !painted.includes(model.surfaces[i].item)) {
            if (presented.delete(el)) el.dispatchEvent(new CustomEvent("canvas-present", { detail: false }));
            continue;
          }
          if (presented.has(el)) continue;
          presented.add(el);
          el.dispatchEvent(new CustomEvent("canvas-present", { detail: true }));
        }
      }).catch(() => { if (!disposed && ticket === revision) disable(); });
    }
    function disable() {
      if (failed || disposed) return;
      failed = true;
      fallback();
      for (const c of [...video]) stopVideo(c);
      if (last) send(null);
    }
    function suspend() {
      if (last?.surfaces.length) send({ ...last, surfaces: [] }, [], [...video]);
    }
    function request() {
      if (!failed && !disposed && !animation && !timer) animation = requestAnimationFrame(measure);
    }
    function settle() {
      if (failed || disposed || moving) return;
      suspend();
      cancelAnimationFrame(animation);
      animation = 0;
      clearTimeout(timer);
      timer = window.setTimeout(() => { timer = 0; request(); }, 95);
    }
    function measure() {
      animation = 0;
      if (disposed || failed || moving) return;
      if (document.hidden || !viewport!.isConnected) { detached(); return; }
      const canvas = root!.classList.contains("canvasViewport");
      const area = canvas ? root! : viewport!;
      const bounds = area.getBoundingClientRect();
      const vp = visibleWorkspaceRect(bounds, row);
      // Pinch magnification is applied by WebKit after layout. The sibling
      // Metal view can only use layout coordinates while the viewports agree.
      const visual = window.visualViewport;
      if (visual && (visual.scale !== 1 || visual.offsetLeft || visual.offsetTop)) { suspend(); return; }
      if (!vp.width || !vp.height) {
        detached();
        return;
      }
      // A synchronous pane switch can precede this commit's mutation callback.
      layersObserver.flush();
      if (composing || getComputedStyle(area).visibility !== "visible" ||
          area.matches("[data-panning],[data-window-gesture],[data-split-resizing]") || viewport!.closest(".workspaceResizing")) { suspend(); return; }
      const panels: Element[] = [];
      for (const el of layersObserver.elements) {
        if (el.matches(workspacePopup) && el.getClientRects().length) { suspend(); return; }
        if (el.matches(workspacePanels)) panels.push(el);
      }
      // Motion events use the origin of the complete stage. The native
      // surface starts at the portion still visible after workspace scroll.
      originX = bounds.left - vp.left;
      originY = bounds.top - vp.top;
      base = { x: originX + (Number(stage!.dataset.panX) || 0), y: originY + (Number(stage!.dataset.panY) || 0),
        zoom: Number(stage!.dataset.zoom) || 1 };
      // Rust only checks membership for actual terminal surfaces. A hidden
      // PTY opening or closing must not reset a presented foreground layout.
      const live: string[] = [];
      const surfaces: Surface[] = [], targets: HTMLElement[] = [], sources: HTMLCanvasElement[] = [];
      const items = Array.from(stage!.querySelectorAll<HTMLElement>(canvas
        ? ".canvasWindow[data-item-id]:not([hidden])"
        : ".terminalContainer[data-session-id]:not(.terminalHidden,.terminalContainerVnc)"))
        .map(frame => ({ frame, z: Number(frame.style.zIndex), rect: frame.getBoundingClientRect() }))
        .filter(item => item.rect.width && item.rect.height).sort((a, b) => b.z - a.z);
      const current = new Set<Element>();
      const watch = (el: Element) => {
        current.add(el);
        if (!observed.has(el)) { observed.add(el); sizes.observe(el); }
      };
      const covers = panels.map(el => {
        watch(el);
        return el.getBoundingClientRect();
      }).filter(r => r.width && r.height && overlaps(vp, r));
      coveredViewport = covers.length > 0;
      for (const { frame, rect: bounds } of items) {
        const item = frame.dataset.itemId ?? "terminal:" + frame.dataset.sessionId;
        const display = frame.querySelector<HTMLCanvasElement>("canvas[data-vnc-display]");
        const element = display ?? frame.querySelector<HTMLElement>(".terminalSurface .xterm-screen");
        if (!element) continue;
        watch(element);
        if (frame.querySelector(".terminalSearchBar,.terminalClipboardNotice,.vncOverlay,.vncNotice")) continue;
        const boundsPx = element.getBoundingClientRect();
        if (!inside(boundsPx, bounds) || covers.some(r => overlaps(boundsPx, r))) continue;
        // A non-canvas overlay can sit above the viewport without changing
        // the stacking order of any of the project windows.
        const hit = document.elementFromPoint(boundsPx.left + boundsPx.width / 2, boundsPx.top + boundsPx.height / 2);
        if (hit && inside(boundsPx, vp) && !frame.contains(hit) && !hit.closest(".canvasWindow")) continue;
        const rect = relative(boundsPx, vp.left, vp.top);
        if (display) {
          const session = frame.closest<HTMLElement>("[data-vnc-session-id]")?.dataset.vncSessionId;
          if (!session || display.dataset.scale === "actual" || !display.width || !display.height ||
              !inside(boundsPx, display.parentElement!.getBoundingClientRect())) continue;
          sources.push(display);
          if (!display.hasAttribute("data-video-ready")) continue;
          const source = { x: Number(display.dataset.sourceX), y: Number(display.dataset.sourceY),
            width: display.width, height: display.height };
          surfaces.push({ item, kind: "display", session, rect, source });
          targets.push(display);
        } else {
          // A pending xterm fit can still be inside the window frame while
          // extending into the split header or past the content clip. Native
          // layers do not inherit CSS clipping. Recheck after either box fits.
          const surface = element.closest(".terminalSurface");
          if (!surface) continue;
          watch(surface);
          if (!inside(boundsPx, surface.getBoundingClientRect())) continue;
          // Use xterm for interactive links, scrollback and selections.
          const session = element.closest<HTMLElement>("[data-session-id]")?.dataset.sessionId;
          const term = session && registry.current.get(session)?.term;
          if (term && !terminalListeners.has(element)) {
            // Keyboard selection, a scroll-to-marker and a return to the
            // prompt can all change eligibility without any DOM mutations.
            let blocked = term.hasSelection() || term.buffer.active.viewportY !== term.buffer.active.baseY;
            const update = () => {
              const next = term.hasSelection() || term.buffer.active.viewportY !== term.buffer.active.baseY;
              if (next !== blocked) { blocked = next; request(); }
            };
            const selection = term.onSelectionChange(update), scroll = term.onScroll(update);
            const link = new MutationObserver(request);
            link.observe(element, { attributes: true, attributeFilter: ["class"] });
            terminalListeners.set(element, () => { link.disconnect(); selection.dispose(); scroll.dispose(); });
          }
          if (!session || !term || !latest.current.has(session) || viewport!.dataset.searchSession === session ||
              element.closest(".xterm-cursor-pointer") ||
              term.hasSelection() || term.buffer.active.viewportY !== term.buffer.active.baseY ||
              !term.cols || !term.rows || term.cols > 600 || term.rows > 300) continue;
          const fg = color(term.options.theme?.foreground), bg = color(term.options.theme?.background);
          if (fg === undefined || bg === undefined) continue;
          live.push(session);
          surfaces.push({ item, kind: "terminal", session, rect, cols: term.cols, rows: term.rows, fg, bg });
          targets.push(element);
        }
      }
      for (const el of observed) if (!current.has(el)) {
        sizes.unobserve(el);
        observed.delete(el);
        terminalListeners.get(el)?.();
        terminalListeners.delete(el);
      }
      const remotes = [...new Set(sources.map(c => c.closest<HTMLElement>("[data-vnc-session-id]")!.dataset.vncSessionId!))];
      if (!surfaces.length && !remotes.length && !last) return;
      const layers = items.map(({ frame, rect }) => ({ id: frame.dataset.itemId ?? "terminal:" + frame.dataset.sessionId, parent: frame.dataset.canvasParent,
        rect: relative(rect, vp.left, vp.top) }));
      send({ layers, viewport: relative(vp), width: innerWidth, height: innerHeight, live, remotes, surfaces }, targets, sources);
    }
    const sizes = new ResizeObserver(entries => {
      // When a resize crosses into the title-only overview, a retained grid
      // no longer has a content box. It must not project over the title.
      if (moving && entries.some(e => e.target.classList.contains("terminalSurface") && !e.contentRect.height)) suspend();
      else if (entries.some(e => e.target.classList.contains("slidePanelResizing"))) settle();
      else if (!moving) request();
    });
    sizes.observe(viewport);
    sizes.observe(root);
    if (row) sizes.observe(row);
    // At its minimum width a pane can move sideways without resizing.
    // Observe the two pieces of chrome that set the workspace origin.
    const app = viewport.closest(".app");
    const sidebar = app?.querySelector(":scope > .sidebar");
    const header = app?.querySelector(":scope > .main > .topbar");
    if (sidebar) sizes.observe(sidebar);
    if (header) sizes.observe(header);
    // Geometry can move without resizing, for example when a sidebar opens.
    const layersObserver = observeWorkspaceLayers((records, coversChanged) => {
      if (coversChanged) { suspend(); request(); return; }
      for (const r of records) {
        if (r.type === "attributes") {
          if (r.attributeName === "class" || r.attributeName === "role" || r.attributeName === "data-active") continue;
          if (r.attributeName === "data-split-resizing") { settle(); return; }
          if (r.attributeName === "data-video-ready" || r.attributeName === "data-canvas-parent" ||
              r.attributeName === "data-panning" ||
              r.attributeName === "data-window-gesture") { request(); continue; }
          if (r.attributeName === "data-scale" && r.target instanceof HTMLCanvasElement) { settle(); return; }
          if (r.target instanceof Element && (r.target === stage || r.target === viewport ||
              r.target.matches(".canvasWindow") || r.target.contains(viewport))) { settle(); return; }
        } else {
          // A background xterm mounts several layers and can be removed by
          // itself. Neither operation invalidates the displayed terminal.
          // In particular, never extend the geometry debounce for every
          // group of tabs restored behind a foreground shell.
          if (r.target instanceof Element && r.target.closest(".terminalHidden, .canvasWindow[hidden]")) continue;
          for (const node of [...r.addedNodes, ...r.removedNodes]) {
            if (!(node instanceof Element)) continue;
            if (node.matches(".terminalHidden, .canvasWindow[hidden]") ||
                (node.classList.contains("canvasInline") && node.firstElementChild?.classList.contains("terminalHidden"))) continue;
            if (node.matches(changed) || node.querySelector(changed)) { settle(); return; }
            // A newly opened renderer has a ResizeObserver for subsequent
            // fits. Measure it on the next frame, without hiding its peers.
            if (node.matches(".xterm-screen") || node.querySelector(".xterm-screen")) request();
          }
        }
      }
    });
    const layout = new MutationObserver(settle);
    for (let el: HTMLElement | null = viewport; el; el = el.parentElement) {
      layout.observe(el, { attributes: true, attributeFilter: ["class", "style"] });
    }
    function down(e: PointerEvent) {
      if (!(e.target instanceof Element)) return;
      if (root!.classList.contains("canvasViewport") && root!.contains(e.target) && (e.button === 1 || (e.button === 0 &&
          (e.target.closest("[data-window-handle]") || root!.dataset.space || e.target === stage || e.target === root)))) {
        moving = true;
        return;
      }
      // Switching tabs and projects must bypass the resize quiet period.
      if (e.target.closest(".terminalSplitDivider,.workspaceResize,.slidePanelResize")) settle();
    }
    function wheel(e: WheelEvent) {
      if (e.target instanceof Element && e.target.closest(".terminalSurface") && !e.metaKey && !e.ctrlKey) settle();
    }
    function scroll(e: Event) {
      // Appending output can scroll xterm's viewport every frame. Only
      // scrolling an ancestor changes the placement of the native layer.
      if (e.target instanceof Node && e.target.contains(viewport!)) settle();
    }
    function sourceChanged(e: Event) {
      if (!(e.target instanceof HTMLCanvasElement)) return;
      video.delete(e.target);
      request();
    }
    const signal = new AbortController();
    // A command buffer may fail long after the initial layout was accepted.
    // A late failure from a superseded view must not affect its successor.
    void listen<number>("native-canvas-failed", ({ payload }) => {
      if (payload === revision) disable();
    }).then(unlisten => {
      if (disposed) unlisten();
      else signal.signal.addEventListener("abort", unlisten, { once: true });
    }).catch(disable);
    const options = { capture: true, passive: true, signal: signal.signal };
    window.addEventListener("pointerdown", down, options);
    for (const name of ["pointerup", "pointercancel"]) window.addEventListener(name, endMotion, options);
    // Focusing the dragged window blurs a descendant of the old one.
    // Only a blur of the actual application window cancels the gesture.
    window.addEventListener("blur", endMotion, { signal: signal.signal });
    stage.addEventListener("canvaspreview", preview, options);
    stage.addEventListener("canvasmotion", camera, options);
    stage.addEventListener("canvasmotionend", endMotion, options);
    stage.addEventListener("compositionstart", () => { composing = true; suspend(); }, options);
    stage.addEventListener("compositionend", () => { composing = false; request(); }, options);
    window.addEventListener("wheel", wheel, options);
    window.addEventListener("resize", settle, options);
    window.visualViewport?.addEventListener("resize", settle, options);
    window.visualViewport?.addEventListener("scroll", settle, options);
    window.addEventListener("scroll", scroll, options);
    for (const name of ["focusin", "focusout"]) window.addEventListener(name, request, options);
    viewport.addEventListener("canvas-source", sourceChanged, options);
    function detached() {
      if (last) send(null);
      for (const c of [...video]) stopVideo(c);
    }
    document.addEventListener("visibilitychange", () => document.hidden ? detached() : request(), options);
    window.addEventListener("pagehide", detached, options);
    window.addEventListener("pageshow", request, options);
    refresh.current = request;
    switchPane.current = () => {
      if (moving || root.classList.contains("canvasViewport")) return;
      clearTimeout(timer);
      cancelAnimationFrame(animation);
      timer = 0;
      measure();
    };
    request();
    return () => {
      disposed = true;
      next = undefined;
      refresh.current = switchPane.current = () => {};
      signal.abort();
      sizes.disconnect();
      for (const remove of terminalListeners.values()) remove();
      layersObserver.disconnect();
      layout.disconnect();
      cancelAnimationFrame(animation);
      clearTimeout(timer);
      fallback();
      for (const c of [...video]) stopVideo(c);
      if (last) void invoke("native_canvas", { model: null, revision: nextRevision() }).catch(() => {});
    };
  }, [enabled, viewportRef, stageRef, registry]);
}
