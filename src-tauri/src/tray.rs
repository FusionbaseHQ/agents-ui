use std::sync::Mutex;
use tauri::menu::{MenuBuilder, MenuEvent, MenuItem, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{include_image, AppHandle, Emitter, Manager, State};

const RECENT_LIMIT: usize = 10;

pub struct StatusTrayState {
    tray: Option<TrayIcon>,
    recent_items: Vec<MenuItem<tauri::Wry>>,
    recent_slots: Mutex<Vec<RecentSlot>>,
    last_status: Mutex<Option<TrayStatus>>,
    working_item: Option<MenuItem<tauri::Wry>>,
    attention_item: Option<MenuItem<tauri::Wry>>,
    sessions_item: Option<MenuItem<tauri::Wry>>,
    project_item: Option<MenuItem<tauri::Wry>>,
    session_item: Option<MenuItem<tauri::Wry>>,
    recording_item: Option<MenuItem<tauri::Wry>>,
}

const TRAY_ICON: tauri::image::Image<'_> = include_image!("./icons/tray.png");
const EVENT_TRAY_MENU: &str = "tray-menu";

#[derive(Clone)]
struct TrayRecentTarget {
    project_id: String,
    persist_id: String,
}

#[derive(serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TrayRecentSessionInput {
    pub label: String,
    pub project_id: String,
    pub persist_id: String,
}

#[derive(Clone)]
struct RecentSlot {
    label: String,
    target: Option<TrayRecentTarget>,
}

impl RecentSlot {
    fn empty() -> Self {
        Self {
            label: "—".into(),
            target: None,
        }
    }

    // AppKit invalidates menu layout on set_text, even for the same string.
    // The target may still change when two terminals have identical names.
    fn update(
        &mut self,
        input: Option<&TrayRecentSessionInput>,
        set_label: impl FnOnce(&str) -> Result<(), String>,
        set_enabled: impl FnOnce(bool) -> Result<(), String>,
    ) -> Result<(), String> {
        let input = input.filter(|s| {
            !s.label.trim().is_empty()
                && !s.project_id.trim().is_empty()
                && !s.persist_id.trim().is_empty()
        });
        let Some(input) = input else {
            // Disable before clearing so a failed setter cannot leave a
            // placeholder that still activates a different terminal.
            if self.target.is_some() {
                set_enabled(false)?;
                self.target = None;
            }
            if self.label != "—" {
                set_label("—")?;
                self.label = "—".into();
            }
            return Ok(());
        };
        let label = input.label.trim();
        if self.label != label {
            set_label(label)?;
            self.label = label.to_owned();
        }
        if self.target.is_none() {
            set_enabled(true)?;
        }
        self.target = Some(TrayRecentTarget {
            project_id: input.project_id.trim().to_owned(),
            persist_id: input.persist_id.trim().to_owned(),
        });
        Ok(())
    }
}

struct TrayStatus {
    project: Option<String>,
    session: Option<String>,
    sessions: u32,
    recording: u32,
    working: u32,
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TrayMenuEventPayload {
    id: String,
    effect_id: Option<String>,
    project_id: Option<String>,
    persist_id: Option<String>,
}

pub(crate) fn show_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.show();
    }

    // get_window, not get_webview_window: with a browser child webview attached
    // the main window is no longer a WebviewWindow, so get_webview_window("main")
    // returns None and the tray would fail to surface the window.
    let Some(window) = app.get_window("main") else {
        return;
    };

    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

