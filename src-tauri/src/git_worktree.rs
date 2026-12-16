use serde::Serialize;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use crate::ssh_fs::output_to_error;
// Remote worktrees and checkout management are excluded from 0.13 app builds.
// Retain the implementation for tests of the deferred operations.
#[cfg(test)]
use crate::ssh_fs::{
    extract_framed_payload, remote_frame_tokens, remote_script_error,
    run_ssh_mutation_script, run_ssh_read_only_script, validate_ssh_target, SshOpPriority,
    SSH_COMMAND_STDOUT_LIMIT,
};

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeEntry {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub is_main: bool,
    pub detached: bool,
    pub locked: bool,
    pub prunable: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitRepoInfo {
    pub is_repo: bool,
    pub repo_root: Option<String>,
    pub current_branch: Option<String>,
    pub default_branch: Option<String>,
    pub branches: Vec<String>,
    pub worktrees: Vec<GitWorktreeEntry>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreatedWorktree {
    pub repo_root: String,
    pub path: String,
    pub branch: String,
    pub base_branch: String,
    pub copied_paths: Vec<String>,
    pub warnings: Vec<String>,
}

#[cfg(test)]
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeStatus {
    pub branch: Option<String>,
    pub head_sha: Option<String>,
    pub dirty_count: usize,
    pub untracked_count: usize,
    pub is_dirty: bool,
    pub ahead: usize,
    pub behind: usize,
}

#[cfg(test)]
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeMergeResult {
    pub merged: bool,
    pub conflicts: bool,
    pub message: String,
}

// ---------------------------------------------------------------------------
// Validation & deterministic naming
// ---------------------------------------------------------------------------

pub(crate) fn validate_branch_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("branch name is required".to_string());
    }
    if name.len() > 160 {
        return Err("branch name is too long".to_string());
    }
    if name.starts_with('-')
        || name.starts_with('/')
        || name.ends_with('/')
        || name.ends_with('.')
        || name.ends_with(".lock")
        || name.contains("..")
        || name.contains("//")
        || name.contains("@{")
        || name == "@"
    {
        return Err(format!("invalid git branch name: {name}"));
    }
    if name.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
    }) {
        return Err(format!("invalid git branch name: {name}"));
    }
    Ok(name.to_string())
}

pub(crate) fn validate_git_ref(raw: &str) -> Result<String, String> {
    let r = raw.trim();
    if r.is_empty() {
        return Err("git ref is required".to_string());
    }
    if r == "HEAD" {
        return Ok("HEAD".to_string());
    }
    validate_branch_name(r)
}

pub(crate) fn validate_copy_relative_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty copy path".to_string());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Err(format!("copy path must be relative: {trimmed}"));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(format!("invalid copy path: {trimmed}"));
    }
    let path = Path::new(trimmed);
    let mut parts: Vec<&str> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(os) => {
                let s = os
                    .to_str()
                    .ok_or_else(|| format!("non-UTF-8 copy path: {trimmed}"))?;
                parts.push(s);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("copy path escapes repository root: {trimmed}"));
            }
        }
    }
    if parts.is_empty() || parts[0] == ".git" {
        return Err(format!("refusing to copy reserved path: {trimmed}"));
    }
    Ok(parts.join("/"))
}

fn slugify_segment(input: &str, max_len: usize) -> String {
    let mut out = String::with_capacity(input.len().min(max_len));
    let mut prev_dash = false;
    for ch in input.chars() {
        if out.len() >= max_len {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() {
        "worktree".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Deterministic 8-hex-char FNV-1a hash so two repos sharing the same folder
/// basename never collide under `~/.agents-ui/worktrees/`.
fn short_path_hash(path: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in path.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:08x}", (hash >> 32) ^ (hash & 0xffff_ffff))
}

fn repo_worktree_dir_name(repo_root: &str) -> String {
    let base = repo_root
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("repo");
    format!(
        "{}-{}",
        slugify_segment(base, 40),
        short_path_hash(repo_root)
    )
}

fn default_local_worktree_path(repo_root: &str, branch: &str) -> Result<PathBuf, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "cannot determine home directory".to_string())?;
    let repo_dir = repo_worktree_dir_name(repo_root);
    let branch_slug = slugify_segment(branch, 64);
    Ok(PathBuf::from(home)
        .join(".agents-ui")
        .join("worktrees")
        .join(repo_dir)
        .join(branch_slug))
}

// ---------------------------------------------------------------------------
// Git porcelain parsers (shared between local and SSH)
// ---------------------------------------------------------------------------

pub(crate) fn parse_worktree_porcelain(raw: &str, repo_root: &str) -> Vec<GitWorktreeEntry> {
    let mut entries = Vec::new();
    let norm_root = repo_root.trim_end_matches('/');

    let mut path: Option<String> = None;
    let mut head: Option<String> = None;
    let mut branch: Option<String> = None;
    let mut detached = false;
    let mut locked = false;
    let mut prunable = false;

    let flush = |entries: &mut Vec<GitWorktreeEntry>,
                 path: &mut Option<String>,
                 head: &mut Option<String>,
                 branch: &mut Option<String>,
                 detached: &mut bool,
                 locked: &mut bool,
                 prunable: &mut bool| {
        if let Some(p) = path.take() {
            let is_main = entries.is_empty() || p.trim_end_matches('/') == norm_root;
            entries.push(GitWorktreeEntry {
                path: p,
                head: head.take(),
                branch: branch.take(),
                is_main,
                detached: *detached,
                locked: *locked,
                prunable: *prunable,
            });
        }
        *head = None;
        *branch = None;
        *detached = false;
        *locked = false;
        *prunable = false;
    };

    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            flush(
                &mut entries,
                &mut path,
                &mut head,
                &mut branch,
                &mut detached,
                &mut locked,
                &mut prunable,
            );
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("worktree ") {
            flush(
                &mut entries,
                &mut path,
                &mut head,
                &mut branch,
                &mut detached,
                &mut locked,
                &mut prunable,
            );
            path = Some(rest.to_string());
        } else if let Some(rest) = trimmed.strip_prefix("HEAD ") {
            head = Some(rest.chars().take(12).collect());
        } else if let Some(rest) = trimmed.strip_prefix("branch ") {
            branch = Some(rest.strip_prefix("refs/heads/").unwrap_or(rest).to_string());
        } else if trimmed == "detached" {
            detached = true;
        } else if trimmed == "locked" || trimmed.starts_with("locked ") {
            locked = true;
        } else if trimmed == "prunable" || trimmed.starts_with("prunable ") {
            prunable = true;
        }
    }
    flush(
        &mut entries,
        &mut path,
        &mut head,
        &mut branch,
        &mut detached,
        &mut locked,
        &mut prunable,
    );
    entries
}

