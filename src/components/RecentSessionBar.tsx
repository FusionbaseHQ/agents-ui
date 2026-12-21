import React, { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { detectProcessEffect, getProcessEffectById } from "../processEffects";
import { TabSymbolIcon } from "../tabSymbols";
import { Menu } from "../ui";
import {
  canSwitchTo, cycleRecent, MAX_RECENT_TABS, recentSlots, sessionKey, visibleRecentTabs,
  type RecentCycle, type RecentSessionKey,
} from "../utils/recentSessions";
import { temporaryPath } from "../utils/temporaryTerminals";
import { Icon } from "./Icon";
import type { SidebarSession, Workspace } from "./WorkspaceSidebar";

type RecentTerminal = SidebarSession & { persistId: string };

export type RecentSessionBarHandle = {
  cycle: (step: 1 | -1) => void;
  cancel: () => boolean;
  commit: () => void;
};

type Props = {
  sessions: RecentTerminal[];
  history: RecentSessionKey[];
  activeId: string | null;
  projects: { id: string; title: string }[];
  projectWorkspace: Record<string, string>;
  workspaces: Workspace[];
  onSelect: (id: string) => void;
  onDismiss: (key: RecentSessionKey) => void;
};

function terminalIcon(session: RecentTerminal) {
  if (session.temporary) return <Icon name="temporary" size={13} />;
  if (session.symbol) return <TabSymbolIcon symbol={session.symbol} />;
  if (session.sessionKind === "vnc") return <Icon name="monitor" className="wsSessionIconVnc" size={13} />;
  const effect = getProcessEffectById(session.effectId) ?? detectProcessEffect({
    command: session.launchCommand ?? session.restoreCommand ?? null,
    name: session.name,
  });
  if (effect?.iconSrc) {
    return <span className={`agentBadge historyAgentBadge chip-${effect.id}`} title={effect.label}>
      <img className="agentIcon" src={effect.iconSrc} alt="" />
    </span>;
  }
  if (session.sshTarget) return <Icon name="ssh" className="wsSessionIconSsh" size={13} />;
  return null;
}

export const RecentSessionBar = React.memo(React.forwardRef<RecentSessionBarHandle, Props>(
  function RecentSessionBar({ sessions, history, activeId, projects, projectWorkspace, workspaces, onSelect, onDismiss }, ref) {
    const strip = useRef<HTMLDivElement>(null);
    const previousSlots = useRef<string[]>([]);
    const [capacity, setCapacity] = useState(MAX_RECENT_TABS);
    const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
    const menuWasOpen = useRef(false);
    const closeMenu = useCallback(() => setMenu(null), []);
    useLayoutEffect(() => {
      if (!menu) return;
      const dismiss = (event: KeyboardEvent) => {
        if (event.key === "Escape") strip.current?.querySelector<HTMLButtonElement>(".historyMore")?.focus();
        if (event.metaKey || event.ctrlKey) closeMenu();
      };
      window.addEventListener("keydown", dismiss, true);
      window.addEventListener("blur", closeMenu);
      return () => {
        window.removeEventListener("keydown", dismiss, true);
        window.removeEventListener("blur", closeMenu);
      };
    }, [menu, closeMenu]);
    const cycling = useRef<RecentCycle | null>(null);
    const [previewId, setPreviewId] = useState<string | null>(null);

    useLayoutEffect(() => {
      const element = strip.current;
      if (!element) return;
      const resize = () => {
        // Leave space for the overflow button even as sessions come and go.
        const fit = Math.floor((element.clientWidth - 38) / 144);
        setCapacity(Math.max(1, Math.min(MAX_RECENT_TABS, fit)));
      };
      resize();
      const observer = new ResizeObserver(resize);
      observer.observe(element);
      return () => observer.disconnect();
    }, []);

    const visible = visibleRecentTabs(sessions, history);
    const byKey = new Map(visible.map((s) => [sessionKey(s), s]));
    const slots = recentSlots(previousSlots.current, [...byKey.keys()], capacity);
    useLayoutEffect(() => { previousSlots.current = slots; }, [slots]);
    const overflow = visible.slice(slots.length);
    const preview = previewId ? sessions.find((s) => s.id === previewId) : undefined;
    const hiddenPreview = preview && !slots.includes(sessionKey(preview)) ? preview : null;

    const cancel = useCallback(() => {
      if (!cycling.current) return false;
      cycling.current = null;
      setPreviewId(null);
      return true;
    }, []);

    useImperativeHandle(ref, () => ({
      cycle(step) {
        closeMenu();
        const live = sessions.filter(canSwitchTo).map((s) => s.id);
        cycling.current = cycleRecent(cycling.current, live, activeId, step);
        setPreviewId(cycling.current?.selected ?? null);
      },
      cancel,
      commit() {
        const id = cycling.current?.selected;
        if (!id) return;
        cancel();
        if (id !== activeId && sessions.some((s) => s.id === id && canSwitchTo(s))) onSelect(id);
      },
    }), [activeId, sessions, onSelect, cancel, closeMenu]);

    useLayoutEffect(() => {
      cancel();
      closeMenu();
    }, [activeId, cancel, closeMenu]);

    useLayoutEffect(() => {
      if (!overflow.length) closeMenu();
    }, [overflow.length, closeMenu]);

    function label(s: RecentTerminal) {
      const project = projects.find((p) => p.id === s.projectId);
      const workspace = workspaces.find((w) => w.id === projectWorkspace[s.projectId]);
      const location = s.temporary ? temporaryPath(s) : s.sshTarget ? s.sshReportedCwd : s.cwd;
      const parent = s.temporary ? "Temporary" : project?.title;
      const name = [parent, s.name].filter(Boolean).join(" / ");
      const title = [workspace?.name, name, s.worktree?.branch, location].filter(Boolean).join(" · ");
      return { parent, name, title, workspace: workspace?.name };
    }

    return (
      <div className="historyBar" ref={strip} role="group" tabIndex={-1} aria-label="Recent terminals">
        {slots.map((key) => {
          const s = byKey.get(key)!;
          const { parent, name, title } = label(s);
          const active = s.id === activeId;
          const selected = previewId === s.id;
          const dismiss = (event: React.MouseEvent) => {
            cancel();
            // Keep repeated keyboard dismissals from falling through to the active terminal.
            if (event.currentTarget.closest(".historyTab")?.contains(document.activeElement)) {
              strip.current?.focus({ preventScroll: true });
            }
            onDismiss({ projectId: s.projectId, persistId: s.persistId });
          };
          return (
            <div key={key}
              className={`historyTab${active ? " historyTabActive" : ""}${selected ? " historyTabPreview" : ""}`}
              style={s.color ? { "--tab-color": s.color } as React.CSSProperties : undefined}
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                dismiss(event);
              }}>
              <button type="button" className="historyTabSelect" aria-current={active || undefined}
                title={title} aria-label={name} onClick={() => onSelect(s.id)}>
                {terminalIcon(s)}
                {parent && !s.temporary && <>
                  <span className="historyTabProject">{parent}</span>
                  <span className="historyTabSep">/</span>
                </>}
                <span className="historyTabName">{s.name}</span>
              </button>
              <button type="button" className="historyTabDismiss" aria-label={`Remove ${name} from bar`}
                title="Remove from bar (terminal stays open)"
                onMouseDown={(event) => event.preventDefault()} onClick={dismiss}>
                <Icon name="close" size={11} />
              </button>
            </div>
          );
        })}
        {overflow.length > 0 && (
          <button type="button" className="historyMore" aria-label="More recent terminals"
            aria-haspopup="menu" aria-expanded={Boolean(menu)} title="More recent terminals"
            onPointerDown={() => { menuWasOpen.current = Boolean(menu); }}
            onClick={(event) => {
              // The menu closes on document mousedown, before this click.
              if (event.detail > 0 && menuWasOpen.current) return;
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu(menu ? null : { x: Math.max(8, rect.right - 300), y: rect.top - 5 });
            }}>
            <Icon name="more" size={16} />
          </button>
        )}
        {menu && overflow.length > 0 && (
          <Menu anchor={menu} above className="historyMenu" label="More recent terminals" minWidth={300} onClose={closeMenu}
            items={overflow.map((session) => {
              const item = label(session);
              return {
                icon: terminalIcon(session) ?? <Icon name="terminal" size={13} />,
                label: <span title={item.title}>{item.name}</span>,
                hint: workspaces.length > 1 ? item.workspace : undefined,
                onSelect: () => onSelect(session.id),
              };
            })} />
        )}
        {hiddenPreview && (
          <div className="historyOverflowPreview">
            {terminalIcon(hiddenPreview)}
            <span>{label(hiddenPreview).name}</span>
          </div>
        )}
        <span className="historyAnnouncement" aria-live="polite">{preview ? label(preview).name : ""}</span>
      </div>
    );
  },
));
