import { temporaryPath, type TemporaryTerminal } from "./utils/temporaryTerminals";
import React, { useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Icon } from "./components/Icon";
import {
  GROUP_LABEL, layoutResults, searchHistories, visibleResults, type HistoryMatches, type PaletteCache,
} from "./utils/paletteResults";

type Prompt = {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  pinned?: boolean;
  pinOrder?: number;
};

type RecordingMeta = {
  schemaVersion: number;
  createdAt: number;
  name?: string | null;
  projectId: string;
  sessionPersistId: string;
  cwd: string | null;
  effectId?: string | null;
  bootstrapCommand?: string | null;
};

type RecordingIndexEntry = {
  recordingId: string;
  meta: RecordingMeta | null;
};

type Session = {
  sessionKind?: string;
  temporary?: TemporaryTerminal;
  sshReportedCwd?: string | null;
  id: string;
  name: string;
  command: string;
  cwd: string | null;
  projectId: string;
};

type Project = {
  id: string;
  title: string;
  basePath: string | null;
  symbol?: string | null;
  sshTarget?: string | null;
};

type QuickStartPreset = {
  id: string;
  title: string;
  command: string | null;
  iconSrc?: string | null;
};

type CommandItem = {
  id: string;
  type: "quickstart" | "prompt" | "recording" | "session" | "project" | "action";
  title: string;
  subtitle?: string;
  icon?: string;
  iconSrc?: string;
  iconAlt?: string;
  shortcut?: string;
  pinned?: boolean;
  data?: unknown;
  /** For session items: cached terminal text snippet matching the query */
  terminalMatch?: string;
};

type CommandPaletteProps = {
  isOpen: boolean;
  onClose: () => void;
  prompts: Prompt[];
  recordings: RecordingIndexEntry[];
  sessions: Session[];
  projects: Project[];
  activeSessionId: string | null;
  activeProjectId: string | null;
  quickStarts?: QuickStartPreset[];
  onQuickStart?: (preset: QuickStartPreset) => void;
  onSendPrompt: (prompt: Prompt, mode: "paste" | "send") => void;
  onEditPrompt: (prompt: Prompt) => void;
  onOpenRecording: (recordingId: string, mode: "step" | "all") => void;
  onSwitchSession: (sessionId: string) => void;
  onSelectProject: (projectId: string) => void;
  onNewSession: () => void;
  onOpenSshManager: () => void;
  onNewPrompt: () => void;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onOpenSecureStorageSettings: () => void;
  isRecording: boolean;
  onOpenPromptsPanel: () => void;
  onOpenRecordingsPanel: () => void;
  onOpenAssetsPanel: () => void;
  /** Returns visible terminal text for a session, or empty string if unavailable */
  getTerminalText?: (sessionId: string) => string;
  /** App-provided actions appended to the built-in list (settings, shell picker, …). */
  extraActions?: ExtraPaletteAction[];
};

export type ExtraPaletteAction = {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  shortcut?: string;
  run: () => void;
};

function fuzzyMatch(text: string, query: string): { match: boolean; score: number } {
  if (!query) return { match: true, score: 0 };

  const textLower = text.toLowerCase();
  const queryLower = query.toLowerCase();

  // Exact match gets highest score
  if (textLower === queryLower) return { match: true, score: 100 };

  // Starts with gets high score
  if (textLower.startsWith(queryLower)) return { match: true, score: 90 };

  // Contains gets medium score
  if (textLower.includes(queryLower)) return { match: true, score: 70 };

  // Fuzzy match: all query chars must appear in order
  let queryIndex = 0;
  let consecutiveMatches = 0;
  let maxConsecutive = 0;

  for (let i = 0; i < textLower.length && queryIndex < queryLower.length; i++) {
    if (textLower[i] === queryLower[queryIndex]) {
      queryIndex++;
      consecutiveMatches++;
      maxConsecutive = Math.max(maxConsecutive, consecutiveMatches);
    } else {
      consecutiveMatches = 0;
    }
  }

  if (queryIndex === queryLower.length) {
    return { match: true, score: 30 + maxConsecutive * 5 };
  }

  return { match: false, score: 0 };
}

