import { useRememberPassword } from "../../vnc/RememberPassword";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../ui";
import { Icon } from "../Icon";
import type { SshHostEntry } from "./SshManagerModal";
import {
  formatVncTargetLabel,
  parseVncEndpoint,
  type VncHistoryEntry,
  type VncScaleMode,
  type VncSessionConfig,
} from "../../vnc/vncTypes";

export type VncConnectData = {
  name: string;
  config: VncSessionConfig;
  password: string | null;
  rememberPassword: boolean;
};

type VncManagerModalProps = {
  initialSshTarget?: string | null;
  hosts: SshHostEntry[];
  hostsLoading: boolean;
  history: VncHistoryEntry[];
  onRefreshHosts: () => void;
  onClose: () => void;
  onConnect: (data: VncConnectData) => Promise<void>;
  onHistoryConnect: (entry: VncHistoryEntry) => void;
  onHistoryRemove: (index: number) => void;
};

function formatHostDetails(entry: SshHostEntry): string | null {
  const hostName = entry.hostName?.trim() || null;
  const user = entry.user?.trim() || null;
  const port = entry.port ?? null;
  const parts: string[] = [];
  if (user && hostName) parts.push(`${user}@${hostName}`);
  else if (hostName) parts.push(hostName);
  else if (user) parts.push(`${user}@`);
  if (port && port !== 22) parts.push(`:${port}`);
  return parts.length ? parts.join("") : null;
}

function formatTimeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

