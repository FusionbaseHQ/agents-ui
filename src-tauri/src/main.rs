#[cfg(all(target_os = "macos", panic = "abort"))]
compile_error!(
    "macOS builds require panic=unwind so WebKit/AppKit callback containment remains effective"
);

mod agent;
mod api_bridge;
mod api_discovery;
mod api_handlers;
mod api_server;
mod api_types;
mod app_info;
mod app_menu;
mod assets;
mod browser;
#[cfg(unix)]
mod child_pipes;
mod directory;
mod display_recovery;
mod file_manager;
mod files;
mod fs_watcher;
mod git_worktree;
// Keep the transfer protocol tests, but do not expose private-key transfer
// until pairing and cancellation have been verified with a real device.
#[cfg(test)]
mod key_transfer;
mod mcp_server;
mod mcp_tools;
mod media;
mod model;
#[cfg(target_os = "macos")]
mod native_canvas;
mod notifications;
mod persist;
mod power_assertion;
mod pty;
mod quit;
mod recording;
mod secure;
mod server_control;
mod ssh;
mod ssh_fs;
mod startup;
mod system_stats;
mod tray;
mod vnc;
mod workspace;

use agent::{
    build_agent_task_command, get_agent_terminal_command, orchestrate_ensure_dir,
    orchestrate_read_file, read_agent_session_output, register_mcp_with_agents, start_agent_prompt,
    stop_agent, write_agent_mcp_config, AgentState,
};
use api_bridge::{api_notify_state_change, api_respond, ApiEventBus, ApiPendingRequests};
use app_info::get_app_info;
use app_menu::{build_app_menu, handle_app_menu_event};
use assets::apply_text_assets;
use file_manager::{open_path_in_file_manager, open_path_in_vscode};
use files::{
    copy_fs_entry, create_directory, create_file, delete_fs_entry, list_fs_entries, probe_file,
    read_file_range, read_text_file, rename_fs_entry, search_fs_entries, write_text_file,
};
use fs_watcher::{
    shutdown_all_watchers, start_fs_watcher, stop_fs_watcher, unwatch_directory, watch_directory,
    FsWatcherState,
};
use git_worktree::{git_worktree_create, git_worktree_repo_info};
use notifications::{send_desktop_notification, set_dock_badge};
use persist::{
    list_directories, load_persisted_state, load_persisted_state_meta, save_persisted_state,
    validate_directory,
};
use pty::{
    close_session, create_session, detach_session, detect_shells, kill_persistent_session,
    list_persistent_sessions, list_sessions, rename_session, renderer_listener_ready,
    renderer_listener_ticket, renderer_listener_unavailable, resize_session,
    start_session_recording, stop_session_recording, temporary_foreground_job, write_to_session,
    AppState,
};
use recording::{delete_recording, list_recordings, load_recording};
use secure::{prepare_secure_storage, reset_secure_storage};
use server_control::{get_server_status, set_api_enabled, set_mcp_enabled, ServerControl};
use ssh::list_ssh_hosts;
use ssh_fs::{
    cancel_active_ssh_downloads_for_renderer_restart, cleanup_ssh_temp_downloads,
    default_download_directory, shutdown_all_ssh_watchers, shutdown_ssh_control_masters,
    shutdown_ssh_transfers, ssh_cancel_download, ssh_create_directory,
    ssh_create_file, ssh_default_root, ssh_delete_fs_entry, ssh_download_file,
    ssh_download_file_with_progress, ssh_download_to_temp, ssh_effective_user,
    ssh_list_fs_entries, ssh_probe_file, ssh_read_file_range, ssh_read_text_file,
    ssh_rename_fs_entry, ssh_revalidate_connection, ssh_search_fs_entries,
    ssh_stage_dropped_files, ssh_upload_file, ssh_write_text_file, start_ssh_fs_watcher,
    stop_ssh_fs_watcher, update_ssh_fs_watcher_paths, SshFsWatcherState,
};
use startup::get_startup_flags;
use std::sync::Arc;
use system_stats::{ssh_system_health_stats, system_health_stats};
use tauri::Manager;
use tray::{
    build_status_tray, set_tray_agent_count, set_tray_attention_count, set_tray_recent_sessions,
    set_tray_status,
};
use vnc::{
    vnc_cancel_auth, vnc_close_bridge, vnc_list_bridges, vnc_open_bridge, vnc_submit_credentials,
    VncState,
};