#[cfg(test)]
pub(crate) fn parse_status_porcelain(raw: &str) -> (usize, usize) {
    let mut dirty = 0usize;
    let mut untracked = 0usize;
    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.len() < 3 {
            continue;
        }
        if trimmed.starts_with("?? ") {
            untracked += 1;
        } else {
            dirty += 1;
        }
    }
    (dirty, untracked)
}

#[cfg(test)]
fn parse_ahead_behind(raw: &str) -> (usize, usize) {
    let mut parts = raw.split_whitespace();
    let behind = parts.next().and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
    let ahead = parts.next().and_then(|s| s.parse::<usize>().ok()).unwrap_or(0);
    (ahead, behind)
}

fn pick_default_branch(
    origin_head: Option<&str>,
    current: Option<&str>,
    branches: &[String],
) -> Option<String> {
    if let Some(oh) = origin_head.map(str::trim).filter(|s| !s.is_empty()) {
        let stripped = oh
            .strip_prefix("refs/remotes/origin/")
            .or_else(|| oh.strip_prefix("origin/"))
            .unwrap_or(oh);
        if !stripped.is_empty() {
            return Some(stripped.to_string());
        }
    }
    for cand in ["main", "master"] {
        if branches.iter().any(|b| b == cand) {
            return Some(cand.to_string());
        }
    }
    current
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "HEAD")
        .map(str::to_string)
        .or_else(|| branches.first().cloned())
}

// ---------------------------------------------------------------------------
// Local git helpers
// ---------------------------------------------------------------------------

fn run_local_git(cwd: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("failed to run git: {e}"))
}

fn copy_local_ignored_path(
    repo_root: &Path,
    worktree_path: &Path,
    rel: &str,
    use_reflink: bool,
) -> Result<bool, String> {
    let src = repo_root.join(rel);
    if !src.exists() {
        return Ok(false);
    }
    // Verify canonical source stays inside canonical repo_root.
    let canon_root = std::fs::canonicalize(repo_root)
        .map_err(|e| format!("canonicalize repo root failed: {e}"))?;
    let canon_src = std::fs::canonicalize(&src)
        .map_err(|e| format!("canonicalize source failed: {e}"))?;
    if !canon_src.starts_with(&canon_root) {
        return Err(format!("refusing to copy symlink escaping repository: {rel}"));
    }

    let dst = worktree_path.join(rel);
    if dst.exists() {
        return Ok(false);
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("create parent dir for {rel} failed: {e}"))?;
    }

    if src.is_file() {
        #[cfg(target_os = "macos")]
        if use_reflink {
            let status = Command::new("/bin/cp")
                .args(["-c", "--"])
                .arg(&src)
                .arg(&dst)
                .stdin(Stdio::null())
                .output();
            if status.is_ok_and(|o| o.status.success()) {
                return Ok(true);
            }
        }
        std::fs::copy(&src, &dst).map_err(|e| format!("copy {rel} failed: {e}"))?;
        return Ok(true);
    }

    if src.is_dir() {
        #[cfg(target_os = "macos")]
        {
            if use_reflink {
                let cow = Command::new("/bin/cp")
                    .args(["-c", "-R", "--"])
                    .arg(&src)
                    .arg(&dst)
                    .stdin(Stdio::null())
                    .output();
                if cow.is_ok_and(|o| o.status.success()) {
                    return Ok(true);
                }
            }
            let out = Command::new("/bin/cp")
                .args(["-R", "--"])
                .arg(&src)
                .arg(&dst)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("copy dir {rel} failed: {e}"))?;
            if !out.status.success() {
                return Err(output_to_error(&format!("copy dir {rel} failed"), &out));
            }
            return Ok(true);
        }
        #[cfg(target_os = "linux")]
        {
            let args: &[&str] = if use_reflink {
                &["--reflink=auto", "-R", "--"]
            } else {
                &["-R", "--"]
            };
            let out = Command::new("cp")
                .args(args)
                .arg(&src)
                .arg(&dst)
                .stdin(Stdio::null())
                .output()
                .map_err(|e| format!("copy dir {rel} failed: {e}"))?;
            if !out.status.success() {
                return Err(output_to_error(&format!("copy dir {rel} failed"), &out));
            }
            return Ok(true);
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = use_reflink;
            return Err(format!("directory copy unsupported on this platform for {rel}"));
        }
    }

    Ok(false)
}

fn exact_git_root(bytes: &[u8]) -> Result<String, String> {
    let path = std::str::from_utf8(bytes.strip_suffix(b"\n").unwrap_or(bytes))
        .map_err(|_| "Repository path is not valid UTF-8".to_string())?;
    if !Path::new(path).is_absolute() || path.contains(['\r', '\n']) {
        return Err("Cannot represent this repository path in Git worktree output".into());
    }
    Ok(path.to_string())
}

