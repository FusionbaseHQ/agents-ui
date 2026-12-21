import type RFB from "@novnc/novnc/core/rfb.js";
import { x11KeysymForKey, type VncRegistryEntry, type VncScreenshotResult, type VncSessionConfig } from "./vncTypes";

export const qualityPresets = {
  fast: { qualityLevel: 3, compressionLevel: 0 },
  balanced: { qualityLevel: 6, compressionLevel: 1 },
  crisp: { qualityLevel: 9, compressionLevel: 0 },
};

export function qualityPreset({ qualityLevel = 6, compressionLevel = 1 }: VncSessionConfig) {
  if (qualityLevel <= 4) return "fast";
  if (qualityLevel >= 8 && compressionLevel <= 1) return "crisp";
  return "balanced";
}

// noVNC releases held keys when the browser window loses focus. Moving
// between two windows inside the same workspace only blurs the RFB canvas.
// Use the same key-up path while the connection still accepts input.
function releaseHeldKeys(rfb: RFB) {
  const keyboard = (rfb as RFB & { _keyboard?: { _allKeysUp?(): void } })._keyboard;
  keyboard?._allKeysUp?.();
}

export function bindRemoteKeyboard(canvas: HTMLCanvasElement, rfb: RFB, release: () => void) {
  const blur = () => releaseHeldKeys(rfb);
  const keydown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !event.ctrlKey || !event.altKey) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    release();
  };
  canvas.addEventListener("blur", blur);
  canvas.addEventListener("keydown", keydown, { capture: true });
  return () => {
    canvas.removeEventListener("blur", blur);
    canvas.removeEventListener("keydown", keydown, { capture: true });
  };
}

export function canReceiveClipboard(host: HTMLElement, rfb: RFB) {
  const doc = host.ownerDocument;
  return !rfb.viewOnly && doc.hasFocus() && host.contains(doc.activeElement);
}

export function applyDisplaySettings(rfb: RFB, config: VncSessionConfig) {
  const mode = config.scaleMode ?? "fit";
  const preset = qualityPresets[qualityPreset(config)];
  // noVNC negotiates CopyRect, Tight and cursor shapes. Keep its local
  // cursor visible even when the server sends an empty cursor.
  if (!rfb.showDotCursor) rfb.showDotCursor = true;
  if (rfb.viewOnly !== Boolean(config.viewOnly)) {
    if (config.viewOnly) releaseHeldKeys(rfb);
    rfb.viewOnly = Boolean(config.viewOnly);
  }
  // Clipping would crop the backing canvas. In 1:1 mode use noVNC's native
  // scroll container so coordinates and screenshots cover the full desktop.
  if (rfb.clipViewport) rfb.clipViewport = false;
  if (rfb.scaleViewport !== (mode === "fit")) rfb.scaleViewport = mode === "fit";
  if (rfb.resizeSession !== (mode === "remote-resize")) rfb.resizeSession = mode === "remote-resize";
  rfb.qualityLevel = config.qualityLevel ?? preset.qualityLevel;
  rfb.compressionLevel = config.compressionLevel ?? preset.compressionLevel;
}

// WebKit can emit a stationary mousemove after noVNC releases mouse capture.
// Ignore that duplicate so it can't undo a subsequent automation command.
export function filterStationaryMoves(canvas: HTMLCanvasElement) {
  let x = NaN;
  let y = NaN;
  function remember(event: MouseEvent) {
    x = event.clientX;
    y = event.clientY;
  }
  function filter(event: MouseEvent) {
    if (event.buttons === 0 && event.clientX === x && event.clientY === y &&
        event.movementX === 0 && event.movementY === 0) {
      event.stopImmediatePropagation();
      return;
    }
    remember(event);
  }
  canvas.addEventListener("mouseup", remember, true);
  canvas.addEventListener("mousemove", filter, true);
  return () => {
    canvas.removeEventListener("mouseup", remember, true);
    canvas.removeEventListener("mousemove", filter, true);
  };
}

// RFB PointerEvent (type 5), unsigned 16-bit coordinates in network order.
// Cropped displays and programmatic controls share the same framebuffer space.
export function sendPointer(socket: WebSocket, x: number, y: number, mask: number) {
  socket.send(new Uint8Array([5, mask, x >> 8, x & 255, y >> 8, y & 255]));
}

