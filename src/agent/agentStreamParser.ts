import type { AgentMessage, AgentToolCall } from "./agentTypes";

/**
 * Claude Code `--output-format stream-json --include-partial-messages` emits NDJSON.
 *
 * With --include-partial-messages, event types include:
 *   { "type": "stream_event", "event": { "type": "message_start"|"content_block_start"|... } }
 *   { "type": "system", "subtype": "init", "session_id": "...", ... }
 *   { "type": "assistant", "message": { "id": "msg_xxx", "content": [...], ... } }
 *   { "type": "result", "subtype": "success"|"error", ... }
 *
 * Stream events give us real-time text/tool deltas.
 * Complete "assistant" events arrive after each turn for reconciliation.
 */

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string | ContentBlock[]; is_error?: boolean };

type AssistantMessage = {
  id?: string;
  content?: ContentBlock[];
  model?: string;
  stop_reason?: string;
};

/** What we want to apply to the messages array. */
export type ParsedUpdate =
  | { kind: "session"; sessionId: string }
  | { kind: "message_start"; messageId: string }
  | { kind: "text_delta"; text: string }
  | { kind: "thinking_delta"; text: string }
  | { kind: "tool_start"; id: string; name: string; input?: Record<string, unknown> }
  | { kind: "tool_input_delta"; id: string; json: string }
  | { kind: "tool_result"; callId: string; result: string; isError?: boolean }
  | { kind: "tool_end" }
  | { kind: "message_complete"; messageId: string; text: string; thinking?: string; toolCalls?: AgentToolCall[] }
  | { kind: "done"; sessionId?: string; error?: string; cost?: number }
  | { kind: "finalize" }
  | { kind: "batch"; updates: ParsedUpdate[] };

// Rust coalesces adjacent deltas within a single content block.
// Stateful provider events still use this run's original parser.
export type AgentRecord = string | Extract<ParsedUpdate, { kind: "text_delta" | "thinking_delta" }>
  | { kind: "tool_input_delta"; text: string; index: number };

/** Metadata can arrive alongside message content inside nested provider batches. */
export function sessionIdFromUpdates(updates: ParsedUpdate[], current: string | null): string | null {
  for (const update of updates) {
    if (update.kind === "batch") current = sessionIdFromUpdates(update.updates, current);
    else if ((update.kind === "session" || update.kind === "done") && update.sessionId) {
      current = update.sessionId;
    }
  }
  return current;
}

let idCounter = 0;
function nextId(): string {
  return `tc-${Date.now()}-${++idCounter}`;
}

function providerError(...details: unknown[]): string {
  for (const detail of details) {
    const message = detail && typeof detail === "object" && "message" in detail ? detail.message : detail;
    if (typeof message === "string" && message.trim()) return message;
  }
  return "Agent execution failed";
}

/**
 * Per-run NDJSON stream parser for Claude Code, Codex, and Antigravity (agy).
 * Instantiate one parser per concurrent agent run so overlapping streams never
 * clobber each other's tracking state.
 */
export class AgentStreamParser {
  private readonly codexStartedItems = new Set<string>();
  private readonly agyStartedSteps = new Set<number>();
  private agyMessageStarted = false;
  private agyHasStreamedText = false;
  private agySessionEmitted = false;
  private agyLastActiveStepIndex: number | null = null;

  reset(): void {
    this.codexStartedItems.clear();
    this.agyStartedSteps.clear();
    this.agyMessageStarted = false;
    this.agyHasStreamedText = false;
    this.agySessionEmitted = false;
    this.agyLastActiveStepIndex = null;
  }

  parseLine(line: AgentRecord): ParsedUpdate | null {
    if (typeof line !== "string") {
      return line.kind === "tool_input_delta" ? { kind: "tool_input_delta", id: "", json: line.text } : line;
    }
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      return null;
    }

    if (!event || typeof event !== "object") return null;

    // ── Antigravity CLI (agy) event envelope (`{ "event": "init" | "step_update" | "result", ... }`) ──
    if (typeof event.event === "string") {
      return this.parseAgyEvent(event);
    }