fn git_repo_info_local(root: &str) -> Result<GitRepoInfo, String> {
    let root_path = Path::new(root);
    if !root_path.exists() {
        return Ok(GitRepoInfo {
            is_repo: false,
            repo_root: None,
            current_branch: None,
            default_branch: None,
            branches: Vec::new(),
            worktrees: Vec::new(),
        });
    }

    let top = run_local_git(root_path, &["rev-parse", "--show-toplevel"])?;
    if !top.status.success() {
        return Ok(GitRepoInfo {
            is_repo: false,
            repo_root: None,
            current_branch: None,
            default_branch: None,
            branches: Vec::new(),
            worktrees: Vec::new(),
        });
    }
    let repo_root = exact_git_root(&top.stdout)?;
    let repo_path = Path::new(&repo_root);

    let current_branch = run_local_git(repo_path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());

    let origin_head = run_local_git(repo_path, &["symbolic-ref", "refs/remotes/origin/HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

    let branches_out = run_local_git(
        repo_path,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads/",
        ],
    )?;
    let branches: Vec<String> = if branches_out.status.success() {
        String::from_utf8_lossy(&branches_out.stdout)
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    } else {
        Vec::new()
    };

    let wt_out = run_local_git(repo_path, &["worktree", "list", "--porcelain"])?;
    let worktrees = if wt_out.status.success() {
        parse_worktree_porcelain(&String::from_utf8_lossy(&wt_out.stdout), &repo_root)
    } else {
        Vec::new()
    };

    let default_branch = pick_default_branch(
        origin_head.as_deref(),
        current_branch.as_deref(),
        &branches,
    );

    Ok(GitRepoInfo {
        is_repo: true,
        repo_root: Some(repo_root),
        current_branch,
        default_branch,
        branches,
        worktrees,
    })
}

fn matches_checkout(entry: &GitWorktreeEntry, path: &str, branch: &str) -> bool {
    !entry.is_main && !entry.prunable && entry.path == path
        && entry.branch.as_deref().or(entry.head.as_deref()) == Some(branch)
}

/// A saved path can disappear or be reused for a different checkout.
pub(crate) fn checked_local_directory(
    worktree: &crate::persist::PersistedWorktreeV1,
    requested_cwd: Option<&str>,
) -> Result<String, String> {
    let path = Path::new(&worktree.path);
    let unavailable = || format!("Worktree {} is unavailable or has changed branch", worktree.path);
    if !path.is_absolute() || !path.is_dir() || !path.join(".git").is_file() {
        return Err(unavailable());
    }
    let canonical = std::fs::canonicalize(path).map_err(|_| unavailable())?;
    let canonical = canonical.to_str().ok_or_else(unavailable)?;
    let listing = run_local_git(Path::new(&worktree.repo_root), &["worktree", "list", "--porcelain"])?;
    if !listing.status.success() {
        return Err(unavailable());
    }
    let output = std::str::from_utf8(&listing.stdout).map_err(|_| unavailable())?;
    if !parse_worktree_porcelain(output, &worktree.repo_root).iter()
        .any(|entry| matches_checkout(entry, canonical, &worktree.branch))
    {
        return Err(unavailable());
    }
    // "Open terminal here" may request a subdirectory. A persisted cwd
    // outside the checkout must never redirect an agent to a different tree.
    if let Some(cwd) = requested_cwd.filter(|cwd| *cwd != worktree.path) {
        let resolved = std::fs::canonicalize(cwd).map_err(|_| unavailable())?;
        if !resolved.is_dir() || !resolved.starts_with(canonical) {
            return Err("Working directory is outside this worktree".into());
        }
        return Ok(cwd.to_owned());
    }
    Ok(worktree.path.clone())
}

fn git_worktree_create_local(
    repo_root: &str,
    branch: &str,
    base_ref: Option<&str>,
    copy_ignored_paths: &[String],
    use_reflink: bool,
) -> Result<CreatedWorktree, String> {
    git_worktree_create_local_at(repo_root, branch, base_ref, None, copy_ignored_paths, use_reflink)
}

fn git_worktree_create_local_at(
    repo_root: &str,
    branch: &str,
    base_ref: Option<&str>,
    worktree_base_override: Option<&Path>,
    copy_ignored_paths: &[String],
    use_reflink: bool,
) -> Result<CreatedWorktree, String> {
    let branch = validate_branch_name(branch)?;
    let base_ref_clean = match base_ref {
        Some(r) if !r.trim().is_empty() => validate_git_ref(r)?,
        _ => "HEAD".to_string(),
    };
    let repo_path = Path::new(repo_root);
    if !repo_path.is_dir() {
        return Err("repository directory does not exist".to_string());
    }

    // Resolve actual toplevel (in case caller passed a subdir or linked worktree).
    let top = run_local_git(repo_path, &["rev-parse", "--show-toplevel"])?;
    if !top.status.success() {
        return Err(output_to_error("not a git repository", &top));
    }
    let resolved_root = exact_git_root(&top.stdout)?;
    let resolved_root_path = Path::new(&resolved_root);

    // Detect if branch is already checked out in another worktree.
    let wt_out = run_local_git(resolved_root_path, &["worktree", "list", "--porcelain"])?;
    if wt_out.status.success() {
        let existing = parse_worktree_porcelain(
            &String::from_utf8_lossy(&wt_out.stdout),
            &resolved_root,
        );
        if let Some(conflict) = existing
            .iter()
            .find(|w| !w.prunable && w.branch.as_deref() == Some(branch.as_str()))
        {
            return Err(format!(
                "Branch '{branch}' is already checked out at {}. Attach to that worktree or choose another branch name.",
                conflict.path
            ));
        }
    }

    let wt_path = match worktree_base_override {
        Some(base_dir) => base_dir
            .join(repo_worktree_dir_name(&resolved_root))
            .join(slugify_segment(&branch, 64)),
        None => default_local_worktree_path(&resolved_root, &branch)?,
    };
    if wt_path.exists() {
        return Err(format!(
            "Worktree path already exists: {}. Pick another branch name or remove the existing directory.",
            wt_path.display()
        ));
    }
    if let Some(parent) = wt_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create worktrees directory: {e}"))?;
    }
    let wt_path_str = wt_path
        .to_str()
        .ok_or_else(|| "worktree path is not valid UTF-8".to_string())?
        .to_string();

    let branch_exists = run_local_git(
        resolved_root_path,
        &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")],
    )
    .is_ok_and(|o| o.status.success());

    let add_out = if branch_exists {
        run_local_git(
            resolved_root_path,
            &["worktree", "add", "--", &wt_path_str, &branch],
        )?
    } else {
        run_local_git(
            resolved_root_path,
            &[
                "worktree",
                "add",
                "-b",
                &branch,
                "--",
                &wt_path_str,
                &base_ref_clean,
            ],
        )?
    };
    if !add_out.status.success() {
        return Err(output_to_error("git worktree add failed", &add_out));
    }

    let mut copied_paths = Vec::new();
    let mut warnings = Vec::new();
    for raw_rel in copy_ignored_paths {
        match validate_copy_relative_path(raw_rel) {
            Ok(rel) => match copy_local_ignored_path(resolved_root_path, &wt_path, &rel, use_reflink)
            {
                Ok(true) => copied_paths.push(rel),
                Ok(false) => {}
                Err(e) => warnings.push(e),
            },
            Err(e) => warnings.push(e),
        }
    }

    let base_branch = if base_ref_clean == "HEAD" {
        run_local_git(resolved_root_path, &["rev-parse", "--abbrev-ref", "HEAD"])
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty() && s != "HEAD")
            .unwrap_or_else(|| "HEAD".to_string())
    } else {
        base_ref_clean
    };

    Ok(CreatedWorktree {
        repo_root: resolved_root,
        path: wt_path_str,
        branch,
        base_branch,
        copied_paths,
        warnings,
    })
}

