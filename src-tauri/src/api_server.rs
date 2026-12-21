use crate::api_bridge::SocketEvents;
use crate::api_discovery;
use crate::api_handlers::HandlerContext;
use crate::api_types::*;
use crate::server_control::ServerControl;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::Manager;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tokio::sync::{broadcast, mpsc, watch, Mutex};

const MAX_CONNECTIONS: usize = 10;
const MAX_SUBSCRIPTIONS_PER_CONN: usize = 20;
const MAX_API_LINE_BYTES: usize = 1024 * 1024; // 1 MiB per JSON-RPC request line

/// Read one newline-delimited UTF-8 line up to `max_bytes`, avoiding unbounded
/// memory allocation on unauthenticated connections.
async fn read_bounded_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, &'static str> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(|_| "io error")?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(nl) = available.iter().position(|&b| b == b'\n') {
            let take = nl + 1;
            if buf.len().saturating_add(take) > max_bytes {
                return Err("line exceeds maximum length");
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            break;
        }
        let take = available.len();
        if buf.len().saturating_add(take) > max_bytes {
            return Err("line exceeds maximum length");
        }
        buf.extend_from_slice(available);
        reader.consume(take);
    }
    while matches!(buf.last(), Some(b'\n' | b'\r')) {
        buf.pop();
    }
    String::from_utf8(buf).map(Some).map_err(|_| "invalid utf-8")
}

// Rate limit buckets
const READ_RATE: u64 = 100;
const READ_BURST: u64 = 200;
const WRITE_RATE: u64 = 30;
const WRITE_BURST: u64 = 60;
const TERMINAL_RATE: u64 = 500;
const TERMINAL_BURST: u64 = 1000;

struct RateLimiter {
    tokens: f64,
    max_tokens: f64,
    refill_rate: f64,
    last_refill: Instant,
}

impl RateLimiter {
    fn new(rate: u64, burst: u64) -> Self {
        Self {
            tokens: burst as f64,
            max_tokens: burst as f64,
            refill_rate: rate as f64,
            last_refill: Instant::now(),
        }
    }

    fn try_consume(&mut self) -> bool {
        let now = Instant::now();
        let elapsed = now.duration_since(self.last_refill).as_secs_f64();
        self.tokens = (self.tokens + elapsed * self.refill_rate).min(self.max_tokens);
        self.last_refill = now;

        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

struct ConnectionState {
    authenticated: bool,
    session_id: String,
    auth_failures: u32,
    subscriptions: HashMap<String, Arc<Subscription>>,
    events: SocketEvents,
    rate_read: RateLimiter,
    rate_write: RateLimiter,
    rate_terminal: RateLimiter,
}

impl ConnectionState {
    fn new(events: SocketEvents) -> Self {
        Self {
            events,
            authenticated: false,
            session_id: String::new(),
            auth_failures: 0,
            subscriptions: HashMap::new(),
            rate_read: RateLimiter::new(READ_RATE, READ_BURST),
            rate_write: RateLimiter::new(WRITE_RATE, WRITE_BURST),
            rate_terminal: RateLimiter::new(TERMINAL_RATE, TERMINAL_BURST),
        }
    }

    fn update_events(&self) {
        self.events.update(self.subscriptions.values().cloned().collect());
    }

    fn check_rate(&mut self, category: RateCategory) -> bool {
        match category {
            RateCategory::Read => self.rate_read.try_consume(),
            RateCategory::Write => self.rate_write.try_consume(),
            RateCategory::TerminalIO => self.rate_terminal.try_consume(),
        }
    }
}

static CONN_COUNTER: AtomicU64 = AtomicU64::new(1);
static ACTIVE_CONNECTIONS: AtomicU64 = AtomicU64::new(0);

#[allow(dead_code)]
pub async fn start_api_server(app_handle: tauri::AppHandle) {
    // Legacy entry point — keep sender alive so shutdown_rx doesn't close immediately
    let (_tx, rx) = watch::channel(false);
    let sc = app_handle.clone().try_state::<Arc<ServerControl>>().map(|s| s.inner().clone());
    start_api_server_inner(app_handle, rx, sc).await;
}

pub async fn start_api_server_with_shutdown(
    app_handle: tauri::AppHandle,
    shutdown_rx: watch::Receiver<bool>,
    sc: Arc<ServerControl>,
) {
    start_api_server_inner(app_handle, shutdown_rx, Some(sc)).await;
}

async fn start_api_server_inner(
    app_handle: tauri::AppHandle,
    shutdown_rx: watch::Receiver<bool>,
    sc: Option<Arc<ServerControl>>,
) {
    let token = api_discovery::generate_token();

    // Clean up stale socket/discovery from a previous crashed instance BEFORE writing ours
    let _ = api_discovery::cleanup_stale_socket();

    if let Err(e) = api_discovery::ensure_private_agents_ui_dir() {
        eprintln!("[api] private directory error: {e}");
        return;
    }
    let sock_path = match api_discovery::socket_path() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[api] socket path error: {e}");
            return;
        }
    };
    let _ = std::fs::remove_file(&sock_path);