    if (!event.type) return null;

    switch (event.type) {
      case "system": {
        const sessionId = event.session_id as string | undefined;
        return sessionId ? { kind: "session", sessionId } : null;
      }

      case "stream_event": {
        return parseStreamEvent(event.event as Record<string, unknown>);
      }

      case "assistant": {
        return parseAssistantComplete(event);
      }

      case "result": {
        const subtype = event.subtype as string | undefined;
        const sessionId = event.session_id as string | undefined;
        const costUsd = event.cost_usd as number | undefined;
        const isErr = subtype === "error" || event.is_error === true;
        const errText = isErr ? providerError(event.result, event.error) : undefined;
        return { kind: "done", sessionId, error: errText, cost: costUsd };
      }

      // ── Codex event types ──

      case "thread.started": {
        const threadId = event.thread_id as string | undefined;
        return threadId ? { kind: "session", sessionId: threadId } : null;
      }

      case "turn.started":
        // Create a new assistant message for this turn — all items accumulate into it
        return { kind: "message_start", messageId: `codex-turn-${Date.now()}-${++idCounter}` };

      case "item.started": {
        return this.parseCodexItemStarted(event.item as Record<string, unknown>);
      }

      case "item.completed": {
        return this.parseCodexItem(event.item as Record<string, unknown>);
      }

      case "turn.completed": {
        // Finalize tool calls for this turn; process exit triggers "done" via agent-done event
        return { kind: "finalize" };
      }

      case "turn.failed": {
        return { kind: "done", error: providerError(event.error, "Codex turn failed.") };
      }

      default:
        return null;
    }
  }

  /** Parse an Antigravity CLI (`agy --output-format stream-json`) NDJSON event. */
  private parseAgyEvent(event: Record<string, unknown>): ParsedUpdate | null {
    switch (event.event) {
      case "init": {
        const initObj =
          event.init && typeof event.init === "object"
            ? (event.init as Record<string, unknown>)
            : event;
        const convId =
          (initObj.conversation_id as string | undefined) ||
          (event.conversation_id as string | undefined);
        const updates: ParsedUpdate[] = [];
        if (convId && !this.agySessionEmitted) {
          this.agySessionEmitted = true;
          updates.push({ kind: "session", sessionId: convId });
        }
        if (!this.agyMessageStarted) {
          this.agyMessageStarted = true;
          updates.push({ kind: "message_start", messageId: `agy-turn-${Date.now()}-${++idCounter}` });
        }
        if (updates.length === 0) return null;
        return updates.length === 1 ? updates[0] : { kind: "batch", updates };
      }

      case "step_update": {
        const step = (event.step_update ?? event.step) as Record<string, unknown> | undefined;
        if (!step || typeof step !== "object") return null;

        const updates: ParsedUpdate[] = [];
        const convId =
          (step.conversation_id as string | undefined) ||
          (event.conversation_id as string | undefined);
        if (convId && !this.agySessionEmitted) {
          this.agySessionEmitted = true;
          updates.push({ kind: "session", sessionId: convId });
        }

        const stepType = String(step.step_type ?? "");
        if (stepType === "user_input") {
          if (updates.length === 0) return null;
          return updates.length === 1 ? updates[0] : { kind: "batch", updates };
        }

        const ensureStarted = () => {
          if (!this.agyMessageStarted) {
            this.agyMessageStarted = true;
            updates.push({ kind: "message_start", messageId: `agy-turn-${Date.now()}-${++idCounter}` });
          }
        };

        if (stepType === "agent_response") {
          const thinkingDelta = typeof step.thinking_delta === "string" ? step.thinking_delta : "";
          const textDelta = typeof step.text_delta === "string" ? step.text_delta : "";
          if (thinkingDelta || textDelta) {
            ensureStarted();
          }
          if (thinkingDelta) {
            updates.push({ kind: "thinking_delta", text: thinkingDelta });
          }
          if (textDelta) {
            this.agyHasStreamedText = true;
            updates.push({ kind: "text_delta", text: textDelta });
          }
        } else if (stepType === "thinking") {
          const thinkingDelta =
            typeof step.thinking_delta === "string"
              ? step.thinking_delta
              : typeof step.text_delta === "string"
                ? step.text_delta
                : "";
          if (thinkingDelta) {
            ensureStarted();
            updates.push({ kind: "thinking_delta", text: thinkingDelta });
          }
        } else if (stepType === "tool") {
          ensureStarted();
          const statuses = [step.state, step.step_status, step.status].map((v) => String(v ?? "").toUpperCase());
          const failed = statuses.some((v) => v.includes("ERROR") || v.includes("FAILED"));
          const isDone = failed || statuses.some((v) => v === "DONE" || v === "COMPLETED");
          const stepIndex =
            typeof step.step_index === "number"
              ? step.step_index
              : isDone && this.agyLastActiveStepIndex !== null
                ? this.agyLastActiveStepIndex
                : ++idCounter;
          const toolId = `agy-step-${stepIndex}`;
          const toolInfo =
            step.tool_info && typeof step.tool_info === "object"
              ? (step.tool_info as Record<string, unknown>)
              : {};
          const rawName = (toolInfo.name as string) || (step.tool_name as string) || "tool";
          const toolName = normalizeAgyToolName(rawName);
          const rawParams = toolInfo.parameters ?? step.parameters;
          const input =
            rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
              ? (rawParams as Record<string, unknown>)
              : {};

          if (isDone) {
            const rawOutput = toolInfo.output ?? toolInfo.error ?? step.output;
            const output =
              typeof rawOutput === "string"
                ? rawOutput
                : rawOutput != null
                  ? JSON.stringify(rawOutput)
                  : "";
            const isError = Boolean(failed || toolInfo.error || step.error);
            if (!this.agyStartedSteps.has(stepIndex)) {
              this.agyStartedSteps.add(stepIndex);
              updates.push({ kind: "tool_start", id: toolId, name: toolName, input });
            }
            if (this.agyLastActiveStepIndex === stepIndex) {
              this.agyLastActiveStepIndex = null;
            }
            updates.push({ kind: "tool_result", callId: toolId, result: output, isError });
          } else if (!this.agyStartedSteps.has(stepIndex)) {
            this.agyStartedSteps.add(stepIndex);
            this.agyLastActiveStepIndex = stepIndex;
            updates.push({ kind: "tool_start", id: toolId, name: toolName, input });
          }
        }

        if (updates.length === 0) return null;
        return updates.length === 1 ? updates[0] : { kind: "batch", updates };
      }

      case "result": {
        const res =
          event.result && typeof event.result === "object"
            ? (event.result as Record<string, unknown>)
            : event;
        const sessionId =
          (res.conversation_id as string | undefined) ||
          (event.conversation_id as string | undefined);
        const status = String(res.status ?? "").toUpperCase();
        const isErr = status === "ERROR" || status === "FAILED" || status === "CANCELED";
        const errText = isErr
          ? providerError(res.error, res.message, res.response, `Antigravity exited with status ${status}`)
          : undefined;

        const updates: ParsedUpdate[] = [];
        if (!isErr && !this.agyHasStreamedText && typeof res.response === "string" && res.response.length > 0) {
          if (!this.agyMessageStarted) {
            this.agyMessageStarted = true;
            updates.push({ kind: "message_start", messageId: `agy-turn-${Date.now()}-${++idCounter}` });
          }
          this.agyHasStreamedText = true;
          updates.push({ kind: "text_delta", text: res.response });
        }
        updates.push({ kind: "done", sessionId, error: errText });
        return updates.length === 1 ? updates[0] : { kind: "batch", updates };
      }

      default:
        return null;
    }
  }

  /** Parse a Codex item.started payload — show in-progress tool calls. */
  private parseCodexItemStarted(item: Record<string, unknown>): ParsedUpdate | null {
    if (!item) return null;
    const id = item.id as string | undefined;
    if (id) this.codexStartedItems.add(id);

    switch (item.type) {
      case "command_execution": {
        const itemId = id || `codex-cmd-${Date.now()}-${++idCounter}`;
        const command = (item.command as string) || "";
        return { kind: "tool_start", id: itemId, name: "shell", input: { command } };
      }

      case "mcp_tool_call": {
        const itemId = id || `codex-mcp-${Date.now()}-${++idCounter}`;
        const server = (item.server as string) || "";
        const tool = (item.tool as string) || (item.name as string) || "mcp_tool";
        const mcpName = server ? `mcp__${server}__${tool}` : tool;
        let input: Record<string, unknown> = {};
        const args = item.arguments;
        if (args && typeof args === "object" && !Array.isArray(args)) {
          input = args as Record<string, unknown>;
        } else if (typeof args === "string") {
          try { input = JSON.parse(args); } catch { /* */ }
        }
        return { kind: "tool_start", id: itemId, name: mcpName, input };
      }

      default:
        return null;
    }
  }

  /** Parse a Codex item.completed payload into streaming primitives. */
  private parseCodexItem(item: Record<string, unknown>): ParsedUpdate | null {
    if (!item) return null;

    switch (item.type) {
      case "agent_message":
        return { kind: "text_delta", text: (item.text as string) || "" };

      case "reasoning":
        return { kind: "thinking_delta", text: (item.text as string) || "" };

      case "command_execution": {
        const id = (item.id as string) || `codex-cmd-${Date.now()}-${++idCounter}`;
        const output = (item.aggregated_output as string) || "";
        const exitCode = item.exit_code as number | null;
        const isError = typeof exitCode === "number" && exitCode !== 0;
        const result = exitCode === 0 ? output : `${output}\n[exit code ${exitCode}]`;
        // If we never saw item.started for this, emit both start + result
        if (!this.codexStartedItems.has(id)) {
          const command = (item.command as string) || "";
          return {
            kind: "batch",
            updates: [
              { kind: "tool_start", id, name: "shell", input: { command } },
              { kind: "tool_result", callId: id, result, isError },
            ],
          };
        }
        return { kind: "tool_result", callId: id, result, isError };
      }

      case "tool_call": {
        let input: Record<string, unknown> = {};
        try {
          input = JSON.parse((item.arguments as string) || "{}");
        } catch { /* arguments may not be valid JSON */ }
        const id = (item.call_id as string) || `codex-tc-${Date.now()}-${++idCounter}`;
        return { kind: "tool_start", id, name: (item.name as string) || "unknown", input };
      }

      case "tool_call_output": {
        const callId = (item.call_id as string) || "";
        const output = (item.output as string) || "";
        return { kind: "tool_result", callId, result: output };
      }

      case "mcp_tool_call": {
        const id = (item.id as string) || `codex-mcp-${Date.now()}-${++idCounter}`;
        const server = (item.server as string) || "";
        const tool = (item.tool as string) || (item.name as string) || "mcp_tool";
        const mcpName = server ? `mcp__${server}__${tool}` : tool;

        // Extract result text from structured content
        const rawResult = item.result as Record<string, unknown> | string | null;
        let output = "";
        if (typeof rawResult === "string") {
          output = rawResult;
        } else if (rawResult && typeof rawResult === "object") {
          const content = (rawResult as Record<string, unknown>).content;
          if (Array.isArray(content)) {
            output = content
              .filter((c: Record<string, unknown>) => c.type === "text")
              .map((c: Record<string, unknown>) => c.text as string)
              .join("\n");
          }
        }

        const isError = Boolean(
          item.error ||
            item.status === "failed" ||
            (rawResult && typeof rawResult === "object" && (rawResult as Record<string, unknown>).isError === true),
        );
        if (!output && item.error) {
          output = typeof item.error === "string" ? item.error : JSON.stringify(item.error);
        }

        if (output || isError) {
          // If we never saw item.started for this, emit both start + result
          if (!this.codexStartedItems.has(id)) {
            let input: Record<string, unknown> = {};
            const args = item.arguments;
            if (args && typeof args === "object" && !Array.isArray(args)) {
              input = args as Record<string, unknown>;
            } else if (typeof args === "string") {
              try { input = JSON.parse(args); } catch { /* */ }
            }
            return {
              kind: "batch",
              updates: [
                { kind: "tool_start", id, name: mcpName, input },
                { kind: "tool_result", callId: id, result: output, isError },
              ],
            };
          }
          return { kind: "tool_result", callId: id, result: output, isError };
        }

        let input: Record<string, unknown> = {};
        const args = item.arguments;
        if (args && typeof args === "object" && !Array.isArray(args)) {
          input = args as Record<string, unknown>;
        } else if (typeof args === "string") {
          try { input = JSON.parse(args); } catch { /* */ }
        }
        return { kind: "tool_start", id, name: mcpName, input };
      }

      default:
        return null;
    }
  }
}

