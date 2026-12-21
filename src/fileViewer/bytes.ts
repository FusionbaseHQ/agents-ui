// Shared byte helpers for the file viewers. Range reads now return raw bytes
// (tauri::ipc::Response → ArrayBuffer), so there is no base64 to decode; this
// just concatenates the chunks a viewer accumulates.

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function formatBytes(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "";
  if (value < 1024) return `${value} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let n = value / 1024;
  let idx = 0;
  while (n >= 1024 && idx < units.length - 1) {
    n /= 1024;
    idx += 1;
  }
  return `${n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${units[idx]}`;
}
