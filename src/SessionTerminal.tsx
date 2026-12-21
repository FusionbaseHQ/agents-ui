import { invoke } from "@tauri-apps/api/core";
import React, { useEffect, useRef } from "react";
import { Terminal } from "xterm";
import { CanvasAddon } from "xterm-addon-canvas";
import { terminalFontSize, type TerminalSizing } from "./canvas/terminalSizing";
import { FitAddon } from "xterm-addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SessionShellIntegration, ShellStatusQueue, type CommandBlock, type ShellStatus } from "./shellIntegration";
import { notifyStateChange } from "./apiBridge";
import { isTerminalReport, TerminalCommandDraft, TerminalResizer, type InputSource } from "./utils/terminalInput";
import { writeSessionInput } from "./utils/sessionInput";
import { startsAgent } from "./processEffects";
import { copyToClipboard, installTerminalClipboard } from "./utils/terminalClipboard";
import { createTerminalUrlLinkProvider, terminalOsc8LinkHandler } from "./terminalLinks";

export type CanvasRecoveryGeneration = string | number;
export type CanvasRecoveryOptions = {
  force?: boolean;
  source?: string;
  /** Bypass the recent-swap guard for a loss on the currently loaded canvas. */
  contextLoss?: boolean;
  /**
   * Opaque identity for one recovery request. Repeated calls with the same
   * generation rebuild this terminal's CanvasAddon at most once.
   */
  generation?: CanvasRecoveryGeneration;
};
export type TerminalRegistry = Map<string, {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  shellInt?: SessionShellIntegration;
  readonly shown: boolean;
  fitInline(): void;
  recoverCanvas(options?: CanvasRecoveryOptions): void;
  needsCanvasRecovery?: boolean;
}>;

type RenderDimension = { width: number; height: number };
type UiTheme =
  | "dawn"
  | "sepia"
  | "ember"
  | "slate"
  | "midnight"
  | "cobalt"
  | "neon"
  | "forest"
  | "matrix"
  | "synthwave"
  | "quantum";
type TerminalTheme = {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
};
type RenderDimensionsFallback = {
  css: { canvas: RenderDimension; cell: RenderDimension };
  device: {
    canvas: RenderDimension;
    cell: RenderDimension;
    char: { width: number; height: number; left: number; top: number };
  };
};

const KNOWN_XTERM_RESIZE_RACE_SIGNATURES = [
  "this._renderer.value.handleresize",
  "undefined is not an object (evaluating 'this._renderer.value.handleresize')",
];
const MAX_TRACKED_CANVAS_RECOVERY_GENERATIONS = 32;
const RECENT_CANVAS_REPLACEMENT_GAP_MS = 2_000;
const TERMINAL_FONT_FAMILY = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
const TERMINAL_THEME_BY_UI_THEME: Record<UiTheme, TerminalTheme> = {
  dawn: {
    background: "#1f1915",
    foreground: "#f4ead3",
    cursor: "#2a669c",
    selectionBackground: "rgba(42,102,156,0.24)",
  },
  sepia: {
    background: "#221912",
    foreground: "#f1e1c1",
    cursor: "#8f5f37",
    selectionBackground: "rgba(143,95,55,0.3)",
  },
  ember: {
    background: "#18120c",
    foreground: "#f7ead1",
    cursor: "#d2a566",
    selectionBackground: "rgba(210,165,102,0.26)",
  },
  slate: {
    background: "#13171b",
    foreground: "#e7e8e9",
    cursor: "#8ca3bb",
    selectionBackground: "rgba(140,163,187,0.28)",
  },
  midnight: {
    background: "#0d0f12",
    foreground: "#e2dfd7",
    cursor: "#7d93ad",
    selectionBackground: "rgba(125,147,173,0.28)",
  },
  cobalt: {
    background: "#08111d",
    foreground: "#dbe7f7",
    cursor: "#5ea4ff",
    selectionBackground: "rgba(94,164,255,0.28)",
  },
  neon: {
    background: "#070b14",
    foreground: "#dcfff9",
    cursor: "#2cf9ff",
    selectionBackground: "rgba(44,249,255,0.3)",
  },
  forest: {
    background: "#0a110c",
    foreground: "#d4e8db",
    cursor: "#4eca7a",
    selectionBackground: "rgba(78,202,122,0.26)",
  },
  matrix: {
    background: "#030704",
    foreground: "#b9ffc9",
    cursor: "#39ff88",
    selectionBackground: "rgba(57,255,136,0.25)",
  },
  synthwave: {
    background: "#10071a",
    foreground: "#f8e7ff",
    cursor: "#ff71ce",
    selectionBackground: "rgba(255,113,206,0.26)",
  },
  quantum: {
    background: "#061016",
    foreground: "#e1f7f3",
    cursor: "#8ee6d8",
    selectionBackground: "rgba(142,230,216,0.24)",
  },
};

function terminalThemeForUiTheme(uiTheme: UiTheme): TerminalTheme {
  return TERMINAL_THEME_BY_UI_THEME[uiTheme] ?? TERMINAL_THEME_BY_UI_THEME.midnight;
}

function createEmptyRenderDimensions(): RenderDimensionsFallback {
  const dim = (): RenderDimension => ({ width: 0, height: 0 });
  return {
    css: { canvas: dim(), cell: dim() },
    device: { canvas: dim(), cell: dim(), char: { width: 0, height: 0, left: 0, top: 0 } },
  };
}

// xterm allocates four full-resolution layers per terminal. Keep recent
// hidden surfaces warm within a pixel budget. Releasing pixels never
// touches the terminal, parser, scroll position or selection model.
const IDLE_PIXEL_BUDGET = 48 * 1024 * 1024;
type IdleCanvas = { release(): void };
const idleCanvases = new Map<IdleCanvas, number>();
let idlePixels = 0;

function forgetCanvas(surface: IdleCanvas) {
  idlePixels -= idleCanvases.get(surface) ?? 0;
  idleCanvases.delete(surface);
}

type CanvasLease = { visibility(visible: boolean): void; dispose(): void };
type Projection = { active: boolean; skipped: boolean; visible: React.MutableRefObject<boolean> };
type InlineRenderService = {
  _isPaused: boolean;
  _renderDebouncer?: {
    _parentWindow: Window;
    _animationFrame?: number;
    _rowStart?: number;
    _rowEnd?: number;
    _innerRefresh(): void;
  };
};

// A switch inside an animation callback misses xterm's usual frame. WebKit
// can paint the newly sized but still empty canvas before the next one.
// In xterm 5 the pending draw also owns selection and decoration updates.
// Flush that exact request at first layout if it hasn't run by then.
function paintInlineOnFirstLayout(term: Terminal) {
  const root = term.element;
  if (!root || document.hidden || typeof ResizeObserver === "undefined") return;
  const service = (term as unknown as { _core?: { _renderService?: InlineRenderService } })._core?._renderService;
  const pending = service?._renderDebouncer;
  const frame = pending?._animationFrame;
  if (!service || !pending || typeof frame !== "number" ||
      typeof pending._innerRefresh !== "function" ||
      typeof pending._parentWindow?.cancelAnimationFrame !== "function") return;

  const observer = new ResizeObserver(() => {
    observer.disconnect();
    if (!root.isConnected || document.hidden || service._isPaused !== false ||
        service._renderDebouncer !== pending || pending._animationFrame !== frame ||
        pending._rowStart !== 0 || (pending._rowEnd ?? -1) < term.rows - 1) return;
    // Keep xterm's ordinary callback scheduled until the draw succeeds.
    try { pending._innerRefresh(); }
    catch {
      term.refresh(0, term.rows - 1);
      return;
    }
    pending._parentWindow.cancelAnimationFrame(frame);
  });
  observer.observe(root);
  return () => observer.disconnect();
}

