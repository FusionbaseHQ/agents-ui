export type InputSource = "user" | "ui" | "system";

export type Submit = {
  delayMs?: number;
  enters?: number;
  canSubmit?: () => boolean;
};

type Pending = {
  data: string;
  source: InputSource;
  submit?: Submit;
  done: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
};

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Tauri schedules commands independently. Keep one operation in flight per
 * PTY, including any delayed Enter that belongs to a prompt or replay.
 * Adjacent keystrokes share a write and completion while waiting.
 */
export class OrderedInput {
  private pending: Pending[] = [];
  private writing = false;

  constructor(
    private readonly send: (data: string, source: InputSource) => Promise<unknown>,
    private readonly idle?: () => void,
    private readonly submitNative?: (data: string, source: InputSource, submit: Submit) => Promise<unknown> | undefined,
  ) {}

  /** Resolves once this input and anything before it has been sent. */
  write(data: string, source: InputSource, submit?: Submit): Promise<void> {
    const last = this.pending[this.pending.length - 1];
    if (!submit && !last?.submit && last?.source === source) {
      last.data += data;
      return last.done;
    }
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const done = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
    this.pending.push({ data, source, submit, done, resolve, reject });
    if (!this.writing) void this.drain();
    return done;
  }

  private async drain(): Promise<void> {
    this.writing = true;
    while (this.pending.length) {
      const { data, source, submit, resolve, reject } = this.pending.shift()!;
      try {
        // A reconnect can lose its destination before the delayed Enter.
        // Keep that cancellation check in the renderer that owns the tab.
        const submission = submit && !submit.canSubmit ? this.submitNative?.(data, source, submit) : undefined;
        if (submission) {
          await submission;
          resolve();
          continue;
        }
        if (data || !submit) await this.send(data, source);
        if (submit) {
          // Interactive CLIs distinguish a delayed Enter from a pasted newline.
          for (let i = 0; i < (submit.enters ?? 1); i++) {
            if (i || data) await delay(i ? 10 : submit.delayMs ?? 30);
            if (submit.canSubmit && !submit.canSubmit()) break;
            await this.send("\r", source);
          }
        }
        resolve();
      } catch (error) {
        // Never retry a possibly partial PTY write or submit a failed paste.
        reject(error);
      }
    }
    this.writing = false;
    this.idle?.();
  }
}

// Resize requests can be produced faster than a large scrollback can
// reflow. Preserve the final dimensions and never let a late old request
// overwrite them. Input and terminal protocol replies remain independent.
export class TerminalResizer {
  private pending?: { cols: number; rows: number };
  private busy = false;

  /** The resize transport handles errors before resolving. */
  constructor(private readonly send: (cols: number, rows: number) => Promise<unknown>) {}

  resize(cols: number, rows: number) {
    this.pending = { cols, rows };
    if (!this.busy) void this.drain();
  }

  private async drain() {
    this.busy = true;
    try {
      while (this.pending) {
        const { cols, rows } = this.pending;
        this.pending = undefined;
        await this.send(cols, rows);
      }
    } finally {
      this.busy = false;
    }
  }
}

// xterm reports these through onData as well: focus changes, mouse events and
// replies to cursor, device, mode, color and settings queries.
// Match exactly one reply at a time. A repeated OSC/DCS group can backtrack
// across earlier terminators when the final bytes are ordinary input.
const REPORT = new RegExp(
  "(?:" + [
    "\\x1b\\[[IO]",
    "\\x1b\\[<[\\d;]+[Mm]",
    "\\x1b\\[M[\\s\\S]{3}",
    "\\x1b\\[\\??\\d+(?:;\\d+)+R",
    "\\x1b\\[[?>=]?[\\d;]*c",
    "\\x1b\\[\\??[\\d;]+\\$y",
    "\\x1b\\[\\??\\d*n",
    "\\x1b\\[[\\d;]+t",
    "\\x1b\\][\\s\\S]*?(?:\\x07|\\x1b\\\\)",
    "\\x1bP[\\s\\S]*?\\x1b\\\\",
  ].join("|") + ")", "y",
);

/** True if the terminal sent this by itself and nobody typed anything. */
export function isTerminalReport(data: string): boolean {
  if (data.charCodeAt(0) !== 0x1b) return false;
  REPORT.lastIndex = 0;
  while (REPORT.lastIndex < data.length) {
    if (!REPORT.test(data)) return false;
  }
  return true;
}

function skipEscapeSequence(data: string, start: number): number {
  const next = data[start];
  if (!next) return start;
  if (next === "[") {
    let i = start + 1;
    while (i < data.length) {
      const ch = data[i];
      if (ch >= "@" && ch <= "~") return i + 1;
      i += 1;
    }
    return i;
  }
  if (next === "]") {
    let i = start + 1;
    while (i < data.length) {
      const ch = data[i];
      if (ch === "\u0007") return i + 1;
      if (ch === "\u001b" && data[i + 1] === "\\") return i + 2;
      i += 1;
    }
    return i;
  }
  if (next === "P" || next === "^" || next === "_") {
    let i = start + 1;
    while (i < data.length) {
      if (data[i] === "\u001b" && data[i + 1] === "\\") return i + 2;
      i += 1;
    }
    return i;
  }
  return start + 1;
}

// For shells without integration. This draft is only used for the title
// and agent detection. The complete input always travels to the PTY.
export class TerminalCommandDraft {
  text = "";
  private incomplete = false;

  constructor(private readonly startsAgent: (line: string) => boolean) {}

  private append(text: string) {
    if (this.incomplete || !text) return;
    if (this.text.length + text.length > 8192 || /[\r\n]/.test(text)) {
      // A partial line or a line inside a pasted block must never become
      // an automatic restore command. Shell integration can report it later.
      this.incomplete = true;
      this.text = "";
    } else {
      this.text += text;
    }
  }

  ingest(data: string): string | undefined {
    if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
      this.append(data.slice(6, -6));
      return;
    }

    // Scan printable runs in bulk. Only the last submitted command affects
    // status, except when an earlier line starts an agent and the remaining
    // input belongs to that agent.
    let submitted: string | undefined;
    let agent = false;
    const controls = /[\x00-\x1f\x7f]/g;
    let i = 0;
    while (i < data.length) {
      controls.lastIndex = i;
      const next = controls.exec(data);
      if (!next) {
        this.append(data.slice(i));
        break;
      }
      this.append(data.slice(i, next.index));
      i = controls.lastIndex;
      switch (next[0]) {
        case "\r":
        case "\n": {
          if (next[0] === "\r" && data[i] === "\n") i++;
          const line = this.text.trim();
          if (line && !agent) {
            submitted = line;
            if (i < data.length) agent = this.startsAgent(line);
          }
          this.text = "";
          this.incomplete = false;
          break;
        }
        case "\x1b":
          i = skipEscapeSequence(data, i);
          break;
        case "\b":
        case "\x7f": {
          const last = this.text.charCodeAt(this.text.length - 1);
          this.text = this.text.slice(0, last >= 0xdc00 && last <= 0xdfff ? -2 : -1);
          break;
        }
        case "\x03":
        case "\x15":
          this.text = "";
          this.incomplete = false;
          break;
      }
    }
    return submitted;
  }
}
