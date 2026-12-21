import React, { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { trackDivider } from "../utils/dividerDrag";
import { holdTranscript } from "./transcriptResize";
import { runAgentPrompt } from "./agentTransport";
import { Icon } from "../components/Icon";
import { showToast } from "../ui";
import {
  clearSessionAttention,
  markSessionWorking,
  setSessionAttention,
} from "../stores/attention";

export const AGENT_PANEL_ATTENTION_ID = "__agent_panel__";
import { AgentMessageView, AgentTypingIndicator } from "./AgentMessage";
import { ConversationList } from "./ConversationList";
import { CODEX_MODELS, DEFAULT_CODEX_MODEL, codexModel } from "./codexModels";
import { OrchestratePanel } from "./OrchestratePanel";
import { ChatRun, updateConversation } from "./chatRun";
import { StreamSyntax } from "./streamSyntax";
import type { Highlighted } from "./codeTokens";
import {
  loadAgentSettings,
  saveAgentSettings,
  loadConversations,
  ConversationWriter,
} from "./agentStorage";
import type {
  AgentMessage,
  AgentConversation,
  AgentMode,
  AgentProvider,
  AgentSettings,
  AgentLaunchSettings,
  ReasoningEffort,
} from "./agentTypes";

type Props = {
  onClose: () => void;
  projectBasePath?: string;
  onCreateTerminalSession?: (command: string) => void;
  onCreateTaskSession?: (command: string, name: string) => Promise<string>;
  onActivateSession?: (sessionId: string) => void;
};

// Changing the selected terminal or typing into the composer leaves the
// published message array intact. Skip walking the transcript in both cases.
const Messages = React.memo(function Messages({ messages, highlight }: {
  messages: AgentMessage[];
  highlight?: Highlighted;
}) {
  return messages.map((message, index) => <AgentMessageView key={message.id} message={message}
    highlight={index === messages.length - 1 ? highlight : undefined} />);
});

let runSeqCounter = 0;
function nextClientRunId(prefix: string): string {
  return `${prefix}-${Date.now()}-${++runSeqCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

let msgIdCounter = 0;
function nextMsgId() {
  return `umsg-${Date.now()}-${++msgIdCounter}`;
}

type McpRegistrationResult = {
  mcpConfigOk: boolean;
  claudeCode: { success: boolean; error: string | null };
  codex: { success: boolean; error: string | null };
  agy: { success: boolean; error: string | null };
};

const CLAUDE_MODELS = [
  { value: "", label: "Default" },
  { value: "fable", label: "Fable 5.2" },
  { value: "opus", label: "Opus 5.5" },
  { value: "sonnet", label: "Sonnet 5.5" },
  { value: "haiku", label: "Haiku 5.5" },
  { value: "opusplan", label: "Opus Plan" },
];

// Alias values the claude CLI accepts via --model (everything except "Default").
const CLAUDE_MODEL_ALIASES = CLAUDE_MODELS.map((m) => m.value).filter(Boolean);

const AGY_MODELS = [
  { value: "", label: "Default" },
  { value: "gemini-4-neon", label: "Gemini 4 Neon" },
  { value: "gemini-4-carbon", label: "Gemini 4 Carbon" },
  { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { value: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { value: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { value: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
  { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
];

const AGY_MODEL_SLUGS = AGY_MODELS.map((m) => m.value).filter(Boolean);

function modelSupportsEffort(provider: AgentProvider, model: string | undefined): boolean {
  if (provider !== "agy") return true;
  const trimmed = model?.trim().toLowerCase() ?? "";
  if (!trimmed) return false;
  if (trimmed.includes("orchestrator")) return false;
  if (/-(?:low|medium|high|xhigh|max)$/.test(trimmed)) return false;
  return true;
}

const ALL_MODELS = [...CLAUDE_MODELS, ...CODEX_MODELS, ...AGY_MODELS];

function normalizeProvider(provider: string | undefined): "claude-code" | "codex" | "agy" {
  if (provider === "codex") return "codex";
  if (provider === "agy") return "agy";
  return "claude-code";
}

function providerDisplayName(provider: string | undefined): string {
  if (provider === "codex") return "Codex";
  if (provider === "agy") return "Antigravity";
  return "Claude Code";
}

function modelsForProvider(provider: string): { value: string; label: string }[] {
  if (provider === "codex") return CODEX_MODELS;
  if (provider === "agy") return AGY_MODELS;
  return CLAUDE_MODELS;
}

function modelDisplayLabel(model: string | undefined, provider: string): string {
  if (provider === "codex") model = codexModel(model);
  if (!model) return "Default";
  const opt = ALL_MODELS.find((o) => o.value === model);
  return opt ? opt.label : model;
}

function effectiveModelForProvider(provider: AgentProvider, model: string | undefined): string | undefined {
  return provider === "codex" ? codexModel(model) : model?.trim() || undefined;
}

const EFFORT_OPTIONS: { value: ReasoningEffort | ""; label: string; short: string }[] = [
  { value: "", label: "Default", short: "Auto" },
  { value: "high", label: "High", short: "High" },
  { value: "medium", label: "Medium", short: "Med" },
  { value: "low", label: "Low", short: "Low" },
];

function effortDisplayLabel(effort: ReasoningEffort | undefined): string {
  if (!effort) return "Auto";
  const opt = EFFORT_OPTIONS.find((o) => o.value === effort);
  return opt ? opt.short : effort;
}

export function AgentPanel({ onClose, projectBasePath, onCreateTerminalSession, onCreateTaskSession, onActivateSession }: Props) {
  const [settings, setSettings] = useState<AgentSettings>(() => {
    const loaded = loadAgentSettings();
    // Orchestrator mode is disabled in the UI; coerce stale persisted state to chat
    // so users never land on a blank panel when projectBasePath is absent.
    return loaded.mode === "orchestrate" ? { ...loaded, mode: "chat" } : loaded;
  });
  const [writer] = useState(() => new ConversationWriter(loadConversations()));
  const [conversations, setConversations] = useState(() => writer.current);
  const [activeConvId, setActiveConvId] = useState<string | null>(() => writer.current[0]?.id ?? null);
  const [input, setInput] = useState("");
  const [runningConvId, setRunningConvId] = useState<string | null>(null);
  const running = runningConvId !== null;
  const [showSettings, setShowSettings] = useState(false);
  const [showConvList, setShowConvList] = useState(false);
  const [showModelDropdown, setShowModelDropdown] = useState(false);
  const [providerSwitchNotice, setProviderSwitchNotice] = useState<string | null>(null);
  const [showEffortDropdown, setShowEffortDropdown] = useState(false);
  const [mcpRegResult, setMcpRegResult] = useState<McpRegistrationResult | null>(null);
  const [mcpRegLoading, setMcpRegLoading] = useState(false);
  const [inputAreaHeight, setInputAreaHeight] = useState<number | null>(null);
  const inputAreaRef = useRef<HTMLDivElement | null>(null);
  const runRef = useRef<ChatRun | null>(null);
  const syntaxRef = useRef<StreamSyntax | null>(null);
  const [highlight, setHighlight] = useState<Highlighted>();
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const followReplyRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const modelDropdownRef = useRef<HTMLDivElement | null>(null);
  const effortDropdownRef = useRef<HTMLDivElement | null>(null);
  const activeConvIdRef = useRef(activeConvId);
  const saveImmediatelyRef = useRef(false);

  const doMcpRegistration = useCallback(async () => {
    setMcpRegLoading(true);
    try {
      const result = await invoke<McpRegistrationResult>("register_mcp_with_agents", {});
      setMcpRegResult(result);
    } catch (err) {
      setMcpRegResult({
        mcpConfigOk: false,
        claudeCode: { success: false, error: String(err) },
        codex: { success: false, error: String(err) },
        agy: { success: false, error: String(err) },
      });
    } finally {
      setMcpRegLoading(false);
    }
  }, []);

  activeConvIdRef.current = activeConvId;
  const activeConv = conversations.find((c) => c.id === activeConvId) ?? null;

  // Sync external control server toggles with actual backend state on mount
  // and whenever the Settings view is opened.
  useEffect(() => {
    let cancelled = false;
    void invoke<{
      apiEnabled: boolean;
      mcpEnabled: boolean;
      apiRunning: boolean;
      mcpRunning: boolean;
    }>("get_server_status")
      .then((status) => {
        if (cancelled) return;
        setSettings((prev) => {
          if (prev.apiEnabled === status.apiEnabled && prev.mcpEnabled === status.mcpEnabled) {
            return prev;
          }
          return {
            ...prev,
            apiEnabled: status.apiEnabled,
            mcpEnabled: status.mcpEnabled,
          };
        });
      })
      .catch(() => {
        // Best-effort sync; keep local preference if backend query fails.
      });
    return () => {
      cancelled = true;
    };
  }, [showSettings]);

  // Persist settings
  useEffect(() => {
    saveAgentSettings(settings);
  }, [settings]);

  // Debounce streaming updates. A completed run saves immediately.
  useEffect(() => {
    writer.update(conversations, saveImmediatelyRef.current);
    saveImmediatelyRef.current = false;
  }, [writer, conversations, running]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      const run = runRef.current;
      syntaxRef.current?.close();
      syntaxRef.current = null;
      if (run) {
        runRef.current = null;
        writer.update(updateConversation(writer.current, run.finish()), true);
        clearSessionAttention(AGENT_PANEL_ATTENTION_ID, ["working"]);
        void invoke("stop_agent", { runId: run.id }).catch(() => {});
      } else writer.flush();
    };
  }, [writer]);

  // Sync provider/model to active conversation when switching
  useEffect(() => {
    if (activeConv) {
      setSettings((s) => {
        const convProvider = normalizeProvider(activeConv.provider);
        const convModel = activeConv.model;
        if (s.provider === convProvider && s.model === convModel) return s;
        return { ...s, provider: convProvider as AgentProvider, model: convModel };
      });
    }
  }, [activeConvId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Follow the response until the reader scrolls up. Never scroll an outer
  // workspace container or queue a second frame for each streamed update.
  React.useLayoutEffect(() => {
    followReplyRef.current = true;
  }, [activeConvId, showSettings]);

  React.useLayoutEffect(() => {
    const list = messagesRef.current;
    if (list && followReplyRef.current) list.scrollTop = list.scrollHeight;
  }, [activeConv?.messages, showSettings]);

  // Close model dropdown on click outside
  useEffect(() => {
    if (!showModelDropdown) return;
    function handleClick(e: MouseEvent) {
      if (modelDropdownRef.current && !modelDropdownRef.current.contains(e.target as Node)) {
        setShowModelDropdown(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [showModelDropdown]);

  // Close effort dropdown on click outside
  useEffect(() => {
    if (!showEffortDropdown) return;
    function handleClick(e: MouseEvent) {
      if (effortDropdownRef.current && !effortDropdownRef.current.contains(e.target as Node)) {
        setShowEffortDropdown(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [showEffortDropdown]);

  // Auto-dismiss provider switch notice
  useEffect(() => {
    if (!providerSwitchNotice) return;
    const timer = setTimeout(() => setProviderSwitchNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [providerSwitchNotice]);

  // Auto-resize textarea
  const autoResize = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 150) + "px";
  }, []);

  const onInputAreaResizeStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const area = inputAreaRef.current;
    if (!area || event.button !== 0 || !event.isPrimary) return;
    resizeCleanupRef.current?.();
    const start = area.offsetHeight;
    const saved = area.style.height;
    const releaseTranscript = holdTranscript(area.parentElement, false);
    let height = start;
    resizeCleanupRef.current = trackDivider(event, "y", delta => {
      height = Math.max(80, Math.min(Math.round(start - delta), 500));
      area.style.height = height + "px";
    }, commit => {
      resizeCleanupRef.current = null;
      releaseTranscript?.();
      if (commit && height !== start) setInputAreaHeight(height);
      else area.style.height = saved;
    });
  }, []);

  const publishConversation = useCallback((snapshot: AgentConversation, hint?: Highlighted) => {
    setHighlight(hint);
    setConversations((prev) => updateConversation(prev, snapshot));
  }, []);

  const finishRun = useCallback((run: ChatRun, error?: string, stopped = false) => {
    // A cancelled start may reject after another prompt has already started.
    if (runRef.current !== run) return;
    runRef.current = null;
    syntaxRef.current?.close();
    syntaxRef.current = null;
    setRunningConvId(null);
    saveImmediatelyRef.current = true;
    publishConversation(run.finish(error));
    if (stopped) {
      clearSessionAttention(AGENT_PANEL_ATTENTION_ID, ["working"]);
      return;
    }
    const failure = run.failure ?? error;
    setSessionAttention(AGENT_PANEL_ATTENTION_ID, failure ? "error" : "done", {
      reason: failure ? failure.split("\n")[0] : "Response ready",
      source: "agent-panel",
      sessionName: "Agent Panel",
      isForegroundSession: activeConvIdRef.current === run.conversation.id && Boolean(messagesRef.current),
      windowFocused: document.hasFocus(),
    });
  }, [publishConversation]);

  const createConversation = useCallback((): AgentConversation => {
    const provider = settings.provider === "terminal" ? "claude-code" : settings.provider;
    const conv: AgentConversation = {
      id: `conv-${Date.now()}`,
      sessionId: null,
      messages: [],
      provider,
      model: effectiveModelForProvider(provider, settings.model),
      createdAt: Date.now(),
    };
    setConversations((prev) => [conv, ...prev]);
    setActiveConvId(conv.id);
    return conv;
  }, [settings.provider, settings.model]);

  const deleteConversation = useCallback((id: string) => {
    const remaining = writer.current.filter((c) => c.id !== id);
    setConversations((prev) => prev.filter((c) => c.id !== id));
    if (id === activeConvId) {
      setActiveConvId(remaining.length > 0 ? remaining[0].id : null);
    }
  }, [activeConvId, writer]);

  const sendMessage = useCallback(async () => {
    const text = input.trim();
    if (!text || running || runRef.current) return;

    const userMsg: AgentMessage = {
      id: nextMsgId(),
      role: "user",
      content: text,
      timestamp: Date.now(),
    };

    let conv = activeConv;
    if (!conv) {
      conv = createConversation();
    }

    const clientRunId = nextClientRunId("agent");
    const convProvider = normalizeProvider(conv.provider);
    const effectiveModel = effectiveModelForProvider(convProvider, settings.model);
    const syntax = new StreamSyntax(publishConversation);
    syntaxRef.current = syntax;
    const run = new ChatRun(clientRunId, {
      ...conv,
      messages: [...conv.messages, userMsg],
      model: effectiveModel,
    }, syntax.publish);
    runRef.current = run;
    followReplyRef.current = true;
    publishConversation(run.conversation);
    setInput("");
    setRunningConvId(conv.id);
    markSessionWorking(AGENT_PANEL_ATTENTION_ID, "agent-panel");

    // Reset textarea height
    if (inputRef.current) {
      inputRef.current.style.height = "auto";
    }

    try {
      const launchSettings: AgentLaunchSettings = {
        provider: convProvider,
        model: effectiveModel,
        effort: modelSupportsEffort(convProvider, effectiveModel) ? settings.effort : undefined,
        allowedTools: settings.allowedTools,
      };

      const exitCode = await runAgentPrompt({
        prompt: text,
        sessionId: conv.sessionId,
        settings: launchSettings,
        runId: clientRunId,
      }, record => run.addOutput(record), line => run.addStderr(line));
      if (runRef.current === run) finishRun(run, run.exitError(exitCode));
    } catch (err) {
      finishRun(run, String(err));
    }
  }, [input, running, activeConv, settings, createConversation, publishConversation, finishRun]);

  const stopAgent = useCallback(async () => {
    const run = runRef.current;
    if (!run) return;
    finishRun(run, undefined, true);
    await invoke("stop_agent", { runId: run.id }).catch(() => {});
  }, [finishRun]);

  const switchProvider = useCallback((newProvider: AgentProvider) => {
    if (settings.provider === newProvider) return;
    // If current conversation has messages, create a new one for the new provider
    const needsNewConv = activeConv && activeConv.messages.length > 0;
    const nextModel = effectiveModelForProvider(newProvider, undefined);
    setSettings((s) => ({ ...s, provider: newProvider, model: nextModel }));
    if (needsNewConv) {
      const providerLabel = providerDisplayName(newProvider);
      setProviderSwitchNotice(`Switched to ${providerLabel}. Previous chat moved to history.`);
      // Create a new conversation with the new provider
      const conv: AgentConversation = {
        id: `conv-${Date.now()}`,
        sessionId: null,
        messages: [],
        provider: newProvider,
        model: nextModel,
        createdAt: Date.now(),
      };
      setConversations((prev) => [conv, ...prev]);
      setActiveConvId(conv.id);
    } else if (activeConv) {
      // Empty conversation — just update its provider
      setConversations((prev) => {
        const idx = prev.findIndex((c) => c.id === activeConv.id);
        if (idx < 0) return prev;
        const result = [...prev];
        result[idx] = { ...prev[idx], provider: newProvider, model: nextModel };
        return result;
      });
    }
  }, [settings.provider, activeConv]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void sendMessage();
      }
    },
    [sendMessage],
  );

  const switchToTerminal = useCallback(async () => {
    try {
      const provider = normalizeProvider(settings.provider);
      const model = effectiveModelForProvider(provider, settings.model);
      const command: string = await invoke("get_agent_terminal_command", {
        provider,
        extraArgs: model ? ["--model", model] : undefined,
      });
      onCreateTerminalSession?.(command);
    } catch (err) {
      console.error("Failed to get agent terminal command:", err);
    }
  }, [settings.provider, settings.model, onCreateTerminalSession]);

  // Settings panel
  if (showSettings) {
    return (
      <aside className="agentPanel">
        <div className="agentHeader">
          <span className="agentHeaderTitle">Agent Settings</span>
          <button
            type="button"
            className="btnSmall btnIcon"
            onClick={() => setShowSettings(false)}
            title="Back"
          >
            <Icon name="chevron-left" />
          </button>
        </div>
        <div className="agentSettingsBody">
          <label className="agentSettingsLabel">
            Provider
            <select
              className="agentSettingsSelect"
              value={settings.provider}
              onChange={(e) => {
                const nextProvider = e.target.value as AgentProvider;
                switchProvider(nextProvider);
              }}
            >
              <option value="claude-code">Claude Code</option>
              <option value="codex">Codex</option>
              <option value="agy">Antigravity (AGY)</option>
            </select>
          </label>

          <label className="agentSettingsLabel">
            Mode
            <select
              className="agentSettingsSelect"
              value={settings.mode}
              onChange={(e) =>
                setSettings((s) => ({ ...s, mode: e.target.value as AgentMode }))
              }
            >
              <option value="chat">Agent (Headless Chat)</option>
              {/* <option value="orchestrate">Orchestrator (Multi-Agent, Alpha)</option> */}
              <option value="terminal">Terminal (Interactive)</option>
            </select>
          </label>

          {settings.provider === "claude-code" && (
            <label className="agentSettingsLabel">
              Model
              <select
                className="agentSettingsSelect"
                value={
                  settings.model === undefined ? ""
                  : CLAUDE_MODEL_ALIASES.includes(settings.model) ? settings.model
                  : "custom"
                }
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "custom") {
                    setSettings((s) => ({ ...s, model: s.model && !CLAUDE_MODEL_ALIASES.includes(s.model) ? s.model : "" }));
                  } else {
                    setSettings((s) => ({ ...s, model: v || undefined }));
                  }
                }}
              >
                {CLAUDE_MODELS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
                <option value="custom">Custom...</option>
              </select>
            </label>
          )}
          {settings.provider === "claude-code" &&
            settings.model !== undefined &&
            !CLAUDE_MODEL_ALIASES.includes(settings.model) && (
            <label className="agentSettingsLabel">
              Custom Model ID
              <input
                className="agentSettingsInput"
                type="text"
                placeholder="e.g. claude-sonnet-5-5"
                value={settings.model}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, model: e.target.value }))
                }
              />
            </label>
          )}

          {settings.provider === "codex" && (
            <label className="agentSettingsLabel">
              Model
              <select
                className="agentSettingsSelect"
                value={
                  settings.model === undefined ? DEFAULT_CODEX_MODEL
                  : CODEX_MODELS.some((o) => o.value === settings.model) ? settings.model
                  : "custom"
                }
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "custom") {
                    setSettings((s) => ({ ...s, model: s.model && !CODEX_MODELS.some((o) => o.value === s.model) ? s.model : "" }));
                  } else {
                    setSettings((s) => ({ ...s, model: v || undefined }));
                  }
                }}
              >
                {CODEX_MODELS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
                <option value="custom">Custom...</option>
              </select>
            </label>
          )}
          {settings.provider === "codex" &&
            settings.model !== undefined &&
            !CODEX_MODELS.some((o) => o.value === settings.model) && (
            <label className="agentSettingsLabel">
              Custom Model ID
              <input
                className="agentSettingsInput"
                type="text"
                placeholder="e.g. gpt-6.2-sol"
                value={settings.model}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, model: e.target.value }))
                }
              />
            </label>
          )}

          {settings.provider === "agy" && (
            <label className="agentSettingsLabel">
              Model
              <select
                className="agentSettingsSelect"
                value={
                  settings.model === undefined ? ""
                  : AGY_MODEL_SLUGS.includes(settings.model) ? settings.model
                  : "custom"
                }
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === "custom") {
                    setSettings((s) => ({
                      ...s,
                      model: s.model && !AGY_MODEL_SLUGS.includes(s.model) ? s.model : "",
                    }));
                  } else {
                    setSettings((s) => ({ ...s, model: v || undefined }));
                  }
                }}
              >
                {AGY_MODELS.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
                <option value="custom">Custom...</option>
              </select>
            </label>
          )}
          {settings.provider === "agy" &&
            settings.model !== undefined &&
            !AGY_MODEL_SLUGS.includes(settings.model) && (
            <label className="agentSettingsLabel">
              Custom Model ID
              <input
                className="agentSettingsInput"
                type="text"
                placeholder="e.g. gemini-4-neon (from 'agy models')"
                value={settings.model}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, model: e.target.value }))
                }
              />
            </label>
          )}

          <div className="agentSettingsDivider" />

          <h4 className="agentSettingsSectionTitle">External Control Servers</h4>

          <label className="agentSettingsToggle">
            <span className="toggleSwitch">
              <input
                type="checkbox"
                checked={settings.apiEnabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setSettings((s) => ({ ...s, apiEnabled: enabled }));
                  void invoke("set_api_enabled", { enabled }).catch((err) => {
                    setSettings((s) => ({ ...s, apiEnabled: !enabled }));
                    showToast({
                      tone: "error",
                      message: `Failed to update JSON-RPC API server: ${String(err)}`,
                    });
                  });
                }}
              />
              <span className="toggleTrack" />
            </span>
            <span>JSON-RPC API (Unix socket)</span>
          </label>

          <label className="agentSettingsToggle">
            <span className="toggleSwitch">
              <input
                type="checkbox"
                checked={settings.mcpEnabled}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setSettings((s) => ({ ...s, mcpEnabled: enabled }));
                  void invoke("set_mcp_enabled", { enabled }).catch((err) => {
                    setSettings((s) => ({ ...s, mcpEnabled: !enabled }));
                    showToast({
                      tone: "error",
                      message: `Failed to update MCP server: ${String(err)}`,
                    });
                  });
                }}
              />
              <span className="toggleTrack" />
            </span>
            <span>MCP Server (HTTP)</span>
          </label>

          <div className="agentSettingsDivider" />

          <h4 className="agentSettingsSectionTitle">MCP Registration</h4>
          <p className="agentSettingsHint">
            Register the MCP server with agent CLIs so it's available in all sessions.
          </p>

          {mcpRegResult && (
            <div className="agentMcpRegStatus">
              <div className="agentMcpRegRow">
                <span className={mcpRegResult.claudeCode.success ? "agentMcpRegOk" : "agentMcpRegErr"}>
                  {mcpRegResult.claudeCode.success ? "\u2713" : "\u2717"}
                </span>
                <span>Claude Code</span>
                {mcpRegResult.claudeCode.error && (
                  <span className="agentMcpRegErrMsg">{mcpRegResult.claudeCode.error}</span>
                )}
              </div>
              <div className="agentMcpRegRow">
                <span className={mcpRegResult.codex.success ? "agentMcpRegOk" : "agentMcpRegErr"}>
                  {mcpRegResult.codex.success ? "\u2713" : "\u2717"}
                </span>
                <span>Codex</span>
                {mcpRegResult.codex.error && (
                  <span className="agentMcpRegErrMsg">{mcpRegResult.codex.error}</span>
                )}
              </div>
              {mcpRegResult.agy && (
                <div className="agentMcpRegRow">
                  <span className={mcpRegResult.agy.success ? "agentMcpRegOk" : "agentMcpRegErr"}>
                    {mcpRegResult.agy.success ? "\u2713" : "\u2717"}
                  </span>
                  <span>Antigravity (AGY)</span>
                  {mcpRegResult.agy.error && (
                    <span className="agentMcpRegErrMsg">{mcpRegResult.agy.error}</span>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="btnSmall"
            onClick={() => void doMcpRegistration()}
            disabled={mcpRegLoading}
            style={{ marginTop: 6 }}
          >
            {mcpRegLoading ? "Registering\u2026" : mcpRegResult ? "Re-register" : "Register MCP"}
          </button>
        </div>
      </aside>
    );
  }

  // Terminal mode
  if (settings.mode === "terminal") {
    return (
      <aside className="agentPanel">
        <div className="agentHeader">
          <span className="agentHeaderTitle">Agent</span>
          <div className="agentHeaderActions">
            <button
              type="button"
              className="btnSmall btnIcon"
              onClick={() => setShowSettings(true)}
              title="Settings"
            >
              <Icon name="settings" />
            </button>
            <button type="button" className="btnSmall btnIcon" onClick={onClose} title="Close">
              <Icon name="close" />
            </button>
          </div>
        </div>
        <div className="agentTerminalPlaceholder">
          <p>Terminal mode runs the agent in an interactive PTY session.</p>
          <button
            type="button"
            className="btnSmall"
            onClick={() => void switchToTerminal()}
          >
            Launch {providerDisplayName(settings.provider)} Terminal
          </button>
        </div>
      </aside>
    );
  }

  // ── Orchestrate mode ──
  if (settings.mode === "orchestrate") {
    return (
      <aside className="agentPanel">
        <div className="agentHeader">
          <span className="agentHeaderTitle">Agent</span>
          <div className="agentHeaderActions">
            <button
              type="button"
              className="btnSmall btnIcon"
              onClick={() => setShowSettings(true)}
              title="Settings"
            >
              <Icon name="settings" />
            </button>
            <button type="button" className="btnSmall btnIcon" onClick={onClose} title="Close">
              <Icon name="close" />
            </button>
          </div>
        </div>
        <div className="agentModeBar">
          <button
            type="button"
            className="agentModeTab"
            onClick={() => setSettings((s) => ({ ...s, mode: "chat" }))}
          >
            Agent
          </button>
          <button
            type="button"
            className="agentModeTab agentModeTabActive"
          >
            Orchestrator (Alpha)
          </button>
        </div>
        {onCreateTaskSession && onActivateSession && projectBasePath && (
          <OrchestratePanel
            settings={settings}
            projectBasePath={projectBasePath}
            onCreateTaskSession={onCreateTaskSession}
            onActivateSession={onActivateSession}
          />
        )}
      </aside>
    );
  }

  // Chat mode
  const messages = activeConv?.messages ?? [];
  const lastMsg = messages[messages.length - 1];
  const showTyping = running && runningConvId === activeConvId && (!lastMsg || lastMsg.role !== "assistant");
  const providerName = providerDisplayName(settings.provider);

  return (
    <aside className="agentPanel">
      <div className="agentHeader">
        <div className="agentHeaderLeft">
          {running && <span className="agentSpinner" />}
          <span className="agentHeaderTitle">{running ? "Agent working\u2026" : "Agent"}</span>
        </div>
        <div className="agentHeaderActions">
          <button
            type="button"
            className="btnSmall btnIcon"
            onClick={() => setShowConvList((p) => !p)}
            title="Conversations"
          >
            <Icon name="history" />
          </button>
          <button
            type="button"
            className="btnSmall btnIcon"
            onClick={() => {
              createConversation();
            }}
            title="New conversation"
          >
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className="btnSmall btnIcon"
            onClick={() => setShowSettings(true)}
            title="Settings"
          >
            <Icon name="settings" />
          </button>
          <button type="button" className="btnSmall btnIcon" onClick={onClose} title="Close">
            <Icon name="close" />
          </button>
        </div>
      </div>
      <div className="agentModeBar">
        <button
          type="button"
          className="agentModeTab agentModeTabActive"
        >
          Agent
        </button>
        {/* <button
          type="button"
          className="agentModeTab"
          onClick={() => setSettings((s) => ({ ...s, mode: "orchestrate" }))}
        >
          Orchestrator (Alpha)
        </button> */}
      </div>
      {running && <div className="agentProgressBar" />}

      {showConvList && (
        <ConversationList
          conversations={conversations}
          activeConvId={activeConvId}
          onSelect={(id) => setActiveConvId(id)}
          onDelete={deleteConversation}
          onClose={() => setShowConvList(false)}
        />
      )}

      <div
        ref={messagesRef}
        className="agentMessages"
        onScroll={(event) => {
          const list = event.currentTarget;
          followReplyRef.current = list.scrollHeight - list.scrollTop - list.clientHeight <= 48;
        }}
      >
        {providerSwitchNotice && (
          <div className="agentSwitchNotice">
            <Icon name="history" size={13} />
            <span>{providerSwitchNotice}</span>
            <button type="button" className="agentSwitchNoticeClose" onClick={() => setProviderSwitchNotice(null)}>&times;</button>
          </div>
        )}
        {messages.length === 0 && !running && (
          <div className="agentEmpty">
            <div className="agentEmptyIcon">
              <Icon name="wand" size={28} />
            </div>
            <div className="agentEmptyTitle">{providerName}</div>
            <div className="agentEmptyHint">
              Send a message to start a conversation.
              <br />
              The agent can control this app via MCP tools.
            </div>
          </div>
        )}
        <Messages messages={messages} highlight={activeConvId === runningConvId ? highlight : undefined} />
        {showTyping && <AgentTypingIndicator />}
      </div>

      <div
        className="agentInputArea"
        ref={inputAreaRef}
        style={inputAreaHeight ? { height: inputAreaHeight } : undefined}
      >
        <div className="agentInputResizeHandle" onPointerDown={onInputAreaResizeStart}>
          <div className="agentInputResizeGrip" />
        </div>
        <div className="agentInputControls">
          <div className="agentProviderToggle">
            <button
              type="button"
              className={`agentProviderBtn ${normalizeProvider(settings.provider) === "claude-code" ? "agentProviderBtnActive" : ""}`}
              onClick={() => switchProvider("claude-code")}
              disabled={running}
            >
              Claude Code
            </button>
            <button
              type="button"
              className={`agentProviderBtn ${normalizeProvider(settings.provider) === "codex" ? "agentProviderBtnActive" : ""}`}
              onClick={() => switchProvider("codex")}
              disabled={running}
            >
              Codex
            </button>
            <button
              type="button"
              className={`agentProviderBtn ${normalizeProvider(settings.provider) === "agy" ? "agentProviderBtnActive" : ""}`}
              onClick={() => switchProvider("agy")}
              disabled={running}
            >
              AGY
            </button>
          </div>

          <div className="agentModelChipWrap" ref={modelDropdownRef}>
            <button
              type="button"
              className="agentModelChip"
              onClick={() => setShowModelDropdown((p) => !p)}
              disabled={running}
            >
              {modelDisplayLabel(settings.model, settings.provider)}
              <Icon name="chevron-down" size={12} />
            </button>
            {showModelDropdown && (
              <div className="agentModelDropdown">
                {modelsForProvider(settings.provider).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`agentModelDropdownItem ${(effectiveModelForProvider(settings.provider, settings.model) ?? "") === opt.value ? "agentModelDropdownItemActive" : ""}`}
                    onClick={() => {
                      setSettings((s) => ({ ...s, model: opt.value || undefined }));
                      setShowModelDropdown(false);
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {modelSupportsEffort(
            normalizeProvider(settings.provider),
            effectiveModelForProvider(normalizeProvider(settings.provider), settings.model),
          ) && (
            <div className="agentModelChipWrap" ref={effortDropdownRef}>
              <button
                type="button"
                className="agentModelChip"
                onClick={() => setShowEffortDropdown((p) => !p)}
                disabled={running}
                title="Reasoning effort"
              >
                {effortDisplayLabel(settings.effort)}
                <Icon name="chevron-down" size={12} />
              </button>
              {showEffortDropdown && (
                <div className="agentModelDropdown">
                  {EFFORT_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`agentModelDropdownItem ${(settings.effort ?? "") === opt.value ? "agentModelDropdownItemActive" : ""}`}
                      onClick={() => {
                        setSettings((s) => ({ ...s, effort: (opt.value || undefined) as ReasoningEffort | undefined }));
                        setShowEffortDropdown(false);
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="agentInputRow">
          <textarea
            ref={inputRef}
            className="agentInput"
            value={input}
            onChange={(e) => { setInput(e.target.value); autoResize(); }}
            onKeyDown={handleKeyDown}
            placeholder="Message the agent..."
            disabled={running}
          />
          <div className="agentInputActions">
            {running ? (
              <button
                type="button"
                className="btnSmall agentStopBtn"
                onClick={() => void stopAgent()}
              >
                <Icon name="stop" size={14} />
                Stop
              </button>
            ) : (
              <button
                type="button"
                className="btnSmall agentSendBtn"
                onClick={() => void sendMessage()}
                disabled={!input.trim()}
              >
                Send
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
