//! Native VNC/RFB bridge for Agents UI.
//!
//! Each VNC session opens an authenticated loopback WebSocket bridge (`127.0.0.1:0`)
//! whose backend connects either:
//! - directly over TCP (`host:port`),
//! - directly over TLS (`vncs://` — TLS before RFB),
//! - over an SSH stdio tunnel (`ssh -W host:port -- ssh_target`), or
//! - over VeNCrypt X.509 TLS (upgraded in-place during RFB Security Type 19).
//!
//! Authentication (None, VNC Auth DES Type 2, VeNCrypt Plain/X509 Type 19, and
//! macOS Apple Screen Sharing Diffie-Hellman Type 30) is terminated inside Rust
//! before handing the authenticated stream to `@novnc/novnc` over loopback WS.

pub mod crypto;
#[cfg(target_os = "macos")]
pub(crate) mod framebuffer;
pub mod rfb;
pub mod tls;
pub mod ws;

use std::collections::HashMap;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, watch};

use crate::ssh_fs::validate_ssh_target;
use crate::vnc::crypto::constant_time_eq;
use crate::vnc::rfb::{
    accept_local_novnc_handshake, perform_rfb_handshake, AuthRequirement, BoxedRfbStream,
    RfbHandshakeError, VncCredentials,
};
use crate::vnc::tls::{wrap_tls, TlsConnectError};
use crate::vnc::ws::{
    accept_ws_upgrade, is_allowed_origin, read_ws_upgrade_request, reject_ws_upgrade, RelayEnd, WsStream,
};

