// V1 of the lossless live stream. See src-tauri/src/pty/output.rs.
export const OUTPUT_VERSION = 1;
export type PtyChunk = { sequence: number; data: string; meaningful?: boolean; ops?: number[] };
export type Replay = {
  replay: PtyChunk[];
  replayThroughSequence: number;
  replayTruncated: boolean;
  /** The records after this sequence are waiting in the binary reader. */
  replayAfterSequence?: number;
};
type Cursor = { id: string; parsed: number; received?: number; foreground: boolean; packed?: boolean };
type RecordBatch = PtyChunk & { first?: number };
type Read = (cursors: Cursor[]) => Promise<ArrayBuffer | number[]>;

const NOTICE =
  "\r\n\x1b[33m[terminal output replay truncated; oldest output was discarded while the renderer was unavailable]\x1b[0m\r\n";

class Stream {
  attached = false;
  received = 0;
  parsed = 0;
  acknowledged = 0;
  recoverThrough = 0;
  recoveryRetry?: ReturnType<typeof setTimeout>;
  exit?: { through: number; apply(): void };
  wantRead = false;
  notified = false;
  // Only for packets that overtake the handshake, a binary read or a gap.
  pending = new Map<number, PtyChunk>();
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const READ_TIMEOUT_MS = 2000;

function decodeBatch(raw: ArrayBuffer | number[], cursors: Cursor[]) {
  const view = new DataView(Array.isArray(raw) ? Uint8Array.from(raw).buffer : raw);
  const batches: { index: number; more: boolean; chunks: RecordBatch[] }[] = [];
  let pos = 0;
  const u32 = () => { const n = view.getUint32(pos, true); pos += 4; return n; };
  while (pos < view.byteLength) {
    const index = u32();
    const flags = u32();
    const after = cursors[index]?.received;
    if (after == null) throw Error("Unexpected terminal stream");
    const chunks: RecordBatch[] = [];
    let previous = after;
    for (let count = flags & 0x7fffffff; count; count--) {
      const sequence = u32() + u32() * 0x100000000;
      const size = u32();
      const length = size & 0x3fffffff;
      const packed = size & 0x40000000;
      const packets = packed ? u32() : 1;
      if (!Number.isSafeInteger(sequence) || sequence !== previous + packets || !length ||
          (packed && (!cursors[index].packed || packets < 2 || packets > length || size >= 0x80000000))) {
        throw Error("Invalid terminal packet");
      }
      const data = decoder.decode(new Uint8Array(view.buffer, pos, length));
      pos += length;
      chunks.push(packed ? { first: previous + 1, sequence, data, meaningful: false }
        : { sequence, data, meaningful: size >= 0x80000000 });
      previous = sequence;
    }
    batches.push({ index, more: flags >= 0x80000000, chunks });
  }
  return batches;
}

export class TerminalDelivery {
  private streams = new Map<string, Stream>();
  private dirty = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private immediate?: object;
  private urgent = false;
  private flight?: { started: number; restore(): void };
  private watchdog?: ReturnType<typeof setTimeout>;
  private read?: Read;
  private running = false;
  private retryMs = 0;

  constructor(
    private deliver: (id: string, chunk: PtyChunk) => void,
    private foreground: (id: string) => boolean,
  ) {}

  private stream(id: string) {
    let stream = this.streams.get(id);
    if (!stream) this.streams.set(id, stream = new Stream());
    return stream;
  }

  start(read?: Read) {
    this.running = true;
    this.read = read;
    for (const [id, stream] of this.streams) {
      if (!stream.attached) continue;
      this.drain(id, stream);
      if (stream.parsed > stream.acknowledged) this.schedule(id, false);
    }
  }

  stop() {
    this.running = false;
    this.read = undefined;
    this.flight?.restore();
    this.flight = undefined;
    clearTimeout(this.watchdog);
    for (const stream of this.streams.values()) {
      if (stream.recoveryRetry === undefined) continue;
      clearTimeout(stream.recoveryRetry);
      stream.recoveryRetry = undefined;
      stream.wantRead = true;
    }
    this.retryMs = 0;
    this.dirty.clear();
    this.immediate = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  delete(id: string) {
    clearTimeout(this.streams.get(id)?.recoveryRetry);
    this.streams.delete(id);
    this.dirty.delete(id);
  }

  attached(id: string) { return this.streams.get(id)?.attached === true; }

  // React can dispose and remount a terminal in the same commit. Don't
  // transfer ownership of replay to the first, disposable xterm. Live
  // packets stay in the ordered stream until the surviving mount attaches.
  attachAfterMount(
    sessions: readonly { id: string; backendAttachment?: Replay }[],
    snapshots: Map<string, Replay>,
  ) {
    if (!sessions.some(s => s.backendAttachment && !this.attached(s.id))) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      for (const { id, backendAttachment } of sessions) {
        if (!backendAttachment || this.attached(id)) continue;
        this.attach(id, snapshots.get(id), backendAttachment);
        backendAttachment.replay.length = 0;
        snapshots.delete(id);
      }
    });
    return () => { cancelled = true; };
  }

