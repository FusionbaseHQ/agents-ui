import React, { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import {
  clearSessionAttention,
  dismissAllAttention,
  setAttentionNotificationMode,
  useAttentionStore,
  type AttentionEntry,
  type AttentionNotificationMode,
} from "../stores/attention";

type SessionSummary = {
  id: string;
  name: string;
  projectId: string;
  projectTitle: string;
};

type Props = {
  activityCenterOpen: boolean;
  resolveSession: (sessionId: string) => SessionSummary | null;
  onJumpToSession: (sessionId: string) => void;
  onJumpNext: () => void;
  shortcutLabel: string;
};

function formatAge(since: number, now: number): string {
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

function describeEntry({ level, source, reason }: AttentionEntry) {
  const status = level === "needs_input" ? { icon: "terminal", label: "Waiting for input" } as const
    : level === "error" ? { icon: "alert-circle", label: "Error" } as const
    : { icon: "check", label: source === "agent-panel" ? "Response ready" : "Finished" } as const;

  // Avoid repeating the status in the preview. Only our own command exit
  // messages use a known prefix. A hook may send arbitrary text.
  const detail = source === "exit" && level === "done"
    ? reason?.replace(/^(?:Finished: |Command finished$)/, "")
    : reason;
  return { ...status, detail: detail?.toLowerCase() === status.label.toLowerCase() ? null : detail };
}

export function AttentionQueueButton({
  activityCenterOpen,
  resolveSession,
  onJumpToSession,
  onJumpNext,
  shortcutLabel,
}: Props) {
  const { queue, notifyMode } = useAttentionStore();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const dialogId = React.useId();

  const visibleEntries: Array<{ entry: AttentionEntry; info: SessionSummary }> = [];
  let needsInputCount = 0;
  let errorCount = 0;
  let doneCount = 0;
  for (const entry of queue) {
    const info = resolveSession(entry.sessionId);
    if (!info) continue;
    visibleEntries.push({ entry, info });
    if (entry.level === "needs_input") needsInputCount += 1;
    else if (entry.level === "error") errorCount += 1;
    else if (entry.level === "done") doneCount += 1;
  }

  const totalCount = visibleEntries.length;

  React.useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!open || !trigger || !popover) return;
    // The inbox is the first action in the toolbar. Leave room on the left
    // even when other actions push it toward the edge of a narrow window.
    const align = () => {
      const { right } = trigger.getBoundingClientRect();
      popover.style.right = `${Math.min(0, right - popover.offsetWidth - 8)}px`;
    };
    align();
    window.addEventListener("resize", align);
    return () => window.removeEventListener("resize", align);
  }, [open, totalCount]);

  useEffect(() => {
    if (activityCenterOpen) setOpen(false);
  }, [activityCenterOpen]);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const summary: string[] = [];
  if (needsInputCount) summary.push(`${needsInputCount} waiting for input`);
  if (errorCount) summary.push(`${errorCount} ${errorCount === 1 ? "error" : "errors"}`);
  if (doneCount) summary.push(`${doneCount} finished`);
  const label = `Attention queue — ${summary.join(", ") || "empty"}`;

  return (
    <div className="attentionQueue" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`iconBtn attentionQueueButton${open ? " iconBtnActive" : ""}`}
        data-level={visibleEntries[0]?.entry.level}
        onClick={() => setOpen((v) => !v)}
        aria-label={label}
        aria-controls={open ? dialogId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={totalCount ? `${label}\nJump to next (${shortcutLabel})` : label}
      >
        <Icon name="inbox" size={17} />
        {totalCount > 0 && <span aria-hidden="true">{totalCount > 99 ? "99+" : totalCount}</span>}
      </button>

      {open && (
        <div
          id={dialogId}
          ref={popoverRef}
          className="attentionPopover"
          role="dialog"
          aria-label="Agent attention queue"
        >
          <div className="attentionPopoverHeader">
            <div className="attentionPopoverTitle">Attention queue</div>
            {totalCount > 0 && (
              <div className="attentionPopoverHeaderActions">
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onJumpNext();
                  }}
                  title={`Jump to next session (${shortcutLabel})`}
                >
                  Next <kbd>{shortcutLabel}</kbd>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    dismissAllAttention();
                    setOpen(false);
                  }}
                >
                  Clear all
                </button>
              </div>
            )}
          </div>

          {totalCount === 0 ? (
            <div className="attentionPopoverEmpty">No sessions waiting for attention.</div>
          ) : (
            <ul className="attentionPopoverList">
              {visibleEntries.map(({ entry, info }) => {
                const { icon, label, detail } = describeEntry(entry);
                return (
                  <li key={entry.sessionId} className="attentionPopoverRow" data-level={entry.level}>
                    <button
                      type="button"
                      className="attentionPopoverRowMain"
                      onClick={() => {
                        setOpen(false);
                        onJumpToSession(entry.sessionId);
                      }}
                    >
                      <Icon name={icon} size={17} className="attentionRowIcon" />
                      <span className="attentionRowBody">
                        <span className="attentionRowTop">
                          <span className="attentionRowName" title={info.name}>{info.name}</span>
                          <span className="attentionRowProject" title={info.projectTitle}>{info.projectTitle}</span>
                          <span className="attentionRowAge">{formatAge(entry.since, now)}</span>
                        </span>
                        <span className="attentionRowDetail" title={detail || undefined}>
                          <span className="attentionRowStatus">{label}</span>
                          {detail && <><span aria-hidden="true"> · </span>{detail}</>}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="attentionPopoverDismiss"
                      onClick={() => clearSessionAttention(entry.sessionId)}
                      title="Dismiss"
                      aria-label={`Dismiss attention for ${info.name}`}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="attentionPopoverFooter">
            <label className="attentionNotifyLabel">
              <span>Desktop notifications</span>
              <span className="attentionNotifyPicker">
                <select
                  value={notifyMode}
                  aria-label="Desktop notification level"
                  onChange={(e) =>
                    setAttentionNotificationMode(e.target.value as AttentionNotificationMode)
                  }
                >
                  <option value="important">Input requests and errors</option>
                  <option value="all">All queue items</option>
                  <option value="off">Off</option>
                </select>
                <Icon name="chevron-down" size={13} />
              </span>
            </label>
          </div>
        </div>
      )}
    </div>
  );
}