const MAX_VNC_BRIDGES: usize = 16;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const WS_ATTACH_TIMEOUT: Duration = Duration::from_secs(20);
const AUTH_WAIT_TIMEOUT: Duration = Duration::from_secs(300);
const SSH_STDERR_CAP: usize = 8 * 1024;

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VncBridgeRequest {
    #[serde(default)]
    pub native_canvas: bool,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub ssh_target: Option<String>,
    #[serde(default)]
    pub tls: bool,
    #[serde(default)]
    pub trusted_cert_fingerprint: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VncBridgeOpenAck {
    pub bridge_id: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VncBridgeStatus {
    pub bridge_id: String,
    pub host: String,
    pub port: u16,
    pub ssh_target: Option<String>,
    pub tls: bool,
    pub ready: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncBridgeReadyEvent {
    bridge_id: String,
    ws_url: String,
    server_version: String,
    security_label: String,
    tls_active: bool,
    cert_fingerprint: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncAuthRequiredEvent {
    bridge_id: String,
    auth_kind: String, // "password" | "user-password"
    server_version: String,
    security_label: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncCertVerifyEvent {
    bridge_id: String,
    host: String,
    port: u16,
    fingerprint_sha256: String,
    reason: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncBridgeErrorEvent {
    bridge_id: String,
    message: String,
    auth_failed: bool,
    ssh_auth_failed: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct VncBridgeClosedEvent {
    bridge_id: String,
    reason: Option<String>,
}

struct ActiveBridge {
    host: String,
    port: u16,
    ssh_target: Option<String>,
    tls: bool,
    ready: bool,
    cancel_tx: watch::Sender<bool>,
    auth_tx: Option<oneshot::Sender<Option<VncCredentials>>>,
}

struct PendingWsAttachment {
    token: String,
    ws_tx: oneshot::Sender<WsStream>,
}

#[derive(Default)]
struct VncStateInner {
    next_id: AtomicU64,
    ws_port: Mutex<Option<u16>>,
    bridges: Mutex<HashMap<String, ActiveBridge>>,
    pending_ws: Mutex<HashMap<String, PendingWsAttachment>>,
}

#[derive(Clone, Default)]
pub struct VncState {
    inner: Arc<VncStateInner>,
}

impl VncState {
    pub fn has_active_bridges(&self) -> bool {
        self.inner
            .bridges
            .lock()
            .map(|m| !m.is_empty())
            .unwrap_or(false)
    }

    pub fn active_bridge_count(&self) -> usize {
        self.inner.bridges.lock().map(|m| m.len()).unwrap_or(0)
    }

    pub fn shutdown_all(&self) {
        let cancels: Vec<watch::Sender<bool>> = {
            let mut bridges = self
                .inner
                .bridges
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let list = bridges.values().map(|b| b.cancel_tx.clone()).collect();
            bridges.clear();
            list
        };
        if let Ok(mut pending) = self.inner.pending_ws.lock() {
            pending.clear();
        }
        for tx in cancels {
            let _ = tx.send(true);
        }
        crate::power_assertion::poke();
    }
}

pub fn shutdown_all(state: &VncState) {
    state.shutdown_all();
}

pub fn handle_main_web_content_terminated(state: &VncState) {
    // Renderer tabs are gone; tear down bridges so ssh -W processes never leak.
    state.shutdown_all();
}

fn generate_random_hex(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Strictly validate a VNC host (IPv4, IPv6, or hostname) before passing to
/// TCP connect or OpenSSH `-W`.
pub fn validate_vnc_host(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("VNC host is required".to_string());
    }
    if trimmed.len() > 255 {
        return Err("VNC host is too long".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("VNC host must not start with '-'".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']' | '_'))
    {
        return Err("VNC host contains disallowed characters".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn validate_vnc_port(port: u16) -> Result<u16, String> {
    if port == 0 {
        return Err("VNC port must be between 1 and 65535".to_string());
    }
    Ok(port)
}

/// Async wrapper around `ssh -W host:port` stdio pipes. Dropping this struct
/// drops the owned `Child` with `kill_on_drop(true)`, ensuring zero leaks.
struct SshStdioStream {
    stdin: ChildStdin,
    stdout: ChildStdout,
    _child: Child,
}

impl AsyncRead for SshStdioStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stdout).poll_read(cx, buf)
    }
}

impl AsyncWrite for SshStdioStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.stdin).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stdin).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.stdin).poll_shutdown(cx)
    }
}

fn find_ssh_binary() -> String {
    #[cfg(not(target_family = "windows"))]
    {
        for candidate in ["/usr/bin/ssh", "/opt/homebrew/bin/ssh", "/usr/local/bin/ssh"] {
            if std::path::Path::new(candidate).is_file() {
                return candidate.to_string();
            }
        }
    }
    "ssh".to_string()
}

fn is_ssh_auth_error_text(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("permission denied")
        || lower.contains("host key verification failed")
        || lower.contains("authentication failed")
        || lower.contains("passphrase")
        || lower.contains("too many authentication failures")
        || lower.contains("no more authentication methods")
}

async fn ensure_ws_server(state: &VncState) -> Result<u16, String> {
    if let Some(port) = *state.inner.ws_port.lock().unwrap_or_else(|p| p.into_inner()) {
        return Ok(port);
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("failed to bind local VNC bridge listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed to query VNC bridge port: {e}"))?
        .port();

    {
        let mut slot = state.inner.ws_port.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = *slot {
            return Ok(existing);
        }
        *slot = Some(port);
    }

    let state_clone = state.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _peer)) = listener.accept().await else {
                continue;
            };
            let st = state_clone.clone();
            tokio::spawn(async move {
                let info = match tokio::time::timeout(
                    Duration::from_secs(5),
                    read_ws_upgrade_request(&mut socket),
                )
                .await
                {
                    Ok(Ok(info)) => info,
                    _ => {
                        reject_ws_upgrade(&mut socket, "400 Bad Request").await;
                        return;
                    }
                };

                if !is_allowed_origin(info.origin.as_deref()) {
                    reject_ws_upgrade(&mut socket, "403 Forbidden").await;
                    return;
                }

                // Atomically verify & consume the single-use bridge token
                let attachment = {
                    let mut pending = st
                        .inner
                        .pending_ws
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    match pending.get(&info.bridge_id) {
                        Some(entry)
                            if constant_time_eq(entry.token.as_bytes(), info.token.as_bytes()) =>
                        {
                            pending.remove(&info.bridge_id)
                        }
                        _ => None,
                    }
                };

                let Some(attachment) = attachment else {
                    reject_ws_upgrade(&mut socket, "401 Unauthorized").await;
                    return;
                };

                match accept_ws_upgrade(socket, &info).await {
                    Ok(ws_stream) => {
                        let _ = attachment.ws_tx.send(ws_stream);
                    }
                    Err(err) => {
                        eprintln!("[vnc] ws accept failed for {}: {err}", info.bridge_id);
                    }
                }
            });
        }
    });

    Ok(port)
}

