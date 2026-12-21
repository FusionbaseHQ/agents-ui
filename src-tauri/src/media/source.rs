//! Range sources keep one identity for the lifetime of a stream. Every
//! cache miss checks the version before and after the read so a fresh
//! export cannot be spliced into the middle of an older movie.
use super::{Result, AUDIO_HEADER, PAGE};
use crate::{files, ssh_fs};
use std::fs::{File, Metadata};
use std::path::Path;
use std::sync::Arc;

pub(super) const CHANGED: &str = "Media changed during playback. Reload to open the new version.";

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(super) struct Location {
    pub root: String,
    pub path: String,
    pub target: Option<String>,
}

impl Location {
    pub fn new(root: String, path: String, target: Option<String>) -> Result<Self> {
        if let Some(target) = target {
            let root = ssh_fs::normalize_posix_path(&root)?;
            let path = ssh_fs::normalize_posix_path(&path)?;
            if target.trim().is_empty() || path == root || !Path::new(&path).starts_with(&root) {
                return Err("Select a media file inside the SSH workspace.".into());
            }
            Ok(Self {
                root,
                path,
                target: Some(target.trim().to_owned()),
            })
        } else {
            Ok(Self {
                root,
                path,
                target: None,
            })
        }
    }

    fn prefix(&self) -> u64 {
        if super::format(&self.path).is_ok_and(|f| !f.video) {
            AUDIO_HEADER
        } else {
            PAGE
        }
    }

    pub fn open(&self, generation: u64, previous: Option<&str>) -> Result<Opened> {
        if self.target.is_some() {
            let (stamp, head) = self.remote(generation, previous.unwrap_or(""), 0, 0, false)?;
            let size = stamp
                .split(':')
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .ok_or("Could not read the remote file size.")?;
            if stamp.len() > 256
                || stamp.is_empty()
                || (Some(stamp.as_str()) != previous
                    && head.len() as u64 != size.min(self.prefix()))
            {
                return Err(CHANGED.into());
            }
            let reader = Remote {
                location: self.clone(),
                generation,
                stamp: stamp.clone(),
            };
            return Ok(Opened {
                reader: Arc::new(reader),
                size,
                stamp,
                head,
            });
        }
        let path = files::ensure_within_root(Path::new(&self.root), Path::new(&self.path))?;
        if !path.is_file()
            || super::format(path.to_str().ok_or("Invalid media path.")?)?
                != super::format(&self.path)?
        {
            return Err("Expected a regular media file.".into());
        }
        let file = File::open(path).map_err(|e| format!("Could not open media ({e})"))?;
        let meta = file.metadata().map_err(|e| e.to_string())?;
        let stamp = fingerprint(&meta);
        let reader = Local {
            file,
            stamp: stamp.clone(),
        };
        Ok(Opened {
            reader: Arc::new(reader),
            size: meta.len(),
            stamp,
            head: Vec::new(),
        })
    }

    fn remote(
        &self,
        generation: u64,
        stamp: &str,
        first: u64,
        pages: u64,
        speculative: bool,
    ) -> Result<(String, Vec<u8>)> {
        let target = self.target.as_deref().ok_or("Missing SSH host.")?;
        let (start, end) = ssh_fs::remote_frame_tokens("MEDIA")?;
        let out = ssh_fs::run_ssh_read_only_script(
            target,
            RANGE,
            &[
                self.root.clone(),
                self.path.clone(),
                stamp.into(),
                first.to_string(),
                pages.to_string(),
                start.clone(),
                end.clone(),
                PAGE.to_string(),
                (self.prefix() / PAGE).to_string(),
            ],
            Some(generation),
            (pages * PAGE).max(self.prefix()) as usize + 8192,
            if speculative {
                ssh_fs::SshOpPriority::Background
            } else {
                ssh_fs::SshOpPriority::Foreground
            },
            "media range",
        )?;
        if !out.status.success() {
            if out.status.code() == Some(42) {
                return Err(CHANGED.into());
            }
            return Err(ssh_fs::remote_script_error(
                "Cannot read remote media",
                &out,
            ));
        }
        let payload = ssh_fs::extract_framed_payload(&out.stdout, &start, &end, "media range")?;
        let at = payload
            .iter()
            .position(|b| *b == 0)
            .ok_or("Missing media version.")?;
        let stamp =
            std::str::from_utf8(&payload[..at]).map_err(|_| "Invalid remote file version.")?;
        Ok((stamp.to_owned(), payload[at + 1..].to_vec()))
    }
}

