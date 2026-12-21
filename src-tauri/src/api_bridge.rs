use crate::api_types::{BridgeResponse, EventData, StateChangeNotification, Subscription};
use crate::mcp_tools::{OutputBuffers, ShellInbox};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{
    AtomicU64, AtomicUsize,
    Ordering::{Acquire, Release},
};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::sync::oneshot;

pub struct BridgeResult {
    pub result: Option<serde_json::Value>,
    pub error: Option<String>,
}

struct PendingInner {
    pending: Mutex<HashMap<String, oneshot::Sender<BridgeResult>>>,
}

#[derive(Clone)]
pub struct ApiPendingRequests {
    inner: Arc<PendingInner>,
}

impl Default for ApiPendingRequests {
    fn default() -> Self {
        Self {
            inner: Arc::new(PendingInner {
                pending: Mutex::new(HashMap::new()),
            }),
        }
    }
}

impl ApiPendingRequests {
    pub fn insert(&self, request_id: String, tx: oneshot::Sender<BridgeResult>) {
        if let Ok(mut pending) = self.inner.pending.lock() {
            pending.insert(request_id, tx);
        }
    }

    pub fn resolve(&self, request_id: &str, result: BridgeResult) -> bool {
        if let Ok(mut pending) = self.inner.pending.lock() {
            if let Some(tx) = pending.remove(request_id) {
                let _ = tx.send(result);
                return true;
            }
        }
        false
    }

    pub fn cancel(&self, request_id: &str) {
        if let Ok(mut pending) = self.inner.pending.lock() {
            pending.remove(request_id);
        }
    }
}

#[derive(Default, Clone)]
pub struct ApiEventBus {
    inner: Arc<ApiEventBusInner>,
}

type SocketSender = tokio::sync::broadcast::Sender<Arc<StateChangeNotification>>;

struct SocketRoute {
    sender: SocketSender,
    subscriptions: Vec<Arc<Subscription>>,
}

#[derive(Default)]
struct ApiEventBusInner {
    sockets: Mutex<Vec<SocketRoute>>,
    revision: AtomicU64,
    shell: Mutex<Vec<Arc<ShellInbox>>>,
    finished: Mutex<Finished>,
    shell_users: AtomicUsize,
    output: OutputBuffers,
}

#[derive(Default)]
struct Finished {
    exited: HashMap<String, Instant>,
    scheduled: bool,
}

impl SocketRoute {
    fn accepts(&self, event: &str, session: Option<&str>) -> bool {
        self.subscriptions
            .iter()
            .any(|subscription| subscription.matches(event, session))
    }
}

// One bounded channel per socket. A client watching a single PTY should
// never lose that PTY's reply because another client watches a busy build.
// Publish the filters only when subscriptions change. The existing
// authentication, filtering and delivery checks still run at the socket.
pub struct SocketEvents {
    bus: ApiEventBus,
    sender: SocketSender,
}

impl SocketEvents {
    pub fn update(&self, subscriptions: Vec<Arc<Subscription>>) {
        let inner = &self.bus.inner;
        let mut routes = inner.sockets.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(route) = routes
            .iter_mut()
            .find(|r| r.sender.same_channel(&self.sender))
        {
            route.subscriptions = subscriptions;
        }
        inner.revision.fetch_add(1, Release);
    }
}

impl Drop for SocketEvents {
    fn drop(&mut self) {
        let inner = &self.bus.inner;
        let mut routes = inner.sockets.lock().unwrap_or_else(|e| e.into_inner());
        routes.retain(|r| !r.sender.same_channel(&self.sender));
        inner.revision.fetch_add(1, Release);
    }
}

// Keep the hot PTY path independent of shell-control subscriptions.
// A lease ties each inbox and the receiver count to a server's lifetime.
pub struct ShellEvents {
    pub inbox: Arc<ShellInbox>,
    bus: ApiEventBus,
}

