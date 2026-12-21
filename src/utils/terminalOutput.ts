// xterm accepts strings. These limits count UTF-16 code units, including
// both halves of a surrogate pair. Foreground panes always drain first.
const HIDDEN_PER_SESSION = 64 * 1024;
const HIDDEN_PER_FRAME = 256 * 1024;
export const FOREGROUND_PER_SLICE = 128 * 1024;
const PARSER_WINDOW = 128 * 1024;
const BLOCK = 64 * 1024;

type Segment = { text: string; through?: number };
type Buffer = { chunks: Segment[]; length: number; ops?: number[]; drained?: (() => void)[] };
type Dispatch = (id: string, text: string, ops?: number[], through?: number) => void;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

type Writable = {
  write(data: string, parsed?: () => void): void;
  options?: { allowProposedApi?: boolean };
  markers?: readonly unknown[];
};

// Text handed to each terminal that xterm has not parsed yet.
type Parser = { pending: number; onSpace?: () => void };
const parsers = new WeakMap<Writable, Parser>();

function release(parser: Parser, length: number) {
  parser.pending -= length;
  if (parser.pending < PARSER_WINDOW && parser.onSpace) {
    const wake = parser.onSpace;
    parser.onSpace = undefined;
    wake();
  }
}

// xterm 5 is the input, accessibility and scrollback mirror. Use its own
// dispatchers for the actions already decoded in Rust. Never bypass custom
// handlers, async sequences, OSC, private modes or a partial escape. Keep
// this optional adapter isolated so an xterm update can fall back to write.
type Params = { reset(): void; addParam(value: number): void };
type Mirror = {
  _parser: {
    currentState: number; initialState: number; precedingCodepoint: number;
    _params: Params;
    _executeHandlers: Record<number, () => void>;
    _csiHandlers: Record<number, ((params: Params) => void)[]>;
    _printHandler(data: Uint32Array, start: number, end: number): void;
  };
  _stringDecoder: { decode(text: string, buffer: Uint32Array): number; _interim: number };
  _parseBuffer: Uint32Array;
  _dirtyRowTracker: { clearRange(): void; start: number; end: number };
  _onCursorMove: { fire(): void };
  _onRequestRefreshRows: { fire(start: number, end: number): void };
  _activeBuffer: { x: number; y: number };
};

function mirrorFor(term: Writable, ops: number[], length: number): Mirror | undefined {
  const core = (term as { _core?: { _inputHandler?: Mirror; _writeBuffer?: { _pendingData: number } } })._core;
  const input = core?._inputHandler;
  const parser = input?._parser;
  if (!input || !parser || !input._stringDecoder?.decode || !input._parseBuffer ||
      !input._dirtyRowTracker?.clearRange || !input._onCursorMove?.fire || !input._onRequestRefreshRows?.fire ||
      !input._activeBuffer || !parser._printHandler || !parser._params?.reset || !parser._params?.addParam ||
      parser.initialState !== 0 || parser.currentState !== 0 ||
      input._stringDecoder._interim !== 0 || core?._writeBuffer?._pendingData !== 0) return;
  let span = 0;
  for (let i = 0; i < ops.length;) {
    const code = -ops[i++];
    if (!Number.isSafeInteger(code) || !code) return;
    if (code < 0) { span -= code; continue; }
    if (code < 32) {
      if (typeof parser._executeHandlers?.[code] !== "function") return;
      span++;
    } else {
      if (parser._csiHandlers?.[code]?.length !== 1) return;
      const count = ops[i + 1];
      if (!Number.isInteger(count) || count < 1 || count > 32 || i + 2 + count > ops.length || !(ops[i] >= 3)) return;
      span += ops[i];
      i += 2 + count;
    }
  }
  // PTY runs count scalars, JS string lengths count UTF-16 code units.
  return span <= length && span * 2 >= length ? input : undefined;
}

