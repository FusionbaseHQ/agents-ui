use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_ATOMIC_WRITE_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Deserialize)]
pub struct DiscoveryFile {
    pub socket: String,
    pub version: String,
    pub pid: u32,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_token: Option<String>,
}

fn agents_ui_dir() -> Result<PathBuf, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "cannot determine home directory".to_string())?;
    Ok(PathBuf::from(home).join(".agents-ui"))
}

/// Ensure `~/.agents-ui` exists as a real (non-symlink) directory owned by the
/// current user with `0o700` permissions.
pub fn ensure_private_agents_ui_dir() -> Result<PathBuf, String> {
    let dir = agents_ui_dir()?;
    ensure_private_dir_at(&dir)?;
    Ok(dir)
}

pub(crate) fn ensure_private_dir_at(dir: &Path) -> Result<(), String> {
    #[cfg(target_family = "unix")]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
        if !dir.exists() {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder
                .create(dir)
                .map_err(|e| format!("create dir failed: {e}"))?;
        }
        let meta = fs::symlink_metadata(dir)
            .map_err(|e| format!("stat dir failed: {e}"))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err("private directory path is not a real directory".to_string());
        }
        // SAFETY: `geteuid()` has no preconditions and never fails.
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid {
            return Err("private directory is not owned by the current user".to_string());
        }
        if (meta.mode() & 0o077) != 0 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("set dir permissions failed: {e}"))?;
        }
    }
    #[cfg(not(target_family = "unix"))]
    {
        fs::create_dir_all(dir).map_err(|e| format!("create dir failed: {e}"))?;
    }
    Ok(())
}

/// Atomically write JSON to `path` via a `0o600` staging file + `fs::rename`
/// (eliminates post-write `chmod` TOCTOU windows and partial reads).
pub(crate) fn write_private_json(path: &Path, content: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "invalid target path".to_string())?;
    ensure_private_dir_at(parent)?;

    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "invalid file name".to_string())?;
    let seq = NEXT_ATOMIC_WRITE_ID.fetch_add(1, Ordering::Relaxed);
    let stage = parent.join(format!(".{file_name}.stage-{}-{seq}", std::process::id()));

    let write_res = (|| -> Result<(), String> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(target_family = "unix")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&stage)
            .map_err(|e| format!("create stage failed: {e}"))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("write failed: {e}"))?;
        file.sync_all().ok();
        drop(file);
        fs::rename(&stage, path).map_err(|e| format!("rename failed: {e}"))?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&stage);
    }
    write_res
}

pub fn socket_path() -> Result<PathBuf, String> {
    Ok(agents_ui_dir()?.join("api.sock"))
}

pub fn discovery_path() -> Result<PathBuf, String> {
    Ok(agents_ui_dir()?.join("api.json"))
}

