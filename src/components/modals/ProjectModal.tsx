import React, { useState, useRef, useEffect, useMemo, useImperativeHandle, forwardRef } from "react";
import { Modal } from "../../ui";
import type { ShellChoice, ShellInfo } from "../../shells";
import { shellChoiceLabel } from "../../shells";
import { useShellsStore } from "../../stores/shells";
import {
  FILESYSTEM_TEXT_INPUT_PROPS,
  armImeSubmitSuppression,
  classifyImeEnter,
  consumeImeSubmitSuppression,
} from "../filesystemInput";
import { normalizePreviewUrl } from "../../previewUrl";
import { useRememberPassword } from "../../vnc/RememberPassword";
import { parseVncEndpoint, retainedVncIdentity, type VncScaleMode, type VncSessionConfig } from "../../vnc/vncTypes";

function normalizeSmartQuotes(input: string): string {
  return input.replace(/[""„‟«»]/g, '"').replace(/[''‚‛‹›]/g, "'");
}

const APP_DEFAULT_SHELL_KEY = "__app_default__";

// The <select> uses string keys: "__app_default__" (saved as null, inheriting
// the app-global default shell), the bundled kind ("bundled-agsh"/"bundled-nu")
// for an explicit bundled override, or the system shell path.
function choiceToKey(choice: ShellChoice | null | undefined): string {
  if (!choice) return APP_DEFAULT_SHELL_KEY;
  if (choice.kind === "bundled-agsh") return "bundled-agsh";
  if (choice.kind === "bundled-nu") return "bundled-nu";
  return choice.path;
}

function keyToChoice(
  key: string,
  shells: ShellInfo[],
  fallback: ShellChoice | null,
): ShellChoice | null {
  if (key === APP_DEFAULT_SHELL_KEY) return null; // null ⇒ inherit app default
  if (key === "bundled-agsh") return { kind: "bundled-agsh" };
  if (key === "bundled-nu") return { kind: "bundled-nu" };
  const match = shells.find((s) => s.kind === "system" && s.path === key);
  if (match) return { kind: "system", path: match.path, family: match.family };
  // Preserve a previously-selected shell even if detection hasn't (re)found it.
  if (fallback && fallback.kind === "system" && fallback.path === key) return fallback;
  return null;
}

type EnvironmentConfig = {
  id: string;
  name: string;
};

export type SshHostEntry = {
  alias: string;
  hostName?: string | null;
  user?: string | null;
  port?: number | null;
};

export type ProjectSubmitData = {
  title: string;
  basePath: string;
  environmentId: string;
  assetsEnabled: boolean;
  sshTarget: string;
  sshRemotePath: string;
  defaultShell: ShellChoice | null;
  /** Normalized http(s) URL, or null when the field is blank. */
  previewUrl: string | null;
  /** Default VNC configuration when this project is a VNC remote desktop project. */
  vncConfig: VncSessionConfig | null;
  /** Optional password supplied when creating/editing a VNC project. */
  vncPassword?: string | null;
  vncRememberPassword?: boolean;
};

/** Which field to focus when the modal opens (default: the title). */
export type ProjectModalFocus = "title" | "previewUrl";

export type ProjectModalHandle = {
  setBasePath: (basePath: string) => void;
  setSshRemotePath: (remotePath: string) => void;
};

