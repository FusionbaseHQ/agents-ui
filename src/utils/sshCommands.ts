// Pure SSH command construction, target validation, keepalive injection, and
// legacy target migration helpers. Extracted from App.tsx to isolate security-
// critical shell/SSH formatting into a dedicated, auditable module.

/** Single-quote a string safely for POSIX sh. */
export function shellEscapePosix(value: string): string {
  let out = "'";
  for (const ch of value) {
    if (ch === "'") out += "'\"'\"'";
    else out += ch;
  }
  out += "'";
  return out;
}

const SAFE_SSH_HOST_PART_RE = /^[A-Za-z0-9._@:[\]-]+$/;

/**
 * Strictly validate an SSH destination (`alias`, `user@host`, `[::1]`, or
 * `ssh://[user@]host[:port]`) before interpolating it into a shell command.
 * Rejects whitespace, control characters, shell metacharacters, leading `-`
 * (OpenSSH option injection), and `/` outside an `ssh://` scheme.
 */
export function validateSshTargetForShell(raw: string): string {
  const target = raw.trim();
  if (!target) {
    throw new Error("SSH target is required");
  }
  if (target.startsWith("-")) {
    throw new Error("Invalid SSH target: must not start with '-'");
  }
  if (/^ssh:\/\//i.test(target)) {
    const rest = target.slice(6).replace(/\/$/, "");
    if (!rest || rest.includes("/") || rest.startsWith("-")) {
      throw new Error("Invalid ssh:// target");
    }
    const at = rest.lastIndexOf("@");
    const user = at >= 0 ? rest.slice(0, at) : null;
    const hostPort = at >= 0 ? rest.slice(at + 1) : rest;
    if (
      !hostPort ||
      hostPort.startsWith("-") ||
      (user !== null && (!user || user.startsWith("-"))) ||
      !SAFE_SSH_HOST_PART_RE.test(rest)
    ) {
      throw new Error("Invalid ssh:// target");
    }
    return target;
  }
  if (!SAFE_SSH_HOST_PART_RE.test(target)) {
    throw new Error("Invalid SSH target: contains disallowed characters");
  }
  return target;
}

export function isSshCommandLine(commandLine: string | null | undefined): boolean {
  const trimmed = commandLine?.trim() ?? "";
  if (!trimmed) return false;
  const token = trimmed.split(/\s+/)[0];
  const base = token.split(/[\\/]/).pop() ?? token;
  return base.toLowerCase().replace(/\.exe$/, "") === "ssh";
}

function hasSshOption(parts: string[], keyLower: string): boolean {
  for (let i = 1; i < parts.length; i += 1) {
    const token = parts[i];
    const tokenLower = token.toLowerCase();
    if (tokenLower.startsWith("-o")) {
      if (tokenLower === "-o") {
        const value = (parts[i + 1] ?? "").trim().toLowerCase();
        if (value.startsWith(`${keyLower}=`)) return true;
        i += 1;
        continue;
      }
      const value = token.slice(2).trim().toLowerCase();
      if (value.startsWith(`${keyLower}=`)) return true;
    }
  }
  return false;
}

export function ensureSshKeepAliveOptions(commandLine: string | null | undefined): string | null {
  const trimmed = commandLine?.trim() ?? "";
  if (!trimmed) return null;
  if (!isSshCommandLine(trimmed)) return trimmed;

  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return trimmed;

  // Keep the connection alive across brief network pauses (Wi-Fi power-save when
  // the display turns off, VPN re-handshakes, roaming) so the session doesn't
  // drop and force a reconnect.
  const inject: string[] = [];
  if (!hasSshOption(parts, "serveraliveinterval")) inject.push("-o", "ServerAliveInterval=15");
  if (!hasSshOption(parts, "serveralivecountmax")) inject.push("-o", "ServerAliveCountMax=6");
  if (!hasSshOption(parts, "tcpkeepalive")) inject.push("-o", "TCPKeepAlive=yes");
  if (inject.length === 0) return trimmed;

  // Keep the original argument bytes, including spaces inside quoted paths.
  return [parts[0], ...inject].join(" ") + trimmed.slice(parts[0].length);
}

