import { invoke } from "@tauri-apps/api/core";
import { OrderedInput, type InputSource, type Submit } from "./terminalInput";

const inputs = new Map<string, OrderedInput>();
let binaryInput = false;
let orderedSubmit = false;

export function configureSessionInput(backend: { binaryInput?: boolean; orderedSubmit?: boolean }) {
  binaryInput = backend.binaryInput === true;
  orderedSubmit = backend.orderedSubmit === true;
}

function send(id: string, data: string, source: InputSource, submit?: { delayMs: number; enters: number }) {
  // The backend advertises this path after the renderer handshake.
  // Never resend an ambiguous failed write using the other encoding.
  if (binaryInput && data.length >= 128 * 1024) {
    const headers: Record<string, string> = { "x-session-id": id, "x-source": source };
    if (submit) {
      headers["x-submit-delay"] = String(submit.delayMs);
      headers["x-submit-enters"] = String(submit.enters);
    }
    return invoke("write_pty_bytes", new TextEncoder().encode(data), { headers });
  }
  return invoke("write_to_session", { id, data, source, submit });
}

function submitNative(id: string, data: string, source: InputSource, { delayMs = 30, enters = 1 }: Submit) {
  // The wire format uses a byte for each count. Unusual replay sequences
  // and older backends keep the original ordered JS path without clipping.
  if (!orderedSubmit || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 255 ||
      !Number.isInteger(enters) || enters < 1 || enters > 255) return;
  return send(id, data, source, { delayMs: data ? delayMs : 0, enters });
}

// Keyboard, paste, automation and prompt controls must use the same FIFO,
// including before the terminal is mounted and across focus changes.
export function writeSessionInput(id: string, ...args: Parameters<OrderedInput["write"]>) {
  let input = inputs.get(id);
  if (!input) {
    input = new OrderedInput(
      (data, source) => send(id, data, source),
      () => inputs.delete(id),
      (data, source, submit) => submitNative(id, data, source, submit),
    );
    inputs.set(id, input);
  }
  return input.write(...args);
}