#[cfg(test)]
fn git_worktree_status_local(
    worktree_path: &str,
    base_branch: Option<&str>,
) -> Result<GitWorktreeStatus, String> {
    let wt = Path::new(worktree_path.trim());
    if !wt.is_dir() {
        return Err("worktree directory no longer exists".to_string());
    }
    let status_out = run_local_git(wt, &["status", "--porcelain=v1"])?;
    if !status_out.status.success() {
        return Err(output_to_error("git status failed", &status_out));
    }
    let (dirty_count, untracked_count) =
        parse_status_porcelain(&String::from_utf8_lossy(&status_out.stdout));

    let branch = run_local_git(wt, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty() && s != "HEAD");

    let head_sha = run_local_git(wt, &["rev-parse", "--short", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());

    let (ahead, behind) = if let Some(base) = base_branch
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "HEAD")
        .and_then(|s| validate_git_ref(s).ok())
    {
        run_local_git(wt, &["rev-list", "--left-right", "--count", &format!("{base}...HEAD")])
            .ok()
            .filter(|o| o.status.success())
            .map(|o| parse_ahead_behind(&String::from_utf8_lossy(&o.stdout)))
            .unwrap_or((0, 0))
    } else {
        (0, 0)
    };

    Ok(GitWorktreeStatus {
        branch,
        head_sha,
        dirty_count,
        untracked_count,
        is_dirty: dirty_count > 0 || untracked_count > 0,
        ahead,
        behind,
    })
}

