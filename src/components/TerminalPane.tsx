import React from "react";
import { trackDivider } from "../utils/dividerDrag";
import { widthBreakpoints } from "../utils/workspaceGeometry";
import type { ShellStatus } from "../shellIntegration";
import { invoke } from "@tauri-apps/api/core";
import { Icon } from "./Icon";
import { CanvasWindow } from "../canvas/CanvasWindow";
import { useNativeCanvas } from "../canvas/nativeCanvas";
import { CanvasToolbar } from "../canvas/CanvasToolbar";
import { clampOffset } from "../canvas/terminalSizing";
import { CanvasTethers } from "../canvas/CanvasTethers";
import { CanvasWidgets } from "../canvas/CanvasWidgets";
import { targetKey } from "../canvas/projectCanvas";
import { useProjectCanvas, type CanvasProps } from "../canvas/useProjectCanvas";
import SessionTerminal, { type TerminalRegistry } from "../SessionTerminal";
import { shortenPathSmart } from "../pathDisplay";
import { TerminalSearchBar } from "./TerminalSearchBar";
import {
  formatVncTargetLabel,
  type VncLogin,
  type VncPasswordMode,
  type VncRegistry,
  type VncRuntimeStatus,
  type VncSessionConfig,
} from "../vnc/vncTypes";

const LazySessionVnc = React.lazy(() => import("../vnc/SessionVnc"));

export type SplitPane = {
  secondaryId: string;
  direction: "horizontal" | "vertical";
  ratio: number;
} | null;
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

export type TerminalPaneSession = {
  id: string;
  persistId: string;
  temporary?: boolean;
  manualReconnectAvailable?: boolean;
  restoreError?: string | null;
  projectId: string;
  persistent: boolean;
  name: string;
  cwd: string | null;
  color: string | null;
  exited?: boolean;
  closing?: boolean;
  connectionState?: "connected" | "reconnecting" | "disconnected";
  sessionKind?: "terminal" | "vnc";
  vncConfig?: VncSessionConfig | null;
  vncLazyConnect?: boolean;
};

export type TerminalSelection = { id: string; project: boolean; started: number };

type TerminalPaneProps = CanvasProps & {
  selectionStart: React.MutableRefObject<TerminalSelection | null>;
  sessions: TerminalPaneSession[];
  activeId: string | null;
  activeProjectId: string;
  uiTheme: UiTheme;
  splitPane: SplitPane;
  onSplitRatioChange: (ratio: number) => void;
  onCloseSplitPane: (closedSessionId: string) => void;
  onShellStatus: (id: string, status: ShellStatus) => void;
  onCommandChange: (id: string, commandLine: string) => void;
  onSessionResize: (id: string, size: { cols: number; rows: number }) => void;
  onSessionTransportError: (id: string, operation: "write" | "resize", errorMessage: string) => void;
  onUserInput?: (id: string) => void;
  onTerminalBell?: (id: string) => void;
  onTerminalNotification?: (id: string, message: string) => void;
  onCommandFinished?: (id: string, exitCode: number, durationMs: number | null, command: string | null) => void;
  registry: React.MutableRefObject<TerminalRegistry>;
  onRegistryChanged: () => void;
  searchOpenSessions: Set<string>;
  onSearchClose: (sessionId: string) => void;
  vncRegistry: React.MutableRefObject<VncRegistry>;
  takeVncPassword: (target: VncSessionConfig) => VncLogin | null;
  onUpdateVncConfig: (id: string, patch: Partial<VncSessionConfig>) => void;
  onSaveVncCredential: (id: string, username: string | null, password: string, mode: VncPasswordMode) => void;
  onVncStatusChange: (id: string, status: VncRuntimeStatus, previous: VncRuntimeStatus["state"]) => void;
  onOpenSshTerminalFromVnc: (sshTarget: string) => void;
};

let scheduleRevision = 0;

