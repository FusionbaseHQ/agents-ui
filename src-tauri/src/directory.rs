//! Exact, bounded directory updates for the explorer. Every request still
//! performs the normal local or SSH listing, with its validation and priority.
//! The snapshot only determines which entries have to cross IPC.
use crate::files::FsEntry;
use serde::{Serialize, Serializer};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

const MAX_BYTES: usize = 12 * 1024 * 1024;
const MAX_TREES: usize = 128;

#[derive(Clone, PartialEq, Eq)]
struct Directory {
    target: Option<String>,
    root: String,
    path: String,
}

struct Snapshot {
    revision: u64,
    directory: Directory,
    entries: Arc<Vec<FsEntry>>,
    bytes: usize,
}

#[derive(Default)]
struct Cache {
    recent: VecDeque<Snapshot>,
    bytes: usize,
    revision: u64,
}

impl Cache {
    fn lookup(&mut self, directory: &Directory, revision: u64) -> Option<Arc<Vec<FsEntry>>> {
        let i = self
            .recent
            .iter()
            .position(|old| old.revision == revision && old.directory == *directory)?;
        let old = self.recent.remove(i)?;
        let entries = old.entries.clone();
        self.recent.push_back(old);
        Some(entries)
    }

    fn insert(&mut self, directory: Directory, entries: Arc<Vec<FsEntry>>, bytes: usize) -> u64 {
        // Retain a single version per directory. An evicted reference simply
        // gets a complete reply, including when another panel raced this one.
        if let Some(i) = self
            .recent
            .iter()
            .position(|old| old.directory == directory)
        {
            self.bytes -= self.recent.remove(i).unwrap().bytes;
        }
        if bytes > MAX_BYTES {
            return 0;
        }
        while self.bytes + bytes > MAX_BYTES || self.recent.len() >= MAX_TREES {
            self.bytes -= self.recent.pop_front().unwrap().bytes;
        }
        self.revision = self.revision.wrapping_add(1).max(1);
        self.bytes += bytes;
        self.recent.push_back(Snapshot {
            revision: self.revision,
            directory,
            entries,
            bytes,
        });
        self.revision
    }
}

pub(crate) struct Update {
    revision: u64,
    prefix: usize,
    suffix: usize,
    entries: Arc<Vec<FsEntry>>,
}

// Serialize only the changed range, without cloning names or paths.
impl Serialize for Update {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Range<'a> {
            revision: u64,
            prefix: usize,
            suffix: usize,
            entries: &'a [FsEntry],
        }
        Range {
            revision: self.revision,
            prefix: self.prefix,
            suffix: self.suffix,
            entries: &self.entries[self.prefix..self.entries.len() - self.suffix],
        }
        .serialize(serializer)
    }
}