function formatTimeAgo(timestamp: number): string {
  const now = Date.now();
  const diff = now - timestamp;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function CommandPalette({
  isOpen,
  onClose,
  prompts,
  recordings,
  sessions,
  projects,
  activeSessionId,
  activeProjectId,
  quickStarts,
  onQuickStart,
  onSendPrompt,
  onEditPrompt,
  onOpenRecording,
  onSwitchSession,
  onSelectProject,
  onNewSession,
  onOpenSshManager,
  onNewPrompt,
  onStartRecording,
  onStopRecording,
  onOpenSecureStorageSettings,
  isRecording,
  onOpenPromptsPanel,
  onOpenRecordingsPanel,
  onOpenAssetsPanel,
  getTerminalText,
  extraActions,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const terminalTextCacheRef = useRef<PaletteCache>(new Map());
  const [history, setHistory] = useState<{ query: string; results: HistoryMatches; complete: boolean }>();
  const nativeSearch = "__TAURI_INTERNALS__" in window && /Macintosh|Mac OS X/.test(navigator.userAgent);
  const searchIds = isOpen ? JSON.stringify(sessions.filter(s => s.sessionKind !== "vnc").map(s => s.id)) : "";
  const searchQuery = query.trim();
  useEffect(() => {
    if (!searchIds || searchQuery.length < 2) { setHistory(undefined); return; }
    let current = true;
    const timer = window.setTimeout(() => {
      void searchHistories(JSON.parse(searchIds), searchQuery,
        nativeSearch ? (ids, query) => invoke<HistoryMatches>("search_terminal_history", { ids, query }) : undefined,
        getTerminalText, terminalTextCacheRef.current, () => current,
        (results, complete) => setHistory({ query: searchQuery, results, complete }));
    }, nativeSearch ? 50 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [searchIds, searchQuery, nativeSearch, getTerminalText]);

  // Build unified command items
  const allItems = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [];

    // Pinned prompts first (with shortcuts)
    const pinnedPrompts = prompts
      .filter(p => p.pinned)
      .sort((a, b) => (a.pinOrder ?? 0) - (b.pinOrder ?? 0))
      .slice(0, 5);

    pinnedPrompts.forEach((p, i) => {
      items.push({
        id: `prompt-${p.id}`,
        type: "prompt",
        title: p.title,
        subtitle: p.content.slice(0, 60).split("\n")[0],
        icon: "star",
        shortcut: `${i + 1}`,
        pinned: true,
        data: p,
      });
    });

    // Unpinned prompts
    prompts
      .filter(p => !p.pinned)
      .sort((a, b) => b.createdAt - a.createdAt)
      .forEach(p => {
        items.push({
          id: `prompt-${p.id}`,
          type: "prompt",
          title: p.title,
          subtitle: p.content.slice(0, 60).split("\n")[0],
          data: p,
        });
      });

    // Recent recordings (top 5)
    recordings.slice(0, 5).forEach(r => {
      const meta = r.meta;
      items.push({
        id: `recording-${r.recordingId}`,
        type: "recording",
        title: meta?.name || r.recordingId.slice(0, 8),
        subtitle: meta ? formatTimeAgo(meta.createdAt) : undefined,
        icon: "recording",
        data: r,
      });
    });

    // Projects
    const projectMap = new Map(projects.map(p => [p.id, p]));
    projects.forEach(p => {
      items.push({
        id: `project-${p.id}`,
        type: "project",
        title: p.title,
        subtitle: [p.sshTarget ? `SSH: ${p.sshTarget}` : null, p.basePath].filter(Boolean).join(" • ") || undefined,
        icon: p.id === activeProjectId ? "active" : "folder",
        data: p,
      });
    });

    // Active sessions
    sessions.forEach(s => {
      const proj = projectMap.get(s.projectId);
      items.push({
        id: `session-${s.id}`,
        type: "session",
        title: s.name,
        subtitle: s.temporary ? `Temporary · ${temporaryPath(s)}` : [proj?.title, s.cwd || s.command].filter(Boolean).join(" • ") || undefined,
        icon: s.id === activeSessionId ? "active" : "session",
        data: s,
      });
    });

    // Quick starts
    (quickStarts ?? []).forEach((preset) => {
      items.push({
        id: `quickstart-${preset.id}`,
        type: "quickstart",
        title: `New ${preset.title}`,
        subtitle: preset.command ? `Runs: ${preset.command}` : "Runs: $SHELL",
        icon: preset.iconSrc ? "active" : "plus",
        iconSrc: preset.iconSrc ?? undefined,
        iconAlt: preset.title,
        data: preset,
      });
    });

    // Actions
    items.push({
      id: "action-new-session",
      type: "action",
      title: "New Session",
      icon: "plus",
      shortcut: "T",
    });

    items.push({
      id: "action-ssh-connect",
      type: "action",
      title: "SSH Connect",
      icon: "ssh",
    });

    items.push({
      id: "action-new-prompt",
      type: "action",
      title: "New Prompt",
      icon: "plus",
    });

    if (!sessions.find((s) => s.id === activeSessionId)?.temporary) items.push({
      id: isRecording ? "action-stop-recording" : "action-start-recording",
      type: "action",
      title: isRecording ? "Stop Recording" : "Start Recording",
      icon: "recording",
    });

    items.push({
      id: "action-open-prompts",
      type: "action",
      title: "Open Prompts Panel",
      icon: "panel",
      shortcut: "Shift+P",
    });

    items.push({
      id: "action-open-recordings",
      type: "action",
      title: "Open Recordings Panel",
      icon: "panel",
      shortcut: "Shift+R",
    });

    items.push({
      id: "action-open-assets",
      type: "action",
      title: "Open Assets Panel",
      icon: "panel",
      shortcut: "Shift+A",
    });

    items.push({
      id: "action-secure-storage",
      type: "action",
      title: "Secure Storage Settings",
      icon: "settings",
    });

    (extraActions ?? []).forEach((a) => {
      items.push({
        id: `extra-${a.id}`,
        type: "action",
        title: a.title,
        subtitle: a.subtitle,
        icon: a.icon ?? "settings",
        shortcut: a.shortcut,
        data: a,
      });
    });

    return items;
  }, [prompts, recordings, sessions, projects, activeSessionId, activeProjectId, isRecording, quickStarts, extraActions]);

  // Filter and sort by query (including terminal content search for sessions)
  const filteredItems = useMemo(() => {
    if (!query.trim()) return allItems;

    const q = query.trim();
    const matches = history?.query === q ? history.results : undefined;

    return allItems
      .map(item => {
        // Match against title + subtitle
        const titleResult = fuzzyMatch(item.title, q);
        const subtitleResult = item.subtitle ? fuzzyMatch(item.subtitle, q) : { match: false, score: 0 };
        let best = titleResult.score >= subtitleResult.score ? titleResult : subtitleResult;

        const terminalSnippet = item.type === "session" ? matches?.[(item.data as Session).id] ?? undefined : undefined;
        if (terminalSnippet && best.score < 55) best = { match: true, score: 55 };

        return { item: { ...item, terminalMatch: terminalSnippet }, ...best };
      })
      .filter(r => r.match)
      .sort((a, b) => b.score - a.score)
      .map(r => r.item);
  }, [allItems, query, history]);

  // Group items by type
  const groupedItems = useMemo(() => {
    const groups: { label: string; items: CommandItem[] }[] = [];

    const projectItems = filteredItems.filter(i => i.type === "project");
    const sessionItems = filteredItems.filter(i => i.type === "session");
    const quickStartItems = filteredItems.filter(i => i.type === "quickstart");
    const promptItems = filteredItems.filter(i => i.type === "prompt");
    const recordingItems = filteredItems.filter(i => i.type === "recording");
    const actionItems = filteredItems.filter(i => i.type === "action");

    if (projectItems.length) groups.push({ label: "Projects", items: projectItems });
    if (sessionItems.length) groups.push({ label: "Sessions", items: sessionItems });
    if (quickStartItems.length) groups.push({ label: "New Sessions", items: quickStartItems });
    if (promptItems.length) groups.push({ label: "Prompts", items: promptItems });
    if (recordingItems.length) groups.push({ label: "Recordings", items: recordingItems });
    if (actionItems.length) groups.push({ label: "Actions", items: actionItems });

    return groups;
  }, [filteredItems]);

  const { rows, sections } = useMemo(() => layoutResults(groupedItems), [groupedItems]);
  // New terminal matches can be inserted above a highlighted action.
  // Never redirect Enter to a different item just because its index moved.
  const selected = (selectedId && rows.find(row => row.item.id === selectedId)) || rows[0];

  useLayoutEffect(() => {
    terminalTextCacheRef.current.clear();
    if (isOpen) {
      setQuery("");
      setSelectedId(null);
      inputRef.current?.focus();
    }
  }, [isOpen]);

  const selectedTop = selected?.top;
  const selectedHeight = selected?.height;
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || selectedTop === undefined || !selectedHeight) return;
    const top = selectedTop + 6; // list padding
    if (selectedTop === GROUP_LABEL) list.scrollTop = 0;
    else if (top < list.scrollTop) list.scrollTop = top;
    else if (top + selectedHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + selectedHeight - list.clientHeight;
    }
    setScrollTop(list.scrollTop);
  }, [selectedTop, selectedHeight, query]);

  const executeItem = useCallback((item: CommandItem) => {
    onClose();

    switch (item.type) {
      case "quickstart": {
        const preset = item.data as QuickStartPreset;
        onQuickStart?.(preset);
        break;
      }
      case "prompt": {
        const prompt = item.data as Prompt;
        onSendPrompt(prompt, "send");
        break;
      }
      case "recording": {
        const recording = item.data as RecordingIndexEntry;
        onOpenRecording(recording.recordingId, "step");
        break;
      }
      case "session": {
        const session = item.data as Session;
        onSwitchSession(session.id);
        break;
      }
      case "project": {
        const project = item.data as Project;
        onSelectProject(project.id);
        break;
      }
      case "action": {
        if (item.id.startsWith("extra-")) {
          (item.data as ExtraPaletteAction | undefined)?.run();
          break;
        }
        switch (item.id) {
          case "action-new-session":
            onNewSession();
            break;
          case "action-ssh-connect":
            onOpenSshManager();
            break;
          case "action-new-prompt":
            onNewPrompt();
            break;
          case "action-start-recording":
            onStartRecording();
            break;
          case "action-stop-recording":
            onStopRecording();
            break;
          case "action-open-prompts":
            onOpenPromptsPanel();
            break;
          case "action-open-recordings":
            onOpenRecordingsPanel();
            break;
          case "action-open-assets":
            onOpenAssetsPanel();
            break;
          case "action-secure-storage":
            onOpenSecureStorageSettings();
            break;
        }
        break;
      }
    }
  }, [onClose, onSendPrompt, onOpenRecording, onSwitchSession, onSelectProject, onNewSession, onOpenSshManager, onNewPrompt, onStartRecording, onStopRecording, onOpenSecureStorageSettings, onOpenPromptsPanel, onOpenRecordingsPanel, onOpenAssetsPanel, onQuickStart]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    e.stopPropagation();
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        if (selected) setSelectedId(rows[Math.min(selected.index + 1, rows.length - 1)].item.id);
        break;
      case "ArrowUp":
        e.preventDefault();
        if (selected) setSelectedId(rows[Math.max(selected.index - 1, 0)].item.id);
        break;
      case "Enter":
        e.preventDefault();
        if (selected) executeItem(selected.item);
        break;
      case "Escape":
        e.preventDefault();
        onClose();
        break;
      case "1":
      case "2":
      case "3":
      case "4":
      case "5":
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          const pinnedIndex = parseInt(e.key) - 1;
          const pinnedPrompts = prompts.filter(p => p.pinned).sort((a, b) => (a.pinOrder ?? 0) - (b.pinOrder ?? 0));
          if (pinnedPrompts[pinnedIndex]) {
            onClose();
            onSendPrompt(pinnedPrompts[pinnedIndex], "send");
          }
        }
        break;
    }
  }, [rows, selected, executeItem, onClose, prompts, onSendPrompt]);

  if (!isOpen) return null;

  const getIcon = (item: CommandItem): React.ReactNode => {
    switch (item.icon) {
      case "star": return "\u2605";
      case "recording": return <Icon name="record" />;
      case "plus": return <Icon name="plus" />;
      case "panel": return <Icon name="panel" />;
      case "activity": return <Icon name="activity" />;
      case "inbox": return <Icon name="inbox" />;
      case "settings": return <Icon name="settings" />;
      case "folder": return <Icon name="folder" />;
      case "active": return "\u25CF";
      case "session": return "\u25CB";
      case "ssh": return <Icon name="ssh" />;
      default: return "\u25CB";
    }
  };

  const searching = searchQuery.length >= 2 && (history?.query !== searchQuery || !history.complete);

  return (
    <div className="commandPaletteBackdrop" onClick={onClose}>
      <div className="commandPalette" role="dialog" aria-modal="true" aria-label="Command palette" onClick={e => e.stopPropagation()}>
        <div className="commandPaletteSearch">
          <span className="commandPaletteSearchIcon">&gt;</span>
          <input
            ref={inputRef}
            className="commandPaletteInput"
            type="text"
            value={query}
            onChange={e => { setSelectedId(null); setQuery(e.target.value); }}
            onKeyDown={handleKeyDown}
            placeholder="Search projects, sessions, terminal content..."
            role="combobox"
            aria-expanded="true"
            aria-controls="commandPaletteList"
            aria-activedescendant={selected && "palette-option-" + selected.index}
            aria-autocomplete="list"
          />
        </div>
        <div className="commandPaletteList" id="commandPaletteList" role="listbox" ref={listRef}
          aria-busy={searching} onScroll={e => setScrollTop(e.currentTarget.scrollTop)}>
          {!rows.length && (
            <div className="commandPaletteEmpty">{searching ? "Searching terminal history…" : "No results found"}</div>
          )}
          {sections.map(group => (
            <div key={group.label} className="commandPaletteGroup" style={{ height: group.height }}
              role="group" aria-label={group.label}>
              <div className="commandPaletteGroupLabel" style={{ height: GROUP_LABEL }}>{group.label}</div>
              {visibleResults(group.items, scrollTop, selected).map(({ item, top, height, index }) => {
                const isSelected = index === selected?.index;
                return (
                  <div
                    id={"palette-option-" + index}
                    aria-setsize={rows.length}
                    aria-posinset={index + 1}
                    style={{ top: top - group.start, height }}
                    key={item.id}
                    role="option"
                    aria-selected={isSelected}
                    className={`commandPaletteItem ${isSelected ? "commandPaletteItemSelected" : ""}`}
                    data-selected={isSelected}
                    onClick={() => executeItem(item)}
                    onMouseMove={() => { if (!isSelected) setSelectedId(item.id); }}
                  >
                    <span className={`commandPaletteItemIcon ${item.icon === "star" ? "iconPinned" : ""} ${item.icon === "recording" ? "iconRecording" : ""} ${item.icon === "active" ? "iconActive" : ""}`}>
                      {item.iconSrc ? (
                        <img
                          className="commandPaletteItemIconImg"
                          src={item.iconSrc}
                          alt=""
                          aria-hidden="true"
                        />
                      ) : (
                        getIcon(item)
                      )}
                    </span>
                    <div className="commandPaletteItemContent">
                      <div className="commandPaletteItemTitle">{item.title}</div>
                      {item.subtitle && (
                        <div className="commandPaletteItemSubtitle">{item.subtitle}</div>
                      )}
                      {item.terminalMatch && (
                        <div className="commandPaletteItemTerminalMatch">{item.terminalMatch}</div>
                      )}
                    </div>
                    {item.shortcut && (
                      <span className="commandPaletteItemShortcut">
                        {item.shortcut.includes("Shift") ? `\u2318${item.shortcut}` : `\u2318${item.shortcut}`}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="commandPaletteFooter">
          <span className="commandPaletteHint">
            <kbd>&uarr;</kbd><kbd>&darr;</kbd> navigate
            <kbd>&#8617;</kbd> select
            <kbd>esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
