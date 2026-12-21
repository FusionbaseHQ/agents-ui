use crate::api_bridge::{ApiEventBus, ApiPendingRequests, BridgeResult};
use crate::api_types::*;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{Emitter, Manager};
use tokio::sync::oneshot;

pub struct HandlerContext {
    pub app_handle: tauri::AppHandle,
    pub pending: ApiPendingRequests,
    pub event_bus: ApiEventBus,
    pub app_version: String,
}

impl HandlerContext {
    pub fn new(app_handle: tauri::AppHandle) -> Self {
        let pending = app_handle.state::<ApiPendingRequests>().inner().clone();
        let event_bus = app_handle.state::<ApiEventBus>().inner().clone();
        let app_version = app_handle
            .config()
            .version
            .clone()
            .unwrap_or_else(|| "0.0.0".to_string());
        Self {
            app_handle,
            pending,
            event_bus,
            app_version,
        }
    }
}

pub async fn dispatch(
    ctx: &HandlerContext,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    if is_bridge_method(method) {
        return dispatch_bridge(ctx, method, params).await;
    }
    dispatch_direct(ctx, method, params).await
}

// ── Direct backend handlers ──

async fn run_blocking_handler<F>(f: F) -> Result<Value, JsonRpcError>
where
    F: FnOnce() -> Result<Value, JsonRpcError> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| internal(&format!("handler task failed: {e}")))?
}

async fn dispatch_direct(
    ctx: &HandlerContext,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        // sessions
        "sessions.write" => handle_sessions_write(&ctx.app_handle, params).await,
        "sessions.resize" => {
            let app = ctx.app_handle.clone();
            run_blocking_handler(move || handle_sessions_resize(&app, params)).await
        }
        "sessions.detach" => handle_sessions_detach(&ctx.app_handle, params).await,

        // persistent_sessions
        "persistent_sessions.list" => {
            let app = ctx.app_handle.clone();
            run_blocking_handler(move || handle_persistent_sessions_list(&app)).await
        }
        "persistent_sessions.kill" => {
            let app = ctx.app_handle.clone();
            run_blocking_handler(move || handle_persistent_sessions_kill(&app, params)).await
        }

        // recordings
        "recordings.list" => {
            let app = ctx.app_handle.clone();
            run_blocking_handler(move || handle_recordings_list(&app)).await
        }
        "recordings.get" => {
            let app = ctx.app_handle.clone();
            run_blocking_handler(move || handle_recordings_get(&app, params)).await
        }
        "recordings.load" => {
            let app = ctx.app_handle.clone();
            run_blocking_handler(move || handle_recordings_load(&app, params)).await
        }
        "recordings.delete" => {
            let app = ctx.app_handle.clone();
            run_blocking_handler(move || handle_recordings_delete(&app, params)).await
        }

        // ssh
        "ssh.list_hosts" => run_blocking_handler(handle_ssh_list_hosts).await,

        // files
        "files.list" => run_blocking_handler(move || handle_files_list(params)).await,
        "files.read" => run_blocking_handler(move || handle_files_read(params)).await,
        "files.write" => run_blocking_handler(move || handle_files_write(params)).await,
        "files.create" => run_blocking_handler(move || handle_files_create(params)).await,
        "files.rename" => run_blocking_handler(move || handle_files_rename(params)).await,
        "files.delete" => run_blocking_handler(move || handle_files_delete(params)).await,
        "files.open_in_finder" => {
            run_blocking_handler(move || handle_files_open_in_finder(params)).await
        }

        // ssh_files
        "ssh_files.default_root" => handle_ssh_files_default_root(params).await,
        "ssh_files.list" => handle_ssh_files_list(params).await,
        "ssh_files.read" => handle_ssh_files_read(params).await,
        "ssh_files.write" => handle_ssh_files_write(params).await,
        "ssh_files.create" => handle_ssh_files_create(params).await,
        "ssh_files.rename" => handle_ssh_files_rename(params).await,
        "ssh_files.delete" => handle_ssh_files_delete(params).await,
        "ssh_files.download" => handle_ssh_files_download(params).await,

        // app
        "app.info" => handle_app_info(ctx),

        // api
        "api.methods" => handle_api_methods(),
        "api.describe" => handle_api_describe(params),

        _ => Err(JsonRpcError {
            code: METHOD_NOT_FOUND,
            message: format!("Unknown method: {method}"),
            data: None,
        }),
    }
}

