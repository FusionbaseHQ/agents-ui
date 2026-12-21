import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useRememberPassword } from "./RememberPassword";
import { openBridge, type VncAuthRequiredEvent, type VncCertVerifyEvent } from "./bridge";
import RFB from "@novnc/novnc/core/rfb.js";
import { Icon } from "../components/Icon";
import { Menu } from "../ui";
import { CanvasWindow } from "../canvas/CanvasWindow";
import type { DisplayWindows } from "../canvas/useProjectCanvas";
import type { Size } from "../canvas/windowGeometry";
import { displaysFor, observeScreenLayout, sameLayout, type ScreenLayout, type SplitMode } from "./displayLayout";
import { observeFramebuffer } from "./commits";
import { bindDisplayViews } from "./displayViews";
import {
  applyDisplaySettings,
  bindRemoteKeyboard,
  canReceiveClipboard,
  filterStationaryMoves,
  qualityPreset,
  qualityPresets,
  remoteDesktopControls,
} from "./remoteDesktop";
import {
  formatVncTargetLabel,
  type VncLogin,
  type VncPasswordMode,
  type VncRegistry,
  type VncRuntimeStatus,
  type VncScaleMode,
  type VncSessionConfig,
} from "./vncTypes";

export type SessionVncProps = {
  id: string;
  config: VncSessionConfig;
  active: boolean;
  shouldFocus: boolean;
  projectWindows?: DisplayWindows;
  onScreens: (sessionId: string, screens: Size[] | null, split: SplitMode) => void;
  lazyConnect?: boolean;
  takePassword?: (target: VncSessionConfig) => VncLogin | null;
  onUpdateConfig: (id: string, patch: Partial<VncSessionConfig>) => void;
  onSaveCredential: (id: string, username: string | null, password: string, mode: VncPasswordMode) => void;
  onStatusChange: (id: string, status: VncRuntimeStatus, previous: VncRuntimeStatus["state"]) => void;
  onOpenSshTerminal?: (sshTarget: string) => void;
  vncRegistry: React.MutableRefObject<VncRegistry>;
};

