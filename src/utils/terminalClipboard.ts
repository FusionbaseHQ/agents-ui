import type { Terminal } from "xterm";

export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // WKWebView can deny the async API but still allow an Edit > Copy.
    const previous = document.activeElement;
    const field = document.createElement("textarea");
    try {
      field.value = text;
      field.readOnly = true;
      field.style.cssText = "position:fixed;left:-9999px;top:0";
      document.body.appendChild(field);
      field.focus({ preventScroll: true });
      field.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    }
  }
}

// tmux sends OSC 52 with an empty selection or "c". Treat all terminal
// output as untrusted. Never answer clipboard queries or process clears.
const maxBytes = 1024 * 1024;
export function decodeClipboardOffer(data: string): string | null {
  if (data.length > 4 * Math.ceil(maxBytes / 3) + 10) return null;
  const separator = data.indexOf(";");
  if (separator < 0 || !/^[cs]*$/.test(data.slice(0, separator))) return null;
  const encoded = data.slice(separator + 1);
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  try {
    const binary = atob(encoded);
    if (binary.length > maxBytes) return null;
    const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // Allow tabs and newlines in code, but reject terminal controls.
    return text && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) ? text : null;
  } catch {
    return null;
  }
}

// Use public xterm buffer coordinates. A wide glyph occupies two cells,
// and the second cell isn't a valid boundary for a selection.
function boundary(term: Terminal, bounds: DOMRect, e: MouseEvent): number {
  const { cols, rows } = term;
  const buffer = term.buffer.active;
  const row = buffer.viewportY + Math.min(rows - 1, Math.max(0,
    Math.floor((e.clientY - bounds.top) * rows / bounds.height)));
  const x = (e.clientX - bounds.left) * cols / bounds.width;
  let col = Math.min(cols, Math.max(0, Math.round(x)));
  if (col > 0 && col < cols && buffer.getLine(row)?.getCell(col)?.getWidth() === 0) {
    col += x < col ? -1 : 1;
  }
  return row * cols + col;
}

