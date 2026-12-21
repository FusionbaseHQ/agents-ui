import type { Terminal, IMarker } from "xterm";

// Shells can send an entire prompt, a working directory and the next
// command in one write. Reduce the sidebar state in wire order. History,
// command completions and prompt notifications still see every event.
export type ShellStatus = {
  cwd?: string;
  command?: { text: string; exact: boolean };
  lifecycle?: boolean;
  prompt?: boolean;
  cwdAfterCommand?: boolean;
};

export class ShellStatusQueue {
  private pending?: ShellStatus;
  constructor(private readonly publish: (status: ShellStatus) => void) {}

  private batch(): ShellStatus {
    if (this.pending) return this.pending;
    const next = this.pending = {};
    queueMicrotask(() => {
      if (next !== this.pending) return;
      this.pending = undefined;
      this.publish(next);
    });
    return next;
  }

  directory(cwd: string) {
    if (!cwd) return;
    const batch = this.batch();
    batch.cwd = cwd;
    batch.cwdAfterCommand = true;
  }

  command(value: string, source: "osc" | "osc133") {
    const batch = this.batch();
    if (source === "osc133") batch.lifecycle = true;
    const text = value.trim();
    batch.prompt = !text;
    // Retain the last executed command for restore even after it finished.
    // Screen text can include continuation prompts in a multi-line command.
    if (text) {
      batch.command = { text, exact: source === "osc" || !text.includes("\n") };
      batch.cwdAfterCommand = false;
    }
  }

  dispose() {
    this.pending = undefined;
  }
}

export interface CommandBlock {
  id: number;
  promptMarker: IMarker;
  commandMarker?: IMarker;
  commandStartCol?: number;
  commandText?: string;
  outputMarker?: IMarker;
  // Absent when output starts on the next logical line after the marker.
  outputStartCol?: number;
  endMarker?: IMarker;
  // Only an unterminated final line shares cells with the next prompt.
  // Its physical rows and cursor column can disappear on reflow.
  finalRows?: string[];
  exitCode?: number;
  startedAt?: number;
  finishedAt?: number;
}

let nextBlockId = 1;

function logicalLineStart(term: Terminal, row: number): number {
  const buffer = term.buffer.active;
  while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
  return row;
}

export class SessionShellIntegration {
  private blocks = new Map<number, CommandBlock>();
  private currentBlock: CommandBlock | null = null;
  private lastMarker?: IMarker;
  private disposed = false;
  private onBlockEvicted: ((blockId: number) => void) | null = null;
  private changeListeners = new Set<() => void>();

  /** Subscribe to any block change (new prompt/command, finish, evict). Returns unsubscribe. */
  onBlocksChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private notifyChanged(): void {
    for (const l of this.changeListeners) l();
  }
  private static hasCommandLifecycle(block: CommandBlock): boolean {
    return Boolean(block.commandMarker || block.outputMarker || block.endMarker);
  }

  // xterm notifies every marker on *each* line evicted from scrollback.
  // Adjacent A/B and D/A markers usually refer to identical buffer rows.
  private marker(term: Terminal, offset = 0): IMarker | undefined {
    const buf = term.buffer.active;
    if (buf.type !== "normal") return;
    const previous = this.lastMarker;
    if (previous && !previous.isDisposed && previous.line === buf.baseY + buf.cursorY + offset) return previous;
    return this.lastMarker = term.registerMarker(offset);
  }

  get activated(): boolean {
    return this.blocks.size > 0 || this.currentBlock !== null;
  }

  get pendingBlock(): CommandBlock | null {
    return this.currentBlock;
  }

  get completedBlocks(): ReadonlyArray<CommandBlock> {
    return [...this.blocks.values()].filter((b) => b.endMarker != null);
  }

  get allBlocks(): ReadonlyArray<CommandBlock> {
    const result = [...this.blocks.values()];
    if (this.currentBlock && !this.currentBlock.promptMarker.isDisposed) {
      result.push(this.currentBlock);
    }
    return result;
  }