async fn connect_raw_transport(
    host: &str,
    port: u16,
    ssh_target: Option<&str>,
) -> Result<(BoxedRfbStream, Option<Arc<Mutex<String>>>), String> {
    if let Some(target) = ssh_target {
        let validated_target = validate_ssh_target(target)?;
        let forward_spec = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };

        let mut cmd = Command::new(find_ssh_binary());
        cmd.arg("-o")
            .arg("BatchMode=yes")
            .arg("-o")
            .arg("ConnectTimeout=12")
            .arg("-o")
            .arg("ServerAliveInterval=15")
            .arg("-o")
            .arg("ServerAliveCountMax=6")
            .arg("-o")
            .arg("TCPKeepAlive=yes")
            .arg("-o")
            .arg("ExitOnForwardFailure=yes")
            .arg("-o")
            .arg("ControlMaster=no")
            .arg("-W")
            .arg(&forward_spec)
            .arg("--")
            .arg(validated_target)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn ssh tunnel: {e}"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "failed to capture ssh stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "failed to capture ssh stdout".to_string())?;
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let cap = stderr_buf.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                loop {
                    match stderr.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = String::from_utf8_lossy(&buf[..n]);
                            if let Ok(mut guard) = cap.lock() {
                                if guard.len() < SSH_STDERR_CAP {
                                    let remain = SSH_STDERR_CAP - guard.len();
                                    guard.push_str(&chunk[..chunk.len().min(remain)]);
                                }
                            }
                        }
                    }
                }
            });
        }

        let stream: BoxedRfbStream = Box::new(SshStdioStream {
            stdin,
            stdout,
            _child: child,
        });
        Ok((stream, Some(stderr_buf)))
    } else {
        let addr_host = host.trim_start_matches('[').trim_end_matches(']');
        let tcp = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((addr_host, port)))
            .await
            .map_err(|_| format!("connection to {host}:{port} timed out"))?
            .map_err(|e| format!("failed to connect to {host}:{port}: {e}"))?;
        let _ = tcp.set_nodelay(true);
        Ok((Box::new(tcp), None))
    }
}