// WebKit includes hidden xterm subtrees in the work of transferring
// keyboard focus. Park only the imperatively owned root. The pixel cache,
// terminal, addons, listeners and parser remain live. Limit this to
// versions where we can resume painting and scrollback before first input.
function idleTerminalRoot(term: Terminal, projection: Projection) {
  const root = term.element;
  const host = root?.parentElement;
  const viewport = root?.querySelector(".xterm-viewport");
  const core = (term as unknown as { _core?: {
    _renderService?: { _isPaused: boolean; _handleIntersectionChange(entry: { isIntersecting: boolean }): void };
    viewport?: { syncScrollArea(): void; _refresh(immediate: boolean): void };
  } })._core;
  const render = core?._renderService;
  const scroll = core?.viewport;
  if (!root || !host || !viewport || typeof render?._handleIntersectionChange !== "function" ||
      typeof scroll?.syncScrollArea !== "function" || typeof scroll._refresh !== "function") return;
  let parked = false;
  let disposed = false;
  const attach = () => {
    if (!parked) return false;
    parked = false;
    host.prepend(root);
    return true;
  };
  return {
    park() {
      if (disposed || root.parentElement !== host || root.contains(root.ownerDocument.activeElement)) return;
      root.remove();
      parked = true;
    },
    resume() {
      if (!attach()) return;
      // IntersectionObserver runs after the first animation frame.
      if (render._isPaused) render._handleIntersectionChange({ isIntersecting: true });
      queueMicrotask(() => {
        if (disposed || parked || !projection.visible.current || !root.isConnected) return;
        // WebKit can reset scrollTop on removal, even when xterm's cached
        // scroll position is unchanged. Let the activation fit finish first.
        void viewport.scrollTop;
        scroll.syncScrollArea();
        scroll._refresh(true);
      });
    },
    dispose() {
      disposed = true;
      attach();
    },
  };
}

// CanvasAddon can activate inside xterm.open(), where xterm catches errors
// before loadAddon's caller can see them. A failed layer allocation can
// leave earlier opaque layers over the fallback. A failed atlas allocation
// can also happen after setRenderer but before addon disposal is installed.
class SessionCanvasAddon extends CanvasAddon {
  failed = false;
  private fallbackTimer?: number;

  constructor(private readonly onFailure: (addon: SessionCanvasAddon) => void) {
    super();
  }

  override dispose() {
    this.failed = true;
    if (this.fallbackTimer !== undefined) window.clearTimeout(this.fallbackTimer);
    super.dispose();
  }

  override activate(term: Terminal) {
    try {
      super.activate(term);
      // The first real atlas is allocated when xterm measures its font,
      // later in open(). A display change can also need a new atlas.
      const renderer = (this as unknown as { _renderer?: {
        handleResize?(cols: number, rows: number): void;
      } })._renderer;
      const resize = renderer?.handleResize;
      if (renderer && resize) renderer.handleResize = (cols, rows) => {
        if (this.failed) return;
        try { resize.call(renderer, cols, rows); }
        catch (error) { this.fallback(term, error); }
      };
    } catch (error) {
      this.fallback(term, error, true);
    }
  }

  fallback(term: Terminal, error: unknown, duringActivation = false) {
    if (this.failed) return;
    this.failed = true;
    console.warn("[terminal] Canvas renderer unavailable, using DOM", error);
    // Activation must supply a renderer to open(). Later draws and resizes
    // can run inside ResizeObserver. Replacing the whole grid there causes
    // an observer loop. A new task leaves the current layout pass first.
    if (duringActivation) this.useDom(term);
    else this.fallbackTimer = window.setTimeout(() => this.useDom(term), 0);
  }

  private useDom(term: Terminal) {
    const renderer = (this as unknown as { _renderer?: unknown })._renderer;
    // The usual addon teardown installs the DOM renderer. If activation
    // stopped halfway through, finish only that specific handoff.
    try { this.dispose(); } catch { /* incomplete activation */ }
    const core = (term as unknown as { _core?: {
      _createRenderer?(): unknown;
      _renderService?: {
        _renderer?: { value?: unknown };
        setRenderer?(renderer: unknown): void;
        handleResize?(cols: number, rows: number): void;
      };
    } })._core;
    const service = core?._renderService;
    if (renderer && service?._renderer?.value === renderer && core?._createRenderer && service.setRenderer) {
      service.setRenderer(core._createRenderer());
      service.handleResize?.(term.cols, term.rows);
    }
    const layers = term.element?.querySelectorAll<HTMLCanvasElement>(
      ".xterm-screen > canvas:is(.xterm-text-layer,.xterm-selection-layer,.xterm-link-layer,.xterm-cursor-layer)",
    );
    for (const canvas of layers ?? []) {
      canvas.width = canvas.height = 1;
      canvas.remove();
    }
    this.onFailure(this);
  }
}

function guardCanvasPixelSize(addon: SessionCanvasAddon, term: Terminal, projection: Projection): CanvasLease | null {
  if (addon.failed) return null;
  type Renderer = {
    dimensions?: { css?: { canvas?: RenderDimension } };
    renderRows?: (start: number, end: number) => void;
    handleResize?: (cols: number, rows: number) => void;
    handleDevicePixelRatioChange?: () => void;
    _renderLayers?: { canvas: HTMLCanvasElement }[];
    _setCanvasDevicePixelDimensions?: (width: number, height: number) => void;
  };
  const renderer = (addon as unknown as { _renderer?: Renderer })._renderer;
  const correct = renderer?._setCanvasDevicePixelDimensions;
  if (!renderer || !correct) return null;
  let released = false;
  const draw = renderer.renderRows;
  const resize = renderer.handleResize;
  const changeScale = renderer.handleDevicePixelRatioChange;
  let scalePending = false;
  const layers = renderer._renderLayers;
  const root = idleTerminalRoot(term, projection);
  const surface = {
    release() {
      if (released || !layers || projection.visible.current) return;
      released = true;
      root?.park();
      // Preserve the CSS geometry and CanvasAddon instance. The backing
      // store is rebuilt from the live grid before its next actual draw.
      for (const { canvas } of layers) {
        canvas.width = 1;
        canvas.height = 1;
      }
    },
  };
  const visibility = (visible: boolean) => {
    forgetCanvas(surface);
    if (visible) root?.resume();
    else if (root && !released) {
      // The next sibling can receive focus later in this commit. Detaching
      // afterwards preserves xterm's blur event and skips a same-turn return.
      queueMicrotask(() => { if (!projection.visible.current) root.park(); });
    }
    if (visible && scalePending) {
      scalePending = false;
      changeScale?.call(renderer);
    }
    if (visible || released || !layers) return;
    const pixels = layers.reduce((n, { canvas }) => n + canvas.width * canvas.height, 0);
    idleCanvases.set(surface, pixels);
    idlePixels += pixels;
    while (idlePixels > IDLE_PIXEL_BUDGET) {
      const oldest = idleCanvases.keys().next();
      if (oldest.done) break;
      forgetCanvas(oldest.value);
      oldest.value.release();
    }
  };

  // Visible sessions yield only after Metal presents. On a handoff, the
  // first draw always includes all pending rows, even for a cursor redraw.
  if (draw) renderer.renderRows = (start, end) => {
    if (!projection.visible.current || projection.active) { projection.skipped = true; return; }
    if (released || projection.skipped) {
      if (released) renderer.handleResize?.(term.cols, term.rows);
      start = 0;
      end = term.rows - 1;
    }
    projection.skipped = false;
    if (addon.failed) return;
    try { draw.call(renderer, start, end); }
    catch (error) { addon.fallback(term, error); }
  };
  // xterm 5 uses devicePixelContentBoxSize to correct fractional rounding.
  // Ignore stale CSS-sized notifications and never resurrect idle pixels.
  renderer._setCanvasDevicePixelDimensions = (width, height) => {
    if (released || scalePending) return;
    const css = renderer.dimensions?.css?.canvas;
    const dpr = window.devicePixelRatio;
    if (css && (Math.abs(width - css.width * dpr) > 2 || Math.abs(height - css.height * dpr) > 2)) return;
    try { correct.call(renderer, width, height); }
    catch (error) { addon.fallback(term, error); }
  };
  if (!draw || !resize || !Array.isArray(layers) || !layers.length ||
      !layers.every(layer => layer.canvas?.style && layer.canvas.style.width && layer.canvas.style.height)) return null;
  // xterm broadcasts monitor changes even to paused renderers. Rebuilding
  // four full-size layers per hidden terminal can stall a display move.
  // The original method reads the current DPR and rebuilds the atlas once,
  // before the activation fit and first draw.
  if (typeof changeScale === "function") renderer.handleDevicePixelRatioChange = () => {
    if (!projection.visible.current) {
      scalePending = true;
      return;
    }
    changeScale.call(renderer);
  };
  renderer.handleResize = (cols, rows) => {
    const parked = released;
    resize.call(renderer, cols, rows);
    if (addon.failed) return;
    released = false;
    if (!projection.visible.current) {
      if (parked) surface.release();
      else visibility(false);
    }
  };
  // A freshly restored background tab has no useful pixels to cache.
  if (!projection.visible.current) surface.release();
  return { visibility, dispose() { forgetCanvas(surface); root?.dispose(); } };
}