  handlePromptStart(term: Terminal): void {
    if (this.disposed) return;

    // If there's an incomplete current block (no D marker), finalize it
    if (
      this.currentBlock &&
      !this.currentBlock.endMarker &&
      !this.currentBlock.promptMarker.isDisposed &&
      SessionShellIntegration.hasCommandLifecycle(this.currentBlock)
    ) {
      this.blocks.set(this.currentBlock.id, this.currentBlock);
    }
    this.currentBlock = null;

    const buf = term.buffer.active;
    const row = buf.baseY + buf.cursorY;
    const marker = this.marker(term, logicalLineStart(term, row) - row);
    if (!marker) return;

    const block: CommandBlock = {
      id: nextBlockId++,
      promptMarker: marker,
    };
    this.currentBlock = block;

    marker.onDispose(() => this.evictBlock(block.id));
    this.notifyChanged();
  }

  handleCommandStart(term: Terminal): void {
    if (this.disposed) return;
    if (!this.currentBlock) return;
    const block = this.currentBlock;
    if (block.commandMarker) return;
    const marker = this.marker(term);
    if (!marker) return;
    block.commandMarker = marker;
    // Capture cursor column — this is where user input begins (after the prompt)
    block.commandStartCol = term.buffer.active.cursorX;
    this.notifyChanged();
  }

  handleOutputStart(term: Terminal): void {
    if (this.disposed) return;
    const block = this.currentBlock;
    if (!block) return;
    if (!block.commandMarker) return;
    if (block.outputMarker) return;
    const buf = term.buffer.active;
    const row = buf.baseY + buf.cursorY;
    // The usual single-line command needs no additional marker. Its
    // following logical line stays identifiable at every terminal width.
    if (block.commandMarker === block.promptMarker && !block.commandMarker.isDisposed && buf.cursorX === 0 &&
        block.commandMarker.line + 1 === row && !buf.getLine(row)?.isWrapped) {
      block.outputMarker = block.commandMarker;
    } else {
      const marker = this.marker(term);
      if (!marker) return;
      block.outputMarker = marker;
      block.outputStartCol = buf.cursorX;
    }
    // The prompt may scroll out of history before the command finishes.
    // Capture once, while both command markers still refer to live cells.
    block.commandText = this.getCommandText(term, block) ?? "";
    block.startedAt = Date.now();
    this.notifyChanged();
  }

  handleCommandFinished(term: Terminal, exitCode: number): CommandBlock | undefined {
    if (this.disposed) return;
    const block = this.currentBlock;
    if (!block) return;
    if (!block.commandMarker) return;
    if (block.endMarker) return;
    if (!block.outputMarker) {
      block.outputMarker = block.commandMarker;
      block.startedAt = Date.now();
    }
    const buf = term.buffer.active;
    const row = buf.baseY + buf.cursorY;
    const first = logicalLineStart(term, row);
    const marker = this.marker(term, first - row);
    if (!marker) return;
    block.endMarker = marker;
    if (buf.cursorX || first < row) {
      const tail = [];
      for (let i = first; i <= row; i++) {
        const start = i === block.outputMarker.line ? block.outputStartCol ?? 0 : 0;
        const end = i === row ? buf.cursorX : undefined;
        tail.push(buf.getLine(i)?.translateToString(true, start, end) ?? "");
      }
      block.finalRows = tail;
    }
    block.exitCode = exitCode;
    block.finishedAt = Date.now();
    if (!block.promptMarker.isDisposed) this.blocks.set(block.id, block);
    this.currentBlock = null;
    this.notifyChanged();
    return block;
  }

  getBlockAtRow(row: number): CommandBlock | null {
    const all = this.allBlocks;
    for (let i = all.length - 1; i >= 0; i--) {
      const block = all[i];
      const startLine = block.promptMarker.line;
      if (row >= startLine) return block;
    }
    return null;
  }

  getOutputText(
    term: Terminal,
    block: CommandBlock,
    limits?: { maxLines?: number; maxChars?: number },
  ): string | null {
    if (!block.outputMarker || !block.endMarker) return null;
    // A reflow can add multiple wrapped rows to the original command.
    const buf = term.buffer.active;
    let rawStartRow = block.outputMarker.line;
    if (block.outputMarker.isDisposed) rawStartRow = 0;
    else if (block.outputStartCol == null) {
      do { rawStartRow++; } while (buf.getLine(rawStartRow)?.isWrapped);
    }
    const tail = block.finalRows;
    const endRow = block.endMarker.line + (tail ? tail.length - 1 : 0);
    if (rawStartRow > endRow) return "";

    const startRow =
      limits?.maxLines != null && endRow - rawStartRow + 1 > limits.maxLines
        ? endRow - limits.maxLines + 1
        : rawStartRow;

    const lines: string[] = [];
    let chars = 0;
    const maxChars = limits?.maxChars ?? Number.POSITIVE_INFINITY;
    for (let row = startRow; row <= endRow; row++) {
      const final = row >= block.endMarker.line;
      const line = final ? undefined : buf.getLine(row);
      const start = row === block.outputMarker.line ? block.outputStartCol ?? 0 : 0;
      const wrapped = final ? row > block.endMarker.line : line?.isWrapped;
      const separator = row !== startRow && !wrapped ? "\n" : "";
      const text = separator + (final ? tail?.[row - block.endMarker.line] ?? "" : line?.translateToString(true, start) ?? "");
      if (chars + text.length > maxChars) {
        const remaining = maxChars - chars;
        if (remaining > 0) {
          const last = text.charCodeAt(remaining - 1);
          lines.push(text.slice(0, last >= 0xd800 && last <= 0xdbff ? remaining - 1 : remaining));
        }
        break;
      }
      lines.push(text);
      chars += text.length;
    }
    return lines.join("");
  }