fn on_tray_click(_tray: &TrayIcon, event: TrayIconEvent) {
    let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Down,
        ..
    } = event
    else {
        return;
    };

    #[cfg(not(target_os = "macos"))]
    {
        show_main_window(_tray.app_handle());
    }
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "tray-open" => show_main_window(app),
        "tray-recover-display" => {
            show_main_window(app);
            crate::display_recovery::request_recovery(app, "native-tray-menu");
        }
        "tray-attention-next" => {
            show_main_window(app);
            let _ = app.emit(
                EVENT_TRAY_MENU,
                TrayMenuEventPayload {
                    id: "attention-next".to_string(),
                    effect_id: None,
                    project_id: None,
                    persist_id: None,
                },
            );
        }
        "tray-new-terminal" => {
            show_main_window(app);
            let _ = app.emit(
                EVENT_TRAY_MENU,
                TrayMenuEventPayload {
                    id: "new-terminal".to_string(),
                    effect_id: None,
                    project_id: None,
                    persist_id: None,
                },
            );
        }
        "tray-start-codex" => {
            show_main_window(app);
            let _ = app.emit(
                EVENT_TRAY_MENU,
                TrayMenuEventPayload {
                    id: "start-agent".to_string(),
                    effect_id: Some("codex".to_string()),
                    project_id: None,
                    persist_id: None,
                },
            );
        }
        "tray-start-claude" => {
            show_main_window(app);
            let _ = app.emit(
                EVENT_TRAY_MENU,
                TrayMenuEventPayload {
                    id: "start-agent".to_string(),
                    effect_id: Some("claude".to_string()),
                    project_id: None,
                    persist_id: None,
                },
            );
        }
        "tray-start-agy" => {
            show_main_window(app);
            let _ = app.emit(
                EVENT_TRAY_MENU,
                TrayMenuEventPayload {
                    id: "start-agent".to_string(),
                    effect_id: Some("agy".to_string()),
                    project_id: None,
                    persist_id: None,
                },
            );
        }
        id if id.starts_with("tray-recent-") => {
            let index = id
                .strip_prefix("tray-recent-")
                .and_then(|raw| raw.parse::<usize>().ok());
            let Some(index) = index else {
                return;
            };

            let state = app.state::<StatusTrayState>();
            let target = match state.recent_slots.lock() {
                Ok(slots) => slots.get(index).and_then(|slot| slot.target.clone()),
                Err(_) => None,
            };
            let Some(target) = target else {
                return;
            };

            show_main_window(app);
            let _ = app.emit(
                EVENT_TRAY_MENU,
                TrayMenuEventPayload {
                    id: "recent-session".to_string(),
                    effect_id: None,
                    project_id: Some(target.project_id),
                    persist_id: Some(target.persist_id),
                },
            );
        }
        "tray-quit" => app.exit(0),
        _ => {}
    }
}

impl StatusTrayState {
    pub fn disabled() -> Self {
        Self {
            tray: None,
            recent_items: Vec::new(),
            recent_slots: Mutex::new(vec![RecentSlot::empty(); RECENT_LIMIT]),
            last_status: Mutex::new(None),
            working_item: None,
            attention_item: None,
            sessions_item: None,
            project_item: None,
            session_item: None,
            recording_item: None,
        }
    }

    fn set_recent_sessions(&self, sessions: Vec<TrayRecentSessionInput>) -> Result<(), String> {
        if self.recent_items.is_empty() {
            return Ok(());
        }

        // Synchronous commands and menu updates run on the UI thread.
        // Never hold the click handler's mutex over a native menu call.
        let mut slots = self
            .recent_slots
            .lock()
            .map_err(|_| "state poisoned")?
            .clone();
        let result = self
            .recent_items
            .iter()
            .enumerate()
            .try_for_each(|(i, item)| {
                slots[i].update(
                    sessions.get(i),
                    |label| item.set_text(label).map_err(|e| e.to_string()),
                    |enabled| item.set_enabled(enabled).map_err(|e| e.to_string()),
                )
            });
        // Keep any successfully updated items in sync even if a later
        // menu call failed. A retry can pick up where it left off.
        *self.recent_slots.lock().map_err(|_| "state poisoned")? = slots;
        result
    }