function patchXtermRenderServiceDimensions(term: Terminal): void {
  try {
    const core = (term as unknown as { _core?: any })._core;
    const renderService = core?._renderService;
    if (!renderService) return;
    if (renderService.__agentsUiSafeDimensions) return;

    const fallback = createEmptyRenderDimensions();
    Object.defineProperty(renderService, "dimensions", {
      configurable: true,
      enumerable: true,
      get: () => {
        const rendererRef = renderService?._renderer;
        const renderer = rendererRef?.value ?? rendererRef?._value ?? null;
        return renderer?.dimensions ?? fallback;
      },
    });

    renderService.__agentsUiSafeDimensions = true;
  } catch {
    // ignore
  }
}

function isKnownXtermPausedResizeRace(err: unknown): boolean {
  const message = formatInvokeError(err).toLowerCase();
  return KNOWN_XTERM_RESIZE_RACE_SIGNATURES.some((signature) => message.includes(signature));
}

function patchXtermPausedResizeTask(term: Terminal): void {
  try {
    const core = (term as unknown as { _core?: any })._core;
    const renderService = core?._renderService;
    const pausedResizeTask = renderService?._pausedResizeTask;
    if (!pausedResizeTask || typeof pausedResizeTask.set !== "function") return;
    if (pausedResizeTask.__agentsUiSafePausedResizeTask) return;

    const originalSet = pausedResizeTask.set.bind(pausedResizeTask);
    pausedResizeTask.set = (task: () => boolean | void) => {
      originalSet(() => {
        try {
          return task();
        } catch (err) {
          if (isKnownXtermPausedResizeRace(err)) return;
          throw err;
        }
      });
    };

    pausedResizeTask.__agentsUiSafePausedResizeTask = true;
  } catch {
    // ignore
  }
}

function isXtermRendererReady(term: Terminal): boolean {
  const core = (term as unknown as { _core?: any })._core;
  const renderService = core?._renderService;
  const rendererRef = renderService?._renderer;
  const renderer = rendererRef?.value ?? rendererRef?._value ?? null;
  return Boolean(renderer && renderer.dimensions);
}

// xterm 5 synchronizes scrolling on a grid resize. A font or monitor
// change can also change the cell height while retaining the same grid.
// In WebKit a scroll event can then arrive before xterm's next frame and
// reinterpret the previous pixel offset as a request to scroll up.
function syncTerminalViewport(term: Terminal) {
  const core = (term as unknown as { _core?: {
    _charSizeService?: { onCharSizeChange?(fn: () => void): { dispose(): void } };
    viewport?: { _currentRowHeight?: number; _ignoreNextScrollEvent?: boolean; syncScrollArea?(immediate: boolean): void };
  } })._core;
  const viewport = term.element?.querySelector(".xterm-viewport");
  const scroll = core?.viewport;
  if (!viewport || !core || !scroll?.syncScrollArea) return;
  // Growing the grid can clamp scrollTop without xterm assigning it. If
  // output arrives before WebKit delivers that scroll event, the DOM is
  // still at its old bottom but the buffer has advanced. Sync before xterm
  // interprets the difference as a user scroll and stops following output.
  const onScroll = () => {
    const height = scroll._currentRowHeight;
    if (!height || scroll._ignoreNextScrollEvent) return;
    const { viewportY, baseY } = term.buffer.active;
    if (viewportY !== baseY || !baseY) return;
    const top = viewport.scrollTop;
    if (Math.round(top / height) < baseY && top >= viewport.scrollHeight - viewport.clientHeight - 1) {
      scroll.syncScrollArea?.(true);
    }
  };
  viewport.addEventListener("scroll", onScroll, true);
  let pending = false;
  const listener = core._charSizeService?.onCharSizeChange?.(() => {
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      if (!pending) return;
      pending = false;
      // Flush WebKit's new scroll bounds before xterm records the height.
      // Preserve the actual buffer position, including deliberate scrollback.
      void viewport.scrollTop;
      scroll.syncScrollArea?.(true);
    });
  });
  return () => {
    pending = false;
    listener?.dispose();
    viewport.removeEventListener("scroll", onScroll, true);
  };
}

function formatInvokeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

// --- OSC 133 context menu (pure DOM, appended to document.body) ---

let activeOsc133MenuCleanup: (() => void) | null = null;

function dismissOsc133ContextMenu() {
  activeOsc133MenuCleanup?.();
  activeOsc133MenuCleanup = null;
  document.getElementById("osc133-context-menu")?.remove();
}

function fallbackCommandTextForBlock(term: Terminal, block: CommandBlock): string | null {
  const row = block.commandMarker?.line ?? block.promptMarker.line;
  const line = term.buffer.active.getLine(row);
  if (!line) return null;
  const text = line.translateToString(true).replace(/^[>$%#❯]\s+/, "").trim();
  return text || null;
}

function showOsc133ContextMenu(
  event: MouseEvent,
  block: CommandBlock,
  term: Terminal,
  shellInt: SessionShellIntegration,
  rerunCommand: (cmd: string) => void,
) {
  dismissOsc133ContextMenu();

  const items: Array<{ label: string; action: () => void; disabled?: boolean }> = [];

  const commandText = shellInt.getCommandText(term, block) ?? fallbackCommandTextForBlock(term, block);
  if (commandText) {
    items.push({ label: "Copy Command", action: () => void copyToClipboard(commandText) });
    items.push({ label: "Re-run Command", action: () => rerunCommand(commandText) });
  }

  const outputText = shellInt.getOutputText(term, block);
  if (outputText !== null) {
    items.push({ label: "Copy Output", action: () => void copyToClipboard(outputText) });
  }

  if (items.length === 0) {
    items.push({
      label: "No command details available",
      action: () => {},
      disabled: true,
    });
  }

  const menu = document.createElement("div");
  menu.id = "osc133-context-menu";
  menu.className = "osc133-context-menu";
  menu.style.left = `${Math.max(8, event.clientX)}px`;
  menu.style.top = `${Math.max(8, event.clientY)}px`;

  for (const item of items) {
    const row = document.createElement("div");
    row.className = item.disabled
      ? "osc133-context-menu-item osc133-context-menu-item-disabled"
      : "osc133-context-menu-item";
    row.textContent = item.label;
    if (item.disabled) row.setAttribute("aria-disabled", "true");
    row.addEventListener("click", (e) => {
      if (item.disabled) return;
      e.stopPropagation();
      item.action();
      menu.remove();
      cleanup();
    });
    menu.appendChild(row);
  }

  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const clampedX = Math.min(Math.max(8, event.clientX), Math.max(8, window.innerWidth - rect.width - 8));
  const clampedY = Math.min(Math.max(8, event.clientY), Math.max(8, window.innerHeight - rect.height - 8));
  menu.style.left = `${clampedX}px`;
  menu.style.top = `${clampedY}px`;

  let attachTimer: number | null = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (attachTimer !== null) {
      window.clearTimeout(attachTimer);
      attachTimer = null;
    }
    document.removeEventListener("mousedown", onDocClick, true);
    if (activeOsc133MenuCleanup === cleanup) {
      activeOsc133MenuCleanup = null;
    }
  };
  const onDocClick = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) {
      menu.remove();
      cleanup();
    }
  };
  activeOsc133MenuCleanup = cleanup;
  attachTimer = window.setTimeout(() => {
    attachTimer = null;
    if (!cleaned) {
      document.addEventListener("mousedown", onDocClick, true);
    }
  }, 0);
}

