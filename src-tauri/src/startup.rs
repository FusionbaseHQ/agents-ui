use serde::Serialize;
use std::fs;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StartupFlags {
    pub clear_data: bool,
}

static FLAGS: OnceLock<StartupFlags> = OnceLock::new();

pub fn init_startup_flags() {
    let clear_data = std::env::args().any(|arg| arg == "--clear-data");
    let _ = FLAGS.set(StartupFlags { clear_data });
}

fn flags() -> StartupFlags {
    FLAGS
        .get()
        .cloned()
        .unwrap_or(StartupFlags { clear_data: false })
}

#[tauri::command]
pub fn get_startup_flags() -> StartupFlags {
    flags()
}

pub fn clear_app_data_if_requested(app: &AppHandle) -> Result<(), String> {
    if !flags().clear_data {
        return Ok(());
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "unknown app data dir".to_string())?;

    if dir.as_os_str().is_empty() {
        return Err("invalid app data dir".to_string());
    }

    let state = dir.join("state-v1.json");
    let state_bak = dir.join("state-v1.json.bak");
    let state_lock = dir.join("state-v1.lock");
    let legacy_tmp = dir.join("state-v1.json.tmp");
    let recordings = dir.join("recordings");

    for file in [&legacy_tmp, &state, &state_bak, &state_lock] {
        match fs::remove_file(file) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("delete failed: {e}")),
        }
    }

    // Remove any leftover atomic staging files (`.state-v1.json.stage-*`).
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if name.starts_with(".state-v1.json.stage-") {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }

    match fs::remove_dir_all(&recordings) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("delete failed: {e}")),
    }

    // Also remove persisted server settings under ~/.agents-ui/server-settings.json.
    if let Ok(home) = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")) {
        let server_settings = std::path::PathBuf::from(home)
            .join(".agents-ui")
            .join("server-settings.json");
        let _ = fs::remove_file(&server_settings);
    }

    Ok(())
}