    fn set_attention_counts(&self, waiting_count: u32, done_count: u32) -> Result<(), String> {
        if let Some(attention_item) = &self.attention_item {
            let total = waiting_count.saturating_add(done_count);
            if total == 0 {
                attention_item
                    .set_text("Attention queue: clear")
                    .map_err(|e| e.to_string())?;
                attention_item
                    .set_enabled(false)
                    .map_err(|e| e.to_string())?;
            } else {
                let label = if waiting_count > 0 && done_count > 0 {
                    format!("Jump to attention ({waiting_count} waiting · {done_count} done)")
                } else if waiting_count > 0 {
                    format!("Jump to attention ({waiting_count} waiting)")
                } else {
                    format!("Jump to attention ({done_count} done)")
                };
                attention_item.set_text(label).map_err(|e| e.to_string())?;
                attention_item
                    .set_enabled(true)
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    fn set_status(
        &self,
        working_count: u32,
        sessions_open: u32,
        active_project: Option<String>,
        active_session: Option<String>,
        recording_count: u32,
    ) -> Result<(), String> {
        let Some(tray) = &self.tray else {
            return Ok(());
        };
        let previous = self
            .last_status
            .lock()
            .map_err(|_| "state poisoned")?
            .take();
        let prev = previous.as_ref();
        let update = |item: &Option<MenuItem<tauri::Wry>>, text: String| -> Result<(), String> {
            if let Some(item) = item {
                item.set_text(text).map_err(|e| e.to_string())?;
            }
            Ok(())
        };
        if prev.is_none_or(|p| p.project != active_project) {
            let label = active_project
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("—");
            update(&self.project_item, format!("Project: {label}"))?;
        }
        if prev.is_none_or(|p| p.session != active_session) {
            let label = active_session
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("—");
            update(&self.session_item, format!("Session: {label}"))?;
        }
        let count_changed = prev.is_none_or(|p| p.sessions != sessions_open);
        let working_changed = prev.is_none_or(|p| p.working != working_count);
        if count_changed {
            update(
                &self.sessions_item,
                format!("Sessions open: {sessions_open}"),
            )?;
        }
        if prev.is_none_or(|p| p.recording != recording_count) {
            update(
                &self.recording_item,
                format!("Recordings active: {recording_count}"),
            )?;
        }
        if working_changed {
            update(
                &self.working_item,
                format!("Active terminals: {working_count}"),
            )?;
            #[cfg(not(windows))]
            {
                // An empty string explicitly clears the count when idle.
                let title = if working_count == 0 {
                    String::new()
                } else {
                    working_count.to_string()
                };
                let _ = tray.set_title(Some(title));
            }
        }
        if count_changed || working_changed {
            let tooltip = if working_count == 0 {
                format!("Agents UI — {sessions_open} sessions open")
            } else {
                format!("Agents UI — {working_count} active • {sessions_open} sessions open")
            };
            let _ = tray.set_tooltip(Some(tooltip));
        }
        *self.last_status.lock().map_err(|_| "state poisoned")? = Some(TrayStatus {
            project: active_project,
            session: active_session,
            sessions: sessions_open,
            recording: recording_count,
            working: working_count,
        });

        Ok(())
    }
}

pub fn build_status_tray(app: &AppHandle) -> Result<StatusTrayState, String> {
    let open_item = MenuItemBuilder::with_id("tray-open", "Open Agents UI")
        .build(app)
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let recover_display_item = MenuItemBuilder::with_id("tray-recover-display", "Recover display")
        .build(app)
        .map_err(|e| e.to_string())?;
    let attention_item = MenuItemBuilder::with_id("tray-attention-next", "Attention queue: clear")
        .enabled(false)
        .build(app)
        .map_err(|e| e.to_string())?;
    let new_terminal_item = MenuItemBuilder::with_id("tray-new-terminal", "New terminal")
        .build(app)
        .map_err(|e| e.to_string())?;

    let recent_header_item = MenuItemBuilder::with_id("tray-recent-header", "Recent sessions")
        .enabled(false)
        .build(app)
        .map_err(|e| e.to_string())?;
    let mut recent_items: Vec<MenuItem<tauri::Wry>> = Vec::with_capacity(RECENT_LIMIT);
    for i in 0..RECENT_LIMIT {
        let item = MenuItemBuilder::with_id(format!("tray-recent-{i}"), "—")
            .enabled(false)
            .build(app)
            .map_err(|e| e.to_string())?;
        recent_items.push(item);
    }

    let start_codex_item = MenuItemBuilder::with_id("tray-start-codex", "Start codex")
        .build(app)
        .map_err(|e| e.to_string())?;
    let start_claude_item = MenuItemBuilder::with_id("tray-start-claude", "Start claude")
        .build(app)
        .map_err(|e| e.to_string())?;
    let start_agy_item = MenuItemBuilder::with_id("tray-start-agy", "Start agy")
        .build(app)
        .map_err(|e| e.to_string())?;
    let project_item = MenuItemBuilder::with_id("tray-project", "Project: —")
        .enabled(false)
        .build(app)
        .map_err(|e| e.to_string())?;
    let session_item = MenuItemBuilder::with_id("tray-session", "Session: —")
        .enabled(false)
        .build(app)
        .map_err(|e| e.to_string())?;
    let sessions_item = MenuItemBuilder::with_id("tray-sessions", "Sessions open: 0")
        .enabled(false)
        .build(app)
        .map_err(|e| e.to_string())?;
    let recording_item = MenuItemBuilder::with_id("tray-recordings", "Recordings active: 0")
        .enabled(false)
        .build(app)
        .map_err(|e| e.to_string())?;
    let working_item = MenuItemBuilder::with_id("tray-working", "Active terminals: 0")
        .enabled(false)
        .build(app)
        .map_err(|e| e.to_string())?;
    let quit_item = MenuItemBuilder::with_id("tray-quit", "Quit")
        .build(app)
        .map_err(|e| e.to_string())?;

    let mut menu_builder = MenuBuilder::new(app).item(&open_item);
    #[cfg(target_os = "macos")]
    {
        menu_builder = menu_builder.item(&recover_display_item);
    }
    menu_builder = menu_builder
        .item(&attention_item)
        .item(&new_terminal_item)
        .separator()
        .item(&recent_header_item);

    for item in &recent_items {
        menu_builder = menu_builder.item(item);
    }

    let menu = menu_builder
        .separator()
        .item(&start_codex_item)
        .item(&start_claude_item)
        .item(&start_agy_item)
        .separator()
        .item(&project_item)
        .item(&session_item)
        .item(&sessions_item)
        .item(&recording_item)
        .item(&working_item)
        .separator()
        .item(&quit_item)
        .build()
        .map_err(|e| e.to_string())?;

    let mut tray_builder = TrayIconBuilder::with_id("agents-ui-tray")
        .icon(TRAY_ICON)
        .tooltip("Agents UI")
        .menu(&menu)
        .on_menu_event(on_menu_event)
        .on_tray_icon_event(on_tray_click)
        .show_menu_on_left_click(false);

    #[cfg(target_os = "macos")]
    {
        tray_builder = tray_builder
            .icon_as_template(true)
            .show_menu_on_left_click(true);
    }

    let tray = tray_builder.build(app).map_err(|e| e.to_string())?;

    Ok(StatusTrayState {
        tray: Some(tray),
        recent_items,
        recent_slots: Mutex::new(vec![RecentSlot::empty(); RECENT_LIMIT]),
        last_status: Mutex::new(None),
        working_item: Some(working_item),
        attention_item: Some(attention_item),
        sessions_item: Some(sessions_item),
        project_item: Some(project_item),
        session_item: Some(session_item),
        recording_item: Some(recording_item),
    })
}

#[tauri::command]
pub fn set_tray_agent_count(state: State<'_, StatusTrayState>, count: u32) -> Result<(), String> {
    state.set_status(count, 0, None, None, 0)
}

#[tauri::command]
pub fn set_tray_status(
    state: State<'_, StatusTrayState>,
    working_count: u32,
    sessions_open: u32,
    active_project: Option<String>,
    active_session: Option<String>,
    recording_count: u32,
) -> Result<(), String> {
    state.set_status(
        working_count,
        sessions_open,
        active_project,
        active_session,
        recording_count,
    )
}

#[tauri::command]
pub fn set_tray_recent_sessions(
    state: State<'_, StatusTrayState>,
    sessions: Vec<TrayRecentSessionInput>,
) -> Result<(), String> {
    state.set_recent_sessions(sessions)
}

#[tauri::command]
pub fn set_tray_attention_count(
    state: State<'_, StatusTrayState>,
    waiting_count: u32,
    done_count: u32,
) -> Result<(), String> {
    state.set_attention_counts(waiting_count, done_count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: usize) -> TrayRecentSessionInput {
        TrayRecentSessionInput {
            label: format!("Shell {id}"),
            project_id: format!("project-{}", id / 2),
            persist_id: id.to_string(),
        }
    }

    #[test]
    fn switch_only_relabels_the_changed_slots_and_keeps_equal_names_distinct() {
        let mut slots = vec![RecentSlot::empty(); RECENT_LIMIT];
        let mut rows: Vec<_> = (0..RECENT_LIMIT).map(row).collect();
        let mut apply = |rows: &[TrayRecentSessionInput]| {
            let (mut text, mut enabled) = (0, 0);
            for (i, slot) in slots.iter_mut().enumerate() {
                slot.update(
                    rows.get(i),
                    |_| {
                        text += 1;
                        Ok(())
                    },
                    |_| {
                        enabled += 1;
                        Ok(())
                    },
                )
                .unwrap();
            }
            (text, enabled)
        };
        assert_eq!(apply(&rows), (10, 10));
        rows.swap(0, 1);
        assert_eq!(apply(&rows), (2, 0));
        assert_eq!(apply(&rows), (0, 0));
        rows[0].persist_id = "reconnected".into();
        assert_eq!(apply(&rows), (0, 0));
        assert_eq!(apply(&rows[..9]), (1, 1));
        assert_eq!(slots[0].target.as_ref().unwrap().persist_id, "reconnected");
        assert!(slots[9].target.is_none());
    }

    #[test]
    fn menu_failure_leaves_click_targets_safe_for_retry() {
        let mut slot = RecentSlot::empty();
        assert!(slot
            .update(Some(&row(0)), |_| Ok(()), |_| Err("offline".into()))
            .is_err());
        assert!(slot.target.is_none());
        slot.update(Some(&row(0)), |_| panic!(), |_| Ok(()))
            .unwrap();
        assert!(slot
            .update(Some(&row(1)), |_| Err("offline".into()), |_| panic!())
            .is_err());
        assert_eq!(slot.target.as_ref().unwrap().persist_id, "0");
        assert!(slot
            .update(None, |_| Err("offline".into()), |_| Ok(()))
            .is_err());
        assert!(slot.target.is_none());
        slot.update(None, |_| Ok(()), |_| panic!()).unwrap();
        assert_eq!(slot.label, "—");
    }
}
