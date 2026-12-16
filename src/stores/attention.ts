// Attention Queue domain store — priority triage & native notification state
// for parallel local/SSH coding agents (needs_input > error > done > working).
// Uses useSyncExternalStore (same pattern as stores/shells.ts) so high-rate
// agent state transitions never force whole-App re-renders.
import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { safeStorageSetItem } from "../utils/appStorage";

export type AttentionLevel = "idle" | "working" | "done" | "error" | "needs_input";
export type AttentionSource = "hook" | "bell" | "osc" | "exit" | "heuristic" | "agent-panel";
export type AttentionNotificationMode = "all" | "important" | "off";

export type AttentionEntry = {
  sessionId: string;
  level: AttentionLevel;
  reason: string | null;
  since: number;
  source: AttentionSource;
  workingStartedAt: number | null;
};

export type AttentionSnapshot = {
  bySession: ReadonlyMap<string, AttentionEntry>;
  /** Priority-sorted queue of actionable sessions (needs_input > error > done, FIFO). */
  queue: readonly AttentionEntry[];
  needsInputCount: number;
  errorCount: number;
  doneCount: number;
  notifyMode: AttentionNotificationMode;
};

const STORAGE_NOTIFY_MODE_KEY = "agents-ui-attention-notify-mode-v1";
const NOTIFY_COOLDOWN_MS = 15_000;

const LEVEL_PRIORITY: Record<AttentionLevel, number> = {
  needs_input: 0,
  error: 1,
  done: 2,
  working: 3,
  idle: 4,
};

function isActionableLevel(level: AttentionLevel): boolean {
  return level === "needs_input" || level === "error" || level === "done";
}

function loadNotifyMode(): AttentionNotificationMode {
  try {
    const raw = localStorage.getItem(STORAGE_NOTIFY_MODE_KEY);
    if (raw === "all" || raw === "important" || raw === "off") return raw;
  } catch {
    // Best-effort.
  }
  return "important";
}

const entries = new Map<string, AttentionEntry>();
const lastNotified = new Map<string, { at: number; level: AttentionLevel }>();
let notifyMode: AttentionNotificationMode = loadNotifyMode();
let lastSyncedBadge = -1;
let lastSyncedTrayWaiting = -1;
let lastSyncedTrayDone = -1;

let snapshot: AttentionSnapshot = buildSnapshot();
const listeners = new Set<() => void>();

function buildSnapshot(): AttentionSnapshot {
  const queue: AttentionEntry[] = [];
  let needsInputCount = 0;
  let errorCount = 0;
  let doneCount = 0;

  for (const entry of entries.values()) {
    if (!isActionableLevel(entry.level)) continue;
    queue.push(entry);
    if (entry.level === "needs_input") needsInputCount += 1;
    else if (entry.level === "error") errorCount += 1;
    else if (entry.level === "done") doneCount += 1;
  }

  queue.sort((a, b) => {
    const pDiff = LEVEL_PRIORITY[a.level] - LEVEL_PRIORITY[b.level];
    if (pDiff !== 0) return pDiff;
    return a.since - b.since;
  });

  return {
    bySession: new Map(entries),
    queue,
    needsInputCount,
    errorCount,
    doneCount,
    notifyMode,
  };
}

function syncNativeIndicators(snap: AttentionSnapshot) {
  const urgentCount = snap.needsInputCount + snap.errorCount;
  if (urgentCount !== lastSyncedBadge) {
    lastSyncedBadge = urgentCount;
    void invoke("set_dock_badge", { count: urgentCount }).catch(() => {});
  }
  if (urgentCount !== lastSyncedTrayWaiting || snap.doneCount !== lastSyncedTrayDone) {
    lastSyncedTrayWaiting = urgentCount;
    lastSyncedTrayDone = snap.doneCount;
    void invoke("set_tray_attention_count", {
      waitingCount: urgentCount,
      doneCount: snap.doneCount,
    }).catch(() => {});
  }
}

function emit() {
  snapshot = buildSnapshot();
  syncNativeIndicators(snapshot);
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): AttentionSnapshot {
  return snapshot;
}

export function useAttentionStore(): AttentionSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function getAttentionSnapshot(): AttentionSnapshot {
  return snapshot;
}

export function getSessionAttention(sessionId: string): AttentionEntry | null {
  return entries.get(sessionId) ?? null;
}

export function getWorkingDurationMs(sessionId: string): number {
  const cur = entries.get(sessionId);
  if (!cur?.workingStartedAt) return 0;
  return Math.max(0, Date.now() - cur.workingStartedAt);
}

export function setAttentionNotificationMode(mode: AttentionNotificationMode) {
  if (notifyMode === mode) return;
  notifyMode = mode;
  safeStorageSetItem(STORAGE_NOTIFY_MODE_KEY, mode);
  emit();
}

export function markSessionWorking(sessionId: string, source: AttentionSource = "heuristic") {
  const now = Date.now();
  const prev = entries.get(sessionId);
  if (prev && prev.level === "working") return;
  // Never let heuristic PTY redraws overwrite an explicit hook-reported prompt,
  // and debounce brief (<4s) post-prompt status-bar refreshes for any needs_input.
  if (prev && prev.level === "needs_input" && source === "heuristic") {
    if (prev.source === "hook" || now - prev.since < 4_000) return;
  }
  entries.set(sessionId, {
    sessionId,
    level: "working",
    reason: null,
    since: now,
    source,
    workingStartedAt: prev?.workingStartedAt ?? now,
  });
  emit();
}