#[cfg(test)]
fn git_worktree_remove_local(
    repo_root: &str,
    worktree_path: &str,
    force: bool,
    delete_branch: bool,
    branch: Option<&str>,
) -> Result<(), String> {
    let repo_path = Path::new(repo_root);
    let wt_path = Path::new(worktree_path.trim());
    if !repo_path.is_dir() {
        return Err("repository root does not exist".to_string());
    }
    if repo_path == wt_path
        || (std::fs::canonicalize(repo_path).ok() == std::fs::canonicalize(wt_path).ok()
            && std::fs::canonicalize(repo_path).is_ok())
    {
        return Err("refusing to remove the main repository working tree".to_string());
    }

    let wt_str = worktree_path.trim();
    if wt_path.exists() {
        let rm_out = if force {
            run_local_git(repo_path, &["worktree", "remove", "--force", "--", wt_str])?
        } else {
            run_local_git(repo_path, &["worktree", "remove", "--", wt_str])?
        };
        if !rm_out.status.success() {
            return Err(output_to_error("git worktree remove failed", &rm_out));
        }
    }
    let _ = run_local_git(repo_path, &["worktree", "prune"]);

    if delete_branch {
        if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
            let safe_branch = validate_branch_name(b)?;
            let flag = if force { "-D" } else { "-d" };
            let br_out = run_local_git(repo_path, &["branch", flag, "--", &safe_branch])?;
            if !br_out.status.success() {
                return Err(output_to_error(
                    &format!("worktree removed, but deleting branch '{safe_branch}' failed"),
                    &br_out,
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
fn git_worktree_merge_local(
    repo_root: &str,
    branch: &str,
    target_branch: &str,
) -> Result<GitWorktreeMergeResult, String> {
    let branch = validate_branch_name(branch)?;
    let target_branch = validate_branch_name(target_branch)?;
    if branch == target_branch {
        return Err("source and target branches are identical".to_string());
    }
    let repo_path = Path::new(repo_root);
    if !repo_path.is_dir() {
        return Err("repository root does not exist".to_string());
    }

    // Ensure main repo working tree is clean before switching/merging.
    let status_out = run_local_git(repo_path, &["status", "--porcelain=v1"])?;
    if !status_out.status.success() {
        return Err(output_to_error("git status failed", &status_out));
    }
    if !String::from_utf8_lossy(&status_out.stdout).trim().is_empty() {
        return Err(
            "Main repository has uncommitted changes. Commit or stash them before merging."
                .to_string(),
        );
    }

    let current = run_local_git(repo_path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    if current != target_branch {
        // target_branch is validated by validate_branch_name (never starts with '-').
        // Trailing '--' tells git to treat target_branch as a branch/tree-ish, not a pathspec.
        let co = run_local_git(repo_path, &["checkout", &target_branch, "--"])?;
        if !co.status.success() {
            return Err(output_to_error(
                &format!("failed to checkout target branch '{target_branch}'"),
                &co,
            ));
        }
    }

    let merge = run_local_git(repo_path, &["merge", "--no-edit", &branch])?;
    if merge.status.success() {
        let msg = String::from_utf8_lossy(&merge.stdout).trim().to_string();
        return Ok(GitWorktreeMergeResult {
            merged: true,
            conflicts: false,
            message: if msg.is_empty() {
                format!("Merged '{branch}' into '{target_branch}'.")
            } else {
                msg
            },
        });
    }

    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&merge.stdout),
        String::from_utf8_lossy(&merge.stderr)
    );
    let _ = run_local_git(repo_path, &["merge", "--abort"]);
    Ok(GitWorktreeMergeResult {
        merged: false,
        conflicts: combined.to_ascii_lowercase().contains("conflict"),
        message: format!(
            "Merge aborted due to conflicts or error: {}",
            combined.trim()
        ),
    })
}

// ---------------------------------------------------------------------------
// Remote SSH git helpers (reuses multiplexed ControlMaster from ssh_fs.rs)
// ---------------------------------------------------------------------------

#[cfg(test)]
fn git_repo_info_ssh(target: &str, root: &str) -> Result<GitRepoInfo, String> {
    let target = validate_ssh_target(target)?;
    let (magic, trailer) = remote_frame_tokens("GITINFO")?;
    let script = r#"set -e
root="$1"
magic="$2"
trailer="$3"
case "$root" in
  "~") root="$HOME" ;;
  "~/"*) root="$HOME/${root#~/}" ;;
esac
printf '%s\000' "$magic"
if ! command -v git >/dev/null 2>&1 || [ ! -d "$root" ]; then
  printf 'NOT_REPO\n'
  printf '\000%s\000' "$trailer"
  exit 0
fi
top="$(git -C "$root" rev-parse --show-toplevel 2>/dev/null || true)"
if [ -z "$top" ]; then
  printf 'NOT_REPO\n'
  printf '\000%s\000' "$trailer"
  exit 0
fi
cur="$(git -C "$top" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
orig="$(git -C "$top" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null || true)"
printf 'REPO_ROOT=%s\n' "$top"
printf 'CURRENT=%s\n' "$cur"
printf 'ORIGIN_HEAD=%s\n' "$orig"
printf '%s\n' '---BRANCHES---'
git -C "$top" for-each-ref --sort=-committerdate --format='%(refname:short)' refs/heads/ 2>/dev/null || true
printf '%s\n' '---WORKTREES---'
git -C "$top" worktree list --porcelain 2>/dev/null || true
printf '\000%s\000' "$trailer"
"#;
    let output = run_ssh_read_only_script(
        target,
        script,
        &[root.trim().to_string(), magic.clone(), trailer.clone()],
        None,
        SSH_COMMAND_STDOUT_LIMIT,
        SshOpPriority::Foreground,
        "ssh git repo info",
    )?;
    if !output.status.success() {
        return Err(remote_script_error("ssh git repo info failed", &output));
    }
    let payload = extract_framed_payload(&output.stdout, &magic, &trailer, "ssh git repo info")?;
    let text = String::from_utf8_lossy(payload);
    if text.trim() == "NOT_REPO" {
        return Ok(GitRepoInfo {
            is_repo: false,
            repo_root: None,
            current_branch: None,
            default_branch: None,
            branches: Vec::new(),
            worktrees: Vec::new(),
        });
    }

    let mut repo_root: Option<String> = None;
    let mut current_branch: Option<String> = None;
    let mut origin_head: Option<String> = None;
    let mut branches = Vec::new();
    let mut wt_lines = Vec::new();
    let mut section = 0u8;

    for line in text.lines() {
        if line == "---BRANCHES---" {
            section = 1;
            continue;
        }
        if line == "---WORKTREES---" {
            section = 2;
            continue;
        }
        match section {
            0 => {
                if let Some(v) = line.strip_prefix("REPO_ROOT=") {
                    if !v.is_empty() {
                        repo_root = Some(v.to_string());
                    }
                } else if let Some(v) = line.strip_prefix("CURRENT=") {
                    if !v.is_empty() {
                        current_branch = Some(v.to_string());
                    }
                } else if let Some(v) = line.strip_prefix("ORIGIN_HEAD=") {
                    if !v.is_empty() {
                        origin_head = Some(v.to_string());
                    }
                }
            }
            1 => {
                let b = line.trim();
                if !b.is_empty() {
                    branches.push(b.to_string());
                }
            }
            _ => wt_lines.push(line),
        }
    }

    let Some(root_str) = repo_root else {
        return Ok(GitRepoInfo {
            is_repo: false,
            repo_root: None,
            current_branch: None,
            default_branch: None,
            branches: Vec::new(),
            worktrees: Vec::new(),
        });
    };
    let worktrees = parse_worktree_porcelain(&wt_lines.join("\n"), &root_str);
    let default_branch = pick_default_branch(
        origin_head.as_deref(),
        current_branch.as_deref(),
        &branches,
    );

    Ok(GitRepoInfo {
        is_repo: true,
        repo_root: Some(root_str),
        current_branch,
        default_branch,
        branches,
        worktrees,
    })
}

#[cfg(test)]
fn git_worktree_create_ssh(
    target: &str,
    repo_root: &str,
    branch: &str,
    base_ref: Option<&str>,
    copy_ignored_paths: &[String],
    use_reflink: bool,
) -> Result<CreatedWorktree, String> {
    let target = validate_ssh_target(target)?;
    let branch = validate_branch_name(branch)?;
    let base_ref_clean = match base_ref {
        Some(r) if !r.trim().is_empty() => validate_git_ref(r)?,
        _ => "HEAD".to_string(),
    };
    let mut validated_copies = Vec::new();
    let mut warnings = Vec::new();
    for raw_rel in copy_ignored_paths {
        match validate_copy_relative_path(raw_rel) {
            Ok(rel) => validated_copies.push(rel),
            Err(e) => warnings.push(e),
        }
    }

    let (magic, trailer) = remote_frame_tokens("GITWTADD")?;
    let branch_slug = slugify_segment(&branch, 64);
    let repo_dir_name = repo_worktree_dir_name(repo_root.trim());

    let script = r#"set -e
root="$1"
branch="$2"
base_ref="$3"
repo_dir="$4"
branch_slug="$5"
use_reflink="$6"
magic="$7"
trailer="$8"
shift 8

case "$root" in
  "~") root="$HOME" ;;
  "~/"*) root="$HOME/${root#~/}" ;;
esac

top="$(git -C "$root" rev-parse --show-toplevel)"
git -C "$top" worktree prune 2>/dev/null || true

wt_base="$HOME/.agents-ui/worktrees/$repo_dir"
mkdir -p "$wt_base"
wt_path="$wt_base/$branch_slug"
if [ -e "$wt_path" ]; then
  echo "Worktree path already exists: $wt_path" >&2
  exit 1
fi

if git -C "$top" show-ref --verify --quiet "refs/heads/$branch"; then
  git -C "$top" worktree add -- "$wt_path" "$branch" >/dev/null
else
  git -C "$top" worktree add -b "$branch" -- "$wt_path" "$base_ref" >/dev/null
fi

resolved_base="$base_ref"
if [ "$resolved_base" = "HEAD" ]; then
  cur="$(git -C "$top" rev-parse --abbrev-ref HEAD 2>/dev/null || echo HEAD)"
  [ -n "$cur" ] && resolved_base="$cur"
fi

copied=""
for rel in "$@"; do
  src="$top/$rel"
  dst="$wt_path/$rel"
  if [ -e "$src" ] && [ ! -L "$src" ] && [ ! -e "$dst" ]; then
    dst_parent="$(dirname "$dst")"
    mkdir -p "$dst_parent"
    if [ "$use_reflink" = "1" ] && cp --reflink=auto -R -- "$src" "$dst" 2>/dev/null; then
      copied="${copied}${rel}
"
    elif [ "$use_reflink" = "1" ] && cp -c -R -- "$src" "$dst" 2>/dev/null; then
      copied="${copied}${rel}
"
    elif cp -R -- "$src" "$dst" 2>/dev/null; then
      copied="${copied}${rel}
"
    fi
  fi
done

printf '%s\000' "$magic"
printf 'REPO_ROOT=%s\n' "$top"
printf 'WT_PATH=%s\n' "$wt_path"
printf 'BASE_BRANCH=%s\n' "$resolved_base"
printf '%s\n' '---COPIED---'
printf '%s' "$copied"
printf '\000%s\000' "$trailer"
"#;

    let mut args = vec![
        repo_root.trim().to_string(),
        branch.clone(),
        base_ref_clean.clone(),
        repo_dir_name,
        branch_slug,
        if use_reflink { "1".to_string() } else { "0".to_string() },
        magic.clone(),
        trailer.clone(),
    ];
    args.extend(validated_copies);

    let output = run_ssh_mutation_script(target, script, &args, "ssh git worktree create")?;
    if !output.status.success() {
        return Err(remote_script_error("ssh git worktree create failed", &output));
    }
    let payload =
        extract_framed_payload(&output.stdout, &magic, &trailer, "ssh git worktree create")?;
    let text = String::from_utf8_lossy(payload);

    let mut resolved_root = repo_root.trim().to_string();
    let mut wt_path = String::new();
    let mut base_branch = base_ref_clean;
    let mut copied_paths = Vec::new();
    let mut in_copied = false;
    for line in text.lines() {
        if line == "---COPIED---" {
            in_copied = true;
            continue;
        }
        if in_copied {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                copied_paths.push(trimmed.to_string());
            }
        } else if let Some(v) = line.strip_prefix("REPO_ROOT=") {
            resolved_root = v.to_string();
        } else if let Some(v) = line.strip_prefix("WT_PATH=") {
            wt_path = v.to_string();
        } else if let Some(v) = line.strip_prefix("BASE_BRANCH=") {
            base_branch = v.to_string();
        }
    }
    if wt_path.is_empty() {
        return Err("remote worktree creation returned no path".to_string());
    }

    Ok(CreatedWorktree {
        repo_root: resolved_root,
        path: wt_path,
        branch,
        base_branch,
        copied_paths,
        warnings,
    })
}