function applyActions(input: Mirror, text: string, ops: number[]) {
  const parser = input._parser;
  const dirty = input._dirtyRowTracker;
  const { x, y } = input._activeBuffer;
  if (input._parseBuffer.length < text.length) input._parseBuffer = new Uint32Array(text.length);
  const data = input._parseBuffer;
  input._stringDecoder.decode(text, data);
  dirty.clearRange();
  let at = 0;
  for (let i = 0; i < ops.length;) {
    const op = ops[i++];
    if (op > 0) {
      parser._printHandler(data, at, at + op);
      at += op;
      continue;
    }
    const code = -op;
    if (code < 32) {
      parser._executeHandlers[code]();
      at++;
    } else {
      at += ops[i++];
      const count = ops[i++];
      const params = parser._params;
      params.reset();
      for (let n = 0; n < count; n++) params.addParam(ops[i++]);
      parser._csiHandlers[code][0](params);
    }
    parser.precedingCodepoint = 0;
  }
  if (input._activeBuffer.x !== x || input._activeBuffer.y !== y) input._onCursorMove.fire();
  input._onRequestRefreshRows.fire(dirty.start, dirty.end);
}

// xterm checks its parser time limit between writes. Queue the whole stream
// immediately, but give it a chance to yield while replaying a large backlog.
export function writeTerminalText(term: Writable, text: string, ops?: number[], parsed?: () => void): void {
  let state = parsers.get(term);
  if (!state) parsers.set(term, state = { pending: 0 });
  const parser = state;
  // Trimming one line notifies every active xterm marker. A 64 KiB write
  // full of short lines could otherwise monopolize WebKit for hundreds of
  // milliseconds. xterm checks its own time budget between writes.
  let block = BLOCK;
  if (text.length > 512) {
    const markers = term.options?.allowProposedApi ? term.markers?.length ?? 0 : 0;
    if (markers > 16) block = Math.max(512, Math.floor(1024 * 1024 / markers));
    if (block > 4096 && text.length > 4096 && text.includes("\x1b]133;")) block = 4096;
  }
  if (ops?.length && text.length <= block) {
    const input = mirrorFor(term, ops, text.length);
    if (input) {
      parser.pending += text.length;
      // Only other complete action barriers can precede this one. If a
      // normal write is pending, let xterm own the whole sequence, including
      // pausing for any async protocol handler and ordering its callbacks.
      term.write("", () => {
        try { applyActions(input, text, ops); }
        finally { release(parser, text.length); }
        parsed?.();
      });
      return;
    }
  }
  const write = (part: string, done?: () => void) => {
    parser.pending += part.length;
    term.write(part, () => {
      release(parser, part.length);
      done?.();
    });
  };
  let start = 0;
  while (text.length - start > block) {
    let end = start + block;
    if (isHighSurrogate(text.charCodeAt(end - 1))) end--;
    write(text.slice(start, end));
    start = end;
  }
  // A completely filtered packet is still an ordered acknowledgement.
  if (start < text.length || parsed) write(start ? text.slice(start) : text, parsed);
}

export function isTerminalBehind(term: Writable): boolean {
  return (parsers.get(term)?.pending ?? 0) >= PARSER_WINDOW;
}

// Credits live in Rust. Never evict unparsed VT bytes here, even when the
// renderer is asleep or a new window has not mounted yet.
export class TerminalOutputQueue {
  private readonly pending = new Map<string, Buffer>();
  private channel?: MessageChannel;
  private task?: () => void;

  // Hidden WKWebViews suspend animation frames and can clamp timers to
  // seconds. One posted task per bounded pass still yields between slices
  // and lets xterm run its normal asynchronous handlers. Idle queues sleep.
  postHiddenPass(run: () => void) {
    if (typeof MessageChannel === "undefined") return;
    if (!this.channel) {
      this.channel = new MessageChannel();
      this.channel.port1.onmessage = () => {
        const next = this.task;
        this.task = undefined;
        next?.();
      };
    }
    if (!this.task) this.channel.port2.postMessage(null);
    this.task = run;
  }