const defaultParser = new AgentStreamParser();

/** Reset default parser tracking state (kept for backwards compatibility). */
export function resetStreamTracking(): void {
  defaultParser.reset();
}

/** Reset tracking state (alias kept for existing callers). */
export function resetCodexTracking(): void {
  defaultParser.reset();
}

/** Normalize Antigravity MCP tool names so agents-ui MCP cards & auto-rename recognize them. */
function normalizeAgyToolName(name: string): string {
  if (name.startsWith("mcp__agents-ui__")) return name;
  if (name.startsWith("mcp_agents-ui_")) {
    return `mcp__agents-ui__${name.slice("mcp_agents-ui_".length)}`;
  }
  if (name.startsWith("agents-ui/")) {
    return `mcp__agents-ui__${name.slice("agents-ui/".length)}`;
  }
  if (name.startsWith("agents-ui:")) {
    return `mcp__agents-ui__${name.slice("agents-ui:".length)}`;
  }
  return name;
}

/** Parse a single NDJSON line using the default parser (prefer `new AgentStreamParser()` per run). */
export function parseStreamLine(line: string): ParsedUpdate | null {
  return defaultParser.parseLine(line);
}

function parseStreamEvent(ev: Record<string, unknown>): ParsedUpdate | null {
  if (!ev || typeof ev !== "object") return null;

  switch (ev.type) {
    case "message_start": {
      const msg = ev.message as { id?: string } | undefined;
      const id = msg?.id;
      if (id) return { kind: "message_start", messageId: id };
      return null;
    }

    case "content_block_start": {
      const block = ev.content_block as Record<string, unknown> | undefined;
      if (!block) return null;
      if (block.type === "tool_use") {
        return {
          kind: "tool_start",
          id: (block.id as string) || nextId(),
          name: (block.name as string) || "unknown",
        };
      }
      // text and thinking block starts don't need special handling
      return null;
    }

    case "content_block_delta": {
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (!delta) return null;

      if (delta.type === "text_delta") {
        const text = delta.text as string;
        if (text) return { kind: "text_delta", text };
      } else if (delta.type === "thinking_delta") {
        const text = delta.thinking as string;
        if (text) return { kind: "thinking_delta", text };
      } else if (delta.type === "input_json_delta") {
        const json = delta.partial_json as string;
        if (json) return { kind: "tool_input_delta", id: "", json };
      }
      return null;
    }

    case "content_block_stop": {
      return { kind: "tool_end" };
    }

    default:
      return null;
  }
}