async fn run_vnc_bridge(
    app: AppHandle,
    state: VncState,
    ws_port: u16,
    bridge_id: String,
    req: VncBridgeRequest,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let cleanup = |state: &VncState, bridge_id: &str| {
        if let Ok(mut bridges) = state.inner.bridges.lock() {
            bridges.remove(bridge_id);
        }
        if let Ok(mut pending) = state.inner.pending_ws.lock() {
            pending.remove(bridge_id);
        }
        crate::power_assertion::poke();
    };

    // 1. Connect raw transport (Direct TCP or SSH -W)
    let (mut raw_stream, ssh_stderr) = match tokio::select! {
        res = connect_raw_transport(&req.host, req.port, req.ssh_target.as_deref()) => res,
        _ = cancel_rx.changed() => {
            cleanup(&state, &bridge_id);
            return;
        }
    } {
        Ok(ok) => ok,
        Err(msg) => {
            let _ = app.emit(
                "vnc-bridge-error",
                VncBridgeErrorEvent {
                    bridge_id: bridge_id.clone(),
                    message: msg,
                    auth_failed: false,
                    ssh_auth_failed: false,
                },
            );
            cleanup(&state, &bridge_id);
            return;
        }
    };

    // 2. Optional direct TLS wrapping (vncs:// — TLS before RFB banner)
    let initial_tls = if req.tls {
        match tokio::select! {
            res = wrap_tls(raw_stream, &req.host, req.trusted_cert_fingerprint.clone()) => res,
            _ = cancel_rx.changed() => {
                cleanup(&state, &bridge_id);
                return;
            }
        } {
            Ok((tls_stream, peer_info)) => {
                raw_stream = Box::new(tls_stream);
                Some(peer_info)
            }
            Err(TlsConnectError::UntrustedCertificate {
                fingerprint_sha256,
                reason,
            }) => {
                let _ = app.emit(
                    "vnc-cert-verify-required",
                    VncCertVerifyEvent {
                        bridge_id: bridge_id.clone(),
                        host: req.host.clone(),
                        port: req.port,
                        fingerprint_sha256,
                        reason,
                    },
                );
                cleanup(&state, &bridge_id);
                return;
            }
            Err(TlsConnectError::Failed(msg)) => {
                let _ = app.emit(
                    "vnc-bridge-error",
                    VncBridgeErrorEvent {
                        bridge_id: bridge_id.clone(),
                        message: msg,
                        auth_failed: false,
                        ssh_auth_failed: false,
                    },
                );
                cleanup(&state, &bridge_id);
                return;
            }
        }
    } else {
        None
    };

    // 3. Perform RFB version + security handshake (None / VNC Auth / Apple DH / VeNCrypt X509)
    let pre_user = req.username.clone().unwrap_or_default();
    let pre_pass = req.password.clone();
    let mut pre_used = false;

    let app_for_auth = app.clone();
    let state_for_auth = state.clone();
    let bridge_id_for_auth = bridge_id.clone();

    let handshake_res = tokio::select! {
        res = perform_rfb_handshake(
            raw_stream,
            &req.host,
            initial_tls,
            req.trusted_cert_fingerprint.clone(),
            move |requirement, server_version, security_label| {
                let app_h = app_for_auth.clone();
                let st_h = state_for_auth.clone();
                let bid = bridge_id_for_auth.clone();
                let srv_ver = server_version.to_string();
                let sec_lbl = security_label.to_string();

                let can_use_pre = !pre_used
                    && pre_pass.as_deref().is_some_and(|p| !p.is_empty())
                    && (requirement == AuthRequirement::PasswordOnly || !pre_user.trim().is_empty());
                let cached = if can_use_pre {
                    pre_used = true;
                    Some(VncCredentials {
                        username: pre_user.clone(),
                        password: pre_pass.clone().unwrap_or_default(),
                    })
                } else {
                    None
                };

                Box::pin(async move {
                    if let Some(creds) = cached {
                        return Ok(creds);
                    }
                    let (tx, rx) = oneshot::channel();
                    {
                        let mut bridges = st_h.inner.bridges.lock().unwrap_or_else(|p| p.into_inner());
                        let Some(entry) = bridges.get_mut(&bid) else {
                            return Err("connection closed".to_string());
                        };
                        entry.auth_tx = Some(tx);
                    }
                    let auth_kind = match requirement {
                        AuthRequirement::PasswordOnly => "password",
                        AuthRequirement::UsernameAndPassword => "user-password",
                    };
                    let _ = app_h.emit(
                        "vnc-auth-required",
                        VncAuthRequiredEvent {
                            bridge_id: bid,
                            auth_kind: auth_kind.to_string(),
                            server_version: srv_ver,
                            security_label: sec_lbl,
                        },
                    );
                    match tokio::time::timeout(AUTH_WAIT_TIMEOUT, rx).await {
                        Ok(Ok(Some(creds))) => Ok(creds),
                        Ok(Ok(None)) | Ok(Err(_)) => Err("authentication cancelled".to_string()),
                        Err(_) => Err("authentication timed out".to_string()),
                    }
                })
            },
        ) => res,
        _ = cancel_rx.changed() => {
            cleanup(&state, &bridge_id);
            return;
        }
    };

    let (remote_stream, meta) = match handshake_res {
        Ok(ok) => ok,
        Err(RfbHandshakeError::UntrustedCertificate {
            fingerprint_sha256,
            reason,
        }) => {
            let _ = app.emit(
                "vnc-cert-verify-required",
                VncCertVerifyEvent {
                    bridge_id: bridge_id.clone(),
                    host: req.host.clone(),
                    port: req.port,
                    fingerprint_sha256,
                    reason,
                },
            );
            cleanup(&state, &bridge_id);
            return;
        }
        Err(err) => {
            // Give ssh stderr a brief moment to flush if tunnel failed during handshake
            let mut ssh_diag = String::new();
            if let Some(stderr_arc) = ssh_stderr.as_ref() {
                tokio::time::sleep(Duration::from_millis(80)).await;
                if let Ok(guard) = stderr_arc.lock() {
                    ssh_diag = guard.trim().to_string();
                }
            }
            let ssh_auth_failed = !ssh_diag.is_empty() && is_ssh_auth_error_text(&ssh_diag);
            let message = if !ssh_diag.is_empty() {
                format!("SSH tunnel error: {ssh_diag}")
            } else {
                err.message()
            };
            let auth_failed = matches!(err, RfbHandshakeError::AuthFailed(_));
            let _ = app.emit(
                "vnc-bridge-error",
                VncBridgeErrorEvent {
                    bridge_id: bridge_id.clone(),
                    message,
                    auth_failed,
                    ssh_auth_failed,
                },
            );
            cleanup(&state, &bridge_id);
            return;
        }
    };

    // 4. Register single-use loopback WS token and notify frontend to attach noVNC
    let token = generate_random_hex(32);
    let (ws_tx, ws_rx) = oneshot::channel();
    {
        let mut pending = state
            .inner
            .pending_ws
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        pending.insert(
            bridge_id.clone(),
            PendingWsAttachment {
                token: token.clone(),
                ws_tx,
            },
        );
    }
    if let Ok(mut bridges) = state.inner.bridges.lock() {
        if let Some(entry) = bridges.get_mut(&bridge_id) {
            entry.ready = true;
        }
    }

    let ws_url = format!("ws://127.0.0.1:{ws_port}/vnc/{bridge_id}?token={token}");
    let _ = app.emit(
        "vnc-bridge-ready",
        VncBridgeReadyEvent {
            bridge_id: bridge_id.clone(),
            ws_url,
            server_version: meta.server_version,
            security_label: meta.security_label,
            tls_active: meta.tls_active,
            cert_fingerprint: meta.cert_fingerprint,
        },
    );

    let mut ws = match tokio::select! {
        res = tokio::time::timeout(WS_ATTACH_TIMEOUT, ws_rx) => res,
        _ = cancel_rx.changed() => {
            cleanup(&state, &bridge_id);
            return;
        }
    } {
        Ok(Ok(ws)) => ws,
        _ => {
            let _ = app.emit(
                "vnc-bridge-closed",
                VncBridgeClosedEvent {
                    bridge_id: bridge_id.clone(),
                    reason: Some("local viewer failed to attach to VNC bridge".to_string()),
                },
            );
            cleanup(&state, &bridge_id);
            return;
        }
    };

    // 5. Align local noVNC to ClientInit, then pump raw RFB frames bidirectionally
    let relay = async {
        tokio::time::timeout(WS_ATTACH_TIMEOUT, accept_local_novnc_handshake(&mut ws))
            .await
            .map_err(|_| "local VNC handshake timed out".to_string())??;
        #[cfg(target_os = "macos")]
        let mut tap = req.native_canvas.then(|| {
            framebuffer::Tap::start(app.clone(), bridge_id.clone())
        });
        ws.relay_with(remote_stream, |chunk| {
            #[cfg(target_os = "macos")]
            if let Some(tap) = &mut tap {
                tap.push(chunk);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = chunk;
        })
        .await
    };
    let close_reason = tokio::select! {
        _ = cancel_rx.changed() => None,
        result = relay => match result {
            Ok(RelayEnd::ViewerClosed) => None,
            Ok(RelayEnd::RemoteClosed) => Some(ssh_stderr
                .as_ref()
                .and_then(|s| s.lock().ok().map(|g| g.trim().to_string()))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "remote VNC server closed the connection".to_string())),
            Err(err) => Some(err),
        }
    };

    let _ = app.emit(
        "vnc-bridge-closed",
        VncBridgeClosedEvent {
            bridge_id: bridge_id.clone(),
            reason: close_reason,
        },
    );
    cleanup(&state, &bridge_id);
}