export function remoteDesktopControls(
  getCanvas: () => HTMLCanvasElement | null,
  getInput: () => { rfb: RFB; socket: WebSocket } | null,
): Omit<VncRegistryEntry, "disconnect" | "reconnect" | "getStatus"> {
  function pointer(x: number, y: number, masks: number[]) {
    const input = getInput();
    const canvas = getCanvas();
    if (!input || !canvas?.width || !canvas.height || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    const px = Math.max(0, Math.min(canvas.width - 1, Math.floor(x)));
    const py = Math.max(0, Math.min(canvas.height - 1, Math.floor(y)));
    for (const mask of masks) sendPointer(input.socket, px, py, mask);
    return true;
  }

  return {
    captureScreenshot: (maxWidth = 1440): VncScreenshotResult | null => {
      const canvas = getCanvas();
      if (!canvas || canvas.width === 0 || canvas.height === 0) return null;
      const sourceWidth = canvas.width;
      const sourceHeight = canvas.height;
      const boundedMax = Math.max(128, Math.min(3840, Math.round(maxWidth || 1440)));
      let targetW = sourceWidth;
      let targetH = sourceHeight;
      if (sourceWidth > boundedMax) {
        const scale = boundedMax / sourceWidth;
        targetW = boundedMax;
        targetH = Math.max(1, Math.round(sourceHeight * scale));
      }
      let dataUrl: string;
      if (targetW === sourceWidth && targetH === sourceHeight) {
        dataUrl = canvas.toDataURL("image/png");
      } else {
        const off = document.createElement("canvas");
        off.width = targetW;
        off.height = targetH;
        const ctx = off.getContext("2d");
        if (!ctx) return null;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(canvas, 0, 0, targetW, targetH);
        dataUrl = off.toDataURL("image/png");
      }
      const comma = dataUrl.indexOf(",");
      if (comma < 0) return null;
      return {
        mimeType: "image/png" as const,
        data: dataUrl.slice(comma + 1),
        width: targetW,
        height: targetH,
        sourceWidth,
        sourceHeight,
      };
    },
    click(x, y, button = "left", doubleClick = false) {
      const mask = button === "right" ? 4 : button === "middle" ? 2 : 1;
      return pointer(x, y, doubleClick ? [mask, 0, mask, 0] : [mask, 0]);
    },
    move(x, y) {
      return pointer(x, y, [0]);
    },
    scroll(x, y, deltaX, deltaY) {
      const masks = [];
      if (deltaX) masks.push(deltaX < 0 ? 32 : 64, 0);
      if (deltaY) masks.push(deltaY < 0 ? 8 : 16, 0);
      return pointer(x, y, masks);
    },
    typeText: (text: string): boolean => {
      const rfb = getInput()?.rfb;
      if (!rfb) return false;
      for (const ch of Array.from(text)) {
        const keysym = x11KeysymForKey(ch);
        if (keysym !== null) {
          rfb.sendKey(keysym, null, true);
          rfb.sendKey(keysym, null, false);
        }
      }
      return true;
    },
    sendKey: (
      key: string,
      action: "press" | "down" | "up" = "press",
      modifiers: string[] = [],
    ): boolean => {
      const rfb = getInput()?.rfb;
      if (!rfb) return false;
      const keysym = x11KeysymForKey(key);
      if (keysym === null) return false;
      const modSyms = modifiers
        .map((m) => x11KeysymForKey(m))
        .filter((sym): sym is number => sym !== null);
      for (const m of modSyms) rfb.sendKey(m, null, true);
      if (action === "down") {
        rfb.sendKey(keysym, null, true);
      } else if (action === "up") {
        rfb.sendKey(keysym, null, false);
      } else {
        rfb.sendKey(keysym, null, true);
        rfb.sendKey(keysym, null, false);
      }
      for (let i = modSyms.length - 1; i >= 0; i -= 1) {
        rfb.sendKey(modSyms[i], null, false);
      }
      return true;
    },
    sendCtrlAltDel: (): boolean => {
      const rfb = getInput()?.rfb;
      if (!rfb) return false;
      rfb.sendCtrlAltDel();
      return true;
    },
    pasteClipboard: (text: string): boolean => {
      const rfb = getInput()?.rfb;
      if (!rfb) return false;
      rfb.clipboardPasteFrom(text);
      return true;
    },
  };
}