  // An early exit can precede both attachment and the last parser callback.
  drained(id: string) {
    const stream = this.streams.get(id);
    return !!stream?.attached && stream.parsed === stream.received &&
      stream.parsed >= stream.recoverThrough && !stream.pending.size;
  }

  // Only an explicitly truncated replacement-renderer replay can cross a
  // sequence gap. Ordinary live traffic must fill the gap before advancing.
  attach(id: string, ...sources: (Replay | undefined)[]) {
    const stream = this.stream(id);
    let truncated = false;
    let through = 0;
    let deferredAfter = Infinity;
    for (const source of sources) {
      if (!source) continue;
      if (source.replayAfterSequence !== undefined && source.replayThroughSequence > stream.received) {
        stream.wantRead = true;
        stream.recoverThrough = Math.max(stream.recoverThrough, source.replayThroughSequence);
        deferredAfter = Math.min(deferredAfter, source.replayAfterSequence);
      }
      for (const chunk of source.replay) {
        if (chunk.sequence > stream.received && !stream.pending.has(chunk.sequence)) {
          stream.pending.set(chunk.sequence, chunk);
        }
      }
      if (source.replayTruncated) {
        truncated = true;
        through = Math.max(through, source.replayAfterSequence ?? source.replayThroughSequence);
      }
    }
    // A newer exit snapshot may have rolled past the start of an older
    // deferred replay. Its missing prefix is still in the stream or exit
    // tail and must not be discarded while that callback is in flight.
    through = Math.min(through, deferredAfter);
    if (truncated && through > stream.received) {
      const keys = [...stream.pending.keys()].filter(k => k <= through).sort((a, b) => a - b);
      for (const sequence of keys) {
        this.recoverGap(id, stream, sequence - 1);
        this.forward(id, stream, stream.pending.get(sequence)!);
        stream.pending.delete(sequence);
      }
      this.recoverGap(id, stream, through);
    }
    stream.attached = true;
    if (this.running) this.drain(id, stream);
  }

  private recoverGap(id: string, stream: Stream, through: number) {
    if (through <= stream.received) return;
    stream.received = through;
    if (!stream.notified) {
      stream.notified = true;
      this.deliver(id, { sequence: through, data: NOTICE, meaningful: false });
    } else {
      this.deliver(id, { sequence: through, data: "", meaningful: false });
    }
  }

  private forward(id: string, stream: Stream, chunk: PtyChunk) {
    stream.received = chunk.sequence;
    this.deliver(id, chunk);
  }

  private drain(id: string, stream: Stream) {
    while (stream.pending.size) {
      const next = stream.pending.get(stream.received + 1);
      if (!next) {
        stream.wantRead = true;
        break;
      }
      stream.pending.delete(next.sequence);
      this.forward(id, stream, next);
    }
    if (stream.wantRead && stream.parsed === stream.received) this.schedule(id, true);
  }

  accept(id: string, chunk: PtyChunk) {
    const stream = this.stream(id);
    if (!Number.isSafeInteger(chunk.sequence) || chunk.sequence <= stream.received) return;
    if (!this.running || !stream.attached || chunk.sequence !== stream.received + 1) {
      stream.pending.set(chunk.sequence, chunk);
      if (this.running && stream.attached) this.ready(id);
      return;
    }
    this.forward(id, stream, chunk);
    if (stream.pending.size) this.drain(id, stream);
  }

  ready(id: string) {
    const stream = this.stream(id);
    stream.wantRead = true;
    if (stream.attached && stream.parsed === stream.received) this.schedule(id, true);
  }

  recover(id: string, through: number) {
    const stream = this.stream(id);
    if (through > stream.received) {
      stream.recoverThrough = Math.max(stream.recoverThrough, through);
      this.ready(id);
    }
  }

  // An exit event can overtake both the last direct event and a binary
  // response. Read missing data immediately and keep the last xterm alive
  // through its parser callback, including async escape handlers.
  end(id: string, through: number, apply: () => void) {
    this.recover(id, through);
    const stream = this.stream(id);
    // A shell may finish before the create/restore call has returned. Save
    // its exit state immediately. The pending read starts on attachment.
    if (!stream.attached || stream.parsed >= through) apply();
    else stream.exit = { through, apply };
  }

  parsed(id: string, through: number) {
    const stream = this.streams.get(id);
    if (!stream || through <= stream.parsed || through > stream.received) return;
    stream.parsed = through;
    const exit = stream.exit;
    this.schedule(id, !!exit || (stream.wantRead && stream.parsed === stream.received));
    if (exit && through >= exit.through) {
      stream.exit = undefined;
      exit.apply();
    }
  }