#[tauri::command]
pub async fn vnc_open_bridge(
    app: AppHandle,
    state: State<'_, VncState>,
    request: VncBridgeRequest,
) -> Result<VncBridgeOpenAck, String> {
    let host = validate_vnc_host(&request.host)?;
    let port = validate_vnc_port(request.port)?;
    let ssh_target = match request.ssh_target.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => Some(validate_ssh_target(t)?.to_string()),
        None => None,
    };

    let ws_port = ensure_ws_server(&state).await?;

    let bridge_id = format!(
        "vnc-{}-{}",
        state.inner.next_id.fetch_add(1, Ordering::Relaxed) + 1,
        generate_random_hex(8)
    );
    let (cancel_tx, cancel_rx) = watch::channel(false);

    {
        let mut bridges = state
            .inner
            .bridges
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if bridges.len() >= MAX_VNC_BRIDGES {
            return Err(format!("maximum concurrent VNC connections ({MAX_VNC_BRIDGES}) reached"));
        }
        bridges.insert(
            bridge_id.clone(),
            ActiveBridge {
                host: host.clone(),
                port,
                ssh_target: ssh_target.clone(),
                tls: request.tls,
                ready: false,
                cancel_tx,
                auth_tx: None,
            },
        );
    }

    crate::power_assertion::poke();

    let clean_req = VncBridgeRequest {
        native_canvas: request.native_canvas,
        host,
        port,
        ssh_target,
        tls: request.tls,
        trusted_cert_fingerprint: request.trusted_cert_fingerprint,
        username: request.username,
        password: request.password,
    };

    let state_clone = state.inner().clone();
    let bid_clone = bridge_id.clone();
    tokio::spawn(async move {
        run_vnc_bridge(app, state_clone, ws_port, bid_clone, clean_req, cancel_rx).await;
    });

    Ok(VncBridgeOpenAck { bridge_id })
}

