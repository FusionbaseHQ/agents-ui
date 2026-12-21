import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Terminal } from "xterm";
import type { SessionShellIntegration, CommandBlock } from "../shellIntegration";
import { EmptyState } from "../ui";

type SessionTimelineProps = {
  /** Active session's terminal + shell integration, or null when unavailable. */
  term: Terminal | null;
  shellInt: SessionShellIntegration | null;
  sessionName: string | null;
  onCopyOutput: (text: string) => void;
};

type Row = {
  block: CommandBlock;
  command: string;
  exitCode: number | null;
  running: boolean;
  durationMs: number | null;
  startedAt: number | null;
};

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

const ROW = 48;
const GAP = 4;
const OVERSCAN = 6;
const positions = new WeakMap<SessionShellIntegration, number>();

// Keep clock ticks local to the live row. Completed commands may require
// translating thousands of lines from the terminal buffer.
function RunningDuration({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{formatDuration(Math.max(0, now - start))}</>;
}

/**
 * Semantic command timeline for the active session, built from the OSC 133
 * blocks SessionShellIntegration tracks: one row per command with exit
 * status, duration, and start time. Click scrolls the terminal to that
 * command; "Copy output" grabs the block's output text. Live: subscribes to
 * block changes. Rows exist only for scrollback still in the buffer —
 * evicted blocks disappear (that's inherent to marker-based tracking).
 */
export function SessionTimeline(props: SessionTimelineProps) {
  const { term, shellInt, sessionName, onCopyOutput } = props;
  const [version, setVersion] = useState(0);

  useLayoutEffect(() => {
    if (!shellInt) return;
    // A single parser turn can append or trim thousands of markers. Read
    // the finished block list once, even when animation frames are paused.
    let pending = false;
    const unsubscribe = shellInt.onBlocksChanged(() => {
      if (pending) return;
      pending = true;
      queueMicrotask(() => {
        if (pending) setVersion(v => v + 1);
        pending = false;
      });
    });
    return () => {
      pending = false;
      unsubscribe();
    };
  }, [shellInt]);

  const rows = useMemo<Row[]>(() => {
    void version;
    if (!term || !shellInt) return [];
    return shellInt.allBlocks
      .filter((b) => b.commandMarker)
      .map((b) => {
        const running = !b.endMarker;
        const durationMs = !running && b.startedAt != null && b.finishedAt != null
          ? b.finishedAt - b.startedAt : null;
        return {
          block: b,
          command: shellInt.getCommandText(term, b) ?? "",
          exitCode: b.exitCode ?? null,
          running,
          durationMs,
          startedAt: b.startedAt ?? null,
        };
      })
      .filter((r) => r.command.length > 0 || r.running);
  }, [term, shellInt, version]);

  if (!term || !shellInt) {
    return (
      <EmptyState
        compact
        title="No terminal selected"
        hint="Open a terminal session to see its command timeline."
      />
    );
  }

  if (rows.length === 0) {
    return (
      <EmptyState
        compact
        title="No commands yet"
        hint="Commands run in this session appear here with exit status and duration. Requires a shell with OSC 133 integration (bundled agsh and Nushell, managed zsh/bash)."
      />
    );
  }

  return <TimelineList {...{ rows, term, shellInt, sessionName, onCopyOutput }} />;
}

function TimelineList({ rows, term, shellInt, sessionName, onCopyOutput }: SessionTimelineProps & {
  rows: Row[];
  term: Terminal;
  shellInt: SessionShellIntegration;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(800);
  const [top, setTop] = useState(() => positions.get(shellInt) ?? 0);
  const [focused, setFocused] = useState<number | null>(null);
  const jump = useRef<number | null>(null);
  const clock = useMemo(() => new Intl.DateTimeFormat([], {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }), []);

  useLayoutEffect(() => {
    const el = list.current!;
    const sync = () => {
      setHeight(el.clientHeight);
      setTop(el.scrollTop);
    };
    el.scrollTop = positions.get(shellInt) ?? 0;
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    document.addEventListener("visibilitychange", sync);
    return () => {
      positions.set(shellInt, el.scrollTop);
      observer.disconnect();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [shellInt]);

  // Keep the focused control mounted when the user scrolls with the mouse.
  // Keyboard jumps outside the range mount their destination before focus.
  const count = Math.ceil(height / ROW) + 1;
  const first = Math.max(0, Math.min(Math.floor(top / ROW), rows.length - count) - OVERSCAN);
  const end = Math.min(rows.length, first + count + 2 * OVERSCAN);
  const indices = Array.from({ length: end - first }, (_, i) => first + i);
  if (focused != null && focused < rows.length) {
    if (focused < first) indices.unshift(focused);
    if (focused >= end) indices.push(focused);
  }

  useLayoutEffect(() => {
    if (jump.current == null) return;
    list.current?.querySelector<HTMLButtonElement>(`[data-row="${jump.current}"] .timelineJump`)?.focus();
    jump.current = null;
  });

  function navigate(event: React.KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : event.key === "ArrowUp" ? Math.max(0, index - 1)
      : event.key === "ArrowDown" ? Math.min(rows.length - 1, index + 1) : null;
    if (target == null) return;
    event.preventDefault();
    if (target === index) return;
    jump.current = target;
    setFocused(target);
    const el = list.current!;
    if (target * ROW < el.scrollTop) el.scrollTop = target * ROW;
    else if ((target + 1) * ROW + 16 > el.scrollTop + height) el.scrollTop = (target + 1) * ROW + 16 - height;
    setTop(el.scrollTop);
  }

  return (
    <div className="timelineList" ref={list} role="list"
      aria-label={`Command timeline${sessionName ? ` — ${sessionName}` : ""}`}
      onScroll={event => setTop(event.currentTarget.scrollTop)}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null); }}
    >
      <div role="presentation" style={{ position: "relative", flex: "0 0 auto", height: rows.length * ROW - GAP }}>
        {indices.map(index => {
          const r = rows[index];
          return (
            <div key={r.block.id} role="listitem" aria-setsize={rows.length} aria-posinset={index + 1}
              data-row={index} style={{ top: ROW * index, height: ROW - GAP }}
              className={`timelineRow${r.running ? " running" : r.exitCode === 0 ? " ok" : " failed"}`}
              onFocus={() => setFocused(index)}
              onKeyDown={event => navigate(event, index)}
            >
              <button type="button" className="timelineJump" title="Scroll terminal to this command"
                onClick={() => shellInt.navigateToBlock(term, r.block)}
              >
                <span className="timelineStatus" aria-hidden="true" />
                <span className="timelineMain">
                  <span className="timelineCommand">{r.command || "(running)"}</span>
                  <span className="timelineMeta">
                    {r.startedAt != null && <>{clock.format(r.startedAt)} · </>}
                    {r.running && r.startedAt != null && <><RunningDuration start={r.startedAt} /> · </>}
                    {r.durationMs != null && <>{formatDuration(r.durationMs)} · </>}
                    {r.running ? "running" : r.exitCode === 0 ? "ok" : `exit ${r.exitCode}`}
                  </span>
                </span>
              </button>
              {!r.running && (
                <button type="button" className="btnSmall timelineCopy"
                  onClick={() => {
                    const out = shellInt.getOutputText(term, r.block);
                    if (out != null) onCopyOutput(out);
                  }}
                  title="Copy this command's output"
                >
                  Copy output
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