pub fn generate_token() -> String {
    use rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn write_discovery_file(token: &str) -> Result<PathBuf, String> {
    let _dir = ensure_private_agents_ui_dir()?;

    let sock = socket_path()?;
    let disc = discovery_path()?;

    let file = DiscoveryFile {
        socket: sock
            .to_str()
            .ok_or_else(|| "API socket path is not valid UTF-8".to_string())?
            .to_string(),
        version: "1".to_string(),
        pid: std::process::id(),
        token: token.to_string(),
        mcp_url: None,
        mcp_token: None,
    };

    let json = serde_json::to_string_pretty(&file)
        .map_err(|e| format!("serialize failed: {e}"))?;

    write_private_json(&disc, &json)?;

    Ok(disc)
}

pub fn update_mcp_url(port: u16, mcp_token: &str) -> Result<(), String> {
    let disc = discovery_path()?;
    let content = fs::read_to_string(&disc)
        .map_err(|e| format!("read discovery file failed: {e}"))?;
    let mut file: DiscoveryFile = serde_json::from_str(&content)
        .map_err(|e| format!("parse discovery file failed: {e}"))?;
    // Only update a discovery file THIS process wrote. At startup the file on
    // disk is often a previous instance's — updating it both publishes a URL
    // into a file whose socket/token are stale AND loses the update when our
    // own api_server rewrites the file moments later. The caller's retry loop
    // keeps trying until our api_server has written it.
    if file.pid != std::process::id() {
        return Err("discovery file belongs to another instance (not written yet)".to_string());
    }
    file.mcp_url = Some(format!("http://127.0.0.1:{port}/mcp"));
    file.mcp_token = Some(mcp_token.to_string());
    let json = serde_json::to_string_pretty(&file)
        .map_err(|e| format!("serialize failed: {e}"))?;
    write_private_json(&disc, &json)?;
    Ok(())
}

pub fn cleanup_stale_socket() -> Result<(), String> {
    let disc = discovery_path()?;
    if !disc.exists() {
        return Ok(());
    }

    let content = match fs::read_to_string(&disc) {
        Ok(c) => c,
        Err(_) => {
            let _ = fs::remove_file(&disc);
            return Ok(());
        }
    };

    let parsed: serde_json::Value = match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(_) => {
            let _ = fs::remove_file(&disc);
            return Ok(());
        }
    };

    if let Some(pid) = parsed.get("pid").and_then(|v| v.as_u64()) {
        if !is_process_alive(pid as u32) {
            let sock = socket_path()?;
            let _ = fs::remove_file(&sock);
            let _ = fs::remove_file(&disc);
        }
    }

    Ok(())
}

pub fn cleanup() {
    let Ok(disc) = discovery_path() else {
        return;
    };
    let Ok(sock) = socket_path() else {
        return;
    };
    cleanup_if_owned_by_pid(&disc, &sock, std::process::id());
}

/// Only remove the discovery file and Unix socket if `disc` records `owner_pid`.
/// Prevents a second app instance exiting from deleting a live instance's socket.
fn cleanup_if_owned_by_pid(disc: &Path, sock: &Path, owner_pid: u32) {
    let Ok(content) = fs::read_to_string(disc) else {
        return;
    };
    let Ok(file) = serde_json::from_str::<DiscoveryFile>(&content) else {
        return;
    };
    if file.pid != owner_pid {
        return;
    }
    let _ = fs::remove_file(sock);
    let _ = fs::remove_file(disc);
}

fn is_process_alive(pid: u32) -> bool {
    #[cfg(target_family = "unix")]
    {
        if pid == 0 || pid > i32::MAX as u32 {
            return false;
        }
        // SAFETY: `kill(pid, 0)` sends no signal; it only checks process existence.
        let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        if rc == 0 {
            return true;
        }
        // EPERM means the process exists even though we cannot signal it.
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(target_family = "unix"))]
    {
        let _ = pid;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_only_removes_when_pid_matches() {
        let dir = std::env::temp_dir().join(format!(
            "agents-ui-disc-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        ensure_private_dir_at(&dir).unwrap();

        let disc = dir.join("api.json");
        let sock = dir.join("api.sock");
        fs::write(&sock, b"").unwrap();
        let entry = DiscoveryFile {
            socket: sock.to_string_lossy().to_string(),
            version: "1".to_string(),
            pid: 999_999,
            token: "tok".to_string(),
            mcp_url: None,
            mcp_token: None,
        };
        write_private_json(&disc, &serde_json::to_string(&entry).unwrap()).unwrap();

        // Different PID must NOT remove files.
        cleanup_if_owned_by_pid(&disc, &sock, 111_111);
        assert!(disc.exists());
        assert!(sock.exists());

        // Matching PID removes both.
        cleanup_if_owned_by_pid(&disc, &sock, 999_999);
        assert!(!disc.exists());
        assert!(!sock.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn current_process_is_alive() {
        assert!(is_process_alive(std::process::id()));
    }
}
