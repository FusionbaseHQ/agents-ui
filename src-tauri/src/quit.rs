//! Closing the window and quitting the app without losing running sessions.
//!
//! On macOS closing the main window only hides it: sessions keep running, and
//! the Dock icon or the tray brings the window back. Quitting (⌘Q, the tray's
//! Quit, or closing the window on other platforms) flushes pending state and
//! checks for unsaved files before ending sessions. The Dock's Quit and logout/shutdown go through AppKit's
//! terminate:, which can't be held up, so those exit without asking.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Emitter, ExitRequestApi, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::pty;
use crate::vnc::VncState;

/// Set once the user confirmed, so the second exit request goes through.
static QUIT_CONFIRMED: AtomicBool = AtomicBool::new(false);
/// One editor check or confirmation at a time, even on repeated ⌘Q.
static QUIT_DIALOG_OPEN: AtomicBool = AtomicBool::new(false);
static NEXT_REQUEST: AtomicU32 = AtomicU32::new(1);
static PENDING_CHECK: AtomicU32 = AtomicU32::new(0);

pub fn on_main_window_close(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let Some(window) = app.get_window("main") else {
            return;
        };
        // Hiding a full-screen window would leave its empty Space behind; hide
        // the app instead (like ⌘H), which the Dock icon also undoes.
        if window.is_fullscreen().unwrap_or(false) {
            let _ = app.hide();
        } else {
            let _ = window.hide();
        }
    }
    #[cfg(not(target_os = "macos"))]
    app.exit(0);
}

pub fn on_exit_requested(app: &AppHandle, code: Option<i32>, api: &ExitRequestApi) {
    if code == Some(tauri::RESTART_EXIT_CODE) || QUIT_CONFIRMED.load(Ordering::Acquire) {
        return;
    }
    api.prevent_exit();
    if QUIT_DIALOG_OPEN.swap(true, Ordering::AcqRel) {
        return;
    }
    let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed).max(1);
    PENDING_CHECK.store(request, Ordering::Release);
    let sent = app
        .get_webview_window("main")
        .is_some_and(|window| window.emit("prepare-quit", request).is_ok());
    // An unresponsive page must neither strand Quit nor silently discard
    // pending changes. The first matching reply or timeout wins.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if sent {
            tokio::time::sleep(Duration::from_secs(4)).await;
        }
        finish_check(&handle, request, false, true);
    });
}

#[tauri::command]
pub fn finish_quit_check(window: WebviewWindow, request: u32, unsaved: bool, save_failed: bool) {
    if window.label() == "main" {
        finish_check(window.app_handle(), request, unsaved, save_failed);
    }
}

fn accept_reply(pending: &AtomicU32, request: u32) -> bool {
    request != 0
        && pending
            .compare_exchange(request, 0, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
}

fn finish_check(app: &AppHandle, request: u32, unsaved: bool, save_failed: bool) {
    if !accept_reply(&PENDING_CHECK, request) {
        return;
    }
    let (ended, persistent) = pty::quit_session_counts(&app.state::<pty::AppState>());
    let vnc_count = app
        .try_state::<VncState>()
        .map(|s| s.active_bridge_count())
        .unwrap_or(0);
    let Some(message) = quit_message(ended, persistent, vnc_count, unsaved, save_failed) else {
        QUIT_CONFIRMED.store(true, Ordering::Release);
        app.exit(0);
        return;
    };

    // The window may be hidden after a tray action.
    crate::tray::show_main_window(app);
    let handle = app.clone();
    let quit_label = if unsaved {
        "Discard and quit"
    } else if save_failed {
        "Quit anyway"
    } else {
        "Quit"
    };
    app.dialog()
        .message(message)
        .title("Quit Agents UI?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            quit_label.to_string(),
            "Cancel".to_string(),
        ))
        .show(move |quit| {
            if quit {
                QUIT_CONFIRMED.store(true, Ordering::Release);
                handle.exit(0);
            } else {
                QUIT_DIALOG_OPEN.store(false, Ordering::Release);
            }
        });
}

fn quit_message(
    ended: usize,
    persistent: usize,
    vnc_count: usize,
    unsaved: bool,
    save_failed: bool,
) -> Option<String> {
    let mut messages = Vec::new();
    if unsaved {
        messages.push("Quitting will discard unsaved file edits, including edits in hidden windows. Cancel to save them first.".to_string());
    }
    if save_failed {
        messages
            .push("Agents UI could not confirm that all workspace changes were saved.".to_string());
    }
    let sessions = match (ended, vnc_count) {
        (0, 0) => String::new(),
        (0, 1) => "Quitting disconnects 1 active VNC remote desktop session.".to_string(),
        (0, n) => format!("Quitting disconnects {n} active VNC remote desktop sessions."),
        (1, 0) => {
            "Quitting closes 1 terminal session and stops anything running in it.".to_string()
        }
        (n, 0) => {
            format!("Quitting closes {n} terminal sessions and stops anything running in them.")
        }
        (t, v) => format!(
            "Quitting closes {t} terminal {} and disconnects {v} VNC {}.",
            if t == 1 { "session" } else { "sessions" },
            if v == 1 { "session" } else { "sessions" },
        ),
    };
    if !sessions.is_empty() {
        messages.push(sessions);
    }
    if messages.is_empty() {
        return None;
    }
    if persistent > 0 {
        messages.push("Persistent terminals keep running.".into());
    }
    Some(messages.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_matching_quit_attempt_can_complete_once() {
        let pending = AtomicU32::new(9);
        assert!(!accept_reply(&pending, 0));
        assert!(!accept_reply(&pending, 8));
        assert!(accept_reply(&pending, 9));
        assert!(!accept_reply(&pending, 9));
        pending.store(10, Ordering::Release);
        assert!(!accept_reply(&pending, 9));
        assert!(accept_reply(&pending, 10));
    }

    #[test]
    fn no_terminal_is_required_to_protect_unsaved_edits_or_a_stalled_save() {
        assert!(quit_message(0, 0, 0, false, false).is_none());
        assert!(quit_message(0, 2, 0, false, false).is_none());
        assert!(quit_message(0, 0, 0, true, false)
            .unwrap()
            .contains("unsaved file edits"));
        assert!(quit_message(0, 0, 0, false, true)
            .unwrap()
            .contains("could not confirm"));
        let message = quit_message(2, 1, 1, true, true).unwrap();
        for detail in [
            "unsaved",
            "could not confirm",
            "2 terminal sessions",
            "1 VNC session",
            "keep running",
        ] {
            assert!(message.contains(detail), "{detail}");
        }
    }
}
