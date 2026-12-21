// WebKit can repeat layout for size-query containers when moving focus
// between xterm textareas. The workspace bars change density only when
// their allocated width crosses a threshold. Use one stable ref per bar.
export function widthBreakpoints(limits: Record<`data-${string}`, number>) {
  const steps = Object.entries(limits);
  let observer: ResizeObserver | undefined;
  return (element: HTMLElement | null) => {
    observer?.disconnect();
    observer = undefined;
    if (!element) return;
    observer = new ResizeObserver(([entry]) => {
      for (const [attribute, max] of steps) element.toggleAttribute(attribute, entry.contentRect.width <= max);
    });
    observer.observe(element);
  };
}

// Native siblings ignore WebKit's overflow clip. Keep the fractional DOM
// origin, excluding any non-overlay scrollbars from the visible workspace.
export function visibleWorkspaceRect(area: DOMRect, row: HTMLElement | null) {
  const clip = row?.getBoundingClientRect();
  const left = Math.max(0, area.left, clip?.left ?? 0);
  const top = Math.max(0, area.top, clip?.top ?? 0);
  const right = Math.min(innerWidth, area.right, clip && row
    ? clip.right - (row.offsetWidth - row.clientWidth) : innerWidth);
  const bottom = Math.min(innerHeight, area.bottom, clip && row
    ? clip.bottom - (row.offsetHeight - row.clientHeight) : innerHeight);
  if (left === area.left && top === area.top && right === area.right && bottom === area.bottom) return area;
  return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}

export const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right + 8 && a.right > b.left - 8 &&
  a.top < b.bottom + 8 && a.bottom > b.top - 8;

export const workspacePopup = [
  '[role="dialog"]', '[role="menu"]', '[role="listbox"]', '[role="tooltip"]', ".modalBackdrop",
  ".wsMenu", ".wsSymbolPicker", ".wsColorPicker", ".osc133-context-menu", ".terminalOverlays:not(:empty)",
  ".commandPalette", ".commandPaletteBackdrop", ".wsConfirmBackdrop", ".agentInstructionBackdrop", ".contextMenu", ".quickOpen",
  ".workspaceFileSearchBackdrop", ".monaco-hover", ".suggest-widget.visible", ".canvasWire[data-active]", ".vncNotice",
].join(",");
// Translucent UI in front of the workspace. A hit test at the center of
// the terminal misses a panel that overlaps just its last few columns.
export const workspacePanels = ".toast,.slidePanel,.historyOverflowPreview";
const obscures = workspacePanels + "," + workspacePopup;

type LayerListener = (records: MutationRecord[], coversChanged: boolean) => void;

// Scanning the whole document for menus on each focus, resize and layout
// makes a terminal switch proportional to the size of the chat and editor.
// These selectors depend only on the element itself, except :empty on the
// overlay host. Check visibility and geometry at paint time as before.
function trackWorkspaceLayers() {
  const listeners = new Set<LayerListener>();
  const elements = new Set(document.querySelectorAll(obscures));
  function update(records: MutationRecord[]) {
    let changed = false;
    let removed = false;
    const visit = (el: Element) => {
      if (el.isConnected && el.matches(obscures)) {
        elements.add(el);
        changed = true;
      } else if (elements.delete(el)) changed = true;
    };
    for (const r of records) {
      if (r.type === "attributes") {
        if (r.target instanceof Element) visit(r.target);
        continue;
      }
      if (r.target instanceof Element && r.target.classList.contains("terminalOverlays")) visit(r.target);
      if (r.removedNodes.length) removed = true;
      for (const node of r.addedNodes) {
        if (!(node instanceof Element) || !node.isConnected) continue;
        visit(node);
        if (node.firstElementChild) {
          for (const el of node.querySelectorAll(obscures)) {
            elements.add(el);
            changed = true;
          }
        }
      }
    }
    if (removed) for (const el of elements) {
      if (el.isConnected) continue;
      elements.delete(el);
      changed = true;
    }
    return changed;
  }
  function deliver(records: MutationRecord[], skip?: LayerListener) {
    if (!records.length) return;
    const changed = update(records);
    for (const listener of listeners) {
      if (listener !== skip) listener(records, changed);
    }
  }
  const observer = new MutationObserver(records => deliver(records));
  observer.observe(document.body, { childList: true, subtree: true, attributes: true,
    attributeFilter: ["class", "role", "data-active", "data-split-resizing", "hidden", "data-canvas-parent", "data-video-ready", "data-scale", "data-front", "data-panning", "data-window-gesture"] });
  return { elements, listeners, observer, deliver };
}

// Browser tabs and Metal surfaces are native siblings above WebKit. Track
// menus once for both, regardless of which one mounts or unmounts first.
let shared: ReturnType<typeof trackWorkspaceLayers> | undefined;
export function observeWorkspaceLayers(listener: LayerListener) {
  const state = shared ??= trackWorkspaceLayers();
  state.listeners.add(listener);
  return {
    elements: state.elements,
    covers(bounds: DOMRect) {
      for (const layer of state.elements) {
        const rect = layer.getBoundingClientRect();
        if (rect.width && rect.height && overlaps(bounds, rect)) return true;
      }
      return false;
    },
    // A synchronous measurement must see a menu added in this same commit.
    // Other native views still need to receive the pending mutations.
    flush() { state.deliver(state.observer.takeRecords(), listener); },
    disconnect() {
      state.listeners.delete(listener);
      if (state.listeners.size || shared !== state) return;
      state.observer.disconnect();
      shared = undefined;
    },
  };
}
