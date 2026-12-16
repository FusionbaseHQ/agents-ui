use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Manages on/off state for the API and MCP servers.
pub struct ServerControl {
    api_shutdown_tx: Mutex<Option<watch::Sender<bool>>>,
    mcp_shutdown_tx: Mutex<Option<watch::Sender<bool>>>,
    pub api_running: AtomicBool,
    pub mcp_running: AtomicBool,
}

impl ServerControl {
    pub fn new() -> Self {
        Self {
            api_shutdown_tx: Mutex::new(None),
            mcp_shutdown_tx: Mutex::new(None),
            api_running: AtomicBool::new(false),
            mcp_running: AtomicBool::new(false),
        }
    }

    pub fn start_api_channel(&self) -> Option<watch::Receiver<bool>> {
        let mut guard = self
            .api_shutdown_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.api_running.load(Ordering::Acquire) {
            return None;
        }
        if let Some(existing) = guard.as_ref() {
            if !existing.is_closed() && !*existing.borrow() {
                return None;
            }
        }
        let (tx, rx) = watch::channel(false);
        *guard = Some(tx);
        Some(rx)
    }

    pub fn stop_api(&self) {
        let mut guard = self
            .api_shutdown_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(tx) = guard.take() {
            let _ = tx.send(true);
        }
    }

    pub fn mark_api_stopped(&self) {
        self.api_running.store(false, Ordering::Release);
        let mut guard = self
            .api_shutdown_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.as_ref().is_some_and(|tx| tx.is_closed() || *tx.borrow()) {
            *guard = None;
        }
    }

    pub fn start_mcp_channel(&self) -> Option<watch::Receiver<bool>> {
        let mut guard = self
            .mcp_shutdown_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.mcp_running.load(Ordering::Acquire) {
            return None;
        }
        if let Some(existing) = guard.as_ref() {
            if !existing.is_closed() && !*existing.borrow() {
                return None;
            }
        }
        let (tx, rx) = watch::channel(false);
        *guard = Some(tx);
        Some(rx)
    }

    pub fn stop_mcp(&self) {
        let mut guard = self
            .mcp_shutdown_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(tx) = guard.take() {
            let _ = tx.send(true);
        }
    }

    pub fn mark_mcp_stopped(&self) {
        self.mcp_running.store(false, Ordering::Release);
        let mut guard = self
            .mcp_shutdown_tx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.as_ref().is_some_and(|tx| tx.is_closed() || *tx.borrow()) {
            *guard = None;
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerSettings {
    pub api_enabled: bool,
    pub mcp_enabled: bool,
}

impl Default for ServerSettings {
    fn default() -> Self {
        Self {
            api_enabled: true,
            mcp_enabled: true,
        }
    }
}

fn settings_path() -> Result<std::path::PathBuf, String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .map_err(|_| "cannot determine home directory".to_string())?;
    Ok(std::path::PathBuf::from(home)
        .join(".agents-ui")
        .join("server-settings.json"))
}

pub fn load_settings() -> ServerSettings {
    let path = match settings_path() {
        Ok(p) => p,
        Err(_) => return ServerSettings::default(),
    };
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => ServerSettings::default(),
    }
}

pub fn save_settings(settings: &ServerSettings) -> Result<(), String> {
    let path = settings_path()?;
    let json = serde_json::to_string_pretty(settings).map_err(|e| format!("serialize: {e}"))?;
    crate::api_discovery::write_private_json(&path, &json)?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    pub api_running: bool,
    pub mcp_running: bool,
    pub api_enabled: bool,
    pub mcp_enabled: bool,
}

#[tauri::command]
pub async fn get_server_status(
    state: tauri::State<'_, Arc<ServerControl>>,
) -> Result<ServerStatus, String> {
    let settings = load_settings();
    Ok(ServerStatus {
        api_running: state.api_running.load(Ordering::Relaxed),
        mcp_running: state.mcp_running.load(Ordering::Relaxed),
        api_enabled: settings.api_enabled,
        mcp_enabled: settings.mcp_enabled,
    })
}

#[tauri::command]
pub async fn set_api_enabled(
    state: tauri::State<'_, Arc<ServerControl>>,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    let mut settings = load_settings();
    settings.api_enabled = enabled;
    save_settings(&settings)?;

    if enabled {
        if let Some(new_rx) = state.start_api_channel() {
            let handle = app.clone();
            let sc = state.inner().clone();
            tokio::spawn(async move {
                crate::api_server::start_api_server_with_shutdown(handle, new_rx, sc).await;
            });
        }
    } else {
        state.stop_api();
    }

    Ok(())
}

#[tauri::command]
pub async fn set_mcp_enabled(
    state: tauri::State<'_, Arc<ServerControl>>,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    let mut settings = load_settings();
    settings.mcp_enabled = enabled;
    save_settings(&settings)?;

    if enabled {
        if let Some(new_rx) = state.start_mcp_channel() {
            let handle = app.clone();
            let sc = state.inner().clone();
            tokio::spawn(async move {
                crate::mcp_server::start_mcp_server_with_shutdown(handle, new_rx, sc).await;
            });
        }
    } else {
        state.stop_mcp();
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::ServerControl;
    use std::sync::atomic::Ordering;

    #[test]
    fn restart_channels_retain_live_sender_and_support_repeated_toggle() {
        let sc = ServerControl::new();

        let mut rx1 = sc.start_api_channel().expect("initial api start succeeds");
        assert!(!rx1.has_changed().unwrap());
        assert!(sc.start_api_channel().is_none(), "duplicate start is prevented");

        sc.api_running.store(true, Ordering::Release);
        sc.stop_api();
        assert!(*rx1.borrow_and_update());
        drop(rx1);
        sc.mark_api_stopped();

        let mut rx2 = sc.start_api_channel().expect("re-enable api succeeds");
        assert!(!*rx2.borrow(), "re-enabled channel must not be immediately closed or signaled");
        assert!(!rx2.has_changed().unwrap());

        sc.stop_api();
        assert!(*rx2.borrow_and_update());

        let mut mrx = sc.start_mcp_channel().expect("mcp start succeeds");
        assert!(!*mrx.borrow());
        sc.stop_mcp();
        assert!(*mrx.borrow_and_update());
    }
}
