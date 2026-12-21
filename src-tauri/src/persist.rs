use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

static PERSIST_STATE_LOCK: OnceLock<Mutex<SaveOrder>> = OnceLock::new();
static NEXT_PERSIST_STAGE: AtomicU64 = AtomicU64::new(1);

/// The last snapshot saved, as numbered by the page that sent it. Saves run on
/// a thread pool, so an older one can reach the lock after a newer one.
#[derive(Default)]
struct SaveOrder {
    writer: String,
    revision: u64,
    file: Option<SavedFile>,
}

impl SaveOrder {
    fn is_outdated(&self, writer: &str, revision: u64) -> bool {
        self.writer == writer && revision < self.revision
    }

    fn can_update(&self, writer: &str, base: u64, file: Option<SavedFile>) -> bool {
        self.writer == writer && self.revision == base && file.is_some() && self.file == file
    }
}

// Keep only file identity across saves. Another app instance can replace
// the profile between writes even if the page's revision is current.
#[derive(PartialEq, Eq)]
struct SavedFile {
    size: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl SavedFile {
    fn inspect(path: &Path) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let m = fs::metadata(path).ok()?;
        Some(Self {
            size: m.len(),
            modified: m.modified().ok()?,
            #[cfg(unix)]
            identity: (m.dev(), m.ino(), m.ctime(), m.ctime_nsec()),
        })
    }
}

fn persist_state_lock() -> &'static Mutex<SaveOrder> {
    PERSIST_STATE_LOCK.get_or_init(Mutex::default)
}

use crate::files::{os_str_to_utf8, path_to_utf8};
use crate::secure::{decrypt_string_with_key, encrypt_string_with_key, get_or_create_master_key, SecretContext};