    // Write discovery file before starting listener so clients can find us
    match api_discovery::write_discovery_file(&token) {
        Ok(path) => eprintln!("[api] discovery file: {}", path.display()),
        Err(e) => {
            eprintln!("[api] failed to write discovery file: {e}");
            return;
        }
    }

    if let Some(ref sc) = sc {
        sc.api_running.store(true, Ordering::Release);
    }

    if let Err(e) = run_server(app_handle, token, sock_path, shutdown_rx).await {
        eprintln!("[api] server error: {e}");
    }

    if let Some(ref sc) = sc {
        sc.mark_api_stopped();
    }
}

async fn run_server(
    app_handle: tauri::AppHandle,
    token: String,
    sock_path: std::path::PathBuf,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<(), String> {

    let listener = UnixListener::bind(&sock_path)
        .map_err(|e| format!("bind failed: {e}"))?;

    #[cfg(target_family = "unix")]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600));
    }

    eprintln!("[api] listening on {}", sock_path.display());

    let token = Arc::new(token);
    let ctx = Arc::new(HandlerContext::new(app_handle.clone()));

    loop {
        tokio::select! {
            result = listener.accept() => {
                let (stream, _addr) = result.map_err(|e| format!("accept failed: {e}"))?;

                if ACTIVE_CONNECTIONS.load(Ordering::Relaxed) >= MAX_CONNECTIONS as u64 {
                    drop(stream);
                    continue;
                }

                ACTIVE_CONNECTIONS.fetch_add(1, Ordering::Relaxed);

                let token = token.clone();
                let ctx = ctx.clone();

                tokio::spawn(async move {
                    handle_connection(stream, token, ctx).await;
                    ACTIVE_CONNECTIONS.fetch_sub(1, Ordering::Relaxed);
                });
            }
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    eprintln!("[api] shutdown signal received");
                    // Clean up socket and discovery file
                    let _ = std::fs::remove_file(&sock_path);
                    api_discovery::cleanup();
                    break;
                }
            }
        }
    }
    Ok(())
}