function TerminalPaneImpl(props: TerminalPaneProps) {
  const {
    canvas, onNewTerminal, onNewVnc, onReconnectSession,
    sessions,
    activeId,
    activeProjectId,
    uiTheme,
    splitPane,
    onSplitRatioChange,
    onCloseSplitPane,
    onShellStatus,
    onCommandChange,
    onSessionResize,
    onSessionTransportError,
    onUserInput,
    onTerminalBell,
    onTerminalNotification,
    onCommandFinished,
    registry,
    onRegistryChanged,
    searchOpenSessions,
    onSearchClose,
    vncRegistry,
    takeVncPassword,
    onUpdateVncConfig,
    onSaveVncCredential,
    onVncStatusChange,
    onOpenSshTerminalFromVnc,
  } = props;
  const world = useProjectCanvas(props);
  const paneRef = React.useRef<HTMLDivElement | null>(null);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = React.useState(false);

  const visibleId = React.useMemo(() => {
    const activeSession = activeId ? (sessions.find((s) => s.id === activeId) ?? null) : null;
    if (activeSession && activeSession.projectId === activeProjectId) return activeId;

    const fallback =
      sessions.find((s) => s.projectId === activeProjectId && !s.closing)?.id ??
      sessions.find((s) => s.projectId === activeProjectId)?.id ??
      null;
    return fallback;
  }, [activeId, activeProjectId, sessions]);

  const secondaryVisibleId = canvas ? null : splitPane?.secondaryId ?? null;
  const focusTime = React.useRef<{ id: string; project: boolean; micros: number } | null>(null);
  React.useLayoutEffect(() => {
    // The child's layout effect has transferred input. Count only live
    // selections that actually reached the intended xterm textarea.
    const request = props.selectionStart.current;
    props.selectionStart.current = null;
    focusTime.current = null;
    if (!request || canvas || request.id !== visibleId || document.hidden) return;
    if (registry.current.get(visibleId)?.term.textarea !== document.activeElement) return;
    const micros = Math.round((performance.now() - request.started) * 1000);
    focusTime.current = { id: visibleId, project: request.project, micros };
  }, [visibleId, canvas, registry, props.selectionStart]);
  React.useLayoutEffect(() => {
    // Fit after transferring input but before submitting the inline layout.
    // A previously wider grid would fail containment until another frame.
    if (canvas || document.hidden) return;
    if (visibleId) registry.current.get(visibleId)?.fitInline();
    if (secondaryVisibleId) registry.current.get(secondaryVisibleId)?.fitInline();
  }, [visibleId, secondaryVisibleId, canvas, registry]);
  useNativeCanvas(world, sessions, registry, uiTheme, visibleId, secondaryVisibleId);
  // Publish only tier changes, never the moving camera or terminal bytes.
  const tiers = React.useRef("");
  const offscreen = React.useRef(new Set<string>());
  React.useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const project = sessions.filter(s => !s.closing && !s.exited && s.projectId === activeProjectId &&
      s.sessionKind !== "vnc").map(s => s.id);
    const shown = canvas ? world.shown.flatMap(item => {
      if (item.type !== "terminal" || (world.maximized && item.itemId !== world.maximized)) return [];
      const id = world.byKey.get(item.itemId)?.sessionId;
      return id ? [id] : [];
    }) : [visibleId, secondaryVisibleId].filter((id): id is string => !!id);
    const focused = canvas ? world.frontSession : visibleId;
    const root = world.viewportRef.current;
    let disposed = false;
    function publish() {
      const idle = document.hidden || !document.hasFocus();
      const visible = document.hidden ? [] : shown.filter(id => !canvas || !offscreen.current.has(id));
      const model = { project, visible, focused: !idle && focused && visible.includes(focused) ? focused : null };
      const key = JSON.stringify(model);
      if (tiers.current === key) return;
      tiers.current = key;
      scheduleRevision = Math.max(scheduleRevision + 1, Math.round((performance.timeOrigin + performance.now()) * 1000));
      const sample = focusTime.current;
      focusTime.current = null;
      const selection = sample && sample.id === model.focused ? [sample.project, sample.micros] : undefined;
      void invoke("schedule_workspace", { ...model, revision: scheduleRevision, selection }).catch(() => {
        if (tiers.current === key) tiers.current = "";
      });
    }
    // Intersection changes are sparse even during a long pan. No geometry
    // reads or React state updates are needed to deprioritize distant PTYs.
    const observer = canvas && root && typeof IntersectionObserver !== "undefined" ?
      new IntersectionObserver(entries => {
        if (disposed) return;
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.sessionId;
          if (!id) continue;
          if (entry.isIntersecting) offscreen.current.delete(id);
          else offscreen.current.add(id);
        }
        publish();
      }, { root }) : null;
    if (observer) {
      for (const id of offscreen.current) if (!shown.includes(id)) offscreen.current.delete(id);
      for (const el of root!.querySelectorAll<HTMLElement>(".canvasWindow > .terminalContainer[data-session-id]")) {
        observer.observe(el);
      }
    } else offscreen.current.clear();
    publish();
    window.addEventListener("focus", publish);
    window.addEventListener("blur", publish);
    document.addEventListener("visibilitychange", publish);
    return () => {
      disposed = true;
      observer?.disconnect();
      window.removeEventListener("focus", publish);
      window.removeEventListener("blur", publish);
      document.removeEventListener("visibilitychange", publish);
    };
  }, [sessions, activeProjectId, canvas, world.frontSession, world.maximized, visibleId, secondaryVisibleId]);
  const isSplit = secondaryVisibleId !== null && secondaryVisibleId !== visibleId;
  const searchId = canvas ? world.frontSession : visibleId;
  const visibleSearchOpen = Boolean(
    (searchId && searchOpenSessions.has(searchId)) ||
      (isSplit && secondaryVisibleId && searchOpenSessions.has(secondaryVisibleId)),
  );

  React.useEffect(() => {
    if (visibleSearchOpen) return;
    if (searchQuery !== "") setSearchQuery("");
    if (searchCaseSensitive) setSearchCaseSensitive(false);
  }, [searchCaseSensitive, searchQuery, visibleSearchOpen]);

  const closeVisibleSearch = React.useCallback(() => {
    // Close secondary first so focus ends on the primary terminal.
    if (
      isSplit &&
      secondaryVisibleId &&
      secondaryVisibleId !== searchId &&
      searchOpenSessions.has(secondaryVisibleId)
    ) {
      onSearchClose(secondaryVisibleId);
    }
    if (searchId && searchOpenSessions.has(searchId)) {
      onSearchClose(searchId);
    }
  }, [isSplit, onSearchClose, searchOpenSessions, secondaryVisibleId, searchId]);

  const search = {
    uiTheme, query: searchQuery, onQueryChange: setSearchQuery, caseSensitive: searchCaseSensitive,
    onCaseSensitiveChange: setSearchCaseSensitive, onClose: closeVisibleSearch,
  };
  // A floating window can be smaller than the find controls or partially
  // outside the camera. Keep its search UI in the fixed workspace chrome.
  const floating = canvas && !world.maximized;
  const canvasSearch = floating && visibleSearchOpen && searchId ? registry.current.get(searchId)?.search : null;
  const bringIntoView = floating && world.shown.length > 0 && world.toolbar?.windows.every(w => !w.shown || w.outside)
    ? world.toolbar.fit : undefined;
  const reportScreens = world.reportScreens;
  const services = React.useMemo(() => ({
    uiTheme, registry, onRegistryChanged, onCloseSplitPane, onReconnectSession,
    onShellStatus, onCommandChange, onSessionResize, onSessionTransportError, onUserInput, onTerminalBell,
    onTerminalNotification, onCommandFinished, vncRegistry, takeVncPassword, onUpdateVncConfig,
    onSaveVncCredential, onVncStatusChange, onOpenSshTerminalFromVnc, reportScreens,
  }), [
    uiTheme, registry, onRegistryChanged, onCloseSplitPane, onReconnectSession,
    onShellStatus, onCommandChange, onSessionResize, onSessionTransportError, onUserInput, onTerminalBell,
    onTerminalNotification, onCommandFinished, vncRegistry, takeVncPassword, onUpdateVncConfig,
    onSaveVncCredential, onVncStatusChange, onOpenSshTerminalFromVnc, reportScreens,
  ]);

  const dragCleanupRef = React.useRef<(() => void) | null>(null);
  React.useLayoutEffect(() => () => dragCleanupRef.current?.(), [
    activeProjectId, activeId, secondaryVisibleId, splitPane?.direction,
  ]);

  // Distance from the pane edge to the divider center, including its half
  // gutter. Keep the saved ratio intact when moving to a smaller display.
  const isVertical = splitPane?.direction === "vertical";
  const splitMinimum = isVertical ? 112 : 92;
  const handleDividerDrag = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const pane = paneRef.current;
      if (!splitPane || !pane || event.button !== 0 || !event.isPrimary) return;
      dragCleanupRef.current?.();
      const rect = pane.getBoundingClientRect();
      const total = isVertical ? rect.width : rect.height;
      if (total <= 0) return;
      const min = Math.min(0.5, Math.max(0.15, splitMinimum / total));
      const constrain = (value: number) => Math.max(min, Math.min(1 - min, value));
      // Start at the rendered divider so there is no dead zone when the
      // persisted ratio is beyond the current viewport's usable range.
      const start = constrain(splitPane.ratio);
      let ratio = start;
      pane.dataset.splitResizing = "true";
      dragCleanupRef.current = trackDivider(event, isVertical ? "x" : "y", delta => {
        ratio = constrain(start + delta / total);
        pane.style.setProperty("--split-drag", ratio * 100 + "%");
      }, commit => {
        dragCleanupRef.current = null;
        delete pane.dataset.splitResizing;
        pane.style.removeProperty("--split-drag");
        if (commit && ratio !== start) {
          onSplitRatioChange(ratio);
          pane.dispatchEvent(new Event("paneresizeend", { bubbles: true }));
        }
      });
    },
    [splitPane, isVertical, splitMinimum, onSplitRatioChange],
  );

  const ratio = splitPane?.ratio ?? 0.5;
  const pct = ratio * 100;

  const paneStyle: React.CSSProperties | undefined = isSplit
    ? ({
        "--split-min": `min(50%, ${splitMinimum}px)`,
        "--split-pct": `clamp(var(--split-min), var(--split-drag, ${pct}%), calc(100% - var(--split-min)))`,
        "--split-inv-pct": "calc(100% - var(--split-pct))",
      } as React.CSSProperties)
    : undefined;

  // Compute inline styles for split containers — must set ALL four inset
  // properties explicitly so they override the stylesheet `inset: 0` shorthand
  // (WebKit doesn't let inline longhands override stylesheet shorthands reliably).
  const primaryStyle: React.CSSProperties | undefined = isSplit
    ? isVertical
      ? { top: 0, right: "calc(var(--split-inv-pct) + 4px)", bottom: 0, left: 0 }
      : { top: 0, right: 0, bottom: "calc(var(--split-inv-pct) + 4px)", left: 0 }
    : undefined;

  const secondaryStyle: React.CSSProperties | undefined = isSplit
    ? isVertical
      ? { top: 0, right: 0, bottom: 0, left: "calc(var(--split-pct) + 4px)" }
      : { top: "calc(var(--split-pct) + 4px)", right: 0, bottom: 0, left: 0 }
    : undefined;

  const dividerStyle: React.CSSProperties | undefined = isSplit
    ? isVertical
      ? { position: "absolute", top: 0, bottom: 0, left: "var(--split-pct)", width: 8, cursor: "ew-resize", zIndex: 10, transform: "translateX(-50%)" }
      : { position: "absolute", left: 0, right: 0, top: "var(--split-pct)", height: 8, cursor: "ns-resize", zIndex: 10, transform: "translateY(-50%)" }
    : undefined;

  return (
    <div
      className={`terminalPane${isSplit ? " terminalPaneSplit" : ""}${canvas ? " terminalPaneCanvas" : ""}`}
      aria-label="Terminal"
      data-search-session={canvasSearch ? searchId : undefined}
      ref={paneRef}
      style={paneStyle}
    >
      {world.toolbar && (
        <CanvasToolbar key={world.key} {...world.toolbar} />
      )}
      <div className={canvas ? "canvasViewport" : "canvasInline"} ref={world.viewportRef} onContextMenu={canvas ? world.backgroundMenu : undefined} tabIndex={canvas ? -1 : undefined}>
        <div className={canvas ? "canvasWorld" : "canvasInline"} ref={world.stageRef}>
          {sessions.map(session => {
            const isPrimary = !canvas && session.id === visibleId;
            const isSecondary = isSplit && session.id === secondaryVisibleId;
            return <PaneSession key={session.id} session={session} services={services}
              isPrimary={isPrimary} isSecondary={isSecondary}
              style={isPrimary ? primaryStyle : isSecondary ? secondaryStyle : undefined}
              showHeader={isSplit && (isPrimary || isSecondary)}
              world={canvas && session.projectId === activeProjectId && !session.temporary ? world : undefined}
              search={!floating && searchOpenSessions.has(session.id) ? search : undefined} />;
          })}
          {canvas && !world.maximized && <CanvasTethers items={world.shown} front={world.front?.itemId} />}
          {canvas && <CanvasWidgets key={world.key} world={world} sessions={sessions} registry={registry}
            files={props.canvasFiles} openBrowserTab={props.openBrowserTab} />}
        </div>
        {canvas && <svg className="canvasWire" aria-hidden="true"><path /></svg>}
        {bringIntoView && (
          <div className="canvasEmpty canvasOffscreen">
            <strong>{world.shown.length === 1 ? "1 window is off screen" : `${world.shown.length} windows are off screen`}</strong>
            <button type="button" className="btn btnPrimary" onClick={bringIntoView}>Bring windows into view</button>
          </div>
        )}
        {canvas && !world.shown.length && (
          <div className="canvasEmpty">
            <Icon name="layers" size={26} />
            <strong>{world.toolbar?.windows.length ? "All windows are hidden" : "Add a window to this canvas"}</strong>
            {world.toolbar?.windows.length ? (
              <button className="btn" onClick={world.toolbar.showAll}>Show all windows</button>
            ) : <div>
              <button className="btn" onClick={() => onNewTerminal(activeProjectId)}>New terminal</button>
              <button className="btn" onClick={() => onNewVnc(activeProjectId)}>Connect VNC</button>
              <button className="btn" onClick={() => world.toolbar?.add("note")}>Markdown Note</button>
            </div>}
          </div>
        )}
      </div>
      {canvasSearch && (
        <div className="canvasTerminalSearch" key={searchId}>
          <span>Find in {sessions.find(session => session.id === searchId)?.name}</span>
          <TerminalSearchBar {...search} searchAddon={canvasSearch} autoFocus />
        </div>
      )}
      {isSplit && <div className="terminalSplitDivider" style={dividerStyle} onPointerDown={handleDividerDrag} />}
    </div>
  );
}