export function installTerminalClipboard(term: Terminal, host: HTMLElement): () => void {
  const screen = host.querySelector<HTMLElement>(".xterm-screen");
  if (!screen || !term.parser) return () => {};
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const copyKeys = mac ? "⌘C" : "Ctrl+Shift+C";
  const modifier = mac ? "Option" : "Shift";
  const events = new AbortController();
  const capture = { capture: true, signal: events.signal };
  let gesture: AbortController | undefined;
  let offer: string | null = null;
  let selection: string | null = null;
  let notice: HTMLElement | undefined;
  let timeout = 0;
  let lastInteraction = -Infinity;
  const focused = () => document.hasFocus() && host.contains(document.activeElement);
  const interactive = () => term.modes.mouseTrackingMode !== "none" || term.buffer.active.type === "alternate";

  function dismiss() {
    clearTimeout(timeout);
    notice?.remove();
    notice = undefined;
    offer = null;
  }
  function message(label: string, remoteText?: string) {
    dismiss();
    notice = document.createElement("div");
    notice.className = "terminalClipboardNotice";
    notice.setAttribute("role", "status");
    const text = document.createElement("span");
    text.textContent = label;
    notice.appendChild(text);
    if (remoteText) {
      offer = remoteText;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btnSmall";
      button.textContent = `Copy ${copyKeys}`;
      button.onmousedown = e => e.preventDefault();
      button.onclick = () => { if (offer && focused()) copy(offer); };
      notice.appendChild(button);
    }
    host.appendChild(notice);
    timeout = window.setTimeout(dismiss, remoteText ? 12000 : 2500);
  }
  function copy(text: string) {
    dismiss();
    void copyToClipboard(text).then(ok => {
      if (!events.signal.aborted && focused() && !notice) message(ok ? "Copied" : "Copy failed");
    });
  }
  function selected() {
    if (term.hasSelection()) return selection ?? term.getSelection();
    if (!offer && interactive()) message(`${modifier}-drag to select locally, then press ${copyKeys}`);
    return offer;
  }

  const osc = term.parser.registerOscHandler(52, data => {
    // Only offer text following interaction with the focused pane. No OSC
    // sequence can write to the system clipboard by itself.
    if (!focused() || term.options.disableStdin || performance.now() - lastInteraction > 10000) return true;
    const value = decodeClipboardOffer(data);
    if (value && !term.hasSelection()) {
      lastInteraction = -Infinity;
      const excerpt = value.slice(0, 72).replace(/\s+/g, " ").trim();
      message(`Remote selection · ${excerpt}${value.length > 72 ? "…" : ""}`, value);
    }
    return true;
  });

  host.addEventListener("keydown", e => {
    if (e.isComposing || e.defaultPrevented || notice?.contains(e.target as Node)) return;
    if (["Meta", "Control", "Shift", "Alt"].includes(e.key)) return;
    if (!e.altKey && (e.metaKey || (e.ctrlKey && e.shiftKey)) && e.key.toLowerCase() === "c") {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      const text = selected();
      if (text) copy(text);
      return;
    }
    dismiss();
    if (e.isTrusted) lastInteraction = performance.now();
  }, capture);

  // The macOS Edit menu can deliver a copy event without a keydown.
  host.addEventListener("copy", e => {
    const text = selected();
    if (!text || !e.clipboardData) return;
    e.clipboardData.setData("text/plain", text);
    e.preventDefault();
    e.stopPropagation();
    dismiss();
  }, capture);
  host.addEventListener("paste", e => {
    const text = e.clipboardData?.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
    // xterm owns line-ending conversion, bracketed paste and ordered PTY input.
    if (!term.options.disableStdin) term.paste(text);
  }, capture);

  // Mouse reporting (tmux, full-screen agents) disables ordinary xterm
  // selection. Keep the remote mouse working unless the user overrides it.
  host.addEventListener("mousedown", e => {
    if (notice?.contains(e.target as Node)) return;
    dismiss();
    if (e.isTrusted) lastInteraction = performance.now();
    if (e.button !== 0 || e.metaKey || e.ctrlKey || !(e.shiftKey || e.altKey) ||
        !interactive() || !screen.contains(e.target as Node)) return;
    const bounds = screen.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    e.preventDefault();
    e.stopPropagation();
    term.focus();
    term.clearSelection();
    const start = boundary(term, bounds, e);
    const cols = term.cols;
    const buffer = term.buffer.active;
    let last = start;
    gesture?.abort();
    const drag = gesture = new AbortController();
    const options = { capture: true, signal: drag.signal };
    const update = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (term.cols !== cols || term.buffer.active !== buffer) return;
      const end = boundary(term, bounds, event);
      if (end === last) return;
      last = end;
      const first = Math.min(start, end);
      if (end === start) term.clearSelection();
      else term.select(first % cols, Math.floor(first / cols), Math.abs(end - start));
    };
    document.addEventListener("pointercancel", () => drag.abort(), options);
    document.addEventListener("mousemove", event => {
      if (!(event.buttons & 1)) { drag.abort(); return; }
      update(event);
    }, options);
    document.addEventListener("mouseup", event => {
      if (event.button !== 0) return;
      update(event);
      drag.abort();
      // Preserve text across in-place progress animations in a remote TUI.
      if (term.hasSelection()) selection = term.getSelection();
    }, options);
  }, capture);

  host.addEventListener("mouseup", e => {
    if (e.isTrusted && e.button === 0) lastInteraction = performance.now();
  }, capture);
  host.addEventListener("mousemove", e => {
    // A hover report in "any" mode counts as input and clears the selection.
    if (!e.buttons && term.modes.mouseTrackingMode === "any" && term.hasSelection()) e.stopPropagation();
  }, capture);
  const changed = term.onSelectionChange(() => { selection = null; });
  function reset() {
    gesture?.abort();
    lastInteraction = -Infinity;
    dismiss();
  }
  host.addEventListener("focusout", e => {
    if (!host.contains(e.relatedTarget as Node | null)) reset();
  }, capture);
  window.addEventListener("blur", reset, capture);
  return () => {
    events.abort();
    osc.dispose();
    changed.dispose();
    reset();
  };
}