  private schedule(id: string, urgent: boolean) {
    if (!this.read) return;
    this.dirty.add(id);
    if (this.flight) {
      // Rust re-announces uncredited data after two seconds, even at a
      // quiet prompt. A WebKit reply lost across sleep must not stall every
      // other PTY. Expire the request only on new work, without polling.
      if (performance.now() - this.flight.started < READ_TIMEOUT_MS) return;
      clearTimeout(this.watchdog);
      this.flight.restore();
      this.flight = undefined;
    }
    if (this.immediate) return;
    // macOS may coalesce a 0 ms timer to seconds when the main window is
    // occluded. Batch this turn's credits and issue one asynchronous IPC
    // read. Keep actual retries on their backoff timer.
    if (!this.retryMs && typeof document !== "undefined" && document.hidden) {
      clearTimeout(this.timer);
      this.timer = undefined;
      const request = this.immediate = {};
      queueMicrotask(() => {
        if (this.immediate !== request) return;
        this.immediate = undefined;
        void this.flush();
      });
      return;
    }
    if (this.timer !== undefined && (this.urgent || !urgent || this.retryMs)) return;
    this.urgent = urgent;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.retryMs || (urgent ? 0 : 24));
  }

  private async flush() {
    const read = this.read;
    if (!read || this.flight || !this.dirty.size) return;
    const cursors: Cursor[] = [];
    const streams: Stream[] = [];
    const ids = [...this.dirty].sort((a, b) => Number(this.foreground(b)) - Number(this.foreground(a)));
    this.dirty.clear();
    for (const id of ids) {
      const stream = this.streams.get(id)!;
      const { parsed } = stream;
      // Acknowledge earlier packets even while a later one is parsing.
      // Limit each read to one parser window ahead of the actual mirror.
      const pull = stream.wantRead && parsed === stream.received;
      if (pull) stream.wantRead = false;
      else if (parsed <= stream.acknowledged) continue;
      const cursor: Cursor = { id, parsed, received: pull ? parsed : undefined, foreground: this.foreground(id) };
      if (pull && parsed < stream.recoverThrough) cursor.packed = true;
      cursors.push(cursor);
      streams.push(stream);
    }
    if (!cursors.length) return;
    const flight = {
      started: performance.now(),
      restore: () => {
        for (const [index, { id, received }] of cursors.entries()) {
          if (this.streams.get(id) !== streams[index]) continue;
          if (received !== undefined) streams[index].wantRead = true;
          this.dirty.add(id);
        }
      },
    };
    this.flight = flight;
    // A replacement renderer may be paging in a quiet terminal with no
    // emitter wakeup pending at all. Bound each actual request, including
    // a reply that never resolves. There is no timer on an idle stream.
    this.watchdog = setTimeout(() => {
      if (this.flight !== flight) return;
      flight.restore();
      this.flight = undefined;
      const next = this.dirty.values().next();
      if (!next.done) this.schedule(next.value, true);
    }, READ_TIMEOUT_MS);
    try {
      const raw = await read(cursors);
      if (this.flight !== flight) return;
      for (const { index, more, chunks } of decodeBatch(raw, cursors)) {
        const { id } = cursors[index];
        const stream = streams[index];
        if (this.streams.get(id) !== stream) continue;
        for (const chunk of chunks) {
          if (chunk.first === undefined) {
            this.accept(id, chunk);
            continue;
          }
          if (chunk.sequence <= stream.received) continue;
          // A direct event or overlapping adoption can win the race with
          // a page. Only Rust has the byte offsets for a partial retry.
          if (chunk.first !== stream.received + 1) {
            this.ready(id);
            break;
          }
          for (const seq of stream.pending.keys()) if (seq <= chunk.sequence) stream.pending.delete(seq);
          this.forward(id, stream, chunk);
          if (stream.pending.size) this.drain(id, stream);
        }
        if (more) this.ready(id);
      }
      cursors.forEach(({ id, parsed, received }, i) => {
        const stream = streams[i];
        stream.acknowledged = parsed;
        // A reply cut exactly between streams is still valid binary. A quiet
        // replay (including an exited PTY) has no future producer to wake it.
        // Retry only that incomplete stream, leaving interactive reads alone.
        if (received === undefined || stream.received >= stream.recoverThrough ||
            stream.wantRead || this.streams.get(id) !== stream || stream.recoveryRetry !== undefined) return;
        stream.recoveryRetry = setTimeout(() => {
          stream.recoveryRetry = undefined;
          if (stream.received < stream.recoverThrough) this.ready(id);
        }, 250);
      });
      this.retryMs = 0;
    } catch (error) {
      if (this.flight !== flight) return;
      // Cumulative ACKs and cursor-based reads make retries idempotent.
      if (!this.retryMs) console.warn("Retrying terminal output delivery", error);
      this.retryMs = Math.min(1000, this.retryMs * 2 || 50);
      flight.restore();
    } finally {
      if (this.flight === flight) {
        clearTimeout(this.watchdog);
        this.flight = undefined;
        const next = this.dirty.values().next();
        if (!next.done) this.schedule(next.value, true);
      }
    }
  }
}
