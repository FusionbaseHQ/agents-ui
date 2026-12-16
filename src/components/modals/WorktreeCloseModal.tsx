import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Modal } from "../../ui";
import type { SessionWorktreeInfo } from "./WorktreeModal";

type GitWorktreeStatus = {
  branch: string | null;
  headSha: string | null;
  dirtyCount: number;
  untrackedCount: number;
  isDirty: boolean;
  ahead: number;
  behind: number;
};

type GitWorktreeMergeResult = {
  merged: boolean;
  conflicts: boolean;
  message: string;
};

type Props = {
  sessionName: string;
  sshTarget: string | null;
  worktree: SessionWorktreeInfo;
  closingSession: boolean;
  onClose: () => void;
  onKeepAndCloseSession: () => void;
  onRemoved: () => void;
};

export function WorktreeCloseModal({
  sessionName,
  sshTarget,
  worktree,
  closingSession,
  onClose,
  onKeepAndCloseSession,
  onRemoved,
}: Props) {
  const [status, setStatus] = useState<GitWorktreeStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [forceRemove, setForceRemove] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(true);
  const [targetBranch, setTargetBranch] = useState(worktree.baseBranch || "main");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void invoke<GitWorktreeStatus>("git_worktree_status", {
      target: sshTarget || null,
      worktreePath: worktree.path,
      baseBranch: worktree.baseBranch || null,
    })
      .then((st) => {
        if (!cancelled) {
          setStatus(st);
          if (!st.branch || st.ahead > 0) {
            setDeleteBranch(false);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sshTarget, worktree.baseBranch, worktree.path]);

  const activeBranch = status?.branch || worktree.branch;
  const hasNamedBranch = status ? Boolean(status.branch) : Boolean(worktree.branch && worktree.branch !== "detached");
  const canMerge =
    !loading &&
    !Boolean(status?.isDirty) &&
    hasNamedBranch &&
    Boolean(worktree.baseBranch) &&
    worktree.baseBranch !== "HEAD" &&
    worktree.baseBranch !== activeBranch;

  const handleRemove = async () => {
    if (busy) return;
    setBusy("remove");
    setError(null);
    setNotice(null);
    try {
      await invoke("git_worktree_remove", {
        target: sshTarget || null,
        repoRoot: worktree.repoRoot,
        worktreePath: worktree.path,
        force: forceRemove,
        deleteBranch: hasNamedBranch && deleteBranch,
        branch: hasNamedBranch ? activeBranch : null,
      });
      onRemoved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  const handleMergeAndRemove = async () => {
    if (busy) return;
    const dest = targetBranch.trim();
    if (!dest) {
      setError("Enter a target branch to merge into.");
      return;
    }
    setBusy("merge");
    setError(null);
    setNotice(null);
    try {
      const res = await invoke<GitWorktreeMergeResult>("git_worktree_merge", {
        target: sshTarget || null,
        repoRoot: worktree.repoRoot,
        branch: activeBranch,
        targetBranch: dest,
      });
      if (!res.merged) {
        setError(res.message);
        setBusy(null);
        return;
      }
      setNotice(res.message);
      await invoke("git_worktree_remove", {
        target: sshTarget || null,
        repoRoot: worktree.repoRoot,
        worktreePath: worktree.path,
        force: false,
        deleteBranch,
        branch: activeBranch,
      });
      onRemoved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(null);
    }
  };

  const isDirty = Boolean(status?.isDirty);

  return (
    <Modal
      title={closingSession ? `Close Worktree Session — ${sessionName}` : `Manage Worktree — ${activeBranch}`}
      onClose={onClose}
      className="worktreeModal"
    >
      <div className="worktreeSummaryBox">
        <div>
          <strong>Branch:</strong> <code>{activeBranch}</code>
          {status?.headSha ? <span className="hint"> ({status.headSha})</span> : null}
        </div>
        <div className="hint" style={{ wordBreak: "break-all", marginTop: 4 }}>
          {sshTarget ? `${sshTarget}:` : ""}
          {worktree.path}
        </div>
        {loading ? (
          <div className="hint" style={{ marginTop: 8 }}>
            Checking git status…
          </div>
        ) : status ? (
          <div className="worktreeStatusPills">
            {isDirty ? (
              <span className="worktreeStatusPill worktreeStatusDirty">
                {status.dirtyCount} modified · {status.untrackedCount} untracked
              </span>
            ) : (
              <span className="worktreeStatusPill worktreeStatusClean">Working tree clean</span>
            )}
            {status.ahead > 0 ? (
              <span className="worktreeStatusPill">{status.ahead} ahead</span>
            ) : null}
            {status.behind > 0 ? (
              <span className="worktreeStatusPill">{status.behind} behind</span>
            ) : null}
          </div>
        ) : null}
      </div>

      {canMerge ? (
        <div className="formRow" style={{ marginTop: 12 }}>
          <label className="label" htmlFor="wt-merge-target">
            Merge into target branch
          </label>
          <input
            id="wt-merge-target"
            className="input"
            type="text"
            value={targetBranch}
            onChange={(e) => setTargetBranch(e.target.value)}
            spellCheck={false}
          />
        </div>
      ) : null}

      {hasNamedBranch ? (
        <label className="worktreeCheckboxRow" style={{ marginTop: 10 }}>
          <input
            type="checkbox"
            checked={deleteBranch}
            onChange={(e) => setDeleteBranch(e.target.checked)}
          />
          <span>
            Also delete branch <code>{activeBranch}</code> when removing worktree
            {(status?.ahead ?? 0) > 0 && !forceRemove
              ? " (requires merge or force remove)"
              : ""}
          </span>
        </label>
      ) : null}

      {isDirty || (status?.ahead ?? 0) > 0 ? (
        <label className="worktreeCheckboxRow">
          <input
            type="checkbox"
            checked={forceRemove}
            onChange={(e) => setForceRemove(e.target.checked)}
          />
          <span>
            Force remove (permanently discards uncommitted changes
            {(status?.ahead ?? 0) > 0 ? " and allows deleting unmerged branch" : ""})
          </span>
        </label>
      ) : null}

      {notice ? (
        <div className="hint" role="status" style={{ marginTop: 8 }}>
          {notice}
        </div>
      ) : null}
      {error ? (
        <div className="modalError" role="alert" style={{ marginTop: 8 }}>
          {error}
        </div>
      ) : null}

      <div className="modalActions">
        <button type="button" className="btn" onClick={onClose} disabled={Boolean(busy)}>
          Cancel
        </button>
        {closingSession ? (
          <button
            type="button"
            className="btn"
            onClick={onKeepAndCloseSession}
            disabled={Boolean(busy)}
          >
            Close tab &amp; keep worktree
          </button>
        ) : null}
        {canMerge ? (
          <button
            type="button"
            className="btn btnPrimary"
            onClick={() => void handleMergeAndRemove()}
            disabled={Boolean(busy) || loading}
          >
            {busy === "merge" ? "Merging…" : `Merge into ${targetBranch || "base"} & remove`}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btnDanger"
          onClick={() => void handleRemove()}
          disabled={Boolean(busy) || loading || (isDirty && !forceRemove)}
          title={isDirty && !forceRemove ? "Check 'Force remove' to discard uncommitted changes" : undefined}
        >
          {busy === "remove" ? "Removing…" : "Remove worktree"}
        </button>
      </div>
    </Modal>
  );
}