impl Drop for ShellEvents {
    fn drop(&mut self) {
        let inner = &self.bus.inner;
        let mut subscriptions = inner.shell.lock().unwrap_or_else(|e| e.into_inner());
        subscriptions.retain(|inbox| !Arc::ptr_eq(inbox, &self.inbox));
        inner.shell_users.store(subscriptions.len(), Release);
    }
}

// A PTY has one ordered producer. Cache its matching destinations until
// the subscription set changes, so even many active background terminals
// never contend for the socket registry on each packet. A quiet terminal
// cannot keep an old channel open after the client disconnects.
pub struct TerminalEvents {
    id: Arc<str>,
    bus: ApiEventBus,
    revision: u64,
    targets: Vec<tokio::sync::broadcast::WeakSender<Arc<StateChangeNotification>>>,
}

impl TerminalEvents {
    pub fn output(&mut self, text: &Arc<String>) {
        let inner = &self.bus.inner;
        if inner.shell_users.load(Acquire) > 0 {
            inner.output.append(&self.id, text.clone());
        }
        let revision = inner.revision.load(Acquire);
        if self.revision != revision {
            let routes = inner.sockets.lock().unwrap_or_else(|e| e.into_inner());
            self.targets.clear();
            self.targets.extend(
                routes
                    .iter()
                    .filter(|route| route.accepts("sessions.output", Some(&self.id)))
                    .map(|route| route.sender.downgrade()),
            );
            self.revision = revision;
        }
        if self.targets.is_empty() {
            return;
        }
        let payload = Arc::new(StateChangeNotification {
            event: "sessions.output".into(),
            data: EventData::Output {
                session_id: self.id.clone(),
                output: text.clone(),
            },
        });
        for sender in self.targets.iter().filter_map(|s| s.upgrade()) {
            let _ = sender.send(payload.clone());
        }
    }
}

impl ApiEventBus {
    pub fn subscribe(
        &self,
    ) -> (
        SocketEvents,
        tokio::sync::broadcast::Receiver<Arc<StateChangeNotification>>,
    ) {
        let (sender, receiver) = tokio::sync::broadcast::channel(256);
        let mut routes = self.inner.sockets.lock().unwrap_or_else(|e| e.into_inner());
        routes.push(SocketRoute {
            sender: sender.clone(),
            subscriptions: Vec::new(),
        });
        (
            SocketEvents {
                bus: self.clone(),
                sender,
            },
            receiver,
        )
    }

    pub fn subscribe_shell(&self) -> ShellEvents {
        let inbox = Arc::new(ShellInbox::default());
        let mut subscriptions = self.inner.shell.lock().unwrap_or_else(|e| e.into_inner());
        subscriptions.push(inbox.clone());
        self.inner.shell_users.store(subscriptions.len(), Release);
        ShellEvents {
            inbox,
            bus: self.clone(),
        }
    }

    fn shell(&self, deliver: impl Fn(&ShellInbox)) {
        if self.inner.shell_users.load(Acquire) == 0 {
            return;
        }
        let subscriptions = self.inner.shell.lock().unwrap_or_else(|e| e.into_inner());
        for inbox in subscriptions.iter() {
            deliver(inbox);
        }
    }

    pub fn output(&self) -> &OutputBuffers {
        &self.inner.output
    }

    fn sockets(
        &self,
        event: &str,
        session: Option<&str>,
        make: impl FnOnce() -> StateChangeNotification,
    ) {
        let routes = self.inner.sockets.lock().unwrap_or_else(|e| e.into_inner());
        let mut recipients = routes.iter().filter(|route| route.accepts(event, session));
        let Some(first) = recipients.next() else {
            return;
        };
        let payload = Arc::new(make());
        for route in recipients {
            let _ = route.sender.send(payload.clone());
        }
        let _ = first.sender.send(payload);
    }

    pub fn terminal(&self, id: Arc<str>) -> TerminalEvents {
        TerminalEvents {
            id,
            bus: self.clone(),
            revision: 0,
            targets: Vec::new(),
        }
    }