// ── Bridge dispatch ──

async fn dispatch_bridge(
    ctx: &HandlerContext,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let request_id = uuid_v4();
    let (tx, rx) = oneshot::channel::<BridgeResult>();

    ctx.pending.insert(request_id.clone(), tx);

    let bridge_cmd = BridgeCommand {
        request_id: request_id.clone(),
        method: method.to_string(),
        params,
    };

    if let Err(e) = ctx.app_handle.emit_to("main", "api-command", &bridge_cmd) {
        ctx.pending.cancel(&request_id);
        return Err(JsonRpcError {
            code: INTERNAL_ERROR,
            message: format!("Failed to emit bridge command: {e}"),
            data: None,
        });
    }

    let timeout = match method {
        "capture.screenshot" => Duration::from_secs(8),
        "model.render_sheet" => Duration::from_secs(30),
        _ => Duration::from_secs(5),
    };

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(result)) => {
            if let Some(err) = result.error {
                Err(JsonRpcError {
                    code: OPERATION_FAILED,
                    message: err,
                    data: None,
                })
            } else {
                Ok(result.result.unwrap_or(Value::Null))
            }
        }
        Ok(Err(_)) => {
            Err(JsonRpcError {
                code: INTERNAL_ERROR,
                message: "Bridge response channel closed".into(),
                data: None,
            })
        }
        Err(_) => {
            ctx.pending.cancel(&request_id);
            let message = if method == "capture.screenshot" {
                "CAPTURE_SCREENSHOT_FAILED: frontend did not finish capture_screenshot within 8s. The file viewer or browser tab may have been closed, hidden, replaced, or left in a loading state while capture was running. Call list_file_viewer_tabs and retry with a current tabId after the viewer is idle.".into()
            } else {
                format!("Frontend bridge timed out ({}s)", timeout.as_secs())
            };
            Err(JsonRpcError {
                code: FRONTEND_TIMEOUT,
                message,
                data: None,
            })
        }
    }
}

// ── Session handlers (direct) ──

