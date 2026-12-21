//! The workspace file picker needs paths, not a fully statted directory tree.
//! One worker walks the sample in breadth-first order. A full query can run
//! alongside it. Each has an independent cancellation token.
use super::{ensure_root_dir, file_search_sort_key, os_str_to_utf8, path_to_utf8};
use crate::ssh_fs;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use tauri::ipc::Channel;

const PER_DIRECTORY: usize = 60;
const PAGE: usize = 120;
const MATCHES: usize = 300;

#[derive(Clone, Copy)]
pub(crate) struct Scan(u64);

// The main webview has one picker. Start and cancel are synchronous IPC
// commands so a late background worker cannot supersede a newer request.
static CURRENT: [AtomicU64; 2] = [AtomicU64::new(0), AtomicU64::new(0)];

pub(crate) fn cancel_all() {
    for slot in &CURRENT {
        slot.store(0, Relaxed);
    }
}

impl Scan {
    #[cfg(test)]
    pub(crate) fn test_run() -> (Self, std::sync::MutexGuard<'static, ()>) {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        (Self::start(false), guard)
    }

    fn start(search: bool) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let id = (NEXT.fetch_add(1, Relaxed) << 1) | u64::from(search);
        CURRENT[search as usize].store(id, Relaxed);
        Self(id)
    }

    pub(crate) fn cancelled(self) -> bool {
        CURRENT[self.0 as usize & 1].load(Relaxed) != self.0
    }

    fn finish(self) -> bool {
        CURRENT[self.0 as usize & 1]
            .compare_exchange(self.0, 0, Relaxed, Relaxed)
            .is_ok()
    }
}

#[derive(Default, Serialize)]
pub(crate) struct Page {
    paths: Vec<String>,
    done: bool,
    skipped: bool,
    capped: bool,
    error: Option<String>,
}

#[tauri::command]
pub(crate) fn scan_workspace_files(
    webview: tauri::Webview,
    root: String,
    target: Option<String>,
    query: Option<String>,
    channel: Channel<Page>,
) -> Result<u64, String> {
    if webview.label() != "main" {
        return Err("Workspace files unavailable".into());
    }
    let scan = Scan::start(query.is_some());
    let generation = ssh_fs::current_ssh_transfer_generation();
    tauri::async_runtime::spawn(async move {
        let pages = channel.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            if scan.cancelled() {
                return Ok(Page::default());
            }
            if let Some(query) = query {
                let hits = match target {
                    Some(target) => {
                        ssh_fs::picker::search(target, root, query, MATCHES, generation, scan)?
                    }
                    None => super::search_files(root, query, Some(MATCHES), Some(scan))?,
                };
                Ok(Page {
                    capped: hits.len() == MATCHES,
                    paths: hits.into_iter().map(|entry| entry.path).collect(),
                    ..Default::default()
                })
            } else {
                sample(root, target, generation, scan, |page| {
                    pages.send(page).map_err(|error| error.to_string())
                })
            }
        })
        .await;
        if scan.finish() {
            let mut last = result
                .map_err(|error| error.to_string())
                .and_then(|page| page)
                .unwrap_or_else(|error| Page {
                    error: Some(error),
                    ..Default::default()
                });
            last.done = true;
            let _ = channel.send(last);
        }
    });
    Ok(scan.0)
}

#[tauri::command]
pub(crate) fn cancel_workspace_scan(webview: tauri::Webview, id: u64) {
    if webview.label() == "main" {
        Scan(id).finish();
    }
}

#[derive(Default)]
pub(crate) struct Names {
    pub(crate) dirs: Vec<String>,
    pub(crate) files: Vec<String>,
}

fn local_names(root: &str, dir: &str, scan: Scan) -> Result<Option<Names>, String> {
    let path = Path::new(dir);
    // Recheck the root boundary in case an entry changed since its parent
    // was listed. Never recurse through a directory alias or a cycle.
    if !fs::canonicalize(path).is_ok_and(|p| p.starts_with(root) && p == path) {
        return Ok(None);
    }
    let Ok(items) = fs::read_dir(path) else {
        return Ok(None);
    };
    let mut names = Names::default();
    for (i, entry) in items.flatten().enumerate() {
        if i % 64 == 0 && scan.cancelled() {
            return Ok(None);
        }
        let name = entry.file_name();
        let name = os_str_to_utf8(&name)?;
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            names.dirs.push(name.to_owned());
        } else if kind.is_file()
            || (kind.is_symlink()
                && fs::canonicalize(entry.path()).is_ok_and(|p| p.starts_with(root) && p.is_file()))
        {
            names.files.push(name.to_owned());
        }
    }
    Ok(Some(names))
}