#[cfg(test)]
fn git_worktree_status_ssh(
    target: &str,
    worktree_path: &str,
    base_branch: Option<&str>,
) -> Result<GitWorktreeStatus, String> {
    let target = validate_ssh_target(target)?;
    let safe_base = base_branch
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "HEAD")
        .and_then(|s| validate_git_ref(s).ok())
        .unwrap_or_default();
    let (magic, trailer) = remote_frame_tokens("GITWTSTAT")?;
    let script = r#"set -e
wt="$1"
base="$2"
magic="$3"
trailer="$4"
[ -d "$wt" ] || { echo "worktree directory no longer exists" >&2; exit 1; }
br="$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
sha="$(git -C "$wt" rev-parse --short HEAD 2>/dev/null || true)"
ab="0 0"
if [ -n "$base" ]; then
  ab="$(git -C "$wt" rev-list --left-right --count "${base}...HEAD" 2>/dev/null || echo '0 0')"
fi
printf '%s\000' "$magic"
printf 'BRANCH=%s\n' "$br"
printf 'SHA=%s\n' "$sha"
printf 'AB=%s\n' "$ab"
printf '%s\n' '---STATUS---'
git -C "$wt" status --porcelain=v1
printf '\000%s\000' "$trailer"
"#;
    let output = run_ssh_read_only_script(
        target,
        script,
        &[
            worktree_path.trim().to_string(),
            safe_base,
            magic.clone(),
            trailer.clone(),
        ],
        None,
        SSH_COMMAND_STDOUT_LIMIT,
        SshOpPriority::Foreground,
        "ssh git worktree status",
    )?;
    if !output.status.success() {
        return Err(remote_script_error("ssh git worktree status failed", &output));
    }
    let payload =
        extract_framed_payload(&output.stdout, &magic, &trailer, "ssh git worktree status")?;
    let text = String::from_utf8_lossy(payload);

    let mut branch = None;
    let mut head_sha = None;
    let mut ahead = 0usize;
    let mut behind = 0usize;
    let mut status_lines = Vec::new();
    let mut in_status = false;

    for line in text.lines() {
        if line == "---STATUS---" {
            in_status = true;
            continue;
        }
        if in_status {
            status_lines.push(line);
        } else if let Some(v) = line.strip_prefix("BRANCH=") {
            if !v.is_empty() && v != "HEAD" {
                branch = Some(v.to_string());
            }
        } else if let Some(v) = line.strip_prefix("SHA=") {
            if !v.is_empty() {
                head_sha = Some(v.to_string());
            }
        } else if let Some(v) = line.strip_prefix("AB=") {
            let (a, b) = parse_ahead_behind(v);
            ahead = a;
            behind = b;
        }
    }

    let (dirty_count, untracked_count) = parse_status_porcelain(&status_lines.join("\n"));
    Ok(GitWorktreeStatus {
        branch,
        head_sha,
        dirty_count,
        untracked_count,
        is_dirty: dirty_count > 0 || untracked_count > 0,
        ahead,
        behind,
    })
}

#[cfg(test)]
fn git_worktree_remove_ssh(
    target: &str,
    repo_root: &str,
    worktree_path: &str,
    force: bool,
    delete_branch: bool,
    branch: Option<&str>,
) -> Result<(), String> {
    let target = validate_ssh_target(target)?;
    let safe_branch = if delete_branch {
        match branch.map(str::trim).filter(|s| !s.is_empty()) {
            Some(b) => validate_branch_name(b)?,
            None => String::new(),
        }
    } else {
        String::new()
    };
    let script = r#"set -e
repo="$1"
wt="$2"
force="$3"
branch="$4"
repo_real="$(cd -P -- "$repo" 2>/dev/null && pwd -P)"
wt_real="$(cd -P -- "$wt" 2>/dev/null && pwd -P || echo "$wt")"
if [ "$repo_real" = "$wt_real" ]; then
  echo "refusing to remove the main repository working tree" >&2
  exit 1
fi
if [ -e "$wt" ]; then
  if [ "$force" = "1" ]; then
    git -C "$repo" worktree remove --force -- "$wt"
  else
    git -C "$repo" worktree remove -- "$wt"
  fi
fi
git -C "$repo" worktree prune 2>/dev/null || true
if [ -n "$branch" ]; then
  if [ "$force" = "1" ]; then
    git -C "$repo" branch -D -- "$branch"
  else
    git -C "$repo" branch -d -- "$branch"
  fi
fi
"#;
    let output = run_ssh_mutation_script(
        target,
        script,
        &[
            repo_root.trim().to_string(),
            worktree_path.trim().to_string(),
            if force { "1".to_string() } else { "0".to_string() },
            safe_branch,
        ],
        "ssh git worktree remove",
    )?;
    if !output.status.success() {
        return Err(remote_script_error("ssh git worktree remove failed", &output));
    }
    Ok(())
}