#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum SecureStorageModeV1 {
    Keychain,
    Plaintext,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedShellChoiceV1 {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedVncConfigV1 {
    pub host: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tls: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trusted_cert_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality_level: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compression_level: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedVncCredentialV1 {
    pub id: String,
    pub password: String,
    pub created_at: u64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedProjectV1 {
    pub id: String,
    pub title: String,
    /// Opaque, independently versioned UI state. Preserve newer versions and
    /// let the renderer recover individual windows without failing state load.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas: Option<serde_json::Value>,
    pub base_path: Option<String>,
    pub environment_id: Option<String>,
    pub assets_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_remote_path: Option<String>,
    /// Per-project default shell. Absent ⇒ bundled Nushell (the app default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_shell: Option<PersistedShellChoiceV1>,
    /// URL of the project's running app (e.g. a dev server), opened by the
    /// topbar "Open in Browser" button.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
    /// Default VNC endpoint when this project is a VNC remote desktop project
    /// (or has a default VNC target attached).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vnc_config: Option<PersistedVncConfigV1>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedWorktreeV1 {
    pub repo_root: String,
    pub path: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSessionV1 {
    pub persist_id: String,
    pub project_id: String,
    pub name: String,
    pub launch_command: Option<String>,
    pub restore_command: Option<String>,
    pub ssh_target: Option<String>,
    pub ssh_root_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<PersistedWorktreeV1>,
    pub last_recording_id: Option<String>,
    pub cwd: Option<String>,
    pub persistent: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_order: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vnc_config: Option<PersistedVncConfigV1>,
    pub created_at: u64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedPromptV1 {
    pub id: String,
    pub title: String,
    pub content: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_order: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedEnvironmentV1 {
    pub id: String,
    pub name: String,
    pub content: String,
    pub created_at: u64,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAssetV1 {
    pub id: String,
    pub name: String,
    pub relative_path: String,
    pub content: String,
    pub created_at: u64,
    pub auto_apply: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAssetSettingsV1 {
    pub auto_apply_enabled: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedStateV1 {
    pub schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secure_storage_mode: Option<SecureStorageModeV1>,
    pub projects: Vec<PersistedProjectV1>,
    pub active_project_id: String,
    pub sessions: Vec<PersistedSessionV1>,
    pub active_session_by_project: HashMap<String, String>,
    #[serde(default)]
    pub prompts: Vec<PersistedPromptV1>,
    #[serde(default)]
    pub environments: Vec<PersistedEnvironmentV1>,
    #[serde(default)]
    pub assets: Vec<PersistedAssetV1>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub vnc_credentials: Vec<PersistedVncCredentialV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_shortcut_ids: Option<Vec<String>>,
    pub asset_settings: Option<PersistedAssetSettingsV1>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistedStateMetaV1 {
    pub schema_version: u32,
    pub environment_count: usize,
    pub encrypted_environment_count: usize,
    pub encrypted_asset_count: usize,
    pub encrypted_vnc_credential_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secure_storage_mode: Option<SecureStorageModeV1>,
}

/// Cross-process advisory lock guard for `state-v1.json` (Unix `flock`).
/// Prevents concurrent app instances from racing on state reads/writes.
struct StateFileLock {
    #[cfg(target_family = "unix")]
    _file: fs::File,
}

#[cfg(target_family = "unix")]
fn acquire_state_file_lock(dir: &Path, exclusive: bool) -> Option<StateFileLock> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;

    let _ = fs::create_dir_all(dir);
    let lock_path = dir.join("state-v1.lock");
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&lock_path)
        .ok()?;
    let op = if exclusive { libc::LOCK_EX } else { libc::LOCK_SH };
    // SAFETY: `file.as_raw_fd()` is a valid open file descriptor for the lifetime of `file`.
    let rc = unsafe { libc::flock(file.as_raw_fd(), op) };
    if rc == 0 {
        Some(StateFileLock { _file: file })
    } else {
        None
    }
}

#[cfg(not(target_family = "unix"))]
fn acquire_state_file_lock(_dir: &Path, _exclusive: bool) -> Option<StateFileLock> {
    Some(StateFileLock {})
}

fn state_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "unknown app data dir".to_string())?;
    Ok(dir.join("state-v1.json"))
}

#[tauri::command]
pub async fn load_persisted_state_meta(app: AppHandle) -> Result<Option<PersistedStateMetaV1>, String> {
    tauri::async_runtime::spawn_blocking(move || load_persisted_state_meta_sync(&app))
        .await
        .map_err(|e| format!("load_persisted_state_meta task failed: {e}"))?
}

fn load_persisted_state_meta_sync(app: &AppHandle) -> Result<Option<PersistedStateMetaV1>, String> {
    let path = state_file_path(app)?;
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("read failed: {e}")),
    };

    let state: PersistedStateV1 = serde_json::from_str(&raw).map_err(|e| format!("parse failed: {e}"))?;
    if state.schema_version != 1 {
        return Ok(None);
    }

    let environment_count = state.environments.len();
    let encrypted_environment_count = state
        .environments
        .iter()
        .filter(|env| crate::secure::is_probably_encrypted_value(&env.content))
        .count();
    let encrypted_asset_count = state
        .assets
        .iter()
        .filter(|asset| crate::secure::is_probably_encrypted_value(&asset.content))
        .count();
    let encrypted_vnc_credential_count = state
        .vnc_credentials
        .iter()
        .filter(|cred| crate::secure::is_probably_encrypted_value(&cred.password))
        .count();

    Ok(Some(PersistedStateMetaV1 {
        schema_version: state.schema_version,
        environment_count,
        encrypted_environment_count,
        encrypted_asset_count,
        encrypted_vnc_credential_count,
        secure_storage_mode: state.secure_storage_mode,
    }))
}

pub(crate) fn expand_home(input: &str) -> String {
    if input == "~" {
        return home_dir().unwrap_or_else(|| input.to_string());
    }
    if let Some(rest) = input.strip_prefix("~/") {
        if let Some(home) = home_dir() {
            let expanded = Path::new(&home).join(rest);
            return path_to_utf8(&expanded).unwrap_or_else(|_| input.to_string());
        }
    }
    input.to_string()
}

fn home_dir() -> Option<String> {
    #[cfg(target_family = "unix")]
    {
        std::env::var("HOME").ok()
    }
    #[cfg(not(target_family = "unix"))]
    {
        std::env::var("USERPROFILE").ok()
    }
}

#[tauri::command]
pub async fn load_persisted_state(
    app: AppHandle,
    unlock: Option<bool>,
) -> Result<Option<PersistedStateV1>, String> {
    tauri::async_runtime::spawn_blocking(move || load_persisted_state_sync(&app, unlock.unwrap_or(false)))
        .await
        .map_err(|e| format!("load_persisted_state task failed: {e}"))?
}

fn read_supported_state(path: &Path) -> Result<Option<PersistedStateV1>, String> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("read failed: {e}")),
    };

    let state: PersistedStateV1 = serde_json::from_str(&raw).map_err(|e| format!("parse failed: {e}"))?;
    if state.schema_version != 1 {
        return Err(format!(
            "unsupported state schema version {} (this build supports schema v1)",
            state.schema_version
        ));
    }

    Ok(Some(state))
}

fn load_persisted_state_sync(app: &AppHandle, unlock: bool) -> Result<Option<PersistedStateV1>, String> {
    let path = state_file_path(app)?;
    let _file_lock = path
        .parent()
        .and_then(|dir| acquire_state_file_lock(dir, false));
    let Some(mut state) = read_supported_state(&path)? else {
        return Ok(None);
    };

    // Never hold a shared file lock across a Keychain prompt.
    drop(_file_lock);

    // A previous plaintext profile may still contain locked items. Only an
    // explicit unlock action should prompt for Keychain access in that case.
    let decrypt_allowed = unlock || matches!(state.secure_storage_mode, Some(SecureStorageModeV1::Keychain));
    let needs_decrypt = decrypt_allowed
        && (state
            .environments
            .iter()
            .any(|env| crate::secure::is_probably_encrypted_value(&env.content))
            || state
                .assets
                .iter()
                .any(|asset| crate::secure::is_probably_encrypted_value(&asset.content))
            || state
                .vnc_credentials
                .iter()
                .any(|cred| crate::secure::is_probably_encrypted_value(&cred.password)));
    if needs_decrypt {
        let key = match get_or_create_master_key(app) {
            Ok(key) => Some(key),
            Err(e) => {
                eprintln!("Failed to read master key; leaving environments/assets encrypted: {e}");
                None
            }
        };
        for env in &mut state.environments {
            if !crate::secure::is_probably_encrypted_value(&env.content) {
                continue;
            }
            let Some(key) = key.as_ref() else {
                continue;
            };
            match decrypt_string_with_key(key.as_bytes(), SecretContext::State, &env.content) {
                Ok(plaintext) => env.content = plaintext,
                Err(e) => {
                    // Don't fail the full state load; preserve the encrypted value so the user can
                    // potentially recover it later if Keychain access is restored.
                    eprintln!("Failed to decrypt environment {}; leaving encrypted: {e}", env.id);
                }
            }
        }
        for asset in &mut state.assets {
            if !crate::secure::is_probably_encrypted_value(&asset.content) {
                continue;
            }
            let Some(key) = key.as_ref() else {
                continue;
            };
            match decrypt_string_with_key(key.as_bytes(), SecretContext::State, &asset.content) {
                Ok(plaintext) => asset.content = plaintext,
                Err(e) => {
                    eprintln!("Failed to decrypt asset {}; leaving encrypted: {e}", asset.id);
                }
            }
        }
        for cred in &mut state.vnc_credentials {
            if !crate::secure::is_probably_encrypted_value(&cred.password) {
                continue;
            }
            let Some(key) = key.as_ref() else {
                continue;
            };
            match decrypt_string_with_key(key.as_bytes(), SecretContext::VncCredential, &cred.password) {
                Ok(plaintext) => cred.password = plaintext,
                Err(e) => {
                    eprintln!("Failed to decrypt VNC credential {}; leaving encrypted: {e}", cred.id);
                }
            }
        }
    }
    Ok(Some(state))
}

#[tauri::command]
pub async fn save_persisted_state(
    app: AppHandle,
    state: PersistedStateV1,
    writer: String,
    revision: u64,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_persisted_state_sync(&app, StateUpdate::Full(Box::new(state)), writer, revision)
            .map(|_| ())
    })
        .await
        .map_err(|e| format!("save_persisted_state task failed: {e}"))?
}