export function buildSshCommandAtRemoteDir(input: {
  baseCommandLine: string | null;
  target: string;
  remoteDir: string;
}): string {
  const target = validateSshTargetForShell(input.target);
  const remoteDir = input.remoteDir;
  const base = input.baseCommandLine?.trim() ?? "";

  const parts = base && isSshCommandLine(base) ? base.split(/\s+/).filter(Boolean) : [];
  const program = parts[0] ?? "ssh";

  // Best-effort reuse of SSH options from the current session's command line.
  // IMPORTANT: Never assume the last token is the target; SSH commands may already include a remote command.
  const idxTarget = parts.findIndex((p) => p === target);
  const optionsRaw = idxTarget > 0 ? parts.slice(1, idxTarget) : [];
  const options = optionsRaw.filter(
    (tok) =>
      tok !== "--" &&
      tok !== "-N" &&
      tok !== "-n" &&
      tok !== "-f" &&
      tok !== "-T" &&
      tok !== "-t" &&
      tok !== "-tt",
  );

  const script = `cd -- "$1" 2>/dev/null || echo "cd failed: $1" >&2; exec "\${SHELL:-sh}"`;
  const remoteCommand = `sh -lc ${shellEscapePosix(script)} -- ${shellEscapePosix(remoteDir)}`;
  // IMPORTANT: pass the remote command as a *single* ssh argument so remote quoting survives.
  const remoteCommandArg = shellEscapePosix(remoteCommand);

  return (
    ensureSshKeepAliveOptions(
      [program, ...options, "-t", "--", target, remoteCommandArg].join(" "),
    ) ?? "ssh"
  );
}

// Build an SSH command that opens the project's remote host, cd's into the
// project's remote root dir, runs an agent (claude/codex/…) in the user's
// interactive shell (so PATH from the shell rc is available), and drops back to
// an interactive shell when the agent exits — i.e. the SSH equivalent of the
// local "quick start an agent" flow.
export function buildSshAgentCommandAtRemoteDir(input: {
  target: string;
  remoteDir: string;
  agentCommand: string;
}): string {
  const target = validateSshTargetForShell(input.target);
  const remoteDir = input.remoteDir;
  const agentCommand = input.agentCommand.trim();
  // Literal text for the remote shell to expand (NOT interpolated locally).
  const SH = "${SHELL:-sh}";
  const directory = remoteDir === "~" || remoteDir.startsWith("~/")
    ? '"$HOME"' + shellEscapePosix(remoteDir.slice(1))
    : shellEscapePosix(remoteDir);
  const cdPart = remoteDir
    ? `cd -- ${directory} 2>/dev/null || { echo ${shellEscapePosix(
        `cd failed: ${remoteDir}`,
      )} >&2; exit 1; }; `
    : "";
  // Runs inside the remote interactive shell ($SHELL -ic): cd, run agent, fall
  // back to an interactive shell when it exits.
  const innerScript = `${cdPart}${agentCommand}; exec "${SH}"`;
  const remoteCommand = `"${SH}" -ic ${shellEscapePosix(innerScript)}`;
  return (
    ensureSshKeepAliveOptions(`ssh -t -- ${target} ${shellEscapePosix(remoteCommand)}`) ??
    `ssh -- ${target}`
  );
}

// ssh(1) options that consume an argument (`-p 22` or `-p22`).
const SSH_OPTIONS_WITH_ARGUMENT = new Set("BbcDEeFIiJLlmOoPpQRSWw".split(""));

/**
 * Derive the file-browser target from an `ssh ...` command line: the first
 * non-option token is the destination (everything after it is the remote
 * command, e.g. `ssh host tmux attach`). A port or login name given as an
 * option is folded into an `ssh://user@host:port` destination so the file
 * browser reaches the same server as the terminal.
 */