#[cfg(test)]
fn git_worktree_merge_ssh(
    target: &str,
    repo_root: &str,
    branch: &str,
    target_branch: &str,
) -> Result<GitWorktreeMergeResult, String> {
    let target = validate_ssh_target(target)?;
    let branch = validate_branch_name(branch)?;
    let target_branch = validate_branch_name(target_branch)?;
    if branch == target_branch {
        return Err("source and target branches are identical".to_string());
    }
    let (magic, trailer) = remote_frame_tokens("GITWTMERGE")?;
    let script = r#"set -e
repo="$1"
branch="$2"
target_branch="$3"
magic="$4"
trailer="$5"
if [ -n "$(git -C "$repo" status --porcelain=v1)" ]; then
  echo "Main repository has uncommitted changes. Commit or stash them before merging." >&2
  exit 1
fi
cur="$(git -C "$repo" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
if [ "$cur" != "$target_branch" ]; then
  git -C "$repo" checkout "$target_branch" -- >/dev/null
fi
set +e
out="$(git -C "$repo" merge --no-edit "$branch" 2>&1)"
rc=$?
set -e
printf '%s\000' "$magic"
if [ "$rc" -eq 0 ]; then
  printf 'OK\n%s' "$out"
else
  git -C "$repo" merge --abort 2>/dev/null || true
  printf 'ERR\n%s' "$out"
fi
printf '\000%s\000' "$trailer"
"#;
    let output = run_ssh_mutation_script(
        target,
        script,
        &[
            repo_root.trim().to_string(),
            branch.clone(),
            target_branch.clone(),
            magic.clone(),
            trailer.clone(),
        ],
        "ssh git worktree merge",
    )?;
    if !output.status.success() {
        return Err(remote_script_error("ssh git worktree merge failed", &output));
    }
    let payload =
        extract_framed_payload(&output.stdout, &magic, &trailer, "ssh git worktree merge")?;
    let text = String::from_utf8_lossy(payload);
    let mut lines = text.lines();
    let status = lines.next().unwrap_or("ERR");
    let rest: String = lines.collect::<Vec<_>>().join("\n");
    if status == "OK" {
        Ok(GitWorktreeMergeResult {
            merged: true,
            conflicts: false,
            message: if rest.trim().is_empty() {
                format!("Merged '{branch}' into '{target_branch}'.")
            } else {
                rest.trim().to_string()
            },
        })
    } else {
        Ok(GitWorktreeMergeResult {
            merged: false,
            conflicts: rest.to_ascii_lowercase().contains("conflict"),
            message: format!("Merge aborted due to conflicts or error: {}", rest.trim()),
        })
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn git_worktree_repo_info(
    target: Option<String>,
    root: String,
) -> Result<GitRepoInfo, String> {
    if target.is_some() {
        return Err("Worktrees are available for local projects only".into());
    }
    tauri::async_runtime::spawn_blocking(move || git_repo_info_local(&root))
        .await
        .map_err(|e| format!("git_worktree_repo_info task failed: {e}"))?
}

#[tauri::command]
pub async fn git_worktree_create(
    target: Option<String>,
    repo_root: String,
    branch: String,
    base_ref: Option<String>,
    copy_ignored_paths: Option<Vec<String>>,
) -> Result<CreatedWorktree, String> {
    if target.is_some() || copy_ignored_paths.is_some_and(|paths| !paths.is_empty()) {
        return Err("Only local worktrees without ignored-file copying are supported".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        git_worktree_create_local(&repo_root, &branch, base_ref.as_deref(), &[], false)
    })
    .await
    .map_err(|e| format!("git_worktree_create task failed: {e}"))?
}

#[cfg(test)]
#[tauri::command]
pub async fn git_worktree_status(
    target: Option<String>,
    worktree_path: String,
    base_branch: Option<String>,
) -> Result<GitWorktreeStatus, String> {
    tauri::async_runtime::spawn_blocking(move || match target.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() => {
            git_worktree_status_ssh(t, &worktree_path, base_branch.as_deref())
        }
        _ => git_worktree_status_local(&worktree_path, base_branch.as_deref()),
    })
    .await
    .map_err(|e| format!("git_worktree_status task failed: {e}"))?
}

#[cfg(test)]
#[tauri::command]
pub async fn git_worktree_remove(
    target: Option<String>,
    repo_root: String,
    worktree_path: String,
    force: Option<bool>,
    delete_branch: Option<bool>,
    branch: Option<String>,
) -> Result<(), String> {
    let force = force.unwrap_or(false);
    let delete_branch = delete_branch.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || match target.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() => git_worktree_remove_ssh(
            t,
            &repo_root,
            &worktree_path,
            force,
            delete_branch,
            branch.as_deref(),
        ),
        _ => git_worktree_remove_local(
            &repo_root,
            &worktree_path,
            force,
            delete_branch,
            branch.as_deref(),
        ),
    })
    .await
    .map_err(|e| format!("git_worktree_remove task failed: {e}"))?
}

