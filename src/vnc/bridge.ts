import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { VncSessionConfig } from "./vncTypes";

type VncBridgeOpenAck = { bridgeId: string };
type VncBridgeReadyEvent = {
  bridgeId: string;
  wsUrl: string;
  serverVersion: string;
  securityLabel: string;
  tlsActive: boolean;
  certFingerprint?: string | null;
};
export type VncAuthRequiredEvent = {
  bridgeId: string;
  authKind: "password" | "user-password";
  serverVersion: string;
  securityLabel: string;
};
export type VncCertVerifyEvent = {
  bridgeId: string;
  host: string;
  port: number;
  fingerprintSha256: string;
  reason: string;
};
type VncBridgeErrorEvent = {
  bridgeId: string;
  message: string;
  authFailed: boolean;
  sshAuthFailed: boolean;
};
type VncBridgeClosedEvent = {
  bridgeId: string;
  reason?: string | null;
};

type BridgeCallbacks = {
  nativeCanvas?: boolean;
  password: () => string | null;
  ready: (event: VncBridgeReadyEvent) => void;
  authenticate: (event: VncAuthRequiredEvent) => void;
  verify: (event: VncCertVerifyEvent) => void;
  closed: (reason: string | null, sshAuthFailed?: boolean) => void;
  resumed: () => void;
};

export function openBridge(config: VncSessionConfig, callbacks: BridgeCallbacks) {
  let bridgeId: string | null = null;
  let cancelled = false;
  const unlisteners: Array<() => void> = [];
  // A fast local server may emit an event before the invoke result arrives.
  const pending: Array<() => void> = [];

  async function subscribe<T extends { bridgeId: string }>(name: string, handler: (data: T) => void) {
    const off = await listen<T>(name, ({ payload }) => {
      if (cancelled) return;
      const deliver = () => {
        if (!cancelled && payload.bridgeId === bridgeId) handler(payload);
      };
      if (bridgeId === null) pending.push(deliver);
      else deliver();
    });
    if (cancelled) off();
    else unlisteners.push(off);
  }

  const close = (id: string) => void invoke("vnc_close_bridge", { bridgeId: id }).catch(() => {});
  function dispose() {
    if (cancelled) return;
    cancelled = true;
    pending.length = 0;
    for (const off of unlisteners) off();
    if (bridgeId) close(bridgeId);
  }

  async function start() {
    await Promise.all([
      subscribe("vnc-bridge-ready", callbacks.ready),
      subscribe("vnc-auth-required", callbacks.authenticate),
      subscribe("vnc-cert-verify-required", callbacks.verify),
      subscribe<VncBridgeErrorEvent>("vnc-bridge-error", (data) => callbacks.closed(data.message, data.sshAuthFailed)),
      subscribe<VncBridgeClosedEvent>("vnc-bridge-closed", (data) => callbacks.closed(data.reason ?? null)),
      listen("system-resumed", () => {
        if (!cancelled) callbacks.resumed();
      }).then((off) => {
        if (cancelled) off();
        else unlisteners.push(off);
      }),
    ]);
    if (cancelled) return;
    const ack = await invoke<VncBridgeOpenAck>("vnc_open_bridge", {
      request: {
        nativeCanvas: callbacks.nativeCanvas ?? false,
        host: config.host,
        port: config.port,
        sshTarget: config.sshTarget ?? null,
        tls: Boolean(config.tls),
        trustedCertFingerprint: config.trustedCertFingerprint ?? null,
        username: config.username ?? null,
        password: callbacks.password(),
      },
    });
    if (cancelled) return close(ack.bridgeId);
    bridgeId = ack.bridgeId;
    for (const deliver of pending.splice(0)) deliver();
  }

  void start().catch((err) => {
    if (cancelled) return;
    dispose();
    callbacks.closed(err instanceof Error ? err.message : String(err));
  });
  return dispose;
}
