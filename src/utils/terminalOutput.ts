// xterm accepts strings. These limits count UTF-16 code units, including
// both halves of a surrogate pair. Foreground panes always drain first.
const HIDDEN_PER_SESSION = 32 * 1024;
const HIDDEN_PER_FRAME = 256 * 1024;
const MAX_DEFERRED = 4 * 1024 * 1024;
const BLOCK = 64 * 1024;

type Buffer = { chunks: string[]; length: number };

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

type Writable = { write(data: string, parsed?: () => void): void };

// Text handed to each terminal that xterm has not parsed yet.
const unparsed = new WeakMap<Writable, number>();

// xterm checks its parser time limit between writes. Queue the whole stream
// immediately, but give it a chance to yield while replaying a large backlog.
export function writeTerminalText(term: Writable, text: string): void {
  const write = (part: string) => {
    unparsed.set(term, (unparsed.get(term) ?? 0) + part.length);
    term.write(part, () => unparsed.set(term, unparsed.get(term)! - part.length));
  };
  let start = 0;
  while (text.length - start > BLOCK) {
    let end = start + BLOCK;
    if (isHighSurrogate(text.charCodeAt(end - 1))) end--;
    write(text.slice(start, end));
    start = end;
  }
  if (start < text.length) write(start ? text.slice(start) : text);
}

// xterm throws away new output once 50M characters are waiting. Hidden windows
// parse slowly, so hold text in the bounded queue well before that.
export function isTerminalBehind(term: Writable): boolean {
  return (unparsed.get(term) ?? 0) > MAX_DEFERRED;
}

// Bound every terminal, since WebKit suspends animation frames for a hidden
// window too. Drop whole old blocks when possible to avoid copying the tail.
function trimOldest(buffer: Buffer): void {
  while (buffer.length > MAX_DEFERRED && buffer.chunks[0].length <= buffer.length - MAX_DEFERRED) {
    buffer.length -= buffer.chunks.shift()!.length;
  }
  if (buffer.length > MAX_DEFERRED) {
    const text = buffer.chunks[0];
    let start = buffer.length - MAX_DEFERRED;
    if (isHighSurrogate(text.charCodeAt(start - 1))) start++;
    if (start === text.length) buffer.chunks.shift();
    else buffer.chunks[0] = text.slice(start);
    buffer.length -= start;
  }
}

function take(buffer: Buffer, limit: number): string {
  const chunks = buffer.chunks;
  if (buffer.length <= limit) {
    buffer.length = 0;
    return chunks.length === 1 ? chunks[0] : chunks.join("");
  }
  let text = "";
  while (text.length < limit) {
    const head = chunks[0];
    let count = limit - text.length;
    if (head.length <= count) {
      text += chunks.shift()!;
      continue;
    }
    if (isHighSurrogate(head.charCodeAt(count - 1))) count--;
    text += head.slice(0, count);
    chunks[0] = head.slice(count);
    break;
  }
  buffer.length -= text.length;
  return text;
}

export class TerminalOutputQueue {
  private readonly pending = new Map<string, Buffer>();

  get size() { return this.pending.size; }
  clear() { this.pending.clear(); }
  delete(id: string) { this.pending.delete(id); }

  /** Remove and return everything waiting for one terminal. */
  take(id: string): string {
    const buffer = this.pending.get(id);
    this.pending.delete(id);
    return buffer ? take(buffer, buffer.length) : "";
  }

  push(id: string, text: string): void {
    if (!text) return;
    let buffer = this.pending.get(id);
    if (!buffer) {
      buffer = { chunks: [], length: 0 };
      this.pending.set(id, buffer);
    }
    const chunks = buffer.chunks;
    const last = chunks.length - 1;
    if (last >= 0 && chunks[last].length + text.length <= BLOCK) chunks[last] += text;
    else chunks.push(text);
    buffer.length += text.length;
    trimOldest(buffer);
  }

  flush(
    active: string | null,
    secondary: string | null,
    write: (id: string, text: string) => void,
    isBehind: (id: string) => boolean = () => false,
  ): void {
    const drain = (id: string | null) => {
      if (id && this.pending.has(id) && !isBehind(id)) write(id, this.take(id));
    };
    drain(active);
    drain(secondary);

    // Reserve room for every waiting terminal so a busy first tab cannot
    // starve later ones. Leave any remainder in place for the next frame.
    let remaining = this.pending.size;
    let budget = HIDDEN_PER_FRAME;
    for (const [id, buffer] of this.pending) {
      const limit = Math.min(HIDDEN_PER_SESSION, Math.floor(budget / remaining));
      remaining--;
      if (isBehind(id)) continue;
      const text = take(buffer, limit);
      if (!buffer.length) this.pending.delete(id);
      budget -= text.length;
      if (text) write(id, text);
    }
  }
}