export function VncManagerModal({
  initialSshTarget,
  hosts,
  hostsLoading,
  history,
  onRefreshHosts,
  onClose,
  onConnect,
  onHistoryConnect,
  onHistoryRemove,
}: VncManagerModalProps) {
  const defaultTunnel = Boolean(initialSshTarget?.trim());
  const [transport, setTransport] = useState<"direct" | "ssh">(defaultTunnel ? "ssh" : "direct");
  const [host, setHost] = useState(defaultTunnel ? "127.0.0.1" : "");
  const [port, setPort] = useState("5900");
  const [sshTarget, setSshTarget] = useState(initialSshTarget?.trim() ?? "");
  const [tls, setTls] = useState(false);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const { remember, control } = useRememberPassword();
  const [scaleMode, setScaleMode] = useState<VncScaleMode>("fit");
  const [viewOnly, setViewOnly] = useState(false);
  const [shared, setShared] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const hostInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = window.setTimeout(() => hostInputRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, []);

  const hostCandidates = useMemo(() => {
    const q = sshTarget.trim().toLowerCase();
    if (!q) return [];
    return hosts
      .map((h) => {
        const alias = h.alias.toLowerCase();
        const hostName = (h.hostName ?? "").toLowerCase();
        let score = 0;
        if (alias === q) score = 100;
        else if (alias.startsWith(q)) score = 90;
        else if (alias.includes(q)) score = 70;
        else if (hostName.includes(q)) score = 50;
        else return null;
        return { h, score };
      })
      .filter((x): x is { h: SshHostEntry; score: number } => Boolean(x))
      .sort((a, b) => b.score - a.score || a.h.alias.localeCompare(b.h.alias))
      .slice(0, 6)
      .map((x) => x.h);
  }, [hosts, sshTarget]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const parsed = parseVncEndpoint(host, port, tls);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }

    const trimmedSsh = transport === "ssh" ? sshTarget.trim() : "";
    if (transport === "ssh" && !trimmedSsh) {
      setError("Pick or enter an SSH tunnel host.");
      return;
    }

    const config: VncSessionConfig = {
      host: parsed.host,
      port: parsed.port,
      sshTarget: trimmedSsh || null,
      tls: parsed.tls,
      username: username.trim() || null,
      viewOnly,
      scaleMode,
      shared,
    };

    setConnecting(true);
    try {
      await onConnect({
        name: name.trim(),
        config,
        password: password || null,
        rememberPassword: Boolean(password && remember),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  return (
    <Modal
      ariaLabel="VNC Remote Desktop"
      onClose={onClose}
      className={`sshModal vncModal ${history.length > 0 ? "sshModalWithHistory" : ""}`}
    >
      <div className="sshModalBody">
        <div className="sshModalMain">
          <div className="sshHeader">
            <div className="sshHeaderIcon vncHeaderIcon" aria-hidden="true">
              <Icon name="monitor" size={20} />
            </div>
            <div className="sshHeaderText">
              <h3 className="modalTitle">VNC Remote Desktop</h3>
              <div className="hint" style={{ marginTop: 0 }}>
                Direct TCP, Direct TLS / VeNCrypt, Apple Screen Sharing (macOS), or tunneled via SSH
              </div>
            </div>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)}>
            <div className="formRow">
              <div className="label">Connection</div>
              <div className="segmentedControl">
                <button
                  type="button"
                  className={`segmentedBtn ${transport === "direct" ? "segmentedBtnActive" : ""}`}
                  onClick={() => {
                    setTransport("direct");
                    if (host === "127.0.0.1") setHost("");
                  }}
                >
                  Direct
                </button>
                <button
                  type="button"
                  className={`segmentedBtn segmentedBtnSsh ${transport === "ssh" ? "segmentedBtnActive" : ""}`}
                  onClick={() => {
                    setTransport("ssh");
                    if (!host.trim()) setHost("127.0.0.1");
                  }}
                >
                  Via SSH Tunnel
                </button>
              </div>
            </div>

            {transport === "ssh" && (
              <div className="formRow">
                <div className="label">SSH tunnel host</div>
                <div className="sshHostRow">
                  <input
                    className="input"
                    value={sshTarget}
                    onChange={(e) => setSshTarget(e.target.value)}
                    placeholder="Host alias from ~/.ssh/config or user@host"
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="btnSmall"
                    onClick={onRefreshHosts}
                    disabled={hostsLoading}
                  >
                    Refresh
                  </button>
                </div>
                {!hostsLoading && sshTarget.trim() && hostCandidates.length > 0 && (
                  <div className="sshHostList" aria-label="SSH config hosts">
                    <div className="sshHostListItems" role="listbox" aria-label="Matches">
                      {hostCandidates.map((h) => {
                        const isSelected = h.alias === sshTarget.trim();
                        const meta = formatHostDetails(h);
                        return (
                          <button
                            key={h.alias}
                            type="button"
                            className={`sshHostItem ${isSelected ? "sshHostItemActive" : ""}`}
                            onClick={() => setSshTarget(h.alias)}
                          >
                            <div className="sshHostItemMain">
                              <div className="sshHostAlias">{h.alias}</div>
                              {meta && <div className="sshHostMeta">{meta}</div>}
                            </div>
                            <div className="sshHostPick" aria-hidden="true">
                              {isSelected ? "✓" : ""}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="hint">Tunnels RFB over <code>ssh -W</code> without opening an extra local port.</div>
              </div>
            )}

            <div className="formRow">
              <div className="label">{transport === "ssh" ? "Remote VNC host & port" : "VNC host & port"}</div>
              <div className="vncHostPortRow">
                <input
                  ref={hostInputRef}
                  className="input vncHostInput"
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder={transport === "ssh" ? "127.0.0.1" : "desktop.example, 192.0.2.10 or vncs://host"}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <input
                  className="input vncPortInput"
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  placeholder="5900"
                  inputMode="numeric"
                  aria-label="VNC port or display number"
                />
              </div>
              <div className="hint">Supports ports (5900), display numbers (0 → 5900, 1 → 5901), or <code>vncs://</code>.</div>
            </div>

            <div className="formRow">
              <div className="label">Credentials (optional — prompted if required)</div>
              <div className="vncCredRow">
                <input
                  className="input"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Username (for macOS Screen Sharing / Plain)"
                  autoComplete="off"
                />
                <input
                  className="input"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Password"
                  autoComplete="new-password"
                />
              </div>
              {password && control}
            </div>

            <div className="formRow">
              <div className="label">Options</div>
              <div className="vncOptionsGrid">
                <label className="checkRow">
                  <input type="checkbox" checked={tls} onChange={(e) => setTls(e.target.checked)} />
                  Direct TLS (<code>vncs://</code>)
                </label>
                <label className="checkRow">
                  <input type="checkbox" checked={viewOnly} onChange={(e) => setViewOnly(e.target.checked)} />
                  View only
                </label>
                <label className="checkRow">
                  <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
                  Shared session
                </label>
              </div>
              <div className="vncOptionsRow">
                <label className="vncInlineField">
                  <span>Scale</span>
                  <select
                    className="input"
                    value={scaleMode}
                    onChange={(e) => setScaleMode(e.target.value as VncScaleMode)}
                  >
                    <option value="fit">Fit viewport</option>
                    <option value="remote-resize">Resize remote desktop</option>
                    <option value="actual">1:1 pixels</option>
                  </select>
                </label>
                <label className="vncInlineField">
                  <span>Name (optional)</span>
                  <input
                    className="input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Mac Studio"
                  />
                </label>
              </div>
            </div>

            {error && (
              <div className="pathPickerError" role="alert">
                {error}
              </div>
            )}

            <div className="modalActions">
              <button type="button" className="btn" onClick={onClose} disabled={connecting}>
                Cancel
              </button>
              <button type="submit" className="btn btnPrimary" disabled={connecting}>
                {connecting ? "Connecting…" : "Connect"}
              </button>
            </div>
          </form>
        </div>

        {history.length > 0 && (
          <div className="sshHistoryPanel">
            <div className="sshHistoryHeader">
              <div className="sshHostListHeaderTitle">Recent</div>
              <div className="sshHostListHeaderMeta">{history.length}</div>
            </div>
            <div className="sshHistoryList">
              {history.map((entry, i) => {
                const label = formatVncTargetLabel({
                  host: entry.host,
                  port: entry.port,
                  sshTarget: entry.sshTarget,
                  tls: entry.tls,
                });
                return (
                  <div key={`${label}-${entry.connectedAt}`} className="sshHistoryItem" title={label}>
                    <button
                      type="button"
                      className="sshHistoryItemMain"
                      style={{
                        background: "none",
                        border: 0,
                        padding: 0,
                        textAlign: "left",
                        color: "inherit",
                        font: "inherit",
                        cursor: "pointer",
                        flex: 1,
                        minWidth: 0,
                      }}
                      onClick={() => onHistoryConnect(entry)}
                    >
                      <div className="sshHostAlias">{label}</div>
                      <div className="sshHostMeta">
                        {entry.tls ? "TLS • " : ""}
                        {entry.sshTarget ? "SSH • " : ""}
                        {formatTimeAgo(entry.connectedAt)}
                      </div>
                    </button>
                    <button
                      type="button"
                      className="sshHistoryRemove"
                      onClick={() => onHistoryRemove(i)}
                      title="Remove from history"
                      aria-label={`Remove ${label} from history`}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
