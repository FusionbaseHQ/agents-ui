export type InputSource = "user" | "ui" | "system";

/**
 * Tauri runs each async command as its own task, so overlapping writes can
 * reach the PTY in either order. Keep one in flight and merge whatever is typed
 * meanwhile into the next. An idle queue sends at once.
 */
export class OrderedInput {
  private pending: { data: string; source: InputSource }[] = [];
  private draining: Promise<void> | null = null;

  /** `send` must not reject. */
  constructor(private readonly send: (data: string, source: InputSource) => Promise<unknown>) {}

  /** Resolves once this input and anything before it has been sent. */
  write(data: string, source: InputSource): Promise<void> {
    const last = this.pending[this.pending.length - 1];
    if (last?.source === source) last.data += data;
    else this.pending.push({ data, source });
    return (this.draining ??= this.drain());
  }

  private async drain(): Promise<void> {
    while (this.pending.length) {
      const { data, source } = this.pending.shift()!;
      await this.send(data, source);
    }
    this.draining = null;
  }
}

// xterm reports these through onData as well: focus changes, mouse events and
// replies to cursor, device, mode, color and settings queries.
const REPORT = new RegExp(
  "^(?:" + [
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
  ].join("|") + ")+$",
);

/** True if the terminal sent this by itself and nobody typed anything. */
export function isTerminalReport(data: string): boolean {
  return data.charCodeAt(0) === 0x1b && REPORT.test(data);
}