// Most saves while navigating change just these two fields. Reuse the
// supported on-disk snapshot including its already encrypted values. Both
// commands share the exact same ordering, lock and atomic write path.
enum StateUpdate {
    Full(Box<PersistedStateV1>),
    Selection {
        base_revision: u64,
        project: String,
        sessions: HashMap<String, String>,
    },
}

fn update_selection(
    state: &mut PersistedStateV1,
    project: String,
    sessions: HashMap<String, String>,
) -> bool {
    if state.active_project_id == project && state.active_session_by_project == sessions {
        return false;
    }
    state.active_project_id = project;
    state.active_session_by_project = sessions;
    true
}

#[tauri::command]
pub async fn save_workspace_selection(
    webview: tauri::Webview,
    app: AppHandle,
    writer: String,
    revision: u64,
    base_revision: u64,
    active_project_id: String,
    active_session_by_project: HashMap<String, String>,
) -> Result<bool, String> {
    if webview.label() != "main" {
        return Err("Workspace unavailable".into());
    }
    let update = StateUpdate::Selection {
        base_revision,
        project: active_project_id,
        sessions: active_session_by_project,
    };
    tauri::async_runtime::spawn_blocking(move || {
        save_persisted_state_sync(&app, update, writer, revision)
    })
    .await
    .map_err(|e| format!("save_workspace_selection task failed: {e}"))?
}