fn sample(
    root: String,
    target: Option<String>,
    generation: u64,
    scan: Scan,
    mut emit: impl FnMut(Page) -> Result<(), String>,
) -> Result<Page, String> {
    let (root, directory_limit, file_limit, batch) = if target.is_some() {
        (
            ssh_fs::normalize_posix_path(&root)?,
            45,
            450,
            ssh_fs::picker::BATCH,
        )
    } else {
        (
            path_to_utf8(&ensure_root_dir(Path::new(&root))?)?,
            160,
            1200,
            1,
        )
    };
    let mut work = VecDeque::from([root.clone()]);
    let mut scanned = 0;
    let mut found = 0;
    let mut result = Page::default();
    while !work.is_empty() && found < file_limit && !scan.cancelled() {
        let dirs: Vec<_> = work.drain(..work.len().min(batch)).collect();
        let listings = match &target {
            Some(target) => ssh_fs::picker::list(target, &root, &dirs, generation, scan)?,
            None => vec![local_names(&root, &dirs[0], scan)?],
        };
        let mut batch = dirs.into_iter().zip(listings);
        while let Some((dir, listing)) = batch.next() {
            if scan.cancelled() || found >= file_limit {
                break;
            }
            scanned += 1;
            let Some(mut names) = listing else {
                result.skipped = true;
                continue;
            };
            let join = |name: &str| {
                if target.is_some() {
                    Ok(ssh_fs::join_posix_path(&dir, name))
                } else {
                    path_to_utf8(&Path::new(&dir).join(name))
                }
            };
            // Use the full search's hidden-last traversal order. The picker
            // ranks and collates the resulting paths in the user's locale.
            names
                .files
                .sort_by_cached_key(|name| file_search_sort_key(name));
            result.skipped |= names.files.len() > PER_DIRECTORY;
            let first = found == 0;
            for name in names
                .files
                .iter()
                .take(PER_DIRECTORY.min(file_limit - found))
            {
                result.paths.push(join(name)?);
                found += 1;
            }
            if (first && found != 0) || result.paths.len() >= PAGE {
                emit(Page {
                    paths: std::mem::take(&mut result.paths),
                    ..Default::default()
                })?;
            }
            names.dirs.retain(|name| {
                let skip = super::FILE_SAMPLE_IGNORED_DIRS.contains(&name.as_str());
                result.skipped |= skip;
                !skip
            });
            names
                .dirs
                .sort_by_cached_key(|name| file_search_sort_key(name));
            for name in names.dirs {
                if scanned + work.len() + batch.len() >= directory_limit {
                    break;
                }
                work.push_back(join(&name)?);
            }
        }
    }
    result.capped = found >= file_limit || scanned >= directory_limit;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::super::tests::TestDir;
    use super::*;

    #[test]
    fn sample_pages_preserve_names_and_breadth_first_limits() {
        let (scan, _guard) = Scan::test_run();
        let root = TestDir::new("picker");
        fs::write(root.path().join(" 旅 🚀.txt "), "").unwrap();
        for i in 0..165 {
            let folder = root.path().join(format!("part-{i:03}"));
            fs::create_dir(&folder).unwrap();
            fs::write(folder.join("file.txt"), "").unwrap();
        }
        fs::create_dir(root.path().join("build")).unwrap();
        fs::write(root.path().join("build/ignored"), "").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.path(), root.path().join("loop")).unwrap();
        let mut pages = Vec::new();
        let tail = sample(root.utf8_path(), None, 0, scan, |p| {
            pages.push(p.paths);
            Ok(())
        })
        .unwrap();
        assert!(tail.capped && tail.skipped);
        assert_eq!(pages[0].len(), 1);
        assert!(pages[0][0].ends_with(" 旅 🚀.txt "));
        let all: Vec<_> = pages.into_iter().flatten().chain(tail.paths).collect();
        assert_eq!(all.len(), 160);
        for (i, path) in all[1..].iter().enumerate() {
            assert!(Path::new(path).ends_with(format!("part-{i:03}/file.txt")));
        }
        assert!(scan.finish());
    }

    #[test]
    fn sample_caps_each_folder_and_still_searches_the_rest() {
        let (scan, _guard) = Scan::test_run();
        let root = TestDir::new("sample-overflow");
        for i in 0..75 {
            fs::write(root.path().join(format!("{i:02}.txt")), "size").unwrap();
        }
        fs::write(root.path().join(".hidden"), "").unwrap();
        let mut paths = Vec::new();
        let result = sample(root.utf8_path(), None, 0, scan, |p| {
            paths.extend(p.paths);
            Ok(())
        })
        .unwrap();
        assert!(result.skipped && !result.capped);
        assert_eq!(paths.len(), PER_DIRECTORY);
        assert!(paths.last().unwrap().ends_with("59.txt"));
        let hits =
            super::super::search_fs_entries_sync(root.utf8_path(), "74.txt".into(), None).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].size, 4);
        assert!(scan.finish());
    }

    #[test]
    fn cancellation_during_a_page_keeps_newer_scans_and_full_queries_independent() {
        let (old, _guard) = Scan::test_run();
        let root = TestDir::new("cancel-search");
        fs::write(root.path().join("first.txt"), "").unwrap();
        fs::create_dir(root.path().join("next")).unwrap();
        fs::write(root.path().join("next/last.txt"), "").unwrap();
        let full = Scan::start(true);
        let mut new = None;
        let result = sample(root.utf8_path(), None, 0, old, |_page| {
            new = Some(Scan::start(false));
            Ok(())
        })
        .unwrap();
        assert!(result.paths.is_empty() && old.cancelled());
        assert!(!old.finish());
        assert!(!full.cancelled() && !new.unwrap().cancelled());
        let hits =
            super::super::search_files(root.utf8_path(), "txt".into(), None, Some(full)).unwrap();
        assert_eq!(hits.len(), 2);
        cancel_all();
        assert!(new.unwrap().cancelled() && full.cancelled());
        let empty =
            super::super::search_files(root.utf8_path(), "txt".into(), None, Some(full)).unwrap();
        assert!(empty.is_empty());
    }
}