function parseAssistantComplete(event: Record<string, unknown>): ParsedUpdate | null {
  const msg = event.message as AssistantMessage | undefined;
  if (!Array.isArray(msg?.content)) return null;

  const messageId = msg.id || `msg-${Date.now()}-${++idCounter}`;
  let text = "";
  let thinking = "";
  const toolCalls: AgentToolCall[] = [];

  for (const block of msg.content) {
    if (!block) continue;
    if (block.type === "text") {
      text += block.text;
    } else if (block.type === "thinking") {
      thinking += (block as { type: "thinking"; thinking: string }).thinking;
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id || nextId(),
        name: block.name,
        input: block.input,
        status: "running",
      });
    } else if (block.type === "tool_result") {
      const resultText =
        typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? (block.content as ContentBlock[])
                .filter((b): b is { type: "text"; text: string } => b.type === "text")
                .map((b) => b.text)
                .join("\n")
            : "";
      const tc = toolCalls.find((t) => t.id === block.tool_use_id);
      if (tc) {
        tc.result = resultText;
        tc.status = block.is_error ? "error" : "done";
      }
    }
  }

  if (msg.stop_reason === "end_turn") {
    for (const tc of toolCalls) {
      if (tc.status === "running") tc.status = "done";
    }
  }

  return {
    kind: "message_complete",
    messageId,
    text,
    thinking: thinking || undefined,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
  };
}