/// Raise the open-file-descriptor soft limit on Unix. The macOS default is only
/// 256, which a terminal multiplexer exhausts fast: each PTY session holds ~3
/// descriptors (master + cloned reader + writer), so a few dozen restored
/// sessions plus SSH control sockets blow past it. Once over the limit, *any*
/// new FD allocation fails with EMFILE ("Too many open files") — including
/// reading ~/.ssh/config or spawning ssh/sftp for the remote file tree, which
/// is how this surfaces. We only ever raise the soft limit, never lower it, and
/// cap it at the hard limit (65536 is well under macOS's kern.maxfilesperproc).
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn raise_fd_limit() {
    const DESIRED_SOFT: libc::rlim_t = 65_536;
    // SAFETY: getrlimit/setrlimit are simple syscalls writing into a local
    // rlimit we fully own; no aliasing or lifetime concerns.
    unsafe {
        let mut lim = libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) != 0 {
            eprintln!(
                "[fd-limit] getrlimit failed: {}",
                std::io::Error::last_os_error()
            );
            return;
        }

        // Target DESIRED_SOFT, but never exceed the hard cap (unless it reports
        // unlimited, in which case DESIRED_SOFT is the ceiling we want).
        let target = if lim.rlim_max == libc::RLIM_INFINITY {
            DESIRED_SOFT
        } else {
            DESIRED_SOFT.min(lim.rlim_max)
        };

        if lim.rlim_cur >= target {
            return; // already high enough
        }

        let new = libc::rlimit {
            rlim_cur: target,
            rlim_max: lim.rlim_max,
        };
        if libc::setrlimit(libc::RLIMIT_NOFILE, &new) != 0 {
            eprintln!(
                "[fd-limit] setrlimit to {target} failed (current soft {}): {}",
                lim.rlim_cur,
                std::io::Error::last_os_error()
            );
        }
    }
}