type ProjectModalProps = {
  mode: "new" | "rename";
  initialTitle: string;
  initialBasePath: string;
  basePathPlaceholder: string;
  initialEnvironmentId: string;
  initialAssetsEnabled: boolean;
  initialSshTarget: string;
  initialSshRemotePath: string;
  initialDefaultShell: ShellChoice | null;
  initialPreviewUrl: string;
  initialVncConfig?: VncSessionConfig | null;
  initialFocus?: ProjectModalFocus;
  shells: ShellInfo[];
  shellsLoading: boolean;
  onLoadShells: () => void;
  sshHosts: SshHostEntry[];
  sshHostsLoading: boolean;
  canUseCurrentTab: boolean;
  currentTabCwd: string | null;
  canUseHome: boolean;
  homeDir: string | null;
  environments: EnvironmentConfig[];
  onOpenEnvironments: () => void;
  onBrowseBasePath: (currentBasePath: string) => void;
  onBrowseRemotePath: (sshTarget: string, currentPath: string) => void;
  onClose: () => void;
  onSubmit: (data: ProjectSubmitData) => void;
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

export const ProjectModal = forwardRef<ProjectModalHandle, ProjectModalProps>(
  function ProjectModal(props, ref) {
    const {
      mode, initialTitle, initialBasePath, basePathPlaceholder,
      initialEnvironmentId, initialAssetsEnabled,
      initialSshTarget, initialSshRemotePath,
      initialDefaultShell, initialPreviewUrl, initialVncConfig, initialFocus = "title",
      shells, shellsLoading, onLoadShells,
      sshHosts, sshHostsLoading,
      canUseCurrentTab, currentTabCwd, canUseHome, homeDir,
      environments, onOpenEnvironments, onBrowseBasePath, onBrowseRemotePath, onClose, onSubmit,
    } = props;

    const [title, setTitle] = useState(initialTitle);
    const [basePath, setBasePath] = useState(initialBasePath);
    const [environmentId, setEnvironmentId] = useState(initialEnvironmentId);
    const [assetsEnabled, setAssetsEnabled] = useState(initialAssetsEnabled);
    const [projectType, setProjectType] = useState<"local" | "ssh" | "vnc">(
      initialVncConfig ? "vnc" : initialSshTarget ? "ssh" : "local",
    );
    const [sshTarget, setSshTarget] = useState(initialSshTarget);
    const [sshRemotePath, setSshRemotePath] = useState(initialSshRemotePath);
    const [vncTransport, setVncTransport] = useState<"direct" | "ssh">(
      initialVncConfig?.sshTarget ? "ssh" : "direct",
    );
    const [vncHost, setVncHost] = useState(initialVncConfig?.host ?? "");
    const [vncPort, setVncPort] = useState(String(initialVncConfig?.port ?? 5900));
    const [vncSshTarget, setVncSshTarget] = useState(initialVncConfig?.sshTarget ?? "");
    const [vncTls, setVncTls] = useState(Boolean(initialVncConfig?.tls));
    const [vncUsername, setVncUsername] = useState(initialVncConfig?.username ?? "");
    const [vncPassword, setVncPassword] = useState("");
    const { remember: vncRememberPassword, control: passwordControl } = useRememberPassword();
    const [vncScaleMode, setVncScaleMode] = useState<VncScaleMode>(initialVncConfig?.scaleMode ?? "fit");
    const [vncViewOnly, setVncViewOnly] = useState(Boolean(initialVncConfig?.viewOnly));
    const parsedVnc = parseVncEndpoint(vncHost, vncPort, vncTls);
    const vncIdentity = "error" in parsedVnc ? null : retainedVncIdentity(initialVncConfig, {
      ...parsedVnc, sshTarget: vncTransport === "ssh" ? vncSshTarget.trim() : null, username: vncUsername.trim(),
    });
    const [vncError, setVncError] = useState<string | null>(null);
    const { appDefaultShell } = useShellsStore();
    const appDefaultLabel = useMemo(
      () => shellChoiceLabel(appDefaultShell, shells),
      [appDefaultShell, shells],
    );
    const [defaultShellKey, setDefaultShellKey] = useState(choiceToKey(initialDefaultShell));
    const [previewUrl, setPreviewUrl] = useState(initialPreviewUrl);
    const [previewUrlError, setPreviewUrlError] = useState<string | null>(null);
    const titleRef = useRef<HTMLInputElement>(null);
    const previewUrlInputRef = useRef<HTMLInputElement>(null);
    const basePathInputRef = useRef<HTMLInputElement>(null);
    const sshRemotePathInputRef = useRef<HTMLInputElement>(null);
    const formCompositionRef = useRef(false);
    const formSubmitSuppressionRef = useRef(0);

    useImperativeHandle(ref, () => ({ setBasePath, setSshRemotePath }));

    useEffect(() => {
      const t = window.setTimeout(() => {
        const target = initialFocus === "previewUrl" ? previewUrlInputRef.current : titleRef.current;
        target?.focus();
      }, 0);
      return () => clearTimeout(t);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Detect installed shells when the modal opens so the picker is populated.
    useEffect(() => {
      onLoadShells();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Shells offered in the dropdown: the bundled default, the detected system
    // shells, plus the currently-selected one if detection hasn't found it.
    const shellOptions = useMemo(() => {
      // Surface the login shell first; it's the most likely pick after the default.
      const systemShells = shells
        .filter((s) => s.kind === "system")
        .sort((a, b) => Number(b.isLoginDefault) - Number(a.isLoginDefault));
      const opts = systemShells.map((s) => ({
        key: s.path,
        label: s.isLoginDefault ? `${s.displayName} (login default)` : s.displayName,
        detail: s.path,
      }));
      if (
        initialDefaultShell?.kind === "system" &&
        !systemShells.some((s) => s.path === initialDefaultShell.path)
      ) {
        opts.unshift({
          key: initialDefaultShell.path,
          label: `${initialDefaultShell.family || "Custom"} (not found)`,
          detail: initialDefaultShell.path,
        });
      }
      return opts;
    }, [shells, initialDefaultShell]);

    const isSsh = projectType === "ssh";
    const isVnc = projectType === "vnc";
    const activeSshQuery = isVnc ? vncSshTarget : sshTarget;

    const hostCandidates = useMemo(() => {
      const q = activeSshQuery.trim().toLowerCase();
      if (!q) return [];
      const scored = sshHosts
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
      return scored;
    }, [sshHosts, activeSshQuery]);

    const selectedHostDetails = useMemo(() => {
      const q = activeSshQuery.trim().toLowerCase();
      if (!q) return null;
      const match = sshHosts.find((h) => h.alias.toLowerCase() === q);
      return match ? formatHostDetails(match) : null;
    }, [sshHosts, activeSshQuery]);

    const handleSubmit = (e: React.FormEvent) => {
      e.preventDefault();
      if (formCompositionRef.current || consumeImeSubmitSuppression(formSubmitSuppressionRef)) return;
      const normalizedPreviewUrl = previewUrl.trim() ? normalizePreviewUrl(previewUrl) : null;
      if (previewUrl.trim() && !normalizedPreviewUrl) {
        setPreviewUrlError("Enter an http(s) address, e.g. localhost:3000.");
        previewUrlInputRef.current?.focus();
        return;
      }

      let resolvedVncConfig: VncSessionConfig | null = null;
      if (isVnc) {
        setVncError(null);
        const parsed = parsedVnc;
        if ("error" in parsed) {
          setVncError(parsed.error);
          return;
        }
        const trimmedVncSsh = vncTransport === "ssh" ? vncSshTarget.trim() : "";
        if (vncTransport === "ssh" && !trimmedVncSsh) {
          setVncError("Enter an SSH host for the VNC tunnel.");
          return;
        }
        if (mode === "rename" && vncPassword && !vncRememberPassword) {
          setVncError("To change the saved password, choose Remember password. Otherwise leave the password field empty.");
          return;
        }
        resolvedVncConfig = {
          host: parsed.host,
          port: parsed.port,
          sshTarget: trimmedVncSsh || null,
          tls: parsed.tls,
          trustedCertFingerprint: vncIdentity?.trustedCertFingerprint ?? null,
          username: vncUsername.trim() || null,
          credentialId: vncIdentity?.credentialId ?? null,
          scaleMode: vncScaleMode,
          viewOnly: vncViewOnly,
          shared: initialVncConfig?.shared ?? true,
        };
      }

      onSubmit({
        title,
        basePath: basePathInputRef.current?.value ?? basePath,
        environmentId,
        assetsEnabled,
        sshTarget: isSsh ? sshTarget : (isVnc && resolvedVncConfig?.sshTarget ? resolvedVncConfig.sshTarget : ""),
        sshRemotePath: isSsh ? (sshRemotePathInputRef.current?.value ?? sshRemotePath) : "",
        // Shell choice applies to local projects only.
        defaultShell: isSsh || isVnc ? null : keyToChoice(defaultShellKey, shells, initialDefaultShell),
        previewUrl: normalizedPreviewUrl,
        vncConfig: resolvedVncConfig,
        vncPassword: isVnc && vncPassword ? vncPassword : null,
        vncRememberPassword: Boolean(isVnc && vncPassword && vncRememberPassword),
      });
    };

    return (
      <Modal title={mode === "new" ? "New project" : "Project settings"} onClose={onClose}>
        <form
          onSubmit={handleSubmit}
          onCompositionStart={() => {
            formCompositionRef.current = true;
          }}
          onCompositionEnd={() => {
            formCompositionRef.current = false;
          }}
          onKeyDown={(event) => {
            const disposition = classifyImeEnter(event.nativeEvent, formCompositionRef.current);
            if (disposition === "none") return;
            armImeSubmitSuppression(formSubmitSuppressionRef);
            if (disposition === "trailing-enter") event.preventDefault();
            event.stopPropagation();
          }}
        >
          <div className="formRow">
            <div className="label">Title</div>
            <input
              className="input"
              ref={titleRef}
              value={title}
              onChange={(e) => setTitle(normalizeSmartQuotes(e.target.value))}
              placeholder="e.g. my-repo"
            />
          </div>
          <div className="formRow">
            <div className="label">Type</div>
            <div className="segmentedControl">
              <button
                type="button"
                className={`segmentedBtn segmentedBtnLocal ${projectType === "local" ? "segmentedBtnActive" : ""}`}
                onClick={() => setProjectType("local")}
              >
                Local
              </button>
              <button
                type="button"
                className={`segmentedBtn segmentedBtnSsh ${isSsh ? "segmentedBtnActive" : ""}`}
                onClick={() => setProjectType("ssh")}
              >
                SSH
              </button>
              <button
                type="button"
                className={`segmentedBtn segmentedBtnVnc ${isVnc ? "segmentedBtnActive" : ""}`}
                onClick={() => setProjectType("vnc")}
              >
                VNC
              </button>
            </div>
          </div>

          {isVnc ? (
            <>
              <div className="formRow">
                <div className="label">VNC transport</div>
                <div className="segmentedControl">
                  <button
                    type="button"
                    className={`segmentedBtn ${vncTransport === "direct" ? "segmentedBtnActive" : ""}`}
                    onClick={() => {
                      setVncTransport("direct");
                      if (vncHost === "127.0.0.1") setVncHost("");
                    }}
                  >
                    Direct
                  </button>
                  <button
                    type="button"
                    className={`segmentedBtn segmentedBtnSsh ${vncTransport === "ssh" ? "segmentedBtnActive" : ""}`}
                    onClick={() => {
                      setVncTransport("ssh");
                      if (!vncHost.trim()) setVncHost("127.0.0.1");
                    }}
                  >
                    Via SSH Tunnel
                  </button>
                </div>
              </div>
              {vncTransport === "ssh" && (
                <div className="formRow">
                  <div className="label">SSH tunnel host</div>
                  <input
                    className="input"
                    value={vncSshTarget}
                    onChange={(e) => setVncSshTarget(e.target.value)}
                    placeholder="Start typing an SSH host…"
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  {!sshHostsLoading && vncSshTarget.trim() && hostCandidates.length > 0 && (
                    <div className="sshHostList" aria-label="SSH config hosts">
                      <div className="sshHostListItems" role="listbox" aria-label="Matches">
                        {hostCandidates.map((h) => {
                          const isSelected = h.alias === vncSshTarget.trim();
                          const meta = formatHostDetails(h);
                          return (
                            <button
                              key={h.alias}
                              type="button"
                              className={`sshHostItem ${isSelected ? "sshHostItemActive" : ""}`}
                              onClick={() => setVncSshTarget(h.alias)}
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
                </div>
              )}
              <div className="formRow">
                <div className="label">{vncTransport === "ssh" ? "Remote VNC host & port" : "VNC host & port"}</div>
                <div className="vncHostPortRow">
                  <input
                    className="input vncHostInput"
                    value={vncHost}
                    onChange={(e) => {
                      setVncHost(e.target.value);
                      setVncError(null);
                    }}
                    placeholder={vncTransport === "ssh" ? "127.0.0.1" : "desktop.example or 192.0.2.10"}
                    autoComplete="off"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                  />
                  <input
                    className="input vncPortInput"
                    value={vncPort}
                    onChange={(e) => {
                      setVncPort(e.target.value);
                      setVncError(null);
                    }}
                    placeholder="5900"
                    inputMode="numeric"
                    aria-label="VNC port"
                  />
                </div>
                <div className="hint">Supports macOS Screen Sharing, TigerVNC, TightVNC, VeNCrypt, and <code>vncs://</code>.</div>
              </div>
              <div className="formRow">
                <div className="label">Credentials (optional)</div>
                <div className="vncCredRow">
                  <input
                    className="input"
                    value={vncUsername}
                    onChange={(e) => setVncUsername(e.target.value)}
                    placeholder="Username (macOS / Plain)"
                    autoComplete="off"
                  />
                  <input
                    className="input"
                    type="password"
                    value={vncPassword}
                    onChange={(e) => setVncPassword(e.target.value)}
                    placeholder={vncIdentity?.credentialId ? "Saved (leave blank to keep)" : "Password"}
                    autoComplete="new-password"
                  />
                </div>
                {vncPassword && passwordControl}
                {initialVncConfig?.credentialId && !vncIdentity?.credentialId && !vncPassword &&
                  <div className="hint">The saved password stays with the original host and account.</div>}
              </div>
              <div className="formRow">
                <div className="vncOptionsGrid">
                  <label className="checkRow">
                    <input type="checkbox" checked={vncTls} onChange={(e) => setVncTls(e.target.checked)} />
                    Direct TLS (<code>vncs://</code>)
                  </label>
                  <label className="checkRow">
                    <input type="checkbox" checked={vncViewOnly} onChange={(e) => setVncViewOnly(e.target.checked)} />
                    View only
                  </label>
                </div>
                <label className="vncInlineField" style={{ marginTop: 6 }}>
                  <span>Scale mode</span>
                  <select
                    className="input"
                    value={vncScaleMode}
                    onChange={(e) => setVncScaleMode(e.target.value as VncScaleMode)}
                  >
                    <option value="fit">Fit viewport</option>
                    <option value="remote-resize">Resize remote desktop</option>
                    <option value="actual">1:1 pixels</option>
                  </select>
                </label>
                {vncError ? <div className="hint hintError" role="alert">{vncError}</div> : null}
              </div>
            </>
          ) : isSsh ? (
            <>
              <div className="formRow">
                <div className="label">SSH host</div>
                <input
                  className="input"
                  value={sshTarget}
                  onChange={(e) => setSshTarget(e.target.value)}
                  placeholder="Start typing an SSH host…"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                />
                {!sshHostsLoading && sshTarget.trim() && (
                  <div className="sshHostList" aria-label="SSH config hosts">
                    {hostCandidates.length === 0 ? (
                      <div className="sshHostListEmpty">
                        No matches. You can still type a hostname directly.
                      </div>
                    ) : (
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
                              title={meta ? `${h.alias}\n${meta}` : h.alias}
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
                    )}
                  </div>
                )}
                {sshHostsLoading ? (
                  <div className="hint">Loading hosts…</div>
                ) : selectedHostDetails ? (
                  <div className="hint">Resolves to: {selectedHostDetails}</div>
                ) : (
                  <div className="hint">Tip: type a hostname or choose from ~/.ssh/config.</div>
                )}
              </div>
              <div className="formRow">
                <div className="label">Remote path</div>
                <div className="pathRow">
                  <input
                    {...FILESYSTEM_TEXT_INPUT_PROPS}
                    ref={sshRemotePathInputRef}
                    className="input"
                    value={sshRemotePath}
                    onChange={(e) => setSshRemotePath(e.target.value)}
                    placeholder="~ (remote home)"
                    aria-label="Remote path"
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={!sshTarget.trim()}
                    onClick={() => onBrowseRemotePath(sshTarget.trim(), sshRemotePath)}
                  >
                    Browse
                  </button>
                </div>
                <div className="hint">Remote working directory for new sessions.</div>
              </div>
            </>
          ) : (
            <div className="formRow">
              <div className="label">Base path</div>
              <div className="pathRow">
                <input
                  {...FILESYSTEM_TEXT_INPUT_PROPS}
                  ref={basePathInputRef}
                  className="input"
                  value={basePath}
                  onChange={(e) => setBasePath(e.target.value)}
                  placeholder={basePathPlaceholder}
                  aria-label="Base path"
                />
                <button type="button" className="btn" onClick={() => onBrowseBasePath(basePath)}>
                  Browse
                </button>
              </div>
              <div className="pathActions">
                <button
                  type="button"
                  className="btnSmall"
                  onClick={() => setBasePath(currentTabCwd ?? "")}
                  disabled={!canUseCurrentTab}
                >
                  Use current tab
                </button>
                <button
                  type="button"
                  className="btnSmall"
                  onClick={() => setBasePath(homeDir ?? "")}
                  disabled={!canUseHome}
                >
                  Home
                </button>
              </div>
              <div className="hint">New sessions in this project start here.</div>
            </div>
          )}
          <div className="formRow">
            <div className="label">Environment (.env)</div>
            <div className="pathRow">
              <select
                className="input"
                value={environmentId}
                onChange={(e) => setEnvironmentId(e.target.value)}
              >
                <option value="">None</option>
                {environments
                  .slice()
                  .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
                  .map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.name}
                    </option>
                  ))}
              </select>
              <button type="button" className="btn" onClick={onOpenEnvironments}>
                Manage
              </button>
            </div>
            <div className="hint">Applied to new sessions in this project.</div>
          </div>
          {!isSsh && !isVnc && (
            <div className="formRow">
              <div className="label">Default shell</div>
              <select
                className="input"
                aria-label="Default shell"
                value={defaultShellKey}
                onChange={(e) => setDefaultShellKey(e.target.value)}
              >
                <option value={APP_DEFAULT_SHELL_KEY}>
                  Use app default ({appDefaultLabel})
                </option>
                <optgroup label="Bundled with the app">
                  <option value="bundled-agsh">Bundled agsh</option>
                  <option value="bundled-nu">Bundled Nushell</option>
                </optgroup>
                {shellOptions.length > 0 && (
                  <optgroup label="Installed shells">
                    {shellOptions.map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.label} — {o.detail}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <div className="hint">
                {shellsLoading
                  ? "Detecting installed shells…"
                  : "New terminals in this project start with this shell. Use the “Terminal with shell…” menu to override per terminal."}
              </div>
            </div>
          )}
          <div className="formRow">
            <div className="label">Preview URL</div>
            <input
              ref={previewUrlInputRef}
              className="input"
              value={previewUrl}
              onChange={(e) => {
                setPreviewUrl(e.target.value);
                setPreviewUrlError(null);
              }}
              placeholder="http://localhost:3000"
              aria-label="Preview URL"
              aria-invalid={previewUrlError ? true : undefined}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
            {previewUrlError ? (
              <div className="hint hintError" role="alert">{previewUrlError}</div>
            ) : (
              <div className="hint">
                {isSsh
                  ? "Optional. Adds an “Open in Browser” button to the toolbar. The address is opened from this Mac: for a server on the SSH host, forward its port or use the host’s address."
                  : "Optional. Your app’s address, e.g. its dev server. Adds an “Open in Browser” button to the toolbar."}
              </div>
            )}
          </div>
          <div className="formRow">
            <div className="label">Assets</div>
            <label className="checkRow">
              <input
                type="checkbox"
                checked={assetsEnabled}
                onChange={(e) => setAssetsEnabled(e.target.checked)}
              />
              Auto-create enabled assets on new sessions
            </label>
            <div className="hint">Manage templates in the Assets panel.</div>
          </div>
          <div className="modalActions">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn">
              {mode === "new" ? "Create" : "Save"}
            </button>
          </div>
        </form>
      </Modal>
    );
  }
);
