import type { IBuffer } from "xterm";

type Entry = { id: string; subtitle?: string; terminalMatch?: string };
type Group<T> = { label: string; items: T[] };
type Row<T> = { item: T; index: number; top: number; height: number };
export const GROUP_LABEL = 22;

// Titles, subtitles and terminal matches each occupy one line. Keep exact
// offsets for keyboard navigation even when an option isn't mounted.
export function layoutResults<T extends Entry>(groups: Group<T>[]) {
  const rows: Row<T>[] = [];
  let top = 0;
  const sections = groups.map(group => {
    const start = top;
    top += GROUP_LABEL;
    const items = group.items.map(item => {
      const height = 30 + (item.subtitle ? 14 : 0) + (item.terminalMatch ? 14 : 0);
      const row = { item, index: rows.length, top, height };
      rows.push(row);
      top += height;
      return row;
    });
    const height = top - start;
    top += 8; // group spacing
    return { label: group.label, items, start, height };
  });
  return { sections, rows };
}

export function visibleResults<T>(items: Row<T>[], scrollTop: number, selected: Row<T> | undefined) {
  // 400px viewport plus a margin for fast scrolling in either direction.
  if (!items.length) return [];
  let start = 0, end = items.length;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (items[mid].top + items[mid].height < scrollTop - 200) start = mid + 1;
    else end = mid;
  }
  while (end < items.length && items[end].top < scrollTop + 600) end++;
  const rows = items.slice(start, end);
  // The combobox active descendant should also exist during pointer scroll.
  if (selected && items[selected.index - items[0].index] === selected) {
    if (selected.index < items[0].index + start) rows.unshift(selected);
    if (selected.index >= items[0].index + end) rows.push(selected);
  }
  return rows;
}

export type HistoryMatches = Record<string, string | null>;
type Snapshot = { text: string; lower: string };
export type PaletteCache = Map<string, Snapshot>;

// Keep the fallback aligned with the native index. translateToString alone
// includes concealed cells, and a wide glyph at a wrap may leave an empty
// spacer at the end of the preceding row. Reuse one public xterm cell.
export function visibleHistory(buffer: IBuffer): string {
  const cell = buffer.getNullCell();
  const parts: string[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    if (row && !line.isWrapped) parts.push("\n");
    let text = "", spaces = 0;
    for (let x = 0; x < line.length; x++) {
      if (!line.getCell(x, cell) || !cell.getWidth()) continue;
      const chars = cell.isInvisible() ? " " : cell.getChars();
      if (!chars) { spaces++; continue; }
      if (spaces) { text += " ".repeat(spaces); spaces = 0; }
      text += chars;
    }
    parts.push(text);
  }
  return parts.join("");
}

function find(snapshot: Snapshot, query: string) {
  const { text, lower } = snapshot;
  let match = lower.lastIndexOf(query);
  if (match < 0) return null;
  if (lower.length !== text.length) {
    // Case folding can expand a single scalar (for example U+0130).
    let offset = 0, original = 0;
    for (const char of text) {
      offset += char.toLowerCase().length;
      if (offset > match) break;
      original += char.length;
    }
    match = original;
  }
  let start = Math.max(0, match - 30);
  let end = Math.min(text.length, match + query.length + 30);
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
  const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
  return (start ? "…" : "") + snippet + (end < text.length ? "…" : "");
}

// Nested timers can be clamped to a whole display interval by WebKit.
function yieldToInput() {
  return new Promise<void>(resolve => {
    if (typeof MessageChannel === "undefined") { setTimeout(resolve, 0); return; }
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

// Missing native histories include old, recovered and web-only terminals.
// Snapshot a terminal in one turn so output can't move its rows mid-read.
// Yield between sessions and abandon superseded work before the next scan.
export async function searchHistories(
  ids: string[], query: string,
  native: ((ids: string[], query: string) => Promise<HistoryMatches>) | undefined,
  getText: ((id: string) => string) | undefined,
  cache: PaletteCache,
  current: () => boolean,
  publish: (results: HistoryMatches, complete: boolean) => void,
) {
  const results: HistoryMatches = Object.create(null);
  if (native) {
    // The Rust command bounds a request to 512 terminals.
    for (let first = 0; first < ids.length && current(); first += 512) {
      try { Object.assign(results, await native(ids.slice(first, first + 512), query)); }
      catch { /* use the same mounted buffers on older backends */ }
    }
  }
  if (!current()) return;
  if (getText) {
    const missing = ids.filter(id => !Object.prototype.hasOwnProperty.call(results, id));
    if (missing.length && missing.length < ids.length) publish({ ...results }, false);
    const lower = query.toLowerCase();
    let deadline = performance.now() + 2;
    let publishAt = 0;
    let changed = false;
    for (const id of missing) {
      if (performance.now() >= deadline) {
        if (changed && performance.now() >= publishAt) {
          publish({ ...results }, false);
          publishAt = performance.now() + 45;
          changed = false;
        }
        await yieldToInput();
        if (!current()) return;
        deadline = performance.now() + 2;
      }
      let snapshot = cache.get(id);
      if (!snapshot) {
        let text: string;
        try { text = getText(id); }
        catch {
          // A tab can be disposed while a previous slice yields. Don't
          // abandon every other session or cache a failed read.
          results[id] = null;
          continue;
        }
        snapshot = { text, lower: text.toLowerCase() };
        if (text) cache.set(id, snapshot);
      }
      results[id] = find(snapshot, lower);
      changed ||= results[id] !== null;
    }
  }
  if (current()) publish(results, true);
}
