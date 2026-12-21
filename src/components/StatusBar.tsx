import React from "react";
import { checkForUpdatesSilently } from "../stores/updates";
import { widthBreakpoints } from "../utils/workspaceGeometry";
import { Icon } from "./Icon";

type StatusBarProps = {
  restoring: { remaining: number; total: number } | null;
  restoredCount: number;
  /** Shell label for plain-shell sessions (e.g. "Bundled agsh"); null hides the chip. */
  shellLabel: string | null;
  onShellClick?: () => void;
  cwd: string | null;
  sshTarget: string | null;
  vncTarget?: string | null;
  vncResolution?: string | null;
  connectionState: "connected" | "reconnecting" | "disconnected" | null;
  recordingActive: boolean;
  keepAwake: boolean;
  availableVersion: string | null;
  onOpenUpdates: () => void;
  version: string | null;
};

function RestoreStatus({ restoring, restoredCount }: Pick<StatusBarProps, "restoring" | "restoredCount">) {
  const [dismissed, setDismissed] = React.useState(false);
  React.useEffect(() => {
    if (!restoredCount || dismissed) return;
    const timer = window.setTimeout(() => setDismissed(true), 7000);
    return () => window.clearTimeout(timer);
  }, [restoredCount, dismissed]);
  if (dismissed || (!restoring && !restoredCount)) return null;
  const label = restoring
    ? `Restoring ${restoring.total - restoring.remaining}/${restoring.total}`
    : `${restoredCount} restored`;
  return (
    <span role="status">
      <button type="button" className="statusChip statusChipButton restoreStatus" aria-label={label}
        title={`${label} · Saved terminals · Click to dismiss`} onClick={() => setDismissed(true)}>
        <Icon name="history" size={13} className="statusCompact" />
        <span className="statusDetail">{label}</span>
      </button>
    </span>
  );
}

// Keep the one-time release notice and its action in the status bar.
// Even a small toast over a terminal suspends native drawing for that pane.
function UpdateStatus({ availableVersion, onOpenUpdates }: Pick<StatusBarProps, "availableVersion" | "onOpenUpdates">) {
  const [announcement, setAnnouncement] = React.useState<string | null>(null);
  React.useEffect(() => {
    const NOTIFIED_KEY = "agents-ui-update-notified-version";
    let disposed = false;
    const run = async () => {
      const result = await checkForUpdatesSilently();
      if (disposed || result.status !== "updateAvailable") return;
      let notified: string | null = null;
      try {
        notified = localStorage.getItem(NOTIFIED_KEY);
      } catch {
        // Best-effort: localStorage may be unavailable in some contexts.
      }
      if (notified === result.latestVersion) return;
      try {
        localStorage.setItem(NOTIFIED_KEY, result.latestVersion);
      } catch {
        // Best-effort.
      }
      setAnnouncement(result.latestVersion);
    };
    const initial = window.setTimeout(() => void run(), 10_000);
    const interval = window.setInterval(() => void run(), 6 * 60 * 60 * 1000);
    return () => {
      disposed = true;
      window.clearTimeout(initial);
      window.clearInterval(interval);
    };
  }, []);

  React.useEffect(() => {
    if (!announcement) return;
    const timer = window.setTimeout(() => setAnnouncement(null), 12_000);
    return () => window.clearTimeout(timer);
  }, [announcement]);

  if (!availableVersion) return null;
  const fresh = announcement === availableVersion;
  const label = `Agents UI ${availableVersion} is available. View update`;
  return (
    <span className="updateStatus" role="status">
      <button type="button" className="statusChip statusChipButton accent" title={label} aria-label={label}
        onClick={() => { setAnnouncement(null); onOpenUpdates(); }}>
        <Icon name="download" size={13} className="statusCompact" />
        <span className="statusDetail">{fresh ? `View ${availableVersion}` : "Update available"}</span>
      </button>
      {fresh && <button type="button" className="statusChip statusChipButton" aria-label="Dismiss update announcement"
        onClick={() => setAnnouncement(null)}>×</button>}
    </span>
  );
}

/**
 * Bottom status bar: session-scoped facts on the left (shell, cwd, SSH),
 * app-scoped status on the right (REC, keep-awake, update, version). Moves
 * ambient state out of the crowded topbar into the terminal-app-conventional
 * place.
 */
export function StatusBar(props: StatusBarProps) {
  const barRef = React.useMemo(() => widthBreakpoints({
    "data-compact": 230, "data-icons": 160, "data-dot": 140,
  }), []);
  const sessionRef = React.useMemo(() => widthBreakpoints({ "data-compact": 130, "data-icons": 72 }), []);
  const {
    shellLabel, onShellClick, cwd, sshTarget, vncTarget, vncResolution, connectionState,
    recordingActive, keepAwake, availableVersion, onOpenUpdates, version,
  } = props;

  const remote = vncTarget ? `vnc ${vncTarget}${vncResolution ? ` · ${vncResolution}` : ""}`
    : sshTarget ? `ssh ${sshTarget}` : null;
  const remoteLabel = remote && connectionState && connectionState !== "connected" ? `${remote} · ${connectionState}` : remote;
  return (
    <footer className="statusBar" aria-label="Status bar" ref={barRef} title={version ? `Agents UI v${version}` : undefined}>
      <div className="statusBarLeft" ref={sessionRef}>
        {shellLabel ? (
          <button
            type="button"
            className="statusChip statusChipButton"
            onClick={onShellClick}
            aria-label={shellLabel}
            title={`Shell for this terminal — ${shellLabel} · Click to open a terminal with a different shell`}
          >
            <Icon name="terminal" size={13} className="statusCompact" />
            <span className="statusDetail">{shellLabel}</span>
          </button>
        ) : null}
        {remoteLabel ? (
          <span
            className={`statusChip ${vncTarget ? "statusChipVnc" : "statusChipSsh"}${connectionState === "connected" ? "" : " warn"}`}
            role="img"
            aria-label={remoteLabel}
            title={remoteLabel}
          >
            <Icon name={vncTarget ? "monitor" : "ssh"} size={13} className="statusCompact" />
            <span className="statusDetail">{remoteLabel}</span>
          </span>
        ) : null}
        {cwd ? (
          <span className="statusCwd" title={cwd}>
            {cwd}
          </span>
        ) : null}
      </div>
      <div className="statusBarRight">
        <RestoreStatus restoring={props.restoring} restoredCount={props.restoredCount} />
        {recordingActive ? (
          <span className="statusChip statusChipRec" role="img" aria-label="Recording this session" title="Recording this session">
            <span className="recordingTimerDot" /><span>REC</span>
          </span>
        ) : null}
        {keepAwake ? (
          <span className="statusChip" role="img" aria-label="Keeping Mac awake" title="Keeping the Mac awake while SSH sessions are active">
            <Icon name="bolt" size={13} className="statusCompact" />
            <span className="statusDetail">awake</span>
          </span>
        ) : null}
        <UpdateStatus availableVersion={availableVersion} onOpenUpdates={onOpenUpdates} />
        {version ? <span className="statusVersion">v{version}</span> : null}
      </div>
    </footer>
  );
}
