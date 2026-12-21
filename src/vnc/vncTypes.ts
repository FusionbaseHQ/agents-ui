export type VncScaleMode = "fit" | "actual" | "remote-resize";

export type VncSessionConfig = {
  host: string;
  port: number;
  sshTarget?: string | null;
  tls?: boolean;
  trustedCertFingerprint?: string | null;
  username?: string | null;
  credentialId?: string | null;
  viewOnly?: boolean;
  scaleMode?: VncScaleMode;
  qualityLevel?: number;
  compressionLevel?: number;
  shared?: boolean;
};

export type VncCredential = {
  id: string;
  password: string;
  createdAt: number;
};

export type VncPasswordMode = "plaintext" | "keychain";
export type VncLogin = { password: string; rememberWith?: VncPasswordMode | null };

function sameDestination(previous: VncSessionConfig, next: VncSessionConfig) {
  return previous.host.toLowerCase() === next.host.toLowerCase()
    && previous.port === next.port && Boolean(previous.tls) === Boolean(next.tls)
    && (previous.sshTarget ?? "") === (next.sshTarget ?? "");
}

export function sameVncAccount(previous: VncSessionConfig, next: VncSessionConfig) {
  return sameDestination(previous, next) && (previous.username ?? "") === (next.username ?? "");
}

// Trust belongs to the destination and transport. A saved login also belongs
// to one account. Changing display settings alone preserves both.
export function retainedVncIdentity(previous: VncSessionConfig | null | undefined, next: VncSessionConfig) {
  return {
    trustedCertFingerprint: previous && sameDestination(previous, next) ? previous.trustedCertFingerprint ?? null : null,
    credentialId: previous && sameVncAccount(previous, next) ? previous.credentialId ?? null : null,
  };
}

// Keep one-use passwords out of serializable session objects, including
// snapshots returned by session actions. An abandoned target is collectible.
export function connectionPasswords() {
  const pending = new WeakMap<VncSessionConfig, VncLogin>();
  return {
    set(target: VncSessionConfig, login: VncLogin) { pending.set(target, login); },
    take(target: VncSessionConfig) {
      const password = pending.get(target);
      pending.delete(target);
      return password;
    },
  };
}

export type VncHistoryEntry = {
  host: string;
  port: number;
  sshTarget?: string | null;
  tls?: boolean;
  username?: string | null;
  credentialId?: string | null;
  trustedCertFingerprint?: string | null;
  connectedAt: number;
};

export type VncRuntimeStatus = {
  state: "idle" | "connecting" | "connected" | "reconnecting" | "disconnected";
  desktopName: string | null;
  width: number | null;
  height: number | null;
  securityLabel: string | null;
  tlsActive: boolean;
  error: string | null;
};

export type VncScreenshotResult = {
  mimeType: "image/png";
  data: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
};

export type VncRegistryEntry = {
  reconnect: () => void;
  disconnect: () => void;
  captureScreenshot: (maxWidth?: number) => VncScreenshotResult | null;
  click: (
    x: number,
    y: number,
    button?: "left" | "right" | "middle",
    doubleClick?: boolean,
  ) => boolean;
  move: (x: number, y: number) => boolean;
  scroll: (x: number, y: number, deltaX: number, deltaY: number) => boolean;
  typeText: (text: string) => boolean;
  sendKey: (
    key: string,
    action?: "press" | "down" | "up",
    modifiers?: string[],
  ) => boolean;
  sendCtrlAltDel: () => boolean;
  pasteClipboard: (text: string) => boolean;
  getStatus: () => VncRuntimeStatus;
};

export type VncRegistry = Map<string, VncRegistryEntry>;

const SAFE_VNC_HOST_RE = /^[A-Za-z0-9._:\[\]-]+$/;

/**
 * Parse a user-entered VNC host/port expression into normalized `{ host, port, tls }`.
 * Supports:
 * - `host` + port field (default 5900)
 * - `host:5901` (explicit port)
 * - `host:1` (VNC display number 0..99 → 5900 + display)
 * - `[::1]:5900` (IPv6)
 * - `vnc://host:5900` or `vncs://host:5900` (auto-enables TLS for `vncs://`)
 */
