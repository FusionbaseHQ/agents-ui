import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

interface BridgeCommand {
  requestId: string;
  method: string;
  params: Record<string, unknown> | null;
}

type CommandHandler = (
  params: Record<string, unknown>
) => unknown | Promise<unknown>;

let handlers: Map<string, CommandHandler> = new Map();
let unlisten: (() => void) | null = null;
let bridgeGeneration = 0;
let initPromise: Promise<void> | null = null;

async function sendApiResponse(response: {
  requestId: string;
  result: unknown;
  error: string | null;
}) {
  try {
    await invoke("api_respond", { response });
  } catch (err) {
    console.warn("[apiBridge] api_respond failed:", err);
  }
}

export function registerHandler(method: string, handler: CommandHandler) {
  handlers.set(method, handler);
}

export function registerHandlers(
  entries: Record<string, CommandHandler>
) {
  for (const [method, handler] of Object.entries(entries)) {
    handlers.set(method, handler);
  }
}

type Notification = { event: string; data: unknown };
let shellEvents: Notification[] = [];
let shellChars = 0;
let scheduled = false;

function flushShellEvents() {
  if (!shellEvents.length) return;
  const [notification, ...following] = shellEvents;
  shellEvents = [];
  shellChars = 0;
  void invoke("api_notify_state_change", { notification, following }).catch(() => {});
}

export function notifyStateChange(event: string, data: unknown) {
  // An xterm write can contain many completed commands. Keep their order,
  // and give Rust a bounded batch before returning to the event loop,
  // including when the window is asleep and animation frames are paused.
  if (event === "shell.command_complete" || event === "shell.prompt_ready") {
    const record = data as { command?: string; output?: string };
    const size = (record.command?.length ?? 0) + (record.output?.length ?? 0);
    if (shellEvents.length >= 32 || shellChars + size > 65536) flushShellEvents();
    shellEvents.push({ event, data });
    shellChars += size;
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => { scheduled = false; flushShellEvents(); });
    }
    return;
  }
  flushShellEvents();
  void invoke("api_notify_state_change", { notification: { event, data } }).catch(() => {});
}

export async function initBridge() {
  if (unlisten) return;
  if (initPromise) return initPromise;

  const gen = ++bridgeGeneration;
  initPromise = (async () => {
    try {
      const fn = await listen<BridgeCommand>("api-command", async (event) => {
        const { requestId, method, params } = event.payload;

        const handler = handlers.get(method);
        if (!handler) {
          await sendApiResponse({
            requestId,
            result: null,
            error: `Unknown method: ${method}`,
          });
          return;
        }

        try {
          const result = await handler(params ?? {});
          await sendApiResponse({
            requestId,
            result: result === undefined ? null : result,
            error: null,
          });
        } catch (err: unknown) {
          const message =
            err instanceof Error ? err.message : String(err);
          await sendApiResponse({
            requestId,
            result: null,
            error: message,
          });
        }
      });

      if (gen !== bridgeGeneration) {
        fn();
        return;
      }
      unlisten = fn;
    } finally {
      if (gen === bridgeGeneration) {
        initPromise = null;
      }
    }
  })();

  return initPromise;
}

export function destroyBridge() {
  flushShellEvents();
  bridgeGeneration += 1;
  initPromise = null;
  if (unlisten) {
    unlisten();
    unlisten = null;
  }
  handlers.clear();
}
