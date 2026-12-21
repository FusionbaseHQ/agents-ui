import { invoke } from "@tauri-apps/api/core";
import { observeWorkspaceLayers, visibleWorkspaceRect } from "../../utils/workspaceGeometry";

type Box = { x: number; y: number; width: number; height: number };
type Projection = { width: number; height: number; frame: Box; clip: Box; covers: Box[] };
const box = (r: DOMRect): Box => ({ x: r.left, y: r.top, width: r.width, height: r.height });
const intersects = (a: DOMRect, b: DOMRect) => a.width > 0 && a.height > 0 &&
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

// The layer is a native sibling, like the Metal terminal surfaces. Send
// projected CSS geometry only, including the occluders ABOVE this window.
export function projectSurface(
  surface: HTMLElement, layers: Iterable<Element>, expanded: boolean,
): Projection | null {
  const full = surface.getBoundingClientRect();
  if (!full.width || !full.height || !innerWidth || !innerHeight) return null;
  let clip = visibleWorkspaceRect(full, expanded ? null : surface.closest<HTMLElement>(".workspaceRow"));
  const item = !expanded && surface.closest<HTMLElement>(".canvasWindow");
  const viewport = item && item.closest<HTMLElement>(".canvasViewport");
  if (viewport) clip = visibleWorkspaceRect(clip, viewport);
  if (!clip.width || !clip.height) return null;
  const covers: Box[] = [];
  if (item && viewport) {
    for (const other of viewport.querySelectorAll<HTMLElement>(".canvasWindow:not([hidden])")) {
      if (item === other) continue;
      const diff = Number(other.style.zIndex) - Number(item.style.zIndex);
      if (diff < 0 || (!diff && !(item.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING))) continue;
      const bounds = other.getBoundingClientRect();
      if (intersects(bounds, clip)) covers.push(box(bounds));
    }
  }
  for (const layer of layers) {
    if (layer.contains(surface)) continue;
    const rect = layer.getBoundingClientRect();
    if (intersects(rect, clip)) covers.push(box(rect));
  }
  if (covers.length > 256) return null;
  // Pinch magnification is applied to WebKit after layout. Express all
  // boxes relative to the visible origin, including the cutouts, and let
  // the native view map the reduced viewport to the window just once.
  const visual = globalThis.visualViewport;
  if (visual && (visual.scale !== 1 || visual.offsetLeft || visual.offsetTop)) {
    const width = innerWidth / visual.scale, height = innerHeight / visual.scale;
    if (!(width >= 1 && height >= 1)) return null;
    const move = (r: Box) => ({ ...r, x: r.x - visual.offsetLeft, y: r.y - visual.offsetTop });
    return { width, height, frame: move(box(full)), clip: move(box(clip)), covers: covers.map(move) };
  }
  return { width: innerWidth, height: innerHeight, frame: box(full), clip: box(clip), covers };
}

export function followSurface(
  id: string, root: HTMLElement, surface: HTMLElement, pause: () => void, fail: (message: string) => void,
) {
  let ticket = 0, raf = 0, previous = "", settle = 0;
  let disposed = false, hidden = false;
  const abort = new AbortController();
  const options = { signal: abort.signal, capture: true, passive: true };
  const canvas = root.closest(".canvasViewport");
  const resizing = new ResizeObserver(request);
  const observed = new Set<Element>();
  const layers = observeWorkspaceLayers((records, coversChanged) => {
    if (coversChanged || records.some(r => r.target instanceof Element &&
        (r.target.contains(root) || r.target.matches(".canvasWindow,.sidebar,.slidePanel,.toast")))) {
      settle = 2;
      request();
    }
  });
  const watch = new MutationObserver(request);
  function send(layout: Projection | null) {
    const payload = JSON.stringify(layout);
    if (payload === previous) return;
    previous = payload;
    const revision = ++ticket;
    void invoke("media_layout", { id, revision, layout }).catch(err => {
      if (!disposed && revision === ticket) fail(String(err));
    });
  }
  function request() {
    if (!raf && !disposed) raf = requestAnimationFrame(measure);
  }
  function measure() {
    raf = 0;
    if (disposed) return;
    layers.flush();
    const current = new Set<Element>([root, surface, ...layers.elements]);
    // Observe the frames, not each terminal glyph and every playhead tick
    // in the workspace. A different window can move across this picture.
    if (canvas) {
      for (const frame of canvas.querySelectorAll(".canvasWorld,.canvasWindow")) current.add(frame);
    }
    // Opening a side panel or moving a split can shift a fixed-width
    // editor without resizing it. Track those rows and their immediate
    // layout siblings. Inside a Canvas the window frames suffice.
    for (let el: Element | null = canvas ?? root; el && el !== document.body; el = el.parentElement) {
      current.add(el);
      const parent: HTMLElement | null = el.parentElement;
      if (parent && parent !== document.body) {
        for (const child of parent.children) current.add(child);
      }
    }
    let reset = false;
    for (const node of observed) if (!current.has(node)) {
      resizing.unobserve(node);
      observed.delete(node);
      reset = true;
    }
    if (reset) watch.disconnect();
    for (const node of current) {
      if (reset || !observed.has(node)) watch.observe(node, {
        attributes: true, attributeFilter: ["style", "hidden"], childList: node !== root && node.contains(root),
      });
      if (!observed.has(node)) {
        resizing.observe(node);
        observed.add(node);
      }
    }
    const invisible = !!root.closest("[hidden],.terminalHidden") || !root.getClientRects().length ||
      getComputedStyle(root).visibility === "hidden";
    if (invisible && !hidden) pause();
    hidden = invisible;
    send(hidden || document.hidden ? null : projectSurface(surface, layers.elements, root.hasAttribute("popover")));
    if (settle > 0) { settle--; request(); }
  }
  const moving = () => { settle = 2; request(); };
  // A busy terminal can scroll at display rate. Only follow scrolling
  // that moves the player or an occluding panel.
  window.addEventListener("scroll", event => {
    const target = event.target;
    if (target === window || (target instanceof Node && target.contains(root))) return moving();
    if (target instanceof Element) {
      for (const layer of layers.elements) if (target.contains(layer)) return moving();
    }
  }, options);
  for (const name of ["resize", "canvasmotion", "canvaspreview", "canvasmotionend",
    "transitionend", "toggle", "pointerup", "visibilitychange"]) window.addEventListener(name, moving, options);
  window.visualViewport?.addEventListener("resize", moving, options);
  window.visualViewport?.addEventListener("scroll", moving, options);
  measure();
  return () => {
    disposed = true;
    abort.abort();
    watch.disconnect();
    resizing.disconnect();
    layers.disconnect();
    cancelAnimationFrame(raf);
    send(null);
  };
}