// Switching between inline terminals leaves other session trees untouched.
// Keep this boundary identical in canvas mode to preserve the mounted PTY.
type SessionServices = Pick<TerminalPaneProps,
  "uiTheme" | "registry" | "onRegistryChanged" | "onCloseSplitPane" | "onReconnectSession" |
  "onShellStatus" | "onCommandChange" | "onSessionResize" | "onSessionTransportError" | "onUserInput" | "onTerminalBell" |
  "onTerminalNotification" | "onCommandFinished" | "vncRegistry" | "takeVncPassword" | "onUpdateVncConfig" |
  "onSaveVncCredential" | "onVncStatusChange" | "onOpenSshTerminalFromVnc"> & {
  reportScreens: ReturnType<typeof useProjectCanvas>["reportScreens"];
};

const PaneSession = React.memo(function PaneSession({
  session, services, isPrimary, isSecondary, style, showHeader, world, search,
}: {
  session: TerminalPaneSession;
  services: SessionServices;
  isPrimary: boolean;
  isSecondary: boolean;
  style?: React.CSSProperties;
  showHeader: boolean;
  world?: ReturnType<typeof useProjectCanvas>;
  search?: Omit<React.ComponentProps<typeof TerminalSearchBar>, "searchAddon" | "autoFocus">;
}) {
  const {
    uiTheme, registry, onRegistryChanged, onCloseSplitPane, onReconnectSession,
    onShellStatus, onCommandChange, onSessionResize, onSessionTransportError, onUserInput, onTerminalBell,
    onTerminalNotification, onCommandFinished, vncRegistry, takeVncPassword, onUpdateVncConfig,
    onSaveVncCredential, onVncStatusChange, onOpenSshTerminalFromVnc, reportScreens,
  } = services;
  const isVnc = session.sessionKind === "vnc" && Boolean(session.vncConfig);
  const binding = !isVnc ? world?.bindings.get(targetKey({ type: "terminal", targetId: session.persistId })) : undefined;
  const terminalMode = binding ? binding.item.terminalMode ?? "scale" : undefined;
  const fontOffset = binding?.item.fontOffset ?? 0;
  const displays = isVnc ? world?.displayWindows(session) : undefined;
  const shown = world ? (isVnc ? Boolean(displays?.windows.some(w => w?.shown)) : Boolean(binding?.shown))
    : isPrimary || isSecondary;
  const focus = world ? shown && world.frontSession === session.id : isPrimary;
  const headerRef = React.useMemo(() => showHeader ? widthBreakpoints({ "data-compact": 205 }) : null, [showHeader]);
  const searchAddon = !isVnc && shown && (!world || focus) && search ? registry.current.get(session.id)?.search : null;
  const content = (
    <div
      key={session.id}
      data-session-id={session.id}
      onKeyDownCapture={binding ? (event) => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.nativeEvent.isComposing ||
            !(event.target as Element).closest(".xterm")) return;
        const delta = event.key === "+" || event.key === "=" ? 1 : event.key === "-" ? -1 : event.key === "0" ? 0 : null;
        if (delta === null) return;
        event.preventDefault();
        event.stopPropagation();
        world?.setSizing(binding.item, { fontOffset: delta ? clampOffset(fontOffset + delta) : 0 });
      } : undefined}
      className={`terminalContainer${isVnc ? " terminalContainerVnc" : ""}${shown ? "" : " terminalHidden"}`}
      data-searching={searchAddon ? "" : undefined}
      style={style}
    >
      {showHeader && (
        <div
          className="splitPaneHeader"
          ref={headerRef}
          style={session.color ? { "--split-header-color": session.color } as React.CSSProperties : undefined}
        >
          <span className="splitPaneHeaderTitle" title={session.name}>{session.name}</span>
          {isVnc && session.vncConfig ? (
            <span className="splitPaneHeaderPath">{formatVncTargetLabel(session.vncConfig)}</span>
          ) : session.cwd ? (
            <span className="splitPaneHeaderPath">{shortenPathSmart(session.cwd, 40)}</span>
          ) : null}
          <button
            className="splitPaneHeaderClose"
            onClick={() => onCloseSplitPane(session.id)}
            title="Close split"
          >
            ×
          </button>
        </div>
      )}
      {searchAddon && search && (
        <TerminalSearchBar {...search} searchAddon={searchAddon} autoFocus={focus} />
      )}
      {isVnc && session.vncConfig ? (
        <React.Suspense fallback={<div className="empty">Loading VNC viewer…</div>}>
          <LazySessionVnc
            id={session.id}
            config={session.vncConfig}
            active={shown}
            shouldFocus={focus}
            projectWindows={displays}
            onScreens={reportScreens}
            lazyConnect={Boolean(session.vncLazyConnect)}
            takePassword={takeVncPassword}
            onUpdateConfig={onUpdateVncConfig}
            onSaveCredential={onSaveVncCredential}
            onStatusChange={onVncStatusChange}
            onOpenSshTerminal={onOpenSshTerminalFromVnc}
            vncRegistry={vncRegistry}
          />
        </React.Suspense>
      ) : session.restoreError ? (
        <div className="terminalClip terminalRestore" role="status">
          <strong>Couldn’t open {session.name}</strong>
          <span>{session.restoreError}</span>
          {session.manualReconnectAvailable && (
            <button type="button" className="btnSmall" onClick={() => onReconnectSession(session.id)}>
              Retry
            </button>
          )}
        </div>
      ) : (
        <div className="terminalClip">
          <SessionTerminal
            id={session.id}
            terminalMode={terminalMode}
            fontOffset={fontOffset}
            uiTheme={uiTheme}
            active={shown}
            shouldFocus={focus}
            readOnly={Boolean(
              session.exited ||
                session.closing ||
                session.connectionState === "reconnecting" ||
                session.connectionState === "disconnected",
            )}
            persistent={session.persistent}
            onShellStatus={onShellStatus}
            onCommandChange={onCommandChange}
            onResize={onSessionResize}
            onTransportError={onSessionTransportError}
            onUserInput={onUserInput}
            onBell={onTerminalBell}
            onTerminalNotification={onTerminalNotification}
            onCommandFinished={onCommandFinished}
            registry={registry}
            onRegistryChanged={onRegistryChanged}
          />
        </div>
      )}
    </div>
  );
  if (isVnc) return content;
  const offline = session.exited || session.connectionState === "disconnected";
  return (
    <CanvasWindow key={session.id} active={shown} inline={!binding} hidden={!!binding && !shown}
      world={binding} label={session.name} onFocusViewer={() => registry.current.get(session.id)?.term.focus()}
      title={<>
        <Icon name="terminal" size={15} />
        <span className="canvasTerminalName" title={session.name}>{session.name}</span>
        {session.cwd && <span className="canvasTerminalPath" title={session.cwd}>{shortenPathSmart(session.cwd, 44)}</span>}
      </>}
      controls={<>
        {binding && !session.restoreError && (
          <div className="segmentedControl terminalSizing" role="group" aria-label="Terminal resizing">
            {(["scale", "reflow"] as const).map((mode) => {
              const label = mode === "scale" ? "Scale" : "Reflow";
              const hint = mode === "scale" ? "Scale text with the window" : "Keep text size fixed and add rows and columns";
              return (
                <button key={mode} type="button" className={`segmentedBtn${terminalMode === mode ? " segmentedBtnActive" : ""}`}
                  title={`${hint} · Cmd/Ctrl + or − to adjust · Cmd/Ctrl 0 to reset`}
                  aria-label={label} aria-pressed={terminalMode === mode}
                  onClick={() => {
                    world?.setSizing(binding.item, { terminalMode: mode });
                    registry.current.get(session.id)?.term.focus();
                  }}>
                  {label}{terminalMode === mode && fontOffset !== 0 && ` ${fontOffset > 0 ? "+" : ""}${fontOffset}`}
                </button>
              );
            })}
          </div>
        )}
        {(offline || session.connectionState === "reconnecting") && (
          <span className="canvasConnection">{session.restoreError ? "Unavailable" : session.exited ? "Exited" : offline ? "Disconnected" : "Reconnecting…"}</span>
        )}
        {offline && session.manualReconnectAvailable && !session.restoreError && (
          <button className="btnSmall" onClick={() => onReconnectSession(session.id)}>Reconnect</button>
        )}
      </>}>
      {content}
    </CanvasWindow>
  );
});

