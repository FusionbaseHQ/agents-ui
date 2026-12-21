use serde::Serialize;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupFlags {
    pub clear_data: bool,
    pub clear_error: Option<String>,
}

pub struct Startup {
    pending_clear: AtomicBool,
    clear_error: Option<String>,
}

impl Startup {
    pub fn initialize(app: &AppHandle) -> Self {
        let reset = std::env::args_os()
            .any(|arg| arg == "--clear-data")
            .then(|| clear_app_data(app));
        Self::from_reset(reset)
    }

    fn from_reset(reset: Option<Result<(), String>>) -> Self {
        Self {
            pending_clear: AtomicBool::new(matches!(reset, Some(Ok(())))),
            clear_error: reset.and_then(Result::err),
        }
    }

    fn take_flags(&self) -> StartupFlags {
        // A replacement renderer after display sleep must never repeat an
        // earlier reset and wipe the new workspace's cache or drafts.
        StartupFlags {
            clear_data: self.pending_clear.swap(false, Ordering::AcqRel),
            clear_error: self.clear_error.clone(),
        }
    }
}

#[tauri::command]
pub fn get_startup_flags(startup: tauri::State<'_, Startup>) -> StartupFlags {
    startup.take_flags()
}

fn clear_app_data(app: &AppHandle) -> Result<(), String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_successful_reset_clears_the_web_cache_exactly_once() {
        let normal = Startup::from_reset(None);
        assert!(!normal.take_flags().clear_data);
        assert!(normal.take_flags().clear_error.is_none());
        let reset = Startup::from_reset(Some(Ok(())));
        assert!(reset.take_flags().clear_data);
        assert!(!reset.take_flags().clear_data);
        let failed = Startup::from_reset(Some(Err("busy".into())));
        assert!(!failed.take_flags().clear_data);
        assert_eq!(failed.take_flags().clear_error.as_deref(), Some("busy"));
    }
}