pub(super) struct Opened {
    pub reader: Arc<dyn ReadAt>,
    pub size: u64,
    pub stamp: String,
    pub head: Vec<u8>,
}

pub(super) trait ReadAt: Send + Sync {
    fn read_at(&self, start: u64, length: usize, speculative: bool) -> Result<Vec<u8>>;
}

fn fingerprint(meta: &Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}:{}:{}:{}:{}:{}:{}",
            meta.len(),
            meta.dev(),
            meta.ino(),
            meta.mtime(),
            meta.mtime_nsec(),
            meta.ctime(),
            meta.ctime_nsec()
        )
    }
    #[cfg(not(unix))]
    {
        format!("{}:{:?}:{:?}", meta.len(), meta.modified(), meta.created())
    }
}

struct Local {
    file: File,
    stamp: String,
}

impl ReadAt for Local {
    fn read_at(&self, start: u64, length: usize, _: bool) -> Result<Vec<u8>> {
        let mut bytes = vec![0; length];
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileExt;
            self.file
                .read_exact_at(&mut bytes, start)
                .map_err(|e| format!("Media read failed ({e})"))?;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileExt;
            let mut off = 0;
            while off < length {
                let read = self
                    .file
                    .seek_read(&mut bytes[off..], start + off as u64)
                    .map_err(|e| e.to_string())?;
                if read == 0 {
                    return Err(CHANGED.into());
                }
                off += read;
            }
        }
        let meta = self.file.metadata().map_err(|e| e.to_string())?;
        if fingerprint(&meta) != self.stamp {
            return Err(CHANGED.into());
        }
        Ok(bytes)
    }
}

struct Remote {
    location: Location,
    generation: u64,
    stamp: String,
}

impl ReadAt for Remote {
    fn read_at(&self, start: u64, length: usize, speculative: bool) -> Result<Vec<u8>> {
        let (stamp, bytes) = self.location.remote(
            self.generation,
            &self.stamp,
            start / PAGE,
            (length as u64).div_ceil(PAGE),
            speculative,
        )?;
        if stamp != self.stamp || bytes.len() != length {
            return Err(CHANGED.into());
        }
        Ok(bytes)
    }
}

// One command on the application's existing multiplexed connection. No
// remote helper installation or file copy. dd seeks in aligned 8 KiB
// pages on both BSD and GNU hosts, even for offsets beyond 4 GiB.
const RANGE: &str = r#"set -e
export LC_ALL=C
root=$(cd -P -- "$1" && pwd -P)
file=$2
dir=${file%/*}
dir=$(cd -P -- "${dir:-/}" && pwd -P)
case "$root" in /) ;; *) case "$dir" in "$root"|"$root"/*) ;; *) echo "Outside media root" >&2; exit 1 ;; esac ;; esac
[ -f "$file" ] && [ ! -L "$file" ] && [ -r "$file" ] || { echo "Expected a readable regular file" >&2; exit 1; }
version() {
  stat -c '%s:%d:%i:%y:%z' "$file" 2>/dev/null || stat -f '%z:%d:%i:%.9Fm:%.9Fc' "$file"
}
stamp=$(version)
count=$5
if [ "$count" = 0 ]; then
  if [ "$3" != "$stamp" ]; then count=$9; fi
elif [ "$3" != "$stamp" ]; then
  exit 42
fi
printf '%s\000%s\000' "$6" "$stamp"
if [ "$count" != 0 ]; then
  dd if="$file" bs="$8" skip="$4" count="$count" 2>/dev/null
  [ "$stamp" = "$(version)" ] || exit 42
fi
printf '\000%s\000' "$7"
"#;