fn update(
    cache: &Mutex<Cache>,
    directory: Directory,
    revision: u64,
    fresh: Vec<FsEntry>,
) -> Update {
    let old = if revision != 0 {
        cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .lookup(&directory, revision)
    } else {
        None
    };
    // Never hold the cache lock while scanning entries or doing filesystem I/O.
    let mut prefix = 0;
    let mut suffix = 0;
    if let Some(old) = old {
        prefix = old.iter().zip(&fresh).take_while(|(a, b)| a == b).count();
        if prefix == fresh.len() && prefix == old.len() {
            return Update {
                revision,
                prefix,
                suffix,
                entries: old,
            };
        }
        suffix = old[prefix..]
            .iter()
            .rev()
            .zip(fresh[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
    }
    let bytes = fresh.capacity() * std::mem::size_of::<FsEntry>()
        + fresh
            .iter()
            .map(|e| e.path.capacity() + e.name.capacity())
            .sum::<usize>()
        + directory.root.capacity()
        + directory.path.capacity()
        + directory.target.as_ref().map_or(0, String::capacity);
    let entries = Arc::new(fresh);
    let revision =
        cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(directory, entries.clone(), bytes);
    Update {
        revision,
        prefix,
        suffix,
        entries,
    }
}

#[tauri::command]
pub(crate) async fn refresh_fs_entries(
    webview: tauri::Webview,
    target: Option<String>,
    root: String,
    path: String,
    background: bool,
    revision: u64,
) -> Result<Update, String> {
    static CACHE: std::sync::LazyLock<Mutex<Cache>> = std::sync::LazyLock::new(Default::default);
    if webview.label() != "main" {
        return Err("invalid file explorer".into());
    }
    let directory = Directory {
        target: target.clone(),
        root: root.clone(),
        path: path.clone(),
    };
    let entries = match target {
        Some(host) => {
            crate::ssh_fs::ssh_list_fs_entries(host, root, path, Some(background)).await?
        }
        None => crate::files::list_fs_entries(root, path).await?,
    };
    Ok(update(&CACHE, directory, revision, entries))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn directory() -> Directory {
        Directory {
            target: None,
            root: "/src".into(),
            path: "/src/bin".into(),
        }
    }
    fn listing(n: usize) -> Vec<FsEntry> {
        (0..n)
            .map(|i| FsEntry {
                name: format!("item-{i}.rs"),
                path: format!("/src/bin/item-{i}.rs"),
                size: 73,
                is_dir: false,
            })
            .collect()
    }
    fn apply(previous: &[FsEntry], result: &Update) -> Vec<FsEntry> {
        let mut next = previous[..result.prefix].to_vec();
        next.extend_from_slice(
            &result.entries[result.prefix..result.entries.len() - result.suffix],
        );
        next.extend_from_slice(&previous[previous.len() - result.suffix..]);
        next
    }

    #[test]
    fn large_unchanged_folder_and_single_edit_have_constant_size_replies() {
        let cache = Mutex::default();
        let initial = update(&cache, directory(), 0, listing(8_000));
        let unchanged = update(&cache, directory(), initial.revision, listing(8_000));
        assert_eq!(initial.revision, unchanged.revision);
        let mut files = listing(8_000);
        files[3000].size += 1;
        let edit = update(&cache, directory(), initial.revision, files.clone());
        assert_eq!((edit.prefix, edit.suffix), (3000, 4999));
        assert!(apply(&initial.entries, &edit) == files);
        let bytes = |r: &Update| serde_json::to_vec(r).unwrap().len();
        assert!(bytes(&unchanged) < 80 && bytes(&edit) < 200);
        println!(
            "Directory IPC bytes, full {} unchanged {} edit {}",
            bytes(&initial),
            bytes(&unchanged),
            bytes(&edit)
        );
    }

    #[test]
    fn insert_delete_rename_and_kind_changes_reconstruct_the_exact_listing() {
        let cache = Mutex::default();
        let mut entries = vec![];
        let mut base = update(&cache, directory(), 0, entries.clone());
        for i in 0..300 {
            let at = i * 31 % (entries.len() + 1);
            if i % 4 == 0 && at < entries.len() {
                entries.remove(at);
            } else if i % 4 == 1 && at < entries.len() {
                entries[at].is_dir = !entries[at].is_dir;
            } else if i % 4 == 2 && at < entries.len() {
                entries[at].name.push('界');
            } else {
                entries.insert(at, listing(i + 1).pop().unwrap());
            }
            let next = update(&cache, directory(), base.revision, entries.clone());
            assert!(apply(&base.entries, &next) == entries, "operation {i}");
            base = next;
        }
        let empty = update(&cache, directory(), base.revision, vec![]);
        assert!(apply(&base.entries, &empty).is_empty());
    }

    #[test]
    fn scope_changes_eviction_and_oversized_results_force_full_updates() {
        let cache = Mutex::default();
        let first = update(&cache, directory(), 0, listing(30));
        for n in 0..=MAX_TREES {
            let other = Directory {
                target: Some(format!("target-{n}")),
                ..directory()
            };
            let result = update(&cache, other, first.revision, listing(30));
            assert_eq!(result.prefix + result.suffix, 0);
        }
        assert_eq!(cache.lock().unwrap().recent.len(), MAX_TREES);
        let result = update(&cache, directory(), first.revision, listing(30));
        assert_eq!(result.prefix + result.suffix, 0);
        let mut c = cache.lock().unwrap();
        assert_eq!(c.insert(directory(), Arc::default(), MAX_BYTES + 1), 0);
        c.insert(directory(), Arc::default(), MAX_BYTES);
        assert!(c.recent.len() == 1 && c.bytes == MAX_BYTES);
    }
}