#[tauri::command]
fn acknowledge_display_recovery_event(generation: u64) {
    display_recovery::acknowledge_recovery_event(generation);
}

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn main() {
    // Let packaging verify the exact version shown in the UI without
    // starting the shell, opening the user's profile or creating a window.
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--version")) {
        let context = app_context();
        let package = context.package_info();
        if package.version.to_string() != env!("CARGO_PKG_VERSION") {
            eprintln!("Desktop and Rust package versions differ");
            std::process::exit(1);
        }
        println!("{} {}", package.name, package.version);
        return;
    }

    // Diagnostic mode never opens the app store, webviews, or real sessions.
    #[cfg(all(target_os = "macos", debug_assertions))]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--check-native-media")) {
        media::diagnostic();
        return;
    }
    #[cfg(all(target_os = "macos", debug_assertions))]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--benchmark-native-canvas")) {
        native_canvas::benchmark::run();
        return;
    }
    // Must run before anything opens file descriptors (PTYs, sockets, watchers).
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    raise_fd_limit();

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        // Pre-seed PATH with common directories so shell init scripts can run properly.
        // Without this, commands like `brew` or `nvm` in .zshrc may fail when
        // the app is launched from Finder (which starts with minimal PATH).
        if let Ok(current_path) = std::env::var("PATH") {
            let mut paths: Vec<&str> = current_path.split(':').collect();
            let additions = [
                "/opt/homebrew/bin",
                "/opt/homebrew/sbin",
                "/usr/local/bin",
                "/usr/local/sbin",
            ];
            for dir in additions {
                if std::path::Path::new(dir).is_dir() && !paths.contains(&dir) {
                    paths.insert(0, dir);
                }
            }
            std::env::set_var("PATH", paths.join(":"));
        }

        // Now fix_path_env can properly spawn the shell to extract full PATH.
        let _ = fix_path_env::fix();
    }
    let builder = tauri::Builder::default()
        .manage(AppState::default())
        .manage(FsWatcherState::default())
        .manage(SshFsWatcherState::default())
        .manage(ApiPendingRequests::default())
        .manage(ApiEventBus::default())
        .manage(AgentState::default())
        .manage(VncState::default())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_drag::init())
        .menu(build_app_menu)
        .on_menu_event(handle_app_menu_event);

    #[cfg(target_os = "macos")]
    let builder = builder.on_page_load(|webview, payload| {
        if webview.label() == "main" && matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
            files::picker::cancel_all();
            media::reset();
            model::reset();
            native_canvas::shutdown(webview.app_handle());
        }
    });
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if webview.label() == "main" {
                // Stop serializing PTY output into a dead JavaScript event queue.
                // Output remains available in bounded per-session replay buffers.
                pty::mark_renderer_unavailable();
                files::picker::cancel_all();
                media::reset();
                model::reset();
                native_canvas::shutdown(webview.app_handle());
                cancel_active_ssh_downloads_for_renderer_restart();
                if let Some(vnc_state) = webview.app_handle().try_state::<VncState>() {
                    vnc::handle_main_web_content_terminated(&vnc_state);
                }
                // Browser child views belong to the dead renderer's ephemeral
                // React state. Mark them terminal synchronously, then let the
                // browser worker hide/close them outside this WebKit callback.
                browser::handle_main_web_content_terminated(webview);
                display_recovery::handle_main_web_content_terminated(webview);
            } else {
                browser::handle_web_content_terminated(webview);
            }
        }));
        if result.is_err() {
            use std::io::Write as _;
            let _ = writeln!(
                std::io::stderr().lock(),
                "[web-content-recovery] Rust panic contained in process-termination callback"
            );
        }
    });

    builder
        .setup(|app| {
            #[cfg(target_os = "macos")]
            system_stats::prime_cpu();
            app.manage(startup::Startup::initialize(app.handle()));
            let tray = build_status_tray(app.handle()).unwrap_or_else(|e| {
                eprintln!("Failed to create tray icon: {e}");
                tray::StatusTrayState::disabled()
            });
            app.manage(tray);

            // Recover the main WKWebView from the post-display-sleep compositing
            // wedge that otherwise leaves the window permanently blank (macOS).
            display_recovery::start(app.handle().clone());

            // Register native macOS UNUserNotificationCenter delegate before
            // launch finishes so notifications show the Agents UI icon, present
            // while focused on another tab, and jump to the session on click.
            notifications::init(app.handle().clone());

            // Auto-caffeinate: keep the Mac awake while SSH sessions are
            // active so idle sleep doesn't drop the connections and kill
            // remote processes (macOS).
            let pty_state = app.state::<AppState>().inner().clone();
            let vnc_state = app.state::<VncState>().inner().clone();
            pty::prewarm_startup_caches(pty_state.clone());
            #[cfg(target_os = "macos")]
            native_canvas::prewarm();
            power_assertion::start(app.handle().clone(), pty_state, vnc_state);

            // Server control: create shutdown channels and read persisted settings
            let settings = server_control::load_settings();
            let sc = Arc::new(ServerControl::new());
            app.manage(sc.clone());

            // Start the external control API server (if enabled)
            if settings.api_enabled {
                if let Some(api_rx) = sc.start_api_channel() {
                    let handle = app.handle().clone();
                    let sc_api = sc.clone();
                    tauri::async_runtime::spawn(async move {
                        api_server::start_api_server_with_shutdown(handle, api_rx, sc_api).await;
                    });
                }
            }

            // Start the MCP server (if enabled)
            if settings.mcp_enabled {
                if let Some(mcp_rx) = sc.start_mcp_channel() {
                    let handle2 = app.handle().clone();
                    let sc_mcp = sc.clone();
                    tauri::async_runtime::spawn(async move {
                        mcp_server::start_mcp_server_with_shutdown(handle2, mcp_rx, sc_mcp).await;
                    });
                }
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            native_canvas::native_canvas,
            #[cfg(target_os = "macos")]
            native_canvas::native_canvas_motion,
            #[cfg(target_os = "macos")]
            native_canvas::native_canvas_pixels,
            #[cfg(target_os = "macos")]
            native_canvas::native_canvas_stream,
            workspace::workspace_metrics,
            pty::schedule_workspace,
            pty::check_workspace_sessions,
            #[cfg(target_os = "macos")]
            pty::monitor_session,
            #[cfg(target_os = "macos")]
            native_canvas::terminal::search_terminal_history,
            create_session,
            renderer_listener_ticket,
            renderer_listener_ready,
            pty::adopt_pty_sessions,
            pty::output::read_pty_output,
            pty::output::release_unclaimed_pty_output,
            renderer_listener_unavailable,
            detect_shells,
            write_to_session,
            pty::write_pty_bytes,
            resize_session,
            close_session,
            temporary_foreground_job,
            rename_session,
            detach_session,
            list_sessions,
            list_persistent_sessions,
            kill_persistent_session,
            start_session_recording,
            stop_session_recording,
            power_assertion::set_auto_caffeinate,
            acknowledge_display_recovery_event,
            get_startup_flags,
            load_persisted_state,
            load_persisted_state_meta,
            save_persisted_state,
            persist::save_workspace_selection,
            quit::finish_quit_check,
            validate_directory,
            list_directories,
            list_fs_entries,
            directory::refresh_fs_entries,
            files::open_local_folder,
            search_fs_entries,
            files::picker::scan_workspace_files,
            files::picker::cancel_workspace_scan,
            read_text_file,
            probe_file,
            read_file_range,
            media::open_media,
            media::release_media,
            media::attach_media,
            media::media_control,
            media::media_layout,
            media::media_frame,
            model::open_model,
            model::sample_model_pose,
            model::release_model,
            write_text_file,
            rename_fs_entry,
            delete_fs_entry,
            copy_fs_entry,
            create_file,
            create_directory,
            ssh_default_root,
            ssh_effective_user,
            ssh_create_file,
            ssh_create_directory,
            ssh_list_fs_entries,
            ssh_revalidate_connection,
            ssh_stage_dropped_files,
            ssh_search_fs_entries,
            ssh_read_text_file,
            ssh_probe_file,
            ssh_read_file_range,
            ssh_write_text_file,
            ssh_rename_fs_entry,
            ssh_delete_fs_entry,
            default_download_directory,
            ssh_cancel_download,
            ssh_download_file,
            ssh_download_file_with_progress,
            ssh_upload_file,
            ssh_download_to_temp,
            system_health_stats,
            ssh_system_health_stats,
            load_recording,
            list_recordings,
            delete_recording,
            prepare_secure_storage,
            reset_secure_storage,
            list_ssh_hosts,
            apply_text_assets,
            set_tray_agent_count,
            set_tray_status,
            set_tray_recent_sessions,
            open_path_in_file_manager,
            open_path_in_vscode,
            get_app_info,
            start_fs_watcher,
            stop_fs_watcher,
            watch_directory,
            unwatch_directory,
            start_ssh_fs_watcher,
            update_ssh_fs_watcher_paths,
            stop_ssh_fs_watcher,
            git_worktree_repo_info,
            git_worktree_create,
            send_desktop_notification,
            set_dock_badge,
            set_tray_attention_count,
            api_respond,
            api_notify_state_change,
            start_agent_prompt,
            stop_agent,
            get_agent_terminal_command,
            build_agent_task_command,
            write_agent_mcp_config,
            read_agent_session_output,
            orchestrate_ensure_dir,
            orchestrate_read_file,
            get_server_status,
            set_api_enabled,
            set_mcp_enabled,
            register_mcp_with_agents,
            browser::browser_open,
            browser::browser_set_bounds,
            browser::browser_hide,
            browser::browser_navigate,
            browser::browser_action,
            browser::browser_capture_screenshot,
            browser::open_screen_recording_settings,
            browser::browser_close,
            vnc_open_bridge,
            vnc_submit_credentials,
            vnc_cancel_auth,
            vnc_close_bridge,
            vnc_list_bridges
        ])
        .build(app_context())
        .expect("error while building tauri application")
        .run(|app, event| {
            match event {
                tauri::RunEvent::Exit => {
                    // Flush recording buffers, stop local servers/watchers/browsers,
                    // tear down warm SSH ControlMasters and temp downloads, and
                    // kill PTY/agent children before exit — destructors won't run
                    // for managed state.
                    files::picker::cancel_all();
                    media::reset();
                    shutdown_ssh_transfers();
                    {
                        use tauri::Manager;
                        if let Some(sc) = app.try_state::<Arc<ServerControl>>() {
                            sc.stop_api();
                            sc.stop_mcp();
                        }
                        shutdown_all_watchers(&app.state::<FsWatcherState>());
                        shutdown_all_ssh_watchers(&app.state::<SshFsWatcherState>());
                        browser::close_all_browsers(app);
                        if let Some(vnc_state) = app.try_state::<VncState>() {
                            vnc::shutdown_all(&vnc_state);
                        }
                        agent::shutdown_all(&app.state::<agent::AgentState>());
                        pty::shutdown_flush_all(&app.state::<pty::AppState>());
                    }
                    shutdown_ssh_control_masters();
                    cleanup_ssh_temp_downloads();
                    api_discovery::cleanup();
                }
                tauri::RunEvent::Resumed => {
                    // This is an event-loop lifecycle signal and can also mean a
                    // normal poll. The recovery module acts only if AppKit or
                    // CoreGraphics previously observed actual display sleep.
                    display_recovery::runtime_resumed(app);
                }
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::Focused(true),
                    ..
                } if label == "main" => {
                    // A wake recovery is deferred while the window is hidden or
                    // minimized. Consume it only once the window is presentable.
                    display_recovery::recover_if_pending(app, "main-window-focused");
                }
                tauri::RunEvent::ExitRequested { code, api, .. } => {
                    quit::on_exit_requested(app, code, &api);
                }
                tauri::RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::CloseRequested { api, .. },
                    ..
                } if label == "main" => {
                    api.prevent_close();
                    quit::on_main_window_close(app);
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen {
                    has_visible_windows,
                    ..
                } => {
                    // Dock click after the window was closed (hidden).
                    if !has_visible_windows {
                        tray::show_main_window(app);
                    }
                    display_recovery::recover_if_pending(app, "application-reopened");
                }
                _ => {}
            }
        });
}
