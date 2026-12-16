import { shellEscapePosix, validateSshTargetForShell } from "./sshCommands";

export type TerminalDestination = { path: string; sshTarget: string | null };
export type TemporaryTerminal = TerminalDestination & { createdAt: number };

export function temporaryDestinations(input: {
  home: string | null;
  localPath?: string | null;
  sshTarget?: string | null;
  sshReportedCwd?: string | null;
  sshRootDir?: string | null;
  projectTarget?: string | null;
  projectRemotePath?: string | null;
}): TerminalDestination[] {
  const home = input.home?.replace(/\/+$/, "") || (input.home === "/" ? "/" : "~");
  const local = { path: home, sshTarget: null };
  const sshTarget = input.sshTarget?.trim();
  if (sshTarget) {
    // The local cwd used to spawn ssh must never become the remote destination.
    const path = (input.sshReportedCwd?.startsWith("/") && input.sshReportedCwd)
      || input.sshRootDir
      || (input.projectTarget?.trim() === sshTarget && input.projectRemotePath)
      || "~";
    return [{ path, sshTarget }, local];
  }
  const path = input.localPath;
  if (!path?.startsWith("/") || (path.replace(/\/+$/, "") || "/") === home) return [local];
  return [{ path, sshTarget: null }, local];
}

// Build a fresh interactive connection, never replay the source command or agent.
export function temporaryCommand({ sshTarget, path }: TerminalDestination): string | null {
  if (!sshTarget) return null;
  const target = validateSshTargetForShell(sshTarget);
  if (path === "~") return `ssh -t -- ${target}`;
  const folder = path.startsWith("~/")
    ? '"$HOME"' + shellEscapePosix(path.slice(1))
    : shellEscapePosix(path.startsWith("/") ? path : "./" + path);
  const remote = `cd ${folder} || exit 1; exec "\${SHELL:-sh}"`;
  return `ssh -t -- ${target} ${shellEscapePosix(remote)}`;
}

export function temporaryPath(
  session: { temporary?: TemporaryTerminal; sshReportedCwd?: string | null; cwd?: string | null },
  home?: string | null,
): string {
  const location = session.temporary;
  if (!location) return "";
  if (location.sshTarget) return session.sshReportedCwd || location.path;
  const path = session.cwd || location.path;
  return home && path.replace(/\/+$/, "") === home.replace(/\/+$/, "") ? "~" : path;
}

export function shouldPersistSession(session: { closing?: boolean; temporary?: TemporaryTerminal }) {
  return !session.temporary && !session.closing;
}
