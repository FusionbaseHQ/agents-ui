//! References inside a model are relative data files, never network requests.
use super::Result;
use crate::{files, ssh_fs};
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine,
};
use std::io::Read;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

pub(super) const MIB: usize = 1024 * 1024;
const MAX_INPUT: usize = 192 * MIB;
const MAX_TOTAL: usize = 320 * MIB;

#[derive(Clone, Copy)]
pub(super) enum Resource {
    Buffer,
    Texture,
    Material,
}

impl Resource {
    fn accepts(self, path: &str) -> bool {
        match self {
            Self::Buffer => matches!(extension(path).as_str(), "bin" | "buf" | "glbin" | "buffer"),
            Self::Texture => matches!(extension(path).as_str(), "png" | "jpg" | "jpeg" | "webp"),
            Self::Material => extension(path) == "mtl",
        }
    }

    fn max_bytes(self) -> usize {
        match self {
            Self::Buffer => MAX_INPUT,
            Self::Material => 8 * MIB,
            Self::Texture => 64 * MIB,
        }
    }
}

pub(super) fn extension(path: &str) -> String {
    Path::new(path)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn decode(value: &str) -> Result<Vec<u8>> {
    let mut bytes = value.bytes();
    let mut buf = Vec::with_capacity(value.len());
    while let Some(c) = bytes.next() {
        if c == b'%' {
            let mut hex = || {
                bytes
                    .next()
                    .and_then(|c| (c as char).to_digit(16))
                    .ok_or("Malformed percent escape.")
            };
            buf.push((hex()? * 16 + hex()?) as u8);
        } else {
            buf.push(c);
        }
    }
    Ok(buf)
}

fn relative_path(root: &str, base: &str, relative: &str, resource: Resource) -> Result<String> {
    if relative.is_empty() || relative.len() > 4096 {
        return Err("Invalid resource path length.".into());
    }
    let decoded = String::from_utf8(decode(relative)?)
        .map_err(|_| "Invalid UTF-8 in resource path.")?
        .replace('\\', "/");
    if decoded.starts_with('/')
        || decoded.contains([':', '?', '#'])
        || decoded.chars().any(|c| c.is_control())
        || !resource.accepts(&decoded)
    {
        return Err("Expected a relative model resource path.".into());
    }
    let dir = base
        .rsplit_once('/')
        .ok_or("Model path is not absolute.")?
        .0;
    let path = ssh_fs::normalize_posix_path(&format!("{dir}/{decoded}"))?;
    if !Path::new(&path).starts_with(root) {
        return Err("Resource escapes the workspace.".into());
    }
    Ok(path)
}

pub(super) struct Source {
    pub path: String,
    root: String,
    target: Option<String>,
    budget: usize,
    files: usize,
    cancelled: Arc<AtomicBool>,
}

impl Source {
    pub fn new(
        root: &str,
        path: &str,
        target: Option<String>,
        cancelled: Arc<AtomicBool>,
    ) -> Result<Self> {
        if target.as_ref().is_some_and(|s| s.trim().is_empty()) {
            return Err("Missing SSH target.".into());
        }
        let mut root = ssh_fs::normalize_posix_path(root)?;
        let path = ssh_fs::normalize_posix_path(path)?;
        if !Path::new(&path).starts_with(&root) {
            return Err("Model is outside the workspace.".into());
        }
        // "/" can be a fallback for an individually opened file. In that
        // case give its sidecars the model directory as their boundary.
        if root == "/" {
            if let Some((folder, _)) = path.rsplit_once('/') {
                if !folder.is_empty() {
                    root = folder.to_owned();
                }
            }
        }
        Ok(Self {
            root,
            path,
            target,
            budget: MAX_TOTAL,
            files: 0,
            cancelled,
        })
    }

    pub fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            Err("Model load cancelled.".into())
        } else {
            Ok(())
        }
    }

    pub fn main_file(&mut self) -> Result<Vec<u8>> {
        self.read(&self.path.clone(), MAX_INPUT)
    }

    pub fn resource(&mut self, uri: &str, resource: Resource) -> Result<Vec<u8>> {
        self.check()?;
        if let Some(data) = uri.strip_prefix("data:") {
            let (header, body) = data.split_once(',').ok_or("Bad data URI.")?;
            let limit = resource.max_bytes().min(self.budget);
            if body.len() > limit * 4 + 4 {
                return Err("Inline asset too large.".into());
            }
            let bytes = if header.ends_with(";base64") {
                if body.len() / 4 * 3 > limit + 2 {
                    return Err("Inline asset too large.".into());
                }
                STANDARD
                    .decode(body)
                    .or_else(|_| STANDARD_NO_PAD.decode(body))
                    .map_err(|_| "Invalid base64 resource.")?
            } else {
                decode(body)?
            };
            if bytes.len() > limit {
                return Err("Inline asset too large.".into());
            }
            self.budget -= bytes.len();
            Ok(bytes)
        } else {
            let path = relative_path(&self.root, &self.path, uri, resource)?;
            self.read(&path, resource.max_bytes())
        }
    }

    pub fn companion(
        &mut self,
        base: &str,
        uri: &str,
        resource: Resource,
    ) -> Result<(String, Vec<u8>)> {
        let path = relative_path(&self.root, base, uri, resource)?;
        let bytes = self.read(&path, resource.max_bytes())?;
        Ok((path, bytes))
    }

    fn read(&mut self, path: &str, limit: usize) -> Result<Vec<u8>> {
        self.check()?;
        self.files += 1;
        if self.files > 128 {
            return Err("Too many model resource files.".into());
        }
        let limit = limit.min(self.budget);
        let bytes = if let Some(target) = &self.target {
            self.remote(target, path, limit)?
        } else {
            let canonical = files::ensure_within_root(Path::new(&self.root), Path::new(path))?;
            if !canonical.is_file()
                || extension(path) != extension(canonical.to_str().ok_or("Invalid asset path.")?)
            {
                return Err("Expected a regular model asset with the correct extension.".into());
            }
            let file = std::fs::File::open(canonical)
                .map_err(|e| format!("Could not open asset ({e})"))?;
            let size = file.metadata().map_err(|e| e.to_string())?.len();
            if size > limit as u64 {
                return Err(format!(
                    "Asset exceeds the {} MiB import limit.",
                    limit / MIB
                ));
            }
            let mut bytes = Vec::with_capacity(size as usize);
            file.take(size + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| format!("Asset read failed ({e})"))?;
            if bytes.len() as u64 != size {
                return Err("Asset changed during import. Reload the file.".into());
            }
            bytes
        };
        self.budget -= bytes.len();
        Ok(bytes)
    }

    fn remote(&self, target: &str, path: &str, limit: usize) -> Result<Vec<u8>> {
        const STEP: usize = 8 * MIB;
        let mut bytes = Vec::new();
        let mut expected = None;
        loop {
            self.check()?;
            let (start, end) = ssh_fs::remote_frame_tokens("MODEL")?;
            let result = ssh_fs::run_ssh_read_only_script(
                target,
                REMOTE_READ,
                &[
                    self.root.clone(),
                    path.to_owned(),
                    limit.to_string(),
                    (bytes.len() / STEP).to_string(),
                    start.clone(),
                    end.clone(),
                ],
                None,
                STEP + 4096,
                ssh_fs::SshOpPriority::Foreground,
                "model read",
            )?;
            if !result.status.success() {
                return Err(ssh_fs::remote_script_error(
                    "Remote asset unavailable",
                    &result,
                ));
            }
            let data = ssh_fs::extract_framed_payload(&result.stdout, &start, &end, "model read")?;
            let at = data
                .iter()
                .position(|v| *v == 0)
                .ok_or("Missing remote asset size.")?;
            let size = std::str::from_utf8(&data[..at])
                .ok()
                .and_then(|v| v.parse::<usize>().ok())
                .filter(|&n| n <= limit)
                .ok_or("Invalid remote asset size.")?;
            let chunk = &data[at + 1..];
            if chunk.len() != size.saturating_sub(bytes.len()).min(STEP)
                || expected.is_some_and(|n| n != size)
            {
                return Err("The remote asset changed or was truncated.".into());
            }
            if bytes.is_empty() {
                bytes.reserve_exact(size);
                expected = Some(size);
            }
            bytes.extend_from_slice(chunk);
            if size == bytes.len() {
                return Ok(bytes);
            }
        }
    }
}

// One SSH operation per 8 MiB. Both paths are positional arguments to the
// existing read-only SSH transport. Reject symlinks and check the physical
// parent because the asset itself can name companion files.
const REMOTE_READ: &str = r#"set -e
root=$(cd -P -- "$1" && pwd -P)
file=$2
dir=${file%/*}
dir=$(cd -P -- "${dir:-/}" && pwd -P)
case "$root" in /) ;; *) case "$dir" in "$root"|"$root"/*) ;; *) echo "Outside model root" >&2; exit 1 ;; esac ;; esac
[ -f "$file" ] && [ ! -L "$file" ] && [ -r "$file" ] || { echo "Expected a readable regular file" >&2; exit 1; }
size=$(wc -c < "$file" | tr -d '[:space:]')
[ "$size" -le "$3" ] || { echo "File exceeds model import limit" >&2; exit 1; }
printf '%s\000%s\000' "$5" "$size"
dd if="$file" bs=65536 skip=$(($4*128)) count=128 2>/dev/null
printf '\000%s\000' "$6"
"#;