fn save_persisted_state_sync(
    app: &AppHandle,
    update: StateUpdate,
    writer: String,
    revision: u64,
) -> Result<bool, String> {
    if matches!(&update, StateUpdate::Full(state) if state.schema_version != 1) {
        return Err("unsupported schema version".to_string());
    }

    let mut last_saved = persist_state_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if last_saved.is_outdated(&writer, revision) {
        return Ok(true);
    }

    let path = state_file_path(app)?;
    let dir = path.parent().ok_or("invalid state path")?;
    fs::create_dir_all(dir).map_err(|e| format!("create dir failed: {e}"))?;
    #[cfg(target_family = "unix")]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    let _file_lock = acquire_state_file_lock(dir, true)
        .ok_or("cannot lock the workspace profile for saving")?;
    // Never replace an unreadable or newer profile with a default v1 snapshot.
    // Recheck under the write lock in case another instance changed it.
    let mut state = match update {
        StateUpdate::Full(state) => {
            read_supported_state(&path)?;
            *state
        }
        StateUpdate::Selection { base_revision, project, sessions } => {
            if !last_saved.can_update(&writer, base_revision, SavedFile::inspect(&path)) {
                return Ok(false);
            }
            let Some(mut state) = read_supported_state(&path)? else { return Ok(false) };
            if !update_selection(&mut state, project, sessions) {
                last_saved.revision = revision;
                return Ok(true);
            }
            state
        }
    };

    let encrypt_allowed = matches!(state.secure_storage_mode, Some(SecureStorageModeV1::Keychain));
    if encrypt_allowed
        && (!state.environments.is_empty()
            || !state.assets.is_empty()
            || !state.vnc_credentials.is_empty())
    {
        let key = get_or_create_master_key(app)?;
        for env in &mut state.environments {
            if crate::secure::is_probably_encrypted_value(&env.content) {
                continue;
            }
            env.content = encrypt_string_with_key(key.as_bytes(), SecretContext::State, &env.content)?;
        }
        for asset in &mut state.assets {
            if crate::secure::is_probably_encrypted_value(&asset.content) {
                continue;
            }
            asset.content = encrypt_string_with_key(key.as_bytes(), SecretContext::State, &asset.content)?;
        }
        for cred in &mut state.vnc_credentials {
            if crate::secure::is_probably_encrypted_value(&cred.password) {
                continue;
            }
            cred.password = encrypt_string_with_key(
                key.as_bytes(),
                SecretContext::VncCredential,
                &cred.password,
            )?;
        }
    }

    let json = serde_json::to_string(&state).map_err(|e| format!("serialize failed: {e}"))?;

    publish_snapshot(
        &path,
        json.as_bytes(),
        || NEXT_PERSIST_STAGE.fetch_add(1, Ordering::Relaxed),
        fs::File::sync_all,
    )?;
    *last_saved = SaveOrder { writer, revision, file: SavedFile::inspect(&path) };

    // Best-effort: ensure the directory entry for the rename is durable.
    let _ = fs::File::open(dir).and_then(|dir_handle| dir_handle.sync_all());
    Ok(true)
}