export function sshTargetFromCommandLine(commandLine: string | null | undefined): string | null {
  const trimmed = commandLine?.trim() ?? "";
  if (!trimmed) return null;
  if (!isSshCommandLine(trimmed)) return null;
  const parts = trimmed.split(/\s+/);
  let destination: string | null = null;
  const options: { port: string | null; user: string | null } = { port: null, user: null };
  for (let i = 1; i < parts.length; i += 1) {
    const token = parts[i];
    if (token === "--") {
      destination = parts[i + 1] ?? null;
      break;
    }
    if (token.startsWith("-") && token.length > 1) {
      for (let j = 1; j < token.length; j += 1) {
        const flag = token[j];
        if (!SSH_OPTIONS_WITH_ARGUMENT.has(flag)) continue;
        const inline = token.slice(j + 1);
        const value = inline || parts[i + 1] || "";
        if (!inline) i += 1;
        if (flag === "p") options.port = value;
        else if (flag === "l") options.user = value;
        else if (flag === "o") {
          const match = /^(\w+)\s*=?\s*(.*)$/.exec(value);
          const key = match?.[1]?.toLowerCase();
          if (key === "port" && match?.[2]) options.port = match[2];
          else if (key === "user" && match?.[2]) options.user = match[2];
        }
        break;
      }
      continue;
    }
    destination = token;
    break;
  }
  if (!destination) return null;
  if (destination.startsWith("'") && destination.endsWith("'") && destination.length >= 2) {
    destination = destination.slice(1, -1);
  }
  if (/^ssh:\/\//i.test(destination)) return destination;
  const at = destination.lastIndexOf("@");
  const host = at >= 0 ? destination.slice(at + 1) : destination;
  const login = at >= 0 ? destination.slice(0, at) : options.user;
  const port = options.port;
  if (!host) return null;
  if (port && /^\d+$/.test(port) && port !== "22") {
    const bracketedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `ssh://${login ? `${login}@` : ""}${bracketedHost}:${port}`;
  }
  return login ? `${login}@${host}` : host;
}

/**
 * Sessions created before the command-line parser above stored the *last*
 * token of the ssh command as their target (e.g. "attach" for
 * `ssh host tmux attach`, "host" for `ssh -p 2222 host`). Upgrade exactly those
 * stored values; explicit targets never equal the legacy guess and are kept.
 */
export function migrateLegacySshTarget(
  stored: string | null | undefined,
  commandLine: string | null | undefined,
): { target: string | null; migrated: boolean } {
  const trimmedStored = stored?.trim() || null;
  const trimmedCommand = commandLine?.trim() ?? "";
  if (!trimmedStored || !isSshCommandLine(trimmedCommand)) {
    return { target: trimmedStored, migrated: false };
  }
  const parts = trimmedCommand.split(/\s+/);
  const legacy = parts[parts.length - 1]?.trim() || null;
  const current = sshTargetFromCommandLine(trimmedCommand);
  if (legacy && current && trimmedStored === legacy && current !== legacy) {
    return { target: current, migrated: true };
  }
  return { target: trimmedStored, migrated: false };
}

/** Remote roots must be absolute; "~", "~/x" and relative paths need resolving. */
export function isAbsoluteSshPath(path: string | null | undefined): path is string {
  return typeof path === "string" && path.startsWith("/");
}

export function normalizeAbsoluteSshPath(path: string): string {
  const collapsed = path.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/$/, "") : collapsed;
}

export function sshTargetFromSessionName(name: string | null | undefined): string | null {
  const trimmed = name?.trim() ?? "";
  if (!trimmed) return null;
  if (!/^ssh\s+/i.test(trimmed)) return null;
  const remainder = trimmed.replace(/^ssh\s+/i, "");
  const target = remainder.split(":")[0]?.trim() ?? "";
  return target ? target : null;
}