  get size() { return this.pending.size; }
  has(id: string) { return this.pending.has(id); }
  hasWritable(registry: ReadonlyMap<string, { term: Writable }>, wake: () => void) {
    for (const id of this.pending.keys()) {
      const entry = registry.get(id);
      if (!entry) continue;
      const parser = parsers.get(entry.term);
      if (!parser || parser.pending < PARSER_WINDOW) return true;
      // An async xterm handler can stay paused indefinitely. Let the
      // parser wake its queue once instead of polling on every frame.
      parser.onSpace = wake;
    }
    return false;
  }
  clear() {
    this.pending.clear();
    this.task = undefined;
    this.channel?.port1.close();
    this.channel?.port2.close();
    this.channel = undefined;
  }
  delete(id: string) { this.pending.delete(id); }

  // Put an xterm barrier after queued output without dumping the entire
  // backlog into xterm's write buffer at once.
  afterDrain(id: string, callback: () => void) {
    const buffer = this.pending.get(id);
    if (!buffer) callback();
    else (buffer.drained ??= []).push(callback);
  }

  push(id: string, text: string, ops?: number[], through?: number): void {
    if (!text && through === undefined) return;
    let buffer = this.pending.get(id);
    if (!buffer) {
      buffer = { chunks: [], length: 0, ops };
      this.pending.set(id, buffer);
    } else if (buffer.ops && ops && buffer.length + text.length <= BLOCK && buffer.ops.length + ops.length <= 8192) {
      buffer.ops.push(...ops);
    } else {
      buffer.ops = undefined;
    }
    const last = buffer.chunks[buffer.chunks.length - 1];
    if (last && last.text.length + text.length <= BLOCK) {
      last.text += text;
      last.through = through ?? last.through;
    } else buffer.chunks.push({ text, through });
    buffer.length += text.length;
  }

  private drain(id: string, buffer: Buffer, limit: number, write: Dispatch): number {
    const chunks = buffer.chunks;
    let text = "";
    let through: number | undefined;
    const ops = buffer.length <= limit ? buffer.ops : undefined;
    let used = 0;
    for (const chunk of chunks) {
      let count = limit - text.length;
      if (chunk.text.length > count) {
        if (isHighSurrogate(chunk.text.charCodeAt(count - 1))) count--;
        text += chunk.text.slice(0, count);
        chunk.text = chunk.text.slice(count);
        break;
      }
      text += chunk.text;
      through = chunk.through ?? through;
      used++;
    }
    const done = used === chunks.length;
    if (done) this.pending.delete(id);
    else {
      if (used) chunks.splice(0, used);
      buffer.length -= text.length;
      buffer.ops = undefined;
    }
    if (through !== undefined) write(id, text, ops, through);
    else if (text) write(id, text, ops);
    if (done) buffer.drained?.forEach(fn => fn());
    return text.length;
  }

  flush(
    active: string | null,
    secondary: string | null,
    write: Dispatch,
    isBehind: (id: string) => boolean = () => false,
    betweenFrames = false,
  ): void {
    for (const id of [active, secondary]) {
      if (!id) continue;
      const buffer = this.pending.get(id);
      if (buffer && !isBehind(id)) this.drain(id, buffer, FOREGROUND_PER_SLICE, write);
    }

    // Reserve room for every waiting terminal so a busy first tab cannot
    // starve later ones. Leave any remainder in place for the next slice.
    let remaining = this.pending.size;
    let budget = betweenFrames ? HIDDEN_PER_FRAME / 2 : HIDDEN_PER_FRAME;
    for (const [id, buffer] of this.pending) {
      const limit = Math.min(HIDDEN_PER_SESSION, Math.floor(budget / remaining));
      remaining--;
      if (id === active || id === secondary || isBehind(id)) continue;
      budget -= this.drain(id, buffer, limit, write);
    }
  }
}