// ── State-based message builder ──

type ToolUpdate = Extract<ParsedUpdate, { kind: "tool_start" | "tool_result" }>;

// A frame can contain hundreds of starts and completions, especially after
// a hidden webview resumes. The first edit owns a fresh array. Only this
// invocation of apply() can see it, so subsequent edits of the same message
// can use its index without copying the entire tool list again.
class ToolEdits {
  private message?: AgentMessage & { toolCalls: AgentToolCall[] };
  private positions?: Map<string, number[]>;
  private lookups = 0;

  private remember(id: string, index: number) {
    if (!this.positions) return;
    const previous = this.positions.get(id);
    if (previous) previous.push(index);
    else this.positions.set(id, [index]);
  }

  private find(msg: AgentMessage, id: string): number[] {
    const calls = msg.toolCalls;
    if (!calls) return [];
    // Don't build an index for an isolated event or a start/result pair.
    if (msg === this.message && ++this.lookups >= 3) {
      if (!this.positions) {
        this.positions = new Map();
        calls.forEach((tc, i) => this.remember(tc.id, i));
      }
      return this.positions.get(id) ?? [];
    }
    const matches = [];
    for (let i = 0; i < calls.length; i++) if (calls[i].id === id) matches.push(i);
    return matches;
  }

  update(messages: AgentMessage[], current: string | null, change: ToolUpdate): AgentMessage[] {
    let index = current ? messages.findIndex(msg => msg.id === current) : -1;
    let matches: number[] = [];
    if (change.kind === "tool_result") {
      // Prefer the active message. A late result can still belong to a
      // previous message in the same turn.
      if (index >= 0) matches = this.find(messages[index], change.callId);
      if (!matches.length) {
        const active = index;
        for (index = messages.length - 1; index >= 0; index--) {
          if (index === active) continue;
          matches = this.find(messages[index], change.callId);
          if (matches.length) break;
        }
      }
    }
    if (index < 0) return messages;

    if (messages[index] !== this.message) {
      const original = messages[index];
      this.positions = undefined;
      this.lookups = 0;
      this.message = { ...original, toolCalls: original.toolCalls?.slice() ?? [] };
      messages = messages.slice();
      messages[index] = this.message;
    }
    const calls = this.message.toolCalls;
    if (change.kind === "tool_start") {
      this.remember(change.id, calls.length);
      calls.push({ id: change.id, name: change.name, input: change.input ?? {}, status: "running" });
    } else {
      for (const i of matches) {
        calls[i] = { ...calls[i], result: change.result, status: change.isError ? "error" : "done" };
      }
    }
    return messages;
  }
}