// A crash can leave a stage behind until the OS recycles our PID. Only
// clean up a file we created, and never replace the last good profile after
// a late write error (including a sync failure on a full disk).
fn publish_snapshot(
    path: &Path,
    json: &[u8],
    mut next_id: impl FnMut() -> u64,
    sync: impl Fn(&fs::File) -> std::io::Result<()>,
) -> Result<(), String> {
    let dir = path.parent().ok_or("invalid state path")?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    for _ in 0..32 {
        let tmp = dir.join(format!(".state-v1.json.stage-{}-{}", std::process::id(), next_id()));
        let mut file = match opts.open(&tmp) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("create state snapshot failed: {error}")),
        };
        let result = file.write_all(json)
            .and_then(|_| file.write_all(b"\n"))
            .and_then(|_| sync(&file));
        drop(file);
        let result = result.and_then(|_| fs::rename(&tmp, path));
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        return result.map_err(|error| format!("save state snapshot failed: {error}"));
    }
    Err("could not create a unique state snapshot".into())
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub name: String,
    pub path: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListing {
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<DirectoryEntry>,
    pub truncated: bool,
}

const MAX_DIRECTORY_PICKER_ENTRIES: usize = 500;
const MAX_DIRECTORY_PICKER_SCAN_ENTRIES: usize = 5_000;
const MAX_CONCURRENT_DIRECTORY_LISTINGS: usize = 4;
static ACTIVE_DIRECTORY_LISTINGS: AtomicUsize = AtomicUsize::new(0);

pub(crate) struct DirectoryListingPermit;

impl Drop for DirectoryListingPermit {
    fn drop(&mut self) {
        ACTIVE_DIRECTORY_LISTINGS.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(crate) fn acquire_directory_listing_permit() -> Result<DirectoryListingPermit, String> {
    ACTIVE_DIRECTORY_LISTINGS
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
            (active < MAX_CONCURRENT_DIRECTORY_LISTINGS).then_some(active + 1)
        })
        .map(|_| DirectoryListingPermit)
        .map_err(|_| "too many local folder listings are already running".to_string())
}

#[tauri::command]
pub async fn validate_directory(path: String) -> Result<Option<String>, String> {
    let permit = acquire_directory_listing_permit()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        validate_directory_sync(path)
    })
    .await
    .map_err(|error| format!("local folder validation task failed: {error}"))?
}

fn validate_directory_sync(path: String) -> Result<Option<String>, String> {
    let expanded = expand_home(&path);
    if expanded.is_empty() {
        return Ok(None);
    }
    let p = Path::new(&expanded);
    if p.is_dir() {
        return Ok(Some(expanded));
    }
    Ok(None)
}

#[tauri::command]
pub async fn list_directories(path: Option<String>) -> Result<DirectoryListing, String> {
    // Local/network-backed directory enumeration can block inside the OS for
    // seconds. Keep it off Tauri's command/event thread, and cap outstanding
    // jobs so repeatedly closing/reopening a stalled picker cannot exhaust the
    // blocking pool.
    let permit = acquire_directory_listing_permit()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        list_directories_sync(path)
    })
    .await
    .map_err(|error| format!("local folder listing task failed: {error}"))?
}

fn list_directories_sync(path: Option<String>) -> Result<DirectoryListing, String> {
    list_directories_sync_with_limits(
        path,
        MAX_DIRECTORY_PICKER_ENTRIES,
        MAX_DIRECTORY_PICKER_SCAN_ENTRIES,
    )
}