#[tauri::command]
pub fn vnc_submit_credentials(
    state: State<'_, VncState>,
    bridge_id: String,
    username: Option<String>,
    password: String,
) -> Result<(), String> {
    let tx = {
        let mut bridges = state
            .inner
            .bridges
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let entry = bridges
            .get_mut(&bridge_id)
            .ok_or_else(|| "VNC connection is no longer waiting for credentials".to_string())?;
        entry
            .auth_tx
            .take()
            .ok_or_else(|| "VNC connection is not awaiting credentials".to_string())?
    };
    tx.send(Some(VncCredentials {
        username: username.unwrap_or_default(),
        password,
    }))
    .map_err(|_| "VNC connection closed before credentials were received".to_string())
}

#[tauri::command]
pub fn vnc_cancel_auth(state: State<'_, VncState>, bridge_id: String) -> Result<(), String> {
    let tx = {
        let mut bridges = state
            .inner
            .bridges
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        bridges.get_mut(&bridge_id).and_then(|e| e.auth_tx.take())
    };
    if let Some(tx) = tx {
        let _ = tx.send(None);
    }
    Ok(())
}

#[tauri::command]
pub fn vnc_close_bridge(state: State<'_, VncState>, bridge_id: String) -> Result<(), String> {
    let entry = {
        let mut bridges = state
            .inner
            .bridges
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        bridges.remove(&bridge_id)
    };
    if let Ok(mut pending) = state.inner.pending_ws.lock() {
        pending.remove(&bridge_id);
    }
    if let Some(mut entry) = entry {
        if let Some(auth_tx) = entry.auth_tx.take() {
            let _ = auth_tx.send(None);
        }
        let _ = entry.cancel_tx.send(true);
    }
    crate::power_assertion::poke();
    Ok(())
}

#[tauri::command]
pub fn vnc_list_bridges(state: State<'_, VncState>) -> Vec<VncBridgeStatus> {
    let bridges = state
        .inner
        .bridges
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    bridges
        .iter()
        .map(|(id, b)| VncBridgeStatus {
            bridge_id: id.clone(),
            host: b.host.clone(),
            port: b.port,
            ssh_target: b.ssh_target.clone(),
            tls: b.tls,
            ready: b.ready,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vnc_host_validation_rejects_option_injection_and_metacharacters() {
        assert!(validate_vnc_host("127.0.0.1").is_ok());
        assert!(validate_vnc_host("test-display.local").is_ok());
        assert!(validate_vnc_host("[::1]").is_ok());
        assert!(validate_vnc_host("-oProxyCommand=id").is_err());
        assert!(validate_vnc_host("host;rm -rf /").is_err());
        assert!(validate_vnc_host("host with space").is_err());
        assert!(validate_vnc_host("").is_err());
        assert!(validate_vnc_port(0).is_err());
        assert!(validate_vnc_port(5900).is_ok());
    }
}