/** Keep the current message ID across updates, and edits local to each frame. */
export class StreamingMessageBuilder {
  private currentMessageId: string | null = null;

  apply(messages: AgentMessage[], update: ParsedUpdate): AgentMessage[] {
    return this.applyUpdate(messages, update, update.kind === "batch" ? new ToolEdits() : undefined);
  }

  private applyUpdate(messages: AgentMessage[], update: ParsedUpdate, tools?: ToolEdits): AgentMessage[] {
    switch (update.kind) {
      case "session":
        // No visual change
        return messages;

      case "message_start": {
        // Finalize previous tool calls, then create a new empty assistant message
        let result = finalizeAllToolCalls(messages);
        this.currentMessageId = update.messageId;
        result = [...result, {
          id: update.messageId,
          role: "assistant" as const,
          content: "",
          timestamp: Date.now(),
        }];
        return result;
      }

      case "text_delta": {
        // Append text to the current in-progress message
        const msgId = this.currentMessageId;
        if (!msgId) return messages;
        return updateMessage(messages, msgId, (msg) => ({
          ...msg,
          content: msg.content + update.text,
        }));
      }

      case "thinking_delta": {
        const msgId = this.currentMessageId;
        if (!msgId) return messages;
        return updateMessage(messages, msgId, (msg) => ({
          ...msg,
          thinking: (msg.thinking ?? "") + update.text,
        }));
      }

      case "tool_start":
      case "tool_result": {
        return (tools ?? new ToolEdits()).update(messages, this.currentMessageId, update);
      }

      case "tool_input_delta":
        // The authoritative parsed input arrives with message_complete.
        return messages;

      case "tool_end":
        return messages;

      case "message_complete": {
        // Complete assistant message — reconcile with the streamed version.
        // Replace the message content with the authoritative complete version.
        this.currentMessageId = null;

        let result = [...messages];

        // Finalize all previous tool calls
        result = finalizeAllToolCalls(result);

        const idx = result.findIndex((m) => m.id === update.messageId);
        if (idx >= 0) {
          // Replace with complete data
          result[idx] = {
            ...result[idx],
            content: update.text,
            thinking: update.thinking ?? result[idx].thinking,
            toolCalls: update.toolCalls
              ? mergeToolCalls(result[idx].toolCalls, update.toolCalls)
              : result[idx].toolCalls,
          };
        } else {
          // Message wasn't created via stream_event (no --include-partial-messages)
          result.push({
            id: update.messageId,
            role: "assistant",
            content: update.text,
            thinking: update.thinking,
            toolCalls: update.toolCalls,
            timestamp: Date.now(),
          });
        }

        return result;
      }

      case "done": {
        this.currentMessageId = null;
        let result = finalizeAllToolCalls(messages);
        if (update.error) {
          result = [...result, {
            id: `err-${Date.now()}-${++idCounter}`,
            role: "system" as const,
            content: update.error,
            timestamp: Date.now(),
          }];
        }
        return result;
      }

      case "finalize":
        return finalizeAllToolCalls(messages);

      case "batch": {
        let result = messages;
        for (const sub of update.updates) {
          result = this.applyUpdate(result, sub, tools);
        }
        return result;
      }

      default:
        return messages;
    }
  }
}