  getCommandText(term: Terminal, block: CommandBlock): string | null {
    if (block.commandText != null) return block.commandText;
    if (!block.commandMarker) return null;
    const startRow = block.commandMarker.line;
    // Command text lives between B and C markers. Don't include the C marker line itself
    // since that's where output begins.
    const endRow = block.outputMarker
      ? Math.max(startRow, block.outputMarker.line - 1)
      : block.endMarker
        ? Math.max(startRow, block.endMarker.line - 1)
        : startRow;

    const buf = term.buffer.active;
    let command = "";
    for (let row = startRow; row <= endRow; row++) {
      const line = buf.getLine(row);
      if (!line) continue;
      // Trimming drops only cells that were never written, so a typed space at
      // the edge of a wrapped row survives.
      // Marker columns are cell indices. Slicing the resulting JS string
      // by the same index loses characters after wide or combining prompts.
      const start = row === startRow ? block.commandStartCol ?? 0 : 0;
      let text = line.translateToString(true, start);
      // On the first line (B marker line), strip the prompt prefix.
      // Use the saved cursor column, then also strip residual prompt indicators
      // (shells like nushell emit B before drawing the final `> ` indicator).
      if (row === startRow) {
        // Strip common prompt-ending patterns that may remain after column slicing
        // Includes ❯ (U+276F) used by nushell and starship
        text = text.replace(/^[>$%#❯]\s+/, "");
      }
      // A wrapped row continues the line above. It is not a new line.
      command += row === startRow || line.isWrapped ? text : "\n" + text;
    }
    return command.trim();
  }

  serializeBlock(
    term: Terminal,
    block: CommandBlock,
    options?: { maxOutputLines?: number; maxOutputChars?: number },
  ): {
    command: string | null;
    exitCode: number | null;
    output: string | null;
    durationMs: number | null;
  } {
    return {
      command: this.getCommandText(term, block),
      exitCode: block.exitCode ?? null,
      output: this.getOutputText(term, block, {
        maxLines: options?.maxOutputLines,
        maxChars: options?.maxOutputChars,
      }),
      durationMs:
        block.startedAt != null && block.finishedAt != null
          ? block.finishedAt - block.startedAt
          : null,
    };
  }

  navigateToBlock(term: Terminal, block: CommandBlock): void {
    const line = block.promptMarker.line;
    const viewportTop = term.buffer.active.viewportY;
    const delta = line - viewportTop;
    term.scrollLines(delta);
  }

  getPreviousBlock(row: number): CommandBlock | null {
    const all = this.allBlocks;
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].promptMarker.line < row) return all[i];
    }
    return null;
  }

  getNextBlock(row: number): CommandBlock | null {
    const all = this.allBlocks;
    for (let i = 0; i < all.length; i++) {
      if (all[i].promptMarker.line > row) return all[i];
    }
    return null;
  }

  private evictBlock(blockId: number): void {
    this.blocks.delete(blockId);
    if (this.currentBlock?.id === blockId && !this.currentBlock.outputMarker) {
      this.currentBlock = null;
    }
    this.onBlockEvicted?.(blockId);
    this.notifyChanged();
  }

  setOnBlockEvicted(cb: ((blockId: number) => void) | null): void {
    this.onBlockEvicted = cb;
  }

  dispose(): void {
    this.disposed = true;
    this.lastMarker = undefined;
    this.blocks.clear();
    this.currentBlock = null;
    this.changeListeners.clear();
  }
}