function arePropsEqual(prev: TerminalPaneProps, next: TerminalPaneProps): boolean {
  return (
    prev.selectionStart === next.selectionStart &&
    prev.canvas === next.canvas &&
    prev.canvasFiles === next.canvasFiles &&
    prev.openBrowserTab === next.openBrowserTab &&
    prev.canvasSelection === next.canvasSelection &&
    prev.onCanvasUpdate === next.onCanvasUpdate &&
    prev.onCanvasScreens === next.onCanvasScreens &&
    prev.onActivateSession === next.onActivateSession &&
    prev.onReconnectSession === next.onReconnectSession &&
    prev.onNewTerminal === next.onNewTerminal &&
    prev.onNewVnc === next.onNewVnc &&
    prev.sessions === next.sessions &&
    prev.activeId === next.activeId &&
    prev.activeProjectId === next.activeProjectId &&
    prev.uiTheme === next.uiTheme &&
    prev.splitPane === next.splitPane &&
    prev.onSplitRatioChange === next.onSplitRatioChange &&
    prev.onCloseSplitPane === next.onCloseSplitPane &&
    prev.onShellStatus === next.onShellStatus &&
    prev.onCommandChange === next.onCommandChange &&
    prev.onSessionResize === next.onSessionResize &&
    prev.onSessionTransportError === next.onSessionTransportError &&
    prev.onUserInput === next.onUserInput &&
    prev.onTerminalBell === next.onTerminalBell &&
    prev.onTerminalNotification === next.onTerminalNotification &&
    prev.onCommandFinished === next.onCommandFinished &&
    prev.registry === next.registry &&
    prev.onRegistryChanged === next.onRegistryChanged &&
    prev.searchOpenSessions === next.searchOpenSessions &&
    prev.onSearchClose === next.onSearchClose &&
    prev.vncRegistry === next.vncRegistry &&
    prev.takeVncPassword === next.takeVncPassword &&
    prev.onUpdateVncConfig === next.onUpdateVncConfig &&
    prev.onSaveVncCredential === next.onSaveVncCredential &&
    prev.onVncStatusChange === next.onVncStatusChange &&
    prev.onOpenSshTerminalFromVnc === next.onOpenSshTerminalFromVnc
  );
}

export const TerminalPane = React.memo(TerminalPaneImpl, arePropsEqual);
