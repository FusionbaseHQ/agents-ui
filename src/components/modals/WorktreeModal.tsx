import React, { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Modal } from "../../ui";

export type SessionWorktreeInfo = {
  repoRoot: string;
  path: string;
  branch: string;
  baseBranch?: string | null;
};

type GitWorktreeEntry = {
  path: string;
  head: string | null;
  branch: string | null;
  isMain: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
};

type GitRepoInfo = {
  isRepo: boolean;
  repoRoot: string | null;
  currentBranch: string | null;
  defaultBranch: string | null;
  branches: string[];
  worktrees: GitWorktreeEntry[];
};

type CreatedWorktree = {
  repoRoot: string;
  path: string;
  branch: string;
  baseBranch: string;
  warnings: string[];
};

export type WorktreeLaunchTarget = {
  id: string;
  label: string;
  command: string | null;
};

type Props = {
  projectTitle: string;
  rootPath: string;
  launchTargets: WorktreeLaunchTarget[];
  onClose: () => void;
  onLaunch: (result: {
    worktree: SessionWorktreeInfo;
    launchTarget: WorktreeLaunchTarget;
    created: boolean;
    warnings: string[];
  }) => void;
};

function defaultBranchSuggestion(targetId: string): string {
  const now = new Date();
  const stamp = `${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
  const prefix = targetId === "shell" ? "wt" : `agent/${targetId}`;
  return `${prefix}-${stamp}`;
}

export function WorktreeModal({
  projectTitle,
  rootPath,
  launchTargets,
  onClose,
  onLaunch,
}: Props) {
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repoInfo, setRepoInfo] = useState<GitRepoInfo | null>(null);
  const [mode, setMode] = useState<"create" | "attach">("create");
  const [launchTargetId, setLaunchTargetId] = useState<string>(
    launchTargets[0]?.id ?? "shell",
  );
  const [branch, setBranch] = useState(() =>
    defaultBranchSuggestion(launchTargets[0]?.id ?? "shell"),
  );
  const [branchTouched, setBranchTouched] = useState(false);
  const [baseRef, setBaseRef] = useState<string>("HEAD");
  const [selectedExistingPath, setSelectedExistingPath] = useState<string>("");

  const selectedTarget = useMemo(
    () => launchTargets.find((t) => t.id === launchTargetId) ?? launchTargets[0] ?? {
      id: "shell",
      label: "Shell",
      command: null,
    },
    [launchTargetId, launchTargets],
  );

  const linkedWorktrees = useMemo(
    () => (repoInfo?.worktrees ?? []).filter((w) => !w.isMain && !w.prunable),
    [repoInfo],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void invoke<GitRepoInfo>("git_worktree_repo_info", {
      target: null,
      root: rootPath,
    })
      .then((info) => {
        if (cancelled) return;
        setRepoInfo(info);
        const preferredBase = info.defaultBranch || info.currentBranch || "HEAD";
        setBaseRef(preferredBase);
        const existingLinked = info.worktrees.filter((w) => !w.isMain && !w.prunable);
        if (existingLinked.length > 0) {
          setSelectedExistingPath(existingLinked[0].path);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rootPath]);

  const handleLaunchTargetChange = (nextId: string) => {
    setLaunchTargetId(nextId);
    if (!branchTouched) {
      setBranch(defaultBranchSuggestion(nextId));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoInfo?.isRepo || !repoInfo.repoRoot || submitting) return;

    if (mode === "attach") {
      const match = linkedWorktrees.find((w) => w.path === selectedExistingPath);
      if (!match) {
        setError("Select an existing worktree to attach to.");
        return;
      }
      onLaunch({
        worktree: {
          repoRoot: repoInfo.repoRoot,
          path: match.path,
          branch: match.branch || match.head || "detached",
          baseBranch: repoInfo.defaultBranch || repoInfo.currentBranch || null,
        },
        launchTarget: selectedTarget,
        created: false,
        warnings: [],
      });
      return;
    }

    const trimmedBranch = branch.trim();
    if (!trimmedBranch) {
      setError("Enter a branch name for the new worktree.");
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const created = await invoke<CreatedWorktree>("git_worktree_create", {
        target: null,
        repoRoot: repoInfo.repoRoot,
        branch: trimmedBranch,
        baseRef: baseRef || "HEAD",
      });
      onLaunch({
        worktree: {
          repoRoot: created.repoRoot,
          path: created.path,
          branch: created.branch,
          baseBranch: created.baseBranch,
        },
        launchTarget: selectedTarget,
        created: true,
        warnings: created.warnings,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title={`Git Worktree — ${projectTitle}`}
      onClose={onClose}
      className="worktreeModal"
    >
      {loading ? (
        <div className="hint" style={{ padding: "12px 0" }}>
          Inspecting Git repository…
        </div>
      ) : !repoInfo?.isRepo ? (
        <div>
          <div className="modalError" role="alert">
            {error || `“${rootPath}” is not a Git repository.`}
          </div>
          <div className="modalActions">
            <button type="button" className="btn" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)}>
          {linkedWorktrees.length > 0 && (
            <div className="worktreeModeTabs" role="tablist" aria-label="Worktree action">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "create"}
                className={`btnSmall ${mode === "create" ? "btnPrimary" : ""}`}
                onClick={() => {
                  setMode("create");
                  setError(null);
                }}
              >
                New worktree
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "attach"}
                className={`btnSmall ${mode === "attach" ? "btnPrimary" : ""}`}
                onClick={() => {
                  setMode("attach");
                  setError(null);
                }}
              >
                Existing ({linkedWorktrees.length})
              </button>
            </div>
          )}

          <div className="formRow">
            <label className="label" htmlFor="wt-launch-target">
              Launch inside worktree
            </label>
            <select
              id="wt-launch-target"
              className="input"
              value={launchTargetId}
              onChange={(e) => handleLaunchTargetChange(e.target.value)}
            >
              {launchTargets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>

          {mode === "create" ? (
            <>
              <div className="formRow">
                <label className="label" htmlFor="wt-branch">
                  Branch name
                </label>
                <input
                  id="wt-branch"
                  className="input"
                  type="text"
                  value={branch}
                  onChange={(e) => {
                    setBranchTouched(true);
                    setBranch(e.target.value);
                  }}
                  placeholder="feat/my-agent-task"
                  autoFocus
                  spellCheck={false}
                  autoComplete="off"
                />
                <div className="hint">
                  Created under <code>~/.agents-ui/worktrees/…</code>. If the local branch already exists, Git checks it out.
                </div>
              </div>

              <div className="formRow">
                <label className="label" htmlFor="wt-base-ref">
                  Base branch / ref
                </label>
                <select
                  id="wt-base-ref"
                  className="input"
                  value={baseRef}
                  onChange={(e) => setBaseRef(e.target.value)}
                >
                  <option value="HEAD">Current HEAD ({repoInfo.currentBranch || "detached"})</option>
                  {repoInfo.branches.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </div>

              <div className="hint">Closing a tab keeps its worktree and branch on disk.</div>
            </>
          ) : (
            <div className="formRow">
              <label className="label" htmlFor="wt-existing">
                Existing linked worktree
              </label>
              <select
                id="wt-existing"
                className="input"
                value={selectedExistingPath}
                onChange={(e) => setSelectedExistingPath(e.target.value)}
              >
                {linkedWorktrees.map((w) => (
                  <option key={w.path} value={w.path}>
                    {w.branch || (w.detached ? `detached @ ${w.head ?? "?"}` : w.path)} — {w.path}
                  </option>
                ))}
              </select>
            </div>
          )}

          {error ? (
            <div className="modalError" role="alert" style={{ marginTop: 10 }}>
              {error}
            </div>
          ) : null}

          <div className="modalActions">
            <button type="button" className="btn" onClick={onClose} disabled={submitting}>
              Cancel
            </button>
            <button type="submit" className="btn btnPrimary" disabled={submitting}>
              {submitting
                ? "Creating worktree…"
                : mode === "attach"
                  ? `Open ${selectedTarget.label}`
                  : `Create & Launch ${selectedTarget.label}`}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
