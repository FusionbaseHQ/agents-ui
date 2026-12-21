import { useSyncExternalStore } from "react";

// The app shell owns the PTYs. Only views displaying activity subscribe.
let current: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function publishWorkingSessions(next: ReadonlySet<string>) {
  if (current.size === next.size && [...next].every(id => current.has(id))) return;
  current = next;
  for (const listener of listeners) listener();
}

export function subscribeWorkingSessions(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const workingSessions = () => current;
export const useWorkingSessions = () => useSyncExternalStore(subscribeWorkingSessions, workingSessions);
