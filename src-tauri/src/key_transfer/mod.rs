//! Send an SSH private key to the Agents UI iPhone app with QR codes only:
//! no network, Bluetooth or cloud. See docs/IPHONE_KEY_TRANSFER.md.
//!
//! Flow: the user picks a key and a one-time password; the Mac shows a
//! pairing code (QR 1); the iPhone scans it and shows a 10-character code;
//! the user types that code here; the Mac shows the encrypted key (QR 2..n),
//! which only the iPhone (with the code) and the password can decrypt.
//!
//! Nothing from this process is stored: the password, codes and key copy live
//! in memory only and are wiped when the transfer ends, is cancelled or
//! expires. Key material never reaches the web view. The window is excluded
//! from screenshots and screen sharing while codes are visible.

#[cfg(target_os = "macos")]
mod crypto;
#[cfg(target_os = "macos")]
mod keyfile;
#[cfg(target_os = "macos")]
mod protocol;
#[cfg(target_os = "macos")]
mod qr;

use serde::Serialize;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeyTransferKey {
    pub path: String,
    pub name: String,
    pub algorithm: String,
    pub fingerprint: String,
    pub passphrase_protected: bool,
    pub problem: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyTransferPairing {
    pub qr_svg: String,
    pub expires_in_secs: u64,
    pub key: KeyTransferKey,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyTransferCodes {
    pub qr_svgs: Vec<String>,
    pub expires_in_secs: u64,
}

pub const EXPIRED_EVENT: &str = "key-transfer-expired";

#[cfg(target_os = "macos")]
mod imp {
    use super::crypto::{pbkdf2_sha256, random_array, wipe_string, SecretBytes};
    use super::keyfile::{self, KeySummary};
    use super::protocol;
    use super::{qr, KeyTransferCodes, KeyTransferKey, KeyTransferPairing, EXPIRED_EVENT};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use tauri::{Emitter, WebviewWindow};

    const PBKDF2_ITERATIONS: u32 = 600_000;
    /// How long the pairing code is valid, and then how long the key codes show.
    const STEP_LIFETIME: Duration = Duration::from_secs(180);
    const MIN_PASSWORD_CHARACTERS: usize = 12;
    const MAX_PASSWORD_BYTES: usize = 1024;

    struct Session {
        timer: u64,
        deadline: Instant,
        id: [u8; 16],
        secret: SecretBytes,
        password_key: SecretBytes,
        key_binary: SecretBytes,
        label: String,
    }

    static SESSION: Mutex<Option<Session>> = Mutex::new(None);
    static TIMERS: AtomicU64 = AtomicU64::new(0);

    impl From<KeySummary> for KeyTransferKey {
        fn from(summary: KeySummary) -> Self {
            Self {
                path: summary.path,
                name: summary.name,
                algorithm: summary.algorithm,
                fingerprint: summary.fingerprint,
                passphrase_protected: summary.passphrase_protected,
                problem: summary.problem,
            }
        }
    }

    fn lock() -> std::sync::MutexGuard<'static, Option<Session>> {
        // A panic while holding the lock cannot leave secrets in an unsafe
        // state (they are wiped on drop), so recover from poisoning.
        SESSION
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Wipes any session and restores normal screen capture for the window.
    fn end_session(window: &WebviewWindow) {
        lock().take();
        let _ = window.set_content_protected(false);
    }

    fn schedule_expiry(window: WebviewWindow, timer: u64) {
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(STEP_LIFETIME).await;
            let expired = {
                let mut guard = lock();
                if guard.as_ref().is_some_and(|session| session.timer == timer) {
                    guard.take();
                    true
                } else {
                    false
                }
            };
            if expired {
                let _ = window.set_content_protected(false);
                let _ = window.emit(EXPIRED_EVENT, ());
            }
        });
    }

    pub fn list_keys() -> Vec<KeyTransferKey> {
        keyfile::list_keys().into_iter().map(Into::into).collect()
    }

    pub fn inspect_key(path: &str) -> Result<KeyTransferKey, String> {
        let path = keyfile::resolve_path(path)?;
        Ok(keyfile::read_key_file(&path)?.summary.into())
    }

    pub fn start(
        window: WebviewWindow,
        path: String,
        password: String,
    ) -> Result<KeyTransferPairing, String> {
        let password = SecretBytes::new(password.into_bytes());
        let characters = std::str::from_utf8(password.as_slice())
            .map(|text| text.chars().count())
            .unwrap_or(0);
        if characters < MIN_PASSWORD_CHARACTERS {
            return Err(format!(
                "Use a password of at least {MIN_PASSWORD_CHARACTERS} characters."
            ));
        }
        if password.len() > MAX_PASSWORD_BYTES || password.as_slice().contains(&0) {
            return Err("This password can't be used.".to_string());
        }
        let key = keyfile::read_key_file(&keyfile::resolve_path(&path)?)?;
        if let Some(problem) = key.summary.problem.clone() {
            return Err(problem);
        }
        let id: [u8; 16] = random_array();
        let secret = SecretBytes::random(32);
        let salt: [u8; 16] = random_array();
        let password_key = pbkdf2_sha256(password.as_slice(), &salt, PBKDF2_ITERATIONS, 32)?;
        drop(password);
        let created_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "The Mac clock is not set.")?
            .as_secs();
        let text = protocol::session_text(&protocol::SessionParams {
            id: &id,
            secret: secret.as_slice(),
            salt: &salt,
            iterations: PBKDF2_ITERATIONS,
            created_at,
            lifetime_secs: STEP_LIFETIME.as_secs() as u16,
        });
        let svg = qr::svg(&text);
        wipe_string(text);
        let svg = svg?;

        window.set_content_protected(true).map_err(|_| {
            "Could not hide this window from screen capture, so the code was not shown.".to_string()
        })?;
        let timer = TIMERS.fetch_add(1, Ordering::SeqCst) + 1;
        *lock() = Some(Session {
            timer,
            deadline: Instant::now() + STEP_LIFETIME,
            id,
            secret,
            password_key,
            label: keyfile::transfer_label(&key.summary.name),
            key_binary: key.binary,
        });
        schedule_expiry(window, timer);
        Ok(KeyTransferPairing {
            qr_svg: svg,
            expires_in_secs: STEP_LIFETIME.as_secs(),
            key: key.summary.into(),
        })
    }

    pub fn show_key(window: WebviewWindow, code: String) -> Result<KeyTransferCodes, String> {
        let normalized = protocol::normalize_code(&code);
        wipe_string(code);
        let code = normalized?;
        let mut guard = lock();
        let session = guard
            .as_mut()
            .ok_or("This transfer has ended. Start again.")?;
        if Instant::now() >= session.deadline {
            guard.take();
            drop(guard);
            let _ = window.set_content_protected(false);
            return Err("This transfer has expired. Start again.".to_string());
        }
        let transfer_key = protocol::derive_key(
            session.password_key.as_slice(),
            session.secret.as_slice(),
            code.as_slice(),
            &session.id,
        )?;
        let nonce: [u8; 12] = random_array();
        let frames = protocol::key_frames(
            transfer_key.as_slice(),
            &session.id,
            &nonce,
            &session.label,
            session.key_binary.as_slice(),
        )?;
        let svgs = frames
            .iter()
            .map(|frame| qr::svg(frame))
            .collect::<Result<Vec<_>, _>>()?;
        // The key codes stay up for one more step; a mistyped code can be
        // re-entered in that time, so the session keeps its inputs until then.
        let timer = TIMERS.fetch_add(1, Ordering::SeqCst) + 1;
        session.timer = timer;
        session.deadline = Instant::now() + STEP_LIFETIME;
        drop(guard);
        schedule_expiry(window, timer);
        Ok(KeyTransferCodes {
            qr_svgs: svgs,
            expires_in_secs: STEP_LIFETIME.as_secs(),
        })
    }

    pub fn cancel(window: WebviewWindow) {
        end_session(&window);
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::{KeyTransferCodes, KeyTransferKey, KeyTransferPairing};
    use tauri::WebviewWindow;
    const UNAVAILABLE: &str = "Sending keys to iPhone is available on macOS only.";
    pub fn list_keys() -> Vec<KeyTransferKey> {
        Vec::new()
    }
    pub fn inspect_key(_: &str) -> Result<KeyTransferKey, String> {
        Err(UNAVAILABLE.to_string())
    }
    pub fn start(_: WebviewWindow, _: String, _: String) -> Result<KeyTransferPairing, String> {
        Err(UNAVAILABLE.to_string())
    }
    pub fn show_key(_: WebviewWindow, _: String) -> Result<KeyTransferCodes, String> {
        Err(UNAVAILABLE.to_string())
    }
    pub fn cancel(_: WebviewWindow) {}
}

