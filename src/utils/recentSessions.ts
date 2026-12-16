export type RecentSessionKey = { projectId: string; persistId: string; temporary?: true; dismissed?: true };

type Session = {
  id: string;
  projectId: string;
  persistId: string;
  temporary?: unknown;
  closing?: boolean;
  exited?: boolean;
  connectionState?: string;
};

export const MAX_RECENT_TABS = 8;
const HISTORY_LIMIT = 50;

export function sessionKey(session: Pick<Session, "projectId" | "persistId">): string {
  // Keep the same slot if a reconnect gives the terminal a new PTY id.
  return JSON.stringify([session.projectId, session.persistId]);
}

export function canSwitchTo(session: Session): boolean {
  return !session.closing && !session.exited &&
    session.connectionState !== "disconnected" && session.connectionState !== "reconnecting";
}

export function rememberSession(history: RecentSessionKey[], session: Session): RecentSessionKey[] {
  const { projectId, persistId } = session;
  const matches = (item: RecentSessionKey) => item.projectId === projectId && item.persistId === persistId;
  if (history.length && matches(history[0])) return history;
  const entry: RecentSessionKey = { projectId, persistId };
  if (session.temporary) entry.temporary = true;
  // Temporary terminals never evict a saved entry.
  let saved = 0;
  let temporary = 0;
  return [entry, ...history.filter((item) => !matches(item))]
    .filter((item) => item.temporary ? ++temporary <= HISTORY_LIMIT : ++saved <= HISTORY_LIMIT);
}

export function savedRecents(history: RecentSessionKey[]): RecentSessionKey[] {
  return history.filter((item) => !item.temporary && item.projectId);
}

// Dismissal is presentation state only. The tray and Ctrl+Tab keep the full history.
export function setRecentTabDismissed(
  history: RecentSessionKey[], target: Pick<Session, "projectId" | "persistId">, dismissed: boolean,
): RecentSessionKey[] {
  const index = history.findIndex((item) =>
    item.projectId === target.projectId && item.persistId === target.persistId);
  if (index < 0 || Boolean(history[index].dismissed) === dismissed) return history;
  const next = history.slice();
  const entry = { ...next[index] };
  if (dismissed) entry.dismissed = true;
  else delete entry.dismissed;
  next[index] = entry;
  return next;
}

export function visibleRecentTabs<T extends Session>(sessions: T[], history: RecentSessionKey[]): T[] {
  const dismissed = new Set(history.filter((item) => item.dismissed).map(sessionKey));
  return dismissed.size ? sessions.filter((s) => !dismissed.has(sessionKey(s))) : sessions;
}

/** Only a focus change updates history. A background restore just resolves an existing key. */
export function resolveRecents<T extends Session>(
  sessions: readonly T[], history: RecentSessionKey[], activeId: string | null,
): T[] {
  const byKey = new Map<string, T>();
  const result: T[] = [];
  for (const session of sessions) {
    if (session.closing) continue;
    // Include the active disconnected terminal for reconnect.
    if (session.id === activeId) result.push(session);
    else if (canSwitchTo(session)) byKey.set(sessionKey(session), session);
  }
  for (const item of history) {
    const key = sessionKey(item);
    const session = byKey.get(key);
    if (!session) continue;
    result.push(session);
    byKey.delete(key);
  }
  return result;
}

/** Recency determines membership. Keep surviving tabs under the same mouse positions. */
export function recentSlots(previous: readonly string[], recent: readonly string[], capacity: number): string[] {
  const eligible = recent.slice(0, Math.min(capacity, MAX_RECENT_TABS));
  const missing = new Set(eligible);
  const kept = previous.slice(0, eligible.length).map((key) => missing.delete(key) ? key : null);
  const replacements = [...missing];
  let index = 0;
  return eligible.map((_, slot) => kept[slot] ?? replacements[index++]);
}

export type RecentCycle = { order: string[]; selected: string };

export function cycleRecent(
  cycle: RecentCycle | null, liveIds: string[], activeId: string | null, step: 1 | -1,
): RecentCycle | null {
  // A held Control key traverses a snapshot. Ignore arrivals until it is released.
  const order = cycle?.order ?? liveIds;
  const current = cycle?.selected ?? activeId;
  const start = current ? order.indexOf(current) : -1;
  const offset = start === -1 && step < 0 ? 0 : start;
  const live = new Set(liveIds);
  for (let i = 1; i <= order.length; i++) {
    const selected = order[(offset + i * step + order.length) % order.length];
    if (live.has(selected)) return { order, selected };
  }
  return null;
}
