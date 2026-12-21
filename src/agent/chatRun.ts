import { AgentStreamParser, sessionIdFromUpdates, StreamingMessageBuilder, type AgentRecord, type ParsedUpdate } from "./agentStreamParser";
import type { AgentConversation, AgentMessage } from "./agentTypes";

export function updateConversation(list: AgentConversation[], conversation: AgentConversation) {
  const index = list.findIndex((item) => item.id === conversation.id);
  if (index < 0 || list[index] === conversation) return list;
  const next = list.slice();
  next[index] = conversation;
  return next;
}

// Each run owns its parser, scheduled frame and output. A CLI may reuse tool
// IDs across turns, so reconcile only this turn and attach history once per frame.
export class ChatRun {
  private readonly parser = new AgentStreamParser();
  private readonly builder = new StreamingMessageBuilder();
  private readonly history: AgentMessage[];
  private turn: AgentMessage[] = [];
  private pending: ParsedUpdate[] = [];
  private frame: number | null = null;
  private finished = false;
  private readonly stderr: string[] = [];
  failure?: string;

  constructor(
    public id: string,
    public conversation: AgentConversation,
    private readonly publish: (snapshot: AgentConversation) => void,
  ) {
    this.history = conversation.messages;
  }

  addStderr(line: string) {
    if (this.finished) return;
    this.stderr.push(line);
    if (this.stderr.length > 200) this.stderr.shift();
  }

  exitError(code: number | null): string | undefined {
    if (code === 0) return undefined;
    return this.stderr.join("\n").trim() || (code === null ? "Agent stopped unexpectedly." : `Agent exited with code ${code}`);
  }

  private enqueue(update: ParsedUpdate) {
    if (update.kind === "batch") {
      for (const item of update.updates) this.enqueue(item);
      return;
    }
    if (update.kind === "done" && update.error) this.failure = update.error;
    // Avoid rebuilding a message array for every token of the same stream.
    const last = this.pending[this.pending.length - 1];
    if ((update.kind === "text_delta" || update.kind === "thinking_delta") && last?.kind === update.kind) {
      last.text += update.text;
    } else {
      this.pending.push(update);
    }
  }

  addOutput(line: AgentRecord) {
    if (this.finished) return;
    const update = this.parser.parseLine(line);
    if (!update) return;
    this.enqueue(update);
    if (this.frame !== null) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = null;
      if (this.finished) return;
      const previous = this.conversation;
      this.flush();
      if (this.conversation !== previous) this.publish(this.conversation);
    });
  }

  private flush() {
    const updates = this.pending;
    this.pending = [];
    const sessionId = sessionIdFromUpdates(updates, this.conversation.sessionId);
    const messages = this.builder.apply(this.turn, { kind: "batch", updates });
    if (messages === this.turn && sessionId === this.conversation.sessionId) return;
    this.turn = messages;
    this.conversation = { ...this.conversation, sessionId, messages: this.history.concat(messages) };
  }

  finish(error?: string): AgentConversation {
    if (this.finished) return this.conversation;
    this.finished = true;
    if (this.frame !== null) window.cancelAnimationFrame(this.frame);
    this.frame = null;
    this.pending.push({ kind: "finalize" });
    this.flush();
    // A previous successful turn must never hide a later launch or CLI error.
    if (error && !this.failure) {
      this.failure = error;
      this.conversation = {
        ...this.conversation,
        messages: [...this.conversation.messages, {
          id: `error-${this.id}`, role: "system", content: error, timestamp: Date.now(),
        }],
      };
    }
    return this.conversation;
  }
}