/// OpenSSH private keys in ~/.ssh (public metadata only).
#[tauri::command]
pub fn key_transfer_list_keys() -> Vec<KeyTransferKey> {
    imp::list_keys()
}

/// Public metadata for a key file elsewhere; nothing is kept.
#[tauri::command]
pub fn key_transfer_inspect_key(path: String) -> Result<KeyTransferKey, String> {
    imp::inspect_key(&path)
}

/// Starts a transfer and returns the pairing code. The password is wiped
/// after deriving the encryption key.
#[tauri::command]
pub async fn key_transfer_start(
    window: tauri::WebviewWindow,
    path: String,
    password: String,
) -> Result<KeyTransferPairing, String> {
    tauri::async_runtime::spawn_blocking(move || imp::start(window, path, password))
        .await
        .map_err(|_| "The transfer could not be started.".to_string())?
}

/// Takes the code shown on the iPhone and returns the encrypted key codes.
#[tauri::command]
pub async fn key_transfer_show_key(
    window: tauri::WebviewWindow,
    code: String,
) -> Result<KeyTransferCodes, String> {
    tauri::async_runtime::spawn_blocking(move || imp::show_key(window, code))
        .await
        .map_err(|_| "The key codes could not be prepared.".to_string())?
}

/// Ends the transfer and wipes everything it held.
#[tauri::command]
pub fn key_transfer_cancel(window: tauri::WebviewWindow) {
    imp::cancel(window)
}