export function setSessionAttention(
  sessionId: string,
  level: AttentionLevel,
  opts?: {
    reason?: string | null;
    source?: AttentionSource;
    sessionName?: string | null;
    projectTitle?: string | null;
    isForegroundSession?: boolean;
    windowFocused?: boolean;
  },
) {
  const now = Date.now();
  const prev = entries.get(sessionId);
  const cleanReason = opts?.reason?.trim() ? opts.reason.trim().slice(0, 180) : null;
  const source = opts?.source ?? "heuristic";

  // Don't downgrade an unacknowledged `needs_input` or `error` to `done` unless explicitly cleared.
  if (
    level === "done" &&
    prev &&
    (prev.level === "needs_input" || prev.level === "error")
  ) {
    return;
  }

  // If the user is actively looking at this exact session in a focused window,
  // don't enqueue a low-priority `done` badge (still allow `needs_input` and `error`
  // when triggered via explicit hook/bell/OSC or keep working cleanly cleared).
  const userActivelyViewing = Boolean(opts?.isForegroundSession && opts?.windowFocused);
  if (level === "done" && userActivelyViewing) {
    if (prev && prev.level !== "idle") {
      entries.delete(sessionId);
      emit();
    }
    return;
  }

  if (level === "idle") {
    if (entries.delete(sessionId)) emit();
    return;
  }

  const unchanged =
    prev &&
    prev.level === level &&
    prev.reason === cleanReason &&
    prev.source === source;
  if (unchanged) return;

  entries.set(sessionId, {
    sessionId,
    level,
    reason: cleanReason,
    since: prev && prev.level === level ? prev.since : now,
    source,
    workingStartedAt: level === "working" ? (prev?.workingStartedAt ?? now) : null,
  });
  emit();

  // Desktop notification gating: never notify when user is already looking at this tab.
  if (!isActionableLevel(level) || userActivelyViewing) return;
  if (notifyMode === "off") return;
  if (notifyMode === "important" && level === "done") return;

  const prevNotif = lastNotified.get(sessionId);
  const isEscalation =
    prevNotif != null && LEVEL_PRIORITY[level] < LEVEL_PRIORITY[prevNotif.level];
  if (prevNotif && now - prevNotif.at < NOTIFY_COOLDOWN_MS && !isEscalation) return;
  lastNotified.set(sessionId, { at: now, level });

  // Session names, project titles, terminal text and stderr can all contain
  // private content. Keep those details inside the app, even in "all" mode.
  const body =
    level === "needs_input"
      ? "A session needs your input."
      : level === "error"
        ? "A session encountered an error."
        : "A session finished.";
  void invoke("send_desktop_notification", {
    title: "Agents UI",
    body,
    subtitle: null,
    sessionId,
  }).catch(() => {});
}

export function clearSessionAttention(
  sessionId: string,
  onlyIfLevels?: readonly AttentionLevel[],
) {
  const prev = entries.get(sessionId);
  if (!prev) return;
  if (onlyIfLevels && !onlyIfLevels.includes(prev.level)) return;
  entries.delete(sessionId);
  emit();
}

export function removeSessionAttention(sessionId: string) {
  lastNotified.delete(sessionId);
  if (entries.delete(sessionId)) {
    emit();
  }
}

export function dismissAllAttention() {
  let changed = false;
  for (const [id, entry] of Array.from(entries.entries())) {
    if (isActionableLevel(entry.level)) {
      entries.delete(id);
      changed = true;
    }
  }
  if (changed) emit();
}

// High-confidence interactive approval / prompt patterns for Tier 3 TUI fallback.
const NEEDS_INPUT_PATTERNS: readonly RegExp[] = [
  /\[(y\/n|Y\/n|y\/N|yes\/no)\]/i,
  /\((y\/n|Y\/n|y\/N|yes\/no)\)/i,
  /\b(do you want to|would you like to|shall i|approve|allow (this|once|always)|confirm|proceed\?)\b/i,
  /\b(press enter|enter to select|choose an option|select an option|waiting for (your )?(input|approval|confirmation))\b/i,
  /^(?:❯|›|>)\s*(?:1\.|yes|allow|approve)\b/i,
];

/**
 * Inspect the last ~15 visible terminal lines when an interactive TUI agent
 * transitions from working to quiet. Returns `{ needsInput, snippet }`.
 */
export function classifyTerminalNeedsInput(tailText: string): {
  needsInput: boolean;
  snippet: string | null;
} {
  if (!tailText) return { needsInput: false, snippet: null };
  const lines = tailText
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^[─━═\-_=•·]+$/.test(l));

  const tail = lines.slice(-15);
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const line = tail[i];
    if (NEEDS_INPUT_PATTERNS.some((re) => re.test(line))) {
      return { needsInput: true, snippet: line.slice(0, 140) };
    }
  }
  return { needsInput: false, snippet: tail[tail.length - 1]?.slice(0, 140) ?? null };
}