type SessionTerminalProps = TerminalSizing & {
  id: string;
  uiTheme: UiTheme;
  active: boolean;
  shouldFocus?: boolean;
  readOnly: boolean;
  persistent?: boolean;
  onShellStatus?: (id: string, status: ShellStatus) => void;
  onCommandChange?: (id: string, commandLine: string) => void;
  onResize?: (id: string, size: { cols: number; rows: number }) => void;
  onUserEnter?: (id: string) => void;
  onUserInput?: (id: string) => void;
  onBell?: (id: string) => void;
  onTerminalNotification?: (id: string, message: string) => void;
  onCommandFinished?: (id: string, exitCode: number, durationMs: number | null, command: string | null) => void;
  onTransportError?: (id: string, operation: "write" | "resize", errorMessage: string) => void;
  registry: React.MutableRefObject<TerminalRegistry>;
  onRegistryChanged?: () => void;
};

function SessionTerminal(props: SessionTerminalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const sizing = useRef<TerminalSizing>({});
  const requestFit = useRef<() => void>(() => {});
  const canvasAddonRef = useRef<SessionCanvasAddon | null>(null);
  const canvasLease = useRef<CanvasLease | null>(null);
  const recoverCanvasRef = useRef<(options?: CanvasRecoveryOptions) => void>(() => {});
  const lastCanvasRecoveryRef = useRef(0);
  const attemptedCanvasRecoveryGenerationsRef = useRef<Set<CanvasRecoveryGeneration>>(new Set());
  const attemptedCanvasRecoveryGenerationOrderRef = useRef<CanvasRecoveryGeneration[]>([]);
  const deferredCanvasRecoveryRef = useRef<CanvasRecoveryOptions | null>(null);
  const queuedCanvasRecoveryRef = useRef<CanvasRecoveryOptions | null>(null);
  const canvasRecoveryInProgressRef = useRef(false);
  const canvasContextRecoverySequenceRef = useRef(0);
  const canvasRecoveryTimersRef = useRef<number[]>([]);
  const resizeRafRef = useRef<number | null>(null);
  const resizeTimeoutRef = useRef<number | null>(null);
  const resizeRetryCountRef = useRef(0);
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const activeRef = useRef(props.active);
  React.useLayoutEffect(() => {
    // Commit visibility atomically with React. Mutating this ref during render
    // lets timers observe an uncommitted concurrent render and rebuild a canvas
    // while its container is still hidden.
    activeRef.current = props.active;
    canvasLease.current?.visibility(props.active);
  }, [props.active]);
  React.useLayoutEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.disableStdin = props.readOnly;
    // Exited and disconnected panes still reflow their local history.
    // Re-adopting the same live shell must send its current size again.
    if (props.readOnly) lastSizeRef.current = null;
    else requestFit.current();
  }, [props.readOnly]);
  React.useLayoutEffect(() => {
    sizing.current = { terminalMode: props.terminalMode, fontOffset: props.fontOffset };
    if (!props.active) return;
    requestFit.current();
    const canvas = !!props.terminalMode;
    const frame = containerRef.current?.closest(canvas ? ".canvasWindow" : ".workspaceRow");
    const event = canvas ? "canvasresizeend" : "paneresizeend";
    const finish = () => requestFit.current();
    frame?.addEventListener(event, finish);
    return () => frame?.removeEventListener(event, finish);
  }, [props.active, props.terminalMode, props.fontOffset]);
  const zellijAutoScrollRef = useRef<{
    active: boolean;
    wheelRemainder: number;
  }>({ active: false, wheelRemainder: 0 });
  const shellIntRef = useRef<SessionShellIntegration | null>(null);

  const onShellStatusRef = useRef(props.onShellStatus);
  onShellStatusRef.current = props.onShellStatus;
  const onCommandChangeRef = useRef(props.onCommandChange);
  onCommandChangeRef.current = props.onCommandChange;
  const onResizeRef = useRef(props.onResize);
  onResizeRef.current = props.onResize;
  const onUserEnterRef = useRef(props.onUserEnter);
  onUserEnterRef.current = props.onUserEnter;
  const onUserInputRef = useRef(props.onUserInput);
  onUserInputRef.current = props.onUserInput;
  const onBellRef = useRef(props.onBell);
  onBellRef.current = props.onBell;
  const onTerminalNotificationRef = useRef(props.onTerminalNotification);
  onTerminalNotificationRef.current = props.onTerminalNotification;
  const onCommandFinishedRef = useRef(props.onCommandFinished);
  onCommandFinishedRef.current = props.onCommandFinished;
  const onTransportErrorRef = useRef(props.onTransportError);
  onTransportErrorRef.current = props.onTransportError;
  const onRegistryChangedRef = useRef(props.onRegistryChanged);
  onRegistryChangedRef.current = props.onRegistryChanged;

  useEffect(() => {
    if (!containerRef.current) return;
    if (termRef.current) return;

    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      disableStdin: props.readOnly,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: sizing.current.terminalMode ? 15 : 13,
      theme: terminalThemeForUiTheme(props.uiTheme),
      scrollback: 5000,
      // OSC 8 hyperlinks; xterm's default handler (confirm + window.open)
      // does not work inside the app's webview.
      linkHandler: terminalOsc8LinkHandler,
    });
    const fit = new FitAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fit);
    const onCanvasFailure = (addon: SessionCanvasAddon) => {
      if (canvasAddonRef.current !== addon) return;
      canvasLease.current?.dispose();
      canvasLease.current = null;
      canvasAddonRef.current = null;
      requestFit.current();
    };
    // Let xterm install CanvasAddon during open. Loading it afterwards
    // builds and measures the entire DOM renderer (including 256 colour
    // rules per tab) only to dispose it immediately. xterm falls back to
    // its DOM renderer if the addon's open hook cannot supply a renderer.
    try {
      const addon = new SessionCanvasAddon(onCanvasFailure);
      term.loadAddon(addon);
      if (!addon.failed) canvasAddonRef.current = addon;
    } catch (err) {
      console.warn("[terminal] CanvasAddon failed to load; using the DOM renderer:", err);
    }
    term.open(container);
    const disposeViewportSync = syncTerminalViewport(term);
    const disposeClipboard = installTerminalClipboard(term, container);
    const projection = { active: false, skipped: false, visible: activeRef };
    const screen = term.element?.querySelector(".xterm-screen");
    const presented = (event: Event) => {
      projection.active = (event as CustomEvent<boolean>).detail;
      if (activeRef.current && !projection.active && projection.skipped) {
        projection.skipped = false;
        term.refresh(0, term.rows - 1);
      }
    };
    screen?.addEventListener("canvas-present", presented);
    if (canvasAddonRef.current) {
      canvasLease.current = guardCanvasPixelSize(canvasAddonRef.current, term, projection);
    }
    term.loadAddon(searchAddon);
    // Plain-text URLs: ⌘-click opens the app browser, ⌘⇧-click the default one.
    term.registerLinkProvider(createTerminalUrlLinkProvider(term));
    patchXtermRenderServiceDimensions(term);
    patchXtermPausedResizeTask(term);

    const reportTransportError = (operation: "write" | "resize", err: unknown) => {
      onTransportErrorRef.current?.(props.id, operation, formatInvokeError(err));
    };
    const writeToSession = (data: string, source: InputSource) =>
      writeSessionInput(props.id, data, source).catch((err) => {
        reportTransportError("write", err);
      });
    const resizer = new TerminalResizer(async (cols, rows) => {
      if (termRef.current !== term || term.options.disableStdin) return;
      try {
        await invoke("resize_session", { id: props.id, cols, rows });
      } catch (err) {
        if (termRef.current !== term || term.options.disableStdin) return;
        const last = lastSizeRef.current;
        if (last?.cols === cols && last.rows === rows) lastSizeRef.current = null;
        reportTransportError("resize", err);
      }
    });

    const refreshTerminal = () => {
      const t = termRef.current;
      if (!t || !t.element) return;

      try {
        t.refresh(0, Math.max(0, t.rows - 1));
      } catch {
        // best-effort redraw
      }
    };

    // At overview scale only the title can fit. Hiding the grid blurs
    // xterm. Restore input on the next usable fit only if it owned focus
    // and no other control (including Find) has taken it since.
    let resumeFocus = false;
    const cancelResume = () => {
      resumeFocus = false;
      document.removeEventListener("focusin", cancelResume);
    };
    const onBlur = (event: FocusEvent) => {
      if (event.relatedTarget || !activeRef.current || !sizing.current.terminalMode || container.clientHeight) return;
      resumeFocus = true;
      document.addEventListener("focusin", cancelResume);
    };
    term.textarea?.addEventListener("blur", onBlur);

    // The projected container is already in CSS screen pixels. xterm's
    // renderer multiplies by the actual monitor DPR when building its atlas.
    const fitAndNotify = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (!activeRef.current || !width || !height || !term.element) return;
      const { terminalMode, fontOffset = 0 } = sizing.current;
      const zoom = terminalMode ? Number(container.closest<HTMLElement>(".canvasWorld")?.dataset.zoom) || 1 : 1;
      const fontSize = terminalMode ? terminalFontSize(width, height, zoom, terminalMode, fontOffset) : 13;
      if (term.options.fontSize !== fontSize) term.options.fontSize = fontSize;
      const previousCols = term.cols;
      const selected = term.hasSelection();
      fit.fit();
      // xterm 5 retains an empty click anchor. When its column disappears,
      // the end wraps onto the next line, creating a selection from a click
      // and disabling the native layer. Preserve real selections across fits.
      if (term.cols < previousCols && !selected && term.hasSelection()) term.clearSelection();
      if (resumeFocus) {
        cancelResume();
        if (terminalMode && container.closest(".canvasWindow[data-front]") &&
            !document.hidden && document.activeElement === document.body) term.focus();
      }
      if (term.options.disableStdin) return;
      const { cols, rows } = term;
      const last = lastSizeRef.current;
      if (last && last.cols === cols && last.rows === rows) return;
      lastSizeRef.current = { cols, rows };
      onResizeRef.current?.(props.id, { cols, rows });
      resizer.resize(cols, rows);
    };

    const repaintTerminal = () => {
      try { fitAndNotify(); } catch { /* best-effort wake repair */ }
      refreshTerminal();
    };

    const scheduleTerminalRefresh = (delayMs: number) => {
      const timer = window.setTimeout(() => {
        canvasRecoveryTimersRef.current = canvasRecoveryTimersRef.current.filter((id) => id !== timer);
        if (activeRef.current) refreshTerminal();
      }, delayMs);
      canvasRecoveryTimersRef.current.push(timer);
    };

    const clearCanvasRecoveryTimers = () => {
      for (const timer of canvasRecoveryTimersRef.current) {
        window.clearTimeout(timer);
      }
      canvasRecoveryTimersRef.current = [];
    };

    const hasAttemptedCanvasRecoveryGeneration = (generation: CanvasRecoveryGeneration | undefined) =>
      generation !== undefined && attemptedCanvasRecoveryGenerationsRef.current.has(generation);

    const markCanvasRecoveryGenerationAttempted = (generation: CanvasRecoveryGeneration | undefined) => {
      if (generation === undefined || attemptedCanvasRecoveryGenerationsRef.current.has(generation)) return;

      attemptedCanvasRecoveryGenerationsRef.current.add(generation);
      const order = attemptedCanvasRecoveryGenerationOrderRef.current;
      order.push(generation);
      if (order.length > MAX_TRACKED_CANVAS_RECOVERY_GENERATIONS) {
        const expired = order.shift();
        if (expired !== undefined) attemptedCanvasRecoveryGenerationsRef.current.delete(expired);
      }
    };

    const deferCanvasRecovery = (options?: CanvasRecoveryOptions) => {
      // Only the newest deferred request matters: one fresh CanvasAddon repairs
      // every recovery generation missed while this terminal was hidden. Keep
      // context-loss urgency sticky, though: a later routine wake request must
      // not let the recent-swap guard suppress a genuinely lost current canvas.
      const previous = deferredCanvasRecoveryRef.current;
      deferredCanvasRecoveryRef.current = {
        ...(options ?? {}),
        force: true,
        contextLoss: previous?.contextLoss === true || options?.contextLoss === true,
      };
      const entry = props.registry.current.get(props.id);
      if (entry) entry.needsCanvasRecovery = true;
    };

    // Recovery function for canvas context loss (e.g. after macOS sleep/GPU reset).
    // It is generation-idempotent and never rebuilds an inactive terminal. Hidden
    // terminals retain just the newest request and recover immediately on activation.
    const recoverCanvas = (options?: CanvasRecoveryOptions) => {
      const generation = options?.generation;
      if (hasAttemptedCanvasRecoveryGeneration(generation)) {
        // Later probes in one recovery generation should confirm that xterm can
        // draw without repeatedly swapping renderers or resizing the PTY.
        if (activeRef.current && !canvasRecoveryInProgressRef.current) refreshTerminal();
        return;
      }

      if (!activeRef.current) {
        deferCanvasRecovery(options);
        return;
      }

      if (canvasRecoveryInProgressRef.current) {
        // Re-entrant context events can fire while an addon is being replaced.
        // Coalesce them and drain the newest request after the current swap,
        // without allowing a routine request to erase a real context loss.
        const previous = queuedCanvasRecoveryRef.current;
        queuedCanvasRecoveryRef.current = {
          ...(options ?? {}),
          contextLoss: previous?.contextLoss === true || options?.contextLoss === true,
        };
        return;
      }

      const t = termRef.current;
      if (!t || !t.element) {
        deferCanvasRecovery(options);
        return;
      }

      const now = Date.now();
      if (
        !options?.contextLoss &&
        canvasAddonRef.current !== null &&
        now - lastCanvasRecoveryRef.current < RECENT_CANVAS_REPLACEMENT_GAP_MS
      ) {
        // A native wake and a canvas context event often describe the same GPU
        // reset. Treat the newer generation as satisfied by the recent healthy
        // replacement; a loss on the replacement canvas bypasses this guard.
        markCanvasRecoveryGenerationAttempted(generation);
        refreshTerminal();
        return;
      }
      if (!options?.force && now - lastCanvasRecoveryRef.current < 5_000) return;

      lastCanvasRecoveryRef.current = now;
      markCanvasRecoveryGenerationAttempted(generation);
      canvasRecoveryInProgressRef.current = true;
      clearCanvasRecoveryTimers();

      const registryEntry = props.registry.current.get(props.id);
      if (registryEntry) registryEntry.needsCanvasRecovery = false;
      // A successful renderer replacement also satisfies any older recovery
      // that was queued while the terminal was hidden.
      deferredCanvasRecoveryRef.current = null;

      canvasLease.current?.dispose();
      canvasLease.current = null;
      const previous = canvasAddonRef.current;
      canvasAddonRef.current = null;
      try { previous?.dispose(); } catch { /* best-effort */ }

      let fresh: SessionCanvasAddon | null = null;
      try {
        fresh = new SessionCanvasAddon(onCanvasFailure);
        // Publish identity before activation so a context-loss event raised
        // during addon setup is attributed to this fresh renderer, not to the
        // intentionally empty handoff state.
        canvasAddonRef.current = fresh;
        t.loadAddon(fresh);
        canvasLease.current = guardCanvasPixelSize(fresh, t, projection);
        patchXtermRenderServiceDimensions(t);
        patchXtermPausedResizeTask(t);
        repaintTerminal();
        scheduleTerminalRefresh(250);
        scheduleTerminalRefresh(1_000);
      } catch {
        // CanvasAddon failed — terminal falls back to DOM renderer which still works
        canvasLease.current?.dispose();
        canvasLease.current = null;
        try { fresh?.dispose(); } catch { /* best-effort */ }
        canvasAddonRef.current = null;
        repaintTerminal();
      } finally {
        canvasRecoveryInProgressRef.current = false;
        const queued = queuedCanvasRecoveryRef.current;
        queuedCanvasRecoveryRef.current = null;
        if (queued) {
          queueMicrotask(() => recoverCanvasRef.current(queued));
        }
      }
    };
    recoverCanvasRef.current = recoverCanvas;

    const contextRecoveryStates = new WeakMap<
      EventTarget,
      { generation: CanvasRecoveryGeneration; addonAtLoss: CanvasAddon | null }
    >();
    const contextRecoveryStateFor = (target: EventTarget) => {
      const currentAddon = canvasAddonRef.current;
      const existing = contextRecoveryStates.get(target);
      if (existing !== undefined && existing.addonAtLoss === currentAddon) return existing;
      canvasContextRecoverySequenceRef.current += 1;
      const generation = `context-${canvasContextRecoverySequenceRef.current}`;
      const state = { generation, addonAtLoss: currentAddon };
      contextRecoveryStates.set(target, state);
      return state;
    };
    const handleCanvasContextLost = (event: Event) => {
      event.preventDefault();
      const target = event.target ?? container;
      const { generation, addonAtLoss } = contextRecoveryStateFor(target);
      const source = event.type;
      const timer = window.setTimeout(() => {
        canvasRecoveryTimersRef.current = canvasRecoveryTimersRef.current.filter((id) => id !== timer);
        // Another wake/context callback already replaced the addon that owned
        // this event. Its delayed callback is stale and must not swap again.
        if (canvasAddonRef.current !== addonAtLoss) return;
        recoverCanvas({ force: true, source, generation, contextLoss: true });
      }, 250);
      canvasRecoveryTimersRef.current.push(timer);
    };
    const handleCanvasContextRestored = (event: Event) => {
      const target = event.target ?? container;
      const state = contextRecoveryStates.get(target);
      if (state === undefined) {
        refreshTerminal();
        return;
      }
      contextRecoveryStates.delete(target);
      if (canvasAddonRef.current !== state.addonAtLoss) {
        refreshTerminal();
        return;
      }
      recoverCanvas({
        force: true,
        source: event.type,
        generation: state.generation,
        contextLoss: true,
      });
    };
    // Keep observing the layers when their xterm root is off the page.
    const contextRoot = term.element ?? container;
    contextRoot.addEventListener("contextlost", handleCanvasContextLost, true);
    contextRoot.addEventListener("contextrestored", handleCanvasContextRestored, true);
    contextRoot.addEventListener("webglcontextlost", handleCanvasContextLost, true);
    contextRoot.addEventListener("webglcontextrestored", handleCanvasContextRestored, true);

    const draft = new TerminalCommandDraft(startsAgent);

    if (props.persistent) {
      const sendZellij = (data: string) => writeToSession(data, "ui");

      const ensureZellijScrollModePrefix = () => {
        const state = zellijAutoScrollRef.current;
        if (state.active) return "";
        state.active = true;
        return "\x13"; // Ctrl+s => zellij scroll mode
      };

      const scrollZellijLines = (lines: number) => {
        const count = Math.min(Math.abs(lines), 120);
        if (count === 0) return;
        if (lines > 0 && !zellijAutoScrollRef.current.active) return;
        const prefix = ensureZellijScrollModePrefix();
        const step = lines < 0 ? "k" : "j";
        void sendZellij(`${prefix}${step.repeat(count)}`);
      };

      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== "keydown") return true;
        const key = event.key;
        // Let Cmd+F / Ctrl+Shift+F bubble to global handler
        if ((event.metaKey && key.toLowerCase() === "f") || (event.ctrlKey && event.shiftKey && key.toLowerCase() === "f")) return false;
        const isPageUp = key === "PageUp";
        const isPageDown = key === "PageDown";
        const isHome = key === "Home";
        const isEnd = key === "End";
        const isUp = key === "ArrowUp";
        const isDown = key === "ArrowDown";

        if (event.shiftKey && isPageUp) {
          scrollZellijLines(-term.rows);
          return false;
        }
        if (event.shiftKey && isPageDown) {
          scrollZellijLines(term.rows);
          return false;
        }
        if (event.metaKey && event.shiftKey && (isUp || isDown)) {
          const si = shellIntRef.current;
          if (si?.activated) {
            const row = term.buffer.active.viewportY;
            const block = isUp ? si.getPreviousBlock(row + 1) : si.getNextBlock(row);
            if (block) si.navigateToBlock(term, block);
            return false;
          }
        }
        if (event.metaKey && !event.shiftKey && isUp) {
          scrollZellijLines(-term.rows);
          return false;
        }
        if (event.metaKey && !event.shiftKey && isDown) {
          scrollZellijLines(term.rows);
          return false;
        }

        if ((event.shiftKey || event.metaKey) && (isHome || isEnd)) {
          // Not supported in zellij defaults; keep default behavior.
          return true;
        }

        return true;
      });
    } else {
      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== "keydown") return true;
        const key = event.key;
        // Let Cmd+F / Ctrl+Shift+F bubble to global handler
        if ((event.metaKey && key.toLowerCase() === "f") || (event.ctrlKey && event.shiftKey && key.toLowerCase() === "f")) return false;
        if (event.metaKey && event.shiftKey) {
          const isUp = key === "ArrowUp";
          const isDown = key === "ArrowDown";
          if (isUp || isDown) {
            const si = shellIntRef.current;
            if (si?.activated) {
              const row = term.buffer.active.viewportY;
              const block = isUp ? si.getPreviousBlock(row + 1) : si.getNextBlock(row);
              if (block) si.navigateToBlock(term, block);
              return false;
            }
          }
        }
        return true;
      });
    }

    term.onData((data) => {
      if (isTerminalReport(data)) {
        // Focus changes and protocol replies aren't user input. In particular
        // a project switch must not exit persistent-terminal scroll mode.
        void writeToSession(data, "system");
        return;
      }
      const scroll = zellijAutoScrollRef.current;
      onUserInputRef.current?.(props.id);
      if (props.persistent && scroll.active) {
        scroll.active = false;
        // Reserve both writes now. Waiting for ESC before queuing the first
        // key would allow a later keystroke or paste to jump ahead of it.
        void writeToSession("\x1b", "ui");
        if (data === "\x1b") return;
      }
      void writeToSession(data, "user");
      if (data.includes("\r") || data.includes("\n")) onUserEnterRef.current?.(props.id);
      const submitted = draft.ingest(data);
      if (submitted) onCommandChangeRef.current?.(props.id, submitted);
    });

    termRef.current = term;

    const oscDisposables: Array<{ dispose: () => void }> = [];
    const status = new ShellStatusQueue(next => onShellStatusRef.current?.(props.id, next));
    const parseFileUrlPath = (data: string): string | null => {
      if (!data.startsWith("file://")) return null;
      const rest = data.slice("file://".length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx < 0) return null;
      const rawPath = rest.slice(slashIdx);
      try {
        return decodeURIComponent(rawPath);
      } catch {
        return rawPath;
      }
    };

    // --- OSC 133 (FinalTerm) shell integration ---
    const shellInt = new SessionShellIntegration();
    shellIntRef.current = shellInt;
    const pendingExitDecorations = new Map<number, CommandBlock>();
    let exitDecorationFrame: number | undefined;
    const blockDecoMap = new Map<number, { dispose: () => void }>();
    let osc133Disposed = false;

    const createExitDecoration = (block: CommandBlock) => {
      if (osc133Disposed || block.promptMarker.isDisposed || blockDecoMap.has(block.id)) return;
      try {
        const deco = term.registerDecoration({
          marker: block.promptMarker,
          x: 0,
          width: 1,
          height: 1,
          layer: "top",
        });
        if (!deco) return;
        blockDecoMap.set(block.id, deco);
        const isSuccess = block.exitCode === 0;
        deco.onRender((el) => {
          if (el.dataset.osc133Init) return;
          el.dataset.osc133Init = "1";
          el.classList.add("osc133-exit-dot", isSuccess ? "osc133-success" : "osc133-error");
          const openContextMenu = (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            showOsc133ContextMenu(e, block, term, shellInt, (cmd) =>
              void writeToSession(cmd + "\r", "ui"),
            );
          };
          el.addEventListener("contextmenu", openContextMenu);
        });
      } catch {
        // Decoration creation failed — non-fatal, skip silently
      }
    };

    let pendingWorkingDeco: { dispose: () => void } | null = null;
    let workingDecorationFrame: number | undefined;

    shellInt.setOnBlockEvicted((blockId) => {
      pendingExitDecorations.delete(blockId);
      const deco = blockDecoMap.get(blockId);
      if (deco) {
        blockDecoMap.delete(blockId);
        // Defer disposal to avoid re-entrant issues during xterm marker teardown
        queueMicrotask(() => { try { deco.dispose(); } catch {} });
      }
    });

    const disposeWorkingDeco = () => {
      if (workingDecorationFrame !== undefined) cancelAnimationFrame(workingDecorationFrame);
      workingDecorationFrame = undefined;
      if (!pendingWorkingDeco) return;
      pendingWorkingDeco.dispose();
      pendingWorkingDeco = null;
    };

    const createWorkingDecoration = (block: CommandBlock) => {
      if (osc133Disposed || block.promptMarker.isDisposed) return;
      disposeWorkingDeco();
      try {
        const deco = term.registerDecoration({
          marker: block.promptMarker,
          x: 0,
          width: 1,
          height: 1,
          layer: "top",
        });
        if (!deco) return;
        pendingWorkingDeco = deco;
        deco.onRender((el) => {
          if (el.dataset.osc133Init) return;
          el.dataset.osc133Init = "1";
          el.classList.add("osc133-exit-dot", "osc133-working");
        });
      } catch {}
    };

    let osc1337CommandSeen = false;
	    if (term.parser) {
	      oscDisposables.push(
	        term.parser.registerOscHandler(7, (data) => {
	          const path = parseFileUrlPath(data);
	          if (path) status.directory(path);
	          return true;
	        }),
	      );
      oscDisposables.push(
        term.parser.registerOscHandler(1337, (data) => {
          const cwdPrefix = "CurrentDir=";
          if (data.startsWith(cwdPrefix)) {
            const cwd = data.slice(cwdPrefix.length);
            status.directory(cwd);
            return true;
          }

          const cmdPrefix = "Command=";
          if (data.startsWith(cmdPrefix)) {
            const cmd = data.slice(cmdPrefix.length);
            osc1337CommandSeen = Boolean(cmd.trim());
            status.command(cmd, "osc");
            return true;
          }

          return false;
        }),
      );

      oscDisposables.push(
        term.parser.registerOscHandler(133, (data) => {
          const code = data.charAt(0);
          switch (code) {
            case "A":
              osc1337CommandSeen = false;
              shellInt.handlePromptStart(term);
              disposeWorkingDeco();
              status.command("", "osc133");
              // Notify MCP/API listeners that the shell is idle at prompt
              notifyStateChange("shell.prompt_ready", {
                sessionId: props.id,
                timestamp: Date.now(),
              });
              break;
            case "B":
              // agsh sends B on every redraw, so the text here is still being
              // typed. Report it at C, once the shell runs it.
              osc1337CommandSeen = false;
              shellInt.handleCommandStart(term);
              break;
            case "C": {
              shellInt.handleOutputStart(term);
              const pending = shellInt.pendingBlock;
              // Report the command when execution actually starts (OSC 133;C)
              // ONLY when the shell didn't already report the exact command via
              // OSC 1337;Command= (e.g. bash emits 133;C without 1337;Command=,
              // while zsh/nushell emit exact 1337;Command= right before 133;C).
              if (!osc1337CommandSeen) {
                const text = pending?.commandText || draft.text;
                if (text?.trim()) status.command(text, "osc133");
              }
              if (pending?.commandMarker && workingDecorationFrame === undefined) {
                workingDecorationFrame = requestAnimationFrame(() => {
                  workingDecorationFrame = undefined;
                  if (shellInt.pendingBlock === pending && !pending.endMarker) createWorkingDecoration(pending);
                });
              }
              break;
            }
            case "D": {
              osc1337CommandSeen = false;
              disposeWorkingDeco();
              const exitStr = data.length > 2 ? data.slice(2) : "0";
              const exitCode = parseInt(exitStr, 10) || 0;
              const block = shellInt.handleCommandFinished(term, exitCode);
              if (block) {
                // Capture before the next prompt can overwrite this row or
                // evict the markers. Only visual decoration needs a frame.
                const serialized = shellInt.serializeBlock(term, block, {
                  maxOutputLines: 512,
                  maxOutputChars: 64 * 1024,
                });
                notifyStateChange("shell.command_complete", { sessionId: props.id, ...serialized });
                queueMicrotask(() => {
                  if (!osc133Disposed) onCommandFinishedRef.current?.(
                    props.id, exitCode, serialized.durationMs, serialized.command || null,
                  );
                });
                if (!block.promptMarker.isDisposed) {
                  pendingExitDecorations.set(block.id, block);
                  exitDecorationFrame ??= requestAnimationFrame(() => {
                    exitDecorationFrame = undefined;
                    for (const entry of pendingExitDecorations.values()) createExitDecoration(entry);
                    pendingExitDecorations.clear();
                  });
                }
              }
              status.command("", "osc133");
              break;
            }
          }
          return true;
        }),
      );

      // Tier-2 attention signals: terminal BEL (\x07) and standard desktop
      // notification OSCs (OSC 9 iTerm2/ConEmu, OSC 99 Kitty, OSC 777 rxvt).
      oscDisposables.push(
        term.onBell(() => {
          onBellRef.current?.(props.id);
        }),
      );
      oscDisposables.push(
        term.parser.registerOscHandler(9, (data) => {
          // OSC 9;4;... is ConEmu progress reporting — ignore progress updates.
          if (data.startsWith("4;")) return false;
          const msg = data.trim();
          if (msg) {
            queueMicrotask(() => onTerminalNotificationRef.current?.(props.id, msg));
          }
          return true;
        }),
      );
      oscDisposables.push(
        term.parser.registerOscHandler(777, (data) => {
          if (!data.startsWith("notify;")) return false;
          const rest = data.slice("notify;".length);
          const sep = rest.indexOf(";");
          const title = sep >= 0 ? rest.slice(0, sep).trim() : rest.trim();
          const body = sep >= 0 ? rest.slice(sep + 1).trim() : "";
          const msg = [title, body].filter(Boolean).join(": ");
          if (msg) {
            queueMicrotask(() => onTerminalNotificationRef.current?.(props.id, msg));
          }
          return true;
        }),
      );
      oscDisposables.push(
        term.parser.registerOscHandler(99, (data) => {
          // Kitty notification protocol: OSC 99;<metadata>;<payload>
          const sep = data.indexOf(";");
          const payload = (sep >= 0 ? data.slice(sep + 1) : data).trim();
          if (payload) {
            queueMicrotask(() => onTerminalNotificationRef.current?.(props.id, payload));
          }
          return true;
        }),
      );

	      // keep zellij's alternate screen behavior intact
	    }

    // ResizeObserver only marks the grid dirty. A single queued frame fits
    // the latest dimensions. Pointer release bypasses the drag rate limit.
    let lastFit = -Infinity;
    function tryFit() {
      if (!isXtermRendererReady(term)) return false;
      try {
        fitAndNotify();
        resizeRetryCountRef.current = 0;
        return true;
      } catch {
        // Renderer changes can race a fit. Leave the scheduled retry intact.
        return false;
      }
    }
    function scheduleResize() {
      if (!activeRef.current || resizeRafRef.current !== null || resizeTimeoutRef.current !== null) return;
      resizeRafRef.current = window.requestAnimationFrame((time) => {
        resizeRafRef.current = null;
        if (!activeRef.current) return;
        if (time - lastFit < 30) {
          scheduleResize();
          return;
        }
        if (tryFit()) {
          lastFit = time;
          return;
        }
        const attempt = ++resizeRetryCountRef.current;
        if (attempt < 5) return scheduleResize();
        resizeTimeoutRef.current = window.setTimeout(() => {
          resizeTimeoutRef.current = null;
          scheduleResize();
        }, Math.min(500, 16 * 2 ** Math.min(attempt - 5, 6)));
      });
    }
    requestFit.current = () => {
      lastFit = -Infinity;
      scheduleResize();
    };

    const fitInline = () => {
      // Take over the pending activation fit only. Continuous pane and
      // canvas resizes still run on the frame scheduler.
      if (!activeRef.current || sizing.current.terminalMode || resizeRafRef.current === null) return;
      if (tryFit()) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
    };
    props.registry.current.set(props.id, {
      term, fit, search: searchAddon, shellInt, fitInline, recoverCanvas,
      get shown() { return activeRef.current; },
    });
    onRegistryChangedRef.current?.();

    if (props.active && props.shouldFocus !== false && !document.hidden) term.focus();
    const resizeObserver = new ResizeObserver(scheduleResize);
    resizeObserver.observe(container);
    // A monitor change can update the device cell metrics without changing
    // the window's CSS width or height.
    window.addEventListener("resize", scheduleResize);
    scheduleResize();

    let wheelCleanup: (() => void) | null = null;
    if (props.persistent) {
      const PIXELS_PER_LINE = 40;

      const wheelListener = (event: WheelEvent) => {
        const term = termRef.current;
        if (!term) return;
        if (event.ctrlKey) return;
        if (event.deltaY === 0) return;

        event.preventDefault();
        event.stopPropagation();

        let lines = 0;
        if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) {
          lines = Math.trunc(event.deltaY);
        } else if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
          lines = Math.trunc(event.deltaY * term.rows);
        } else {
          const state = zellijAutoScrollRef.current;
          state.wheelRemainder += event.deltaY;
          lines = Math.trunc(state.wheelRemainder / PIXELS_PER_LINE);
          if (lines !== 0) {
            const state = zellijAutoScrollRef.current;
            state.wheelRemainder -= lines * PIXELS_PER_LINE;
          }
        }
        if (lines !== 0) {
          const state = zellijAutoScrollRef.current;
          if (lines > 0 && !state.active) return;
          const prefix = state.active ? "" : "\x13";
          state.active = true;
          const count = Math.min(Math.abs(lines), 120);
          const step = lines < 0 ? "k" : "j";
          void writeToSession(`${prefix}${step.repeat(count)}`, "ui");
        }
      };

	      container.addEventListener("wheel", wheelListener, {
	        passive: false,
	        capture: true,
	      });
	      wheelCleanup = () => {
	        container.removeEventListener("wheel", wheelListener, true);
	      };
	    }

    return () => {
      contextRoot.removeEventListener("contextlost", handleCanvasContextLost, true);
      contextRoot.removeEventListener("contextrestored", handleCanvasContextRestored, true);
      contextRoot.removeEventListener("webglcontextlost", handleCanvasContextLost, true);
      contextRoot.removeEventListener("webglcontextrestored", handleCanvasContextRestored, true);
      clearCanvasRecoveryTimers();
      resizeObserver.disconnect();
      window.removeEventListener("resize", scheduleResize);
      requestFit.current = () => {};
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
      }
      if (resizeTimeoutRef.current !== null) {
        window.clearTimeout(resizeTimeoutRef.current);
      }
      osc133Disposed = true;
      status.dispose();
      dismissOsc133ContextMenu();
      if (exitDecorationFrame !== undefined) cancelAnimationFrame(exitDecorationFrame);
      pendingExitDecorations.clear();
      disposeWorkingDeco();
      for (const d of blockDecoMap.values()) d.dispose();
      blockDecoMap.clear();
      shellInt.setOnBlockEvicted(null);
      shellInt.dispose();
      shellIntRef.current = null;
      for (const d of oscDisposables) d.dispose();
      props.registry.current.delete(props.id);
      onRegistryChangedRef.current?.();
      wheelCleanup?.();
      searchAddon.dispose();
      canvasLease.current?.dispose();
      canvasLease.current = null;
      try { canvasAddonRef.current?.dispose(); } catch { /* best-effort */ }
      canvasAddonRef.current = null;
      recoverCanvasRef.current = () => {};
      deferredCanvasRecoveryRef.current = null;
      queuedCanvasRecoveryRef.current = null;
      canvasRecoveryInProgressRef.current = false;
      disposeClipboard();
      disposeViewportSync?.();
      term.textarea?.removeEventListener("blur", onBlur);
      cancelResume();
      screen?.removeEventListener("canvas-present", presented);
      term.dispose();
      termRef.current = null;
      resizeRafRef.current = null;
      resizeTimeoutRef.current = null;
      resizeRetryCountRef.current = 0;
    };
  }, [props.id, props.persistent, props.registry]);

  React.useLayoutEffect(() => {
    if (!props.active) return;

    // Drain deferred work before the browser paints the newly-visible terminal.
    // The generation token makes this safe under StrictMode and duplicate wake
    // callbacks, while the boolean branch preserves the existing App contract.
    const registryEntry = props.registry.current.get(props.id);
    const deferredCanvasRecovery = deferredCanvasRecoveryRef.current;
    if (registryEntry?.needsCanvasRecovery || deferredCanvasRecovery) {
      if (registryEntry) registryEntry.needsCanvasRecovery = false;
      deferredCanvasRecoveryRef.current = null;
      recoverCanvasRef.current({
        ...(deferredCanvasRecovery ?? {}),
        force: true,
        source: deferredCanvasRecovery?.source ?? "activation",
      });
    }
  }, [props.active, props.id, props.registry]);

  React.useLayoutEffect(() => {
    const term = termRef.current;
    if (!props.active || !term) return;
    term.refresh(0, term.rows - 1);
    if (!sizing.current.terminalMode && canvasLease.current) return paintInlineOnFirstLayout(term);
  }, [props.active, props.id]);

  // Mounting creates the terminal in a passive effect. On a warm switch
  // transfer input in the commit itself, before measuring the new surface.
  React.useLayoutEffect(() => {
    if (!props.active || props.shouldFocus === false) return;
    if (!document.hidden) {
      termRef.current?.focus();
      return;
    }
    // Focusing a textarea forces WebKit to lay out an occluded document.
    // Only the last requested pane needs focus on return. Leave a newer
    // focus choice (for example a modal or editor) alone.
    const previous = document.activeElement;
    const focusOnReturn = () => {
      if (document.hidden) return;
      document.removeEventListener("visibilitychange", focusOnReturn);
      if (!activeRef.current) return;
      if (document.activeElement === previous || document.activeElement === document.body) {
        termRef.current?.focus();
      }
    };
    document.addEventListener("visibilitychange", focusOnReturn);
    return () => document.removeEventListener("visibilitychange", focusOnReturn);
  }, [props.active, props.shouldFocus, props.id, props.persistent, props.registry]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    // Setting options.theme already fires xterm's color-change path, which
    // recolors the glyph atlas and triggers a full refresh. A full CanvasAddon
    // dispose+rebuild here is redundant and causes a visible multi-terminal
    // stutter on every theme toggle; clearing the texture atlas + one refresh
    // produces the identical new palette without tearing down the renderer.
    // Real GPU desyncs remain covered by the sleep/wake watchdog and the
    // per-canvas contextlost listeners.
    term.options.theme = terminalThemeForUiTheme(props.uiTheme);
    try {
      canvasAddonRef.current?.clearTextureAtlas?.();
      term.refresh(0, Math.max(0, term.rows - 1));
    } catch {
      // best-effort redraw
    }
  }, [props.uiTheme]);

  return <div ref={containerRef} className="terminalSurface" />;
}

export default React.memo(SessionTerminal);