fn list_directories_sync_with_limits(
    path: Option<String>,
    max_entries: usize,
    max_scanned_entries: usize,
) -> Result<DirectoryListing, String> {
    let desired = path
        .as_deref()
        .map(expand_home)
        .filter(|s| !s.is_empty())
        .or_else(home_dir)
        .ok_or("no path")?;

    let dir = PathBuf::from(&desired);
    if !dir.is_dir() {
        return Err("not a directory".to_string());
    }
    let dir_path = path_to_utf8(&dir)?;

    let mut entries: Vec<DirectoryEntry> = Vec::new();
    let mut truncated = false;
    let read_dir = fs::read_dir(&dir).map_err(|e| format!("read dir failed: {e}"))?;
    for (index, item) in read_dir.enumerate() {
        if index >= max_scanned_entries {
            truncated = true;
            break;
        }
        let item = match item {
            Ok(i) => i,
            Err(_) => continue,
        };
        let path = item.path();
        let is_dir = item
            .file_type()
            .map(|file_type| file_type.is_dir() || (file_type.is_symlink() && path.is_dir()))
            .unwrap_or(false);
        if !is_dir {
            continue;
        }
        if entries.len() >= max_entries {
            truncated = true;
            break;
        }
        let file_name = item.file_name();
        let name = os_str_to_utf8(&file_name)?.to_owned();
        entries.push(DirectoryEntry {
            name,
            path: path_to_utf8(&path)?,
        });
    }

    entries.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));

    let parent = dir
        .parent()
        .map(path_to_utf8)
        .transpose()?
        .filter(|parent| parent != &dir_path);

    Ok(DirectoryListing {
        path: dir_path,
        parent,
        entries,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::{list_directories_sync_with_limits, path_to_utf8, PersistedStateV1};
    use serde_json::{json, Value};

    #[test]
    fn a_late_older_save_is_skipped_but_a_reloaded_page_starts_over() {
        let saved = super::SaveOrder { writer: "page-1".into(), revision: 5, file: None };
        assert!(saved.is_outdated("page-1", 4));
        assert!(!saved.is_outdated("page-1", 6));
        assert!(!saved.is_outdated("page-2", 1));
    }

    #[test]
    fn selection_update_requires_an_exact_committed_base_and_preserves_every_other_field() {
        let stamp = |size| super::SavedFile {
            size,
            modified: std::time::UNIX_EPOCH,
            #[cfg(unix)]
            identity: (1, 2, 3, 4),
        };
        let saved = super::SaveOrder { writer: "page".into(), revision: 3, file: Some(stamp(32)) };
        assert!(saved.can_update("page", 3, Some(stamp(32))));
        assert!(!saved.can_update("page", 2, Some(stamp(32))));
        assert!(!saved.can_update("other", 3, Some(stamp(32))));
        assert!(!saved.can_update("page", 3, None));
        assert!(!saved.can_update("page", 3, Some(stamp(33))));

        let mut state: PersistedStateV1 = serde_json::from_value(json!({
            "schemaVersion": 1,
            "secureStorageMode": "keychain",
            "projects": [{"id":"p","title":"A","canvas":{"schemaVersion":3,"content":"note 🚀"}},
                         {"id":"q","title":"B"}],
            "sessions": [{"persistId":"t","projectId":"q","name":"shell","createdAt":0}],
            "activeProjectId":"p", "activeSessionByProject":{},
            "prompts": [{"id":"prompt", "title":"example","content":"body","createdAt":9}],
            "environments": [], "assets": [], "assetSettings": null
        })).unwrap();
        let mut expected = serde_json::to_value(&state).unwrap();
        expected["activeProjectId"] = json!("q");
        expected["activeSessionByProject"] = json!({"q":"t"});
        let select = |s: &mut PersistedStateV1| {
            super::update_selection(s, "q".into(), [("q".into(), "t".into())].into())
        };
        assert!(select(&mut state));
        assert!(!select(&mut state));
        assert_eq!(serde_json::to_value(&state).unwrap(), expected);
    }

    #[test]
    fn failed_sync_and_name_collisions_keep_the_previous_profile_and_unrelated_stages() {
        use super::{fs, publish_snapshot};
        let pid = std::process::id();
        let dir = std::env::temp_dir().join(format!(
            "agents-ui-snapshot-{pid}-{}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("profile");
        let other = dir.join(format!(".state-v1.json.stage-{pid}-1"));
        fs::write(&path, "original").unwrap();
        fs::write(&other, "other").unwrap();
        assert!(publish_snapshot(&path, b"new", || 1, fs::File::sync_all).is_err());
        assert!(publish_snapshot(&path, b"new", || 2, |_| {
            Err(std::io::Error::other("simulated disk full"))
        }).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);

        let mut ids = 1..;
        publish_snapshot(&path, b"new", || ids.next().unwrap(), fs::File::sync_all).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "new\n");
        assert_eq!(fs::read_to_string(&other).unwrap(), "other");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_a_missing_profile_is_a_fresh_start() {
        let path = std::env::temp_dir().join(format!(
            "agents-ui-profile-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        assert!(super::read_supported_state(&path).unwrap().is_none());
        for raw in ["{", r#"{"schemaVersion":2,"projects":[],"sessions":[],"activeProjectId":"p","activeSessionByProject":{}}"#] {
            std::fs::write(&path, raw).unwrap();
            assert!(super::read_supported_state(&path).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
        }
        std::fs::remove_file(path).unwrap();
    }

    fn round_trip(value: Value) -> Value {
        let state: PersistedStateV1 =
            serde_json::from_value(value).expect("state should deserialize");
        serde_json::to_value(state).expect("state should serialize")
    }

    #[test]
    fn directory_picker_listing_is_bounded_and_reports_truncation() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "agents-ui-picker-limit-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("create picker test root");
        for index in 0..8 {
            std::fs::create_dir(root.join(format!("folder-{index}")))
                .expect("create picker test folder");
        }

        let listing = list_directories_sync_with_limits(
            Some(path_to_utf8(&root).expect("test root must be UTF-8")),
            3,
            64,
        )
        .expect("list bounded picker directory");
        assert_eq!(listing.entries.len(), 3);
        assert!(listing.truncated);

        std::fs::remove_dir_all(root).expect("remove picker test root");
    }

    #[test]
    fn directory_picker_preserves_unicode_and_edge_whitespace() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "agents-ui-picker-unicode-{}-{unique}",
            std::process::id()
        ));
        let exact_name = "  MixedCase-目录-🚀-cafe\u{301}  ";
        std::fs::create_dir_all(root.join(exact_name)).expect("create exact picker folder");

        let root_path = path_to_utf8(&root).expect("test root must be UTF-8");
        let listing = list_directories_sync_with_limits(Some(root_path.clone()), 10, 64)
            .expect("list Unicode picker directory");
        assert_eq!(listing.path, root_path);
        assert_eq!(listing.entries.len(), 1);
        assert_eq!(listing.entries[0].name.as_bytes(), exact_name.as_bytes());
        assert_eq!(
            listing.entries[0].path,
            path_to_utf8(&root.join(exact_name)).expect("entry path must be UTF-8")
        );

        std::fs::remove_dir_all(root).expect("remove picker test root");
    }

    #[test]
    fn whitespace_only_path_is_not_reclassified_as_missing() {
        let error = match list_directories_sync_with_limits(Some("   ".to_string()), 10, 64) {
            Err(error) => error,
            Ok(_) => panic!("a literal relative path must not fall back to the home directory"),
        };
        assert_eq!(error, "not a directory");
    }

    #[test]
    fn state_round_trip_preserves_frontend_metadata() {
        let canvas = json!({
            "schemaVersion": 1, "enabled": true, "activeCanvasId": "debug",
            "canvases": [{
                "id": "debug", "name": "Debug Layout",
                "camera": { "panX": -275.25, "panY": 18, "zoom": 0.75 },
                "items": [{
                    "itemId": "terminal:session-1", "targetId": "session-1", "type": "terminal",
                    "x": -4210, "y": 2070, "width": 830, "height": 400, "zIndex": 3,
                    "visible": true, "minimized": false
                }]
            }]
        });
        let output = round_trip(json!({
            "schemaVersion": 1,
            "projects": [{
                "id": "project-1",
                "title": "Project",
                "canvas": canvas,
                "basePath": "/tmp/project",
                "environmentId": null,
                "assetsEnabled": true,
                "symbol": "rocket",
                "color": "80, 120, 240",
                "sshTarget": "dev@example.test",
                "sshRemotePath": "/srv/project",
                "previewUrl": "http://localhost:5173/"
            }],
            "activeProjectId": "project-1",
            "sessions": [{
                "persistId": "session-1",
                "projectId": "project-1",
                "name": "Terminal",
                "launchCommand": null,
                "restoreCommand": null,
                "sshTarget": null,
                "sshRootDir": null,
                "lastRecordingId": null,
                "cwd": "/tmp/project",
                "persistent": false,
                "pinned": true,
                "sidebarOrder": 3,
                "symbol": "terminal",
                "color": "220, 90, 120",
                "createdAt": 123
            }],
            "activeSessionByProject": { "project-1": "session-1" },
            "prompts": [{
                "id": "prompt-1",
                "title": "Prompt",
                "content": "Content",
                "createdAt": 456,
                "pinned": true,
                "pinOrder": 2
            }],
            "environments": [],
            "assets": [],
            "assetSettings": null
        }));

        assert_eq!(output["projects"][0]["symbol"], "rocket");
        assert_eq!(output["projects"][0]["canvas"], canvas);
        assert_eq!(output["projects"][0]["color"], "80, 120, 240");
        assert_eq!(output["projects"][0]["sshTarget"], "dev@example.test");
        assert_eq!(output["projects"][0]["sshRemotePath"], "/srv/project");
        assert_eq!(output["projects"][0]["previewUrl"], "http://localhost:5173/");
        assert_eq!(output["sessions"][0]["pinned"], true);
        assert_eq!(output["sessions"][0]["sidebarOrder"], 3);
        assert_eq!(output["sessions"][0]["symbol"], "terminal");
        assert_eq!(output["sessions"][0]["color"], "220, 90, 120");
        assert_eq!(output["prompts"][0]["pinned"], true);
        assert_eq!(output["prompts"][0]["pinOrder"], 2);
    }

    #[test]
    fn older_v1_state_without_frontend_metadata_stays_compatible() {
        let output = round_trip(json!({
            "schemaVersion": 1,
            "projects": [{
                "id": "project-1",
                "title": "Project",
                "basePath": null,
                "environmentId": null,
                "assetsEnabled": true
            }],
            "activeProjectId": "project-1",
            "sessions": [{
                "persistId": "session-1",
                "projectId": "project-1",
                "name": "Terminal",
                "launchCommand": null,
                "restoreCommand": null,
                "sshTarget": null,
                "sshRootDir": null,
                "lastRecordingId": null,
                "cwd": null,
                "persistent": false,
                "createdAt": 123
            }],
            "activeSessionByProject": {},
            "prompts": [],
            "environments": [],
            "assets": [],
            "assetSettings": null
        }));

        assert!(output["projects"][0].get("color").is_none());
        assert!(output["projects"][0].get("previewUrl").is_none());
        assert!(output["projects"][0].get("vncConfig").is_none());
        assert!(output["sessions"][0].get("color").is_none());
        assert!(output["sessions"][0].get("sidebarOrder").is_none());
        assert!(output["sessions"][0].get("sessionKind").is_none());
        assert!(output["sessions"][0].get("vncConfig").is_none());
    }

    #[test]
    fn vnc_project_session_and_credentials_round_trip() {
        let output = round_trip(json!({
            "schemaVersion": 1,
            "projects": [{
                "id": "project-vnc",
                "title": "Mac Studio",
                "basePath": null,
                "environmentId": null,
                "assetsEnabled": false,
                "vncConfig": {
                    "host": "display.example",
                    "port": 5900,
                    "tls": true,
                    "username": "test-user",
                    "credentialId": "cred-1",
                    "scaleMode": "fit"
                }
            }],
            "activeProjectId": "project-vnc",
            "sessions": [{
                "persistId": "vnc-1",
                "projectId": "project-vnc",
                "name": "Mac Studio Desktop",
                "launchCommand": null,
                "restoreCommand": null,
                "sshTarget": null,
                "sshRootDir": null,
                "lastRecordingId": null,
                "cwd": null,
                "persistent": false,
                "sessionKind": "vnc",
                "vncConfig": {
                    "host": "127.0.0.1",
                    "port": 5901,
                    "sshTarget": "devbox",
                    "trustedCertFingerprint": "AA:BB:CC",
                    "viewOnly": true,
                    "scaleMode": "remote-resize"
                },
                "createdAt": 999
            }],
            "activeSessionByProject": { "project-vnc": "vnc-1" },
            "prompts": [],
            "environments": [],
            "assets": [],
            "vncCredentials": [{
                "id": "cred-1",
                "password": "enc:v1:placeholder",
                "createdAt": 999
            }],
            "assetSettings": null
        }));

        assert_eq!(output["projects"][0]["vncConfig"]["host"], "display.example");
        assert_eq!(output["projects"][0]["vncConfig"]["tls"], true);
        assert_eq!(output["sessions"][0]["sessionKind"], "vnc");
        assert_eq!(output["sessions"][0]["vncConfig"]["sshTarget"], "devbox");
        assert_eq!(output["sessions"][0]["vncConfig"]["trustedCertFingerprint"], "AA:BB:CC");
        assert_eq!(output["vncCredentials"][0]["id"], "cred-1");
    }
}
