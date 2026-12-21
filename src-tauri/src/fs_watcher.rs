use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

use crate::files::path_to_utf8;

const FS_WATCHER_CHANNEL_CAPACITY: usize = 1024;
const FS_WATCHER_DEBOUNCE_QUIET: Duration = Duration::from_millis(75);
const FS_WATCHER_MAX_DEBOUNCE_WAIT: Duration = Duration::from_millis(300);
const FS_WATCHER_MAX_PATHS_PER_FLUSH: usize = 64;
const MAX_FS_WATCH_DIRS: usize = 512;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct FsChangeEvent {
    path: String,
    watcher_id: String,
}

struct WatcherSession {
    root: PathBuf,
    watcher: RecommendedWatcher,
    watched_paths: HashSet<PathBuf>,
    /// Kept alive so the debounce thread stays running;
    /// dropping it disconnects the channel and the thread exits.
    _tx: mpsc::SyncSender<PathBuf>,
}

// Looking up a watcher cannot wait behind filesystem calls, a slow
// canonicalization on a mount, or destruction of an unrelated watcher.
type Watchers = Arc<Mutex<HashMap<String, Arc<Mutex<WatcherSession>>>>>;

pub struct FsWatcherState {
    inner: Watchers,
}

impl Default for FsWatcherState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

#[tauri::command]
pub async fn start_fs_watcher(
    app: AppHandle,
    state: State<'_, FsWatcherState>,
    watcher_id: String,
    root: String,
) -> Result<(), String> {
    let inner = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        start_fs_watcher_sync(app, inner, watcher_id, root)
    })
    .await
    .map_err(|e| format!("start_fs_watcher task failed: {e}"))?
}

fn affected_directories_for_event_path(path: &std::path::Path, root: &std::path::Path) -> Vec<PathBuf> {
    let mut dirs = Vec::with_capacity(2);
    // Always notify the parent directory when the event path is inside root.
    // Crucially, creating/renaming/deleting a subdirectory reports `path` as a
    // directory (`path.is_dir() == true`), and its *parent* is the expanded
    // directory in the tree that must refresh to show the new folder.
    if path != root {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                dirs.push(parent.to_path_buf());
            }
        }
    }
    if path == root || path.is_dir() {
        if !dirs.iter().any(|existing| existing == path) {
            dirs.push(path.to_path_buf());
        }
    } else if dirs.is_empty() {
        dirs.push(path.to_path_buf());
    }
    dirs
}

fn start_fs_watcher_sync(
    app: AppHandle,
    inner: Watchers,
    watcher_id: String,
    root: String,
) -> Result<(), String> {
    let (tx, rx) = mpsc::sync_channel::<PathBuf>(FS_WATCHER_CHANNEL_CAPACITY);
    let tx_for_watcher = tx.clone();
    let overflowed = Arc::new(AtomicBool::new(false));
    let overflowed_for_watcher = overflowed.clone();
    let root_path = PathBuf::from(&root);
    let root_for_callback = root_path.clone();
    let root_for_thread = root_path.clone();

    let watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if let Ok(event) = res {
            for path in &event.paths {
                for dir in affected_directories_for_event_path(path, &root_for_callback) {
                    if tx_for_watcher.try_send(dir).is_err() {
                        overflowed_for_watcher.store(true, Ordering::Release);
                    }
                }
            }
        }
    })
    .map_err(|e| format!("Failed to create watcher: {e}"))?;

    // Spawn dedicated named debounce thread with zero idle wakeups (blocks on
    // recv when idle) and a bounded max-wait deadline so continuous writes
    // never starve flushes.
    let watcher_id_for_thread = watcher_id.clone();
    std::thread::Builder::new()
        .name("fs-watcher-debounce".to_string())
        .spawn(move || {
        let mut pending: HashSet<PathBuf> = HashSet::new();

        let emit_path = |dir: &PathBuf, app: &AppHandle, wid: &str| {
            // The frontend cannot address a Unix path that is not valid
            // UTF-8. Silently substituting U+FFFD would emit a different,
            // potentially actionable path. Notify the nearest representable
            // parent instead, whose strict refresh will surface the child as
            // an explicit unsupported-name error.
            let path_str = match path_to_utf8(dir) {
                Ok(path) => path,
                Err(_) => {
                    let Some(parent) = dir.parent().and_then(|parent| path_to_utf8(parent).ok())
                    else {
                        return;
                    };
                    parent
                }
            };
            let _ = app.emit(
                "fs-changed",
                FsChangeEvent {
                    path: path_str,
                    watcher_id: wid.to_string(),
                },
            );
        };

        let flush = |set: &mut HashSet<PathBuf>,
                     did_overflow: bool,
                     root_dir: &PathBuf,
                     app: &AppHandle,
                     wid: &str| {
            if did_overflow || set.len() > FS_WATCHER_MAX_PATHS_PER_FLUSH {
                set.clear();
                emit_path(root_dir, app, wid);
                return;
            }
            for dir in set.drain() {
                emit_path(&dir, app, wid);
            }
        };

        let mut first_pending_at: Option<Instant> = None;
        loop {
            if pending.is_empty() && !overflowed.load(Ordering::Acquire) {
                match rx.recv() {
                    Ok(dir_path) => {
                        pending.insert(dir_path);
                        first_pending_at = Some(Instant::now());
                    }
                    Err(_) => break,
                }
                continue;
            }

            let started = first_pending_at.get_or_insert_with(Instant::now);
            let max_deadline = *started + FS_WATCHER_MAX_DEBOUNCE_WAIT;
            let now = Instant::now();
            if now >= max_deadline {
                let did_overflow = overflowed.swap(false, Ordering::AcqRel);
                flush(
                    &mut pending,
                    did_overflow,
                    &root_for_thread,
                    &app,
                    &watcher_id_for_thread,
                );
                first_pending_at = None;
                continue;
            }

            let wait = FS_WATCHER_DEBOUNCE_QUIET.min(max_deadline.saturating_duration_since(now));
            match rx.recv_timeout(wait) {
                Ok(dir_path) => {
                    if pending.len() <= FS_WATCHER_MAX_PATHS_PER_FLUSH {
                        pending.insert(dir_path);
                    } else {
                        overflowed.store(true, Ordering::Release);
                    }
                    if Instant::now() >= max_deadline {
                        let did_overflow = overflowed.swap(false, Ordering::AcqRel);
                        flush(
                            &mut pending,
                            did_overflow,
                            &root_for_thread,
                            &app,
                            &watcher_id_for_thread,
                        );
                        first_pending_at = None;
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let did_overflow = overflowed.swap(false, Ordering::AcqRel);
                    flush(
                        &mut pending,
                        did_overflow,
                        &root_for_thread,
                        &app,
                        &watcher_id_for_thread,
                    );
                    first_pending_at = None;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let did_overflow = overflowed.swap(false, Ordering::AcqRel);
                    flush(
                        &mut pending,
                        did_overflow,
                        &root_for_thread,
                        &app,
                        &watcher_id_for_thread,
                    );
                    break;
                }
            }
        }
    })
    .map_err(|e| format!("Failed to spawn fs watcher debounce thread: {e}"))?;

    let canonical_root = std::fs::canonicalize(&root_path).unwrap_or_else(|_| root_path.clone());
    let mut session = WatcherSession {
        root: canonical_root,
        watcher,
        watched_paths: HashSet::new(),
        _tx: tx,
    };

    // Watch the root directory immediately
    if let Err(e) = session.watcher.watch(&root_path, RecursiveMode::NonRecursive) {
        eprintln!("[fs_watcher] Failed to watch root {root}: {e}");
    } else {
        session.watched_paths.insert(root_path);
    }

    let old = inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(watcher_id, Arc::new(Mutex::new(session)));
    drop(old);

    Ok(())
}

