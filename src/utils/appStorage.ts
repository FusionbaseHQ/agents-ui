// Safe browser localStorage helpers and full `--clear-data` key cleanup.
// Extracted from App.tsx to centralize storage keys and quota error handling.

export const AGENTS_UI_STORAGE_PREFIXES = ["agents-ui-", "agents_ui_"] as const;

let lastQuotaWarnAt = 0;
const QUOTA_WARN_COOLDOWN_MS = 30_000;

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: number };
  return (
    e.name === "QuotaExceededError" ||
    e.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    e.code === 22 ||
    e.code === 1014
  );
}

/**
 * Write to `localStorage` safely. If the browser storage quota is exceeded,
 * invokes `onQuotaError` (throttled to at most once every 30s) instead of
 * throwing or silently losing settings with no user visibility.
 */
export function safeStorageSetItem(
  key: string,
  value: string,
  onQuotaError?: (key: string) => void,
): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (err) {
    if (isQuotaExceededError(err) && onQuotaError) {
      const now = Date.now();
      if (now - lastQuotaWarnAt >= QUOTA_WARN_COOLDOWN_MS) {
        lastQuotaWarnAt = now;
        onQuotaError(key);
      }
    }
    return false;
  }
}

/**
 * Remove all persisted Agents UI keys from `localStorage` (both known static
 * keys and dynamic per-project keys such as width/view overrides, agent
 * settings/conversations/plans, shell defaults, and update notices).
 */
export function clearAllAgentsUiLocalStorage(extraKeys: readonly string[] = []): void {
  try {
    const keysToRemove = new Set<string>(extraKeys);
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (AGENTS_UI_STORAGE_PREFIXES.some((prefix) => k.startsWith(prefix))) {
        keysToRemove.add(k);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  } catch {
    // Best-effort: localStorage may be unavailable in restricted contexts.
  }
}
