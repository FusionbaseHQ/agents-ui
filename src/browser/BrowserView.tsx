import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Icon } from "../components/Icon";
import { observeWorkspaceLayers, visibleWorkspaceRect } from "../utils/workspaceGeometry";
import {
  enqueueBrowserNativeOperation,
  isBrowserNativeViewClosing,
  invokeBrowserNativeCommand,
} from "./nativeViewLifecycle";

type BrowserNavEvent = { label: string; url: string; loading: boolean };

const NATIVE_VIEW_RETRY_DELAYS_MS = [50, 150, 400, 1_000] as const;
const CLEANUP_HIDE_FAST_ATTEMPTS = 12;
const ORPHAN_HIDE_RETRY_MS = 5_000;
let browserViewOwnerSequence = 0;
const browserViewOwners = new Map<string, number>();

function retryDelay(attempt: number): number {
  return NATIVE_VIEW_RETRY_DELAYS_MS[
    Math.min(attempt, NATIVE_VIEW_RETRY_DELAYS_MS.length - 1)
  ];
}

// A browser tab. The actual page is a native child WKWebView (managed in Rust);
// this component is the chrome (URL bar + nav) plus a viewport placeholder whose
// on-screen rect the native webview is kept aligned to. Geometry sync is event-
// driven (ResizeObserver, window resize/scroll, prop/visibility changes, and
// wake notifications) and coalesced via a single rAF so an idle tab burns zero
// CPU/compositor frames.
export default function BrowserView({
  label,
  initialUrl,
  suppressed,
  onUrlChange,
}: {
  label: string;
  initialUrl: string;
  suppressed: boolean;
  onUrlChange: (url: string) => void;
}) {
  const viewRef = React.useRef<HTMLDivElement | null>(null);
  const viewportRef = React.useRef<HTMLDivElement | null>(null);
  const [urlInput, setUrlInput] = React.useState(initialUrl);
  const [loading, setLoading] = React.useState(false);
  const [browserError, setBrowserError] = React.useState<string | null>(null);
  const suppressedRef = React.useRef(suppressed);
  const initialUrlRef = React.useRef(initialUrl);
  const triggerSyncRef = React.useRef<(() => void) | null>(null);
  React.useLayoutEffect(() => {
    suppressedRef.current = suppressed;
    initialUrlRef.current = initialUrl;
    triggerSyncRef.current?.();
  }, [initialUrl, suppressed]);
  const editingRef = React.useRef(false);
  const onUrlChangeRef = React.useRef(onUrlChange);
  onUrlChangeRef.current = onUrlChange;

  React.useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let raf = 0;
    let retryTimer = 0;
    let cancelled = false;
    const owner = ++browserViewOwnerSequence;
    browserViewOwners.set(label, owner);
    let appliedVisible: boolean | null = null;
    let appliedKey = "";
    let operationInFlight = false;
    let retryAttempt = 0;
    let retryNotBefore = 0;
    let desiredSignature = "";
    let desiredVisible = false;
    let desiredKey = "";
    let geometryRefreshGeneration = 0;
    let unlistenRecovery: (() => void) | undefined;

    const clearScheduledTimers = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      if (retryTimer) {
        window.clearTimeout(retryTimer);
        retryTimer = 0;
      }
    };

    const scheduleSync = (delayMs = 0) => {
      if (cancelled) return;
      if (delayMs > 0) {
        if (retryTimer || raf) return;
        retryTimer = window.setTimeout(() => {
          retryTimer = 0;
          scheduleSync(0);
        }, delayMs);
        return;
      }
      if (retryTimer) {
        window.clearTimeout(retryTimer);
        retryTimer = 0;
      }
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        syncGeometry();
      });
    };

    const resetRetry = () => {
      retryAttempt = 0;
      retryNotBefore = 0;
    };

    const scheduleRetry = (operation: "show" | "hide", error: unknown) => {
      const delay = retryDelay(retryAttempt);
      retryAttempt += 1;
      retryNotBefore = performance.now() + delay;
      if (retryAttempt <= NATIVE_VIEW_RETRY_DELAYS_MS.length) {
        console.warn(`[browser] Native ${operation} failed; retrying in ${delay}ms`, error);
      }
      if (operation === "show" && retryAttempt >= NATIVE_VIEW_RETRY_DELAYS_MS.length && !cancelled) {
        const msg = error instanceof Error ? error.message : String(error);
        setBrowserError(`Browser view unavailable: ${msg}`);
      }
      scheduleSync(delay);
    };

    const runNativeOperation = (
      operation: "open" | "hide",
      args: Record<string, unknown>,
      key = "",
    ) => {
      operationInFlight = true;
      const operationGeometryGeneration = geometryRefreshGeneration;
      const result = enqueueBrowserNativeOperation(label, async (operationId) => {
        if (isBrowserNativeViewClosing(label)) return false;
        // An operation can wait behind another component instance or a previous
        // layout update. Drop it if the desired visibility changed meanwhile.
        if (operation === "open") {
          if (cancelled || !desiredVisible || desiredKey !== key) return false;
        } else if (!cancelled && desiredVisible) {
          return false;
        }
        await invokeBrowserNativeCommand(
          operation === "open" ? "browser_open" : "browser_hide",
          args,
          operationId,
        );
        return true;
      });

      void result.then((executed) => {
        if (!executed) return;
        resetRetry();
        if (operation === "open" && !cancelled) {
          setBrowserError(null);
        }
        if (operation === "open") {
          appliedVisible = true;
          // A wake event can arrive while this call is in flight. Its native
          // result is still safe, but do not let it consume the requested
          // post-stability geometry refresh.
          appliedKey = operationGeometryGeneration === geometryRefreshGeneration ? key : "";
        } else {
          appliedVisible = false;
          appliedKey = "";
        }
      }, (error) => {
        if (cancelled) return;
        const stillDesired = operation === "open"
          ? desiredVisible && desiredKey === key
          : !desiredVisible;
        if (stillDesired) scheduleRetry(operation === "open" ? "show" : "hide", error);
        else resetRetry();
      }).finally(() => {
        operationInFlight = false;
        if (cancelled) return;
        const waitMs = retryNotBefore - performance.now();
        if (waitMs > 0) {
          scheduleSync(waitMs);
          return;
        }
        // Re-check once after completion in case geometry, suppression, or wake
        // generation changed while this operation was in flight.
        if (
          (desiredVisible && (appliedVisible !== true || appliedKey !== desiredKey))
          || (!desiredVisible && appliedVisible !== false)
        ) {
          scheduleSync(0);
        }
      });
    };

    // A wake may preserve both the DOM rectangle and DPR while AppKit changes
    // the native sibling coordinate space. Invalidate geometry only; the next
    // ordinary serialized open retries through the native topology gate. There
    // is deliberately no hide/dwell/show pulse here.
    void listen("system-resumed", () => {
      if (cancelled || isBrowserNativeViewClosing(label)) return;
      geometryRefreshGeneration += 1;
      appliedKey = "";
      resetRetry();
      scheduleSync(0);
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else unlistenRecovery = unlisten;
    }).catch((error) => {
      console.warn("[browser] Failed to register display-recovery listener", error);
    });

    const syncGeometry = () => {
      if (cancelled) return;
      if (isBrowserNativeViewClosing(label)) {
        // Low-rate recheck while a prior close settles instead of 60-120fps rAF.
        scheduleSync(100);
        return;
      }
      // The viewport rect already starts below the address bar. Native
      // siblings must also respect the scrollable workspace's visible area.
      const bounds = visibleWorkspaceRect(el.getBoundingClientRect(), el.closest(".workspaceRow"));
      const { x, y, width, height } = bounds;
      const hasUsableBounds = width >= 1 && height >= 1;
      const key = hasUsableBounds
        ? `${x},${y},${width},${height},${innerWidth},${innerHeight},${window.devicePixelRatio.toFixed(4)}`
        : "";
      // The child WKWebView would otherwise draw and accept clicks above a
      // palette, menu or dialog. Keep the page loaded while it is covered.
      const wantsHidden = suppressedRef.current || !hasUsableBounds || layers.covers(bounds);
      desiredVisible = !wantsHidden;
      desiredKey = desiredVisible ? key : "";
      const nextSignature = wantsHidden
        ? `hidden:${suppressedRef.current}:${hasUsableBounds}`
        : `visible:${key}`;
      if (nextSignature !== desiredSignature) {
        desiredSignature = nextSignature;
        resetRetry();
      }

      if (operationInFlight) return;
      const retryWait = retryNotBefore - performance.now();
      if (retryWait > 0) {
        scheduleSync(retryWait);
        return;
      }

      if (wantsHidden) {
        if (appliedVisible !== false) {
          runNativeOperation("hide", { label });
        }
      } else if (appliedVisible !== true || appliedKey !== key) {
        // browser_open creates the webview the first time and repositions +
        // shows the same view afterwards, preserving page and form state.
        runNativeOperation("open", {
          label,
          url: initialUrlRef.current,
          x, y, width, height,
          viewport: [innerWidth, innerHeight],
        }, key);
      }
    };

    const retryCleanupHide = (attempt: number) => {
      if (
        browserViewOwners.get(label) !== owner
        || isBrowserNativeViewClosing(label)
      ) return;
      const result = enqueueBrowserNativeOperation(label, async (operationId) => {
        if (
          browserViewOwners.get(label) !== owner
          || isBrowserNativeViewClosing(label)
        ) return false;
        await invokeBrowserNativeCommand("browser_hide", { label }, operationId);
        return true;
      });

      void result.then((executed) => {
        if (executed && browserViewOwners.get(label) === owner) {
          browserViewOwners.delete(label);
        }
      }, (error) => {
        // A newer owner is responsible for its own current intent. Otherwise
        // keep one low-rate retry alive so an unmounted child can never become
        // a permanent ownerless overlay after WindowServer recovers.
        if (
          browserViewOwners.get(label) !== owner
          || isBrowserNativeViewClosing(label)
        ) return;
        const nextAttempt = attempt + 1;
        if (nextAttempt === CLEANUP_HIDE_FAST_ATTEMPTS) {
          console.warn(
            `[browser] Native cleanup hide still failing; continuing every ${ORPHAN_HIDE_RETRY_MS}ms`,
            error,
          );
        }
        const delay = nextAttempt < CLEANUP_HIDE_FAST_ATTEMPTS
          ? retryDelay(attempt)
          : ORPHAN_HIDE_RETRY_MS;
        window.setTimeout(() => retryCleanupHide(nextAttempt), delay);
      });
    };

    const onLayoutChange = () => scheduleSync(0);
    triggerSyncRef.current = onLayoutChange;
    const onScroll = (event: Event) => {
      // Background terminal output can scroll every frame.
      if (event.target instanceof Node && event.target.contains(el)) onLayoutChange();
    };
    const layers = observeWorkspaceLayers((_, changed) => {
      if (!changed) return;
      syncLayoutObservers();
      onLayoutChange();
    });

    const observedResizeTargets = new Set<Element>();
    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(onLayoutChange)
      : null;

    // Observe the viewport, its ancestor chain, and direct layout siblings
    // (sidebar, topbar, file explorer, agent panel, etc.) so pure (x, y)
    // position shifts that don't change our own width/height still re-align
    // the native WKWebView immediately with zero idle rAF polling.
    const syncLayoutObservers = () => {
      if (!resizeObserver) return;
      const nextTargets = new Set<Element>();
      nextTargets.add(el);
      for (const layer of layers.elements) nextTargets.add(layer);
      if (viewRef.current) nextTargets.add(viewRef.current);
      if (document.documentElement) nextTargets.add(document.documentElement);
      let cur: Element | null = el;
      while (cur && cur !== document.body) {
        nextTargets.add(cur);
        const parent: Element | null = cur.parentElement;
        if (parent) {
          for (let i = 0; i < parent.children.length; i += 1) {
            nextTargets.add(parent.children[i]);
          }
        }
        cur = parent;
      }
      for (const existing of observedResizeTargets) {
        if (!nextTargets.has(existing)) {
          resizeObserver.unobserve(existing);
          observedResizeTargets.delete(existing);
        }
      }
      for (const target of nextTargets) {
        if (!observedResizeTargets.has(target)) {
          resizeObserver.observe(target);
          observedResizeTargets.add(target);
        }
      }
    };
    syncLayoutObservers();

    // Watch direct childList additions/removals on ancestor layout containers
    // (NOT subtree: true, so terminal/editor DOM mutations never fire this)
    // so mounting/unmounting sibling panels (e.g. AgentPanel, FileExplorer,
    // banners) immediately refreshes observers and native bounds.
    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          syncLayoutObservers();
          onLayoutChange();
        })
      : null;
    if (mutationObserver) {
      let cur: Element | null = el.parentElement;
      while (cur && cur !== document.documentElement) {
        mutationObserver.observe(cur, { childList: true });
        cur = cur.parentElement;
      }
    }

    let dprMediaQuery: MediaQueryList | null = null;
    const watchDprChange = () => {
      if (dprMediaQuery) {
        dprMediaQuery.removeEventListener("change", onDprChange);
        dprMediaQuery = null;
      }
      if (typeof window.matchMedia !== "function") return;
      dprMediaQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprMediaQuery.addEventListener("change", onDprChange);
    };
    const onDprChange = () => {
      watchDprChange();
      onLayoutChange();
    };
    watchDprChange();

    window.addEventListener("resize", onLayoutChange);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("visibilitychange", onLayoutChange);

    scheduleSync(0);
    return () => {
      cancelled = true;
      if (triggerSyncRef.current === onLayoutChange) {
        triggerSyncRef.current = null;
      }
      clearScheduledTimers();
      layers.disconnect();
      mutationObserver?.disconnect();
      resizeObserver?.disconnect();
      observedResizeTargets.clear();
      if (dprMediaQuery) {
        dprMediaQuery.removeEventListener("change", onDprChange);
        dprMediaQuery = null;
      }
      window.removeEventListener("resize", onLayoutChange);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("visibilitychange", onLayoutChange);
      unlistenRecovery?.();
      // Queue the final native hide behind every prior operation for this label.
      // Owner-aware retries prevent an obsolete component from hiding a newer
      // instance while ensuring a transient failure cannot orphan an overlay.
      if (isBrowserNativeViewClosing(label)) {
        if (browserViewOwners.get(label) === owner) browserViewOwners.delete(label);
        return;
      }
      retryCleanupHide(0);
    };
  }, [label]);

  React.useEffect(() => {
    let cancelled = false;
    let un: (() => void) | undefined;
    void listen<BrowserNavEvent>("browser://event", (e) => {
      if (cancelled) return;
      if (e.payload.label !== label) return;
      setLoading(e.payload.loading);
      onUrlChangeRef.current(e.payload.url);
      if (!editingRef.current) setUrlInput(e.payload.url);
    }).then((f) => {
      if (cancelled) f();
      else un = f;
    }).catch((error) => {
      console.warn("[browser] Failed to register browser event listener", error);
    });
    return () => {
      cancelled = true;
      un?.();
    };
  }, [label]);

  const navigate = (url: string) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    setBrowserError(null);
    void invoke("browser_navigate", { label, url: trimmed }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setBrowserError(`Navigation failed: ${msg}`);
    });
  };
  const action = (a: "back" | "forward" | "reload") => {
    setBrowserError(null);
    void invoke("browser_action", { label, action: a }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setBrowserError(`Browser ${a} failed: ${msg}`);
    });
  };

  return (
    <div className="browserView" ref={viewRef}>
      <div className="fileViewerToolbar browserBar">
        <button
          type="button"
          className="btnSmall btnIcon browserNavBtn"
          onClick={() => action("back")}
          title="Back"
          aria-label="Back"
        >
          <Icon name="chevron-left" size={16} />
        </button>
        <button
          type="button"
          className="btnSmall btnIcon browserNavBtn"
          onClick={() => action("forward")}
          title="Forward"
          aria-label="Forward"
        >
          <Icon name="chevron-right" size={16} />
        </button>
        <button
          type="button"
          className="btnSmall btnIcon browserNavBtn"
          onClick={() => action("reload")}
          title="Reload"
          aria-label="Reload"
        >
          <Icon name="refresh" size={15} />
        </button>
        <input
          className="fileViewerInput browserUrl"
          value={urlInput}
          spellCheck={false}
          onFocus={(e) => {
            editingRef.current = true;
            e.currentTarget.select();
          }}
          onBlur={() => {
            editingRef.current = false;
          }}
          onChange={(e) => setUrlInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.currentTarget.blur();
              navigate(urlInput);
            }
          }}
          placeholder="Search or enter a URL"
        />
        {loading ? <span className="browserSpinner" aria-label="Loading" /> : null}
      </div>
      {browserError ? (
        <div
          className="codeEditorSaveError"
          role="alert"
          style={{
            position: "static",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "6px 10px",
            fontSize: 12,
          }}
        >
          <span>{browserError}</span>
          <button
            type="button"
            className="btnSmall"
            onClick={() => {
              setBrowserError(null);
              triggerSyncRef.current?.();
            }}
          >
            Retry
          </button>
        </div>
      ) : null}
      <div className="browserViewport" ref={viewportRef} />
    </div>
  );
}
