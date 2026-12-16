use tauri::{AppHandle, Manager};

const REQUEST_ID_PREFIX: &str = "agents-ui-attn:";

/// Sanitize and bound notification text (strip control characters except space).
fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

fn sanitize_session_id(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|ch| !ch.is_control())
        .take(128)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Session ids start again at 0 on every launch, while macOS keeps delivered
/// notifications. Tag each one so a click cannot open a later run's session.
fn launch_id() -> u128 {
    static LAUNCH: std::sync::OnceLock<u128> = std::sync::OnceLock::new();
    *LAUNCH.get_or_init(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos())
    })
}

fn build_notification_request_id(launch: u128, nonce: u64, session_id: Option<&str>) -> String {
    match session_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sid) => format!("{REQUEST_ID_PREFIX}{launch}-{nonce}:{sid}"),
        None => format!("{REQUEST_ID_PREFIX}{launch}-{nonce}"),
    }
}

fn parse_session_id_from_request_id(launch: u128, request_id: &str) -> Option<String> {
    let rest = request_id.strip_prefix(REQUEST_ID_PREFIX)?;
    let (tag, sid) = rest.split_once(':')?;
    if tag.split_once('-')?.0 != launch.to_string() {
        return None;
    }
    let trimmed = sid.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Initialize platform notification handling (on macOS, installs the
/// `UNUserNotificationCenterDelegate` when running inside a `.app` bundle).
pub fn init(app: AppHandle) {
    #[cfg(target_os = "macos")]
    macos_notifications::init(app);

    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Send an OS desktop notification. On macOS inside a packaged `.app` bundle,
/// uses native `UNUserNotificationCenter` so notifications display the Agents UI
/// app icon and clicking them activates the app & session. Only unbundled
/// debug builds can use AppleScript, which has a different sender icon.
#[tauri::command]
pub async fn send_desktop_notification(
    title: String,
    body: String,
    subtitle: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    let title = sanitize_notification_text(&title, 120);
    let body = sanitize_notification_text(&body, 280);
    let subtitle = subtitle
        .as_deref()
        .map(|s| sanitize_notification_text(s, 120))
        .unwrap_or_default();
    let session_id = session_id.as_deref().and_then(sanitize_session_id);
    if title.is_empty() && body.is_empty() {
        return Ok(());
    }

    tauri::async_runtime::spawn_blocking(move || {
        send_desktop_notification_sync(&title, &body, &subtitle, session_id.as_deref())
    })
    .await
    .map_err(|e| format!("notification task failed: {e}"))?
}

fn send_desktop_notification_sync(
    title: &str,
    body: &str,
    subtitle: &str,
    session_id: Option<&str>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        macos_notifications::send(title, body, subtitle, session_id)
    }

    #[cfg(target_os = "linux")]
    {
        use std::process::{Command, Stdio};
        let _ = (subtitle, session_id);
        let _ = Command::new("notify-send")
            .arg("--")
            .arg(title)
            .arg(body)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (title, body, subtitle, session_id);
        Ok(())
    }
}

/// Update the application Dock / taskbar badge count (`0` clears the badge).
#[tauri::command]
pub fn set_dock_badge(app: AppHandle, count: u32) -> Result<(), String> {
    let Some(window) = app.get_window("main") else {
        return Ok(());
    };
    #[cfg(target_os = "macos")]
    {
        let label = if count == 0 {
            None
        } else if count > 99 {
            Some("99+".to_string())
        } else {
            Some(count.to_string())
        };
        let _ = window.set_badge_label(label);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let badge = if count == 0 { None } else { Some(count as i64) };
        let _ = window.set_badge_count(badge);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod macos_notifications {
    use super::{build_notification_request_id, launch_id, parse_session_id_from_request_id};
    use block2::{Block, RcBlock};
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject, Bool, NSObject};
    use objc2::{class, define_class, msg_send, AllocAnyThread, ClassType, DefinedClass};
    use objc2_foundation::{NSError, NSObjectProtocol, NSString};
    use std::ffi::c_char;
    use std::panic::AssertUnwindSafe;
    #[cfg(debug_assertions)]
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use tauri::{AppHandle, Emitter};

    #[link(name = "UserNotifications", kind = "framework")]
    extern "C" {}

    extern "C" {
        fn objc_getProtocol(name: *const c_char) -> *const AnyObject;
        fn class_addProtocol(cls: *const AnyClass, protocol: *const AnyObject) -> Bool;
    }

    const EVENT_ATTENTION_NOTIFICATION_CLICK: &str = "attention-notification-click";
    /// `UNAuthorizationOptionBadge | UNAuthorizationOptionSound | UNAuthorizationOptionAlert`
    const AUTH_OPTIONS: usize = (1 << 0) | (1 << 1) | (1 << 2);
    /// `UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound`
    const FOREGROUND_PRESENTATION_OPTIONS: usize = (1 << 4) | (1 << 3) | (1 << 1);

    static DELEGATE_INSTALLED: AtomicBool = AtomicBool::new(false);
    static NEXT_NOTIFICATION_NONCE: AtomicU64 = AtomicU64::new(1);

    #[derive(serde::Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    struct NotificationClickPayload {
        session_id: Option<String>,
    }

    struct NotificationDelegateIvars {
        app: AppHandle,
    }

    define_class!(
        // SAFETY: NSObject has no subclassing requirements. The delegate holds
        // an owned AppHandle and is leaked intentionally because
        // UNUserNotificationCenter.delegate is a weak Objective-C property.
        #[unsafe(super(NSObject))]
        #[ivars = NotificationDelegateIvars]
        struct AgentsUiNotificationDelegate;

        impl AgentsUiNotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &AnyObject,
                _notification: &AnyObject,
                completion_handler: &Block<dyn Fn(usize)>,
            ) {
                let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    let _ = objc2::exception::catch(AssertUnwindSafe(|| {
                        completion_handler.call((FOREGROUND_PRESENTATION_OPTIONS,));
                    }));
                }));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &AnyObject,
                response: &AnyObject,
                completion_handler: &Block<dyn Fn()>,
            ) {
                let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    let _ = objc2::exception::catch(AssertUnwindSafe(|| {
                        let session_id = autoreleasepool(|_| unsafe {
                            let notification: *mut AnyObject = msg_send![response, notification];
                            if notification.is_null() {
                                return None;
                            }
                            let request: *mut AnyObject = msg_send![notification, request];
                            if request.is_null() {
                                return None;
                            }
                            let identifier: Option<Retained<NSString>> =
                                msg_send![request, identifier];
                            identifier
                                .map(|id| id.to_string())
                                .and_then(|id| parse_session_id_from_request_id(launch_id(), &id))
                        });

                        let app = &self.ivars().app;
                        crate::tray::show_main_window(app);
                        let _ = app.emit(
                            EVENT_ATTENTION_NOTIFICATION_CLICK,
                            NotificationClickPayload { session_id },
                        );
                    }));
                }));

                let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                    let _ = objc2::exception::catch(AssertUnwindSafe(|| {
                        completion_handler.call(());
                    }));
                }));
            }
        }

        unsafe impl NSObjectProtocol for AgentsUiNotificationDelegate {}
    );

    impl AgentsUiNotificationDelegate {
        fn new(app: AppHandle) -> Retained<Self> {
            let delegate = Self::alloc().set_ivars(NotificationDelegateIvars { app });
            unsafe { msg_send![super(delegate), init] }
        }
    }

    /// Returns `true` only when executing inside a packaged macOS `.app` bundle
    /// with a non-empty `CFBundleIdentifier`. Calling
    /// `[UNUserNotificationCenter currentNotificationCenter]` from an unbundled
    /// binary (such as `cargo test` or `tauri dev`) throws
    /// `NSInternalInconsistencyException`.
    pub(super) fn is_running_in_app_bundle() -> bool {
        objc2::exception::catch(AssertUnwindSafe(|| {
            autoreleasepool(|_| unsafe {
                let main_bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
                if main_bundle.is_null() {
                    return false;
                }
                let bundle_id: Option<Retained<NSString>> =
                    msg_send![main_bundle, bundleIdentifier];
                let bundle_path: Option<Retained<NSString>> = msg_send![main_bundle, bundlePath];
                let has_id = bundle_id
                    .as_ref()
                    .is_some_and(|id| !id.to_string().trim().is_empty());
                let is_app_bundle = bundle_path
                    .as_ref()
                    .is_some_and(|path| path.to_string().ends_with(".app"));
                has_id && is_app_bundle
            })
        }))
        .unwrap_or(false)
    }

    pub(super) fn init(app: AppHandle) {
        if !is_running_in_app_bundle() {
            return;
        }
        if DELEGATE_INSTALLED.swap(true, Ordering::SeqCst) {
            return;
        }

        let _ = objc2::exception::catch(AssertUnwindSafe(|| {
            autoreleasepool(|_| unsafe {
                let proto = objc_getProtocol(c"UNUserNotificationCenterDelegate".as_ptr());
                if !proto.is_null() {
                    let _ = class_addProtocol(
                        <AgentsUiNotificationDelegate as ClassType>::class(),
                        proto,
                    );
                }

                let center: *mut AnyObject =
                    msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
                if center.is_null() {
                    return;
                }
                let delegate = AgentsUiNotificationDelegate::new(app);
                let _: () = msg_send![center, setDelegate: &*delegate];
                // Keep the delegate alive for the lifetime of the app because
                // UNUserNotificationCenter.delegate is a weak reference.
                std::mem::forget(delegate);
            });
        }));
    }

    #[cfg(debug_assertions)]
    fn send_osascript_notification(title: &str, body: &str, subtitle: &str) -> Result<(), String> {
        let script = if subtitle.is_empty() {
            "on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run"
        } else {
            "on run argv\n  display notification (item 2 of argv) with title (item 1 of argv) subtitle (item 3 of argv)\nend run"
        };
        let mut cmd = Command::new("/usr/bin/osascript");
        cmd.arg("-e").arg(script).arg("--").arg(title).arg(body);
        if !subtitle.is_empty() {
            cmd.arg(subtitle);
        }
        let _ = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        Ok(())
    }

    // macOS supplies the icon from the sender's bundle. Reuse the same native
    // request (including its click target) on a transient delivery failure.
    fn submit_notification(request: &Retained<AnyObject>, may_retry: bool) {
        let center: *mut AnyObject = unsafe {
            msg_send![class!(UNUserNotificationCenter), currentNotificationCenter]
        };
        if center.is_null() {
            eprintln!("macOS notification center unavailable");
            return;
        }

        let retry = may_retry.then(|| request.clone());
        let completion = RcBlock::new(move |error: *mut NSError| {
            if error.is_null() {
                return;
            }
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                let _ = objc2::exception::catch(AssertUnwindSafe(|| {
                    if let Some(request) = &retry {
                        autoreleasepool(|_| submit_notification(request, false));
                    } else {
                        eprintln!("macOS notification delivery failed after retry");
                    }
                }));
            }));
        });
        unsafe {
            let _: () = msg_send![
                center,
                addNotificationRequest: &**request,
                withCompletionHandler: &*completion
            ];
        }
    }

    pub(super) fn send(
        title: &str,
        body: &str,
        subtitle: &str,
        session_id: Option<&str>,
    ) -> Result<(), String> {
        if !is_running_in_app_bundle() {
            #[cfg(debug_assertions)]
            return send_osascript_notification(title, body, subtitle);
            #[cfg(not(debug_assertions))]
            return Err("macOS notifications require the Agents UI app bundle".into());
        }

        let title_owned = title.to_string();
        let body_owned = body.to_string();
        let subtitle_owned = subtitle.to_string();
        let session_id_owned = session_id.map(str::to_string);

        let dispatched = objc2::exception::catch(AssertUnwindSafe(|| {
            autoreleasepool(|_| unsafe {
                let center: *mut AnyObject =
                    msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
                if center.is_null() {
                    return false;
                }

                let auth_completion = RcBlock::new(move |granted: Bool, error: *mut NSError| {
                    let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                        let _ = objc2::exception::catch(AssertUnwindSafe(|| {
                            autoreleasepool(|_| {
                                if !error.is_null() {
                                    eprintln!("macOS notification authorization failed");
                                    return;
                                }
                                if !granted.as_bool() {
                                    // User explicitly disabled notifications in System Settings.
                                    return;
                                }

                                let content: Retained<AnyObject> =
                                    msg_send![class!(UNMutableNotificationContent), new];
                                let ns_title = NSString::from_str(&title_owned);
                                let _: () = msg_send![&*content, setTitle: &*ns_title];
                                if !subtitle_owned.is_empty() {
                                    let ns_sub = NSString::from_str(&subtitle_owned);
                                    let _: () = msg_send![&*content, setSubtitle: &*ns_sub];
                                }
                                let ns_body = NSString::from_str(&body_owned);
                                let _: () = msg_send![&*content, setBody: &*ns_body];
                                let sound: *mut AnyObject =
                                    msg_send![class!(UNNotificationSound), defaultSound];
                                if !sound.is_null() {
                                    let _: () = msg_send![&*content, setSound: sound];
                                }

                                let nonce = NEXT_NOTIFICATION_NONCE.fetch_add(1, Ordering::Relaxed);
                                let req_id = build_notification_request_id(
                                    launch_id(),
                                    nonce,
                                    session_id_owned.as_deref(),
                                );
                                let ns_req_id = NSString::from_str(&req_id);
                                let trigger: *mut AnyObject = std::ptr::null_mut();
                                let request: Option<Retained<AnyObject>> = msg_send![
                                    class!(UNNotificationRequest),
                                    requestWithIdentifier: &*ns_req_id,
                                    content: &*content,
                                    trigger: trigger
                                ];
                                if let Some(request) = request {
                                    submit_notification(&request, true);
                                } else {
                                    eprintln!("macOS notification request unavailable");
                                }
                            });
                        }));
                    }));
                });

                let _: () = msg_send![
                    center,
                    requestAuthorizationWithOptions: AUTH_OPTIONS,
                    completionHandler: &*auth_completion
                ];
                true
            })
        }))
        .unwrap_or(false);

        if !dispatched {
            return Err("macOS notification center unavailable".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_control_chars_and_bounds_length() {
        let cleaned = sanitize_notification_text("Hello\n\r\t\"World\"\x07", 20);
        assert_eq!(cleaned, "Hello \"World\"");
        let long = "a".repeat(200);
        assert_eq!(sanitize_notification_text(&long, 50).len(), 50);
    }

    #[test]
    fn notification_identifier_round_trips_session_id() {
        let with_sid = build_notification_request_id(900, 42, Some("sess:abc-123"));
        assert_eq!(with_sid, "agents-ui-attn:900-42:sess:abc-123");
        assert_eq!(
            parse_session_id_from_request_id(900, &with_sid).as_deref(),
            Some("sess:abc-123")
        );
        assert_eq!(parse_session_id_from_request_id(901, &with_sid), None, "sent by another launch");
        assert_eq!(parse_session_id_from_request_id(900, "agents-ui-attn:42:3"), None, "older format");

        let without_sid = build_notification_request_id(900, 7, None);
        assert_eq!(without_sid, "agents-ui-attn:900-7");
        assert_eq!(parse_session_id_from_request_id(900, &without_sid), None);
        assert_eq!(parse_session_id_from_request_id(900, "unrelated-id"), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn unbundled_test_binary_reports_not_in_app_bundle() {
        assert!(!macos_notifications::is_running_in_app_bundle());
    }

    #[cfg(all(target_os = "macos", not(debug_assertions)))]
    #[test]
    fn release_requires_the_app_identity_for_notifications() {
        assert!(!macos_notifications::is_running_in_app_bundle());
        let error = macos_notifications::send("Agents UI", "Test", "", None).unwrap_err();
        assert!(error.contains("app bundle"));
    }
}