async fn handle_connection(
    stream: tokio::net::UnixStream,
    token: Arc<String>,
    ctx: Arc<HandlerContext>,
) {
    let _conn_id = CONN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let (reader, writer) = stream.into_split();
    let mut reader = BufReader::new(reader);
    let writer = Arc::new(Mutex::new(writer));

    let (events, mut event_rx) = ctx.event_bus.subscribe();
    let state = Arc::new(Mutex::new(ConnectionState::new(events)));

    // Channel for sending responses/notifications to the writer task
    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(256);

    // Writer task: serializes all writes to the socket
    let writer_clone = writer.clone();
    let writer_task = tokio::spawn(async move {
        while let Some(data) = out_rx.recv().await {
            let mut w = writer_clone.lock().await;
            if w.write_all(&data).await.is_err() {
                break;
            }
            if w.flush().await.is_err() {
                break;
            }
        }
    });

    // Event forwarder task: matches subscriptions and sends events
    let state_clone = state.clone();
    let out_tx_events = out_tx.clone();
    let event_task = tokio::spawn(async move {
        let mut dropped_events: u64 = 0;
        loop {
            match event_rx.recv().await {
                Ok(notification) => {
                    let state = state_clone.lock().await;
                    if !state.authenticated {
                        continue;
                    }

                    // Extract session_id from event data for filtering
                    let session_id = notification.data.session_id();

                    for sub in state.subscriptions.values() {
                        if sub.matches(&notification.event, session_id) {
                            // A slow client gets an explicit gap notice as soon
                            // as its channel has room again, so dropped events
                            // are never silent — external tools know to re-sync.
                            if dropped_events > 0 {
                                let gap = JsonRpcNotification::new(
                                    "event_gap",
                                    serde_json::json!({ "droppedEvents": dropped_events }),
                                );
                                if let Ok(mut bytes) = serde_json::to_vec(&gap) {
                                    bytes.push(b'\n');
                                    if out_tx_events.try_send(bytes).is_ok() {
                                        dropped_events = 0;
                                    }
                                }
                            }
                            let payload = EventPayload {
                                subscription_id: &sub.id,
                                event: &notification.event,
                                data: &notification.data,
                            };
                            let notif = JsonRpcNotification::new("event", payload);
                            if let Ok(mut bytes) = serde_json::to_vec(&notif) {
                                bytes.push(b'\n');
                                if out_tx_events.try_send(bytes).is_err() {
                                    // Channel full — client not reading fast enough
                                    dropped_events += 1;
                                }
                            }
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    // Missed some events — counted into the next gap notice
                    dropped_events += n;
                }
                Err(broadcast::error::RecvError::Closed) => {
                    break;
                }
            }
        }
    });

    // Read loop: process JSON-RPC requests line by line (bounded per line to prevent OOM)
    loop {
        let line = match read_bounded_line(&mut reader, MAX_API_LINE_BYTES).await {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(msg) => {
                let resp = JsonRpcResponse::error(None, INVALID_REQUEST, msg);
                send_response(&out_tx, &resp).await;
                break;
            }
        };

        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }

        let request: JsonRpcRequest = match serde_json::from_str(&line) {
            Ok(req) => req,
            Err(_) => {
                let resp = JsonRpcResponse::error(None, PARSE_ERROR, "Parse error");
                send_response(&out_tx, &resp).await;
                continue;
            }
        };

        if request.jsonrpc != "2.0" {
            let resp = JsonRpcResponse::error(request.id, INVALID_REQUEST, "Invalid JSON-RPC version");
            send_response(&out_tx, &resp).await;
            continue;
        }

        let response = process_request(&request, &token, &ctx, &state).await;
        send_response(&out_tx, &response).await;

        // Close connection after too many auth failures
        let s = state.lock().await;
        if s.auth_failures >= 3 {
            break;
        }
    }

    // Clean up
    drop(out_tx);
    event_task.abort();
    let _ = writer_task.await;
}

async fn process_request(
    request: &JsonRpcRequest,
    token: &str,
    ctx: &HandlerContext,
    state: &Arc<Mutex<ConnectionState>>,
) -> JsonRpcResponse {
    let method = &request.method;

    // Auth check
    if method == "auth.authenticate" {
        return handle_auth(request, token, ctx, state).await;
    }

    let mut s = state.lock().await;
    if !s.authenticated {
        return JsonRpcResponse::error(
            request.id.clone(),
            AUTH_REQUIRED,
            "Authentication required",
        );
    }

    // Subscription management
    if method == "app.subscribe" {
        return handle_subscribe(request, &mut s);
    }
    if method == "app.unsubscribe" {
        return handle_unsubscribe(request, &mut s);
    }

    // Rate limiting
    let category = rate_category(method);
    if !s.check_rate(category) {
        return JsonRpcResponse::error(
            request.id.clone(),
            RATE_LIMITED,
            "Rate limit exceeded",
        );
    }
    drop(s);

    // Method not found check
    let catalog = method_catalog();
    if !catalog.iter().any(|m| m.name == *method) {
        return JsonRpcResponse::error(
            request.id.clone(),
            METHOD_NOT_FOUND,
            format!("Unknown method: {method}"),
        );
    }

    // Dispatch
    match crate::api_handlers::dispatch(ctx, method, request.params.clone()).await {
        Ok(result) => JsonRpcResponse::success(request.id.clone(), result),
        Err(err) => JsonRpcResponse {
            jsonrpc: "2.0".to_string(),
            id: request.id.clone(),
            result: None,
            error: Some(err),
        },
    }
}

async fn handle_auth(
    request: &JsonRpcRequest,
    token: &str,
    ctx: &HandlerContext,
    state: &Arc<Mutex<ConnectionState>>,
) -> JsonRpcResponse {
    let params: AuthParams = match serde_json::from_value(request.params.clone()) {
        Ok(p) => p,
        Err(_) => {
            return JsonRpcResponse::error(
                request.id.clone(),
                INVALID_PARAMS,
                "Invalid auth params",
            );
        }
    };

    let mut s = state.lock().await;

    if !crate::mcp_server::constant_time_token_eq(&params.token, token) {
        s.auth_failures += 1;
        return JsonRpcResponse::error(
            request.id.clone(),
            AUTH_INVALID,
            "Invalid token",
        );
    }

    let session_id = format!("conn-{}", CONN_COUNTER.load(Ordering::Relaxed));
    s.authenticated = true;
    s.session_id = session_id.clone();

    let result = AuthResult {
        session_id,
        server_version: ctx.app_version.clone(),
        capabilities: vec![
            "sessions".into(),
            "projects".into(),
            "prompts".into(),
            "environments".into(),
            "assets".into(),
            "recordings".into(),
            "files".into(),
            "ssh".into(),
            "subscriptions".into(),
        ],
    };

    JsonRpcResponse::success(
        request.id.clone(),
        serde_json::to_value(result).unwrap_or_default(),
    )
}

fn handle_subscribe(
    request: &JsonRpcRequest,
    state: &mut ConnectionState,
) -> JsonRpcResponse {
    let params: SubscribeParams = match serde_json::from_value(request.params.clone()) {
        Ok(p) => p,
        Err(_) => {
            return JsonRpcResponse::error(
                request.id.clone(),
                INVALID_PARAMS,
                "Invalid subscribe params",
            );
        }
    };

    if state.subscriptions.len() >= MAX_SUBSCRIPTIONS_PER_CONN {
        return JsonRpcResponse::error(
            request.id.clone(),
            RATE_LIMITED,
            format!("Max {MAX_SUBSCRIPTIONS_PER_CONN} subscriptions per connection"),
        );
    }

    let sub_id = format!("sub-{}", rand_id());
    let subscription = Subscription {
        id: sub_id.clone(),
        events: params.events,
        filter: params.filter,
    };

    state.subscriptions.insert(sub_id.clone(), Arc::new(subscription));
    state.update_events();

    JsonRpcResponse::success(
        request.id.clone(),
        serde_json::to_value(SubscribeResult {
            subscription_id: sub_id,
        })
        .unwrap_or_default(),
    )
}

fn handle_unsubscribe(
    request: &JsonRpcRequest,
    state: &mut ConnectionState,
) -> JsonRpcResponse {
    let params: UnsubscribeParams = match serde_json::from_value(request.params.clone()) {
        Ok(p) => p,
        Err(_) => {
            return JsonRpcResponse::error(
                request.id.clone(),
                INVALID_PARAMS,
                "Invalid unsubscribe params",
            );
        }
    };

    state.subscriptions.remove(&params.subscription_id);
    state.update_events();
    JsonRpcResponse::success(request.id.clone(), serde_json::Value::Null)
}

async fn send_response(tx: &mpsc::Sender<Vec<u8>>, response: &JsonRpcResponse) {
    if let Ok(mut bytes) = serde_json::to_vec(response) {
        bytes.push(b'\n');
        let _ = tx.send(bytes).await;
    }
}

fn rand_id() -> String {
    use rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 8];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unrelated_terminal_floods_cannot_fill_a_filtered_socket_channel() {
        let api = crate::api_bridge::ApiEventBus::default();
        let (quiet, mut selected) = api.subscribe();
        let (all, mut stalled) = api.subscribe();
        let mut state = ConnectionState::new(quiet);
        let mut listener = ConnectionState::new(all);
        let request = |params| JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: None,
            method: "app.subscribe".into(),
            params,
        };
        let filtered = handle_subscribe(
            &request(serde_json::json!({
                "events":["*"], "filter":{"sessionId":"q"}
            })),
            &mut state,
        )
        .result
        .unwrap();
        handle_subscribe(
            &request(serde_json::json!({"events":["sessions.output"]})),
            &mut listener,
        );

        let mut quiet = api.terminal(Arc::from("q"));
        let mut loud = api.terminal(Arc::from("l"));
        let text = Arc::new("one".to_owned());
        quiet.output(&text);
        for _ in 0..10_000 {
            loud.output(&text);
        }
        assert!(matches!(
            stalled.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(_))
        ));
        let item = selected.try_recv().unwrap();
        assert_eq!(item.data.session_id(), Some("q"));
        assert!(selected.is_empty());
        api.publish(
            serde_json::from_value(serde_json::json!({
                "event": "sessions.output", "data": {"sessionId":"q","output":"ok","custom":5}
            }))
            .unwrap(),
        );
        assert_eq!(
            serde_json::to_value(&selected.try_recv().unwrap().data).unwrap()["custom"],
            5
        );
        for _ in 0..500 {
            api.exit_event("l", Some(5));
            api.publish(serde_json::from_value(serde_json::json!({
                "event":"shell.command_complete", "data":{"sessionId":"l"}
            })).unwrap());
        }
        api.exit_event("q", Some(5));
        assert_eq!(selected.try_recv().unwrap().event, "sessions.exit");
        handle_unsubscribe(&request(filtered), &mut state);
        quiet.output(&text);
        api.exit_event("q", Some(5));
        assert!(selected.is_empty());
        drop(listener);
        drop(state);
        assert!(matches!(
            selected.try_recv(),
            Err(broadcast::error::TryRecvError::Closed)
        ));
    }

    #[tokio::test]
    async fn read_bounded_line_reads_normal_and_rejects_oversized() {
        let input = b"{\"jsonrpc\":\"2.0\"}\nsecond\r\n";
        let mut reader = BufReader::new(&input[..]);
        assert_eq!(
            read_bounded_line(&mut reader, 1024).await.unwrap(),
            Some("{\"jsonrpc\":\"2.0\"}".to_string())
        );
        assert_eq!(
            read_bounded_line(&mut reader, 1024).await.unwrap(),
            Some("second".to_string())
        );
        assert_eq!(read_bounded_line(&mut reader, 1024).await.unwrap(), None);

        let huge = vec![b'a'; 128];
        let mut reader2 = BufReader::new(&huge[..]);
        assert!(read_bounded_line(&mut reader2, 64).await.is_err());
    }
}