function SessionVnc({
  id,
  config,
  active,
  shouldFocus,
  projectWindows,
  onScreens,
  lazyConnect = false,
  takePassword,
  onUpdateConfig,
  onSaveCredential,
  onStatusChange,
  onOpenSshTerminal,
  vncRegistry,
}: SessionVncProps) {
  const disposeRef = useRef<(() => void) | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  // One stable noVNC target for the entire session. A single screen can use
  // the native viewer directly, with no additional canvas or frame copy.
  const [host] = useState(() => {
    const node = document.createElement("div");
    node.className = "vncCanvasHost";
    return node;
  });
  const mountHost = useCallback((slot: HTMLDivElement | null) => {
    if (slot) slot.appendChild(host);
  }, [host]);
  const rfbRef = useRef<RFB | null>(null);
  const bridgeRef = useRef<string>();
  const socketRef = useRef<WebSocket | null>(null);
  const configRef = useRef(config);
  configRef.current = config;
  const activeRef = useRef(active);
  activeRef.current = active;
  const takePasswordRef = useRef(takePassword);
  takePasswordRef.current = takePassword;
  const submittedLogin = useRef<(VncLogin & { bridgeId: string | null; user: string | null }) | null>(null);
  const trustRetry = useRef<VncLogin | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const [status, setStatus] = useState<VncRuntimeStatus>({
    state: lazyConnect && !active ? "idle" : "connecting",
    desktopName: null,
    width: null,
    height: null,
    securityLabel: null,
    tlsActive: Boolean(config.tls),
    error: null,
  });
  const statusRef = useRef(status);

  const [sshAuthFailed, setSshAuthFailed] = useState(false);
  const [authPrompt, setAuthPrompt] = useState<VncAuthRequiredEvent | null>(null);
  const [authUsername, setAuthUsername] = useState(config.username ?? "");
  const [authPassword, setAuthPassword] = useState("");
  const { rememberWith, control: passwordControl, reset: resetRemember } = useRememberPassword();
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [certPrompt, setCertPrompt] = useState<VncCertVerifyEvent | null>(null);
  const [keyboardCaptured, setKeyboardCaptured] = useState(false);
  const [menu, setMenu] = useState<{ kind: "keys" | "options" | "displays"; index: number; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [connectSeq, setConnectSeq] = useState(0);
  const hasActivatedRef = useRef(!lazyConnect || active);

  const scaleMode: VncScaleMode = config.scaleMode ?? "fit";
  const viewOnly = Boolean(config.viewOnly);
  const preset = qualityPreset(config);

  const [layout, setLayout] = useState<ScreenLayout | null>(null);
  const [localSplit, setLocalSplit] = useState<SplitMode>("auto");
  const split = projectWindows?.split ?? localSplit;
  const [tiled, setTiled] = useState(false);
  const [layoutVersion, setLayoutVersion] = useState(0);
  const [hidden, setHidden] = useState<number[]>([]);
  const [scales, setScales] = useState<Record<number, "fit" | "actual">>({});
  const pendingCount = status.width ? 1 : projectWindows?.windows.length || 1;
  const screens = useMemo(() => status.width && status.height
    ? displaysFor({ width: status.width, height: status.height }, layout, split)
    : Array.from({ length: pendingCount }, () => ({ x: 0, y: 0, width: 0, height: 0 })),
  [status.width, status.height, layout, split, pendingCount]);
  const multiple = screens.length > 1;
  // Even a single screen uses framebuffer coordinates on a transformed stage.
  // Native noVNC mouse handling assumes its ancestors have unit CSS scale.
  const projected = multiple || Boolean(projectWindows);
  useLayoutEffect(() => {
    if (!screens[0].width) return;
    onScreens(id, screens, split);
    return () => onScreens(id, null, split);
  }, [id, screens, split, onScreens]);

  const inProject = !!projectWindows;
  const visibility = screens.map((_, i) => {
    const win = projectWindows?.windows[i];
    const show = projectWindows ? win?.shown : !hidden.includes(i);
    return show ? "1" : "0";
  }).join("");
  // Do not rebind input or redraw full framebuffers on focus, drag or camera changes.
  const visible = useMemo(() => {
    const indices = screens.map((_, i) => i).filter((i) => visibility[i] === "1");
    return indices.length || inProject ? indices : [0];
  }, [screens, visibility, inProject]);
  const placements = useMemo(() => screens.map((screen, i) => !multiple || inProject ? undefined : {
    index: visible.indexOf(i),
    count: visible.length,
    aspect: screen.width / screen.height,
    gridAspect: screens[0].width / screens[0].height,
    tiled,
  }), [multiple, inProject, screens, visible, tiled]);
  const focusViewer = useCallback(() => rfbRef.current?.focus({ preventScroll: true }), []);

  const publishStatus = useCallback((patch: Partial<VncRuntimeStatus>) => {
    const next = { ...statusRef.current, ...patch };
    if (next.state === "disconnected") {
      next.width = next.height = null;
      next.securityLabel = null;
      next.tlsActive = false;
    }
    const previous = statusRef.current.state;
    statusRef.current = next;
    setStatus(next);
    onStatusChangeRef.current(id, next, previous);
  }, [id]);

  const triggerReconnect = useCallback(() => {
    trustRetry.current = null;
    hasActivatedRef.current = true;
    setAuthPrompt(null);
    setCertPrompt(null);
    setSshAuthFailed(false);
    setConnectSeq((n) => n + 1);
  }, []);

  const triggerDisconnect = useCallback(() => {
    trustRetry.current = null;
    disposeRef.current?.();
    setMenu(null);
    setAuthPassword("");
    setAuthPrompt(null);
    setCertPrompt(null);
    setKeyboardCaptured(false);
    publishStatus({ state: "disconnected", error: null });
  }, [publishStatus]);

  // Trigger lazy connection the first time a restored background VNC tab becomes visible.
  useEffect(() => {
    if (active && !hasActivatedRef.current) {
      hasActivatedRef.current = true;
      setConnectSeq((n) => n + 1);
    }
  }, [active]);

  const releaseKeyboard = useCallback(() => {
    setKeyboardCaptured(false);
    rfbRef.current?.blur();
  }, []);

  // A background canvas window can still be visible and connected.
  useEffect(() => {
    if (!active || !shouldFocus || viewOnly || status.state !== "connected") releaseKeyboard();
    if (!active) closeMenu();
  }, [active, shouldFocus, viewOnly, status.state, closeMenu, releaseKeyboard]);

  useEffect(() => {
    if (!keyboardCaptured) return;
    const onBlur = () => setKeyboardCaptured(false);
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [keyboardCaptured]);

  useLayoutEffect(() => {
    if (!rfbRef.current) return;
    // A SetDesktopSize request from any one tile would change the entire Mac.
    const resizeUnsafe = !active || status.state !== "connected" || (layout?.screens.length ?? 0) > 1;
    const mode = projected ? "actual" : resizeUnsafe && scaleMode === "remote-resize" ? "fit" : scaleMode;
    applyDisplaySettings(rfbRef.current, { ...config, scaleMode: mode });
  }, [active, config, layout, projected, scaleMode, status.state]);

  useLayoutEffect(() => {
    const master = host.querySelector("canvas");
    const workspace = workspaceRef.current;
    const rfb = rfbRef.current;
    const socket = socketRef.current;
    if (!master || !rfb) return;
    if (!projected || !active || !workspace || !socket || !screens[0].width || !visible.length) {
      return observeFramebuffer(master, rfb);
    }
    const views = visible.map((i) => ({
      canvas: workspace.querySelector<HTMLCanvasElement>(`canvas[data-vnc-display="${i}"]`)!,
      screen: screens[i],
    }));
    return bindDisplayViews(master, views, rfb, socket, bridgeRef.current);
  }, [active, host, projected, screens, visible, layoutVersion, viewOnly]);

  // Let Option/Alt + wheel pan the local scroll container at native size.
  // Normal wheel events still reach the remote desktop.
  useEffect(() => {
    if (projected || scaleMode !== "actual") return;
    const pan = (event: WheelEvent) => {
      if (event.altKey) event.stopPropagation();
    };
    host.addEventListener("wheel", pan, { capture: true, passive: true });
    return () => host.removeEventListener("wheel", pan, true);
  }, [host, projected, scaleMode]);

  // Focus canvas when tab becomes primary and connected.
  useEffect(() => {
    if (active && shouldFocus && !viewOnly && status.state === "connected" && !authPrompt && !certPrompt) {
      rfbRef.current?.focus({ preventScroll: true });
    }
  }, [active, shouldFocus, viewOnly, status.state, authPrompt, certPrompt, multiple, layoutVersion]);

  // Observe only backing-store dimensions. Painting, panning and scaling the
  // canvas don't change these attributes and never trigger a React update.
  useEffect(() => {
    const canvas = host.querySelector("canvas");
    const rfb = rfbRef.current;
    if (!canvas || !rfb || status.state !== "connected") return;
    const removeKeyboard = bindRemoteKeyboard(canvas, rfb, releaseKeyboard);
    const update = () => {
      const current = statusRef.current;
      if (current.state !== "connected" || !canvas.width || !canvas.height) return;
      if (current.width !== canvas.width || current.height !== canvas.height) {
        setLayout((prev) => prev?.width === canvas.width && prev.height === canvas.height ? prev : null);
        publishStatus({ width: canvas.width, height: canvas.height });
      }
    };
    const removeFilter = filterStationaryMoves(canvas);
    const observer = new MutationObserver(update);
    observer.observe(canvas, { attributeFilter: ["width", "height"] });
    update();
    return () => {
      observer.disconnect();
      removeFilter();
      removeKeyboard();
    };
  }, [host, status.state, publishStatus, releaseKeyboard]);

  // Each attempt owns its listeners, bridge and RFB instance. Display settings
  // and window geometry can change independently of this lifetime.
  useEffect(() => {
    if (!hasActivatedRef.current) return;
    const cfg = configRef.current;
    const retry = statusRef.current.state === "disconnected" || statusRef.current.state === "connected";
    setAuthPrompt(null);
    setCertPrompt(null);
    setAuthPassword("");
    setSshAuthFailed(false);
    setMenu(null);
    publishStatus({
      state: retry ? "reconnecting" : "connecting",
      desktopName: null, width: null, height: null, securityLabel: null, tlsActive: false, error: null,
    });

    setLayout(null);
    let unobserve: (() => void) | undefined;
    let awaitingTrust = false;
    function disconnectViewer() {
      submittedLogin.current = null;
      unobserve?.();
      unobserve = undefined;
      const rfb = rfbRef.current;
      rfbRef.current = null;
      if (rfb) rfb.disconnect();
      else socketRef.current?.close();
      socketRef.current = null;
    }

    function closed(reason: string | null, sshFailed = false) {
      disconnectViewer();
      setAuthPrompt(null);
      setAuthPassword("");
      setAuthSubmitting(false);
      setSshAuthFailed(sshFailed);
      setMenu(null);
      publishStatus({ state: "disconnected", error: reason ?? statusRef.current.error });
    }

    const dispose = openBridge(cfg, {
      nativeCanvas: Boolean(projectWindows) && /Macintosh|Mac OS X/.test(navigator.userAgent),
      password() {
        const login = trustRetry.current ?? takePasswordRef.current?.(cfg);
        trustRetry.current = null;
        submittedLogin.current = login ? { ...login, user: cfg.username ?? null, bridgeId: null } : null;
        return login?.password ?? null;
      },
      ready(event) {
        if (rfbRef.current) return;
        // The bridge only becomes ready after the remote login succeeds.
        // Never replace a remembered login with a rejected password.
        const submitted = submittedLogin.current;
        submittedLogin.current = null;
        if (submitted?.rememberWith && (submitted.bridgeId === null || submitted.bridgeId === event.bridgeId)) {
          onSaveCredential(id, submitted.user, submitted.password, submitted.rememberWith);
        }
        setAuthPrompt(null);
        setAuthSubmitting(false);
        try {
          const socket = new WebSocket(event.wsUrl, ["binary"]);
          bridgeRef.current = event.bridgeId;
          socketRef.current = socket;
          const rfb = new RFB(host, socket, { shared: configRef.current.shared ?? true });
          rfbRef.current = rfb;
          rfb.background = "transparent";
          unobserve = observeScreenLayout(rfb, (next) => {
            setLayout((prev) => sameLayout(prev, next) ? prev : next);
          });
          const initial = configRef.current;
          applyDisplaySettings(rfb, initial.scaleMode === "remote-resize" ? { ...initial, scaleMode: "fit" } : initial);

          rfb.addEventListener("connect", () => {
            if (rfbRef.current !== rfb) return;
            const canvas = host.querySelector("canvas");
            publishStatus({
              state: "connected",
              securityLabel: event.securityLabel,
              tlsActive: event.tlsActive,
              width: canvas?.width || null,
              height: canvas?.height || null,
              error: null,
            });
          });
          rfb.addEventListener("disconnect", (ev: Event) => {
            if (rfbRef.current !== rfb) return;
            rfbRef.current = null;
            const detail = (ev as CustomEvent<{ clean?: boolean }>).detail;
            closed(detail?.clean ? null : "VNC connection closed unexpectedly.");
          });
          rfb.addEventListener("desktopname", (ev: Event) => {
            if (rfbRef.current !== rfb) return;
            publishStatus({ desktopName: (ev as CustomEvent<{ name?: string }>).detail?.name ?? null });
          });
          rfb.addEventListener("clipboard", (ev: Event) => {
            if (rfbRef.current !== rfb || !activeRef.current || !canReceiveClipboard(host, rfb)) return;
            const text = (ev as CustomEvent<{ text?: string }>).detail?.text;
            if (text && navigator.clipboard?.writeText) void navigator.clipboard.writeText(text).catch(() => {});
          });
        } catch (err) {
          dispose();
          closed(err instanceof Error ? err.message : String(err));
        }
      },
      authenticate(event) {
        setAuthUsername(configRef.current.username ?? "");
        setAuthPassword("");
        submittedLogin.current = null;
        resetRemember();
        setAuthSubmitting(false);
        setAuthPrompt(event);
      },
      verify(event) {
        awaitingTrust = true;
        setCertPrompt(event);
        publishStatus({ state: "disconnected", error: null });
      },
      closed,
      resumed() {
        if (!awaitingTrust && activeRef.current && statusRef.current.state === "disconnected") {
          setConnectSeq((n) => n + 1);
        }
      },
    });

    const stop = () => {
      dispose();
      disconnectViewer();
      disposeRef.current = null;
    };
    disposeRef.current = stop;
    return stop;
  }, [connectSeq, host, publishStatus]);

  useEffect(() => {
    const registry = vncRegistry.current;
    const entry = {
      reconnect: triggerReconnect,
      disconnect: triggerDisconnect,
      getStatus: () => statusRef.current,
      ...remoteDesktopControls(
        () => host.querySelector("canvas") ?? null,
        () => {
          const rfb = rfbRef.current;
          const socket = socketRef.current;
          if (!rfb || rfb.viewOnly || socket?.readyState !== WebSocket.OPEN || statusRef.current.state !== "connected") {
            return null;
          }
          return { rfb, socket };
        },
      ),
    };
    registry.set(id, entry);
    return () => {
      if (registry.get(id) === entry) registry.delete(id);
    };
  }, [host, id, triggerDisconnect, triggerReconnect, vncRegistry]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const attempt = disposeRef.current;
    if (!authPrompt || !attempt || authSubmitting) return;
    const bid = authPrompt.bridgeId;
    setAuthSubmitting(true);
    try {
      const user = authPrompt.authKind === "user-password" ? authUsername.trim() : null;
      if (rememberWith && authPassword) {
        submittedLogin.current = { bridgeId: bid, user, password: authPassword, rememberWith };
      } else if (user !== null && user !== (config.username ?? "")) {
        onUpdateConfig(id, { username: user || null, credentialId: null });
      }
      if (attempt !== disposeRef.current) return;
      await invoke("vnc_submit_credentials", {
        bridgeId: bid,
        username: user,
        password: authPassword,
      });
      if (attempt === disposeRef.current) setAuthPassword("");
    } catch (err) {
      if (attempt !== disposeRef.current) return;
      attempt();
      setAuthPassword("");
      setAuthSubmitting(false);
      publishStatus({
        state: "disconnected",
        error: err instanceof Error ? err.message : String(err),
      });
      setAuthPrompt(null);
    }
  };

  const handleCancelAuth = () => {
    disposeRef.current?.();
    setAuthPrompt(null);
    setAuthPassword("");
    publishStatus({ state: "disconnected", error: "Authentication cancelled." });
  };

  const handleTrustCertificate = () => {
    if (!certPrompt) return;
    const fp = certPrompt.fingerprintSha256;
    // The certificate prompt ends the first bridge before authentication.
    // Carry the login over only for this explicit trust-and-retry action.
    trustRetry.current = submittedLogin.current;
    setCertPrompt(null);
    configRef.current = { ...configRef.current, trustedCertFingerprint: fp };
    onUpdateConfig(id, { trustedCertFingerprint: fp });
    setConnectSeq((n) => n + 1);
  };

  useEffect(() => {
    if (!clipboardNotice) return;
    const timer = window.setTimeout(() => setClipboardNotice(null), 1800);
    return () => window.clearTimeout(timer);
  }, [clipboardNotice]);

  const handlePasteLocalClipboard = async () => {
    const rfb = rfbRef.current;
    if (!rfb || rfb.viewOnly || status.state !== "connected") return;
    try {
      const text = await navigator.clipboard.readText();
      if (text && rfb === rfbRef.current && !rfb.viewOnly) {
        rfb.clipboardPasteFrom(text);
        setClipboardNotice("Clipboard sent");
      }
    } catch {
      setClipboardNotice("Clipboard read blocked");
    }
    focusViewer();
  };

  const handleScreenshot = async () => {
    const canvas = host.querySelector("canvas");
    if (!canvas?.width || !canvas.height) return;
    // Keep PNG encoding off the interactive path and avoid a base64 round trip.
    const png = new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png");
    });
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
        setClipboardNotice("Screenshot copied");
      } else {
        const url = URL.createObjectURL(await png);
        const a = document.createElement("a");
        a.href = url;
        a.download = `vnc-${config.host}-${Date.now()}.png`;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch {
      setClipboardNotice("Could not copy screenshot");
    }
    focusViewer();
  };

  const sendSpecialCombo = (keys: string[]) => {
    const entry = vncRegistry.current.get(id);
    if (!entry) return;
    if (keys.length === 1) {
      entry.sendKey(keys[0], "press");
    } else {
      const mainKey = keys[keys.length - 1];
      const mods = keys.slice(0, -1);
      entry.sendKey(mainKey, "press", mods);
    }
    rfbRef.current?.focus({ preventScroll: true });
  };

  const isConnected = status.state === "connected";
  const connecting = status.state === "connecting" || status.state === "reconnecting";
  const targetLabel = formatVncTargetLabel(config);
  const displayHost = config.sshTarget && ["localhost", "127.0.0.1", "::1"].includes(config.host)
    ? status.desktopName || config.sshTarget
    : config.host;
  const stateLabel = {
    connecting: "Connecting",
    reconnecting: "Reconnecting",
    connected: "Connected",
    idle: "Standby",
    disconnected: "Disconnected",
  }[status.state];
  const arrange = (tile: boolean) => {
    if (projectWindows) return projectWindows.arrange(!tile);
    if (!tile) setHidden([]);
    setTiled(tile);
    setLayoutVersion((v) => v + 1);
    focusViewer();
  };
  const toggleDisplay = (index: number) => {
    if (projectWindows) return projectWindows.toggle(index);
    if (visible.includes(index) && visible.length === 1) return;
    setHidden(visible.includes(index) ? [...hidden, index] : hidden.filter((i) => i !== index));
    focusViewer();
  };
  const update = (patch: Partial<VncSessionConfig>) => {
    onUpdateConfig(id, patch);
    if (isConnected) focusViewer();
  };
  const menuButton = (index: number, kind: "keys" | "options" | "displays", label: string) => {
    const open = menu?.kind === kind && menu.index === index;
    const captured = kind === "keys" && keyboardCaptured;
    return (
      <button
        type="button"
        className={`iconBtn${open || captured ? " iconBtnActive" : ""}`}
        aria-label={label}
        title={kind === "displays" ? `Split displays · ${split === "auto" ? "Auto" : split}`
          : captured ? "Keyboard captured · Release with ⌃⌥Esc" : label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={kind === "keys" && (!isConnected || viewOnly)}
        onPointerDown={(e) => { if (open) e.preventDefault(); }}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu(open ? null : { kind, index, x: r.right - 220, y: r.bottom + 5 });
        }}
      >
        <Icon name={kind === "keys" ? "keyboard" : kind === "displays" ? "layers" : "more"} size={16} />
        {kind === "displays" && multiple && <span className="vncScreenCount">{screens.length}</span>}
        {captured && <span className="vncCaptureLabel">⌃⌥Esc</span>}
      </button>
    );
  };

  const connectionOverlay = !isConnected && (
    <>
      {connecting && !authPrompt && !certPrompt && (
        <div className="vncOverlay" role="status">
          <div className="vncOverlayCard">
            <div className="vncOverlayIcon">
              <Icon name="monitor" size={22} />
            </div>
            <div className="vncOverlayTitle">{stateLabel} to {targetLabel}…</div>
            <div className="vncOverlayHint">
              {config.sshTarget
                ? `Opening SSH tunnel via ${config.sshTarget}…`
                : config.tls
                  ? "Establishing a TLS connection…"
                  : "Waiting for the remote desktop…"}
            </div>
            <div className="vncOverlayActions">
              <button type="button" className="btn" onClick={triggerDisconnect}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {authPrompt && (
        <div className="vncOverlay" role="dialog" aria-label="VNC Authentication">
          <form className="vncOverlayCard vncAuthForm" onSubmit={(e) => void handleAuthSubmit(e)}>
            <div className="vncOverlayTitle">Authentication Required</div>
            <div className="vncOverlayHint">
              {authPrompt.securityLabel} · {targetLabel}
            </div>
            {authPrompt.authKind === "user-password" && (
              <label className="formRow">
                <span className="label">Username</span>
                <input
                  className="input"
                  value={authUsername}
                  onChange={(e) => setAuthUsername(e.target.value)}
                  placeholder="macOS / remote username"
                  autoComplete="username"
                  autoFocus={!authUsername}
                />
              </label>
            )}
            <label className="formRow">
              <span className="label">Password</span>
              <input
                className="input"
                type="password"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                placeholder="Enter VNC password"
                autoComplete="current-password"
                autoFocus={authPrompt.authKind === "password" || Boolean(authUsername)}
              />
            </label>
            {passwordControl}
            <div className="vncOverlayActions">
              <button type="button" className="btn" onClick={handleCancelAuth} disabled={authSubmitting}>
                Cancel
              </button>
              <button type="submit" className="btn btnPrimary" disabled={authSubmitting || !authPassword}>
                {authSubmitting ? "Authenticating…" : "Sign in"}
              </button>
            </div>
          </form>
        </div>
      )}

      {certPrompt && (
        <div className="vncOverlay" role="dialog" aria-label="Verify TLS Certificate">
          <div className="vncOverlayCard">
            <div className="vncOverlayTitle">Verify Remote TLS Certificate</div>
            <div className="vncOverlayHint">
              The TLS certificate for <strong>{certPrompt.host}:{certPrompt.port}</strong> could not be
              verified against public root CAs ({certPrompt.reason}). Confirm the SHA-256 fingerprint before trusting this server.
            </div>
            <pre className="vncFingerprintBox">{certPrompt.fingerprintSha256}</pre>
            <div className="vncOverlayActions">
              <button type="button" className="btn" onClick={triggerDisconnect}>
                Cancel
              </button>
              <button type="button" className="btn btnPrimary" onClick={handleTrustCertificate}>
                Trust &amp; Connect
              </button>
            </div>
          </div>
        </div>
      )}

      {(status.state === "disconnected" || status.state === "idle") && !authPrompt && !certPrompt && (
        <div className="vncOverlay">
          <div className="vncOverlayCard">
            <div className="vncOverlayIcon">
              <Icon name="monitor" size={22} />
            </div>
            <div className="vncOverlayTitle">
              {status.state === "idle" ? "Remote Desktop Ready" : "Disconnected"}
            </div>
            <div className="vncOverlayHint">
              {status.error || targetLabel}
            </div>
            <div className="vncOverlayActions">
              {sshAuthFailed && config.sshTarget && onOpenSshTerminal ? (
                <button
                  type="button"
                  className="btn"
                  onClick={() => onOpenSshTerminal(config.sshTarget!)}
                >
                  Open SSH Terminal to Authenticate
                </button>
              ) : null}
              <button type="button" className="btn btnPrimary" onClick={triggerReconnect}>
                <Icon name="refresh" size={13} /> {status.state === "idle" ? "Connect" : "Reconnect"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  return (
    <div
      className={`vncRoot${keyboardCaptured ? " vncCaptured" : ""}`}
      data-vnc-session-id={id}
      data-vnc-captured={keyboardCaptured}
    >
      <div
        className="vncWorkspace"
        ref={workspaceRef}
        onPointerDownCapture={(e) => {
          if (!menu || !(e.target instanceof Element)) return;
          if (e.target.closest("[data-window-handle]")) closeMenu();
          if (e.target.closest(".vncStage")) {
            e.preventDefault();
            e.stopPropagation();
            closeMenu();
            focusViewer();
          }
        }}
      >
        {projected && <div ref={mountHost} className="vncOffscreen" />}
        {screens.map((screen, i) => {
          const win = projectWindows?.windows[i];
          const shown = visible.includes(i) && (!projectWindows || !!win && active);
          const currentScale = multiple ? scales[i] ?? (scaleMode === "actual" ? "actual" : "fit") : scaleMode;
          return (
            <CanvasWindow
              key={`${layoutVersion}-${i}`}
              active={active}
              world={win}
              placement={placements[i]}
              aspect={win && screen.height ? screen.width / screen.height : undefined}
              hidden={!shown}
              label={multiple ? `${displayHost} — Display ${i + 1}` : targetLabel}
              onFocusViewer={focusViewer}
              title={
                <>
                  <span className={`vncStatusPill vncStatus-${status.state}`} role="status" aria-label={stateLabel} title={stateLabel}>
                    <span className="vncStatusDot" aria-hidden="true" />
                    <span className="vncStatusText">{stateLabel}</span>
                  </span>
                  <span className="vncTargetLabel" title={targetLabel}>
                    {multiple ? displayHost : status.desktopName || targetLabel}
                  </span>
                  {multiple && <span className="vncDisplayName"><span>Display </span>{i + 1}</span>}
                  {screen.width && screen.height ? (
                    <span className="vncResolution">{screen.width}×{screen.height}</span>
                  ) : null}
                  {isConnected && status.tlsActive && (
                    <span className="vncMetaChip" title={status.securityLabel ?? "TLS encrypted"}>TLS</span>
                  )}
                  {config.sshTarget && (
                    <span className="vncMetaChip" title={`SSH tunnel via ${config.sshTarget}`}>SSH</span>
                  )}
                  {status.securityLabel?.includes("Apple") && (
                    <span className="vncMetaChip" title="Apple Screen Sharing">ARD</span>
                  )}
                </>
              }
              controls={
                <>
                  <div className="segmentedControl vncScale" role="group" aria-label="VNC scaling mode">
                    {(["fit", "actual"] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        className={`segmentedBtn segmentedBtnVnc${currentScale === mode ? " segmentedBtnActive" : ""}`}
                        aria-pressed={currentScale === mode}
                        aria-label={mode === "fit" ? "Fit to window" : "1:1 scale"}
                        title={mode === "fit" ? "Fit to window" : "1:1 scale · Option/Alt + scroll to pan"}
                        onClick={() => {
                          if (!multiple) return update({ scaleMode: mode });
                          setScales((prev) => ({ ...prev, [i]: mode }));
                          focusViewer();
                        }}
                      >
                        {mode === "fit" ? "Fit" : "1:1"}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={`iconBtn vncViewOnly${viewOnly ? " iconBtnActive" : ""}`}
                    aria-label="View only"
                    aria-pressed={viewOnly}
                    title={viewOnly ? "View only · Click to allow input" : "Switch to view only"}
                    onClick={() => update({ viewOnly: !viewOnly })}
                  >
                    <Icon name="eye" size={15} />
                  </button>
                  {menuButton(i, "keys", "Keyboard and clipboard")}
                  {isConnected && menuButton(i, "displays", "Split displays")}
                  {menuButton(i, "options", "VNC options")}
                  {multiple && !projectWindows && (
                    <button
                      type="button" className="iconBtn" title={`Hide Display ${i + 1}`}
                      aria-label={`Hide Display ${i + 1}`} disabled={visible.length === 1}
                      onClick={() => toggleDisplay(i)}
                    >
                      <Icon name="minimize" size={15} />
                    </button>
                  )}
                </>
              }
            >
              <div className="vncStage">
                {!projected ? <div ref={mountHost} /> : shown && screen.width > 0 && (
                  <div className="vncDisplayViewport">
                    <canvas
                      data-vnc-display={i}
                      data-source-x={screen.x}
                      data-source-y={screen.y}
                      data-scale={currentScale}
                      width={screen.width}
                      height={screen.height}
                      aria-label={`${displayHost} — Display ${i + 1}`}
                      tabIndex={0}
                      style={currentScale === "actual" ? undefined : {
                        width: `min(100cqw, ${100 * screen.width / screen.height}cqh)`,
                        height: `min(100cqh, ${100 * screen.height / screen.width}cqw)`,
                      }}
                    />
                  </div>
                )}
                {clipboardNotice && <span className="vncNotice" role="status">{clipboardNotice}</span>}

                {(!authPrompt && !certPrompt || i === visible[0]) && connectionOverlay}
              </div>
            </CanvasWindow>
          );
        })}
      </div>

      {menu?.kind === "displays" && (
        <Menu
          label="Split displays"
          anchor={menu}
          minWidth={220}
          onClose={closeMenu}
          items={[
            { type: "label", label: "Split displays" },
            ...(["auto", 1, 2, 3] as const).map((count) => ({
              label: count === "auto" ? "Auto" : count === 1 ? "1 display" : `${count} displays`,
              active: split === count,
              hint: split === count ? "✓" : undefined,
              onSelect: () => {
                if (split === count) return;
                if (projectWindows) projectWindows.setSplit(count);
                else {
                  setLocalSplit(count);
                  arrange(false);
                }
                setScales({});
              },
            })),
            { type: "separator" },
            { label: projectWindows ? "Tile visible windows" : "Tile displays", disabled: visible.length < 2, onSelect: () => arrange(true) },
            { label: projectWindows ? "Reset canvas layout" : "Reset layout", onSelect: () => arrange(false) },
            ...(multiple ? screens.map((_, index) => ({
              label: `${visible.includes(index) ? "Hide" : "Show"} Display ${index + 1}`,
              disabled: !projectWindows && visible.includes(index) && visible.length === 1,
              onSelect: () => toggleDisplay(index),
            })) : []),
          ]}
        />
      )}
      {menu?.kind === "keys" && (
        <Menu
          label="Keyboard and clipboard"
          anchor={menu}
          minWidth={220}
          onClose={closeMenu}
          items={[
            {
              label: keyboardCaptured ? "Release keyboard" : "Capture keyboard",
              active: keyboardCaptured,
              hint: keyboardCaptured ? "⌃⌥Esc" : undefined,
              onSelect: () => {
                if (keyboardCaptured) return releaseKeyboard();
                setKeyboardCaptured(true);
                focusViewer();
              },
            },
            { label: "Send clipboard text", onSelect: () => void handlePasteLocalClipboard() },
            { type: "separator" },
            { type: "label", label: "Send keys" },
            {
              label: "Ctrl+Alt+Del",
              onSelect: () => {
                vncRegistry.current.get(id)?.sendCtrlAltDel();
                focusViewer();
              },
            },
            { label: "Ctrl+Shift+Esc", onSelect: () => sendSpecialCombo(["Control", "Shift", "Escape"]) },
            { label: "Super / Cmd / Win", onSelect: () => sendSpecialCombo(["Super"]) },
            { label: "Cmd+Space (Spotlight)", onSelect: () => sendSpecialCombo(["Meta", "Space"]) },
            { label: "Alt+Tab", onSelect: () => sendSpecialCombo(["Alt", "Tab"]) },
            { label: "Escape", onSelect: () => sendSpecialCombo(["Escape"]) },
            { label: "Print Screen", onSelect: () => sendSpecialCombo(["PrintScreen"]) },
          ]}
        />
      )}
      {menu?.kind === "options" && (
        <Menu
          label="VNC options"
          anchor={menu}
          minWidth={220}
          onClose={closeMenu}
          items={[
            { type: "label", label: "Image quality" },
            ...(["fast", "balanced", "crisp"] as const).map((key) => ({
              label: { fast: "Fast", balanced: "Balanced", crisp: "Crisp" }[key],
              active: preset === key,
              hint: preset === key ? "✓" : undefined,
              onSelect: () => update(qualityPresets[key]),
            })),
            { type: "separator" },
            {
              label: "Resize remote desktop",
              disabled: projected || (layout?.screens.length ?? 0) > 1,
              active: !projected && scaleMode === "remote-resize",
              hint: !projected && scaleMode === "remote-resize" ? "✓" : undefined,
              onSelect: () => update({ scaleMode: scaleMode === "remote-resize" ? "fit" : "remote-resize" }),
            },
            {
              label: "View only",
              active: viewOnly,
              hint: viewOnly ? "✓" : undefined,
              onSelect: () => update({ viewOnly: !viewOnly }),
            },
            { label: "Copy screenshot", disabled: !isConnected, onSelect: () => void handleScreenshot() },
            { type: "separator" },
            isConnected || connecting
              ? { label: isConnected ? "Disconnect" : "Cancel connection", danger: true, onSelect: triggerDisconnect }
              : { label: status.state === "idle" ? "Connect" : "Reconnect", onSelect: triggerReconnect },
          ]}
        />
      )}
    </div>
  );
}

export default React.memo(SessionVnc);