/** Mark all "running" tool calls across all messages as "done". */
function finalizeAllToolCalls(messages: AgentMessage[]): AgentMessage[] {
  let changed = false;
  const result = messages.map((msg) => {
    if (!msg.toolCalls?.some((tc) => tc.status === "running")) return msg;
    changed = true;
    return {
      ...msg,
      toolCalls: msg.toolCalls!.map((tc) =>
        tc.status === "running" ? { ...tc, status: "done" as const } : tc,
      ),
    };
  });
  return changed ? result : messages;
}

/** Update a specific message by ID. */
function updateMessage(
  messages: AgentMessage[],
  id: string,
  updater: (msg: AgentMessage) => AgentMessage,
): AgentMessage[] {
  const idx = messages.findIndex((m) => m.id === id);
  if (idx < 0) return messages;
  const result = [...messages];
  result[idx] = updater(result[idx]);
  return result;
}

/** Merge new tool calls into existing ones by ID. */
function mergeToolCalls(
  existing: AgentToolCall[] | undefined,
  incoming: AgentToolCall[] | undefined,
): AgentToolCall[] | undefined {
  if (!incoming?.length) return existing;
  if (!existing?.length) return incoming;

  const merged = existing.slice();
  const positions = new Map<string, number>();
  for (let i = 0; i < existing.length; i++) {
    if (!positions.has(existing[i].id)) positions.set(existing[i].id, i);
  }
  for (const tc of incoming) {
    const index = positions.get(tc.id);
    if (index === undefined) {
      positions.set(tc.id, merged.length);
      merged.push(tc);
    } else {
      merged[index] = { ...merged[index], ...tc };
    }
  }
  return merged;
}
