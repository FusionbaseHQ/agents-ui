import type { AgentConversation, AgentSettings, Plan } from "./agentTypes";

const SETTINGS_KEY = "agents-ui-agent-settings-v1";
const CONVERSATIONS_KEY = "agents-ui-agent-conversations-v1";
const PLANS_KEY = "agents-ui-agent-plans-v1";
const MAX_CONVERSATIONS = 20;
const MAX_PLANS = 20;
const MAX_STORED_TEXT_CHARS = 32_768;

function truncateStoredText(text: string | undefined): string | undefined {
  if (!text || text.length <= MAX_STORED_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_STORED_TEXT_CHARS)}\n…[truncated for storage]`;
}

function trimConversationsForStorage(conversations: AgentConversation[]): AgentConversation[] {
  return conversations.slice(0, MAX_CONVERSATIONS).map((conv) => ({
    ...conv,
    messages: conv.messages.map((msg) => ({
      ...msg,
      content: truncateStoredText(msg.content) ?? "",
      thinking: truncateStoredText(msg.thinking),
      toolCalls: msg.toolCalls?.map((tc) => ({
        ...tc,
        result: truncateStoredText(tc.result),
      })),
    })),
  }));
}

function trimPlansForStorage(plans: Plan[]): Plan[] {
  return plans.slice(0, MAX_PLANS).map((plan) => ({
    ...plan,
    tasks: plan.tasks.map((task) => ({
      ...task,
      output: task.output ? truncateStoredText(task.output) ?? null : null,
      error: task.error ? truncateStoredText(task.error) ?? null : null,
    })),
  }));
}

function safeWriteList<T>(key: string, items: T[]): boolean {
  let slice = items;
  while (true) {
    try {
      localStorage.setItem(key, JSON.stringify(slice));
      return slice.length === items.length;
    } catch (err) {
      if (slice.length <= 1) {
        console.warn(`[agentStorage] Failed to persist ${key}:`, err);
        return false;
      }
      // Drop oldest entries progressively on QuotaExceededError.
      slice = slice.slice(0, Math.max(1, Math.floor(slice.length / 2)));
    }
  }
}

const RETIRED_CODEX_MODELS = new Set([
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.3-codex",
  "gpt-5.3-codex-spark",
]);

const RETIRED_AGY_MODELS = new Set(["gemini-4-argon"]);

/** Fall back to the provider's default when a saved model no longer exists. */
function dropRetiredModel<T extends { provider?: string; model?: string }>(saved: T): T {
  const retired = saved.provider === "codex" ? RETIRED_CODEX_MODELS
    : saved.provider === "agy" ? RETIRED_AGY_MODELS : null;
  return saved.model && retired?.has(saved.model) ? { ...saved, model: undefined } : saved;
}

export function loadAgentSettings(): AgentSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      return dropRetiredModel<AgentSettings>(JSON.parse(raw));
    }
  } catch { /* ignore */ }
  return {
    mode: "chat",
    provider: "claude-code",
    apiEnabled: true,
    mcpEnabled: true,
  };
}

export function saveAgentSettings(settings: AgentSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch (err) {
    console.warn("[agentStorage] Failed to persist settings:", err);
  }
}

export function loadConversations(): AgentConversation[] {
  try {
    const raw = localStorage.getItem(CONVERSATIONS_KEY);
    // The open chat's model is copied into the settings, so migrate both.
    if (raw) return (JSON.parse(raw) as AgentConversation[]).map(dropRetiredModel);
  } catch { /* ignore */ }
  return [];
}

export function saveConversations(conversations: AgentConversation[]): boolean {
  return safeWriteList(CONVERSATIONS_KEY, trimConversationsForStorage(conversations));
}

// Each edit replaces the conversation array. Keep just the latest snapshot
// and its dirty bit, so opening and closing an unchanged panel doesn't
// serialize the entire transcript or overwrite another window's changes.
export class ConversationWriter {
  private timer?: ReturnType<typeof setTimeout>;
  private dirty = false;

  constructor(public current: AgentConversation[]) {}

  update(next: AgentConversation[], immediate = false) {
    if (this.current !== next) {
      this.current = next;
      this.dirty = true;
    }
    if (immediate) this.flush();
    else if (this.dirty) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.flush(), 500);
    }
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Keep failed or partial saves eligible for a retry on panel close.
    if (this.dirty) this.dirty = !saveConversations(this.current);
  }
}

export function loadPlans(): Plan[] {
  try {
    const raw = localStorage.getItem(PLANS_KEY);
    if (raw) {
      const plans: Plan[] = JSON.parse(raw);
      // Migrate old plans that don't have resultDir
      return plans.map((p) => ({
        ...p,
        resultDir: p.resultDir || `/tmp/.agents-ui/orchestrate/${p.id}`,
      }));
    }
  } catch { /* ignore */ }
  return [];
}

export function savePlans(plans: Plan[]): void {
  safeWriteList(PLANS_KEY, trimPlansForStorage(plans));
}
