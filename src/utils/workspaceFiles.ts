export type ExplorerFileMode = "auto" | "text" | "image" | "bytes" | "model" | "media";

type LocalSession = {
  temporary?: { path: string };
  worktree?: { path: string } | null;
  worktreeUnavailable?: boolean;
  cwd: string | null;
};

export function isWithinLocalFolder(path: string, folder?: string | null): boolean {
  if (!folder?.startsWith("/") || !path.startsWith("/") || path.split("/").includes("..")) return false;
  const base = folder.replace(/\/+$/, "");
  return path === base || path.startsWith(base + "/");
}

export function localWorkspaceRoot(
  session: LocalSession | null,
  view: {
    fileExplorerRootDir: string | null;
    codeEditorRootDir: string | null;
    browsedFromWorktree?: string;
  },
  projectPath?: string | null,
): string {
  if (session?.worktreeUnavailable) return "";
  // A checkout always starts in its own folder. Only an explicit navigation
  // made in this checkout can override it, never a stale project view.
  const checkout = session?.worktree?.path;
  if (checkout && (view.browsedFromWorktree !== checkout || !view.fileExplorerRootDir?.startsWith("/"))) {
    return checkout;
  }
  return view.fileExplorerRootDir ?? view.codeEditorRootDir ??
    session?.temporary?.path ?? projectPath ?? session?.cwd ?? "";
}

export function projectIdFromWorkspaceKey(workspaceKey: string): string | null {
  const key = workspaceKey.trim();
  if (!key) return null;
  if (!key.startsWith("ssh:")) return key.split(":wt:", 1)[0] || null;
  const rest = key.slice("ssh:".length);
  const idx = rest.indexOf(":");
  return idx <= 0 ? null : rest.slice(0, idx);
}