#[tauri::command]
pub async fn watch_directory(
    state: State<'_, FsWatcherState>,
    watcher_id: String,
    path: String,
) -> Result<(), String> {
    let inner = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let session = inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&watcher_id)
            .cloned();
        if let Some(session) = session {
            let mut session = session.lock().unwrap_or_else(|e| e.into_inner());
            if session.watched_paths.len() >= MAX_FS_WATCH_DIRS {
                return Ok(());
            }
            let dir_path = PathBuf::from(&path);
            let canon_dir = std::fs::canonicalize(&dir_path).unwrap_or_else(|_| dir_path.clone());
            if !canon_dir.starts_with(&session.root) {
                return Err("watched path is outside watcher root".to_string());
            }
            if !session.watched_paths.contains(&dir_path) {
                if let Err(e) = session.watcher.watch(&dir_path, RecursiveMode::NonRecursive) {
                    eprintln!("[fs_watcher] Failed to watch {path}: {e}");
                } else {
                    session.watched_paths.insert(dir_path);
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("watch_directory task failed: {e}"))?
}

#[tauri::command]
pub async fn unwatch_directory(
    state: State<'_, FsWatcherState>,
    watcher_id: String,
    path: String,
) -> Result<(), String> {
    let inner = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let session = inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&watcher_id)
            .cloned();
        if let Some(session) = session {
            let mut session = session.lock().unwrap_or_else(|e| e.into_inner());
            let dir_path = PathBuf::from(&path);
            let _ = session.watcher.unwatch(&dir_path);
            session.watched_paths.remove(&dir_path);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("unwatch_directory task failed: {e}"))?
}

#[tauri::command]
pub async fn stop_fs_watcher(
    state: State<'_, FsWatcherState>,
    watcher_id: String,
) -> Result<(), String> {
    let inner = state.inner.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let removed = inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&watcher_id);
        drop(removed);
        Ok(())
    })
    .await
    .map_err(|e| format!("stop_fs_watcher task failed: {e}"))?
}

/// Drop all active filesystem watchers cleanly during application shutdown.
pub fn shutdown_all_watchers(state: &FsWatcherState) {
    let mut map = state
        .inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let watchers = std::mem::take(&mut *map);
    drop(map);
    drop(watchers);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn newly_created_subdirectory_notifies_parent_and_self() {
        let root = std::env::temp_dir().join(format!(
            "agents-ui-fswatcher-test-{}",
            std::process::id()
        ));
        let child_dir = root.join("new-folder");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&child_dir).expect("create test dirs");

        let dirs = affected_directories_for_event_path(&child_dir, &root);
        assert!(dirs.contains(&root), "parent dir must be notified for mkdir");
        assert!(dirs.contains(&child_dir), "child dir itself is also included");

        let file_path = root.join("hello.txt");
        let file_dirs = affected_directories_for_event_path(&file_path, &root);
        assert_eq!(file_dirs, vec![root.clone()]);

        let root_dirs = affected_directories_for_event_path(&root, &root);
        assert_eq!(root_dirs, vec![root.clone()]);

        let _ = fs::remove_dir_all(&root);
    }
}