async fn handle_sessions_write(app: &tauri::AppHandle, mut params: Value) -> Result<Value, JsonRpcError> {
    let id = require_str(&params, "id")?;
    // Take ownership of the decoded payload, which can be a large paste.
    let data = match params.get_mut("data") {
        Some(Value::String(data)) => std::mem::take(data),
        _ => return Err(missing_parameter("data")),
    };
    let source = params.get("source").and_then(|v| v.as_str()).map(String::from);

    let state = app.state::<crate::pty::AppState>();
    crate::pty::write_to_session(app.clone(), state, id, data, source, None)
        .await
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

pub(crate) async fn send_command(
    app: &tauri::AppHandle,
    id: &str,
    command: &str,
) -> Result<(), String> {
    let data = if command.is_empty() {
        String::new()
    } else {
        format!("\x1b[200~{command}\x1b[201~")
    };
    let state = app.state::<crate::pty::AppState>();
    let submit = crate::pty::input::Submit::once(50);
    crate::pty::write_to_session(app.clone(), state, id.to_owned(), data, None, Some(submit)).await
}

fn handle_sessions_resize(app: &tauri::AppHandle, params: Value) -> Result<Value, JsonRpcError> {
    let id = require_str(&params, "id")?;
    let cols = require_u16(&params, "cols")?;
    let rows = require_u16(&params, "rows")?;

    crate::pty::resize_session_sync(app.state::<crate::pty::AppState>().inner(), &id, cols, rows)
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

async fn handle_sessions_detach(app: &tauri::AppHandle, params: Value) -> Result<Value, JsonRpcError> {
    let id = require_str(&params, "id")?;

    crate::pty::detach_session(app.state(), id).await
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

// ── Persistent sessions ──

fn handle_persistent_sessions_list(app: &tauri::AppHandle) -> Result<Value, JsonRpcError> {
    let result = crate::pty::list_persistent_sessions_sync(app.clone())
        .map_err(|e| op_failed(&e))?;
    serde_json::to_value(result).map_err(|e| internal(&e.to_string()))
}

fn handle_persistent_sessions_kill(app: &tauri::AppHandle, params: Value) -> Result<Value, JsonRpcError> {
    let persist_id = require_str(&params, "persistId")?;
    crate::pty::kill_persistent_session_sync(app.clone(), persist_id)
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

// ── Recordings ──

fn handle_recordings_list(app: &tauri::AppHandle) -> Result<Value, JsonRpcError> {
    let result = crate::recording::list_recordings_sync(app)
        .map_err(|e| op_failed(&e))?;
    serde_json::to_value(result).map_err(|e| internal(&e.to_string()))
}

fn handle_recordings_get(app: &tauri::AppHandle, params: Value) -> Result<Value, JsonRpcError> {
    let id = require_str(&params, "id")?;
    let entry = crate::recording::get_recording_sync(app, &id)
        .map_err(|e| op_failed(&e))?
        .ok_or_else(|| not_found("recording"))?;
    serde_json::to_value(entry).map_err(|e| internal(&e.to_string()))
}

fn handle_recordings_load(app: &tauri::AppHandle, params: Value) -> Result<Value, JsonRpcError> {
    let id = require_str(&params, "id")?;
    let decrypt = params.get("decrypt").and_then(|v| v.as_bool());
    let result = crate::recording::load_recording_sync(app, id, decrypt)
        .map_err(|e| op_failed(&e))?;
    serde_json::to_value(result).map_err(|e| internal(&e.to_string()))
}

fn handle_recordings_delete(app: &tauri::AppHandle, params: Value) -> Result<Value, JsonRpcError> {
    let id = require_str(&params, "id")?;
    crate::recording::delete_recording_sync(app, id)
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

// ── SSH ──

fn handle_ssh_list_hosts() -> Result<Value, JsonRpcError> {
    let result = crate::ssh::list_ssh_hosts_sync()
        .map_err(|e| op_failed(&e))?;
    serde_json::to_value(result).map_err(|e| internal(&e.to_string()))
}

// ── Files ──

/// Reject filesystem root (`/`, `C:\`) and sensitive user credential directories
/// (`~/.ssh`, `~/.gnupg`, `~/.aws`) as API/MCP file roots.
fn validate_api_fs_root(root: &str) -> Result<(), JsonRpcError> {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return Err(validation("root must not be empty"));
    }
    let path = std::path::Path::new(trimmed);
    let canon = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if canon.parent().is_none() {
        return Err(validation("refusing filesystem root as API file root"));
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let home_canon = std::fs::canonicalize(&home).unwrap_or_else(|_| std::path::PathBuf::from(home));
        for sensitive in [".ssh", ".gnupg", ".aws", ".agents-ui"] {
            let blocked = home_canon.join(sensitive);
            if canon == blocked || canon.starts_with(&blocked) {
                return Err(validation("refusing sensitive directory as API file root"));
            }
        }
    }
    Ok(())
}

/// Reject downloading over an existing file/symlink or into sensitive dotfiles via API.
fn validate_api_download_target(local_path: &str) -> Result<(), JsonRpcError> {
    let trimmed = local_path.trim();
    if trimmed.is_empty() {
        return Err(validation("localPath must not be empty"));
    }
    let p = std::path::Path::new(trimmed);
    if !p.is_absolute() {
        return Err(validation("localPath must be an absolute path"));
    }
    if std::fs::symlink_metadata(p).is_ok() {
        return Err(validation("refusing to overwrite existing local path via API"));
    }
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let home_canon = std::fs::canonicalize(&home).unwrap_or_else(|_| std::path::PathBuf::from(home));
        if let Some(parent) = p.parent() {
            let parent_canon = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
            for sensitive in [".ssh", ".gnupg", ".aws", ".agents-ui"] {
                let blocked = home_canon.join(sensitive);
                if parent_canon == blocked || parent_canon.starts_with(&blocked) {
                    return Err(validation("refusing to download into sensitive directory"));
                }
            }
        }
    }
    Ok(())
}

fn handle_files_list(params: Value) -> Result<Value, JsonRpcError> {
    let root = require_str(&params, "root")?;
    validate_api_fs_root(&root)?;
    let path = require_str(&params, "path")?;
    let result = crate::files::list_fs_entries_sync(root, path)
        .map_err(|e| op_failed(&e))?;
    serde_json::to_value(result).map_err(|e| internal(&e.to_string()))
}

fn handle_files_read(params: Value) -> Result<Value, JsonRpcError> {
    let root = require_str(&params, "root")?;
    validate_api_fs_root(&root)?;
    let path = require_str(&params, "path")?;
    let content = crate::files::read_text_file_sync(root, path)
        .map_err(|e| op_failed(&e))?;
    Ok(json!({ "content": content }))
}

fn handle_files_write(params: Value) -> Result<Value, JsonRpcError> {
    let root = require_str(&params, "root")?;
    validate_api_fs_root(&root)?;
    let path = require_str(&params, "path")?;
    let content = require_str(&params, "content")?;
    crate::files::write_text_file_sync(root, path, content)
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

fn handle_files_create(params: Value) -> Result<Value, JsonRpcError> {
    let root = require_str(&params, "root")?;
    validate_api_fs_root(&root)?;
    let path = require_str(&params, "path")?;
    let file_type = require_str(&params, "type")?;
    match file_type.as_str() {
        "file" => crate::files::create_file_sync(root, path)
            .map(|_| Value::Null)
            .map_err(|e| op_failed(&e)),
        "directory" => crate::files::create_directory_sync(root, path)
            .map(|_| Value::Null)
            .map_err(|e| op_failed(&e)),
        _ => Err(validation("type must be 'file' or 'directory'")),
    }
}

fn handle_files_rename(params: Value) -> Result<Value, JsonRpcError> {
    let root = require_str(&params, "root")?;
    validate_api_fs_root(&root)?;
    let path = require_str(&params, "path")?;
    let new_name = require_str(&params, "newName")?;
    let new_path = crate::files::rename_fs_entry_sync(root, path, new_name)
        .map_err(|e| op_failed(&e))?;
    Ok(json!({ "newPath": new_path }))
}

fn handle_files_delete(params: Value) -> Result<Value, JsonRpcError> {
    let root = require_str(&params, "root")?;
    validate_api_fs_root(&root)?;
    let path = require_str(&params, "path")?;
    crate::files::delete_fs_entry_sync(root, path)
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

fn handle_files_open_in_finder(params: Value) -> Result<Value, JsonRpcError> {
    let path = require_str(&params, "path")?;
    crate::file_manager::open_path_in_file_manager(path)
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

// ── SSH files ──

async fn handle_ssh_files_default_root(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let path = crate::ssh_fs::ssh_default_root(host, None).await
        .map_err(|e| op_failed(&e))?;
    Ok(json!({ "path": path }))
}

async fn handle_ssh_files_list(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let root = require_str(&params, "root")?;
    let path = require_str(&params, "path")?;
    let result = crate::ssh_fs::ssh_list_fs_entries(host, root, path, None).await
        .map_err(|e| op_failed(&e))?;
    serde_json::to_value(result).map_err(|e| internal(&e.to_string()))
}

async fn handle_ssh_files_read(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let root = require_str(&params, "root")?;
    let path = require_str(&params, "path")?;
    let content = crate::ssh_fs::ssh_read_text_file(host, root, path).await
        .map_err(|e| op_failed(&e))?;
    Ok(json!({ "content": content }))
}

async fn handle_ssh_files_write(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let root = require_str(&params, "root")?;
    let path = require_str(&params, "path")?;
    let content = require_str(&params, "content")?;
    crate::ssh_fs::ssh_write_text_file(host, root, path, content).await
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

async fn handle_ssh_files_create(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let root = require_str(&params, "root")?;
    let path = require_str(&params, "path")?;
    let file_type = require_str(&params, "type")?;
    match file_type.as_str() {
        "file" => crate::ssh_fs::ssh_create_file(host, root, path).await
            .map(|_| Value::Null)
            .map_err(|e| op_failed(&e)),
        "directory" => crate::ssh_fs::ssh_create_directory(host, root, path).await
            .map(|_| Value::Null)
            .map_err(|e| op_failed(&e)),
        _ => Err(validation("type must be 'file' or 'directory'")),
    }
}

async fn handle_ssh_files_rename(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let root = require_str(&params, "root")?;
    let path = require_str(&params, "path")?;
    let new_name = require_str(&params, "newName")?;
    let new_path = crate::ssh_fs::ssh_rename_fs_entry(host, root, path, new_name).await
        .map_err(|e| op_failed(&e))?;
    Ok(json!({ "newPath": new_path }))
}

async fn handle_ssh_files_delete(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let root = require_str(&params, "root")?;
    let path = require_str(&params, "path")?;
    crate::ssh_fs::ssh_delete_fs_entry(host, root, path).await
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

async fn handle_ssh_files_download(params: Value) -> Result<Value, JsonRpcError> {
    let host = require_str(&params, "host")?;
    let root = require_str(&params, "root")?;
    let remote_path = require_str(&params, "remotePath")?;
    let local_path = require_str(&params, "localPath")?;
    validate_api_download_target(&local_path)?;
    crate::ssh_fs::ssh_download_file(host, root, remote_path, local_path).await
        .map(|_| Value::Null)
        .map_err(|e| op_failed(&e))
}

// ── App ──

fn handle_app_info(ctx: &HandlerContext) -> Result<Value, JsonRpcError> {
    let info = crate::app_info::get_app_info(ctx.app_handle.clone());
    serde_json::to_value(info).map_err(|e| internal(&e.to_string()))
}

// ── API introspection ──

fn handle_api_methods() -> Result<Value, JsonRpcError> {
    let methods = method_catalog();
    Ok(json!({ "methods": methods }))
}

fn handle_api_describe(params: Value) -> Result<Value, JsonRpcError> {
    let method_name = require_str(&params, "method")?;
    let catalog = method_catalog();
    let info = catalog.iter().find(|m| m.name == method_name)
        .ok_or_else(|| not_found("method"))?;
    serde_json::to_value(info).map_err(|e| internal(&e.to_string()))
}

// ── Helpers ──

fn missing_parameter(key: &str) -> JsonRpcError {
    JsonRpcError {
        code: INVALID_PARAMS,
        message: format!("Missing required parameter: {key}"),
        data: None,
    }
}

fn require_str(params: &Value, key: &str) -> Result<String, JsonRpcError> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| missing_parameter(key))
}

fn require_u16(params: &Value, key: &str) -> Result<u16, JsonRpcError> {
    params
        .get(key)
        .and_then(|v| v.as_u64())
        .map(|v| v as u16)
        .ok_or_else(|| missing_parameter(key))
}

fn op_failed(msg: &str) -> JsonRpcError {
    JsonRpcError {
        code: OPERATION_FAILED,
        message: msg.to_string(),
        data: None,
    }
}

fn not_found(resource: &str) -> JsonRpcError {
    JsonRpcError {
        code: NOT_FOUND,
        message: format!("{resource} not found"),
        data: None,
    }
}

fn internal(msg: &str) -> JsonRpcError {
    JsonRpcError {
        code: INTERNAL_ERROR,
        message: msg.to_string(),
        data: None,
    }
}

fn validation(msg: &str) -> JsonRpcError {
    JsonRpcError {
        code: VALIDATION,
        message: msg.to_string(),
        data: None,
    }
}

fn uuid_v4() -> String {
    use rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    // Set version 4 and variant bits
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5],
        bytes[6], bytes[7],
        bytes[8], bytes[9],
        bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}