export function parseVncEndpoint(
  rawHost: string,
  rawPort?: string | number | null,
  explicitTls = false,
): { host: string; port: number; tls: boolean } | { error: string } {
  let input = rawHost.trim();
  if (!input) return { error: "Host is required." };

  let tls = explicitTls;
  if (/^vncs:\/\//i.test(input)) {
    tls = true;
    input = input.slice(7);
  } else if (/^vnc:\/\//i.test(input)) {
    input = input.slice(6);
  }
  input = input.replace(/\/+$/, "");

  let hostPart = input;
  let embeddedPort: string | null = null;

  if (input.startsWith("[")) {
    const close = input.indexOf("]");
    if (close < 0) return { error: "Invalid IPv6 host bracket." };
    hostPart = input.slice(0, close + 1);
    const rest = input.slice(close + 1);
    if (rest.startsWith(":")) embeddedPort = rest.slice(1);
    else if (rest.length > 0) return { error: "Invalid IPv6 host syntax." };
  } else {
    const firstColon = input.indexOf(":");
    const lastColon = input.lastIndexOf(":");
    if (firstColon > 0 && firstColon === lastColon) {
      hostPart = input.slice(0, firstColon);
      embeddedPort = input.slice(firstColon + 1);
    }
  }

  hostPart = hostPart.trim();
  if (!hostPart || hostPart.startsWith("-") || !SAFE_VNC_HOST_RE.test(hostPart)) {
    return { error: "Invalid VNC host." };
  }

  const portSource = embeddedPort ?? (rawPort !== undefined && rawPort !== null ? String(rawPort).trim() : "");
  let port = 5900;
  if (portSource) {
    if (!/^\d+$/.test(portSource)) {
      return { error: "Port must be a number (or VNC display 0–99)." };
    }
    const parsed = Number.parseInt(portSource, 10);
    if (parsed >= 0 && parsed <= 99) {
      port = 5900 + parsed;
    } else if (parsed >= 1 && parsed <= 65535) {
      port = parsed;
    } else {
      return { error: "Port must be between 1 and 65535." };
    }
  }

  return { host: hostPart, port, tls };
}

export function formatVncTargetLabel(cfg: VncSessionConfig): string {
  const endpoint = `${cfg.host}:${cfg.port}`;
  if (cfg.sshTarget?.trim()) {
    return `${cfg.sshTarget.trim()} → ${endpoint}`;
  }
  return cfg.tls ? `vncs://${endpoint}` : endpoint;
}

export function defaultVncSessionName(cfg: VncSessionConfig): string {
  if (cfg.sshTarget?.trim()) {
    const display = cfg.port >= 5900 && cfg.port <= 5999 ? `:${cfg.port - 5900}` : `:${cfg.port}`;
    return `vnc ${cfg.sshTarget.trim()}${display}`;
  }
  return cfg.port === 5900 ? `vnc ${cfg.host}` : `vnc ${cfg.host}:${cfg.port}`;
}

const NAMED_X11_KEYSYMS: Record<string, number> = {
  backspace: 0xff08,
  tab: 0xff09,
  enter: 0xff0d,
  return: 0xff0d,
  escape: 0xff1b,
  esc: 0xff1b,
  delete: 0xffff,
  del: 0xffff,
  home: 0xff50,
  arrowleft: 0xff51,
  left: 0xff51,
  arrowup: 0xff52,
  up: 0xff52,
  arrowright: 0xff53,
  right: 0xff53,
  arrowdown: 0xff54,
  down: 0xff54,
  pageup: 0xff55,
  pagedown: 0xff56,
  end: 0xff57,
  insert: 0xff63,
  printscreen: 0xff61,
  f1: 0xffbe,
  f2: 0xffbf,
  f3: 0xffc0,
  f4: 0xffc1,
  f5: 0xffc2,
  f6: 0xffc3,
  f7: 0xffc4,
  f8: 0xffc5,
  f9: 0xffc6,
  f10: 0xffc7,
  f11: 0xffc8,
  f12: 0xffc9,
  shift: 0xffe1,
  shiftleft: 0xffe1,
  shiftright: 0xffe2,
  control: 0xffe3,
  ctrl: 0xffe3,
  controlleft: 0xffe3,
  controlright: 0xffe4,
  alt: 0xffe9,
  option: 0xffe9,
  altleft: 0xffe9,
  altright: 0xffea,
  meta: 0xffeb,
  super: 0xffeb,
  cmd: 0xffeb,
  command: 0xffeb,
  win: 0xffeb,
  space: 0x0020,
};

/** Resolve a key name or single Unicode character into an X11 keysym for RFB. */
export function x11KeysymForKey(key: string): number | null {
  const trimmed = key.trim();
  if (!trimmed) {
    if (key === " ") return 0x0020;
    return null;
  }
  const named = NAMED_X11_KEYSYMS[trimmed.toLowerCase()];
  if (named !== undefined) return named;

  const chars = Array.from(key);
  if (chars.length === 1) {
    const cp = chars[0].codePointAt(0);
    if (cp === undefined) return null;
    if (cp === 0x0a || cp === 0x0d) return 0xff0d;
    if (cp === 0x09) return 0xff09;
    if (cp >= 0x20 && cp <= 0xff) return cp;
    if (cp >= 0x100) return 0x01000000 | cp;
  }
  return null;
}