    pub fn schedule_cleanup(&self) -> bool {
        let mut finished = self
            .inner
            .finished
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if finished.exited.is_empty() || finished.scheduled {
            return false;
        }
        finished.scheduled = true;
        true
    }

    // Only completed PTYs can be collected. Keep their output for as long
    // as the app can restore them, and through the final exit handlers.
    // Ask for another pass only if a recent exit needs its grace period.
    pub fn release_finished(
        &self,
        before: Instant,
        retained: impl FnOnce() -> HashSet<String>,
    ) -> bool {
        let mut removed = Vec::new();
        let mut again = false;
        {
            let mut finished = self
                .inner
                .finished
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let retained = retained();
            finished.exited.retain(|id, when| {
                if retained.contains(id) {
                    return true;
                }
                if *when > before {
                    again = true;
                    return true;
                }
                removed.push(id.clone());
                false
            });
            finished.scheduled = again;
        }
        for id in removed {
            self.inner.output.discard(&id);
            self.shell(|inbox| inbox.discard(&id));
        }
        again
    }

    pub fn exit_event(&self, id: &str, exit_code: Option<u32>) {
        if self.inner.shell_users.load(Acquire) > 0 || self.inner.output.contains(id) {
            self.inner
                .finished
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .exited
                .insert(id.to_owned(), Instant::now());
        }
        self.sockets("sessions.exit", Some(id), || StateChangeNotification {
            event: "sessions.exit".into(),
            data: EventData::State(Arc::new(serde_json::json!({
                "sessionId": id,
                "exitCode": exit_code,
            }))),
        });
    }

    pub(crate) fn publish(&self, notification: StateChangeNotification) {
        match notification.event.as_str() {
            "shell.prompt_ready" | "shell.command_complete" => {
                if let EventData::State(data) = &notification.data {
                    if let Some(id) = notification.data.session_id() {
                        if notification.event == "shell.command_complete" {
                            self.shell(|inbox| inbox.finish(id, data.clone()));
                        } else if let Some(ts) =
                            data.get("timestamp").and_then(serde_json::Value::as_u64)
                        {
                            self.shell(|inbox| inbox.prompt(id, ts));
                        }
                    }
                }
            }
            "sessions.output" => {
                // Older WebContent processes can also supply JSON events.
                // Keep their full payload intact for subscribed socket clients.
                if let Some(id) = notification.data.session_id() {
                    if self.inner.shell_users.load(Acquire) > 0 {
                        let text = match &notification.data {
                            EventData::Output { output, .. } => Some(output.clone()),
                            EventData::State(data) => data
                                .get("output")
                                .and_then(|v| v.as_str())
                                .map(|s| Arc::new(s.to_owned())),
                        };
                        if let Some(text) = text {
                            self.inner.output.append(id, text);
                        }
                    }
                }
            }
            _ => {}
        }
        self.sockets(&notification.event, notification.data.session_id(), || {
            notification.clone()
        });
    }
}

// ── Tauri commands called by the frontend bridge ──

#[tauri::command]
pub fn api_respond(
    webview: tauri::Webview,
    state: tauri::State<'_, ApiPendingRequests>,
    response: BridgeResponse,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err(
            "forbidden: only the main webview may respond to API bridge requests".to_string(),
        );
    }
    state.resolve(
        &response.request_id,
        BridgeResult {
            result: response.result,
            error: response.error,
        },
    );
    Ok(())
}

#[tauri::command]
pub fn api_notify_state_change(
    webview: tauri::Webview,
    state: tauri::State<'_, ApiEventBus>,
    notification: StateChangeNotification,
    following: Option<Vec<StateChangeNotification>>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err(
            "forbidden: only the main webview may emit API state notifications".to_string(),
        );
    }
    state.publish(notification);
    if let Some(batch) = following {
        for event in batch {
            state.publish(event);
        }
    }
    Ok(())
}
