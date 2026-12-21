import type { SshHistoryEntry } from "../components/modals/SshManagerModal";
import type { VncHistoryEntry } from "../vnc/vncTypes";

export const connectionHistoryLimit = 10;

type Entry = Record<string, unknown> & { host: string; connectedAt: number };

// Restore usable entries individually. A malformed item must not break the
// connection picker or get copied wholesale into a later storage update.
function readHistory<T>(key: string, entry: (value: Entry) => T | undefined): T[] {
  const valid: T[] = [];
  try {
    const values: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(values)) return valid;
    for (const value of values) {
      if (!value || typeof value.host !== "string" || !value.host.trim() || !Number.isFinite(value.connectedAt)) continue;
      const parsed = entry(value);
      if (parsed) valid.push(parsed);
      if (valid.length === connectionHistoryLimit) break;
    }
  } catch { /* Missing or inaccessible cache. */ }
  return valid;
}

export function readSshHistory(key: string) {
  return readHistory<SshHistoryEntry>(key, ({ host, connectedAt, command, persistent }) => {
    if (typeof command !== "string" || !command.trim()) return;
    return { host, connectedAt, command, persistent: persistent === true };
  });
}

export function readVncHistory(key: string) {
  return readHistory<VncHistoryEntry>(key, ({
    host, port, sshTarget, tls, username, credentialId, trustedCertFingerprint, connectedAt,
  }) => {
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
        (tls != null && typeof tls !== "boolean") ||
        (sshTarget != null && typeof sshTarget !== "string") ||
        (username != null && typeof username !== "string") ||
        (credentialId != null && typeof credentialId !== "string") ||
        (trustedCertFingerprint != null && typeof trustedCertFingerprint !== "string")) return;
    return { host, port, sshTarget, tls: tls === true, username, credentialId, trustedCertFingerprint, connectedAt };
  });
}