#[cfg(test)]
#[tauri::command]
pub async fn git_worktree_merge(
    target: Option<String>,
    repo_root: String,
    branch: String,
    target_branch: String,
) -> Result<GitWorktreeMergeResult, String> {
    tauri::async_runtime::spawn_blocking(move || match target.as_deref().map(str::trim) {
        Some(t) if !t.is_empty() => {
            git_worktree_merge_ssh(t, &repo_root, &branch, &target_branch)
        }
        _ => git_worktree_merge_local(&repo_root, &branch, &target_branch),
    })
    .await
    .map_err(|e| format!("git_worktree_merge task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_validation_blocks_options_and_traversal() {
        assert!(validate_branch_name("feat/worktrees-1").is_ok());
        assert!(validate_branch_name("main").is_ok());
        assert!(validate_branch_name("-evil").is_err());
        assert!(validate_branch_name("a..b").is_err());
        assert!(validate_branch_name("a b").is_err());
        assert!(validate_branch_name("a;rm -rf /").is_err());
        assert!(validate_branch_name("foo.lock").is_err());
    }

    #[test]
    fn copy_path_validation_blocks_escape_and_git_dir() {
        assert_eq!(validate_copy_relative_path(".env.local").unwrap(), ".env.local");
        assert_eq!(validate_copy_relative_path("apps/web/.env").unwrap(), "apps/web/.env");
        assert!(validate_copy_relative_path("/etc/passwd").is_err());
        assert!(validate_copy_relative_path("../secret").is_err());
        assert!(validate_copy_relative_path(".git/config").is_err());
    }

    #[test]
    fn parse_worktree_porcelain_handles_main_linked_and_detached() {
        let sample = "\
worktree /repo
HEAD 1111111111111111
branch refs/heads/main

worktree /wt/feat
HEAD 2222222222222222
branch refs/heads/feat/test
locked

worktree /wt/det
HEAD 3333333333333333
detached
prunable gitdir file points to non-existent location
";
        let list = parse_worktree_porcelain(sample, "/repo");
        assert_eq!(list.len(), 3);
        assert!(list[0].is_main);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert!(!list[1].is_main);
        assert!(list[1].locked);
        assert_eq!(list[1].branch.as_deref(), Some("feat/test"));
        assert!(list[2].detached);
        assert!(list[2].prunable);
    }

    #[tokio::test]
    async fn release_rejects_remote_or_copy_requests_before_git() {
        let remote = Some("example".to_string());
        assert!(git_worktree_repo_info(remote.clone(), "/".into()).await.is_err());
        for (target, paths) in [(remote, None), (None, Some(vec!["private.txt".to_string()]))] {
            let error = git_worktree_create(target, "/".into(), "test".into(), None, paths)
                .await.unwrap_err();
            assert!(error.contains("Only local worktrees"));
        }
    }

    #[test]
    fn checkout_requires_the_registered_path_and_branch() {
        assert_eq!(exact_git_root(b"/path with spaces \n").unwrap(), "/path with spaces ");
        assert!(exact_git_root(b"/invalid\xff\n").is_err());
        let entries = parse_worktree_porcelain(
            "worktree /main\nbranch refs/heads/main\n\nworktree /linked tree\nbranch refs/heads/job\n\n",
            "/main",
        );
        assert!(!matches_checkout(&entries[0], "/main", "main"));
        assert!(matches_checkout(&entries[1], "/linked tree", "job"));
        assert!(!matches_checkout(&entries[1], "/linked tree", "other"));
        assert!(!matches_checkout(&entries[1], "/other", "job"));
        let mut stale = entries[1].clone();
        stale.prunable = true;
        assert!(!matches_checkout(&stale, "/linked tree", "job"));
    }

    #[test]
    fn parse_status_porcelain_separates_dirty_and_untracked() {
        let sample = " M src/main.rs\nA  src/new.rs\n?? temp.txt\n?? other.log\n";
        assert_eq!(parse_status_porcelain(sample), (2, 2));
        assert_eq!(parse_status_porcelain(""), (0, 0));
    }

    #[test]
    fn local_worktree_end_to_end_create_status_merge_and_remove() {
        let base = std::env::temp_dir().join(format!(
            "agents-ui-wt-e2e-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("demo  repo");
        std::fs::create_dir_all(&repo).unwrap();

        let git = |cwd: &Path, args: &[&str]| {
            let out = Command::new("git")
                .arg("-C")
                .arg(cwd)
                .args(args)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };

        git(&repo, &["init", "-b", "main"]);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        std::fs::write(repo.join(".gitignore"), "private-note.txt\n").unwrap();
        std::fs::write(repo.join("private-note.txt"), "disposable test note\n").unwrap();
        git(&repo, &["add", "README.md", ".gitignore"]);
        git(&repo, &["commit", "-m", "initial"]);

        let repo_str = repo.to_string_lossy().to_string();
        let info = git_repo_info_local(&repo_str).unwrap();
        assert!(info.is_repo);
        assert_eq!(info.current_branch.as_deref(), Some("main"));
        assert_eq!(info.worktrees.len(), 1);

        let wt_base = base.join("worktrees");
        let branch_name = format!("feat/wt-test-{}", std::process::id());
        let created = git_worktree_create_local_at(
            &repo_str,
            &branch_name,
            Some("main"),
            Some(&wt_base),
            &["private-note.txt".to_string()],
            true,
        )
        .unwrap();
        assert_eq!(created.branch, branch_name);
        assert_eq!(created.copied_paths, vec!["private-note.txt".to_string()]);
        assert!(Path::new(&created.path).join("private-note.txt").is_file());

        let mut saved = crate::persist::PersistedWorktreeV1 {
            repo_root: created.repo_root.clone(),
            path: created.path.clone(),
            branch: created.branch.clone(),
            base_branch: Some("main".into()),
        };
        assert_eq!(checked_local_directory(&saved, None).unwrap(), created.path);
        assert!(checked_local_directory(&saved, Some(&repo_str)).is_err());
        let subdir = Path::new(&created.path).join("sub directory");
        std::fs::create_dir(&subdir).unwrap();
        assert_eq!(checked_local_directory(&saved, subdir.to_str()).unwrap(), subdir.to_str().unwrap());
        let linked_file = Path::new(&created.path).join("README.md");
        std::fs::write(&linked_file, "linked only").unwrap();
        assert_eq!(std::fs::read_to_string(repo.join("README.md")).unwrap(), "hello\n");
        std::fs::write(&linked_file, "hello\n").unwrap();
        saved.branch = "different".into();
        assert!(checked_local_directory(&saved, None).is_err());
        saved.branch = created.branch.clone();

        // Creating the same branch again while checked out must fail cleanly.
        assert!(git_worktree_create_local_at(
            &repo_str,
            &branch_name,
            Some("main"),
            Some(&wt_base),
            &[],
            true,
        )
        .is_err());

        // Dirty status check.
        std::fs::write(Path::new(&created.path).join("feature.txt"), "new feature\n").unwrap();
        let st = git_worktree_status_local(&created.path, Some("main")).unwrap();
        assert!(st.is_dirty);
        assert_eq!(st.untracked_count, 1);

        // Commit inside worktree and verify ahead=1, clean.
        git(Path::new(&created.path), &["add", "feature.txt"]);
        git(Path::new(&created.path), &["commit", "-m", "add feature"]);
        let st2 = git_worktree_status_local(&created.path, Some("main")).unwrap();
        assert!(!st2.is_dirty);
        assert_eq!(st2.ahead, 1);

        // Switch main repo to a different branch first so merge MUST exercise
        // `git checkout <target_branch> --` cleanly before merging into `main`.
        git(&repo, &["checkout", "-b", "other-branch"]);
        let merged = git_worktree_merge_local(&created.repo_root, &branch_name, "main").unwrap();
        assert!(merged.merged);
        assert!(repo.join("feature.txt").is_file());

        // Remove worktree & delete branch.
        git_worktree_remove_local(
            &created.repo_root,
            &created.path,
            false,
            true,
            Some(&branch_name),
        )
        .unwrap();
        assert!(!Path::new(&created.path).exists());
        assert!(checked_local_directory(&saved, None).is_err());

        // Calling remove again after directory is already gone should prune cleanly instead of failing.
        git_worktree_remove_local(&created.repo_root, &created.path, false, false, None).unwrap();
        if let Some(parent) = Path::new(&created.path).parent() {
            let _ = std::fs::remove_dir(parent);
        }

        let _ = std::fs::remove_dir_all(&base);
    }
}
